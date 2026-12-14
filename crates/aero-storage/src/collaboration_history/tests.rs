use super::*;
use crate::{PollRepo, RoomRepo, TaskRepo, WorkspaceRepo};
use aero_common::{ParticipantId, PollId, RoomKind, TaskId};
use sqlx::{postgres::PgPoolOptions, PgPool};
use std::time::Duration;

#[test]
fn request_and_cursor_reject_invalid_values_and_keep_postgres_precision() {
    let id = Ulid::new();
    let raw = format!("2026-10-18T12:00:00.123456Z|{id}");
    let request = RoomHistoryRequest::parse(None, Some(&raw)).unwrap();
    assert_eq!(request.limit, 50);
    assert_eq!(request.before.unwrap().0.microsecond(), 123_456);
    assert_eq!(encode_cursor((request.before.unwrap().0, id)).unwrap(), raw);
    for limit in [0, 101, u32::MAX] {
        assert!(RoomHistoryRequest::parse(Some(limit), None).is_err());
    }
    for raw in ["", "2026-10-18|bad", &"x".repeat(101)] {
        assert!(RoomHistoryRequest::parse(None, Some(raw)).is_err());
    }
}

async fn room_fixture(pool: &PgPool) -> (ParticipantId, RoomId) {
    let owner = ParticipantId::new();
    sqlx::query(
        "INSERT INTO participants (id, kind, display_name) VALUES ($1,'human','history fixture')",
    )
    .bind(owner.to_uuid())
    .execute(pool)
    .await
    .unwrap();
    let workspace = WorkspaceRepo::new(pool.clone())
        .create("History fixture".into(), format!("history-{owner}"), owner)
        .await
        .unwrap()
        .id;
    let room = RoomRepo::new(pool.clone())
        .create_in_workspace(
            workspace,
            RoomKind::Group,
            Some("History room".into()),
            owner,
        )
        .await
        .unwrap()
        .id;
    (owner, room)
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn keysets_order_equal_timestamps_follow_filters_and_ignore_lost_anchors() {
    let pool = PgPoolOptions::new()
        .max_connections(6)
        .connect(&std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required"))
        .await
        .unwrap();
    let (owner, room) = room_fixture(&pool).await;
    let (outsider, other_room) = room_fixture(&pool).await;

    let stamp = OffsetDateTime::parse("2026-10-18T12:00:00.123456Z", &Rfc3339).unwrap();
    let older = stamp - time::Duration::microseconds(1);
    let newer = stamp + time::Duration::microseconds(1);
    let mut same_tasks = [TaskId::new(), TaskId::new()];
    same_tasks.sort_by_key(|id| std::cmp::Reverse(id.to_uuid()));
    let old_task = TaskId::new();
    let done_task = TaskId::new();
    for (id, at, status, target, creator) in [
        (same_tasks[0], stamp, "open", room, owner),
        (same_tasks[1], stamp, "open", room, owner),
        (old_task, older, "open", room, owner),
        (done_task, newer, "done", room, owner),
        (TaskId::new(), newer, "open", other_room, outsider),
    ] {
        sqlx::query("INSERT INTO tasks (id,room_id,creator_id,title,status,created_at) VALUES($1,$2,$3,'task',$4,$5)")
            .bind(id.to_uuid()).bind(target.to_uuid()).bind(creator.to_uuid()).bind(status).bind(at)
            .execute(&pool).await.unwrap();
    }
    let mut same_polls = [PollId::new(), PollId::new()];
    same_polls.sort_by_key(|id| std::cmp::Reverse(id.to_uuid()));
    let old_poll = PollId::new();
    let closed_poll = PollId::new();
    for (id, at, closed_at, target, creator) in [
        (same_polls[0], stamp, None, room, owner),
        (same_polls[1], stamp, None, room, owner),
        (old_poll, older, None, room, owner),
        (closed_poll, newer, Some(newer), room, owner),
        (PollId::new(), newer, None, other_room, outsider),
    ] {
        sqlx::query("INSERT INTO polls (id,room_id,created_by,question,options,created_at,closed_at) VALUES($1,$2,$3,'poll',$4,$5,$6)")
            .bind(id.to_uuid()).bind(target.to_uuid()).bind(creator.to_uuid())
            .bind(serde_json::json!(["yes", "no"])).bind(at).bind(closed_at)
            .execute(&pool).await.unwrap();
    }

    let tasks = TaskRepo::new(pool.clone());
    let polls = PollRepo::new(pool.clone());
    assert_eq!(
        tasks.list_for_room(room, Some("open")).await.unwrap().len(),
        3
    );
    assert_eq!(polls.list_for_room(room, true).await.unwrap().len(), 3);
    let first = RoomHistoryRequest::parse(Some(1), None).unwrap();
    assert!(matches!(
        tasks.list_history(outsider, room, None, &first).await,
        Err(Error::Forbidden(_))
    ));
    assert!(matches!(
        polls.list_history(outsider, room, false, &first).await,
        Err(Error::Forbidden(_))
    ));
    assert!(matches!(
        tasks.list_history(owner, room, Some("bogus"), &first).await,
        Err(Error::Invalid(_))
    ));
    assert_eq!(
        tasks
            .list_history(owner, room, None, &first)
            .await
            .unwrap()
            .items[0]
            .id,
        done_task
    );
    assert_eq!(
        polls
            .list_history(owner, room, false, &first)
            .await
            .unwrap()
            .items[0]
            .id,
        closed_poll
    );

    let task_page = tasks
        .list_history(owner, room, Some(" open "), &first)
        .await
        .unwrap();
    let poll_page = polls.list_history(owner, room, true, &first).await.unwrap();
    assert_eq!(task_page.room_id, room);
    assert_eq!(poll_page.room_id, room);
    assert_eq!(
        task_page
            .items
            .iter()
            .map(|task| task.id)
            .collect::<Vec<_>>(),
        vec![same_tasks[0]]
    );
    assert_eq!(
        poll_page
            .items
            .iter()
            .map(|poll| poll.id)
            .collect::<Vec<_>>(),
        vec![same_polls[0]]
    );
    let task_next = RoomHistoryRequest::parse(Some(1), task_page.next_cursor.as_deref()).unwrap();
    let poll_next = RoomHistoryRequest::parse(Some(1), poll_page.next_cursor.as_deref()).unwrap();
    assert_eq!(task_next.before, Some((stamp, same_tasks[0].to_uuid())));
    assert_eq!(poll_next.before, Some((stamp, same_polls[0].to_uuid())));
    sqlx::query("DELETE FROM tasks WHERE id = $1")
        .bind(same_tasks[0].to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE polls SET closed_at = now() WHERE id = $1")
        .bind(same_polls[0].to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    let task_page = tasks
        .list_history(owner, room, Some("open"), &task_next)
        .await
        .unwrap();
    let poll_page = polls
        .list_history(owner, room, true, &poll_next)
        .await
        .unwrap();
    assert_eq!(task_page.items[0].id, same_tasks[1]);
    assert_eq!(poll_page.items[0].id, same_polls[1]);
    let task_next = RoomHistoryRequest::parse(Some(1), task_page.next_cursor.as_deref()).unwrap();
    let poll_next = RoomHistoryRequest::parse(Some(1), poll_page.next_cursor.as_deref()).unwrap();
    assert_eq!(task_next.before, Some((stamp, same_tasks[1].to_uuid())));
    assert_eq!(poll_next.before, Some((stamp, same_polls[1].to_uuid())));
    let task_page = tasks
        .list_history(owner, room, Some("open"), &task_next)
        .await
        .unwrap();
    let poll_page = polls
        .list_history(owner, room, true, &poll_next)
        .await
        .unwrap();
    assert_eq!(
        task_page
            .items
            .iter()
            .map(|task| task.id)
            .collect::<Vec<_>>(),
        vec![old_task]
    );
    assert_eq!(
        poll_page
            .items
            .iter()
            .map(|poll| poll.id)
            .collect::<Vec<_>>(),
        vec![old_poll]
    );
    assert!(task_page.next_cursor.is_none() && poll_page.next_cursor.is_none());
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn history_waits_for_current_room_authorization() {
    let url = std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required");
    let pool = PgPoolOptions::new()
        .max_connections(4)
        .connect(&url)
        .await
        .unwrap();
    let (owner, room) = room_fixture(&pool).await;
    let reader_pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .unwrap();
    let reader_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&reader_pool)
        .await
        .unwrap();
    let mut holder = pool.begin().await.unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
        .bind(room.to_uuid())
        .bind(owner.to_uuid())
        .execute(&mut *holder)
        .await
        .unwrap();
    let query = tokio::spawn(async move {
        let page = RoomHistoryRequest::parse(None, None).unwrap();
        TaskRepo::new(reader_pool)
            .list_history(owner, room, None, &page)
            .await
    });
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let blocked: bool = sqlx::query_scalar("SELECT $2 = ANY(pg_blocking_pids($1))")
                .bind(reader_pid)
                .bind(holder_pid)
                .fetch_one(&pool)
                .await
                .unwrap();
            if blocked {
                break;
            }
            assert!(
                !query.is_finished(),
                "history page escaped the revocation fence"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("history read must wait for actual room revocation");
    holder.commit().await.unwrap();
    assert!(matches!(query.await.unwrap(), Err(Error::Forbidden(_))));
    let page = RoomHistoryRequest::parse(None, None).unwrap();
    assert!(matches!(
        PollRepo::new(pool)
            .list_history(owner, room, false, &page)
            .await,
        Err(Error::Forbidden(_))
    ));
}
