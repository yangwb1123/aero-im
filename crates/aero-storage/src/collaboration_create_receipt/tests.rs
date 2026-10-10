use super::*;
use crate::{
    poll::{CreatePollError, NewPoll, PollRepo},
    task::{NewTask, TaskRepo, TaskWriteError},
};
use aero_common::{TaskId, WorkspaceId};

#[test]
fn request_fingerprint_includes_all_immutable_input() {
    assert_eq!(
        fingerprint(&("task", Some(42))).unwrap(),
        fingerprint(&("task", Some(42))).unwrap()
    );
    assert_ne!(
        fingerprint(&("task", Some(42))).unwrap(),
        fingerprint(&("task", Some(43))).unwrap()
    );
    assert_ne!(
        fingerprint(&vec!["a", "b"]).unwrap(),
        fingerprint(&vec!["b", "a"]).unwrap()
    );
}

struct Fixture {
    pool: sqlx::PgPool,
    actor: ParticipantId,
    room: RoomId,
    workspace: WorkspaceId,
}
async fn fixture() -> Fixture {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(8)
        .connect(
            &std::env::var("DATABASE_URL").expect("use a freshly migrated disposable database"),
        )
        .await
        .unwrap();
    let actor = ParticipantId::new();
    let owner = ParticipantId::new();
    let workspace = WorkspaceId::new();
    let room = RoomId::new();
    let mut tx = pool.begin().await.unwrap();
    for id in [actor, owner] {
        sqlx::query(
            "INSERT INTO participants (id,kind,display_name) VALUES ($1,'human','creation test')",
        )
        .bind(id.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    sqlx::query(
        "INSERT INTO workspaces (id,name,slug,created_by) VALUES ($1,'creation test',$2,$3)",
    )
    .bind(workspace.to_uuid())
    .bind(format!("creation-{workspace}"))
    .bind(owner.to_uuid())
    .execute(&mut *tx)
    .await
    .unwrap();
    for (id, role) in [(actor, "member"), (owner, "owner")] {
        sqlx::query(
            "INSERT INTO workspace_members (workspace_id,participant_id,role) VALUES ($1,$2,$3)",
        )
        .bind(workspace.to_uuid())
        .bind(id.to_uuid())
        .bind(role)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO rooms (id,kind,created_by,workspace_id) VALUES ($1,'group',$2,$3)")
        .bind(room.to_uuid())
        .bind(owner.to_uuid())
        .bind(workspace.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO room_members (room_id,participant_id,role) VALUES ($1,$2,'member')")
        .bind(room.to_uuid())
        .bind(actor.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    Fixture {
        pool,
        actor,
        room,
        workspace,
    }
}
fn new_task<'a>(f: &Fixture, title: &'a str) -> NewTask<'a> {
    NewTask {
        room: f.room,
        creator: f.actor,
        title,
        assignee: None,
        source_message: None,
        due_at: None,
    }
}

#[tokio::test]
#[ignore = "requires a migrated disposable PostgreSQL database"]
async fn task_creation_replays_concurrent_and_deleted_intents_and_rechecks_access() {
    let f = fixture().await;
    let repo = TaskRepo::new(f.pool.clone());
    let key = Some(uuid::Uuid::new_v4());
    let (a, b) = tokio::join!(
        repo.create_idempotent(new_task(&f, "original"), key),
        repo.create_idempotent(new_task(&f, "original"), key)
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.0, b.0);
    assert_ne!(a.1, b.1);
    assert!(matches!(
        repo.create_idempotent(new_task(&f, "different"), key).await,
        Err(TaskWriteError::IdempotencyConflict)
    ));
    repo.update(a.0, f.actor, Some("edited"), None, None, Some("done"))
        .await
        .unwrap();
    assert_eq!(
        repo.create_idempotent(new_task(&f, "original"), key)
            .await
            .unwrap(),
        (a.0, false)
    );
    repo.delete(a.0, f.actor).await.unwrap();
    assert_eq!(
        repo.create_idempotent(new_task(&f, "original"), key)
            .await
            .unwrap(),
        (a.0, false)
    );
    assert!(
        repo.get(a.0).await.unwrap().is_none(),
        "replay must not resurrect a deleted task"
    );
    sqlx::query("DELETE FROM room_members WHERE room_id=$1 AND participant_id=$2")
        .bind(f.room.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(matches!(
        repo.create_idempotent(new_task(&f, "original"), key).await,
        Err(TaskWriteError::ActorNotMember)
    ));
}

#[tokio::test]
#[ignore = "requires a migrated disposable PostgreSQL database"]
async fn poll_receipts_are_concurrent_kind_scoped_and_access_fenced() {
    let f = fixture().await;
    let repo = PollRepo::new(f.pool.clone());
    let key = Some(uuid::Uuid::new_v4());
    let options = vec!["first".to_owned(), "second".to_owned()];
    let input = || NewPoll {
        room: f.room,
        created_by: f.actor,
        question: "original",
        options: &options,
        multi: false,
        anonymous: true,
    };
    let (a, b) = tokio::join!(
        repo.create_idempotent(input(), key),
        repo.create_idempotent(input(), key)
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.0, b.0);
    assert_ne!(a.1, b.1);
    let mut changed = input();
    changed.multi = true;
    assert!(matches!(
        repo.create_idempotent(changed, key).await,
        Err(CreatePollError::IdempotencyConflict)
    ));
    repo.vote_ballot(a.0, f.actor, f.room, &[1]).await.unwrap();
    assert_eq!(repo.choices_for(a.0, f.actor).await.unwrap(), vec![1]);
    assert!(repo
        .choices_for(a.0, ParticipantId::new())
        .await
        .unwrap()
        .is_empty());
    repo.close_authorized(a.0, f.actor, f.room).await.unwrap();
    assert_eq!(
        repo.create_idempotent(input(), key).await.unwrap(),
        (a.0, false)
    );
    let task = TaskRepo::new(f.pool.clone())
        .create_idempotent(new_task(&f, "same key, different kind"), key)
        .await
        .unwrap();
    assert_ne!(task.0.to_uuid(), a.0.to_uuid());
    sqlx::query("DELETE FROM workspace_members WHERE workspace_id=$1 AND participant_id=$2")
        .bind(f.workspace.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(matches!(
        repo.create_idempotent(input(), key).await,
        Err(CreatePollError::Forbidden)
    ));
}

#[tokio::test]
#[ignore = "requires a migrated disposable PostgreSQL database"]
async fn creation_keys_are_scoped_by_actor_and_room() {
    let f = fixture().await;
    let repo = TaskRepo::new(f.pool.clone());
    let key = Some(uuid::Uuid::new_v4());
    let (first, _) = repo
        .create_idempotent(new_task(&f, "original"), key)
        .await
        .unwrap();
    let other_room = RoomId::new();
    sqlx::query("INSERT INTO rooms (id,kind,created_by,workspace_id) VALUES ($1,'group',$2,$3)")
        .bind(other_room.to_uuid())
        .bind(f.actor.to_uuid())
        .bind(f.workspace.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO room_members (room_id,participant_id,role) VALUES ($1,$2,'member')")
        .bind(other_room.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    let mut input = new_task(&f, "original");
    input.room = other_room;
    let (second, _) = repo.create_idempotent(input, key).await.unwrap();
    assert_ne!(first, second);
    let owner: uuid::Uuid = sqlx::query_scalar("SELECT created_by FROM workspaces WHERE id=$1")
        .bind(f.workspace.to_uuid())
        .fetch_one(&f.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO room_members (room_id,participant_id,role) VALUES ($1,$2,'owner')")
        .bind(f.room.to_uuid())
        .bind(owner)
        .execute(&f.pool)
        .await
        .unwrap();
    let mut input = new_task(&f, "original");
    input.creator = ParticipantId::from_uuid(owner);
    let (third, _) = repo.create_idempotent(input, key).await.unwrap();
    assert_ne!(first, third);
}

#[tokio::test]
#[ignore = "requires a migrated disposable PostgreSQL database"]
async fn failed_creation_rolls_back_receipt_and_gdpr_erases_actor_history() {
    let f = fixture().await;
    let repo = TaskRepo::new(f.pool.clone());
    let key = Some(uuid::Uuid::new_v4());
    let mut invalid = new_task(&f, "rollback");
    invalid.assignee = Some(ParticipantId::new());
    assert!(matches!(
        repo.create_idempotent(invalid, key).await,
        Err(TaskWriteError::AssigneeNotMember)
    ));
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM collaboration_create_receipts WHERE participant_id=$1",
    )
    .bind(f.actor.to_uuid())
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert_eq!(count, 0);
    let (id, created) = repo
        .create_idempotent(new_task(&f, "valid"), key)
        .await
        .unwrap();
    assert!(created);
    crate::ParticipantRepo::new(f.pool.clone())
        .delete_participant(f.actor)
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM collaboration_create_receipts WHERE participant_id=$1",
    )
    .bind(f.actor.to_uuid())
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert_eq!(
        count, 0,
        "participant tombstones must erase this history explicitly"
    );
    assert!(
        repo.get(id).await.unwrap().is_some(),
        "shared task is retained"
    );
}

#[tokio::test]
#[ignore = "requires a migrated disposable PostgreSQL database"]
async fn confirmed_batch_is_atomic_immutable_and_does_not_resurrect_deleted_items() {
    let f = fixture().await;
    let repo = TaskRepo::new(f.pool.clone());
    let key = uuid::Uuid::new_v4().to_string();
    let titles = vec!["reviewed first".to_owned(), "reviewed second".to_owned()];
    let (a, b) = tokio::join!(
        repo.create_confirmed_task_batch(f.room, f.actor, &key, &titles),
        repo.create_confirmed_task_batch(f.room, f.actor, &key, &titles)
    );
    let ids: Vec<TaskId> = a.unwrap();
    assert_eq!(ids, b.unwrap());
    assert_eq!(repo.list_for_room(f.room, None).await.unwrap().len(), 2);
    assert!(matches!(
        repo.create_confirmed_task_batch(f.room, f.actor, &key, &["changed".into()])
            .await,
        Err(crate::task::ActionItemBatchError::IdempotencyConflict)
    ));
    repo.delete(ids[0], f.actor).await.unwrap();
    assert_eq!(
        repo.create_confirmed_task_batch(f.room, f.actor, &key, &titles)
            .await
            .unwrap(),
        ids
    );
    assert_eq!(repo.list_for_room(f.room, None).await.unwrap().len(), 1);
}
