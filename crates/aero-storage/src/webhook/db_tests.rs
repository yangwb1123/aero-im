use super::*;
use crate::webhook::breaker::{BREAKER_BASE_COOLDOWN_SECS, BREAKER_FAILURE_THRESHOLD};
use aero_common::{ParticipantId, RoomId, WorkspaceId};

fn pool() -> PgPool {
    let url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://aero:aero_dev_pw@localhost:5432/aero".into());
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect_lazy(&url)
        .expect("connect_lazy never fails on a well-formed URL")
}

// A throwaway participant + workspace + room so each test is self-contained.
async fn fixture(p: &PgPool) -> (RoomId, ParticipantId) {
    let actor = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', $2)")
        .bind(actor.to_uuid())
        .bind(format!("wh-actor-{actor}"))
        .execute(p)
        .await
        .expect("insert participant");
    let ws = WorkspaceId::new();
    let mut tx = p.begin().await.expect("begin fixture transaction");
    sqlx::query("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES ($1,$2,$3,$4, now())")
            .bind(ws.to_uuid())
            .bind("WH Test WS")
            .bind(format!("wh-{ws}"))
            .bind(actor.to_uuid())
            .execute(&mut *tx)
            .await
            .expect("insert workspace");
    let room = RoomId::new();
    sqlx::query(
            "INSERT INTO rooms (id, kind, created_by, workspace_id, created_at) VALUES ($1,'group',$2,$3, now())",
        )
        .bind(room.to_uuid())
        .bind(actor.to_uuid())
        .bind(ws.to_uuid())
        .execute(&mut *tx)
        .await
        .expect("insert room");
    sqlx::query(
        "INSERT INTO workspace_members (workspace_id, participant_id, role)
             VALUES ($1, $2, 'owner')",
    )
    .bind(ws.to_uuid())
    .bind(actor.to_uuid())
    .execute(&mut *tx)
    .await
    .expect("join workspace");
    sqlx::query(
        "INSERT INTO room_members (room_id, participant_id, role)
             VALUES ($1, $2, 'owner')",
    )
    .bind(room.to_uuid())
    .bind(actor.to_uuid())
    .execute(&mut *tx)
    .await
    .expect("join room");
    tx.commit().await.expect("commit fixture transaction");
    (room, actor)
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn webhook_incoming_create_find_revoke() {
    let p = pool();
    let repo = WebhookRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;

    let token = generate_token();
    let hash = hash_token(&token);
    let created = repo
        .create_incoming(room, "CI webhook bot", &hash, Some("CI hook"), actor)
        .await
        .unwrap();

    // Found by the hash of the presented token, active.
    let found = repo
        .find_incoming_by_token_hash(&hash)
        .await
        .unwrap()
        .expect("hook exists");
    assert_eq!(found.id, created.webhook_id);
    assert_eq!(found.room_id, room);
    assert_eq!(found.bot_id, created.bot_id);
    assert!(!found.revoked);

    // A different token's hash resolves to nothing.
    assert!(repo
        .find_incoming_by_token_hash(&hash_token("wrong"))
        .await
        .unwrap()
        .is_none());

    // Listing surfaces it (without token/hash).
    let list = repo.list_incoming(room).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, created.webhook_id);

    // Revoke flips the flag; the lookup now reports revoked.
    assert_eq!(
        repo.revoke_incoming_and_cleanup(created.webhook_id, actor)
            .await
            .unwrap(),
        (room, created.bot_id)
    );
    let after = repo
        .find_incoming_by_token_hash(&hash)
        .await
        .unwrap()
        .unwrap();
    assert!(after.revoked);
    // Idempotent: a second revoke repeats the already-empty cleanup.
    assert_eq!(
        repo.revoke_incoming_and_cleanup(created.webhook_id, actor)
            .await
            .unwrap(),
        (room, created.bot_id)
    );
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn webhook_outgoing_create_list_and_filter() {
    let p = pool();
    let repo = WebhookRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;

    // One all-events hook, one filtered to {message}.
    let secret_all = generate_secret();
    repo.create_outgoing(
        room,
        "https://all.test",
        &secret_all,
        &[],
        Some("all"),
        actor,
    )
    .await
    .unwrap();
    let secret_msg = generate_secret();
    let filtered_id = repo
        .create_outgoing(
            room,
            "https://msg.test",
            &secret_msg,
            &["message".to_string()],
            Some("msg-only"),
            actor,
        )
        .await
        .unwrap();

    // Listing (no secrets) shows both.
    let list = repo.list_outgoing(room).await.unwrap();
    assert_eq!(list.len(), 2);

    // A "message" event hits both targets.
    let on_message = repo
        .list_outgoing_for_room_event(room, "message")
        .await
        .unwrap();
    assert_eq!(on_message.len(), 2);
    assert!(on_message.iter().any(|t| t.url == "https://all.test"));
    assert!(on_message.iter().any(|t| t.url == "https://msg.test"));

    // A "reaction" event hits only the all-events hook.
    let on_reaction = repo
        .list_outgoing_for_room_event(room, "reaction")
        .await
        .unwrap();
    assert_eq!(on_reaction.len(), 1);
    assert_eq!(on_reaction[0].url, "https://all.test");

    // Revoking the filtered hook removes it from dispatch.
    assert_eq!(
        repo.revoke_outgoing(filtered_id, actor).await.unwrap(),
        room
    );
    let on_message_after = repo
        .list_outgoing_for_room_event(room, "message")
        .await
        .unwrap();
    assert_eq!(on_message_after.len(), 1);
    assert_eq!(on_message_after[0].url, "https://all.test");
}

/// The circuit-breaker columns (0129) round-trip: a fresh hook loads closed
/// (0 failures, no `open_until`); `record_breaker` persists an open state that
/// both load paths (`list_outgoing_for_room_event` + `outgoing_target`) read
/// back; a subsequent close clears it.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn webhook_breaker_state_round_trips() {
    let p = pool();
    let repo = WebhookRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;

    let secret = generate_secret();
    let id = repo
        .create_outgoing(room, "https://brk.test", &secret, &[], Some("brk"), actor)
        .await
        .unwrap();

    // Fresh hook: breaker closed.
    let fresh = repo.outgoing_target(id).await.unwrap().expect("target");
    assert_eq!(fresh.breaker, BreakerState::default());
    assert!(!fresh.breaker.is_open_at(1_000_000));

    // Open it (5 failures, open until t=2_000_000) and read back via BOTH paths.
    let open = BreakerState {
        failures: 5,
        open_until: Some(2_000_000),
    };
    repo.record_breaker(id, open).await.unwrap();

    let via_target = repo.outgoing_target(id).await.unwrap().expect("target");
    assert_eq!(via_target.breaker, open);
    assert!(via_target.breaker.is_open_at(1_999_999));
    assert!(!via_target.breaker.is_open_at(2_000_000));

    let via_list = repo
        .list_outgoing_for_room_event(room, "message")
        .await
        .unwrap();
    let hit = via_list.iter().find(|t| t.id == id).expect("listed");
    assert_eq!(hit.breaker, open);

    // Close it again (success) → both columns reset.
    repo.record_breaker(id, BreakerState::default())
        .await
        .unwrap();
    let closed = repo.outgoing_target(id).await.unwrap().expect("target");
    assert_eq!(closed.breaker, BreakerState::default());
}

/// `apply_breaker_outcome` folds over the CURRENT persisted row (not a passed-in
/// snapshot), so repeated failures ACCUMULATE rather than each writing
/// `snapshot+1`. This is the property that defeats the read-modify-write lost
/// update: N folds advance the counter by N, and a success resets it.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn apply_breaker_outcome_folds_fresh_state_and_accumulates() {
    let p = pool();
    let repo = WebhookRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;
    let id = repo
        .create_outgoing(
            room,
            "https://atomic.test",
            &generate_secret(),
            &[],
            Some("a"),
            actor,
        )
        .await
        .unwrap();

    // Fold THRESHOLD generic failures; each reads the fresh row, so the count
    // climbs 1..=THRESHOLD and the breaker opens exactly at the threshold.
    let mut last = BreakerState::default();
    for _ in 0..BREAKER_FAILURE_THRESHOLD {
        last = repo
            .apply_breaker_outcome(id, DeliveryOutcome::Failure, 1_000)
            .await
            .unwrap();
    }
    assert_eq!(
        last.failures, BREAKER_FAILURE_THRESHOLD,
        "N folds → N failures, not 1"
    );
    assert!(last.is_open_at(1_000), "opened at the threshold");
    // The persisted row matches what the fold returned (it actually wrote).
    let persisted = repo
        .outgoing_target(id)
        .await
        .unwrap()
        .expect("target")
        .breaker;
    assert_eq!(persisted, last);

    // A 429 with a long cooldown, then a generic failure: the longer gate must
    // survive the failure fold (anti-shortening, now persisted atomically).
    let rl = repo
        .apply_breaker_outcome(
            id,
            DeliveryOutcome::RateLimited {
                retry_after_secs: Some(3000),
            },
            2_000,
        )
        .await
        .unwrap();
    assert_eq!(rl.open_until, Some(2_000 + 3000));
    let after_fail = repo
        .apply_breaker_outcome(id, DeliveryOutcome::Failure, 2_010)
        .await
        .unwrap();
    assert_eq!(
        after_fail.open_until,
        Some(5_000),
        "429 cooldown not shortened by a later failure"
    );

    // Success closes it.
    let ok = repo
        .apply_breaker_outcome(id, DeliveryOutcome::Success, 3_000)
        .await
        .unwrap();
    assert_eq!(ok, BreakerState::default());
    assert_eq!(
        repo.outgoing_target(id).await.unwrap().expect("t").breaker,
        BreakerState::default()
    );
}
