//! Internal continuous room-eligibility certificates. Never serialized or
//! supplied by a client. Capture and comparison use the primary canonical
//! transaction fence; equality, not UUID ordering, defines one incarnation.

use aero_common::{ParticipantId, RoomId};
use sqlx::{PgPool, Postgres, Transaction};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryEligibilityCertificate {
    participant: ParticipantId,
    room: RoomId,
    stamp: Stamp,
}

#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
struct Stamp {
    room_incarnation: uuid::Uuid,
    workspace_access: uuid::Uuid,
    workspace_policy: uuid::Uuid,
    participant_security: uuid::Uuid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EligibilityStatus {
    Current,
    Stale,
    Denied,
}

#[derive(Clone)]
pub struct DeliveryEligibilityRepo {
    pool: PgPool,
}

impl DeliveryEligibilityRepo {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Captures at replay START, never at its final barrier. No floor is read,
    /// copied or advanced here, and no business locks survive this operation.
    pub async fn capture(
        &self,
        participant: ParticipantId,
        room: RoomId,
    ) -> Result<Option<DeliveryEligibilityCertificate>, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !allowed(&mut tx, participant, room).await? {
            return Ok(None);
        }
        let stamp = read_locked(&mut tx, participant, room).await?;
        tx.commit().await?;
        Ok(stamp.map(|stamp| DeliveryEligibilityCertificate {
            participant,
            room,
            stamp,
        }))
    }

    pub async fn check(
        &self,
        expected: &DeliveryEligibilityCertificate,
        participant: ParticipantId,
        room: RoomId,
    ) -> Result<EligibilityStatus, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !allowed(&mut tx, participant, room).await? {
            return Ok(EligibilityStatus::Denied);
        }
        let status = compare_locked(&mut tx, expected, participant, room).await?;
        tx.commit().await?;
        Ok(status)
    }
}

async fn allowed(
    tx: &mut Transaction<'_, Postgres>,
    participant: ParticipantId,
    room: RoomId,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT aero_effective_room_access($1, $2)")
        .bind(room.to_uuid())
        .bind(participant.to_uuid())
        .fetch_one(&mut **tx)
        .await
}

/// Caller MUST already hold `aero_effective_room_access`'s workspace/member/
/// participant/room locks in this transaction. The separate statement reads
/// after actual lock waits, including an unchanged-row locker rollback.
pub(crate) async fn compare_locked(
    tx: &mut Transaction<'_, Postgres>,
    expected: &DeliveryEligibilityCertificate,
    participant: ParticipantId,
    room: RoomId,
) -> Result<EligibilityStatus, sqlx::Error> {
    if expected.participant != participant || expected.room != room {
        return Ok(EligibilityStatus::Denied);
    }
    Ok(
        if read_locked(tx, participant, room).await?.as_ref() == Some(&expected.stamp) {
            EligibilityStatus::Current
        } else {
            EligibilityStatus::Stale
        },
    )
}

async fn read_locked(
    tx: &mut Transaction<'_, Postgres>,
    participant: ParticipantId,
    room: RoomId,
) -> Result<Option<Stamp>, sqlx::Error> {
    sqlx::query_as(
        "SELECT rm.delivery_incarnation AS room_incarnation,
                wm.delivery_access_epoch AS workspace_access,
                w.delivery_policy_epoch AS workspace_policy,
                p.delivery_security_epoch AS participant_security
           FROM room_members rm JOIN rooms r ON r.id = rm.room_id
           JOIN workspaces w ON w.id = r.workspace_id
           JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.participant_id = rm.participant_id
           JOIN participants p ON p.id = rm.participant_id
          WHERE rm.room_id = $1 AND rm.participant_id = $2",
    )
    .bind(room.to_uuid())
    .bind(participant.to_uuid())
    .fetch_optional(&mut **tx)
    .await
}

#[cfg(test)]
mod db_tests;
#[cfg(test)]
mod migration_tests;
