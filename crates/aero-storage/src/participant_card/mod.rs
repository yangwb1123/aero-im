//! Minimal public-directory card; never select login email or avatar URLs.
//! Visibility matches the existing authenticated participant/profile reads,
//! not workspace membership. Live caller/target rows are fenced through commit.
use aero_common::{Error, ParticipantId};
use serde::Serialize;
use sqlx::PgPool;
use time::OffsetDateTime;

#[derive(Debug, Serialize)]
pub struct ParticipantCard {
    pub participant_id: ParticipantId,
    pub display_name: String,
    /// Identity kind, not the participant's current workspace role.
    pub kind: String,
    pub title: Option<String>,
    pub pronouns: Option<String>,
    pub timezone: Option<String>,
    pub phone: Option<String>,
    pub status_text: Option<String>,
    pub status_emoji: Option<String>,
    #[serde(with = "time::serde::rfc3339::option")]
    pub status_expires_at: Option<OffsetDateTime>,
    #[serde(with = "time::serde::rfc3339::option")]
    pub updated_at: Option<OffsetDateTime>,
}

#[derive(sqlx::FromRow)]
struct CardRow {
    display_name: String,
    kind: String,
    title: Option<String>,
    pronouns: Option<String>,
    timezone: Option<String>,
    phone: Option<String>,
    status_text: Option<String>,
    status_emoji: Option<String>,
    status_expires_at: Option<OffsetDateTime>,
    updated_at: Option<OffsetDateTime>,
}

#[derive(Clone)]
pub struct ParticipantCardRepo {
    pool: PgPool,
}

impl ParticipantCardRepo {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Fixed-size projection, including a nullable profile for a live identity
    /// that has never saved one. No participant cache or replica is used.
    pub async fn get_authorized(
        &self,
        caller: ParticipantId,
        target: ParticipantId,
    ) -> Result<ParticipantCard, Error> {
        let mut tx = self.pool.begin().await?;
        // Stable order also covers caller == target without lock upgrades.
        let live = sqlx::query_scalar::<_, uuid::Uuid>(
            "SELECT id FROM participants
             WHERE id = ANY($1) AND deleted_at IS NULL ORDER BY id FOR SHARE",
        )
        .bind([caller.to_uuid(), target.to_uuid()])
        .fetch_all(&mut *tx)
        .await?;
        if !live.contains(&caller.to_uuid()) {
            return Err(Error::Unauthorized("active account required".into()));
        }
        if !live.contains(&target.to_uuid()) {
            return Err(Error::NotFound("participant".into()));
        }
        let row = sqlx::query_as::<_, CardRow>(
            "SELECT p.display_name, p.kind, f.title, f.pronouns, f.timezone,
                    f.phone, f.status_text, f.status_emoji, f.status_expires_at, f.updated_at
               FROM participants p LEFT JOIN participant_profiles f ON f.participant_id = p.id
              WHERE p.id = $1",
        )
        .bind(target.to_uuid())
        .fetch_one(&mut *tx)
        .await?;
        let expired = row
            .status_expires_at
            .is_some_and(|until| until <= OffsetDateTime::now_utc());
        let card = ParticipantCard {
            participant_id: target,
            display_name: row.display_name,
            kind: row.kind,
            title: row.title,
            pronouns: row.pronouns,
            timezone: row.timezone,
            phone: row.phone,
            status_text: if expired { None } else { row.status_text },
            status_emoji: if expired { None } else { row.status_emoji },
            status_expires_at: row.status_expires_at,
            updated_at: row.updated_at,
        };
        tx.commit().await?;
        Ok(card)
    }
}

#[cfg(test)]
mod db_tests;
