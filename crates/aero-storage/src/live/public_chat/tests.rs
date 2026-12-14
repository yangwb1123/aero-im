use super::*;
use crate::{
    stream::NewStream, RoomRepo, StreamChatSettingsRepo, StreamFollowRepo, StreamModRepo,
    StreamRepo, SubscriptionRepo, WorkspaceRepo,
};
use aero_common::{RoomId, RoomKind, StreamProtocol};
use sqlx::PgPool;

#[test]
fn public_chat_budget_counts_utf8_bytes_after_trimming() {
    let allowed = format!("  {}ab  ", "字".repeat(166));
    assert_eq!(normalized_chat_body(&allowed).unwrap().len(), 500);
    assert!(normalized_chat_body(&"字".repeat(167)).is_err());
    assert!(normalized_chat_body(" \n\t ").is_err());
    assert!(matches!(
        normalized_chat_body("text\0text"),
        Err(Error::Invalid(_))
    ));
}

async fn fixture() -> (PgPool, LiveRepo, StreamRepo, ParticipantId, ParticipantId) {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(6)
        .connect(&std::env::var("DATABASE_URL").expect("isolated DATABASE_URL"))
        .await
        .unwrap();
    let owner = ParticipantId::new();
    let viewer = ParticipantId::new();
    for actor in [owner, viewer] {
        sqlx::query(
            "INSERT INTO participants (id,kind,display_name) VALUES ($1,'human','Public chat')",
        )
        .bind(actor.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    }
    let live = LiveRepo::new(pool.clone());
    let streams = StreamRepo::new(pool.clone());
    (pool, live, streams, owner, viewer)
}

async fn create_live(streams: &StreamRepo, owner: ParticipantId, room: Option<RoomId>) -> Ulid {
    let stream = streams
        .create(NewStream {
            owner_id: owner,
            room_id: room,
            title: "Public chat fixture".into(),
            protocol: StreamProtocol::Rtmp,
            stream_key: None,
        })
        .await
        .unwrap();
    streams
        .mark_live(stream.id, &format!("/hls/{}/index.m3u8", stream.id))
        .await
        .unwrap();
    stream.id
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn public_history_excludes_old_private_rows_and_pages_exact_ordinals() {
    let (pool, live, streams, owner, viewer) = fixture().await;
    let workspace = WorkspaceRepo::new(pool.clone())
        .create("Public chat".into(), format!("chat-{owner}"), owner)
        .await
        .unwrap()
        .id;
    let room = RoomRepo::new(pool.clone())
        .create_in_workspace(
            workspace,
            RoomKind::Group,
            Some("Private chat context".into()),
            owner,
        )
        .await
        .unwrap()
        .id;
    let stream = create_live(&streams, owner, Some(room)).await;
    live.insert_chat(stream, owner, "Historical room chat", false)
        .await
        .unwrap();
    assert!(matches!(
        live.public_chat_page(stream, owner, None, 50).await,
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        live.public_chat_history(stream, owner, 3, 50).await,
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        live.post_public_chat(stream, owner, Uuid::new_v4(), "private", Ok(()))
            .await,
        Err(PublicChatPostError::Other(Error::NotFound(_)))
    ));

    sqlx::query("DELETE FROM rooms WHERE id = $1")
        .bind(room.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    let initial = live
        .public_chat_page(stream, viewer, None, 50)
        .await
        .unwrap();
    assert!(initial.lines.is_empty());
    assert!(initial.next_after.is_none());
    for body in ["First", "Second", "Third"] {
        live.post_public_chat(stream, viewer, Uuid::new_v4(), body, Ok(()))
            .await
            .unwrap();
    }
    let page = live.public_chat_page(stream, owner, None, 2).await.unwrap();
    assert_eq!(
        page.lines
            .iter()
            .map(|row| row.ordinal.as_str())
            .collect::<Vec<_>>(),
        ["2", "3"]
    );
    assert_eq!(page.next_after.as_deref(), Some("3"));
    let page = live
        .public_chat_page(stream, owner, Some(0), 2)
        .await
        .unwrap();
    assert_eq!(
        page.lines
            .iter()
            .map(|row| row.ordinal.as_str())
            .collect::<Vec<_>>(),
        ["1", "2"]
    );
    let page = live
        .public_chat_page(stream, owner, Some(3), 2)
        .await
        .unwrap();
    assert!(page.lines.is_empty());
    assert_eq!(page.next_after.as_deref(), Some("3"));
    assert_eq!(live.recent_chat(stream, 50).await.unwrap().len(), 4);
    let history = live
        .public_chat_history(stream, viewer, 4, 2)
        .await
        .unwrap();
    assert_eq!(
        history
            .lines
            .iter()
            .map(|row| row.ordinal.as_str())
            .collect::<Vec<_>>(),
        ["2", "3"]
    );
    assert_eq!(history.next_before.as_deref(), Some("2"));
    streams.mark_ended(stream).await.unwrap();
    let oldest = live
        .public_chat_history(stream, viewer, 2, 2)
        .await
        .unwrap();
    assert_eq!(oldest.lines.len(), 1);
    assert_eq!(oldest.lines[0].line.body, "First");
    assert!(oldest.next_before.is_none());
    let start = live
        .public_chat_history(stream, viewer, 1, 50)
        .await
        .unwrap();
    assert!(start.lines.is_empty());
    assert!(start.next_before.is_none());
    assert!(matches!(
        live.public_chat_history(Ulid::new(), owner, 3, 50).await,
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        live.public_chat_page(Ulid::new(), owner, None, 50).await,
        Err(Error::NotFound(_))
    ));
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn concurrent_send_retry_burst_and_terminal_receipts_are_consistent() {
    let (_, live, streams, owner, viewer) = fixture().await;
    let stream = create_live(&streams, owner, None).await;
    let request = Uuid::new_v4();
    let (first, retry) = tokio::join!(
        live.post_public_chat(stream, viewer, request, "  Stable body  ", Ok(())),
        live.post_public_chat(stream, viewer, request, "Stable body", Ok(())),
    );
    let first = first.unwrap();
    assert_eq!(first.line.line.id, retry.unwrap().line.line.id);
    assert_eq!(first.line.ordinal, "1");
    for body in ["Two", "Three", "Four", "Five"] {
        live.post_public_chat(stream, viewer, Uuid::new_v4(), body, Ok(()))
            .await
            .unwrap();
    }
    assert!(matches!(
        live.post_public_chat(stream, viewer, Uuid::new_v4(), "Limited", Ok(()))
            .await,
        Err(PublicChatPostError::Other(Error::RateLimited))
    ));
    let another_actor = live
        .post_public_chat(stream, owner, request, "Owner message", Ok(()))
        .await
        .unwrap();
    assert_eq!(another_actor.line.ordinal, "6");
    assert_ne!(another_actor.line.line.id, first.line.line.id);
    streams.mark_ended(stream).await.unwrap();
    let retry = live
        .post_public_chat(
            stream,
            viewer,
            request,
            "Stable body",
            Err(Error::Invalid("moderation changed".into())),
        )
        .await
        .unwrap();
    assert_eq!(retry.status, "ended");
    assert_eq!(retry.line.line.id, first.line.line.id);
    assert!(matches!(
        live.post_public_chat(stream, viewer, request, "Different", Ok(()))
            .await,
        Err(PublicChatPostError::Other(Error::Conflict(_)))
    ));
    assert!(matches!(
        live.post_public_chat(stream, viewer, Uuid::new_v4(), "Too late", Ok(()))
            .await,
        Err(PublicChatPostError::Other(Error::Conflict(_)))
    ));
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn public_post_observes_bans_timeouts_modes_and_existing_slow_mode_history() {
    let (pool, live, streams, owner, viewer) = fixture().await;
    let stream = create_live(&streams, owner, None).await;
    let settings = StreamChatSettingsRepo::new(pool.clone());
    settings.set(stream, 15, true, true).await.unwrap();
    let next = || live.post_public_chat(stream, viewer, Uuid::new_v4(), "A viewer note", Ok(()));
    assert!(
        matches!(next().await, Err(PublicChatPostError::Other(Error::Forbidden(msg))) if msg.contains("followers only"))
    );
    StreamFollowRepo::new(pool.clone())
        .follow(viewer, owner)
        .await
        .unwrap();
    assert!(
        matches!(next().await, Err(PublicChatPostError::Other(Error::Forbidden(msg))) if msg.contains("subscribers only"))
    );
    let subscriptions = SubscriptionRepo::new(pool.clone());
    let tier = subscriptions
        .create_tier(owner, "Member", 100, None)
        .await
        .unwrap();
    subscriptions.subscribe(owner, viewer, tier).await.unwrap();
    let moderation = StreamModRepo::new(pool.clone());
    moderation
        .ban_authorized(
            stream,
            viewer,
            owner,
            None,
            Some(OffsetDateTime::now_utc() + Duration::minutes(5)),
        )
        .await
        .unwrap();
    assert!(
        matches!(next().await, Err(PublicChatPostError::Other(Error::Forbidden(msg))) if msg.contains("banned"))
    );
    moderation
        .ban_authorized(
            stream,
            viewer,
            owner,
            None,
            Some(OffsetDateTime::UNIX_EPOCH),
        )
        .await
        .unwrap();
    live.insert_chat(stream, viewer, "Earlier legacy message", true)
        .await
        .unwrap();
    assert!(matches!(
        next().await,
        Err(PublicChatPostError::SlowMode {
            retry_after_secs: 1..=15,
            interval_secs: 15
        })
    ));
    settings.set(stream, 0, true, true).await.unwrap();
    let viewer_line = next().await.unwrap();
    assert!(viewer_line.line.line.is_subscriber);
    let owner_line = live
        .post_public_chat(stream, owner, Uuid::new_v4(), "Owner exempt", Ok(()))
        .await
        .unwrap();
    assert!(!owner_line.line.line.is_subscriber);
    crate::ParticipantRepo::new(pool)
        .delete_participant(viewer)
        .await
        .unwrap();
    assert!(
        matches!(next().await, Err(PublicChatPostError::Other(Error::Forbidden(msg))) if msg.contains("inactive"))
    );
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn public_post_waits_for_stream_end_without_committing_a_line() {
    let (pool, live, streams, owner, viewer) = fixture().await;
    let stream = create_live(&streams, owner, None).await;
    let mut end = pool.begin().await.unwrap();
    sqlx::query("UPDATE streams SET status = 'ended', ended_at = clock_timestamp() WHERE id = $1")
        .bind(Uuid::from_u128(stream.0))
        .execute(&mut *end)
        .await
        .unwrap();
    let mut post = tokio::spawn(async move {
        live.post_public_chat(stream, viewer, Uuid::new_v4(), "Racing end", Ok(()))
            .await
    });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(120), &mut post)
            .await
            .is_err()
    );
    end.commit().await.unwrap();
    assert!(matches!(
        post.await.unwrap(),
        Err(PublicChatPostError::Other(Error::Conflict(_)))
    ));
    let page = LiveRepo::new(pool)
        .public_chat_page(stream, viewer, None, 50)
        .await
        .unwrap();
    assert_eq!(page.status, "ended");
    assert!(page.lines.is_empty());
}

#[test]
fn slow_mode_wait_rounds_up_only_a_positive_remainder() {
    let last = OffsetDateTime::UNIX_EPOCH;
    assert_eq!(slow_mode_wait_secs(None, last, 5), None);
    assert_eq!(slow_mode_wait_secs(Some(last), last, 0), None);
    assert_eq!(
        slow_mode_wait_secs(Some(last), last + Duration::milliseconds(4400), 5),
        Some(1)
    );
    assert_eq!(
        slow_mode_wait_secs(Some(last), last + Duration::seconds(3), 5),
        Some(2)
    );
    assert_eq!(
        slow_mode_wait_secs(Some(last), last + Duration::seconds(5), 5),
        None
    );
    assert_eq!(
        slow_mode_wait_secs(Some(last), last - Duration::seconds(5), 5),
        Some(5)
    );
    assert_eq!(
        slow_mode_wait_secs(Some(last), last, 999_999),
        Some(i64::from(MAX_SLOW_MODE_SECS))
    );
}
