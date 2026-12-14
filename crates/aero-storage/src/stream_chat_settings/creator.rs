use aero_common::{Error, ParticipantId, Result};
use sqlx::{Postgres, Transaction};
use ulid::Ulid;
use uuid::Uuid;

use super::{read_settings, StreamChatSettings, StreamChatSettingsRepo, MAX_SLOW_MODE_SECS};

impl StreamChatSettingsRepo {
    /// Read policy for an active owner's currently public stream from the primary.
    pub async fn get_public_creator_settings(
        &self,
        actor: ParticipantId,
        stream: Ulid,
    ) -> Result<StreamChatSettings> {
        let mut tx = self.pool.begin().await?;
        let stream = Uuid::from_u128(stream.0);
        lock_public_creator_stream(&mut tx, actor, stream, false).await?;
        let settings = read_settings(&mut *tx, stream).await?.unwrap_or_default();
        tx.commit().await?;
        Ok(settings)
    }

    /// Set only the slow-mode interval and compare it with the owner's last read.
    /// Repeating the already applied value leaves the settings row untouched.
    pub async fn set_public_creator_slow_mode(
        &self,
        actor: ParticipantId,
        stream: Ulid,
        expected: i32,
        seconds: i32,
    ) -> Result<StreamChatSettings> {
        if !(0..=MAX_SLOW_MODE_SECS).contains(&seconds)
            || !(0..=MAX_SLOW_MODE_SECS).contains(&expected)
        {
            return Err(Error::Invalid(format!(
                "slow mode must be between 0 and {MAX_SLOW_MODE_SECS} seconds"
            )));
        }
        let mut tx = self.pool.begin().await?;
        let stream = Uuid::from_u128(stream.0);
        lock_public_creator_stream(&mut tx, actor, stream, true).await?;
        let mut settings = read_settings(&mut *tx, stream).await?.unwrap_or_default();
        if settings.slow_mode_secs != seconds {
            if settings.slow_mode_secs != expected {
                return Err(Error::Conflict("stream slow mode changed".into()));
            }
            sqlx::query(
                "INSERT INTO stream_chat_settings (stream_id, slow_mode_secs)
                      VALUES ($1, $2)
                 ON CONFLICT (stream_id) DO UPDATE SET slow_mode_secs = EXCLUDED.slow_mode_secs,
                                                       updated_at = clock_timestamp()",
            )
            .bind(stream)
            .bind(seconds)
            .execute(&mut *tx)
            .await?;
            settings.slow_mode_secs = seconds;
        }
        tx.commit().await?;
        Ok(settings)
    }
}

async fn lock_public_creator_stream(
    tx: &mut Transaction<'_, Postgres>,
    actor: ParticipantId,
    stream: Uuid,
    write: bool,
) -> Result<()> {
    let actor = actor.to_uuid();
    let active: Option<bool> = sqlx::query_scalar(
        "SELECT true FROM participants WHERE id = $1 AND deleted_at IS NULL FOR SHARE",
    )
    .bind(actor)
    .fetch_optional(&mut **tx)
    .await?;
    if active.is_none() {
        return Err(Error::Forbidden("stream owner identity is inactive".into()));
    }
    let query = if write {
        "SELECT true FROM streams WHERE id = $1 AND owner_id = $2 AND room_id IS NULL FOR UPDATE"
    } else {
        "SELECT true FROM streams WHERE id = $1 AND owner_id = $2 AND room_id IS NULL FOR SHARE"
    };
    sqlx::query_scalar::<_, bool>(query)
        .bind(stream)
        .bind(actor)
        .fetch_optional(&mut **tx)
        .await?
        .map(|_| ())
        .ok_or_else(|| Error::NotFound("public live stream".into()))
}
