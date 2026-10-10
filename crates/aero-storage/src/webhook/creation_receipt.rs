//! Domain-authorized, credential-free replay of registration intents.
use super::WebhookWriteError;
use crate::collaboration_create_receipt::{fingerprint, CreationReceipt};
use aero_common::{ParticipantId, RoomId, WebhookId};

pub(super) fn incoming(
    room: RoomId,
    actor: ParticipantId,
    bot_name: &str,
    label: Option<&str>,
    key: Option<uuid::Uuid>,
) -> Result<Option<CreationReceipt>, WebhookWriteError> {
    key.map(|key| {
        Ok(CreationReceipt {
            actor,
            room,
            kind: "webhook_incoming",
            key,
            fingerprint: fingerprint(&(bot_name, label))?,
        })
    })
    .transpose()
}
pub(super) fn outgoing(
    room: RoomId,
    actor: ParticipantId,
    url: &str,
    events: &[String],
    label: Option<&str>,
    key: Option<uuid::Uuid>,
) -> Result<Option<CreationReceipt>, WebhookWriteError> {
    key.map(|key| {
        Ok(CreationReceipt {
            actor,
            room,
            kind: "webhook_outgoing",
            key,
            fingerprint: fingerprint(&(url, events, label))?,
        })
    })
    .transpose()
}
pub(super) async fn replay(
    receipt: Option<&CreationReceipt>,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<Option<WebhookId>, WebhookWriteError> {
    let Some(receipt) = receipt else {
        return Ok(None);
    };
    let Some((id, matches)) = receipt.replay(tx).await? else {
        return Ok(None);
    };
    if !matches {
        return Err(WebhookWriteError::IdempotencyConflict);
    }
    Ok(Some(WebhookId::from_uuid(id)))
}
pub(super) async fn remember(
    receipt: Option<&CreationReceipt>,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id: WebhookId,
) -> Result<(), WebhookWriteError> {
    if let Some(receipt) = receipt {
        receipt.remember(tx, id.to_uuid()).await?;
    }
    Ok(())
}
