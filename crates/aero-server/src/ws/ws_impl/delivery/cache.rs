//! Bounded opt-in negotiation on the ORIGINAL socket, before replay/live release.
//! Secrets are text-frame-only, never URL, Debug, tracing or serde diagnostics.
use super::{DeliveryScope, ServerFrame};
use crate::state::AppState;
use aero_storage::{DeliveryCacheRepo, SessionDeliveryScope};
use axum::extract::ws::{Message, WebSocket};
use futures::{stream::SplitStream, StreamExt};
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Control {
    #[serde(rename = "delivery_cache_register")]
    Register {
        operation_id: uuid::Uuid,
        credential: String,
    },
    #[serde(rename = "delivery_cache_resume")]
    Resume {
        cache_id: uuid::Uuid,
        credential: String,
    },
    #[serde(rename = "delivery_cache_accept")]
    Accept { cache_id: uuid::Uuid },
}
async fn receive(receiver: &mut SplitStream<WebSocket>) -> anyhow::Result<Control> {
    match receiver.next().await {
        Some(Ok(Message::Text(text))) if text.len() <= 1024 => {
            serde_json::from_str(&text).map_err(|_| anyhow::anyhow!("invalid cache negotiation"))
        }
        _ => anyhow::bail!("cache negotiation text required"),
    }
}
pub(in super::super) async fn negotiate(
    state: &AppState,
    receiver: &mut SplitStream<WebSocket>,
    tx: &mpsc::Sender<Message>,
    close: &CancellationToken,
    session: SessionDeliveryScope,
) -> Option<DeliveryScope> {
    let result = tokio::select! {
        biased;
        () = close.cancelled() => return None,
        result = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            let repo = DeliveryCacheRepo::new(state.pg.clone());
            let context = match receive(receiver).await? {
                Control::Register { operation_id, credential } => repo.register(session, operation_id, &credential).await?,
                Control::Resume { cache_id, credential } => repo.resume(session, cache_id, &credential).await?,
                Control::Accept { .. } => anyhow::bail!("cache credentials required"),
            };
            tx.send(Message::Text(serde_json::to_string(&ServerFrame::DeliveryCacheScope {
                cache_id: context.id(), session_id: session.session_id,
                initialization: "latest50_or_own_floor_not_full_sync",
            })?)).await?;
            match receive(receiver).await? {
                Control::Accept { cache_id } if cache_id == context.id() => Ok(DeliveryScope::Cache(context)),
                _ => anyhow::bail!("cache scope acceptance required"),
            }
        }) => result,
    };
    match result {
        Ok(Ok(scope)) => Some(scope),
        failure => {
            // Classify only fixed repository diagnostics, never reflect input.
            let limit = matches!(&failure, Ok(Err(error)) if matches!(error.downcast_ref::<sqlx::Error>(), Some(sqlx::Error::Protocol(text)) if text == "delivery cache registration limit reached"));
            let code = if limit {
                "delivery_cache_limit"
            } else {
                "delivery_cache_rejected"
            };
            let msg = if limit {
                "session cache registration limit (512) reached; no eviction"
            } else {
                "cache negotiation failed; no cursor fallback"
            };
            // FIFO error + Close; the outgoing task cancels only AFTER flushing
            // Close. No business frames are handled while this denial drains.
            let drain = async {
                tx.send(Message::Text(serde_json::to_string(&ServerFrame::Error {
                    code,
                    msg: msg.into(),
                })?))
                .await?;
                tx.send(Message::Close(Some(axum::extract::ws::CloseFrame {
                    code: 1008,
                    reason: "cache negotiation rejected".into(),
                })))
                .await?;
                Ok::<_, anyhow::Error>(())
            };
            if !matches!(
                tokio::time::timeout(std::time::Duration::from_secs(1), drain).await,
                Ok(Ok(()))
            ) {
                close.cancel();
            }
            None
        }
    }
}
