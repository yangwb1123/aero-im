//! Durable delivery-cursor v2 frames and connection-local room replay barriers.

use crate::state::AppState;
use aero_common::{ParticipantId, RoomId};
use aero_storage::{
    DeliveryAdvance, DeliveryEligibilityCertificate, DeliveryEligibilityRepo, EligibilityStatus,
};
use axum::extract::ws::Message;
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{mpsc, Mutex};
use tokio_util::sync::CancellationToken;

use super::{DeliveryRoomBarrier, ServerFrame};

pub(super) mod cache;
pub(super) mod eligibility;
mod scope;
pub(super) use scope::{CursorScopeParam, DeliveryAck, DeliveryScope};

// Same cardinality as the browser's bounded cursor ledger. Initial reconnect
// rooms retain their existing semantics; new enrollment cannot grow this set
// further once the limit is reached. Same-epoch repeated joins do not replay.
const MAX_DELIVERY_ROOMS: usize = 512;
pub(super) type LiveGate = Arc<Mutex<()>>;

/// Per socket, not the participant-wide Hub presence/room map. Another tab's
/// `JoinRoom` must not certify this connection's replay or ACK authority.
pub(super) struct ConnectionDelivery {
    enabled: bool,
    scope: DeliveryScope,
    rooms: HashMap<RoomId, Option<DeliveryEligibilityCertificate>>,
    live_gate: LiveGate,
    close: CancellationToken,
}

impl ConnectionDelivery {
    pub(super) fn new(live_gate: LiveGate, close: CancellationToken, scope: DeliveryScope) -> Self {
        Self {
            enabled: false,
            scope,
            rooms: HashMap::new(),
            live_gate,
            close,
        }
    }

    /// Called only after the initial complete barrier was successfully queued.
    pub(super) fn accept_initial(
        &mut self,
        rooms: &[DeliveryRoomBarrier],
        mut certificates: HashMap<RoomId, DeliveryEligibilityCertificate>,
    ) {
        self.enabled = true;
        for room in rooms {
            let certificate = certificates.remove(&room.room_id);
            if self.scope.requires_certificate() && certificate.is_none() {
                continue;
            }
            self.rooms.insert(room.room_id, certificate);
        }
    }

    fn ack_authorized(&self, room: RoomId) -> bool {
        self.enabled && self.rooms.contains_key(&room) && !self.close.is_cancelled()
    }

    fn needs_enrollment(&self, room: RoomId) -> aero_common::Result<bool> {
        if !self.enabled || self.rooms.contains_key(&room) {
            return Ok(false);
        }
        if self.rooms.len() >= MAX_DELIVERY_ROOMS {
            return Err(aero_common::Error::RateLimited);
        }
        Ok(true)
    }

    pub(super) async fn enroll_room(
        &mut self,
        state: &AppState,
        participant: ParticipantId,
        room: RoomId,
        tx: &mpsc::Sender<Message>,
    ) -> anyhow::Result<()> {
        // Existing enrollment must not survive eligibility ABA. In particular
        // repeated JoinRoom never re-labels delayed ACKs with a new certificate.
        if let Some(Some(expected)) = self.rooms.get(&room) {
            match DeliveryEligibilityRepo::new(state.pg.clone())
                .check(expected, participant, room)
                .await?
            {
                EligibilityStatus::Current => {}
                EligibilityStatus::Stale => {
                    eligibility::request_resync(tx, &self.close);
                    anyhow::bail!("delivery resync required");
                }
                EligibilityStatus::Denied => {
                    return Err(
                        aero_common::Error::Forbidden("room delivery access denied".into()).into(),
                    )
                }
            }
        }
        if !self.needs_enrollment(room)? {
            return Ok(());
        }
        let gate = self.live_gate.clone();
        // Cancellation surrounds queries, mutex acquisition and output reserve:
        // a full live queue/expiry/shutdown cannot leave a stalled join task.
        tokio::select! {
            biased;
            () = self.close.cancelled() => anyhow::bail!("delivery connection closed"),
            result = async {
                let _guard = gate.lock().await;
                let (ordinal, replay_room) = super::backfill::backfill_joined_room(state, participant, room, tx, &self.close, self.scope).await?;
                // Reserve bounded queue capacity BEFORE the final primary guard,
                // so time spent waiting for a slow writer cannot stale that guard.
                let permit = tx.reserve().await?;
                replay_room.check(state, tx, &self.close).await?;
                let payload = serde_json::to_string(&ServerFrame::DeliveryRoomReady {
                    room_id: room, delivery_ordinal: ordinal,
                })?;
                permit.send(Message::Text(payload));
                self.rooms.insert(room, replay_room.certificate);
                Ok(())
            } => result,
        }
    }
}

/// Hold the same gate through live enqueue. Replay and its barrier use `tx`
/// directly while owning the gate, so no Hub frame can overtake that boundary.
pub(super) async fn forward_live_frame(
    tx: &mpsc::Sender<Message>,
    frame: Message,
    gate: &LiveGate,
    close: &CancellationToken,
) -> Result<(), ()> {
    tokio::select! {
        biased;
        () = close.cancelled() => Err(()),
        result = async {
            let _guard = gate.lock().await;
            tx.send(frame).await.map_err(|_| ())
        } => result,
    }
}

#[cfg(test)]
#[path = "delivery/tests.rs"]
mod tests;

pub(super) async fn handle_ack(
    state: &AppState,
    participant: ParticipantId,
    tx: &mpsc::Sender<Message>,
    delivery: &ConnectionDelivery,
    ack: DeliveryAck,
) -> anyhow::Result<()> {
    let room = ack.room;
    // Delivery state is room data, so use the same effective-access boundary as
    // history reads. The repository additionally proves that the acknowledged
    // message and ordinal belong to this exact room.
    state.im.assert_room_access(participant, room).await?;
    let Some(delivery_ordinal) = ack.ordinal else {
        let _ = tx.try_send(Message::Text(
            serde_json::to_string(&ServerFrame::Error {
                code: "delivery_cursor_version",
                msg: "delivery_ack requires delivery_ordinal".into(),
            })
            .unwrap_or_default(),
        ));
        return Ok(());
    };
    if delivery.scope.requires_certificate() && !delivery.ack_authorized(room) {
        return Err(aero_common::Error::Forbidden("delivery room barrier required".into()).into());
    }
    let certificate = delivery.rooms.get(&room).and_then(Option::as_ref);
    match delivery
        .scope
        .advance(state, participant, ack, delivery_ordinal, certificate)
        .await
    {
        Ok(DeliveryAdvance::StaleEligibility) => eligibility::request_resync(tx, &delivery.close),
        Ok(DeliveryAdvance::AccessDenied) => {
            return Err(aero_common::Error::Forbidden("room delivery access denied".into()).into())
        }
        Ok(_) => {}
        Err(error) => {
            if matches!(delivery.scope, DeliveryScope::Cache(_))
                && matches!(&error, sqlx::Error::Protocol(text) if text == "delivery cache cursor limit reached")
            {
                let _ = tx.try_send(Message::Text(
                    serde_json::to_string(&ServerFrame::Error {
                        code: "delivery_cache_limit",
                        msg: "session cumulative cache cursor limit (512) reached; no eviction"
                            .into(),
                    })
                    .unwrap_or_default(),
                ));
            }
            // Best-effort persistence: a transient failure only causes extra replay
            // next reconnect and must not tear down the socket.
            tracing::warn!(
                ?error,
                %participant,
                %room,
                delivery_ordinal,
                "delivery_ack persist failed"
            );
        }
    }
    Ok(())
}
