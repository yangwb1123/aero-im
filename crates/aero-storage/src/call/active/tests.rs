use super::*;
use crate::{CallTranscriptRepo, DmRepo, RoomRepo, WorkspaceRepo};
use aero_common::{CallMode, RoomKind, WorkspaceRole};

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn discovery_requires_current_access_and_an_effective_sfu_leg() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(5)
        .connect(&std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required"))
        .await
        .unwrap();
    let owner = ParticipantId::new();
    let reader = ParticipantId::new();
    let suspended = ParticipantId::new();
    let outsider = ParticipantId::new();
    for actor in [owner, reader, suspended, outsider] {
        sqlx::query(
            "INSERT INTO participants (id, kind, display_name) VALUES ($1,'human','SFU discovery')",
        )
        .bind(actor.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    }
    let workspaces = WorkspaceRepo::new(pool.clone());
    let workspace = workspaces
        .create("Calls".into(), format!("sfu-{owner}"), owner)
        .await
        .unwrap()
        .id;
    for actor in [reader, suspended] {
        workspaces
            .add_member(workspace, actor, WorkspaceRole::Member)
            .await
            .unwrap();
    }
    let rooms = RoomRepo::new(pool.clone());
    let room = rooms
        .create_in_workspace(workspace, RoomKind::Group, Some("Calls".into()), owner)
        .await
        .unwrap()
        .id;
    rooms.add_member(room, reader).await.unwrap();
    rooms.add_member(room, suspended).await.unwrap();
    let direct = DmRepo::new(pool.clone())
        .find_or_create_in_workspace(workspace, owner, reader)
        .await
        .unwrap()
        .id;
    let repo = CallRepo::new(pool.clone());
    for (target, mode) in [(room, CallMode::P2p), (direct, CallMode::Sfu)] {
        repo.start(CallId::new(), target, owner, CallKind::Audio, mode, &[])
            .await
            .unwrap();
    }
    let legacy = CallId::new();
    repo.start(legacy, room, owner, CallKind::Video, CallMode::Sfu, &[])
        .await
        .unwrap();
    assert!(repo
        .authorize_legacy_active(legacy, owner, room, None, None)
        .await
        .is_ok());
    assert!(matches!(
        repo.join_participant_authorized_generation_scoped(
            legacy,
            reader,
            room,
            CallKind::Video,
            GroupJoinScope::Existing(Uuid::new_v4()),
        )
        .await,
        Err(Error::Forbidden(_))
    ));

    let departed = CallId::new();
    let (_, owner_generation) = repo
        .start_room_sfu_authorized(owner, room, departed, CallKind::Video, Uuid::new_v4())
        .await
        .unwrap();
    assert!(matches!(
        repo.join_participant_authorized_generation(departed, reader, room, CallKind::Video)
            .await,
        Err(Error::Forbidden(_))
    ));
    assert!(matches!(
        repo.authorize_legacy_active(departed, owner, room, None, None)
            .await,
        Err(Error::Forbidden(_))
    ));
    assert!(matches!(
        repo.end_authorized(departed, owner, room, "ended").await,
        Err(Error::Forbidden(_))
    ));
    let transcripts = CallTranscriptRepo::new(pool.clone());
    assert!(matches!(
        transcripts
            .append_authorized(departed, owner, room, "legacy caption")
            .await,
        Err(Error::Forbidden(_))
    ));

    let (_, first_reader_leg) = repo
        .join_participant_authorized_generation_scoped(
            departed,
            reader,
            room,
            CallKind::Video,
            GroupJoinScope::Existing(Uuid::new_v4()),
        )
        .await
        .unwrap();
    let owner_exit = repo
        .retire_group_leg(departed, owner, owner_generation)
        .await
        .unwrap()
        .unwrap();
    assert!(owner_exit.left && !owner_exit.ended);
    assert!(repo
        .get(departed)
        .await
        .unwrap()
        .unwrap()
        .ended_at
        .is_none());
    let (_, reader_leg) = repo
        .join_participant_authorized_generation_scoped(
            departed,
            reader,
            room,
            CallKind::Video,
            GroupJoinScope::Existing(Uuid::new_v4()),
        )
        .await
        .unwrap();
    assert!(repo
        .retire_group_leg(departed, reader, first_reader_leg)
        .await
        .unwrap()
        .is_none());
    let reader_exit = repo
        .retire_group_leg(departed, reader, reader_leg)
        .await
        .unwrap()
        .unwrap();
    assert!(reader_exit.left && reader_exit.ended);
    let report = transcripts
        .report_authorized(reader, room, departed, None)
        .await
        .unwrap();
    assert!(report.lines.is_empty() && report.recap.is_none());
    assert!(matches!(
        repo.join_participant_authorized_generation_scoped(
            departed,
            reader,
            room,
            CallKind::Video,
            GroupJoinScope::Existing(Uuid::new_v4()),
        )
        .await,
        Err(Error::Conflict(_))
    ));
    assert!(matches!(
        repo.start_room_sfu_authorized(
            owner,
            direct,
            CallId::new(),
            CallKind::Audio,
            Uuid::new_v4()
        )
        .await,
        Err(Error::Forbidden(_))
    ));
    let stale = CallId::new();
    let (_, initial) = repo
        .start_room_sfu_authorized(suspended, room, stale, CallKind::Audio, Uuid::new_v4())
        .await
        .unwrap();
    let (_, replacement) = repo
        .join_participant_authorized_generation_scoped(
            stale,
            suspended,
            room,
            CallKind::Audio,
            GroupJoinScope::Existing(Uuid::new_v4()),
        )
        .await
        .unwrap();
    assert!(!repo
        .sfu_media_leg_is_current(stale, suspended, initial)
        .await
        .unwrap());
    assert!(repo
        .sfu_media_leg_is_current(stale, suspended, replacement)
        .await
        .unwrap());
    sqlx::query("INSERT INTO workspace_deactivations (workspace_id, participant_id, deactivated_by) VALUES ($1,$2,$3)")
        .bind(workspace.to_uuid()).bind(suspended.to_uuid()).bind(owner.to_uuid())
        .execute(&pool).await.unwrap();
    assert!(!repo
        .sfu_media_leg_is_current(stale, suspended, replacement)
        .await
        .unwrap());
    assert!(repo
        .list_active_sfu_for_room(reader, room)
        .await
        .unwrap()
        .is_empty());
    let revoked = repo
        .retire_group_leg(stale, suspended, replacement)
        .await
        .unwrap()
        .unwrap();
    assert!(revoked.ended);

    let kicked = CallId::new();
    let (_, generation) = repo
        .start_room_sfu_authorized(reader, room, kicked, CallKind::Audio, Uuid::new_v4())
        .await
        .unwrap();
    rooms.remove_member(room, reader).await.unwrap();
    let removed = repo
        .retire_group_leg(kicked, reader, generation)
        .await
        .unwrap()
        .unwrap();
    // The room-removal trigger has already written left_at. The exact media
    // or socket owner must still finalize that empty managed aggregate.
    assert!(!removed.left && removed.ended);
    rooms.add_member(room, reader).await.unwrap();

    let race = CallId::new();
    let (_, first) = repo
        .start_room_sfu_authorized(owner, room, race, CallKind::Audio, Uuid::new_v4())
        .await
        .unwrap();
    let (_, second) = repo
        .join_participant_authorized_generation_scoped(
            race,
            reader,
            room,
            CallKind::Audio,
            GroupJoinScope::Existing(Uuid::new_v4()),
        )
        .await
        .unwrap();
    let (one, two) = tokio::join!(
        repo.retire_group_leg(race, owner, first),
        repo.retire_group_leg(race, reader, second)
    );
    let one = one.unwrap().unwrap();
    let two = two.unwrap().unwrap();
    assert!(one.left && two.left && (one.ended != two.ended));
    assert!(repo.get(race).await.unwrap().unwrap().ended_at.is_some());

    let mut tx = pool.begin().await.unwrap();
    let mut expected = Vec::new();
    for _ in 0..ACTIVE_CALL_LIMIT + 2 {
        let id = CallId::new();
        crate::call::authorization::insert_call_aggregate(
            &mut tx,
            id,
            room,
            owner,
            CallKind::Video,
            CallMode::Sfu,
            &[],
            OffsetDateTime::UNIX_EPOCH,
        )
        .await
        .unwrap();
        sqlx::query("INSERT INTO managed_group_calls (call_id) VALUES ($1)")
            .bind(id.to_uuid())
            .execute(&mut *tx)
            .await
            .unwrap();
        expected.push(id);
    }
    tx.commit().await.unwrap();
    expected.sort_unstable_by_key(|id| std::cmp::Reverse(id.to_uuid()));
    expected.truncate(usize::try_from(ACTIVE_CALL_LIMIT).unwrap());
    let calls = repo.list_active_sfu_for_room(reader, room).await.unwrap();
    assert!(calls.iter().all(|call| call.kind == CallKind::Video));
    assert_eq!(
        calls.into_iter().map(|call| call.id).collect::<Vec<_>>(),
        expected
    );
    for (actor, target) in [(owner, direct), (outsider, room), (suspended, room)] {
        assert!(matches!(
            repo.list_active_sfu_for_room(actor, target).await,
            Err(Error::Forbidden(_))
        ));
    }
}
