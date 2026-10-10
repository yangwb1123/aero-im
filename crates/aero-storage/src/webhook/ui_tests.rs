use super::{WebhookRepo, WebhookWriteError};
use crate::{ParticipantRepo, RoomRepo, WorkspaceRepo};
use aero_common::{ParticipantId, RoomId, RoomKind, WorkspaceId, WorkspaceRole};
use sqlx::PgPool;

async fn fixture() -> (PgPool, WebhookRepo, WorkspaceId, RoomId, ParticipantId) {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(6)
        .connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
        .await
        .unwrap();
    let owner = participant(&pool).await;
    let workspace = WorkspaceRepo::new(pool.clone())
        .create("Hook UI".into(), format!("hook-ui-{owner}"), owner)
        .await
        .unwrap()
        .id;
    let room = RoomRepo::new(pool.clone())
        .create_in_workspace(workspace, RoomKind::Group, Some("Hook room".into()), owner)
        .await
        .unwrap()
        .id;
    (pool.clone(), WebhookRepo::new(pool), workspace, room, owner)
}
async fn participant(pool: &PgPool) -> ParticipantId {
    let id = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', $2)")
        .bind(id.to_uuid())
        .bind(format!("hook-ui-{id}"))
        .execute(pool)
        .await
        .unwrap();
    id
}
async fn member(
    pool: &PgPool,
    workspace: WorkspaceId,
    room: RoomId,
    owner: ParticipantId,
) -> ParticipantId {
    let id = participant(pool).await;
    WorkspaceRepo::new(pool.clone())
        .add_member_authorized(workspace, owner, id, WorkspaceRole::Member)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO room_members (room_id, participant_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(room.to_uuid())
    .bind(id.to_uuid())
    .execute(pool)
    .await
    .unwrap();
    id
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn registration_receipts_serialize_and_never_rotate_or_restore_credentials() {
    let (pool, repo, workspace, room, owner) = fixture().await;
    let key = uuid::Uuid::new_v4();
    let hash_one = format!("{room}-one");
    let hash_two = format!("{room}-two");
    let (one, two) = tokio::join!(
        repo.create_incoming_idempotent(
            room,
            "Stable bot",
            &hash_one,
            Some("stable"),
            owner,
            Some(key)
        ),
        repo.create_incoming_idempotent(
            room,
            "Stable bot",
            &hash_two,
            Some("stable"),
            owner,
            Some(key)
        ),
    );
    let one = one.unwrap();
    let two = two.unwrap();
    assert_eq!(one.0, two.0);
    assert_ne!(one.1, two.1);
    assert!(matches!(
        repo.create_incoming_idempotent(
            room,
            "Changed bot",
            "hash-new",
            Some("stable"),
            owner,
            Some(key)
        )
        .await,
        Err(WebhookWriteError::IdempotencyConflict)
    ));
    let original: String =
        sqlx::query_scalar("SELECT token_hash FROM incoming_webhooks WHERE id = $1")
            .bind(one.0.webhook_id.to_uuid())
            .fetch_one(&pool)
            .await
            .unwrap();
    let out = repo
        .create_outgoing_idempotent(
            room,
            "https://example.test/hook",
            "secret-one",
            &[],
            None,
            owner,
            Some(key),
        )
        .await
        .unwrap();
    let replay = repo
        .create_outgoing_idempotent(
            room,
            "https://example.test/hook",
            "secret-two",
            &[],
            None,
            owner,
            Some(key),
        )
        .await
        .unwrap();
    assert_eq!(out.0, replay.0);
    assert!(out.1);
    assert!(!replay.1);
    let stored: String = sqlx::query_scalar("SELECT secret FROM outgoing_webhooks WHERE id = $1")
        .bind(out.0.to_uuid())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, "secret-one");
    repo.revoke_incoming_and_cleanup(one.0.webhook_id, owner)
        .await
        .unwrap();
    repo.revoke_outgoing(out.0, owner).await.unwrap();
    assert!(
        !repo
            .create_incoming_idempotent(
                room,
                "Stable bot",
                "hash-after-revoke",
                Some("stable"),
                owner,
                Some(key)
            )
            .await
            .unwrap()
            .1
    );
    assert!(
        !repo
            .create_outgoing_idempotent(
                room,
                "https://example.test/hook",
                "secret-after-revoke",
                &[],
                None,
                owner,
                Some(key)
            )
            .await
            .unwrap()
            .1
    );
    let hash: String = sqlx::query_scalar("SELECT token_hash FROM incoming_webhooks WHERE id = $1")
        .bind(one.0.webhook_id.to_uuid())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(hash, original);
    let edges: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_members WHERE participant_id = $1")
            .bind(one.0.bot_id.to_uuid())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(edges, 0);
    let audit: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_events WHERE workspace_id = $1 AND action LIKE 'webhook.%'",
    )
    .bind(workspace.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(audit, 4);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn hook_pages_are_bounded_independent_secret_free_and_currently_authorized() {
    let (pool, repo, workspace, room, owner) = fixture().await;
    for n in 0..3 {
        repo.create_incoming(room, "Page bot", &format!("{room}-hash-{n}"), None, owner)
            .await
            .unwrap();
        repo.create_outgoing(
            room,
            "https://example.test/hook",
            "private-signing-secret",
            &[],
            None,
            owner,
        )
        .await
        .unwrap();
    }
    let first = repo
        .list_page_authorized(room, owner, None, None, 2)
        .await
        .unwrap();
    assert_eq!(first.incoming.len(), 2);
    assert_eq!(first.outgoing.len(), 2);
    let serialized = serde_json::to_string(&first).unwrap();
    for private in ["token", "token_hash", "secret", "private-signing-secret"] {
        assert!(!serialized.contains(private));
    }
    let second = repo
        .list_page_authorized(
            room,
            owner,
            Some(first.incoming[1].id),
            Some(first.outgoing[1].id),
            2,
        )
        .await
        .unwrap();
    assert_eq!(second.incoming.len(), 1);
    assert_eq!(second.outgoing.len(), 1);
    assert!(second.incoming[0].id < first.incoming[1].id);
    assert_eq!(
        repo.list_page_authorized(room, owner, None, None, 0)
            .await
            .unwrap()
            .incoming
            .len(),
        1
    );
    let stranger = participant(&pool).await;
    assert!(matches!(
        repo.list_page_authorized(room, stranger, None, None, 2)
            .await,
        Err(WebhookWriteError::Forbidden)
    ));
    let actor = member(&pool, workspace, room, owner).await;
    sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
        .bind(room.to_uuid())
        .bind(actor.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(
        repo.list_page_authorized(room, actor, None, None, 2).await,
        Err(WebhookWriteError::Forbidden)
    ));
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn registration_receipts_bind_actor_room_and_recheck_access_before_replay() {
    let (pool, repo, workspace, room, owner) = fixture().await;
    let actor = member(&pool, workspace, room, owner).await;
    let key = uuid::Uuid::new_v4();
    let first = repo
        .create_incoming_idempotent(
            room,
            "Scoped",
            &format!("{room}-owner-scope-hash"),
            None,
            owner,
            Some(key),
        )
        .await
        .unwrap()
        .0;
    let second = repo
        .create_incoming_idempotent(
            room,
            "Scoped",
            &format!("{room}-actor-scope-hash"),
            None,
            actor,
            Some(key),
        )
        .await
        .unwrap()
        .0;
    assert_ne!(first.webhook_id, second.webhook_id);
    let other = RoomRepo::new(pool.clone())
        .create_in_workspace(workspace, RoomKind::Group, None, owner)
        .await
        .unwrap()
        .id;
    assert_ne!(
        first.webhook_id,
        repo.create_incoming_idempotent(
            other,
            "Scoped",
            &format!("{room}-room-scope-hash"),
            None,
            owner,
            Some(key)
        )
        .await
        .unwrap()
        .0
        .webhook_id
    );
    WorkspaceRepo::new(pool.clone())
        .remove_member_authorized(workspace, owner, actor)
        .await
        .unwrap();
    assert!(matches!(
        repo.create_incoming_idempotent(room, "Scoped", "replay-hash", None, actor, Some(key))
            .await,
        Err(WebhookWriteError::Forbidden)
    ));
    ParticipantRepo::new(pool.clone())
        .delete_participant(actor)
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM collaboration_create_receipts WHERE participant_id = $1",
    )
    .bind(actor.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        count, 0,
        "tombstone cleanup covers the reused receipt table's new kinds"
    );
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn hook_registration_audit_failure_rolls_back_bot_edges_hook_and_receipt() {
    let (pool, repo, workspace, room, owner) = fixture().await;
    let name = format!("hook_fail_{}", workspace.to_string().to_ascii_lowercase());
    let create = format!("CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.workspace_id = '{}'::uuid AND NEW.action = 'webhook.incoming.created' THEN RAISE EXCEPTION 'test hook audit failure'; END IF; RETURN NEW; END $$", workspace.to_uuid());
    sqlx::query(&create).execute(&pool).await.unwrap();
    sqlx::query(&format!("CREATE TRIGGER {name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION {name}()")) .execute(&pool).await.unwrap();
    let key = uuid::Uuid::new_v4();
    let result = repo
        .create_incoming_idempotent(
            room,
            "Rollback bot",
            "rollback-hash",
            None,
            owner,
            Some(key),
        )
        .await;
    sqlx::query(&format!("DROP TRIGGER {name} ON audit_events"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(&format!("DROP FUNCTION {name}()"))
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(result, Err(WebhookWriteError::Storage(_))));
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM incoming_webhooks WHERE room_id = $1")
            .bind(room.to_uuid())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(count, 0);
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM participants WHERE created_by = $1 AND kind = 'bot'",
    )
    .bind(owner.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(count, 0);
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM collaboration_create_receipts WHERE participant_id = $1",
    )
    .bind(owner.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn outgoing_creation_and_both_revocations_roll_back_when_audit_fails() {
    let (pool, repo, workspace, room, owner) = fixture().await;
    let incoming = repo
        .create_incoming(
            room,
            "Audit bot",
            &format!("{room}-audit-hash"),
            None,
            owner,
        )
        .await
        .unwrap();
    let outgoing = repo
        .create_outgoing(
            room,
            "https://example.test/hook",
            "initial",
            &[],
            None,
            owner,
        )
        .await
        .unwrap();
    let name = format!(
        "hook_mutation_fail_{}",
        workspace.to_string().to_ascii_lowercase()
    );
    sqlx::query(&format!("CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.workspace_id = '{}'::uuid AND NEW.action LIKE 'webhook.%' THEN RAISE EXCEPTION 'test hook mutation audit failure'; END IF; RETURN NEW; END $$", workspace.to_uuid())).execute(&pool).await.unwrap();
    sqlx::query(&format!("CREATE TRIGGER {name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION {name}()")) .execute(&pool).await.unwrap();
    let create = repo
        .create_outgoing_idempotent(
            room,
            "https://example.test/another",
            "new",
            &[],
            None,
            owner,
            Some(uuid::Uuid::new_v4()),
        )
        .await;
    let revoke_in = repo
        .revoke_incoming_and_cleanup(incoming.webhook_id, owner)
        .await;
    let revoke_out = repo.revoke_outgoing(outgoing, owner).await;
    sqlx::query(&format!("DROP TRIGGER {name} ON audit_events"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(&format!("DROP FUNCTION {name}()"))
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(create, Err(WebhookWriteError::Storage(_))));
    assert!(matches!(revoke_in, Err(WebhookWriteError::Storage(_))));
    assert!(matches!(revoke_out, Err(WebhookWriteError::Storage(_))));
    let page = repo
        .list_page_authorized(room, owner, None, None, 50)
        .await
        .unwrap();
    assert_eq!(page.outgoing.len(), 1);
    assert!(!page.outgoing[0].revoked);
    assert!(!page.incoming[0].revoked);
    let edges: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM room_members WHERE room_id = $1 AND participant_id = $2",
    )
    .bind(room.to_uuid())
    .bind(incoming.bot_id.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(edges, 1, "failed revoke keeps bot access");
    let receipts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM collaboration_create_receipts WHERE participant_id = $1",
    )
    .bind(owner.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        receipts, 0,
        "failed creation never consumes its operation key"
    );
}
