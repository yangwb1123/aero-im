//! Per-login-session delivery LKG. Never inherits the legacy participant floor.
//!
//! Callers derive `SessionDeliveryScope` from verified access claims and still
//! use the canonical room guard before replay. ACKs recheck effective room and
//! session access under transaction-owned locks; no network I/O holds them.

use aero_common::{MessageId, ParticipantId, RoomId, SessionId};
use sqlx::{PgPool, Postgres, Transaction};

use crate::{DeliveryCursor, DeliveryEligibilityCertificate, EligibilityStatus};

/// Do not collapse a stale barrier into an ordinary duplicate or transient DB
/// failure: the transport must retire that socket, never replace its certificate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryAdvance {
    Advanced,
    NoChange,
    StaleEligibility,
    AccessDenied,
    InactiveSession,
}

impl DeliveryAdvance {
    #[must_use]
    pub fn advanced(self) -> bool {
        self == Self::Advanced
    }
}

const MAX_SESSION_ROOMS: i64 = 512;

/// Trusted transport context, not a client-supplied device/session selector.
#[derive(Debug, Clone, Copy)]
pub struct SessionDeliveryScope {
    pub participant_id: ParticipantId,
    pub session_id: SessionId,
    pub access_expires_at: time::OffsetDateTime,
}

#[derive(Clone)]
pub struct SessionDeliveryCursorRepo {
    pool: PgPool,
}

#[derive(sqlx::FromRow)]
struct CursorRow {
    room_id: uuid::Uuid,
    last_delivered_message_id: uuid::Uuid,
    last_delivery_ordinal: i64,
    last_seq: i64,
    updated_at: time::OffsetDateTime,
}

impl CursorRow {
    fn into_cursor(self, participant_id: ParticipantId) -> DeliveryCursor {
        DeliveryCursor {
            room_id: RoomId::from_uuid(self.room_id),
            participant_id,
            last_delivered_message_id: MessageId::from_uuid(self.last_delivered_message_id),
            last_delivery_ordinal: self.last_delivery_ordinal,
            last_seq: self.last_seq,
            updated_at: self.updated_at,
        }
    }
}

impl SessionDeliveryCursorRepo {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Advance only this authenticated login's floor using the immutable
    /// certificate captured before this socket's replay. Never auto-capture a
    /// current stamp here. The message id follows ordinal, not ULID max.
    ///
    /// Lock order: workspace/effective membership/account -> room/membership ->
    /// session -> cursor. The session lock also serializes the 512-room bound.
    /// Session revocation takes session -> cursor, and cannot race resurrection.
    pub async fn advance(
        &self,
        scope: SessionDeliveryScope,
        expected: &DeliveryEligibilityCertificate,
        room: RoomId,
        message: MessageId,
        ordinal: i64,
        seq: i64,
    ) -> Result<DeliveryAdvance, sqlx::Error> {
        if ordinal <= 0 || seq < 0 {
            return Ok(DeliveryAdvance::NoChange);
        }
        let tx = self.pool.begin().await?;
        Self::advance_in_transaction(tx, scope, expected, room, message, ordinal, seq).await
    }

    // One transaction implementation for the public entry and phase-controlled
    // PG fixtures. Fixtures may pre-acquire upstream locks in this SAME tx, but
    // every guard/lock/deadline check below still runs, in production order.
    async fn advance_in_transaction(
        mut tx: Transaction<'_, Postgres>,
        scope: SessionDeliveryScope,
        expected: &DeliveryEligibilityCertificate,
        room: RoomId,
        message: MessageId,
        ordinal: i64,
        seq: i64,
    ) -> Result<DeliveryAdvance, sqlx::Error> {
        // This read-only authorization fence follows the canonical aggregate
        // lock order; it does not mutate governance or lock unrelated tenants.
        let allowed: bool = sqlx::query_scalar("SELECT aero_effective_room_access($1, $2)")
            .bind(room.to_uuid())
            .bind(scope.participant_id.to_uuid())
            .fetch_one(&mut *tx)
            .await?;
        if !allowed {
            return Ok(DeliveryAdvance::AccessDenied);
        }
        // A separate read AFTER the actual canonical lock acquisition sees
        // committed ABA rotations. Governance cannot rotate any parent/edge
        // until this transaction releases those locks.
        match crate::delivery_eligibility::compare_locked(
            &mut tx,
            expected,
            scope.participant_id,
            room,
        )
        .await?
        {
            EligibilityStatus::Current => {}
            EligibilityStatus::Stale => return Ok(DeliveryAdvance::StaleEligibility),
            EligibilityStatus::Denied => return Ok(DeliveryAdvance::AccessDenied),
        }
        let active = sqlx::query_scalar::<_, bool>(
            "SELECT true FROM auth_sessions
              WHERE id = $1 AND participant_id = $2 AND revoked_at IS NULL
              FOR UPDATE",
        )
        .bind(scope.session_id.to_uuid())
        .bind(scope.participant_id.to_uuid())
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(false);
        if !active {
            return Ok(DeliveryAdvance::InactiveSession);
        }
        // Separate statement AFTER the actual lock wait: a WHERE clock check
        // on the locking SELECT alone could be evaluated before that wait.
        let live: bool = sqlx::query_scalar(
            "SELECT $3 > clock_timestamp() AND NOT EXISTS (
                 SELECT 1 FROM auth_sessions s JOIN revoked_tokens r
                   ON r.token_hash = s.token_hash
                  WHERE s.id = $1 AND s.participant_id = $2
             )",
        )
        .bind(scope.session_id.to_uuid())
        .bind(scope.participant_id.to_uuid())
        .bind(scope.access_expires_at)
        .fetch_one(&mut *tx)
        .await?;
        if !live {
            return Ok(DeliveryAdvance::InactiveSession);
        }
        let full: bool = sqlx::query_scalar(
            "SELECT NOT EXISTS (
                 SELECT 1 FROM session_delivery_cursors
                  WHERE participant_id = $1 AND session_id = $2 AND room_id = $3
             ) AND (SELECT count(*) FROM session_delivery_cursors
                     WHERE participant_id = $1 AND session_id = $2) >= $4",
        )
        .bind(scope.participant_id.to_uuid())
        .bind(scope.session_id.to_uuid())
        .bind(room.to_uuid())
        .bind(MAX_SESSION_ROOMS)
        .fetch_one(&mut *tx)
        .await?;
        if full {
            return Err(sqlx::Error::Protocol(
                "session delivery room limit reached".into(),
            ));
        }
        let result = sqlx::query(
            r"INSERT INTO session_delivery_cursors AS current
                (participant_id, session_id, room_id, last_delivered_message_id,
                 last_delivery_ordinal, last_seq, updated_at)
              SELECT $1, $2, $3, m.id, m.delivery_ordinal, $6, now()
                FROM messages m
               WHERE m.id = $4 AND m.room_id = $3 AND m.delivery_ordinal = $5
              ON CONFLICT (participant_id, session_id, room_id) DO UPDATE
                SET last_delivered_message_id = CASE
                        WHEN EXCLUDED.last_delivery_ordinal > current.last_delivery_ordinal
                        THEN EXCLUDED.last_delivered_message_id ELSE current.last_delivered_message_id END,
                    last_delivery_ordinal = GREATEST(current.last_delivery_ordinal, EXCLUDED.last_delivery_ordinal),
                    last_seq = GREATEST(current.last_seq, EXCLUDED.last_seq),
                    updated_at = EXCLUDED.updated_at
              WHERE EXCLUDED.last_delivery_ordinal > current.last_delivery_ordinal
                 OR EXCLUDED.last_seq > current.last_seq",
        )
        .bind(scope.participant_id.to_uuid())
        .bind(scope.session_id.to_uuid())
        .bind(room.to_uuid())
        .bind(message.to_uuid())
        .bind(ordinal)
        .bind(seq)
        .execute(&mut *tx)
        .await?;
        // The write itself can wait on a cursor/table lock. Check the verified
        // token's deadline again AFTER it; an expired candidate is rolled back.
        let timely: bool = sqlx::query_scalar("SELECT $1 > clock_timestamp()")
            .bind(scope.access_expires_at)
            .fetch_one(&mut *tx)
            .await?;
        if !timely {
            return Ok(DeliveryAdvance::InactiveSession);
        }
        tx.commit().await?;
        Ok(if result.rows_affected() > 0 {
            DeliveryAdvance::Advanced
        } else {
            DeliveryAdvance::NoChange
        })
    }

    /// Read only this active session; absence never falls back to another floor.
    pub async fn get(
        &self,
        scope: SessionDeliveryScope,
        room: RoomId,
    ) -> Result<Option<DeliveryCursor>, sqlx::Error> {
        Ok(self.read(scope, Some(room)).await?.pop())
    }

    /// Bounded reconnect floors. Room authorization remains the replay caller's
    /// responsibility; this private projection is not a membership certificate.
    pub async fn cursors_for(
        &self,
        scope: SessionDeliveryScope,
    ) -> Result<Vec<DeliveryCursor>, sqlx::Error> {
        self.read(scope, None).await
    }

    async fn read(
        &self,
        scope: SessionDeliveryScope,
        room: Option<RoomId>,
    ) -> Result<Vec<DeliveryCursor>, sqlx::Error> {
        let rows = sqlx::query_as::<_, CursorRow>(
            "SELECT c.room_id, c.last_delivered_message_id, c.last_delivery_ordinal,
                    c.last_seq, c.updated_at
               FROM session_delivery_cursors c
               JOIN auth_sessions s ON s.id = c.session_id AND s.participant_id = c.participant_id
               JOIN participants p ON p.id = c.participant_id AND p.deleted_at IS NULL
              WHERE c.participant_id = $1 AND c.session_id = $2
                AND ($3::uuid IS NULL OR c.room_id = $3)
                AND s.revoked_at IS NULL AND $4 > clock_timestamp()
                AND NOT EXISTS (SELECT 1 FROM revoked_tokens r WHERE r.token_hash = s.token_hash)
              ORDER BY c.room_id LIMIT 512",
        )
        .bind(scope.participant_id.to_uuid())
        .bind(scope.session_id.to_uuid())
        .bind(room.map(|room| room.to_uuid()))
        .bind(scope.access_expires_at)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| row.into_cursor(scope.participant_id))
            .collect())
    }
}

#[cfg(test)]
pub(crate) mod db_tests;
#[cfg(test)]
mod migration_tests;
