use super::db_tests::{insert_match, participant, pool, room, workspace};
use super::process_monitored_search;
use aero_common::{Block, ParticipantId};
use aero_storage::{MessageRepo, MonitoredSearch, NewMessage, NotificationRepo, SavedSearchRepo};

/// A manual run's cursor does not affect the independent notification cursor.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn notifies_owner_of_new_matches_since_last_run() {
    let p = pool();
    let notifications = NotificationRepo::new(p.clone());
    let saved = SavedSearchRepo::new(p.clone());
    let msgs = MessageRepo::new(p.clone());

    let owner = participant(&p).await;
    let ws = workspace(&p, owner).await;
    let r = room(&p, owner, ws).await;
    let needle = format!("zqssmtoken{}", ParticipantId::new());

    // A matching message exists already (BEFORE the cursor → must NOT notify).
    let old = msgs
        .insert(NewMessage {
            room_id: r,
            sender_id: owner,
            blocks: vec![Block::text(format!("{needle} old one"))],
            reply_to: None,
            metadata: serde_json::json!({}),
            expires_at: None,
        })
        .await
        .expect("insert old");

    let sid = saved
        .create(owner, ws, "mon", &needle)
        .await
        .expect("create");
    saved
        .set_notify_new(sid, owner, true)
        .await
        .expect("enable monitoring");

    // The enable transaction already established a floor above `old`.
    let item0 = MonitoredSearch {
        id: sid,
        owner,
        workspace: ws,
        query: needle.clone(),
        cursor_at: None,
        cursor_message_id: None,
    };
    let now0 = time::OffsetDateTime::now_utc();
    let n0 = process_monitored_search(&saved, &item0, now0, 20)
        .await
        .expect("baseline run");
    assert_eq!(n0, 0, "the pre-enable match is outside the monitor floor");
    saved
        .mark_run(sid, owner, now0 + time::Duration::days(1))
        .await
        .expect("manual saved-search run");

    // A late row at the tick's high-water timestamp is still after enablement.
    let fresh = insert_match(&p, r, owner, &needle, now0).await;

    // Second run with the baseline as the cursor: notifies for the new match only.
    let item1 = MonitoredSearch {
        id: sid,
        owner,
        workspace: ws,
        query: needle.clone(),
        cursor_at: Some(now0),
        cursor_message_id: None,
    };
    let now1 = now0 + time::Duration::seconds(60);
    let n1 = process_monitored_search(&saved, &item1, now1, 20)
        .await
        .expect("delta run");
    assert_eq!(n1, 1, "exactly the one new-since-baseline match notifies");

    // The notification is a SavedSearch kind pointing at the fresh message.
    let inbox = notifications
        .list(owner, None, false, Some(50))
        .await
        .expect("inbox");
    assert!(
        inbox.iter().any(|n| n.message_id == fresh
            && matches!(n.kind, aero_common::NotificationKind::SavedSearch)),
        "a SavedSearch notification for the fresh match exists",
    );
    assert!(
        !inbox.iter().any(|n| n.message_id == old.id),
        "the pre-baseline match was never notified",
    );
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn first_worker_delivers_after_enable_time_and_reenable_fences_a_stale_tick() {
    let p = pool();
    let repo = SavedSearchRepo::new(p.clone());
    let notifications = NotificationRepo::new(p.clone());
    let owner = participant(&p).await;
    let workspace = workspace(&p, owner).await;
    let room = room(&p, owner, workspace).await;
    let needle = format!("zqssepoch{}", ParticipantId::new());
    let search = repo
        .create(owner, workspace, "enable floor", &needle)
        .await
        .unwrap();
    repo.set_notify_new_capped_authorized(search, owner, true, 50)
        .await
        .unwrap();
    let baseline = |search: aero_common::SavedSearchId| {
        sqlx::query_as::<_, (time::OffsetDateTime, time::OffsetDateTime, uuid::Uuid)>(
            "SELECT monitor_enabled_at, monitor_floor_at, monitor_floor_message_id
               FROM saved_searches WHERE id = $1",
        )
        .bind(search.to_uuid())
        .fetch_one(&p)
    };
    let (enabled, floor, floor_id) = baseline(search).await.unwrap();
    assert_eq!(floor, enabled);
    let greatest_uuid = uuid::Uuid::from_u128(u128::MAX);
    assert_eq!(floor_id, greatest_uuid);
    let earlier = insert_match(
        &p,
        room,
        owner,
        &needle,
        enabled - time::Duration::microseconds(1),
    )
    .await;
    let equal = insert_match(&p, room, owner, &needle, enabled).await;
    let first = insert_match(
        &p,
        room,
        owner,
        &needle,
        enabled + time::Duration::microseconds(1),
    )
    .await;
    let scan = repo.begin_monitored_scan().await.unwrap().unwrap();
    let snapshot = repo.list_monitored_page(scan, None, 200).await.unwrap();
    let item = snapshot.iter().find(|item| item.id == search).unwrap();
    assert_eq!(item.cursor_at, Some(enabled));
    assert_eq!(item.cursor_message_id.unwrap().to_uuid(), greatest_uuid);
    assert_eq!(
        process_monitored_search(&repo, item, scan.as_of(), 20)
            .await
            .unwrap(),
        1
    );

    // An already-enabled write keeps the original floor on retry.
    repo.set_notify_new_capped_authorized(search, owner, true, 50)
        .await
        .unwrap();
    assert_eq!(baseline(search).await.unwrap().0, enabled);
    repo.set_notify_new_capped_authorized(search, owner, false, 50)
        .await
        .unwrap();
    let stopped_at: time::OffsetDateTime = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&p)
        .await
        .unwrap();
    let disabled = insert_match(&p, room, owner, &needle, stopped_at).await;
    repo.set_notify_new_capped_authorized(search, owner, true, 50)
        .await
        .unwrap();
    let (reenabled, floor, _) = baseline(search).await.unwrap();
    assert!(reenabled > stopped_at);
    assert_eq!(floor, reenabled);
    let second = insert_match(
        &p,
        room,
        owner,
        &needle,
        reenabled + time::Duration::microseconds(1),
    )
    .await;
    assert_eq!(
        process_monitored_search(&repo, item, scan.as_of(), 20)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        process_monitored_search(&repo, item, reenabled + time::Duration::seconds(1), 20)
            .await
            .unwrap(),
        1
    );

    let actual: Vec<_> = notifications
        .list(owner, None, false, Some(50))
        .await
        .unwrap()
        .into_iter()
        .filter(|row| matches!(row.kind, aero_common::NotificationKind::SavedSearch))
        .map(|row| row.message_id)
        .collect();
    assert_eq!(actual.len(), 2);
    assert!(actual.contains(&first) && actual.contains(&second));
    assert!(!actual.contains(&earlier) && !actual.contains(&equal) && !actual.contains(&disabled));
}
