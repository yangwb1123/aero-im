//! Existing 300s bounded loop, now model-aware and conservative about spend.
use std::sync::Arc;

use aero_server::state::AppState;
use aero_storage::{AiJobRepo, MessageRepo, RoomRepo};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

pub(super) fn spawn(
    tracker: &TaskTracker,
    state: &AppState,
    cancel: &CancellationToken,
    service: &Arc<aero_ai::AiService>,
) {
    let space = match service.embedding_space() {
        Ok(space) => space,
        Err(error) => {
            tracing::error!(%error, "embedding backfill has invalid space");
            return;
        }
    };
    // Explicit authorization for NEW historical/model-change index work. This
    // is not a retry override: original job/usage identity and dead cap remain.
    let reindex = std::env::var("AERO_AI_REINDEX_LEGACY").is_ok_and(|v| v == "1");
    let msgs = MessageRepo::new(state.pg.clone());
    let jobs = AiJobRepo::new(state.pg.clone());
    let rooms = RoomRepo::new(state.pg.clone());
    let cancel = cancel.clone();
    tracker.spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(300));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! { biased; () = cancel.cancelled() => break, _ = tick.tick() => {} }
            match msgs
                .list_without_embedding(&space, reindex, aero_ai::worker::MAX_ATTEMPTS, 200)
                .await
            {
                Ok(batch) => {
                    let mut enqueued = 0u32;
                    for m in batch {
                        let snapshot = match msgs.get_index_snapshot(m.id).await {
                            Ok(Some(snapshot)) => snapshot,
                            Ok(None) => continue,
                            Err(error) => {
                                tracing::warn!(%error, msg=%m.id, "embed snapshot failed");
                                continue;
                            }
                        };
                        let workspace = match rooms.room_workspace(snapshot.message().room_id).await
                        {
                            Ok(Some(workspace)) => workspace.to_uuid(),
                            Ok(None) => continue,
                            Err(error) => {
                                tracing::warn!(%error, msg=%m.id, "embed tenant resolution failed");
                                continue;
                            }
                        };
                        match jobs
                            .enqueue_embedding_index(
                                &snapshot,
                                &space,
                                Some(workspace),
                                reindex,
                                aero_ai::worker::MAX_ATTEMPTS,
                            )
                            .await
                        {
                            Ok(Some(_)) => enqueued += 1,
                            Ok(None) => {}
                            Err(error) => {
                                tracing::warn!(%error, msg=%m.id, "embed backfill enqueue failed");
                            }
                        }
                    }
                    if enqueued > 0 {
                        tracing::info!(
                            enqueued,
                            space = space.as_str(),
                            "embedding backfill enqueued"
                        );
                    }
                }
                Err(error) => tracing::warn!(%error, "embed backfill scan failed"),
            }
        }
    });
}
