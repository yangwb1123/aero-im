//! Primary authorization lease for an already-connected SFU media leg.

use super::SfuMediaRegistry;
use aero_common::{CallId, ParticipantId, RoomId};
use aero_storage::CallRepo;
use std::time::Duration;
use tokio::time::Instant;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SfuSocketOwner {
    pub(crate) room: RoomId,
    pub(crate) socket: Uuid,
}

impl SfuMediaRegistry {
    pub(crate) fn set_access_repo(&mut self, calls: CallRepo) {
        self.access_repo = Some(calls);
    }

    pub(crate) fn matches_session_generation(
        &self,
        call: CallId,
        actor: ParticipantId,
        leg: i64,
        session: u64,
    ) -> bool {
        self.inner
            .lock()
            .sessions
            .get(&(call, actor))
            .is_some_and(|task| task.leg_generation == leg && task.id == session)
    }
}

const CHECK_INTERVAL: Duration = Duration::from_secs(5);
const QUERY_TIMEOUT: Duration = Duration::from_secs(2);
const ACCESS_LEASE: Duration = Duration::from_secs(15);

pub(super) async fn lost(
    repo: Option<&CallRepo>,
    call: CallId,
    actor: ParticipantId,
    generation: i64,
    session_id: u64,
) {
    let Some(repo) = repo else {
        return std::future::pending().await;
    };
    let now = Instant::now();
    // Spread the first read out so a burst of new media legs or one large
    // renegotiation does not check all memberships in the same timer slot.
    let stagger = Duration::from_millis(session_id.wrapping_mul(719) % 2000);
    let mut next_check = now + CHECK_INTERVAL - stagger;
    let mut confirmed_until = now + ACCESS_LEASE;
    loop {
        tokio::time::sleep_until(next_check.min(confirmed_until)).await;
        let requested_at = Instant::now();
        if requested_at >= confirmed_until {
            tracing::warn!(%call, %actor, generation, "SFU media access lease expired");
            return;
        }
        let query = repo.sfu_media_leg_is_current(call, actor, generation);
        match tokio::time::timeout_at((requested_at + QUERY_TIMEOUT).min(confirmed_until), query)
            .await
        {
            Ok(Ok(true)) => confirmed_until = requested_at + ACCESS_LEASE,
            Ok(Ok(false)) => return,
            _ => {} // A temporary failure does not extend the last confirmed lease.
        }
        next_check = requested_at + CHECK_INTERVAL;
    }
}
