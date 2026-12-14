//! Strong discovery of currently joinable room SFU calls.

use super::group_lease::bind_group_socket_in_tx;
use super::{
    insert_call_aggregate, lock_effective_call_room, CallId, CallKind, CallMode, CallRepo,
    CallSession, Error, ParticipantId, RoomId,
};
use sqlx::{Postgres, Transaction};
use time::OffsetDateTime;
use uuid::Uuid;

const ACTIVE_CALL_LIMIT: i64 = 20;

#[derive(Debug, serde::Serialize)]
pub struct ActiveSfuCall {
    pub id: CallId,
    pub kind: CallKind,
    #[serde(with = "time::serde::rfc3339")]
    pub started_at: OffsetDateTime,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum GroupJoinScope {
    Legacy,
    New(Uuid),
    Existing(Uuid),
}

impl GroupJoinScope {
    pub(super) const fn socket(self) -> Option<Uuid> {
        match self {
            Self::Legacy => None,
            Self::New(socket) | Self::Existing(socket) => Some(socket),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct GroupLegDeparture {
    pub room_id: RoomId,
    pub left: bool,
    pub ended: bool,
    pub managed: bool,
}

impl CallRepo {
    pub async fn start_room_sfu_authorized(
        &self,
        actor: ParticipantId,
        room: RoomId,
        call: CallId,
        kind: CallKind,
        socket: Uuid,
    ) -> aero_common::Result<(CallSession, i64)> {
        let mut tx = self.pool.begin().await?;
        lock_group_call_room(&mut tx, actor, room).await?;
        let started_at = OffsetDateTime::now_utc();
        insert_call_aggregate(
            &mut tx,
            call,
            room,
            actor,
            kind,
            CallMode::Sfu,
            &[],
            started_at,
        )
        .await?;
        sqlx::query("INSERT INTO managed_group_calls (call_id, lease_required) VALUES ($1, TRUE)")
            .bind(call.to_uuid())
            .execute(&mut *tx)
            .await?;
        let generation: i64 = sqlx::query_scalar(
            "SELECT leg_generation FROM call_participants WHERE call_id = $1 AND participant_id = $2",
        )
        .bind(call.to_uuid())
        .bind(actor.to_uuid())
        .fetch_one(&mut *tx)
        .await?;
        bind_group_socket_in_tx(&mut tx, call, actor, generation, socket).await?;
        tx.commit().await?;
        Ok((
            CallSession {
                id: call,
                room_id: room,
                initiator: actor,
                kind,
                mode: CallMode::Sfu,
                started_at,
                ended_at: None,
                end_reason: None,
            },
            generation,
        ))
    }

    /// Check a running media incarnation against the current primary snapshot.
    /// This does not take governance row locks on every heartbeat.
    pub async fn sfu_media_leg_is_current(
        &self,
        call: CallId,
        actor: ParticipantId,
        generation: i64,
    ) -> Result<bool, sqlx::Error> {
        sqlx::query_scalar(
            "SELECT EXISTS (
                SELECT 1 FROM call_sessions call
                JOIN rooms room ON room.id = call.room_id
                JOIN call_participants leg ON leg.call_id = call.id
                JOIN room_members member ON member.room_id = room.id
                                         AND member.participant_id = leg.participant_id
                LEFT JOIN managed_group_calls managed ON managed.call_id = call.id
                LEFT JOIN managed_group_socket_leases lease ON lease.call_id = leg.call_id
                    AND lease.participant_id = leg.participant_id AND lease.leg_generation = leg.leg_generation
                WHERE call.id = $1 AND call.mode = 'sfu' AND call.ended_at IS NULL
                  AND leg.participant_id = $2 AND leg.leg_generation = $3 AND leg.left_at IS NULL
                  AND aero_participant_has_effective_workspace_access(room.workspace_id, leg.participant_id)
                  AND (managed.call_id IS NULL OR COALESCE(lease.expires_at > clock_timestamp(), NOT managed.lease_required))
            )",
        )
        .bind(call.to_uuid())
        .bind(actor.to_uuid())
        .bind(generation)
        .fetch_one(&self.pool)
        .await
    }

    pub async fn list_active_sfu_for_room(
        &self,
        actor: ParticipantId,
        room: RoomId,
    ) -> aero_common::Result<Vec<ActiveSfuCall>> {
        let mut tx = self.pool.begin().await?;
        lock_group_call_room(&mut tx, actor, room).await?;
        let rows = sqlx::query_as::<_, (Uuid, String, OffsetDateTime)>(
            "SELECT call.id, call.kind, call.started_at
               FROM call_sessions call
               JOIN managed_group_calls managed ON managed.call_id = call.id
               JOIN rooms room ON room.id = call.room_id
              WHERE call.room_id = $1 AND call.mode = 'sfu' AND call.ended_at IS NULL
                AND EXISTS (
                    SELECT 1 FROM call_participants leg
                    JOIN room_members member ON member.room_id = room.id
                                             AND member.participant_id = leg.participant_id
                    LEFT JOIN managed_group_socket_leases lease ON lease.call_id = leg.call_id
                        AND lease.participant_id = leg.participant_id AND lease.leg_generation = leg.leg_generation
                     WHERE leg.call_id = call.id AND leg.left_at IS NULL
                       AND aero_participant_has_effective_workspace_access(room.workspace_id, leg.participant_id)
                       AND COALESCE(lease.expires_at > clock_timestamp(), NOT managed.lease_required)
                )
              ORDER BY call.started_at DESC, call.id DESC LIMIT $2",
        )
        .bind(room.to_uuid())
        .bind(ACTIVE_CALL_LIMIT)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(rows
            .into_iter()
            .map(|(id, kind, started_at)| ActiveSfuCall {
                id: CallId::from_uuid(id),
                kind: if kind == "video" {
                    CallKind::Video
                } else {
                    CallKind::Audio
                },
                started_at,
            })
            .collect())
    }
}

pub(super) async fn managed_group_exists(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM managed_group_calls WHERE call_id = $1)")
        .bind(call.to_uuid())
        .fetch_one(&mut **tx)
        .await
}

pub(super) async fn lock_group_call_room(
    tx: &mut Transaction<'_, Postgres>,
    actor: ParticipantId,
    room: RoomId,
) -> aero_common::Result<()> {
    let kind = lock_effective_call_room(tx, room, actor).await?;
    if !matches!(kind.as_str(), "channel" | "group") {
        return Err(Error::Forbidden(
            "group calls require a channel or group".into(),
        ));
    }
    Ok(())
}

pub(super) async fn require_effective_active_leg(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
    room: RoomId,
) -> aero_common::Result<()> {
    if !has_effective_active_leg(tx, call, room).await? {
        return Err(Error::Conflict(
            "the call has no active participants".into(),
        ));
    }
    Ok(())
}

pub(super) async fn has_effective_active_leg(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
    room: RoomId,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (
            SELECT 1 FROM rooms room
            JOIN room_members member ON member.room_id = room.id
            JOIN call_participants leg ON leg.participant_id = member.participant_id
            JOIN managed_group_calls managed ON managed.call_id = leg.call_id
            LEFT JOIN managed_group_socket_leases lease ON lease.call_id = leg.call_id
                AND lease.participant_id = leg.participant_id AND lease.leg_generation = leg.leg_generation
            WHERE room.id = $2 AND leg.call_id = $1 AND leg.left_at IS NULL
              AND aero_participant_has_effective_workspace_access(room.workspace_id, leg.participant_id)
              AND COALESCE(lease.expires_at > clock_timestamp(), NOT managed.lease_required)
        )",
    )
    .bind(call.to_uuid())
    .bind(room.to_uuid())
    .fetch_one(&mut **tx)
    .await
}

#[cfg(test)]
mod tests;
