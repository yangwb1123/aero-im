use super::*;
use crate::{ParticipantRepo, ProfileRepo};
use std::time::Duration;

async fn pool() -> PgPool {
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(6)
        .connect(&std::env::var("DATABASE_URL").unwrap())
        .await
        .unwrap()
}
async fn participant(pool: &PgPool) -> ParticipantId {
    let id = ParticipantId::new();
    sqlx::query(
        "INSERT INTO participants (id,kind,display_name,avatar_url) VALUES ($1,'human',$2,$3)",
    )
    .bind(id.to_uuid())
    .bind(format!("Card {id}"))
    .bind("https://tracker.invalid/avatar")
    .execute(pool)
    .await
    .unwrap();
    id
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn directory_public_card_is_minimal_and_handles_missing_and_expired_profile() {
    let pool = pool().await;
    let caller = participant(&pool).await;
    let target = participant(&pool).await;
    let repo = ParticipantCardRepo::new(pool.clone());
    // No shared tenant is necessary: preserve the existing directory-public policy.
    let empty = repo.get_authorized(caller, target).await.unwrap();
    assert_eq!(empty.participant_id, target);
    assert!(empty.title.is_none());
    assert!(empty.updated_at.is_none());
    let json = serde_json::to_value(&empty).unwrap();
    assert!(json.get("email").is_none());
    assert!(json.get("avatar_url").is_none());
    assert!(json.get("created_by").is_none());
    assert!(repo.get_authorized(target, target).await.is_ok());
    let profiles = ProfileRepo::new(pool.clone());
    profiles
        .upsert(
            target,
            Some("<b>Engineer</b>"),
            Some("they/them"),
            Some("UTC"),
            Some("+1 555 0100"),
            None,
        )
        .await
        .unwrap();
    let future = OffsetDateTime::now_utc() + time::Duration::hours(1);
    profiles
        .set_status(target, Some("Working"), Some(":seedling:"), Some(future))
        .await
        .unwrap();
    let live = repo.get_authorized(caller, target).await.unwrap();
    assert_eq!(live.title.as_deref(), Some("<b>Engineer</b>"));
    assert_eq!(live.status_text.as_deref(), Some("Working"));
    let past = OffsetDateTime::now_utc() - time::Duration::seconds(1);
    profiles
        .set_status(target, Some("Expired"), Some(":zzz:"), Some(past))
        .await
        .unwrap();
    let expired = repo.get_authorized(caller, target).await.unwrap();
    assert!(expired.status_text.is_none());
    assert!(expired.status_emoji.is_none());
    assert!(expired.status_expires_at.is_some());
    assert_eq!(
        profiles
            .get(target)
            .await
            .unwrap()
            .unwrap()
            .status_text
            .as_deref(),
        Some("Expired"),
        "read projection must not mutate evidence"
    );
    assert!(matches!(
        repo.get_authorized(caller, ParticipantId::new()).await,
        Err(Error::NotFound(_))
    ));
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn participant_card_waits_for_target_erasure_and_never_serves_a_tombstone() {
    let pool = pool().await;
    let caller = participant(&pool).await;
    let target = participant(&pool).await;
    let repo = ParticipantCardRepo::new(pool.clone());
    let mut tx = pool.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut tx)
        .await
        .unwrap();
    sqlx::query("UPDATE participants SET deleted_at=now() WHERE id=$1")
        .bind(target.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    let mut waiting = tokio::spawn(async move { repo.get_authorized(caller, target).await });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut waiting)
            .await
            .is_err()
    );
    tx.commit().await.unwrap();
    assert!(matches!(waiting.await.unwrap(), Err(Error::NotFound(_))));
    let live = participant(&pool).await;
    ProfileRepo::new(pool.clone())
        .upsert(live, None, None, None, Some("private contact"), None)
        .await
        .unwrap();
    ParticipantRepo::new(pool.clone())
        .delete_participant(live)
        .await
        .unwrap();
    assert!(matches!(
        ParticipantCardRepo::new(pool)
            .get_authorized(caller, live)
            .await,
        Err(Error::NotFound(_))
    ));
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn participant_card_rechecks_the_caller_after_waiting_for_erasure() {
    let pool = pool().await;
    let caller = participant(&pool).await;
    let target = participant(&pool).await;
    let repo = ParticipantCardRepo::new(pool.clone());
    let mut tx = pool.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut tx)
        .await
        .unwrap();
    sqlx::query("UPDATE participants SET deleted_at=now() WHERE id=$1")
        .bind(caller.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    let mut waiting = tokio::spawn(async move { repo.get_authorized(caller, target).await });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut waiting)
            .await
            .is_err()
    );
    tx.commit().await.unwrap();
    assert!(matches!(
        waiting.await.unwrap(),
        Err(Error::Unauthorized(_))
    ));
}
