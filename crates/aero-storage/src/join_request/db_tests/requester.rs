use super::*;
use sqlx::postgres::PgPoolOptions;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn applicant_scope_and_version_survive_concurrent_submissions_and_fast_decisions() {
    let p = PgPoolOptions::new()
        .max_connections(4)
        .connect(&std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required"))
        .await
        .unwrap();
    let repo = JoinRequestRepo::new(p.clone());
    let owner = mk_participant(&p).await;
    let requester = mk_participant(&p).await;
    let other = mk_participant(&p).await;
    let outsider = mk_participant(&p).await;
    let workspace = mk_workspace(&p, owner).await;
    let other_workspace = WorkspaceRepo::new(p.clone())
        .create("Other tenant".into(), format!("other-{owner}"), owner)
        .await
        .unwrap()
        .id;
    let room = mk_room(&p, workspace, owner).await;
    RoomRepo::new(p.clone())
        .set_visibility(room, true)
        .await
        .unwrap();
    enroll(&p, workspace, requester, "member").await;
    enroll(&p, workspace, other, "member").await;
    enroll(&p, other_workspace, requester, "member").await;

    assert!(matches!(
        repo.applicant_status(workspace, room, outsider).await,
        Err(JoinRequestWriteError::RequesterNotMember)
    ));
    for (scope, target) in [(other_workspace, room), (workspace, RoomId::new())] {
        assert!(matches!(
            repo.applicant_status(scope, target, requester).await,
            Err(JoinRequestWriteError::NotFound)
        ));
        assert!(matches!(
            repo.submit_applicant_request(scope, target, requester, None)
                .await,
            Err(JoinRequestWriteError::NotFound)
        ));
    }
    let no_history = repo
        .applicant_status(workspace, room, requester)
        .await
        .unwrap();
    assert!(!no_history.is_member && no_history.request.is_none());

    let (first, repeated) = tokio::join!(
        repo.submit_applicant_request(workspace, room, requester, None),
        repo.submit_applicant_request(workspace, room, requester, None),
    );
    let first = first.unwrap().request.unwrap();
    assert_eq!(first.status, "pending");
    assert_eq!(first.id, repeated.unwrap().request.unwrap().id);
    assert!(repo
        .applicant_status(workspace, room, other)
        .await
        .unwrap()
        .request
        .is_none());
    repo.decide_authorized(first.id, "denied", owner)
        .await
        .unwrap();

    let stale = repo
        .submit_applicant_request(workspace, room, requester, None)
        .await
        .unwrap();
    assert!(!stale.is_member);
    let denied = stale.request.unwrap();
    assert_eq!(denied.id, first.id);
    assert_eq!(denied.status, "denied");
    let public = serde_json::to_value(denied).unwrap();
    assert!(public.get("decided_by").is_none() && public.get("requester_id").is_none());

    let second = repo
        .submit_applicant_request(workspace, room, requester, Some(first.id))
        .await
        .unwrap()
        .request
        .unwrap();
    assert_ne!(second.id, first.id);
    assert_eq!(second.status, "pending");
    repo.decide_authorized(second.id, "approved", owner)
        .await
        .unwrap();
    let admitted = repo
        .submit_applicant_request(workspace, room, requester, Some(first.id))
        .await
        .unwrap();
    assert!(admitted.is_member);
    let approved = admitted.request.unwrap();
    assert_eq!(approved.id, second.id);
    assert_eq!(approved.status, "approved");

    sqlx::query("DELETE FROM workspace_members WHERE workspace_id = $1 AND participant_id = $2")
        .bind(workspace.to_uuid())
        .bind(requester.to_uuid())
        .execute(&p)
        .await
        .unwrap();
    assert!(matches!(
        repo.applicant_status(workspace, room, requester).await,
        Err(JoinRequestWriteError::RequesterNotMember)
    ));
    assert!(matches!(
        repo.submit_applicant_request(workspace, room, requester, Some(second.id))
            .await,
        Err(JoinRequestWriteError::RequesterNotMember)
    ));
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn scoped_guests_keep_their_assigned_room_and_pending_approval_rechecks_guest_changes() {
    let url = std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required");
    let p = PgPoolOptions::new()
        .max_connections(4)
        .connect(&url)
        .await
        .unwrap();
    let repo = JoinRequestRepo::new(p.clone());
    let owner = mk_participant(&p).await;
    let scoped_guest = mk_participant(&p).await;
    let role_guest = mk_participant(&p).await;
    let converted = mk_participant(&p).await;
    let workspace = mk_workspace(&p, owner).await;
    let assigned = mk_room(&p, workspace, owner).await;
    let target = mk_room(&p, workspace, owner).await;
    WorkspaceRepo::new(p.clone())
        .add_guest_authorized(workspace, owner, scoped_guest, assigned)
        .await
        .unwrap();
    enroll(&p, workspace, role_guest, "guest").await;
    enroll(&p, workspace, converted, "member").await;

    assert!(
        repo.applicant_status(workspace, assigned, scoped_guest)
            .await
            .unwrap()
            .is_member
    );
    let member_submission = repo
        .submit_applicant_request(workspace, assigned, scoped_guest, None)
        .await
        .unwrap();
    assert!(member_submission.is_member && member_submission.request.is_none());
    assert!(matches!(
        repo.create_authorized(assigned, scoped_guest).await,
        Err(JoinRequestWriteError::AlreadyMember)
    ));
    for actor in [scoped_guest, role_guest] {
        assert!(matches!(
            repo.create_authorized(target, actor).await,
            Err(JoinRequestWriteError::GuestRestricted)
        ));
        assert!(matches!(
            repo.applicant_status(workspace, target, actor).await,
            Err(JoinRequestWriteError::NotFound)
        ));
        assert!(matches!(
            repo.submit_applicant_request(workspace, target, actor, None)
                .await,
            Err(JoinRequestWriteError::NotFound)
        ));
        assert!(matches!(
            repo.applicant_status(workspace, RoomId::new(), actor).await,
            Err(JoinRequestWriteError::NotFound)
        ));
    }

    let mut locked_room = p.begin().await.unwrap();
    sqlx::query("SELECT id FROM rooms WHERE id = $1 FOR UPDATE")
        .bind(target.to_uuid())
        .execute(&mut *locked_room)
        .await
        .unwrap();
    let status = tokio::time::timeout(
        Duration::from_secs(4),
        repo.applicant_status(workspace, target, scoped_guest),
    )
    .await
    .expect("unassigned guest must not wait for the private channel lock");
    assert!(matches!(status, Err(JoinRequestWriteError::NotFound)));
    locked_room.rollback().await.unwrap();

    let pending = repo.create_authorized(target, converted).await.unwrap();
    let waiter_pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .unwrap();
    let waiter_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&waiter_pool)
        .await
        .unwrap();
    let mut holder = p.begin().await.unwrap();
    let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("UPDATE workspace_members SET is_guest = true WHERE workspace_id = $1 AND participant_id = $2")
        .bind(workspace.to_uuid())
        .bind(converted.to_uuid())
        .execute(&mut *holder).await.unwrap();
    let waiter_repo = JoinRequestRepo::new(waiter_pool);
    let approval = tokio::spawn(async move {
        waiter_repo
            .decide_authorized(pending, "approved", owner)
            .await
    });
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let blocked: bool = sqlx::query_scalar("SELECT $2 = ANY(pg_blocking_pids($1))")
                .bind(waiter_pid)
                .bind(holder_pid)
                .fetch_one(&p)
                .await
                .unwrap();
            if blocked {
                break;
            }
            assert!(
                !approval.is_finished(),
                "approval must wait for the guest change"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("approval must block on the guest change transaction");
    holder.commit().await.unwrap();
    assert!(matches!(
        approval.await.unwrap(),
        Err(JoinRequestWriteError::GuestRestricted)
    ));
    assert!(!RoomRepo::new(p.clone())
        .is_member(target, converted)
        .await
        .unwrap());
    assert_eq!(repo.get(pending).await.unwrap().unwrap().status, "pending");
    assert_eq!(
        repo.decide_authorized(pending, "denied", owner)
            .await
            .unwrap()
            .status,
        "denied"
    );
}
