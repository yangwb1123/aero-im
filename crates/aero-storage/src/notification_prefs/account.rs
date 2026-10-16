//! Account-only preferences: fence GDPR tombstones without taking room locks.
use super::{DndSnooze, NotificationPrefsRepo, MINUTES_PER_DAY};
use aero_common::{Error, ParticipantId};
use sqlx::{Postgres, Transaction};

/// Daily UTC window. End 1440 is 24:00, not a start minute. Equal bounds are
/// intentionally empty; both absent clears the recurring window only.
pub fn validate_dnd_bounds(start: Option<i32>, end: Option<i32>) -> Result<(), Error> {
    match (start, end) {
        (None, None) => Ok(()),
        (Some(start), Some(end))
            if (0..MINUTES_PER_DAY).contains(&start) && (0..=MINUTES_PER_DAY).contains(&end) =>
        {
            Ok(())
        }
        _ => Err(Error::Invalid(
            "provide both DND bounds: start 0..1439, end 0..1440; or both null".into(),
        )),
    }
}
async fn lock_active_account(
    tx: &mut Transaction<'_, Postgres>,
    participant: ParticipantId,
) -> Result<(), Error> {
    let active = sqlx::query_scalar::<_, bool>(
        "SELECT deleted_at IS NULL FROM participants WHERE id = $1 FOR SHARE",
    )
    .bind(participant.to_uuid())
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or(false);
    if !active {
        return Err(Error::Unauthorized("active account required".into()));
    }
    Ok(())
}
impl NotificationPrefsRepo {
    /// Caller-private, constant-size snapshot. A room inventory is deliberately
    /// not read here. The account lock is held through commit, including while
    /// waiting for a concurrent preference write or erasure.
    pub async fn account_preferences_authorized(
        &self,
        participant: ParticipantId,
    ) -> Result<DndSnooze, Error> {
        let mut tx = self.pool.begin().await?;
        lock_active_account(&mut tx, participant).await?;
        let row = sqlx::query_as::<_, (Option<i32>, Option<i32>, Option<time::OffsetDateTime>)>(
            "SELECT start_minute, end_minute, snooze_until FROM dnd_settings WHERE participant_id = $1 FOR SHARE")
            .bind(participant.to_uuid()).fetch_optional(&mut *tx).await?;
        tx.commit().await?;
        Ok(
            row.map_or_else(DndSnooze::default, |(start, end, snooze_until)| DndSnooze {
                dnd: start.zip(end),
                snooze_until,
            }),
        )
    }
    /// Update only the daily window under the live-account fence; snooze is
    /// preserved. Fixed bounds replay without resetting a relative duration.
    pub async fn set_dnd_authorized(
        &self,
        participant: ParticipantId,
        start: Option<i32>,
        end: Option<i32>,
    ) -> Result<(), Error> {
        validate_dnd_bounds(start, end)?;
        let mut tx = self.pool.begin().await?;
        lock_active_account(&mut tx, participant).await?;
        sqlx::query("INSERT INTO dnd_settings (participant_id, start_minute, end_minute, updated_at) VALUES ($1,$2,$3,now())
                    ON CONFLICT (participant_id) DO UPDATE SET start_minute=EXCLUDED.start_minute, end_minute=EXCLUDED.end_minute, updated_at=now()")
            .bind(participant.to_uuid()).bind(start).bind(end).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }
    /// Update only the absolute snooze instant under the live-account fence;
    /// daily DND is preserved. An expired retry is rejected, never re-timed.
    pub async fn set_snooze_authorized(
        &self,
        participant: ParticipantId,
        until: Option<time::OffsetDateTime>,
    ) -> Result<(), Error> {
        let mut tx = self.pool.begin().await?;
        lock_active_account(&mut tx, participant).await?;
        if until.is_some_and(|until| until <= time::OffsetDateTime::now_utc()) {
            return Err(Error::Invalid("until must be in the future".into()));
        }
        sqlx::query("INSERT INTO dnd_settings (participant_id, snooze_until, updated_at) VALUES ($1,$2,now())
                    ON CONFLICT (participant_id) DO UPDATE SET snooze_until=EXCLUDED.snooze_until, updated_at=now()")
            .bind(participant.to_uuid()).bind(until).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn daily_bounds_allow_full_day_overnight_and_empty_but_not_partial_or_invalid() {
        for (start, end) in [
            (None, None),
            (Some(0), Some(1440)),
            (Some(1320), Some(480)),
            (Some(600), Some(600)),
        ] {
            assert!(validate_dnd_bounds(start, end).is_ok());
        }
        for (start, end) in [
            (Some(0), None),
            (None, Some(0)),
            (Some(-1), Some(0)),
            (Some(1440), Some(1440)),
            (Some(0), Some(1441)),
        ] {
            assert!(validate_dnd_bounds(start, end).is_err());
        }
    }
}
#[cfg(test)]
mod db_tests;
