use super::db_tests::{participant, pool, room_with_members};
use super::{TaskField, TaskPatch, TaskRepo, TaskWriteError};
use aero_common::MessageId;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn task_patch_fences_concurrent_edits_and_rechecks_assignee() {
    let p = pool();
    let repo = TaskRepo::new(p.clone());
    let creator = participant(&p).await;
    let assignee = participant(&p).await;
    let outsider = participant(&p).await;
    let room = room_with_members(&p, creator, &[creator, assignee]).await;
    let id = repo
        .create(
            room,
            creator,
            "Original",
            Some(creator),
            None,
            Some(time::OffsetDateTime::now_utc()),
        )
        .await
        .unwrap();
    let original = repo.get(id).await.unwrap().unwrap();

    let (left, right) = tokio::join!(
        repo.patch(
            id,
            room,
            creator,
            TaskPatch {
                title: Some("First"),
                expected_updated_at: Some(original.updated_at),
                ..TaskPatch::default()
            }
        ),
        repo.patch(
            id,
            room,
            assignee,
            TaskPatch {
                title: Some("Second"),
                expected_updated_at: Some(original.updated_at),
                ..TaskPatch::default()
            }
        ),
    );
    let committed = match (left, right) {
        (Ok(updated), Err(TaskWriteError::EditConflict))
        | (Err(TaskWriteError::EditConflict), Ok(updated)) => updated,
        result => panic!("expected a committed edit and one conflict, got {result:?}"),
    };
    assert!(committed.updated_at > original.updated_at);

    let invalid = repo
        .patch(
            id,
            room,
            creator,
            TaskPatch {
                title: Some("Must never commit"),
                assignee: TaskField::Set(outsider),
                due_at: TaskField::Clear,
                expected_updated_at: Some(committed.updated_at),
                ..TaskPatch::default()
            },
        )
        .await;
    assert!(matches!(invalid, Err(TaskWriteError::AssigneeNotMember)));
    let after_denial = repo.get(id).await.unwrap().unwrap();
    assert_eq!(after_denial.title, committed.title);
    assert_eq!(after_denial.due_at, original.due_at);
    assert_eq!(after_denial.updated_at, committed.updated_at);

    let updated = repo
        .patch(
            id,
            room,
            creator,
            TaskPatch {
                assignee: TaskField::Set(assignee),
                due_at: TaskField::Clear,
                expected_updated_at: Some(committed.updated_at),
                ..TaskPatch::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(updated.title, committed.title);
    assert_eq!(updated.assignee_id, Some(assignee));
    assert_eq!(updated.due_at, None);
    let unassigned = repo
        .patch(
            id,
            room,
            creator,
            TaskPatch {
                assignee: TaskField::Clear,
                expected_updated_at: Some(updated.updated_at),
                ..TaskPatch::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(unassigned.assignee_id, None);
    assert!(unassigned.updated_at > updated.updated_at);
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn task_source_expires_while_waiting_for_its_row_lock() {
    let p = pool();
    let repo = TaskRepo::new(p.clone());
    let creator = participant(&p).await;
    let room = room_with_members(&p, creator, &[creator]).await;
    let source = MessageId::new();
    let expires_at: time::OffsetDateTime = sqlx::query_scalar(
        "INSERT INTO messages (id, room_id, sender_id, blocks, expires_at)
         VALUES ($1, $2, $3, '[]'::jsonb, clock_timestamp() + INTERVAL '8 seconds')
         RETURNING expires_at",
    )
    .bind(source.to_uuid())
    .bind(room.to_uuid())
    .bind(creator.to_uuid())
    .fetch_one(&p)
    .await
    .unwrap();

    let mut locker = p.begin().await.unwrap();
    sqlx::query("SELECT id FROM messages WHERE id = $1 FOR UPDATE")
        .bind(source.to_uuid())
        .fetch_one(&mut *locker)
        .await
        .unwrap();
    let task_repo = repo.clone();
    let writing = tokio::spawn(async move {
        task_repo
            .create(
                room,
                creator,
                "Must not attach an expired source",
                None,
                Some(source),
                None,
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            sqlx::query("SELECT pg_stat_clear_snapshot()")
                .execute(&mut *locker)
                .await
                .unwrap();
            let blocked_while_live: bool = sqlx::query_scalar(
                "SELECT clock_timestamp() < $1 AND EXISTS (
                    SELECT 1 FROM pg_stat_activity a
                     WHERE a.pid <> pg_backend_pid()
                       AND pg_backend_pid() = ANY(pg_blocking_pids(a.pid))
                       AND a.query LIKE '%FROM messages%FOR SHARE%'
                 )",
            )
            .bind(expires_at)
            .fetch_one(&mut *locker)
            .await
            .unwrap();
            if blocked_while_live {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("task must actually wait for the live source row");

    sqlx::query(
        "SELECT pg_sleep(GREATEST(EXTRACT(EPOCH FROM ($1::timestamptz - clock_timestamp())), 0)::double precision + 0.02)",
    )
    .bind(expires_at)
    .execute(&mut *locker)
    .await
    .unwrap();
    locker.commit().await.unwrap();

    assert!(matches!(
        writing.await.unwrap(),
        Err(TaskWriteError::SourceMessageNotInRoom)
    ));
    assert!(repo.list_for_room(room, None).await.unwrap().is_empty());
}
