//! Participant directory/profile queries and transaction-owned badge updates.

use aero_common::{Error, Participant, ParticipantId, ParticipantKind, WorkspaceId};

use super::ParticipantRepo;

impl ParticipantRepo {
    /// Substring search over `display_name` + credentials.email. Returns up to
    /// `limit` participants ordered by `display_name`. Excludes soft-removed rows.
    pub async fn search(&self, query: &str, limit: i64) -> Result<Vec<Participant>, sqlx::Error> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let pattern = format!("%{}%", q.replace('%', "\\%"));
        let limit = limit.clamp(1, 50);
        let rows = sqlx::query_as::<
            _,
            (
                uuid::Uuid,
                String,
                String,
                Option<String>,
                Option<uuid::Uuid>,
                time::OffsetDateTime,
            ),
        >(
            r"SELECT DISTINCT p.id, p.kind, p.display_name, p.avatar_url, p.created_by, p.created_at
               FROM participants p
               LEFT JOIN credentials c ON c.participant_id = p.id
               WHERE p.deleted_at IS NULL AND (p.display_name ILIKE $1 OR c.email ILIKE $1)
               ORDER BY p.display_name ASC
               LIMIT $2",
        )
        .bind(&pattern)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, kind, name, avatar, creator, at)| {
                let kind = match kind.as_str() {
                    "human" => ParticipantKind::Human,
                    "agent" => ParticipantKind::Agent,
                    _ => ParticipantKind::Bot,
                };
                Participant {
                    id: ParticipantId::from_uuid(id),
                    kind,
                    display_name: name,
                    avatar_url: avatar,
                    created_by: creator.map(ParticipantId::from_uuid),
                    created_at: at,
                }
            })
            .collect())
    }

    pub async fn list_bots_in_room(
        &self,
        room: aero_common::RoomId,
    ) -> Result<Vec<Participant>, sqlx::Error> {
        let rows = sqlx::query_as::<
            _,
            (
                uuid::Uuid,
                String,
                String,
                Option<String>,
                Option<uuid::Uuid>,
                time::OffsetDateTime,
            ),
        >(
            r"SELECT p.id, p.kind, p.display_name, p.avatar_url, p.created_by, p.created_at
               FROM participants p
               JOIN room_members m ON m.participant_id = p.id
               WHERE m.room_id = $1 AND p.kind IN ('bot','agent') AND p.deleted_at IS NULL",
        )
        .bind(room.to_uuid())
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, kind, name, avatar, creator, at)| {
                let kind = match kind.as_str() {
                    "human" => ParticipantKind::Human,
                    "agent" => ParticipantKind::Agent,
                    _ => ParticipantKind::Bot,
                };
                Participant {
                    id: ParticipantId::from_uuid(id),
                    kind,
                    display_name: name,
                    avatar_url: avatar,
                    created_by: creator.map(ParticipantId::from_uuid),
                    created_at: at,
                }
            })
            .collect())
    }

    /// Patch `display_name` and/or `avatar_url`. Passing `None` for a field leaves
    /// it unchanged. Returns the updated row.
    pub async fn update_profile(
        &self,
        id: ParticipantId,
        display_name: Option<&str>,
        avatar_url: Option<Option<&str>>,
    ) -> Result<Option<Participant>, sqlx::Error> {
        let row = sqlx::query_as::<
            _,
            (
                uuid::Uuid,
                String,
                String,
                Option<String>,
                Option<uuid::Uuid>,
                time::OffsetDateTime,
            ),
        >(
            r"UPDATE participants SET
                 display_name = COALESCE($2, display_name),
                 avatar_url   = CASE
                                  WHEN $3::boolean THEN $4
                                  ELSE avatar_url
                                END
               WHERE id = $1
            RETURNING id, kind, display_name, avatar_url, created_by, created_at",
        )
        .bind(id.to_uuid())
        .bind(display_name)
        .bind(avatar_url.is_some())
        .bind(avatar_url.flatten())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(id, kind, name, avatar, creator, at)| {
            let kind = match kind.as_str() {
                "human" => ParticipantKind::Human,
                "agent" => ParticipantKind::Agent,
                _ => ParticipantKind::Bot,
            };
            Participant {
                id: ParticipantId::from_uuid(id),
                kind,
                display_name: name,
                avatar_url: avatar,
                created_by: creator.map(ParticipantId::from_uuid),
                created_at: at,
            }
        }))
    }

    /// Set or clear the verified badge while `actor` remains an effective
    /// administrator of the platform administration workspace.
    ///
    /// `verified = true` sets `is_verified = TRUE` and records `verified_at = NOW()`.
    /// `verified = false` clears both columns. Idempotent in both directions.
    ///
    /// The authorization fence, active-target lock, badge update, and audit
    /// append commit in one transaction.
    ///
    /// # Errors
    /// Returns [`Error::Forbidden`] unless `actor` remains an effective
    /// Owner/Admin, [`Error::NotFound`] for a missing/deleted target, and
    /// propagates storage errors.
    pub async fn set_verified_authorized(
        &self,
        platform_workspace: WorkspaceId,
        actor: ParticipantId,
        participant: ParticipantId,
        verified: bool,
    ) -> Result<Option<time::OffsetDateTime>, Error> {
        let mut tx = self.pool.begin().await?;
        crate::workspace::authz::assert_effective_admin_in_tx(&mut tx, platform_workspace, actor)
            .await?;
        let active = sqlx::query_scalar::<_, bool>(
            "SELECT deleted_at IS NULL
               FROM participants
              WHERE id = $1
              FOR UPDATE",
        )
        .bind(participant.to_uuid())
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(false);
        if !active {
            return Err(Error::NotFound("active participant".into()));
        }

        let verified_at = sqlx::query_scalar::<_, Option<time::OffsetDateTime>>(
            "UPDATE participants
                SET is_verified = $2,
                    verified_at = CASE
                        WHEN $2 THEN COALESCE(verified_at, clock_timestamp())
                        ELSE NULL
                    END
              WHERE id = $1
          RETURNING verified_at",
        )
        .bind(participant.to_uuid())
        .bind(verified)
        .fetch_one(&mut *tx)
        .await?;
        crate::audit::AuditRepo::append_in_tx(
            &mut tx,
            platform_workspace,
            Some(actor),
            "participant.verified",
            Some(&participant.to_string()),
            serde_json::json!({ "verified": verified }),
        )
        .await?;
        tx.commit().await?;
        Ok(verified_at)
    }
}
