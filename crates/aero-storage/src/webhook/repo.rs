//! Webhook persistence + pure signing/delivery logic (integration plane).
//!
//! Backs `migrations/0013_webhooks.sql`. Two directions:
//!
//! * **Incoming** — an external system holds a bearer *token* and POSTs to
//!   `/hooks/in/:token`; the server posts the body into a room as a dedicated
//!   bot. Only the SHA-256 *hash* of the token is stored ([`hash_token`]); the
//!   plaintext is generated once at creation ([`generate_token`]) and returned to
//!   the caller, never persisted.
//! * **Outgoing** — the server POSTs each matching [`aero_common::RoomEvent`] to
//!   an external URL, HMAC-SHA256 signed with a per-hook secret so the receiver
//!   can verify authenticity ([`sign_payload`] / [`build_delivery`]).
//!
//! ## Testable seams (DB-free, unit-tested)
//!
//! The signing ([`sign_payload`]) and request-shaping ([`build_delivery`]) are
//! pure functions, and the HTTP POST hides behind the [`WebhookSender`] trait so
//! delivery can be exercised offline via [`FakeSender`] (Postgres + the network
//! are both absent in CI). [`ReqwestSender`] is the real transport.
//!
//! Purely additive: a NEW [`WebhookRepo`]; no existing repo is touched.

#![allow(unused_imports)]
use aero_common::{ParticipantId, RoomId, WebhookId};
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::PgPool;

use super::breaker::{breaker_from_row, BreakerState, DeliveryOutcome};
use super::crypto::*;
use super::delivery::WebhookSender;
use super::types::{IncomingHook, IncomingHookSummary, OutgoingHookSummary, OutgoingTarget};

#[path = "creation_receipt.rs"]
mod creation_receipt;
#[path = "listing.rs"]
mod listing;
pub use listing::HookPage;
#[path = "incoming.rs"]
mod incoming;
pub use incoming::IncomingWebhookIds;

#[path = "management.rs"]
mod management;
pub use management::WebhookWriteError;

#[cfg(test)]
#[path = "atomic_tests.rs"]
mod atomic_tests;

#[cfg(test)]
#[path = "management_tests.rs"]
mod management_tests;
#[cfg(test)]
#[path = "ui_tests.rs"]
mod ui_tests;

// ------------------------------------------------------------------ The repo

#[derive(Clone)]
pub struct WebhookRepo {
    pool: PgPool,
}

impl WebhookRepo {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    // ---- Incoming ----

    /// Resolve an incoming webhook by the SHA-256 hash of its presented token.
    /// `None` when no row matches. The `revoked` flag lets the caller reject a
    /// revoked hook with the same 404 it gives an unknown token.
    pub async fn find_incoming_by_token_hash(
        &self,
        token_hash: &str,
    ) -> Result<Option<IncomingHook>, sqlx::Error> {
        let row = sqlx::query_as::<
            _,
            (
                uuid::Uuid,
                uuid::Uuid,
                uuid::Uuid,
                Option<time::OffsetDateTime>,
            ),
        >(
            r"SELECT id, room_id, bot_id, revoked_at
               FROM incoming_webhooks
               WHERE token_hash = $1",
        )
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(id, room, bot, revoked_at)| IncomingHook {
            id: WebhookId::from_uuid(id),
            room_id: RoomId::from_uuid(room),
            bot_id: ParticipantId::from_uuid(bot),
            revoked: revoked_at.is_some(),
        }))
    }

    /// List a room's incoming webhooks (no token/hash), newest first.
    pub async fn list_incoming(
        &self,
        room: RoomId,
    ) -> Result<Vec<IncomingHookSummary>, sqlx::Error> {
        let rows = sqlx::query_as::<
            _,
            (
                uuid::Uuid,
                uuid::Uuid,
                uuid::Uuid,
                Option<String>,
                Option<time::OffsetDateTime>,
                time::OffsetDateTime,
            ),
        >(
            r"SELECT id, room_id, bot_id, label, revoked_at, created_at
               FROM incoming_webhooks
               WHERE room_id = $1
               ORDER BY id DESC",
        )
        .bind(room.to_uuid())
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(
                |(id, room, bot, label, revoked_at, created_at)| IncomingHookSummary {
                    id: WebhookId::from_uuid(id),
                    room_id: RoomId::from_uuid(room),
                    bot_id: ParticipantId::from_uuid(bot),
                    label,
                    revoked: revoked_at.is_some(),
                    created_at,
                },
            )
            .collect())
    }

    /// List a room's outgoing webhooks (no secret), newest first.
    pub async fn list_outgoing(
        &self,
        room: RoomId,
    ) -> Result<Vec<OutgoingHookSummary>, sqlx::Error> {
        let rows = sqlx::query_as::<
            _,
            (
                uuid::Uuid,
                uuid::Uuid,
                String,
                Vec<String>,
                Option<String>,
                Option<time::OffsetDateTime>,
                time::OffsetDateTime,
            ),
        >(
            r"SELECT id, room_id, url, events, label, revoked_at, created_at
               FROM outgoing_webhooks
               WHERE room_id = $1
               ORDER BY id DESC",
        )
        .bind(room.to_uuid())
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(
                |(id, room, url, events, label, revoked_at, created_at)| OutgoingHookSummary {
                    id: WebhookId::from_uuid(id),
                    room_id: RoomId::from_uuid(room),
                    url,
                    events,
                    label,
                    revoked: revoked_at.is_some(),
                    created_at,
                },
            )
            .collect())
    }

    /// Active outgoing targets for a room whose filter matches `event_kind`
    /// (empty filter ⇒ matches every kind). Revoked hooks are excluded. This is
    /// the dispatcher's hot query, so the event-filter match is pushed into SQL.
    pub async fn list_outgoing_for_room_event(
        &self,
        room: RoomId,
        event_kind: &str,
    ) -> Result<Vec<OutgoingTarget>, sqlx::Error> {
        let rows = sqlx::query_as::<
            _,
            (
                uuid::Uuid,
                String,
                String,
                i32,
                Option<time::OffsetDateTime>,
            ),
        >(
            r"SELECT id, url, secret, breaker_failures, breaker_open_until
               FROM outgoing_webhooks
               WHERE room_id = $1
                 AND revoked_at IS NULL
                 AND (cardinality(events) = 0 OR $2 = ANY(events))",
        )
        .bind(room.to_uuid())
        .bind(event_kind)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, url, secret, failures, open_until)| OutgoingTarget {
                id: WebhookId::from_uuid(id),
                url,
                secret,
                breaker: breaker_from_row(failures, open_until),
            })
            .collect())
    }

    /// Resolve the `room_id` an outgoing webhook belongs to (so an admin route can
    /// authorize a delivery action via the room's workspace). `None` when the hook
    /// does not exist.
    ///
    /// # Errors
    /// Propagates any [`sqlx::Error`].
    pub async fn outgoing_room(&self, id: WebhookId) -> Result<Option<RoomId>, sqlx::Error> {
        let row = sqlx::query_as::<_, (uuid::Uuid,)>(
            r"SELECT room_id FROM outgoing_webhooks WHERE id = $1",
        )
        .bind(id.to_uuid())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(room,)| RoomId::from_uuid(room)))
    }

    /// Resolve the owning `room_id` **and** the dedicated bot participant of an
    /// inbound webhook (so a management route can authorize a revoke via the room's
    /// access — mirroring [`Self::outgoing_room`] — and clean the bot out of the
    /// room on revoke). `None` when the hook does not exist.
    ///
    /// # Errors
    /// Propagates any [`sqlx::Error`].
    pub async fn incoming_room_and_bot(
        &self,
        id: WebhookId,
    ) -> Result<Option<(RoomId, ParticipantId)>, sqlx::Error> {
        let row = sqlx::query_as::<_, (uuid::Uuid, uuid::Uuid)>(
            r"SELECT room_id, bot_id FROM incoming_webhooks WHERE id = $1",
        )
        .bind(id.to_uuid())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(room, bot)| (RoomId::from_uuid(room), ParticipantId::from_uuid(bot))))
    }

    /// Resolve a single **active** (non-revoked) outgoing target (url + secret) by
    /// id, for the retry loop to re-send a logged delivery. `None` when the hook is
    /// unknown or revoked (a revoked hook is not redelivered).
    ///
    /// # Errors
    /// Propagates any [`sqlx::Error`].
    pub async fn outgoing_target(
        &self,
        id: WebhookId,
    ) -> Result<Option<OutgoingTarget>, sqlx::Error> {
        let row = sqlx::query_as::<
            _,
            (
                uuid::Uuid,
                String,
                String,
                i32,
                Option<time::OffsetDateTime>,
            ),
        >(
            r"SELECT id, url, secret, breaker_failures, breaker_open_until
               FROM outgoing_webhooks
               WHERE id = $1 AND revoked_at IS NULL",
        )
        .bind(id.to_uuid())
        .fetch_optional(&self.pool)
        .await?;
        Ok(
            row.map(|(id, url, secret, failures, open_until)| OutgoingTarget {
                id: WebhookId::from_uuid(id),
                url,
                secret,
                breaker: breaker_from_row(failures, open_until),
            }),
        )
    }

    /// Persist a recomputed circuit-breaker state for one endpoint after a
    /// delivery attempt. `open_until` is `None` when the breaker is closed.
    ///
    /// # Errors
    /// Propagates any [`sqlx::Error`].
    pub async fn record_breaker(
        &self,
        id: WebhookId,
        state: BreakerState,
    ) -> Result<(), sqlx::Error> {
        let open_until = match state.open_until {
            Some(secs) => Some(
                time::OffsetDateTime::from_unix_timestamp(secs)
                    .map_err(|e| sqlx::Error::Decode(Box::new(e)))?,
            ),
            None => None,
        };
        sqlx::query(
            r"UPDATE outgoing_webhooks
                 SET breaker_failures = $2, breaker_open_until = $3
               WHERE id = $1",
        )
        .bind(id.to_uuid())
        .bind(i32::try_from(state.failures).unwrap_or(i32::MAX))
        .bind(open_until)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Atomically fold one delivery `outcome` into an endpoint's circuit-breaker
    /// state and persist it, returning the new state.
    ///
    /// Unlike a read-then-[`record_breaker`](Self::record_breaker) write, this locks
    /// the row (`SELECT … FOR UPDATE`) and folds over the CURRENT persisted state, so
    /// concurrent/batched deliveries to the same endpoint serialize. That closes the
    /// read-modify-write race: failures can't be undercounted (so the breaker trips
    /// on time), a stale success can't reset a gate another delivery just opened
    /// against fresher information, and a stale generic failure can't shorten a 429's
    /// longer cooldown (the fold itself also never shortens an open window — see
    /// [`BreakerState::after`]). A `None` row (hook deleted concurrently) is a no-op.
    ///
    /// # Errors
    /// Propagates any [`sqlx::Error`].
    pub async fn apply_breaker_outcome(
        &self,
        id: WebhookId,
        outcome: DeliveryOutcome,
        now: i64,
    ) -> Result<BreakerState, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let row = sqlx::query_as::<_, (i32, Option<time::OffsetDateTime>)>(
            r"SELECT breaker_failures, breaker_open_until
                 FROM outgoing_webhooks WHERE id = $1 FOR UPDATE",
        )
        .bind(id.to_uuid())
        .fetch_optional(&mut *tx)
        .await?;
        let Some((failures, open_until)) = row else {
            tx.rollback().await?;
            return Ok(BreakerState::default());
        };
        let current = breaker_from_row(failures, open_until);
        let next = current.after(outcome, now);
        if next != current {
            let open_until_ts = match next.open_until {
                Some(secs) => Some(
                    time::OffsetDateTime::from_unix_timestamp(secs)
                        .map_err(|e| sqlx::Error::Decode(Box::new(e)))?,
                ),
                None => None,
            };
            sqlx::query(
                r"UPDATE outgoing_webhooks
                     SET breaker_failures = $2, breaker_open_until = $3
                   WHERE id = $1",
            )
            .bind(id.to_uuid())
            .bind(i32::try_from(next.failures).unwrap_or(i32::MAX))
            .bind(open_until_ts)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(next)
    }
}

#[cfg(test)]
#[path = "db_tests.rs"]
mod db_tests;
#[cfg(test)]
#[path = "repo_tests.rs"]
mod tests;
