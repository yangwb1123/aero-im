use super::*;
use aero_common::{ParticipantId, RoomId};

fn pool() -> PgPool {
    let url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://aero:aero_dev_pw@localhost:5432/aero".into());
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(4)
        .connect_lazy(&url)
        .expect("connect_lazy never fails on a well-formed URL")
}

async fn fixture(p: &PgPool) -> (RoomId, ParticipantId) {
    let actor = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1,'human',$2)")
        .bind(actor.to_uuid())
        .bind(format!("poll-actor-{actor}"))
        .execute(p)
        .await
        .expect("insert participant");
    let room = RoomId::new();
    sqlx::query(
        "INSERT INTO rooms (id, kind, name, created_by, created_at, workspace_id)
         VALUES ($1,'group',$2,$3, now(), '00000000-0000-0000-0000-000000000000')",
    )
    .bind(room.to_uuid())
    .bind("poll-room")
    .bind(actor.to_uuid())
    .execute(p)
    .await
    .expect("insert room");
    sqlx::query(
        "INSERT INTO workspace_members
             (workspace_id, participant_id, role)
         VALUES ('00000000-0000-0000-0000-000000000000', $1, 'member')",
    )
    .bind(actor.to_uuid())
    .execute(p)
    .await
    .expect("join workspace");
    sqlx::query(
        "INSERT INTO room_members (room_id, participant_id, role)
         VALUES ($1, $2, 'owner')",
    )
    .bind(room.to_uuid())
    .bind(actor.to_uuid())
    .execute(p)
    .await
    .expect("join room");
    (room, actor)
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_create_vote_tally_close_roundtrip() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;

    let opts = vec!["A".to_string(), "B".to_string(), "C".to_string()];
    let poll = repo
        .create(room, actor, "pick one", &opts, false)
        .await
        .unwrap();

    let got = repo.get(poll).await.unwrap().expect("poll exists");
    assert_eq!(got.options.len(), 3);
    assert!(!got.multi);
    assert!(!got.is_closed());
    assert_eq!(repo.room_of(poll).await.unwrap(), Some(room));

    // Vote for option 1.
    repo.vote_ballot(poll, actor, room, &[1]).await.unwrap();
    assert!(repo.has_voted(poll, actor).await.unwrap());
    let tally = repo.tally(poll).await.unwrap();
    assert_eq!(tally, vec![0, 1, 0], "one vote on option index 1");

    // Close (creator) — then a second close is a no-op.
    assert!(
        repo.close_authorized(poll, actor, room).await.unwrap(),
        "creator closed it"
    );
    assert!(
        !repo.close_authorized(poll, actor, room).await.unwrap(),
        "already closed"
    );
    assert!(repo.get(poll).await.unwrap().unwrap().is_closed());
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_single_choice_revote_replaces() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;

    let opts = vec!["A".to_string(), "B".to_string()];
    let poll = repo
        .create(room, actor, "single", &opts, false)
        .await
        .unwrap();

    repo.vote_ballot(poll, actor, room, &[0]).await.unwrap();
    repo.vote_ballot(poll, actor, room, &[1]).await.unwrap(); // re-vote replaces
    let tally = repo.tally(poll).await.unwrap();
    assert_eq!(
        tally,
        vec![0, 1],
        "single-choice keeps exactly the latest vote"
    );
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_multi_choice_accumulates() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;

    let opts = vec!["A".to_string(), "B".to_string(), "C".to_string()];
    let poll = repo
        .create(room, actor, "multi", &opts, true)
        .await
        .unwrap();

    repo.vote_ballot(poll, actor, room, &[0, 2]).await.unwrap();
    repo.vote_ballot(poll, actor, room, &[2]).await.unwrap(); // idempotent
    let tally = repo.tally(poll).await.unwrap();
    assert_eq!(
        tally,
        vec![1, 0, 1],
        "multi-choice keeps each distinct option"
    );
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_closed_rejects_vote_and_out_of_range() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;

    let opts = vec!["A".to_string(), "B".to_string()];
    let poll = repo.create(room, actor, "q", &opts, false).await.unwrap();

    // Out-of-range option is rejected.
    assert!(matches!(
        repo.vote_ballot(poll, actor, room, &[9]).await,
        Err(VoteError::OutOfRange)
    ));

    // Once closed, even a valid option is rejected.
    assert!(repo.close_authorized(poll, actor, room).await.unwrap());
    assert!(matches!(
        repo.vote_ballot(poll, actor, room, &[0]).await,
        Err(VoteError::Closed)
    ));
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_ballot_validation_is_atomic_without_prefix_writes() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;
    let opts = vec!["A".to_string(), "B".to_string(), "C".to_string()];
    let multi = repo
        .create(room, actor, "multi", &opts, true)
        .await
        .unwrap();

    assert!(matches!(
        repo.vote_ballot(multi, actor, room, &[0, 99]).await,
        Err(VoteError::OutOfRange)
    ));
    assert!(matches!(
        repo.vote_ballot(multi, actor, room, &[0, 0]).await,
        Err(VoteError::DuplicateOption)
    ));
    let oversized = vec![0; MAX_OPTIONS + 1];
    assert!(matches!(
        repo.vote_ballot(multi, actor, room, &oversized).await,
        Err(VoteError::TooManyOptions)
    ));
    assert_eq!(
        repo.tally(multi).await.unwrap(),
        vec![0, 0, 0],
        "an invalid batch must not commit its valid prefix"
    );

    let single = repo
        .create(room, actor, "single", &opts, false)
        .await
        .unwrap();
    repo.vote_ballot(single, actor, room, &[1]).await.unwrap();
    assert!(matches!(
        repo.vote_ballot(single, actor, room, &[0, 2]).await,
        Err(VoteError::SingleChoiceMultiple)
    ));
    assert!(matches!(
        repo.vote_ballot(single, actor, room, &[99]).await,
        Err(VoteError::OutOfRange)
    ));
    assert_eq!(
        repo.tally(single).await.unwrap(),
        vec![0, 1, 0],
        "invalid replacement ballots must preserve the old single choice"
    );
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_vote_access_revocation_rolls_back_single_choice_delete() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;
    let opts = vec!["A".to_string(), "B".to_string()];
    let poll = repo
        .create(room, actor, "single", &opts, false)
        .await
        .unwrap();
    repo.vote_ballot(poll, actor, room, &[1]).await.unwrap();

    sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
        .bind(room.to_uuid())
        .bind(actor.to_uuid())
        .execute(&p)
        .await
        .unwrap();
    assert!(matches!(
        repo.vote_ballot(poll, actor, room, &[0]).await,
        Err(VoteError::Forbidden)
    ));
    assert_eq!(
        repo.tally(poll).await.unwrap(),
        vec![0, 1],
        "authorization failure must roll back the replacement delete"
    );
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_create_rechecks_access_in_insert_transaction() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;

    sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
        .bind(room.to_uuid())
        .bind(actor.to_uuid())
        .execute(&p)
        .await
        .unwrap();
    assert!(matches!(
        repo.create(
            room,
            actor,
            "must not persist",
            &["A".to_owned(), "B".to_owned()],
            false,
        )
        .await,
        Err(CreatePollError::Forbidden)
    ));
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM polls WHERE room_id = $1")
        .bind(room.to_uuid())
        .fetch_one(&p)
        .await
        .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_membership_revocation_wins_before_vote_commit() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;
    let poll = repo
        .create(
            room,
            actor,
            "revocation race",
            &["A".to_owned(), "B".to_owned()],
            false,
        )
        .await
        .unwrap();

    // Hold the mutable authorization edge exactly as a revocation writer
    // would. The vote cannot pass its FOR SHARE authorization fence until
    // this transaction commits the delete.
    let mut revoker = p.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut revoker)
        .await
        .unwrap();
    sqlx::query(
        r"SELECT participant_id
            FROM room_members
           WHERE room_id = $1 AND participant_id = $2
           FOR UPDATE",
    )
    .bind(room.to_uuid())
    .bind(actor.to_uuid())
    .fetch_one(&mut *revoker)
    .await
    .unwrap();
    let racing_repo = repo.clone();
    let vote = tokio::spawn(async move { racing_repo.vote_ballot(poll, actor, room, &[0]).await });
    tokio::task::yield_now().await;
    sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
        .bind(room.to_uuid())
        .bind(actor.to_uuid())
        .execute(&mut *revoker)
        .await
        .unwrap();
    revoker.commit().await.unwrap();

    assert!(matches!(vote.await.unwrap(), Err(VoteError::Forbidden)));
    assert_eq!(
        repo.tally(poll).await.unwrap(),
        vec![0, 0],
        "a vote waiting behind a committed revocation must not persist"
    );
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_membership_revocation_wins_before_close_commit() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;
    let poll = repo
        .create(
            room,
            actor,
            "close revocation race",
            &["A".to_owned(), "B".to_owned()],
            false,
        )
        .await
        .unwrap();

    let mut revoker = p.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut revoker)
        .await
        .unwrap();
    sqlx::query(
        r"SELECT participant_id
            FROM room_members
           WHERE room_id = $1 AND participant_id = $2
           FOR UPDATE",
    )
    .bind(room.to_uuid())
    .bind(actor.to_uuid())
    .fetch_one(&mut *revoker)
    .await
    .unwrap();
    let racing_repo = repo.clone();
    let close = tokio::spawn(async move { racing_repo.close_authorized(poll, actor, room).await });
    tokio::task::yield_now().await;
    sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
        .bind(room.to_uuid())
        .bind(actor.to_uuid())
        .execute(&mut *revoker)
        .await
        .unwrap();
    revoker.commit().await.unwrap();

    assert!(matches!(
        close.await.unwrap(),
        Err(ClosePollError::Forbidden)
    ));
    assert!(
        !repo.get(poll).await.unwrap().unwrap().is_closed(),
        "a close waiting behind a committed revocation must not persist"
    );
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_close_wins_row_lock_race_and_rejects_whole_ballot() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, actor) = fixture(&p).await;
    let opts = vec!["A".to_string(), "B".to_string()];
    let poll = repo
        .create(room, actor, "race", &opts, false)
        .await
        .unwrap();

    let mut closer = p.begin().await.unwrap();
    sqlx::query("SELECT id FROM polls WHERE id = $1 FOR UPDATE")
        .bind(poll.to_uuid())
        .fetch_one(&mut *closer)
        .await
        .unwrap();
    let racing_repo = repo.clone();
    let vote = tokio::spawn(async move { racing_repo.vote_ballot(poll, actor, room, &[0]).await });
    sqlx::query("UPDATE polls SET closed_at = now() WHERE id = $1")
        .bind(poll.to_uuid())
        .execute(&mut *closer)
        .await
        .unwrap();
    closer.commit().await.unwrap();

    assert!(matches!(vote.await.unwrap(), Err(VoteError::Closed)));
    assert_eq!(repo.tally(poll).await.unwrap(), vec![0, 0]);
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn poll_close_is_creator_only() {
    let p = pool();
    let repo = PollRepo::new(p.clone());
    let (room, creator) = fixture(&p).await;
    let (_other_room, stranger) = fixture(&p).await;

    let opts = vec!["A".to_string(), "B".to_string()];
    let poll = repo.create(room, creator, "q", &opts, false).await.unwrap();

    // Give the stranger legitimate room access so this exercises the
    // creator-only branch rather than the earlier access fence.
    sqlx::query(
        "INSERT INTO room_members (room_id, participant_id, role)
         VALUES ($1, $2, 'member')",
    )
    .bind(room.to_uuid())
    .bind(stranger.to_uuid())
    .execute(&p)
    .await
    .unwrap();
    assert!(matches!(
        repo.close_authorized(poll, stranger, room).await,
        Err(ClosePollError::NotCreator)
    ));
    assert!(!repo.get(poll).await.unwrap().unwrap().is_closed());
    // The creator can.
    assert!(repo.close_authorized(poll, creator, room).await.unwrap());
}
