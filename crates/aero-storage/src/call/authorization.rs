use super::{active, direct};
use aero_common::{CallId, CallKind, CallMode, CallSession, Error, ParticipantId, RoomId};
use sqlx::{Postgres, Transaction};

pub(super) async fn lock_effective_call_room(
    tx: &mut Transaction<'_, Postgres>,
    room: RoomId,
    actor: ParticipantId,
) -> aero_common::Result<String> {
    let resolved_kind = sqlx::query_scalar::<_, String>("SELECT kind FROM rooms WHERE id = $1")
        .bind(room.to_uuid())
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| Error::NotFound(format!("room {room}")))?;
    let effective: bool = sqlx::query_scalar("SELECT aero_effective_room_access($1, $2, NULL)")
        .bind(room.to_uuid())
        .bind(actor.to_uuid())
        .fetch_one(&mut **tx)
        .await?;
    if !effective {
        return Err(Error::Forbidden("room access denied".into()));
    }
    let locked_kind =
        sqlx::query_scalar::<_, String>("SELECT kind FROM rooms WHERE id = $1 FOR SHARE")
            .bind(room.to_uuid())
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(|| Error::NotFound(format!("room {room}")))?;
    if locked_kind != resolved_kind {
        return Err(Error::Conflict("room identity changed".into()));
    }
    Ok(locked_kind)
}

pub(super) async fn direct_call_is_blocked(
    tx: &mut Transaction<'_, Postgres>,
    initiator: ParticipantId,
    callees: &[ParticipantId],
) -> Result<bool, sqlx::Error> {
    if callees.is_empty() {
        return Ok(false);
    }
    for callee in callees {
        crate::user_blocks::lock_user_block_pair(tx, initiator, *callee).await?;
    }
    let callee_ids = callees
        .iter()
        .map(aero_common::ParticipantId::to_uuid)
        .collect::<Vec<_>>();
    sqlx::query_scalar(
        r"SELECT EXISTS (
              SELECT 1
                FROM user_blocks
               WHERE (
                         blocker_id = $1
                     AND blocked_id = ANY($2)
                     )
                  OR (
                         blocked_id = $1
                     AND blocker_id = ANY($2)
                     )
          )",
    )
    .bind(initiator.to_uuid())
    .bind(&callee_ids)
    .fetch_one(&mut **tx)
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn insert_call_aggregate(
    tx: &mut Transaction<'_, Postgres>,
    id: CallId,
    room: RoomId,
    initiator: ParticipantId,
    kind: CallKind,
    mode: CallMode,
    callees: &[ParticipantId],
    started_at: time::OffsetDateTime,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        r"INSERT INTO call_sessions
              (id, room_id, initiator, kind, mode, started_at)
          VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id.to_uuid())
    .bind(room.to_uuid())
    .bind(initiator.to_uuid())
    .bind(call_kind_str(kind))
    .bind(call_mode_str(mode))
    .bind(started_at)
    .execute(&mut **tx)
    .await?;

    sqlx::query(
        r"INSERT INTO call_participants
              (call_id, participant_id, role, joined_at)
          VALUES ($1, $2, 'caller', $3)",
    )
    .bind(id.to_uuid())
    .bind(initiator.to_uuid())
    .bind(started_at)
    .execute(&mut **tx)
    .await?;

    for callee in callees {
        sqlx::query(
            r"INSERT INTO call_participants
                  (call_id, participant_id, role, joined_at)
              VALUES ($1, $2, 'callee', $3)
         ON CONFLICT DO NOTHING",
        )
        .bind(id.to_uuid())
        .bind(callee.to_uuid())
        .bind(started_at)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

pub(super) async fn lock_authorized_joinable_call(
    tx: &mut Transaction<'_, Postgres>,
    id: CallId,
    actor: ParticipantId,
    expected_room: RoomId,
    required_mode: CallMode,
) -> aero_common::Result<CallSession> {
    let resolved_room =
        sqlx::query_scalar::<_, uuid::Uuid>("SELECT room_id FROM call_sessions WHERE id = $1")
            .bind(id.to_uuid())
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(|| Error::NotFound(format!("call {id}")))?;
    if resolved_room != expected_room.to_uuid() {
        return Err(Error::Forbidden(
            "call does not belong to the claimed room".into(),
        ));
    }
    lock_effective_call_room(tx, expected_room, actor).await?;
    let row = sqlx::query_as::<_, CallRow>(
        r"SELECT id, room_id, initiator, kind, mode, started_at, ended_at, end_reason
            FROM call_sessions
           WHERE id = $1
             FOR UPDATE",
    )
    .bind(id.to_uuid())
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| Error::NotFound(format!("call {id}")))?;
    let call = CallSession::from(row);
    validate_locked_call(&call, expected_room, Some(required_mode))?;
    Ok(call)
}

pub(crate) async fn lock_authorized_active_call(
    tx: &mut Transaction<'_, Postgres>,
    id: CallId,
    actor: ParticipantId,
    expected_room: RoomId,
    required_mode: Option<CallMode>,
    recipient: Option<ParticipantId>,
) -> aero_common::Result<CallSession> {
    let resolved_room =
        sqlx::query_scalar::<_, uuid::Uuid>("SELECT room_id FROM call_sessions WHERE id = $1")
            .bind(id.to_uuid())
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(|| Error::NotFound(format!("call {id}")))?;
    if resolved_room != expected_room.to_uuid() {
        return Err(Error::Forbidden(
            "call does not belong to the claimed room".into(),
        ));
    }

    let mut authorized_participants = vec![actor];
    if let Some(recipient) = recipient {
        if recipient != actor {
            authorized_participants.push(recipient);
        }
    }
    authorized_participants.sort_unstable_by_key(aero_common::ParticipantId::to_uuid);
    for participant in &authorized_participants {
        lock_effective_call_room(tx, expected_room, *participant).await?;
    }

    let row = sqlx::query_as::<_, CallRow>(
        r"SELECT id, room_id, initiator, kind, mode, started_at, ended_at, end_reason
            FROM call_sessions
           WHERE id = $1
             FOR UPDATE",
    )
    .bind(id.to_uuid())
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| Error::NotFound(format!("call {id}")))?;
    let call = CallSession::from(row);
    validate_locked_call(&call, expected_room, required_mode)?;
    if call.mode == CallMode::P2p && direct::managed_call_exists(tx, id).await? {
        return Err(Error::Forbidden("use the direct call protocol".into()));
    }

    let participant_ids = authorized_participants
        .iter()
        .map(aero_common::ParticipantId::to_uuid)
        .collect::<Vec<_>>();
    let active_legs = sqlx::query_as::<_, (uuid::Uuid, Option<time::OffsetDateTime>)>(
        r"SELECT participant_id, left_at
            FROM call_participants
           WHERE call_id = $1
             AND participant_id = ANY($2)
           ORDER BY participant_id
             FOR UPDATE",
    )
    .bind(id.to_uuid())
    .bind(&participant_ids)
    .fetch_all(&mut **tx)
    .await?;
    if active_legs.len() != participant_ids.len()
        || active_legs.iter().any(|(_, left_at)| left_at.is_some())
    {
        return Err(Error::Forbidden("not an active call participant".into()));
    }
    Ok(call)
}

pub(crate) async fn lock_authorized_legacy_call(
    tx: &mut Transaction<'_, Postgres>,
    id: CallId,
    actor: ParticipantId,
    room: RoomId,
    required_mode: Option<CallMode>,
    recipient: Option<ParticipantId>,
) -> aero_common::Result<CallSession> {
    let call = lock_authorized_active_call(tx, id, actor, room, required_mode, recipient).await?;
    if call.mode == CallMode::Sfu && active::managed_group_exists(tx, id).await? {
        return Err(Error::Forbidden("use the group call protocol".into()));
    }
    Ok(call)
}

fn validate_locked_call(
    call: &CallSession,
    expected_room: RoomId,
    required_mode: Option<CallMode>,
) -> aero_common::Result<()> {
    if call.room_id != expected_room {
        return Err(Error::Forbidden(
            "call does not belong to the claimed room".into(),
        ));
    }
    if call.ended_at.is_some() {
        return Err(Error::Conflict("call has already ended".into()));
    }
    if required_mode.is_some_and(|mode| call.mode != mode) {
        return Err(Error::Conflict(
            "call mode does not support this operation".into(),
        ));
    }
    Ok(())
}

const fn call_kind_str(kind: CallKind) -> &'static str {
    match kind {
        CallKind::Audio => "audio",
        CallKind::Video => "video",
    }
}

const fn call_mode_str(mode: CallMode) -> &'static str {
    match mode {
        CallMode::P2p => "p2p",
        CallMode::Sfu => "sfu",
    }
}

#[derive(sqlx::FromRow)]
pub(super) struct CallRow {
    id: uuid::Uuid,
    room_id: uuid::Uuid,
    initiator: uuid::Uuid,
    kind: String,
    mode: String,
    started_at: time::OffsetDateTime,
    ended_at: Option<time::OffsetDateTime>,
    end_reason: Option<String>,
}

impl From<CallRow> for CallSession {
    fn from(r: CallRow) -> Self {
        let kind = if r.kind == "video" {
            CallKind::Video
        } else {
            CallKind::Audio
        };
        let mode = if r.mode == "sfu" {
            CallMode::Sfu
        } else {
            CallMode::P2p
        };
        Self {
            id: CallId::from_uuid(r.id),
            room_id: RoomId::from_uuid(r.room_id),
            initiator: ParticipantId::from_uuid(r.initiator),
            kind,
            mode,
            started_at: r.started_at,
            ended_at: r.ended_at,
            end_reason: r.end_reason,
        }
    }
}
