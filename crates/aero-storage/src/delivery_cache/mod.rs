//! Session-authenticated volatile application cache credentials and floors.
//! A registration UUID is only an idempotency key. Neither it nor a cache id
//! grants scope: only register/resume with a 256-bit secret yields this context.
use aero_common::{ParticipantId, SessionId};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};

use crate::SessionDeliveryScope;
mod cursor;
#[cfg(test)]
mod db_tests;
#[cfg(test)]
mod migration_tests;

const MAX_SESSION_CACHES: i64 = 512;
const MAX_SESSION_CURSORS: i64 = 512;

/// Fields are private; transports cannot forge a client-selected cache context.
/// Debug deliberately excludes credential/hash (neither is retained here).
#[derive(Debug, Clone, Copy)]
pub struct DeliveryCacheContext {
    session: SessionDeliveryScope,
    id: uuid::Uuid,
}
impl DeliveryCacheContext {
    #[must_use]
    pub fn id(self) -> uuid::Uuid {
        self.id
    }
    #[must_use]
    pub fn participant(self) -> ParticipantId {
        self.session.participant_id
    }
    #[must_use]
    pub fn session_id(self) -> SessionId {
        self.session.session_id
    }
}

#[derive(Clone)]
pub struct DeliveryCacheRepo {
    pool: PgPool,
}
impl DeliveryCacheRepo {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Same operation/secret retries return the original server id, including
    /// after an unknown response. Changed secret conflicts; no implicit eviction.
    pub async fn register(
        &self,
        session: SessionDeliveryScope,
        operation: uuid::Uuid,
        credential: &str,
    ) -> Result<DeliveryCacheContext, sqlx::Error> {
        let hash = credential_hash(credential)?;
        let mut tx = self.pool.begin().await?;
        lock_account(&mut tx, session).await?;
        lock_session(&mut tx, session).await?;
        let existing: Option<(uuid::Uuid, Vec<u8>)> = sqlx::query_as(
            "SELECT id, credential_sha256 FROM delivery_cache_instances
              WHERE participant_id=$1 AND session_id=$2 AND registration_operation=$3",
        )
        .bind(session.participant_id.to_uuid())
        .bind(session.session_id.to_uuid())
        .bind(operation)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((id, old_hash)) = existing {
            if old_hash != hash {
                return Err(rejected());
            }
            timely(&mut tx, session).await?;
            tx.commit().await?;
            return Ok(DeliveryCacheContext { session, id });
        }
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM delivery_cache_instances WHERE participant_id=$1 AND session_id=$2")
            .bind(session.participant_id.to_uuid()).bind(session.session_id.to_uuid()).fetch_one(&mut *tx).await?;
        if count >= MAX_SESSION_CACHES {
            return Err(sqlx::Error::Protocol(
                "delivery cache registration limit reached".into(),
            ));
        }
        let id = uuid::Uuid::new_v4();
        sqlx::query("INSERT INTO delivery_cache_instances(id,participant_id,session_id,registration_operation,credential_sha256) VALUES($1,$2,$3,$4,$5)")
            .bind(id).bind(session.participant_id.to_uuid()).bind(session.session_id.to_uuid()).bind(operation).bind(hash)
            .execute(&mut *tx).await?;
        timely(&mut tx, session).await?;
        tx.commit().await?;
        Ok(DeliveryCacheContext { session, id })
    }

    pub async fn resume(
        &self,
        session: SessionDeliveryScope,
        id: uuid::Uuid,
        credential: &str,
    ) -> Result<DeliveryCacheContext, sqlx::Error> {
        let hash = credential_hash(credential)?;
        let mut tx = self.pool.begin().await?;
        lock_account(&mut tx, session).await?;
        lock_session(&mut tx, session).await?;
        let valid: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM delivery_cache_instances WHERE id=$1 AND participant_id=$2 AND session_id=$3 AND credential_sha256=$4)")
            .bind(id).bind(session.participant_id.to_uuid()).bind(session.session_id.to_uuid()).bind(hash)
            .fetch_one(&mut *tx).await?;
        if !valid {
            return Err(rejected());
        }
        timely(&mut tx, session).await?;
        tx.commit().await?;
        Ok(DeliveryCacheContext { session, id })
    }
}

fn rejected() -> sqlx::Error {
    sqlx::Error::Protocol("delivery cache credentials or session rejected".into())
}
fn credential_hash(credential: &str) -> Result<Vec<u8>, sqlx::Error> {
    // Exact, bounded encoding; never include raw input in an error or trace.
    if credential.len() != 64 {
        return Err(rejected());
    }
    let bytes = hex::decode(credential).map_err(|_| rejected())?;
    Ok(Sha256::digest(bytes).to_vec())
}
async fn lock_account(
    tx: &mut Transaction<'_, Postgres>,
    scope: SessionDeliveryScope,
) -> Result<(), sqlx::Error> {
    let active: Option<uuid::Uuid> = sqlx::query_scalar(
        "SELECT id FROM participants WHERE id=$1 AND deleted_at IS NULL FOR SHARE",
    )
    .bind(scope.participant_id.to_uuid())
    .fetch_optional(&mut **tx)
    .await?;
    if active.is_none() {
        return Err(rejected());
    }
    Ok(())
}
async fn lock_session(
    tx: &mut Transaction<'_, Postgres>,
    scope: SessionDeliveryScope,
) -> Result<(), sqlx::Error> {
    let active: Option<uuid::Uuid> = sqlx::query_scalar("SELECT id FROM auth_sessions WHERE id=$1 AND participant_id=$2 AND revoked_at IS NULL FOR UPDATE")
        .bind(scope.session_id.to_uuid()).bind(scope.participant_id.to_uuid()).fetch_optional(&mut **tx).await?;
    if active.is_none() {
        return Err(rejected());
    }
    timely(tx, scope).await
}
async fn live_after_wait(
    tx: &mut Transaction<'_, Postgres>,
    scope: SessionDeliveryScope,
) -> Result<bool, sqlx::Error> {
    match timely(tx, scope).await {
        Ok(()) => Ok(true),
        Err(sqlx::Error::Protocol(_)) => Ok(false),
        Err(error) => Err(error),
    }
}

async fn timely(
    tx: &mut Transaction<'_, Postgres>,
    scope: SessionDeliveryScope,
) -> Result<(), sqlx::Error> {
    let valid: bool = sqlx::query_scalar("SELECT $3 > clock_timestamp() AND NOT EXISTS(SELECT 1 FROM auth_sessions s JOIN revoked_tokens r ON r.token_hash=s.token_hash WHERE s.id=$1 AND s.participant_id=$2)")
        .bind(scope.session_id.to_uuid()).bind(scope.participant_id.to_uuid()).bind(scope.access_expires_at).fetch_one(&mut **tx).await?;
    if !valid {
        return Err(rejected());
    }
    Ok(())
}
