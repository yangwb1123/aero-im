use super::*;
use aero_common::{ParticipantId, WorkspaceId, LOCAL_ACTION_MESSAGE_DELETED};

fn pool() -> PgPool {
    let url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://aero:aero_dev_pw@localhost:5432/aero".into());
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect_lazy(&url)
        .expect("connect_lazy never fails on a well-formed URL")
}

// Create a throwaway workspace + actor so the test is self-contained.
async fn fixture(repo_pool: &PgPool) -> (WorkspaceId, ParticipantId) {
    let actor = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', $2)")
        .bind(actor.to_uuid())
        .bind(format!("audit-actor-{actor}"))
        .execute(repo_pool)
        .await
        .expect("insert participant");
    let ws = WorkspaceId::new();
    let mut tx = repo_pool.begin().await.expect("begin workspace fixture");
    sqlx::query("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES ($1,$2,$3,$4, now())")
        .bind(ws.to_uuid())
        .bind("Audit Test WS")
        .bind(format!("audit-{ws}"))
        .bind(actor.to_uuid())
        .execute(&mut *tx)
        .await
        .expect("insert workspace");
    sqlx::query(
        "INSERT INTO workspace_members (workspace_id, participant_id, role)
         VALUES ($1, $2, 'owner')",
    )
    .bind(ws.to_uuid())
    .bind(actor.to_uuid())
    .execute(&mut *tx)
    .await
    .expect("insert workspace owner");
    tx.commit().await.expect("commit workspace fixture");
    (ws, actor)
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn audit_append_then_list_is_newest_first() {
    let p = pool();
    let repo = AuditRepo::new(p.clone());
    let (ws, actor) = fixture(&p).await;

    repo.append(
        ws,
        Some(actor),
        "workspace.create",
        None,
        serde_json::json!({}),
    )
    .await
    .unwrap();
    let target = ParticipantId::new();
    repo.append(
        ws,
        Some(actor),
        "member.add",
        Some(&target.to_string()),
        serde_json::json!({ "role": "member" }),
    )
    .await
    .unwrap();

    let events = repo.list_for_workspace(ws, None, Some(10)).await.unwrap();
    assert_eq!(events.len(), 2, "both events listed");
    assert_eq!(events[0].action, "member.add", "newest first");
    assert_eq!(events[1].action, "workspace.create");
    assert_eq!(events[0].detail["role"], "member");
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn audit_list_is_tenant_scoped() {
    let p = pool();
    let repo = AuditRepo::new(p.clone());
    let (ws_a, actor) = fixture(&p).await;
    let (ws_b, _) = fixture(&p).await;

    repo.append(ws_a, Some(actor), "member.add", None, serde_json::json!({}))
        .await
        .unwrap();

    // Workspace B's trail must never include workspace A's event.
    let b_events = repo.list_for_workspace(ws_b, None, None).await.unwrap();
    assert!(
        b_events.iter().all(|e| e.workspace_id == ws_b),
        "listing is strictly scoped to the requested workspace"
    );
    assert!(
        !b_events.iter().any(|e| e.workspace_id == ws_a),
        "workspace A's events never leak into workspace B's trail"
    );
}

/// Filtered listing: by `action` returns only the matching subset; by `actor`
/// excludes other actors and system rows; `since` bounds by time. CSV export
/// emits a header plus one row per event.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn audit_filtered_list_and_csv_export() {
    let p = pool();
    let repo = AuditRepo::new(p.clone());
    let (ws, actor) = fixture(&p).await;
    let other = ParticipantId::new();
    // `other` must reference a real participant — audit_events.actor_id is FK-constrained.
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', $2)")
        .bind(other.to_uuid())
        .bind(format!("audit-other-{other}"))
        .execute(&p)
        .await
        .expect("insert other participant");

    repo.append(
        ws,
        Some(actor),
        "member.add",
        Some("t1"),
        serde_json::json!({ "role": "member" }),
    )
    .await
    .unwrap();
    repo.append(
        ws,
        Some(actor),
        "member.remove",
        Some("t1"),
        serde_json::json!({}),
    )
    .await
    .unwrap();
    repo.append(
        ws,
        Some(other),
        "member.add",
        Some("t2"),
        serde_json::json!({}),
    )
    .await
    .unwrap();
    repo.append(ws, None, "workspace.create", None, serde_json::json!({}))
        .await
        .unwrap();

    // Filter by action=member.add ⇒ the two adds only.
    let adds = repo
        .list_for_workspace_filtered(ws, Some("member.add"), None, None, None, None, Some(50))
        .await
        .unwrap();
    assert_eq!(adds.len(), 2, "two member.add rows");
    assert!(adds.iter().all(|e| e.action == "member.add"));

    // Filter by action AND actor ⇒ only `actor`'s add.
    let actor_adds = repo
        .list_for_workspace_filtered(ws, Some("member.add"), Some(actor), None, None, None, None)
        .await
        .unwrap();
    assert_eq!(actor_adds.len(), 1, "only the actor's add");
    assert_eq!(actor_adds[0].actor_id, Some(actor));

    // Filter by target=t2 ⇒ only the third row.
    let t2 = repo
        .list_for_workspace_filtered(ws, None, None, Some("t2"), None, None, None)
        .await
        .unwrap();
    assert_eq!(t2.len(), 1);
    assert_eq!(t2[0].target.as_deref(), Some("t2"));

    // `since` in the future ⇒ nothing.
    let future = time::OffsetDateTime::now_utc() + time::Duration::hours(1);
    let none = repo
        .list_for_workspace_filtered(ws, None, None, None, Some(future), None, None)
        .await
        .unwrap();
    assert!(none.is_empty(), "nothing newer than a future `since`");

    // CSV export of all four rows: header + 4 rows.
    let all = repo
        .list_for_workspace_filtered(ws, None, None, None, None, None, None)
        .await
        .unwrap();
    let csv = events_to_csv(&all);
    let lines: Vec<&str> = csv.lines().collect();
    assert_eq!(lines[0], AUDIT_CSV_HEADER);
    assert_eq!(lines.len(), 1 + all.len(), "header + one row per event");
}

// Room + message fixture in `ws`, so the transactional delete+audit tests
// have something real to soft-delete.
async fn message_in_workspace(
    p: &PgPool,
    ws: WorkspaceId,
    sender: ParticipantId,
) -> aero_common::MessageId {
    let room = aero_common::RoomId::new();
    sqlx::query(
        "INSERT INTO rooms (id, kind, name, created_by, workspace_id) VALUES ($1,'group',$2,$3,$4)",
    )
    .bind(room.to_uuid())
    .bind(format!("audit-tx-room-{room}"))
    .bind(sender.to_uuid())
    .bind(ws.to_uuid())
    .execute(p)
    .await
    .expect("insert room");
    let repo = crate::message::MessageRepo::new(p.clone());
    repo.insert(crate::message::NewMessage {
        room_id: room,
        sender_id: sender,
        blocks: vec![aero_common::Block::text(
            "to be deleted, audited atomically",
        )],
        reply_to: None,
        metadata: serde_json::json!({}),
        expires_at: None,
    })
    .await
    .expect("insert message")
    .id
}

/// ROADMAP 第三版 方向五 审计事务化: `soft_delete_audited` commits the
/// soft-delete AND the `message.deleted` audit row together; a repeat
/// delete is a no-op that appends NO second audit row.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn audit_tx_delete_and_audit_commit_together() {
    let p = pool();
    let (ws, actor) = fixture(&p).await;
    let id = message_in_workspace(&p, ws, actor).await;

    let msg_repo = crate::message::MessageRepo::new(p.clone());
    let deleted = msg_repo
        .soft_delete_audited(id, ws, Some(actor), serde_json::json!({ "digest": "x" }))
        .await
        .unwrap();
    assert!(deleted, "first delete deletes");

    let after = msg_repo.get(id).await.unwrap().expect("row still exists");
    assert!(after.deleted_at.is_some(), "message is soft-deleted");

    let trail = AuditRepo::new(p.clone())
        .list_for_workspace(ws, None, None)
        .await
        .unwrap();
    let audit_rows: Vec<_> = trail
        .iter()
        .filter(|e| {
            e.action == LOCAL_ACTION_MESSAGE_DELETED && e.target.as_deref() == Some(&id.to_string())
        })
        .collect();
    assert_eq!(
        audit_rows.len(),
        1,
        "exactly one audit row committed with the delete"
    );
    assert_eq!(audit_rows[0].actor_id, Some(actor));
    assert_eq!(audit_rows[0].detail["digest"], "x");

    // Idempotent repeat: nothing deleted, so nothing audited.
    let again = msg_repo
        .soft_delete_audited(id, ws, Some(actor), serde_json::json!({ "digest": "x" }))
        .await
        .unwrap();
    assert!(!again, "second delete is a no-op");
    let trail = AuditRepo::new(p.clone())
        .list_for_workspace(ws, None, None)
        .await
        .unwrap();
    let repeats = trail
        .iter()
        .filter(|e| {
            e.action == LOCAL_ACTION_MESSAGE_DELETED && e.target.as_deref() == Some(&id.to_string())
        })
        .count();
    assert_eq!(repeats, 1, "the no-op repeat appended no second audit row");
}

/// The rollback half of 审计事务化: when the audit INSERT fails (here via
/// the `workspace_id` FK — the workspace does not exist), the soft-delete
/// must roll back with it. The message stays live and unmodified; no
/// "deleted but unaudited" state can be observed.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn audit_tx_failed_audit_rolls_back_delete() {
    let p = pool();
    let (ws, actor) = fixture(&p).await;
    let id = message_in_workspace(&p, ws, actor).await;

    let msg_repo = crate::message::MessageRepo::new(p.clone());
    let missing_ws = WorkspaceId::new(); // never inserted -> FK violation
    let err = msg_repo
        .soft_delete_audited(id, missing_ws, Some(actor), serde_json::json!({}))
        .await;
    assert!(
        err.is_err(),
        "audit insert into a missing workspace must fail"
    );

    let after = msg_repo.get(id).await.unwrap().expect("row still exists");
    assert!(
        after.deleted_at.is_none(),
        "soft-delete rolled back with the audit"
    );
    assert!(!after.blocks.is_empty(), "blocks were not cleared");

    let orphaned: i64 =
        sqlx::query_as::<_, (i64,)>("SELECT COUNT(*) FROM audit_events WHERE target = $1")
            .bind(id.to_string())
            .fetch_one(&p)
            .await
            .unwrap()
            .0;
    assert_eq!(
        orphaned, 0,
        "no audit row escaped the rolled-back transaction"
    );
}

/// Moderation path of 审计事务化 (方向三 closeout): `soft_delete_moderated`
/// commits the soft-delete AND a `message.moderated` audit row together. The
/// audit row carries the model reason + content digest and a `None` (system)
/// actor; a repeat delete is a no-op that appends NO second row.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn moderation_delete_and_audit_commit_together() {
    let p = pool();
    let (ws, actor) = fixture(&p).await;
    let id = message_in_workspace(&p, ws, actor).await;

    let msg_repo = crate::message::MessageRepo::new(p.clone());
    let detail = serde_json::json!({ "reason": "spam", "digest": "buy now" });
    let deleted = msg_repo
        .soft_delete_moderated(id, ws, detail)
        .await
        .unwrap();
    assert!(deleted, "first moderation delete deletes");

    let after = msg_repo.get(id).await.unwrap().expect("row still exists");
    assert!(after.deleted_at.is_some(), "message is soft-deleted");

    let trail = AuditRepo::new(p.clone())
        .list_for_workspace(ws, None, None)
        .await
        .unwrap();
    let rows: Vec<_> = trail
        .iter()
        .filter(|e| e.action == "message.moderated" && e.target.as_deref() == Some(&id.to_string()))
        .collect();
    assert_eq!(
        rows.len(),
        1,
        "exactly one message.moderated row committed with the delete"
    );
    assert_eq!(rows[0].actor_id, None, "system-initiated → no actor");
    assert_eq!(rows[0].detail["reason"], "spam");
    assert_eq!(rows[0].detail["digest"], "buy now");

    // Idempotent repeat: nothing deleted, so nothing audited.
    let again = msg_repo
        .soft_delete_moderated(id, ws, serde_json::json!({ "reason": "spam" }))
        .await
        .unwrap();
    assert!(!again, "second moderation delete is a no-op");
    let trail = AuditRepo::new(p.clone())
        .list_for_workspace(ws, None, None)
        .await
        .unwrap();
    let repeats = trail
        .iter()
        .filter(|e| e.action == "message.moderated" && e.target.as_deref() == Some(&id.to_string()))
        .count();
    assert_eq!(repeats, 1, "the no-op repeat appended no second audit row");
}

/// Rollback half of the moderation path: a failing audit INSERT (missing
/// workspace → FK violation) must roll the moderation soft-delete back with
/// it, so no "moderated but unaudited" / "deleted but unreviewable" state can
/// be observed.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn moderation_failed_audit_rolls_back_delete() {
    let p = pool();
    let (ws, actor) = fixture(&p).await;
    let id = message_in_workspace(&p, ws, actor).await;

    let msg_repo = crate::message::MessageRepo::new(p.clone());
    let missing_ws = WorkspaceId::new(); // never inserted -> FK violation
    let err = msg_repo
        .soft_delete_moderated(id, missing_ws, serde_json::json!({ "reason": "x" }))
        .await;
    assert!(
        err.is_err(),
        "moderation audit into a missing workspace must fail"
    );

    let after = msg_repo.get(id).await.unwrap().expect("row still exists");
    assert!(
        after.deleted_at.is_none(),
        "moderation soft-delete rolled back with the audit"
    );
    assert!(!after.blocks.is_empty(), "blocks were not cleared");

    let orphaned: i64 = sqlx::query_as::<_, (i64,)>(
        "SELECT COUNT(*) FROM audit_events WHERE target = $1 AND action = 'message.moderated'",
    )
    .bind(id.to_string())
    .fetch_one(&p)
    .await
    .unwrap()
    .0;
    assert_eq!(
        orphaned, 0,
        "no moderation audit row escaped the rolled-back transaction"
    );
}

/// `audit_events` is partitioned (migration 0146) and the maintenance call is
/// idempotent: calling `ensure_partitions` repeatedly creates the future daily
/// partitions once and is a clean no-op thereafter, and an append still routes
/// to the right partition (so the parent stays writable). We also confirm the
/// parent really is a partitioned table (relkind = 'p') so this test would fail
/// if 0146 had not converted it.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn audit_partition_maintenance_is_idempotent_and_writable() {
    let p = pool();
    let repo = AuditRepo::new(p.clone());
    let (ws, actor) = fixture(&p).await;

    // The parent must be a partitioned table after migration 0146.
    let relkind: String = sqlx::query_scalar(
        "SELECT c.relkind::text FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relname = 'audit_events' AND n.nspname = 'public'",
    )
    .fetch_one(&p)
    .await
    .expect("audit_events exists");
    assert_eq!(
        relkind, "p",
        "audit_events is a partitioned (relkind=p) table"
    );

    // First maintenance pass creates yesterday..today+3 daily partitions.
    repo.ensure_partitions(365, 3)
        .await
        .expect("first maintenance pass");
    let count_parts = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM pg_inherits i
               JOIN pg_class c ON c.oid = i.inhrelid
               JOIN pg_class pp ON pp.oid = i.inhparent
              WHERE pp.relname = 'audit_events'
                AND c.relname ~ '^audit_events_[0-9]{8}$'",
        )
        .fetch_one(&p)
        .await
        .unwrap()
    };
    let after_first = count_parts().await;
    assert!(
        after_first >= 4,
        "at least yesterday..today+3 daily partitions exist"
    );

    // Re-running is a no-op: the count does not change.
    repo.ensure_partitions(365, 3)
        .await
        .expect("second maintenance pass");
    assert_eq!(
        count_parts().await,
        after_first,
        "idempotent: no new partitions"
    );

    // The parent is still writable and the row is retrievable (routed into a
    // daily partition by created_at).
    let id = repo
        .append(
            ws,
            Some(actor),
            "workspace.create",
            None,
            serde_json::json!({}),
        )
        .await
        .expect("append into partitioned parent");
    let events = repo.list_for_workspace(ws, None, Some(10)).await.unwrap();
    assert!(
        events.iter().any(|e| e.id == id),
        "appended row is listed back"
    );
}

/// Legal-hold immutability (方向五·②): the retention DELETE sweep must NOT
/// purge audit events for a workspace under an active hold, while an unheld
/// workspace's stale events are still reclaimed. (The partition-DROP half is
/// guarded in `ensure_audit_event_partitions`, migration 0154.)
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn sweep_before_preserves_legally_held_workspace() {
    let p = pool();
    let repo = AuditRepo::new(p.clone());
    let (ws_free, _) = fixture(&p).await;
    let (ws_held, actor_held) = fixture(&p).await;

    // A workspace-wide active hold over ws_held (room_id NULL = whole tenant).
    sqlx::query(
        "INSERT INTO legal_holds (id, workspace_id, room_id, reason, created_by, active)
         VALUES ($1, $2, NULL, 'ediscovery', $3, true)",
    )
    .bind(uuid::Uuid::new_v4())
    .bind(ws_held.to_uuid())
    .bind(actor_held.to_uuid())
    .execute(&p)
    .await
    .expect("insert hold");

    // A 400-day-old audit event in EACH workspace, inserted directly so we
    // control created_at (append() stamps now()). Old rows route to the
    // DEFAULT partition.
    for ws in [ws_free, ws_held] {
        sqlx::query(
            "INSERT INTO audit_events (id, workspace_id, actor_id, action, target, detail, created_at)
             VALUES ($1, $2, NULL, 'old.event', NULL, '{}'::jsonb, now() - interval '400 days')",
        )
        .bind(uuid::Uuid::new_v4())
        .bind(ws.to_uuid())
        .execute(&p)
        .await
        .expect("insert old audit event");
    }

    // Sweep everything older than 30 days.
    let cutoff = time::OffsetDateTime::now_utc() - time::Duration::days(30);
    repo.sweep_before(cutoff).await.expect("sweep");

    // ws_free's stale event is gone; ws_held's survives the hold.
    let free_old = repo
        .list_for_workspace(ws_free, None, Some(10))
        .await
        .unwrap();
    assert!(
        !free_old.iter().any(|e| e.action == "old.event"),
        "unheld workspace's stale audit event was reclaimed"
    );
    let held_old = repo
        .list_for_workspace(ws_held, None, Some(10))
        .await
        .unwrap();
    assert!(
        held_old.iter().any(|e| e.action == "old.event"),
        "held workspace's audit event survived retention while the hold stands"
    );
}
