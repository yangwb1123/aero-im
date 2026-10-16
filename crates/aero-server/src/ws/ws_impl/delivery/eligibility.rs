//! Immutable replay-start certificates; no same-socket replacement after ABA.
use super::{DeliveryScope, ServerFrame};
use crate::state::AppState;
use aero_common::{ParticipantId, RoomId};
use aero_storage::{DeliveryEligibilityCertificate, DeliveryEligibilityRepo, EligibilityStatus};
use axum::extract::ws::Message;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub(in super::super) struct ReplayRoom {
    pub room: RoomId,
    pub participant: ParticipantId,
    pub certificate: Option<DeliveryEligibilityCertificate>,
}

impl ReplayRoom {
    pub(in super::super) async fn capture(
        state: &AppState,
        participant: ParticipantId,
        room: RoomId,
        scope: DeliveryScope,
    ) -> anyhow::Result<Self> {
        state.im.assert_room_access(participant, room).await?;
        let certificate = if scope.requires_certificate() {
            Some(
                DeliveryEligibilityRepo::new(state.pg.clone())
                    .capture(participant, room)
                    .await?
                    .ok_or_else(|| {
                        aero_common::Error::Forbidden("room delivery access changed".into())
                    })?,
            )
        } else {
            None
        };
        Ok(Self {
            room,
            participant,
            certificate,
        })
    }

    /// Used before/after each page and after reserving final barrier capacity.
    /// A fresh stamp is NEVER substituted for this replay-start certificate.
    pub(in super::super) async fn check(
        &self,
        state: &AppState,
        tx: &mpsc::Sender<Message>,
        close: &CancellationToken,
    ) -> anyhow::Result<()> {
        state
            .im
            .assert_room_access(self.participant, self.room)
            .await?;
        if let Some(expected) = &self.certificate {
            match DeliveryEligibilityRepo::new(state.pg.clone())
                .check(expected, self.participant, self.room)
                .await?
            {
                EligibilityStatus::Current => {}
                EligibilityStatus::Stale => {
                    request_resync(tx, close);
                    anyhow::bail!("room delivery eligibility changed");
                }
                EligibilityStatus::Denied => {
                    return Err(aero_common::Error::Forbidden(
                        "room delivery access changed".into(),
                    )
                    .into());
                }
            }
        }
        Ok(())
    }
}

pub(super) fn request_resync(tx: &mpsc::Sender<Message>, close: &CancellationToken) {
    // Best effort control hint only. Cancellation retires the server socket
    // even when the bounded queue is full or the client ignores this error.
    let _ = tx.try_send(Message::Text(
        serde_json::to_string(&ServerFrame::Error {
            code: "delivery_resync_required",
            msg: "room eligibility changed; reconnect from the durable floor".into(),
        })
        .unwrap_or_default(),
    ));
    close.cancel();
}
