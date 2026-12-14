use super::{database_now, finish_locked, lock_state, CallId, CallRepo};
use uuid::Uuid;

#[derive(sqlx::FromRow)]
pub struct DirectCallTerminalClaim {
    call_id: Uuid,
    claim_id: Uuid,
}

impl DirectCallTerminalClaim {
    pub fn call_id(&self) -> CallId {
        CallId::from_uuid(self.call_id)
    }
}

impl CallRepo {
    pub async fn expire_direct_calls(&self) -> aero_common::Result<()> {
        let due = sqlx::query_scalar::<_, Uuid>(
            "SELECT call_id FROM direct_call_ownership WHERE next_check_at <= statement_timestamp()
             ORDER BY next_check_at, call_id LIMIT 32",
        )
        .fetch_all(&self.pool)
        .await?;
        for call in due {
            let mut tx = self.pool.begin().await?;
            if let Some(state) = lock_state(&mut tx, CallId::from_uuid(call), true).await? {
                let now = database_now(&mut tx).await?;
                if let Some(reason) = state.expired_reason(now) {
                    finish_locked(&mut tx, &state, now, reason).await?;
                }
                // Older gateways must be drained before enabling managed
                // calls. Even a terminal row written elsewhere must not clog
                // the bounded expiry queue indefinitely.
                if state.ended() {
                    sqlx::query(
                        "UPDATE direct_call_ownership SET next_check_at = NULL WHERE call_id = $1",
                    )
                    .bind(call)
                    .execute(&mut *tx)
                    .await?;
                }
            }
            tx.commit().await?;
        }
        Ok(())
    }

    pub async fn claim_direct_call_terminals(
        &self,
    ) -> Result<Vec<DirectCallTerminalClaim>, sqlx::Error> {
        sqlx::query(
            "UPDATE direct_call_terminal_outbox SET dead_at = clock_timestamp(), claim_id = NULL, claim_until = NULL
              WHERE call_id IN (SELECT call_id FROM direct_call_terminal_outbox
                 WHERE delivered_at IS NULL AND dead_at IS NULL AND attempts >= 8
                   AND (claim_until IS NULL OR claim_until <= clock_timestamp())
                 LIMIT 16 FOR UPDATE SKIP LOCKED)",
        ).execute(&self.pool).await?;
        sqlx::query_as(
            "UPDATE direct_call_terminal_outbox
                SET claim_id = $1, claim_until = clock_timestamp() + interval '45 seconds', attempts = attempts + 1
              WHERE call_id IN (SELECT call_id FROM direct_call_terminal_outbox
                 WHERE delivered_at IS NULL AND dead_at IS NULL AND attempts < 8
                   AND available_at <= clock_timestamp()
                   AND (claim_until IS NULL OR claim_until <= clock_timestamp())
                 ORDER BY available_at, call_id LIMIT 16 FOR UPDATE SKIP LOCKED)
              RETURNING call_id, claim_id",
        ).bind(Uuid::new_v4()).fetch_all(&self.pool).await
    }

    pub async fn settle_direct_call_terminal(
        &self,
        claim: DirectCallTerminalClaim,
        delivered: bool,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE direct_call_terminal_outbox SET claim_id = NULL, claim_until = NULL,
                    delivered_at = CASE WHEN $3 THEN clock_timestamp() END,
                    dead_at = CASE WHEN NOT $3 AND attempts >= 8 THEN clock_timestamp() END,
                    available_at = clock_timestamp() + interval '1 second' * attempts
              WHERE call_id = $1 AND claim_id = $2 AND claim_until > clock_timestamp()",
        )
        .bind(claim.call_id)
        .bind(claim.claim_id)
        .bind(delivered)
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}
