//! Call-session repository (P3/P6).

use aero_common::{CallId, CallKind, CallMode, CallSession, Error, ParticipantId, RoomId};
use sqlx::PgPool;

mod active;
mod authorization;
pub mod direct;
mod group_lease;
mod history;

pub use active::{ActiveSfuCall, GroupJoinScope, GroupLegDeparture};
pub(crate) use authorization::lock_authorized_legacy_call;
use authorization::{
    direct_call_is_blocked, insert_call_aggregate, lock_authorized_active_call,
    lock_authorized_joinable_call, lock_effective_call_room, CallRow,
};
pub(crate) use group_lease::erase_group_socket_bindings;
pub use group_lease::GROUP_SOCKET_LEASE;

#[derive(Clone)]
pub struct CallRepo {
    pool: PgPool,
}

impl CallRepo {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub async fn start(
        &self,
        id: CallId,
        room: RoomId,
        initiator: ParticipantId,
        kind: CallKind,
        mode: CallMode,
        callees: &[ParticipantId],
    ) -> Result<CallSession, sqlx::Error> {
        let started_at = time::OffsetDateTime::now_utc();
        let kind_s = match kind {
            CallKind::Audio => "audio",
            CallKind::Video => "video",
        };
        let mode_s = match mode {
            CallMode::P2p => "p2p",
            CallMode::Sfu => "sfu",
        };

        let mut tx = self.pool.begin().await?;
        sqlx::query(
            r"INSERT INTO call_sessions (id, room_id, initiator, kind, mode, started_at)
               VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(id.to_uuid())
        .bind(room.to_uuid())
        .bind(initiator.to_uuid())
        .bind(kind_s)
        .bind(mode_s)
        .bind(started_at)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            r"INSERT INTO call_participants (call_id, participant_id, role, joined_at)
               VALUES ($1, $2, 'caller', $3) ON CONFLICT DO NOTHING",
        )
        .bind(id.to_uuid())
        .bind(initiator.to_uuid())
        .bind(started_at)
        .execute(&mut *tx)
        .await?;

        for callee in callees {
            sqlx::query(
                r"INSERT INTO call_participants (call_id, participant_id, role, joined_at)
                   VALUES ($1, $2, 'callee', $3) ON CONFLICT DO NOTHING",
            )
            .bind(id.to_uuid())
            .bind(callee.to_uuid())
            .bind(started_at)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;

        Ok(CallSession {
            id,
            room_id: room,
            initiator,
            kind,
            mode,
            started_at,
            ended_at: None,
            end_reason: None,
        })
    }

    /// Start a user-authored call under the same transaction that proves the
    /// initiator's effective room access and snapshots the callee roster.
    ///
    /// The authorization helper owns the global workspace -> room -> membership
    /// lock order. Room membership revocation therefore either commits first
    /// and rejects this write, or waits until the complete call aggregate has
    /// committed. Direct-call block state is checked before any row is inserted.
    pub async fn start_authorized(
        &self,
        id: CallId,
        room: RoomId,
        initiator: ParticipantId,
        kind: CallKind,
        mode: CallMode,
    ) -> aero_common::Result<(CallSession, Vec<ParticipantId>)> {
        self.start_authorized_inner(id, room, initiator, kind, mode, true)
            .await
    }

    /// Create the durable root for a server-minted group-call id.
    ///
    /// Unlike an ordinary invite, this records only the creator. Other room
    /// members become active legs when they explicitly join.
    pub async fn start_group_authorized(
        &self,
        id: CallId,
        room: RoomId,
        initiator: ParticipantId,
        kind: CallKind,
    ) -> aero_common::Result<CallSession> {
        let (call, _) = self
            .start_authorized_inner(id, room, initiator, kind, CallMode::Sfu, false)
            .await?;
        Ok(call)
    }

    async fn start_authorized_inner(
        &self,
        id: CallId,
        room: RoomId,
        initiator: ParticipantId,
        kind: CallKind,
        mode: CallMode,
        include_room_members: bool,
    ) -> aero_common::Result<(CallSession, Vec<ParticipantId>)> {
        let mut tx = self.pool.begin().await?;
        let room_kind = lock_effective_call_room(&mut tx, room, initiator).await?;

        let mut callees = if include_room_members {
            sqlx::query_scalar::<_, uuid::Uuid>(
                r"SELECT participant_id
                    FROM room_members
                   WHERE room_id = $1
                     AND participant_id <> $2
                   ORDER BY participant_id",
            )
            .bind(room.to_uuid())
            .bind(initiator.to_uuid())
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .map(ParticipantId::from_uuid)
            .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        callees.sort_unstable_by_key(aero_common::ParticipantId::to_uuid);

        if room_kind == "direct" && direct_call_is_blocked(&mut tx, initiator, &callees).await? {
            return Err(Error::Forbidden("blocked".into()));
        }

        let started_at = time::OffsetDateTime::now_utc();
        insert_call_aggregate(
            &mut tx, id, room, initiator, kind, mode, &callees, started_at,
        )
        .await?;
        tx.commit().await?;

        Ok((
            CallSession {
                id,
                room_id: room,
                initiator,
                kind,
                mode,
                started_at,
                ended_at: None,
                end_reason: None,
            },
            callees,
        ))
    }

    /// Authorize an active call operation without changing durable state.
    ///
    /// This is the transaction fence for ICE/offer/caption/roster relay and WS
    /// preflight. `recipient`, when present, must also retain effective room
    /// access and an active call leg.
    pub async fn authorize_active(
        &self,
        id: CallId,
        actor: ParticipantId,
        expected_room: RoomId,
        required_mode: Option<CallMode>,
        recipient: Option<ParticipantId>,
    ) -> aero_common::Result<CallSession> {
        let mut tx = self.pool.begin().await?;
        let call = lock_authorized_active_call(
            &mut tx,
            id,
            actor,
            expected_room,
            required_mode,
            recipient,
        )
        .await?;
        tx.commit().await?;
        Ok(call)
    }

    /// Check legacy signaling privilege under the same call lock as the live
    /// leg. Managed calls use their connection-owned control protocol.
    pub async fn authorize_legacy_active(
        &self,
        id: CallId,
        actor: ParticipantId,
        room: RoomId,
        mode: Option<CallMode>,
        recipient: Option<ParticipantId>,
    ) -> aero_common::Result<CallSession> {
        let mut tx = self.pool.begin().await?;
        let call = lock_authorized_legacy_call(&mut tx, id, actor, room, mode, recipient).await?;
        tx.commit().await?;
        Ok(call)
    }

    /// Authorize a prospective SFU joiner against an active canonical call.
    pub async fn authorize_joinable(
        &self,
        id: CallId,
        actor: ParticipantId,
        expected_room: RoomId,
        required_mode: CallMode,
    ) -> aero_common::Result<CallSession> {
        let mut tx = self.pool.begin().await?;
        let call =
            lock_authorized_joinable_call(&mut tx, id, actor, expected_room, required_mode).await?;
        tx.commit().await?;
        Ok(call)
    }

    /// Stamp an answer while access, both active legs, and call lifecycle are
    /// held by one transaction.
    pub async fn answer_authorized(
        &self,
        id: CallId,
        actor: ParticipantId,
        recipient: ParticipantId,
        expected_room: RoomId,
    ) -> aero_common::Result<CallSession> {
        let mut tx = self.pool.begin().await?;
        let call =
            lock_authorized_legacy_call(&mut tx, id, actor, expected_room, None, Some(recipient))
                .await?;
        sqlx::query(
            "UPDATE call_sessions
                SET answered_at = COALESCE(answered_at, NOW())
              WHERE id = $1",
        )
        .bind(id.to_uuid())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(call)
    }

    /// Commit the active-to-ended transition under the actor's effective room
    /// access lock. Only one concurrent End can pass the locked lifecycle check.
    pub async fn end_authorized(
        &self,
        id: CallId,
        actor: ParticipantId,
        expected_room: RoomId,
        reason: &str,
    ) -> aero_common::Result<CallSession> {
        let mut tx = self.pool.begin().await?;
        let call =
            lock_authorized_legacy_call(&mut tx, id, actor, expected_room, None, None).await?;
        sqlx::query(
            "UPDATE call_sessions
                SET ended_at = NOW(), end_reason = $2
              WHERE id = $1",
        )
        .bind(id.to_uuid())
        .bind(reason)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(call)
    }

    /// Atomically mark the authenticated participant's active leg as left.
    pub async fn leave_authorized(
        &self,
        id: CallId,
        actor: ParticipantId,
        expected_room: RoomId,
    ) -> aero_common::Result<CallSession> {
        let mut tx = self.pool.begin().await?;
        let call = lock_authorized_legacy_call(
            &mut tx,
            id,
            actor,
            expected_room,
            Some(CallMode::Sfu),
            None,
        )
        .await?;
        sqlx::query(
            "UPDATE call_participants
                SET left_at = NOW()
              WHERE call_id = $1
                AND participant_id = $2
                AND left_at IS NULL",
        )
        .bind(id.to_uuid())
        .bind(actor.to_uuid())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(call)
    }

    /// Mark one exact authenticated SFU leg generation as left.
    ///
    /// Authorization and the generation CAS share the call lifecycle lock, so
    /// the caller may publish Leave only after proving this is still the
    /// current transport incarnation.
    pub async fn leave_authorized_generation(
        &self,
        id: CallId,
        actor: ParticipantId,
        expected_room: RoomId,
        expected_generation: i64,
    ) -> aero_common::Result<CallSession> {
        let mut tx = self.pool.begin().await?;
        let call = lock_authorized_legacy_call(
            &mut tx,
            id,
            actor,
            expected_room,
            Some(CallMode::Sfu),
            None,
        )
        .await?;
        let result = sqlx::query(
            r"UPDATE call_participants
                  SET left_at = NOW()
                WHERE call_id = $1
                  AND participant_id = $2
                  AND leg_generation = $3
                  AND left_at IS NULL",
        )
        .bind(id.to_uuid())
        .bind(actor.to_uuid())
        .bind(expected_generation)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            return Err(Error::Conflict("stale call participant generation".into()));
        }
        tx.commit().await?;
        Ok(call)
    }

    /// Admit or reconnect one SFU participant under commit-time room access.
    pub async fn join_participant_authorized(
        &self,
        id: CallId,
        participant: ParticipantId,
        expected_room: RoomId,
        expected_kind: CallKind,
    ) -> aero_common::Result<CallSession> {
        let (call, _) = self
            .join_participant_authorized_generation(id, participant, expected_room, expected_kind)
            .await?;
        Ok(call)
    }

    /// Admit or reconnect one SFU participant and mint a durable leg
    /// generation under the same commit-time authorization fence.
    ///
    /// A new participant starts at generation 1. Every reconnect, including
    /// one whose previous leg is still active, advances the generation so
    /// delayed cleanup from an older transport cannot close the current leg.
    pub async fn join_participant_authorized_generation(
        &self,
        id: CallId,
        participant: ParticipantId,
        expected_room: RoomId,
        expected_kind: CallKind,
    ) -> aero_common::Result<(CallSession, i64)> {
        self.join_participant_authorized_generation_scoped(
            id,
            participant,
            expected_room,
            expected_kind,
            GroupJoinScope::Legacy,
        )
        .await
    }

    pub async fn join_participant_authorized_generation_scoped(
        &self,
        id: CallId,
        participant: ParticipantId,
        expected_room: RoomId,
        expected_kind: CallKind,
        scope: GroupJoinScope,
    ) -> aero_common::Result<(CallSession, i64)> {
        let mut tx = self.pool.begin().await?;
        if scope != GroupJoinScope::Legacy {
            active::lock_group_call_room(&mut tx, participant, expected_room).await?;
        }
        let call =
            lock_authorized_joinable_call(&mut tx, id, participant, expected_room, CallMode::Sfu)
                .await?;
        if active::managed_group_exists(&mut tx, id).await? != (scope != GroupJoinScope::Legacy) {
            return Err(Error::Forbidden(
                "call belongs to a different group protocol".into(),
            ));
        }
        if call.kind != expected_kind {
            return Err(Error::Conflict("call kind does not match".into()));
        }
        if matches!(scope, GroupJoinScope::Existing(_)) {
            active::require_effective_active_leg(&mut tx, id, expected_room).await?;
        }
        let generation = sqlx::query_scalar::<_, i64>(
            r"INSERT INTO call_participants
                  (call_id, participant_id, role, joined_at, left_at, leg_generation)
              VALUES ($1, $2, $3, NOW(), NULL, 1)
         ON CONFLICT (call_id, participant_id)
         DO UPDATE SET joined_at = EXCLUDED.joined_at,
                       left_at = NULL,
                       leg_generation = call_participants.leg_generation + 1
         RETURNING leg_generation",
        )
        .bind(id.to_uuid())
        .bind(participant.to_uuid())
        .bind(if call.initiator == participant {
            "caller"
        } else {
            "member"
        })
        .fetch_one(&mut *tx)
        .await?;
        if let Some(socket) = scope.socket() {
            group_lease::bind_group_socket_in_tx(&mut tx, id, participant, generation, socket)
                .await?;
        }
        tx.commit().await?;
        Ok((call, generation))
    }

    pub async fn end(&self, id: CallId, reason: &str) -> Result<(), sqlx::Error> {
        self.end_if_active(id, reason).await?;
        Ok(())
    }

    /// Atomically end an active call.
    ///
    /// Returns `true` only for the caller that won the active-to-ended
    /// transition. This lets signaling fail closed when a concurrent end
    /// already committed instead of publishing a second, stale lifecycle
    /// event.
    pub async fn end_if_active(&self, id: CallId, reason: &str) -> Result<bool, sqlx::Error> {
        let result = sqlx::query(
            r"UPDATE call_sessions
                  SET ended_at = NOW(), end_reason = $2
               WHERE id = $1 AND ended_at IS NULL",
        )
        .bind(id.to_uuid())
        .bind(reason)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// Fetch one call session by id.
    ///
    /// The WS SFU signaling path uses this to ensure server-owned media is only
    /// started for an active `mode = 'sfu'` call in the claimed room; existing
    /// P2P/mesh relay frames remain untouched.
    pub async fn get(&self, id: CallId) -> Result<Option<CallSession>, sqlx::Error> {
        let row = sqlx::query_as::<_, CallRow>(
            r"SELECT id, room_id, initiator, kind, mode, started_at, ended_at, end_reason
               FROM call_sessions WHERE id = $1",
        )
        .bind(id.to_uuid())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(CallSession::from))
    }

    /// Whether `participant` belongs to the persisted call roster.
    ///
    /// Direct-call initiators/callees are recorded when the call starts. Group
    /// calls additionally use the live SFU router for joined participants.
    pub async fn is_participant(
        &self,
        id: CallId,
        participant: ParticipantId,
    ) -> Result<bool, sqlx::Error> {
        sqlx::query_scalar::<_, bool>(
            r"SELECT EXISTS(
                   SELECT 1 FROM call_participants
                    WHERE call_id = $1
                      AND participant_id = $2
                      AND left_at IS NULL
               )",
        )
        .bind(id.to_uuid())
        .bind(participant.to_uuid())
        .fetch_one(&self.pool)
        .await
    }

    /// Return the generation of the participant's current active leg.
    ///
    /// Ended calls and legs with `left_at` set have no current generation.
    pub async fn current_participant_generation(
        &self,
        id: CallId,
        participant: ParticipantId,
    ) -> Result<Option<i64>, sqlx::Error> {
        sqlx::query_scalar(
            r"SELECT legs.leg_generation
                FROM call_participants AS legs
                JOIN call_sessions AS calls ON calls.id = legs.call_id
               WHERE legs.call_id = $1
                 AND legs.participant_id = $2
                 AND calls.ended_at IS NULL
                 AND legs.left_at IS NULL",
        )
        .bind(id.to_uuid())
        .bind(participant.to_uuid())
        .fetch_optional(&self.pool)
        .await
    }

    /// Check an exact generation and active/inactive leg state on a canonical
    /// call that has not ended.
    pub async fn participant_generation_matches(
        &self,
        id: CallId,
        participant: ParticipantId,
        generation: i64,
        active: bool,
    ) -> Result<bool, sqlx::Error> {
        sqlx::query_scalar(
            r"SELECT EXISTS(
                   SELECT 1
                     FROM call_participants AS legs
                     JOIN call_sessions AS calls ON calls.id = legs.call_id
                    WHERE legs.call_id = $1
                      AND legs.participant_id = $2
                      AND legs.leg_generation = $3
                      AND calls.ended_at IS NULL
                      AND (legs.left_at IS NULL) = $4
               )",
        )
        .bind(id.to_uuid())
        .bind(participant.to_uuid())
        .bind(generation)
        .bind(active)
        .fetch_one(&self.pool)
        .await
    }

    /// Record an active group-call leg, but only while the canonical call is
    /// still active. Rejoining a previously-left leg clears `left_at`;
    /// reconnecting an already-active leg is idempotent.
    pub async fn join_participant_if_active(
        &self,
        id: CallId,
        participant: ParticipantId,
    ) -> Result<bool, sqlx::Error> {
        let result = sqlx::query(
            r"INSERT INTO call_participants
                   (call_id, participant_id, role, joined_at, left_at)
               SELECT id,
                      $2,
                      CASE WHEN initiator = $2 THEN 'caller' ELSE 'member' END,
                      NOW(),
                      NULL
                 FROM call_sessions
                WHERE id = $1 AND ended_at IS NULL
               ON CONFLICT (call_id, participant_id)
               DO UPDATE SET joined_at = EXCLUDED.joined_at, left_at = NULL
               WHERE call_participants.left_at IS NOT NULL",
        )
        .bind(id.to_uuid())
        .bind(participant.to_uuid())
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(true);
        }
        sqlx::query_scalar::<_, bool>(
            r"SELECT EXISTS(
                   SELECT 1
                     FROM call_sessions AS calls
                     JOIN call_participants AS legs
                       ON legs.call_id = calls.id
                    WHERE calls.id = $1
                      AND calls.ended_at IS NULL
                      AND legs.participant_id = $2
                      AND legs.left_at IS NULL
               )",
        )
        .bind(id.to_uuid())
        .bind(participant.to_uuid())
        .fetch_one(&self.pool)
        .await
    }

    /// Mark a participant's active group-call leg as left. Historical
    /// membership remains available while authorization immediately stops
    /// treating the leg as active.
    pub async fn leave_participant(
        &self,
        id: CallId,
        participant: ParticipantId,
    ) -> Result<(), sqlx::Error> {
        self.leave_participant_if_active(id, participant).await?;
        Ok(())
    }

    /// Compare-and-set an active participant leg to left while serializing
    /// against the call's End transition.
    ///
    /// Returns `true` only when this invocation changed an active leg. The
    /// canonical call row is locked until commit, so an End racing this leave
    /// observes a deterministic before/after order.
    pub async fn leave_participant_if_active(
        &self,
        id: CallId,
        participant: ParticipantId,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        let call_active = sqlx::query_scalar::<_, bool>(
            r"SELECT ended_at IS NULL
                FROM call_sessions
               WHERE id = $1
               FOR UPDATE",
        )
        .bind(id.to_uuid())
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(false);
        if !call_active {
            tx.rollback().await?;
            return Ok(false);
        }
        let result = sqlx::query(
            r"UPDATE call_participants
                  SET left_at = NOW()
                WHERE call_id = $1
                  AND participant_id = $2
                  AND left_at IS NULL",
        )
        .bind(id.to_uuid())
        .bind(participant.to_uuid())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(result.rows_affected() == 1)
    }

    /// Compare-and-set one exact active leg generation to left while
    /// serializing against the canonical call's End transition.
    pub async fn leave_participant_if_generation(
        &self,
        id: CallId,
        participant: ParticipantId,
        generation: i64,
    ) -> Result<bool, sqlx::Error> {
        Ok(self
            .retire_group_leg(id, participant, generation)
            .await?
            .is_some_and(|exit| exit.left))
    }

    /// The room a call belongs to, or `None` if the call id is unknown. Used to
    /// access-gate per-call reads (transcript / recap) against the call's room.
    ///
    /// # Errors
    /// Propagates any [`sqlx::Error`] from the query.
    pub async fn room_id(&self, id: CallId) -> Result<Option<RoomId>, sqlx::Error> {
        let row: Option<(uuid::Uuid,)> =
            sqlx::query_as(r"SELECT room_id FROM call_sessions WHERE id = $1")
                .bind(id.to_uuid())
                .fetch_optional(&self.pool)
                .await?;
        Ok(row.map(|(r,)| RoomId::from_uuid(r)))
    }

    /// Mark a call answered (first answer wins; later answers are no-ops). Lets a
    /// later [`end`](Self::end) distinguish a connected call from a missed one.
    ///
    /// # Errors
    /// Propagates any [`sqlx::Error`] from the update.
    pub async fn mark_answered(&self, id: CallId) -> Result<(), sqlx::Error> {
        self.mark_answered_if_active(id).await?;
        Ok(())
    }

    /// Mark the call answered only if it is still active. Returns whether the
    /// call was active (an already-answered active call also returns `true`).
    pub async fn mark_answered_if_active(&self, id: CallId) -> Result<bool, sqlx::Error> {
        sqlx::query(
            r"UPDATE call_sessions SET answered_at = NOW()
               WHERE id = $1 AND answered_at IS NULL AND ended_at IS NULL",
        )
        .bind(id.to_uuid())
        .execute(&self.pool)
        .await?;
        sqlx::query_scalar::<_, bool>(
            r"SELECT EXISTS(
                   SELECT 1 FROM call_sessions
                    WHERE id = $1 AND ended_at IS NULL AND answered_at IS NOT NULL
               )",
        )
        .bind(id.to_uuid())
        .fetch_one(&self.pool)
        .await
    }

    /// If the call exists and was **never answered**, return its initiator and the
    /// callees (the `role='callee'` participants) so the caller can drop a "missed
    /// call" notice to each. Returns `None` if the call was answered or is unknown.
    ///
    /// # Errors
    /// Propagates any [`sqlx::Error`] from the queries.
    pub async fn unanswered_callees(
        &self,
        id: CallId,
    ) -> Result<Option<(ParticipantId, Vec<ParticipantId>)>, sqlx::Error> {
        let row: Option<(uuid::Uuid,)> = sqlx::query_as(
            r"SELECT initiator FROM call_sessions WHERE id = $1 AND answered_at IS NULL",
        )
        .bind(id.to_uuid())
        .fetch_optional(&self.pool)
        .await?;
        let Some((initiator,)) = row else {
            return Ok(None);
        };
        let callees: Vec<(uuid::Uuid,)> = sqlx::query_as(
            r"SELECT participant_id FROM call_participants WHERE call_id = $1 AND role = 'callee'",
        )
        .bind(id.to_uuid())
        .fetch_all(&self.pool)
        .await?;
        Ok(Some((
            ParticipantId::from_uuid(initiator),
            callees
                .into_iter()
                .map(|(u,)| ParticipantId::from_uuid(u))
                .collect(),
        )))
    }
}

/// PG-gated integration tests live in a submodule to keep production call
/// repository code below the project file-size hard limit.
#[cfg(test)]
#[path = "call/db_tests.rs"]
mod db_tests;

#[cfg(test)]
#[path = "call/security_tests.rs"]
mod security_tests;
