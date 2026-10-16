//! Canonical access -> original eligibility -> session -> cache -> cursor.
use super::{
    live_after_wait, lock_session, DeliveryCacheContext, DeliveryCacheRepo, MAX_SESSION_CURSORS,
};
use crate::{DeliveryAdvance, DeliveryCursor, DeliveryEligibilityCertificate, EligibilityStatus};
use aero_common::{MessageId, RoomId};

#[derive(sqlx::FromRow)]
struct Row {
    room_id: uuid::Uuid,
    last_delivered_message_id: uuid::Uuid,
    last_delivery_ordinal: i64,
    last_seq: i64,
    updated_at: time::OffsetDateTime,
}
impl DeliveryCacheRepo {
    pub async fn get(
        &self,
        context: DeliveryCacheContext,
        room: RoomId,
    ) -> Result<Option<DeliveryCursor>, sqlx::Error> {
        Ok(self.read(context, Some(room)).await?.pop())
    }
    pub async fn cursors_for(
        &self,
        context: DeliveryCacheContext,
    ) -> Result<Vec<DeliveryCursor>, sqlx::Error> {
        self.read(context, None).await
    }
    async fn read(
        &self,
        context: DeliveryCacheContext,
        room: Option<RoomId>,
    ) -> Result<Vec<DeliveryCursor>, sqlx::Error> {
        let scope = context.session;
        let rows = sqlx::query_as::<_, Row>(
            "SELECT c.room_id,c.last_delivered_message_id,c.last_delivery_ordinal,c.last_seq,c.updated_at
               FROM cache_delivery_cursors c
               JOIN delivery_cache_instances i ON i.id=c.cache_id AND i.participant_id=c.participant_id AND i.session_id=c.session_id
               JOIN auth_sessions s ON s.id=c.session_id AND s.participant_id=c.participant_id
               JOIN participants p ON p.id=c.participant_id AND p.deleted_at IS NULL
              WHERE c.participant_id=$1 AND c.session_id=$2 AND c.cache_id=$3 AND ($4::uuid IS NULL OR c.room_id=$4)
                AND s.revoked_at IS NULL AND $5 > clock_timestamp()
                AND NOT EXISTS(SELECT 1 FROM revoked_tokens r WHERE r.token_hash=s.token_hash)
              ORDER BY c.room_id LIMIT 512")
            .bind(scope.participant_id.to_uuid()).bind(scope.session_id.to_uuid()).bind(context.id)
            .bind(room.map(|r| r.to_uuid())).bind(scope.access_expires_at).fetch_all(&self.pool).await?;
        Ok(rows
            .into_iter()
            .map(|r| DeliveryCursor {
                room_id: RoomId::from_uuid(r.room_id),
                participant_id: scope.participant_id,
                last_delivered_message_id: MessageId::from_uuid(r.last_delivered_message_id),
                last_delivery_ordinal: r.last_delivery_ordinal,
                last_seq: r.last_seq,
                updated_at: r.updated_at,
            })
            .collect())
    }

    pub async fn advance(
        &self,
        context: DeliveryCacheContext,
        expected: &DeliveryEligibilityCertificate,
        room: RoomId,
        message: MessageId,
        ordinal: i64,
        seq: i64,
    ) -> Result<DeliveryAdvance, sqlx::Error> {
        if ordinal <= 0 || seq < 0 {
            return Ok(DeliveryAdvance::NoChange);
        }
        let scope = context.session;
        let mut tx = self.pool.begin().await?;
        let allowed: bool = sqlx::query_scalar("SELECT aero_effective_room_access($1,$2)")
            .bind(room.to_uuid())
            .bind(scope.participant_id.to_uuid())
            .fetch_one(&mut *tx)
            .await?;
        if !allowed {
            return Ok(DeliveryAdvance::AccessDenied);
        }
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
        match lock_session(&mut tx, scope).await {
            Ok(()) => {}
            Err(sqlx::Error::Protocol(_)) => return Ok(DeliveryAdvance::InactiveSession),
            Err(error) => return Err(error),
        }
        let cache: Option<uuid::Uuid> = sqlx::query_scalar("SELECT id FROM delivery_cache_instances WHERE id=$1 AND participant_id=$2 AND session_id=$3 FOR UPDATE")
            .bind(context.id).bind(scope.participant_id.to_uuid()).bind(scope.session_id.to_uuid()).fetch_optional(&mut *tx).await?;
        if cache.is_none() {
            return Ok(DeliveryAdvance::InactiveSession);
        }
        if !live_after_wait(&mut tx, scope).await? {
            return Ok(DeliveryAdvance::InactiveSession);
        }
        // Cumulative per-session bound, NOT 512 rows per cache (512 squared).
        let full: bool = sqlx::query_scalar("SELECT NOT EXISTS(SELECT 1 FROM cache_delivery_cursors WHERE participant_id=$1 AND session_id=$2 AND cache_id=$3 AND room_id=$4) AND (SELECT count(*) FROM cache_delivery_cursors WHERE participant_id=$1 AND session_id=$2)>=$5")
            .bind(scope.participant_id.to_uuid()).bind(scope.session_id.to_uuid()).bind(context.id).bind(room.to_uuid()).bind(MAX_SESSION_CURSORS)
            .fetch_one(&mut *tx).await?;
        if full {
            return Err(sqlx::Error::Protocol(
                "delivery cache cursor limit reached".into(),
            ));
        }
        let result = sqlx::query(
            "INSERT INTO cache_delivery_cursors AS current
                (participant_id,session_id,cache_id,room_id,last_delivered_message_id,last_delivery_ordinal,last_seq,updated_at)
              SELECT $1,$2,$3,$4,m.id,m.delivery_ordinal,$7,now() FROM messages m
               WHERE m.id=$5 AND m.room_id=$4 AND m.delivery_ordinal=$6
              ON CONFLICT(participant_id,session_id,cache_id,room_id) DO UPDATE
                SET last_delivered_message_id=CASE WHEN EXCLUDED.last_delivery_ordinal>current.last_delivery_ordinal THEN EXCLUDED.last_delivered_message_id ELSE current.last_delivered_message_id END,
                    last_delivery_ordinal=GREATEST(current.last_delivery_ordinal,EXCLUDED.last_delivery_ordinal),
                    last_seq=GREATEST(current.last_seq,EXCLUDED.last_seq),updated_at=EXCLUDED.updated_at
              WHERE EXCLUDED.last_delivery_ordinal>current.last_delivery_ordinal OR EXCLUDED.last_seq>current.last_seq")
            .bind(scope.participant_id.to_uuid()).bind(scope.session_id.to_uuid()).bind(context.id).bind(room.to_uuid())
            .bind(message.to_uuid()).bind(ordinal).bind(seq).execute(&mut *tx).await?;
        // Actual DB clock AFTER blocking writes; rollback on expiry.
        if !live_after_wait(&mut tx, scope).await? {
            return Ok(DeliveryAdvance::InactiveSession);
        }
        tx.commit().await?;
        Ok(if result.rows_affected() > 0 {
            DeliveryAdvance::Advanced
        } else {
            DeliveryAdvance::NoChange
        })
    }
}
