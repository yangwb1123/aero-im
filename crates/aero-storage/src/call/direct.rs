//! Durable ownership for the socket-bound 1:1 direct-call protocol.

use super::{direct_call_is_blocked, insert_call_aggregate, lock_effective_call_room, CallRepo};
use aero_common::{CallId, CallKind, CallMode, Error, ParticipantId, RoomId};
use sqlx::{Postgres, Transaction};
use std::time::Duration;
use time::OffsetDateTime;
use uuid::Uuid;

mod dispatch;
pub use dispatch::DirectCallTerminalClaim;
#[cfg(test)]
mod tests;

pub const DIRECT_CALL_SOCKET_LEASE: Duration = Duration::from_secs(75);
const RING_LEASE: Duration = Duration::from_secs(40);

#[derive(Clone, Copy)]
pub struct DirectCallKey {
    pub call_id: CallId,
    pub room_id: RoomId,
    pub peer_id: ParticipantId,
}

#[derive(Clone, Copy)]
pub struct DirectCallSocket {
    pub actor: ParticipantId,
    pub socket_id: Uuid,
}

#[derive(Clone, Debug, sqlx::FromRow)]
pub struct DirectCallState {
    call_id: Uuid,
    room_id: Uuid,
    caller_id: Uuid,
    callee_id: Uuid,
    pub caller_socket_id: Uuid,
    pub callee_socket_id: Option<Uuid>,
    pub end_reason: Option<String>,
    ended_at: Option<OffsetDateTime>,
    ring_expires_at: OffsetDateTime,
    caller_expires_at: OffsetDateTime,
    callee_expires_at: Option<OffsetDateTime>,
    sampled_at: OffsetDateTime,
}

const STATE_QUERY: &str =
    "SELECT c.id AS call_id, c.room_id, c.initiator AS caller_id, o.callee_id,
    o.caller_socket_id, o.callee_socket_id, c.end_reason, c.ended_at, o.ring_expires_at,
    o.caller_expires_at, o.callee_expires_at, clock_timestamp() AS sampled_at
    FROM call_sessions c JOIN direct_call_ownership o ON o.call_id = c.id WHERE c.id = $1 AND c.mode = 'p2p'";

impl DirectCallState {
    pub fn call_id(&self) -> CallId {
        CallId::from_uuid(self.call_id)
    }

    pub fn room_id(&self) -> RoomId {
        RoomId::from_uuid(self.room_id)
    }

    pub fn caller(&self) -> ParticipantId {
        ParticipantId::from_uuid(self.caller_id)
    }

    pub fn callee(&self) -> ParticipantId {
        ParticipantId::from_uuid(self.callee_id)
    }

    pub fn ended(&self) -> bool {
        self.ended_at.is_some()
    }

    pub fn live(&self) -> bool {
        !self.ended() && self.expired_reason(self.sampled_at).is_none()
    }

    fn expired_reason(&self, now: OffsetDateTime) -> Option<&'static str> {
        if self.callee_socket_id.is_none() && self.ring_expires_at <= now {
            Some("no_answer")
        } else if self.caller_expires_at <= now
            || self.callee_expires_at.is_some_and(|at| at <= now)
        {
            Some("timeout")
        } else {
            None
        }
    }

    fn require_live(&self, now: OffsetDateTime) -> aero_common::Result<()> {
        if self.ended() || self.expired_reason(now).is_some() {
            return Err(Error::Conflict(
                "direct call already ended or expired".into(),
            ));
        }
        Ok(())
    }

    fn scopes(&self, actor: ParticipantId, key: DirectCallKey) -> bool {
        self.room_id() == key.room_id
            && ((actor == self.caller() && key.peer_id == self.callee())
                || (actor == self.callee() && key.peer_id == self.caller()))
    }

    fn owns(&self, socket: DirectCallSocket) -> bool {
        (socket.actor == self.caller() && socket.socket_id == self.caller_socket_id)
            || (socket.actor == self.callee() && Some(socket.socket_id) == self.callee_socket_id)
    }
}

impl CallRepo {
    pub async fn start_direct_call(
        &self,
        socket: DirectCallSocket,
        room: RoomId,
        peer: ParticipantId,
        kind: CallKind,
        request_id: Uuid,
    ) -> aero_common::Result<DirectCallKey> {
        let mut tx = self.pool.begin().await?;
        authorize_pair(&mut tx, socket.actor, peer, room).await?;
        if direct_call_is_blocked(&mut tx, socket.actor, &[peer]).await? {
            return Err(Error::Forbidden("blocked".into()));
        }
        let call_id = CallId::new();
        let now = database_now(&mut tx).await?;
        insert_call_aggregate(
            &mut tx,
            call_id,
            room,
            socket.actor,
            kind,
            CallMode::P2p,
            &[peer],
            now,
        )
        .await?;
        let result = sqlx::query(
            "INSERT INTO direct_call_ownership
                (call_id, callee_id, caller_socket_id, start_request_id, ring_expires_at, caller_expires_at, next_check_at)
             VALUES ($1,$2,$3,$4,$5,$6,$5)
             ON CONFLICT (caller_socket_id, start_request_id) DO NOTHING",
        )
        .bind(call_id.to_uuid())
        .bind(peer.to_uuid())
        .bind(socket.socket_id)
        .bind(request_id)
        .bind(now + RING_LEASE)
        .bind(now + DIRECT_CALL_SOCKET_LEASE)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() == 0 {
            return Err(Error::Conflict("direct call request already used".into()));
        }
        tx.commit().await?;
        Ok(DirectCallKey {
            call_id,
            room_id: room,
            peer_id: peer,
        })
    }

    pub async fn accept_direct_call(
        &self,
        socket: DirectCallSocket,
        key: DirectCallKey,
        request_id: Uuid,
    ) -> aero_common::Result<()> {
        let mut tx = self.pool.begin().await?;
        authorize_pair(&mut tx, socket.actor, key.peer_id, key.room_id).await?;
        if direct_call_is_blocked(&mut tx, socket.actor, &[key.peer_id]).await? {
            return Err(Error::Forbidden("blocked".into()));
        }
        let (state, now) = authorized_state(&mut tx, socket, key).await?;
        state.require_live(now)?;
        if socket.actor != state.callee() {
            return Err(not_owner());
        }
        if state.callee_socket_id.is_some() {
            return Err(Error::Conflict("direct call already accepted".into()));
        }
        sqlx::query(
            "UPDATE direct_call_ownership
            SET callee_socket_id = $2, accept_request_id = $3,
                callee_expires_at = $4,
                next_check_at = LEAST(caller_expires_at, $4)
            WHERE call_id = $1",
        )
        .bind(key.call_id.to_uuid())
        .bind(socket.socket_id)
        .bind(request_id)
        .bind(now + DIRECT_CALL_SOCKET_LEASE)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE call_sessions SET answered_at = $2 WHERE id = $1")
            .bind(key.call_id.to_uuid())
            .bind(now)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn authorize_direct_call_ice(
        &self,
        socket: DirectCallSocket,
        key: DirectCallKey,
    ) -> aero_common::Result<()> {
        let mut tx = self.pool.begin().await?;
        authorize_pair(&mut tx, socket.actor, key.peer_id, key.room_id).await?;
        let (state, now) = authorized_state(&mut tx, socket, key).await?;
        state.require_live(now)?;
        if !state.owns(socket) || state.callee_socket_id.is_none() {
            return Err(not_owner());
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn renew_direct_call(
        &self,
        socket: DirectCallSocket,
        key: DirectCallKey,
    ) -> aero_common::Result<()> {
        let mut tx = self.pool.begin().await?;
        authorize_pair(&mut tx, socket.actor, key.peer_id, key.room_id).await?;
        let (state, now) = authorized_state(&mut tx, socket, key).await?;
        state.require_live(now)?;
        if !state.owns(socket) {
            return Err(not_owner());
        }
        let expires = now + DIRECT_CALL_SOCKET_LEASE;
        let outbound_expiry = if socket.actor == state.caller() {
            expires
        } else {
            state.caller_expires_at
        };
        let peer_expiry = if socket.actor == state.callee() {
            Some(expires)
        } else {
            state.callee_expires_at
        };
        let next = outbound_expiry.min(peer_expiry.unwrap_or(state.ring_expires_at));
        sqlx::query("UPDATE direct_call_ownership
            SET caller_expires_at = $2, callee_expires_at = $3, next_check_at = $4 WHERE call_id = $1")
            .bind(key.call_id.to_uuid()).bind(outbound_expiry).bind(peer_expiry).bind(next)
            .execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn end_direct_call(
        &self,
        socket: DirectCallSocket,
        key: DirectCallKey,
        reason: &str,
    ) -> aero_common::Result<String> {
        let mut tx = self.pool.begin().await?;
        lock_effective_call_room(&mut tx, key.room_id, socket.actor).await?;
        let (state, now) = authorized_state(&mut tx, socket, key).await?;
        let decline = socket.actor == state.callee()
            && state.callee_socket_id.is_none()
            && matches!(reason, "declined" | "busy" | "media_failed");
        if !state.owns(socket) && !decline {
            return Err(not_owner());
        }
        let ended = finish_locked(&mut tx, &state, now, reason).await?;
        tx.commit().await?;
        Ok(ended)
    }

    /// Close only a call assigned to this server-owned socket even if room
    /// rights were just revoked. This is used by server retirement, never input.
    pub async fn disconnect_direct_call(
        &self,
        socket: DirectCallSocket,
        key: DirectCallKey,
        reason: &str,
    ) -> aero_common::Result<String> {
        let mut tx = self.pool.begin().await?;
        let (state, now) = authorized_state(&mut tx, socket, key).await?;
        if !state.owns(socket) {
            return Err(not_owner());
        }
        let ended = finish_locked(&mut tx, &state, now, reason).await?;
        tx.commit().await?;
        Ok(ended)
    }

    pub async fn direct_call_state(
        &self,
        call: CallId,
    ) -> Result<Option<DirectCallState>, sqlx::Error> {
        sqlx::query_as(STATE_QUERY)
            .bind(call.to_uuid())
            .fetch_optional(&self.pool)
            .await
    }
}

pub(super) async fn managed_call_exists(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM direct_call_ownership WHERE call_id = $1)")
        .bind(call.to_uuid())
        .fetch_one(&mut **tx)
        .await
}

pub(crate) async fn erase_participant_bindings(
    tx: &mut Transaction<'_, Postgres>,
    participant: ParticipantId,
) -> Result<(), sqlx::Error> {
    // Account erasure already holds the workspace and participant lifecycle
    // fences. Acquire canonical call locks before touching their ownership or
    // leg rows, matching socket retirement and expiry's lock order.
    let calls: Vec<Uuid> = sqlx::query_scalar(
        "SELECT session.id FROM call_participants leg
           JOIN direct_call_ownership ownership ON ownership.call_id = leg.call_id
           JOIN call_sessions session ON session.id = ownership.call_id
          WHERE leg.participant_id = $1
          ORDER BY session.id FOR UPDATE OF session",
    )
    .bind(participant.to_uuid())
    .fetch_all(&mut **tx)
    .await?;
    if calls.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "WITH closed AS (
             UPDATE call_sessions
                SET ended_at = clock_timestamp(), end_reason = 'forbidden'
              WHERE id = ANY($1) AND ended_at IS NULL
          RETURNING id, ended_at
         )
         UPDATE call_participants leg SET left_at = closed.ended_at
           FROM closed WHERE leg.call_id = closed.id AND leg.left_at IS NULL",
    )
    .bind(&calls)
    .execute(&mut **tx)
    .await?;
    // The terminal relay item also references these erased socket bindings.
    // The surviving socket retires on its next lease check.
    sqlx::query("DELETE FROM direct_call_ownership WHERE call_id = ANY($1)")
        .bind(&calls)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn authorize_pair(
    tx: &mut Transaction<'_, Postgres>,
    actor: ParticipantId,
    peer: ParticipantId,
    room: RoomId,
) -> aero_common::Result<()> {
    if actor == peer {
        return Err(not_owner());
    }
    let mut parties = [actor, peer];
    parties.sort_unstable_by_key(ParticipantId::to_uuid);
    for participant in parties {
        if lock_effective_call_room(tx, room, participant).await? != "direct" {
            return Err(Error::Forbidden("direct call requires a 1:1 room".into()));
        }
    }
    Ok(())
}

async fn lock_state(
    tx: &mut Transaction<'_, Postgres>,
    call: CallId,
    skip_locked: bool,
) -> aero_common::Result<Option<DirectCallState>> {
    let query = if skip_locked {
        "SELECT id FROM call_sessions WHERE id = $1 FOR UPDATE SKIP LOCKED"
    } else {
        "SELECT id FROM call_sessions WHERE id = $1 FOR UPDATE"
    };
    if sqlx::query_scalar::<_, Uuid>(query)
        .bind(call.to_uuid())
        .fetch_optional(&mut **tx)
        .await?
        .is_none()
    {
        return Ok(None);
    }
    Ok(sqlx::query_as(&format!("{STATE_QUERY} FOR UPDATE OF o"))
        .bind(call.to_uuid())
        .fetch_optional(&mut **tx)
        .await?)
}

async fn authorized_state(
    tx: &mut Transaction<'_, Postgres>,
    socket: DirectCallSocket,
    key: DirectCallKey,
) -> aero_common::Result<(DirectCallState, OffsetDateTime)> {
    let state = lock_state(tx, key.call_id, false)
        .await?
        .filter(|state| state.scopes(socket.actor, key))
        .ok_or_else(not_owner)?;
    Ok((state, database_now(tx).await?))
}

async fn database_now(tx: &mut Transaction<'_, Postgres>) -> Result<OffsetDateTime, sqlx::Error> {
    sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut **tx)
        .await
}

async fn finish_locked(
    tx: &mut Transaction<'_, Postgres>,
    state: &DirectCallState,
    now: OffsetDateTime,
    reason: &str,
) -> aero_common::Result<String> {
    if state.ended() {
        return Ok(state.end_reason.clone().unwrap_or_else(|| "hangup".into()));
    }
    let reason = state.expired_reason(now).unwrap_or(reason);
    sqlx::query("UPDATE call_sessions SET ended_at = $2, end_reason = $3 WHERE id = $1 AND ended_at IS NULL")
        .bind(state.call_id).bind(now).bind(reason).execute(&mut **tx).await?;
    sqlx::query("UPDATE call_participants SET left_at = $2 WHERE call_id = $1 AND left_at IS NULL")
        .bind(state.call_id)
        .bind(now)
        .execute(&mut **tx)
        .await?;
    sqlx::query("UPDATE direct_call_ownership SET next_check_at = NULL WHERE call_id = $1")
        .bind(state.call_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "INSERT INTO direct_call_terminal_outbox (call_id) VALUES ($1) ON CONFLICT DO NOTHING",
    )
    .bind(state.call_id)
    .execute(&mut **tx)
    .await?;
    Ok(reason.into())
}

fn not_owner() -> Error {
    Error::Forbidden("direct call scope or socket does not match".into())
}
