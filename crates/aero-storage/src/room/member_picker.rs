//! Bounded, primary-only identities for a current-room assignee picker.
use super::RoomRepo;
use aero_common::{ParticipantId, RoomId};
use serde::Serialize;

pub const MAX_MEMBER_PAGE_SIZE: i64 = 50;
const MAX_MEMBER_NAME_CHARS: i32 = 80;

/// Deliberately not a Participant: no email, credentials, avatar or profile data.
#[derive(Debug, Serialize)]
pub struct RoomMemberIdentity {
    pub id: ParticipantId,
    pub display_name: String,
}

#[derive(Debug, Serialize)]
pub struct RoomMemberPage {
    pub room_id: RoomId,
    pub members: Vec<RoomMemberIdentity>,
    pub next_after: Option<ParticipantId>,
}

#[derive(Debug, thiserror::Error)]
pub enum MemberPageError {
    #[error("current effective room access required")]
    Forbidden,
    #[error("member page limit must be between 1 and 50")]
    InvalidLimit,
    #[error(transparent)]
    Database(#[from] sqlx::Error),
}

impl RoomRepo {
    /// A keyset page, not an assignment capability or a stable directory snapshot.
    ///
    /// This repo must wrap the primary pool. The canonical helper locks/rechecks
    /// workspace → room → caller edges in separate READ COMMITTED statements,
    /// including after lock waits. The next statement projects current effective
    /// candidates in one batch. No per-participant round trips or global search.
    /// The returned selection is still checked by `TaskRepo` at first commit;
    /// already-committed creation receipts keep their existing replay semantics.
    pub async fn member_picker_page(
        &self,
        room: RoomId,
        actor: ParticipantId,
        after: Option<ParticipantId>,
        limit: i64,
    ) -> Result<RoomMemberPage, MemberPageError> {
        if !(1..=MAX_MEMBER_PAGE_SIZE).contains(&limit) {
            return Err(MemberPageError::InvalidLimit);
        }
        let mut tx = self.pool.begin().await?;
        let access: bool = sqlx::query_scalar("SELECT aero_effective_room_access($1, $2, NULL)")
            .bind(room.to_uuid())
            .bind(actor.to_uuid())
            .fetch_one(&mut *tx)
            .await?;
        if !access {
            return Err(MemberPageError::Forbidden);
        }
        // (room_id, participant_id) is the existing membership primary key.
        // Limit+1 costs at most one extra minimal identity, never an extra query.
        // SQL left() bounds names before allocation/serialization (80 Unicode
        // scalars: <=320 UTF-8 bytes, <=480 bytes even fully JSON-escaped).
        let mut rows = sqlx::query_as::<_, (uuid::Uuid, String)>(
            r"SELECT rm.participant_id, left(p.display_name, $4)
                FROM room_members rm
                JOIN rooms r ON r.id = rm.room_id
                JOIN workspaces w ON w.id = r.workspace_id
                JOIN workspace_members wm
                  ON wm.workspace_id = r.workspace_id
                 AND wm.participant_id = rm.participant_id
                JOIN participants p
                  ON p.id = rm.participant_id AND p.deleted_at IS NULL
                LEFT JOIN workspace_deactivations deactivated
                  ON deactivated.workspace_id = r.workspace_id
                 AND deactivated.participant_id = rm.participant_id
                LEFT JOIN totp_secrets totp ON totp.participant_id = rm.participant_id
               WHERE rm.room_id = $1
                 AND ($2::uuid IS NULL OR rm.participant_id > $2)
                 AND deactivated.participant_id IS NULL
                 AND (p.kind <> 'human' OR NOT w.require_2fa OR COALESCE(totp.activated, false))
               ORDER BY rm.participant_id
               LIMIT $3",
        )
        .bind(room.to_uuid())
        .bind(after.map(|id| id.to_uuid()))
        .bind(limit + 1)
        .bind(MAX_MEMBER_NAME_CHARS)
        .fetch_all(&mut *tx)
        .await?;
        let has_more = rows.len() > usize::try_from(limit).expect("positive bounded limit");
        rows.truncate(usize::try_from(limit).expect("positive bounded limit"));
        let next_after =
            has_more.then(|| ParticipantId::from_uuid(rows.last().expect("nonempty full page").0));
        let members = rows
            .into_iter()
            .map(|(id, display_name)| RoomMemberIdentity {
                id: ParticipantId::from_uuid(id),
                display_name,
            })
            .collect();
        tx.commit().await?;
        Ok(RoomMemberPage {
            room_id: room,
            members,
            next_after,
        })
    }
}

#[cfg(test)]
#[path = "member_picker_tests.rs"]
mod tests;
