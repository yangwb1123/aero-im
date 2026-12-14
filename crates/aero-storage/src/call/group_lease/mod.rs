//! Managed SFU socket leases and their transactional room notices.

use super::active::{has_effective_active_leg, lock_group_call_room, managed_group_exists};
use super::{CallRepo, GroupLegDeparture};
use crate::EventOutboxRepo;
use aero_common::{CallEvent, CallId, Error, ParticipantId, RoomId, SfuPublisherDescription};
use sqlx::{Postgres, Transaction};
use std::time::Duration;
use uuid::Uuid;

pub const GROUP_SOCKET_LEASE: Duration = Duration::from_secs(75);
const SWEEP_LIMIT: i64 = 32;

#[derive(Clone, Copy)]
enum Retirement {
    Server,
    Socket(Uuid),
    Expired(Uuid),
}

impl Retirement {
    fn socket(self) -> Option<Uuid> {
        match self {
            Self::Server => None,
            Self::Socket(socket) | Self::Expired(socket) => Some(socket),
        }
    }
}

pub(super) async fn bind_group_socket_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
    actor: ParticipantId,
    generation: i64,
    socket: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO managed_group_socket_leases (call_id, participant_id, socket_id, leg_generation, expires_at)
         VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5))
         ON CONFLICT (call_id, participant_id) DO UPDATE SET socket_id = EXCLUDED.socket_id,
                 leg_generation = EXCLUDED.leg_generation, expires_at = EXCLUDED.expires_at",
    )
    .bind(call.to_uuid()).bind(actor.to_uuid()).bind(socket).bind(generation)
    .bind(GROUP_SOCKET_LEASE.as_secs_f64()).execute(&mut **tx).await?;
    Ok(())
}

impl CallRepo {
    pub async fn renew_group_socket(
        &self,
        call: CallId,
        room: RoomId,
        actor: ParticipantId,
        generation: i64,
        socket: Uuid,
    ) -> aero_common::Result<()> {
        let mut tx = self.pool.begin().await?;
        lock_group_call_room(&mut tx, actor, room).await?;
        let call_state = lock_call(&mut tx, call, false).await?;
        if call_state != Some((room, true))
            || lock_leg(&mut tx, call, actor, generation).await? != Some(true)
        {
            return Err(Error::Conflict("group call leg is no longer active".into()));
        }
        let changed = sqlx::query(
            "UPDATE managed_group_socket_leases SET expires_at = clock_timestamp() + make_interval(secs => $5)
             WHERE call_id = $1 AND participant_id = $2 AND socket_id = $3 AND leg_generation = $4
               AND expires_at > clock_timestamp()",
        )
        .bind(call.to_uuid()).bind(actor.to_uuid()).bind(socket).bind(generation)
        .bind(GROUP_SOCKET_LEASE.as_secs_f64()).execute(&mut *tx).await?;
        if changed.rows_affected() != 1 {
            return Err(Error::Conflict(
                "group call socket lease expired or was replaced".into(),
            ));
        }
        tx.commit().await?;
        Ok(())
    }

    /// Retire a generation already owned by a server task. Legacy SFU legs
    /// retain their existing leave behavior without entering the lease queue.
    pub async fn retire_group_leg(
        &self,
        call: CallId,
        actor: ParticipantId,
        generation: i64,
    ) -> Result<Option<GroupLegDeparture>, sqlx::Error> {
        self.retire_group(call, actor, generation, Retirement::Server)
            .await
    }

    pub async fn retire_group_socket(
        &self,
        call: CallId,
        actor: ParticipantId,
        generation: i64,
        socket: Uuid,
    ) -> Result<Option<GroupLegDeparture>, sqlx::Error> {
        self.retire_group(call, actor, generation, Retirement::Socket(socket))
            .await
    }

    async fn retire_group(
        &self,
        call: CallId,
        actor: ParticipantId,
        generation: i64,
        mode: Retirement,
    ) -> Result<Option<GroupLegDeparture>, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let skip_locked = matches!(mode, Retirement::Expired(_));
        let Some((room, active)) = lock_call(&mut tx, call, skip_locked).await? else {
            return Ok(None);
        };
        if !active {
            delete_socket(&mut tx, call, actor, generation, mode.socket()).await?;
            tx.commit().await?;
            return Ok(None);
        }
        let result = retire_locked(&mut tx, room, call, actor, generation, mode).await?;
        tx.commit().await?;
        Ok(result)
    }

    pub async fn expire_group_socket_leases(&self) -> Result<(), sqlx::Error> {
        let due: Vec<(Uuid, Uuid, Uuid, i64)> = sqlx::query_as(
            "SELECT call_id, participant_id, socket_id, leg_generation
             FROM managed_group_socket_leases WHERE expires_at <= statement_timestamp()
             ORDER BY expires_at, call_id, participant_id LIMIT $1",
        )
        .bind(SWEEP_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        // Do not lock candidate leases during the scan. Renewal, replacement,
        // and sweeping all serialize call -> exact leg -> socket ownership.
        for (call, actor, socket, generation) in due {
            self.retire_group(
                CallId::from_uuid(call),
                ParticipantId::from_uuid(actor),
                generation,
                Retirement::Expired(socket),
            )
            .await?;
        }
        Ok(())
    }
}

async fn lock_call(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
    skip_locked: bool,
) -> Result<Option<(RoomId, bool)>, sqlx::Error> {
    let sql = if skip_locked {
        "SELECT room_id, ended_at IS NULL FROM call_sessions WHERE id = $1 AND mode = 'sfu' FOR UPDATE SKIP LOCKED"
    } else {
        "SELECT room_id, ended_at IS NULL FROM call_sessions WHERE id = $1 AND mode = 'sfu' FOR UPDATE"
    };
    let current: Option<(Uuid, bool)> = sqlx::query_as(sql)
        .bind(call.to_uuid())
        .fetch_optional(&mut **tx)
        .await?;
    Ok(current.map(|(room, active)| (RoomId::from_uuid(room), active)))
}

async fn lock_leg(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
    actor: ParticipantId,
    generation: i64,
) -> Result<Option<bool>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT left_at IS NULL FROM call_participants
        WHERE call_id = $1 AND participant_id = $2 AND leg_generation = $3 FOR UPDATE",
    )
    .bind(call.to_uuid())
    .bind(actor.to_uuid())
    .bind(generation)
    .fetch_optional(&mut **tx)
    .await
}

async fn delete_socket(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
    actor: ParticipantId,
    generation: i64,
    socket: Option<Uuid>,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "DELETE FROM managed_group_socket_leases
        WHERE call_id = $1 AND participant_id = $2 AND leg_generation = $3
          AND ($4::uuid IS NULL OR socket_id = $4)",
    )
    .bind(call.to_uuid())
    .bind(actor.to_uuid())
    .bind(generation)
    .bind(socket)
    .execute(&mut **tx)
    .await?;
    Ok(result.rows_affected() == 1)
}

async fn retire_locked(
    tx: &mut Transaction<'_, Postgres>,
    room: RoomId,
    call: CallId,
    actor: ParticipantId,
    generation: i64,
    mode: Retirement,
) -> Result<Option<GroupLegDeparture>, sqlx::Error> {
    let Some(left) = lock_leg(tx, call, actor, generation).await? else {
        return Ok(None);
    };
    if let Retirement::Expired(socket) = mode {
        let expired: bool = sqlx::query_scalar(
            "SELECT EXISTS (
            SELECT 1 FROM managed_group_socket_leases WHERE call_id = $1 AND participant_id = $2
               AND leg_generation = $3 AND socket_id = $4 AND expires_at <= clock_timestamp())",
        )
        .bind(call.to_uuid())
        .bind(actor.to_uuid())
        .bind(generation)
        .bind(socket)
        .fetch_one(&mut **tx)
        .await?;
        if !expired {
            return Ok(None);
        }
    }
    let removed = delete_socket(tx, call, actor, generation, mode.socket()).await?;
    if mode.socket().is_some() && !removed {
        return Ok(None);
    }
    if left {
        sqlx::query("UPDATE call_participants SET left_at = clock_timestamp() WHERE call_id = $1 AND participant_id = $2")
            .bind(call.to_uuid()).bind(actor.to_uuid()).execute(&mut **tx).await?;
    }
    // A membership trigger can have marked the exact leg left already. That
    // removal still owns the last-leg check with the canonical call locked.
    let managed = managed_group_exists(tx, call).await?;
    let ended = managed && !has_effective_active_leg(tx, call, room).await?;
    if ended {
        let reason = if matches!(mode, Retirement::Expired(_)) {
            "disconnected"
        } else {
            "ended"
        };
        sqlx::query(
            "UPDATE call_sessions SET ended_at = clock_timestamp(), end_reason = $2 WHERE id = $1",
        )
        .bind(call.to_uuid())
        .bind(reason)
        .execute(&mut **tx)
        .await?;
        sqlx::query("UPDATE call_participants SET left_at = clock_timestamp() WHERE call_id = $1 AND left_at IS NULL")
            .bind(call.to_uuid()).execute(&mut **tx).await?;
        sqlx::query("DELETE FROM managed_group_socket_leases WHERE call_id = $1")
            .bind(call.to_uuid())
            .execute(&mut **tx)
            .await?;
        enqueue(
            tx,
            call,
            room,
            CallEvent::End {
                call_id: call,
                room_id: room,
                by: actor,
                reason: reason.into(),
            },
        )
        .await?;
    } else if managed && (left || removed) {
        enqueue(
            tx,
            call,
            room,
            CallEvent::SfuPublisher {
                call_id: call,
                room_id: room,
                publisher: SfuPublisherDescription {
                    participant: actor,
                    tracks: Vec::new(),
                },
                active: false,
                leg_generation: generation,
            },
        )
        .await?;
    }
    Ok(Some(GroupLegDeparture {
        room_id: room,
        left,
        ended,
        managed,
    }))
}

async fn enqueue(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
    room: RoomId,
    event: CallEvent,
) -> Result<(), sqlx::Error> {
    let (aggregate, version): (Uuid, i64) = sqlx::query_as("UPDATE managed_group_calls
        SET control_aggregate_id = COALESCE(control_aggregate_id, gen_random_uuid()), control_version = control_version + 1
        WHERE call_id = $1 RETURNING control_aggregate_id, control_version")
        .bind(call.to_uuid()).fetch_one(&mut **tx).await?;
    EventOutboxRepo::insert_call_control_in_tx(tx, aggregate, version, room, event).await
}

pub(crate) async fn erase_group_socket_bindings(
    tx: &mut Transaction<'_, Postgres>,
    actor: ParticipantId,
) -> Result<(), sqlx::Error> {
    // Lock the managed aggregates in a globally stable order before any leg
    // is removed by the erasure transaction's FK cascade.
    let calls: Vec<(Uuid, Uuid, i64)> = sqlx::query_as(
        "SELECT c.id, c.room_id, leg.leg_generation
        FROM call_sessions c JOIN managed_group_calls managed ON managed.call_id = c.id
        JOIN call_participants leg ON leg.call_id = c.id
        WHERE c.ended_at IS NULL AND leg.participant_id = $1 ORDER BY c.id FOR UPDATE OF c",
    )
    .bind(actor.to_uuid())
    .fetch_all(&mut **tx)
    .await?;
    for (call, room, generation) in calls {
        retire_locked(
            tx,
            RoomId::from_uuid(room),
            CallId::from_uuid(call),
            actor,
            generation,
            Retirement::Server,
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
