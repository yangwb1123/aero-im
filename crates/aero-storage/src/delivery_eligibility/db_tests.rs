//! Real PG drills: no mocked epochs, authorization, transactions or lock waits.
use super::*;
use crate::{session_delivery_cursor::db_tests::Fixture, DeliveryAdvance, ParticipantRepo};
use std::time::Duration;

async fn capture(f: &Fixture) -> DeliveryEligibilityCertificate {
    DeliveryEligibilityRepo::new(f.pool.clone())
        .capture(f.actor, f.room)
        .await
        .unwrap()
        .unwrap()
}
async fn status(f: &Fixture, expected: &DeliveryEligibilityCertificate) -> EligibilityStatus {
    DeliveryEligibilityRepo::new(f.pool.clone())
        .check(expected, f.actor, f.room)
        .await
        .unwrap()
}
async fn advance(
    f: &Fixture,
    expected: &DeliveryEligibilityCertificate,
    index: usize,
) -> DeliveryAdvance {
    f.repo()
        .advance(
            f.a,
            expected,
            f.room,
            f.messages[index].0,
            f.messages[index].1,
            0,
        )
        .await
        .unwrap()
}
async fn deactivate(f: &Fixture) {
    sqlx::query("INSERT INTO workspace_deactivations(workspace_id,participant_id,deactivated_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING")
        .bind(f.workspace.to_uuid()).bind(f.actor.to_uuid()).bind(f.owner.to_uuid()).execute(&f.pool).await.unwrap();
}
async fn reactivate(f: &Fixture) {
    sqlx::query("DELETE FROM workspace_deactivations WHERE workspace_id=$1 AND participant_id=$2")
        .bind(f.workspace.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
}
async fn floor(f: &Fixture) -> i64 {
    f.repo()
        .get(f.a, f.room)
        .await
        .unwrap()
        .unwrap()
        .last_delivery_ordinal
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn old_room_certificate_cannot_ack_after_delete_reinsert_even_with_current_access() {
    let f = Fixture::new().await;
    assert_eq!(
        advance(&f, &f.eligibility, 0).await,
        DeliveryAdvance::Advanced
    );
    sqlx::query("DELETE FROM room_members WHERE room_id=$1 AND participant_id=$2")
        .bind(f.room.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    // Even an explicit replay of the old UUID cannot reuse an incarnation.
    sqlx::query("INSERT INTO room_members(room_id,participant_id,delivery_incarnation,role) VALUES($1,$2,$3,'member')")
        .bind(f.room.to_uuid()).bind(f.actor.to_uuid()).bind(f.eligibility.stamp.room_incarnation)
        .execute(&f.pool).await.unwrap();
    assert_eq!(
        advance(&f, &f.eligibility, 2).await,
        DeliveryAdvance::StaleEligibility
    );
    assert_eq!(floor(&f).await, 1);
    let fresh = capture(&f).await;
    assert_ne!(
        fresh.stamp.room_incarnation,
        f.eligibility.stamp.room_incarnation
    );
    assert_eq!(advance(&f, &fresh, 2).await, DeliveryAdvance::Advanced);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn duplicate_join_roles_and_notification_metadata_do_not_rotate_eligibility() {
    let f = Fixture::new().await;
    sqlx::query("INSERT INTO room_members(room_id,participant_id,role) VALUES($1,$2,'member') ON CONFLICT DO NOTHING")
        .bind(f.room.to_uuid()).bind(f.actor.to_uuid()).execute(&f.pool).await.unwrap();
    sqlx::query("UPDATE room_members SET role='admin' WHERE room_id=$1 AND participant_id=$2")
        .bind(f.room.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE workspace_members SET role='admin' WHERE workspace_id=$1 AND participant_id=$2",
    )
    .bind(f.workspace.to_uuid())
    .bind(f.actor.to_uuid())
    .execute(&f.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE participants SET display_name='same access' WHERE id=$1")
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE workspaces SET require_2fa=require_2fa WHERE id=$1")
        .bind(f.workspace.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    crate::NotificationPrefsRepo::new(f.pool.clone())
        .set_level_authorized(f.actor, f.room, "none")
        .await
        .unwrap();
    assert_eq!(capture(&f).await, f.eligibility);
    assert_eq!(
        advance(&f, &f.eligibility, 0).await,
        DeliveryAdvance::Advanced
    );
    assert_eq!(
        advance(&f, &f.eligibility, 0).await,
        DeliveryAdvance::NoChange
    );
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn deactivation_aba_rotates_only_actual_transitions_and_keeps_old_floor() {
    let f = Fixture::new().await;
    assert_eq!(
        advance(&f, &f.eligibility, 0).await,
        DeliveryAdvance::Advanced
    );
    deactivate(&f).await;
    assert_eq!(status(&f, &f.eligibility).await, EligibilityStatus::Denied);
    let epoch: uuid::Uuid = sqlx::query_scalar("SELECT delivery_access_epoch FROM workspace_members WHERE workspace_id=$1 AND participant_id=$2")
        .bind(f.workspace.to_uuid()).bind(f.actor.to_uuid()).fetch_one(&f.pool).await.unwrap();
    deactivate(&f).await;
    let duplicate: uuid::Uuid = sqlx::query_scalar("SELECT delivery_access_epoch FROM workspace_members WHERE workspace_id=$1 AND participant_id=$2")
        .bind(f.workspace.to_uuid()).bind(f.actor.to_uuid()).fetch_one(&f.pool).await.unwrap();
    assert_eq!(epoch, duplicate);
    reactivate(&f).await;
    let fresh = capture(&f).await;
    reactivate(&f).await;
    assert_eq!(capture(&f).await, fresh);
    assert_eq!(
        advance(&f, &f.eligibility, 2).await,
        DeliveryAdvance::StaleEligibility
    );
    assert_eq!(floor(&f).await, 1);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn rollback_discards_all_in_transaction_rotations() {
    let f = Fixture::new().await;
    let mut tx = f.pool.begin().await.unwrap();
    // This multi-statement fixture also writes a workspace root. Declare its
    // relation-write intent before row governance, as a standalone UPDATE does.
    sqlx::query("LOCK TABLE workspaces IN ROW EXCLUSIVE MODE")
        .execute(&mut *tx)
        .await
        .unwrap();
    crate::ownership::lock_membership_governance(&mut tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM room_members WHERE room_id=$1 AND participant_id=$2")
        .bind(f.room.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO room_members(room_id,participant_id,role) VALUES($1,$2,'member')")
        .bind(f.room.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO workspace_deactivations(workspace_id,participant_id) VALUES($1,$2)")
        .bind(f.workspace.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE workspaces SET require_2fa=true WHERE id=$1")
        .bind(f.workspace.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(capture(&f).await, f.eligibility);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn workspace_membership_incarnation_survives_no_delete_reinsert_aba() {
    let f = Fixture::new().await;
    let mut tx = f.pool.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_members WHERE workspace_id=$1 AND participant_id=$2")
        .bind(f.workspace.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO workspace_members(workspace_id,participant_id,role) VALUES($1,$2,'member')",
    )
    .bind(f.workspace.to_uuid())
    .bind(f.actor.to_uuid())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert_ne!(
        capture(&f).await.stamp.workspace_access,
        f.eligibility.stamp.workspace_access
    );
    assert_eq!(
        advance(&f, &f.eligibility, 2).await,
        DeliveryAdvance::StaleEligibility
    );
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn mandatory_2fa_off_on_off_aba_does_not_recertify_old_socket() {
    let f = Fixture::new().await;
    sqlx::query("UPDATE workspaces SET require_2fa=true WHERE id=$1")
        .bind(f.workspace.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(status(&f, &f.eligibility).await, EligibilityStatus::Denied);
    sqlx::query("UPDATE workspaces SET require_2fa=false WHERE id=$1")
        .bind(f.workspace.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(status(&f, &f.eligibility).await, EligibilityStatus::Stale);
    assert_eq!(
        advance(&f, &f.eligibility, 2).await,
        DeliveryAdvance::StaleEligibility
    );
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn totp_effective_state_and_participant_kind_have_persistent_aba_epochs() {
    let f = Fixture::new().await;
    sqlx::query("INSERT INTO totp_secrets(participant_id,secret,activated) VALUES($1,'owned-test-secret',false)")
        .bind(f.actor.to_uuid()).execute(&f.pool).await.unwrap();
    assert_eq!(
        capture(&f).await,
        f.eligibility,
        "pending TOTP is not effective access"
    );
    sqlx::query("UPDATE totp_secrets SET activated=true WHERE participant_id=$1")
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    let active = capture(&f).await;
    sqlx::query("UPDATE totp_secrets SET activated=true WHERE participant_id=$1")
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(capture(&f).await, active, "duplicate activation is stable");
    sqlx::query("DELETE FROM totp_secrets WHERE participant_id=$1")
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO totp_secrets(participant_id,secret,activated) VALUES($1,'owned-test-secret',true)")
        .bind(f.actor.to_uuid()).execute(&f.pool).await.unwrap();
    assert_eq!(status(&f, &active).await, EligibilityStatus::Stale);
    let before_kind = capture(&f).await;
    sqlx::query("UPDATE participants SET kind='bot' WHERE id=$1")
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE participants SET kind='human' WHERE id=$1")
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(status(&f, &before_kind).await, EligibilityStatus::Stale);
}

async fn waiting(pool: &PgPool, blocker: i32, fragment: &str) {
    for _ in 0..150 {
        let observed: bool = sqlx::query_scalar("WITH RECURSIVE waits(pid) AS (SELECT pid FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE $2 UNION SELECT unnest(pg_blocking_pids(pid)) FROM waits) SELECT EXISTS(SELECT 1 FROM waits WHERE pid=$1)")
            .bind(blocker).bind(format!("%{fragment}%")).fetch_one(pool).await.unwrap();
        if observed {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("no actual PG lock wait for {fragment}");
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn ack_waits_for_governance_and_compares_stamp_after_actual_locks() {
    let f = Fixture::new().await;
    assert_eq!(
        advance(&f, &f.eligibility, 0).await,
        DeliveryAdvance::Advanced
    );
    let mut tx = f.pool.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut tx)
        .await
        .unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO workspace_deactivations(workspace_id,participant_id) VALUES($1,$2)")
        .bind(f.workspace.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_deactivations WHERE workspace_id=$1 AND participant_id=$2")
        .bind(f.workspace.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    let repo = f.repo();
    let expected = f.eligibility.clone();
    let scope = f.a;
    let room = f.room;
    let (mid, ord) = f.messages[2];
    let task = tokio::spawn(async move { repo.advance(scope, &expected, room, mid, ord, 0).await });
    waiting(&f.pool, pid, "aero_effective_room_access").await;
    tx.commit().await.unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        DeliveryAdvance::StaleEligibility
    );
    assert_eq!(floor(&f).await, 1);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn direct_sql_deactivation_and_totp_insert_fence_before_parent_rotation() {
    let f = Fixture::new().await;
    for operation in [0, 1, 2] {
        if operation == 1 {
            deactivate(&f).await;
        }
        let mut tx = f.pool.begin().await.unwrap();
        sqlx::query("SET LOCAL lock_timeout='2s'")
            .execute(&mut *tx)
            .await
            .unwrap();
        // Deliberately hold the PARENT, never a child then request governance.
        sqlx::query("SELECT id FROM workspaces WHERE id=$1 FOR SHARE")
            .bind(f.workspace.to_uuid())
            .execute(&mut *tx)
            .await
            .unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        let pool = f.pool.clone();
        let workspace = f.workspace;
        let actor = f.actor;
        let task = tokio::spawn(async move {
            match operation {
                0 => sqlx::query("INSERT INTO workspace_deactivations(workspace_id,participant_id) VALUES($1,$2)")
                    .bind(workspace.to_uuid()).bind(actor.to_uuid()).execute(&pool).await,
                1 => sqlx::query("DELETE FROM workspace_deactivations WHERE workspace_id=$1 AND participant_id=$2")
                    .bind(workspace.to_uuid()).bind(actor.to_uuid()).execute(&pool).await,
                _ => sqlx::query("INSERT INTO totp_secrets(participant_id,secret,activated) VALUES($1,'owned-test-secret',true)")
                    .bind(actor.to_uuid()).execute(&pool).await,
            }
        });
        waiting(
            &f.pool,
            pid,
            if operation == 2 {
                "INSERT INTO totp_secrets"
            } else {
                "workspace_deactivations"
            },
        )
        .await;
        // Parent->member acquisition still succeeds while the writer is waiting:
        // it did not first take the child/member tuple then wait on our parent.
        sqlx::query("SELECT participant_id FROM workspace_members WHERE workspace_id=$1 AND participant_id=$2 FOR UPDATE")
            .bind(f.workspace.to_uuid()).bind(f.actor.to_uuid()).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if operation == 0 {
            reactivate(&f).await;
        }
    }
    assert_eq!(status(&f, &f.eligibility).await, EligibilityStatus::Stale);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn owner_guards_rollback_and_gdpr_tombstone_rotates_without_new_private_rows() {
    let f = Fixture::new().await;
    let owner = DeliveryEligibilityRepo::new(f.pool.clone())
        .capture(f.owner, f.room)
        .await
        .unwrap()
        .unwrap();
    let result = sqlx::query(
        "INSERT INTO workspace_deactivations(workspace_id,participant_id) VALUES($1,$2)",
    )
    .bind(f.workspace.to_uuid())
    .bind(f.owner.to_uuid())
    .execute(&f.pool)
    .await;
    assert!(
        result.is_err(),
        "last effective owner guard must remain intact"
    );
    assert_eq!(
        DeliveryEligibilityRepo::new(f.pool.clone())
            .capture(f.owner, f.room)
            .await
            .unwrap()
            .unwrap(),
        owner
    );
    assert_eq!(
        advance(&f, &f.eligibility, 0).await,
        DeliveryAdvance::Advanced
    );
    assert!(ParticipantRepo::new(f.pool.clone())
        .delete_participant(f.actor)
        .await
        .unwrap());
    let epoch: uuid::Uuid =
        sqlx::query_scalar("SELECT delivery_security_epoch FROM participants WHERE id=$1")
            .bind(f.actor.to_uuid())
            .fetch_one(&f.pool)
            .await
            .unwrap();
    assert_ne!(epoch, f.eligibility.stamp.participant_security);
    assert_eq!(f.count(f.a).await, 0);
    assert_eq!(
        advance(&f, &f.eligibility, 2).await,
        DeliveryAdvance::AccessDenied
    );
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn authorized_policy_writer_declares_table_intent_before_governance_rows() {
    let f = Fixture::new().await;
    let mut identity = f.pool.begin().await.unwrap();
    sqlx::query("SELECT aero_lock_all_channel_governance()")
        .execute(&mut *identity)
        .await
        .unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *identity)
        .await
        .unwrap();
    let pool = f.pool.clone();
    let workspace = f.workspace;
    let owner = f.owner;
    let task = tokio::spawn(async move {
        crate::WorkspaceRepo::new(pool)
            .set_require_2fa_authorized(workspace, false, owner)
            .await
    });
    // Must wait on the table BEFORE taking any row, not lock a workspace row
    // then upgrade its relation lock behind an identity/TOTP SHARE holder.
    waiting(&f.pool, pid, "LOCK TABLE workspaces IN ROW EXCLUSIVE MODE").await;
    identity.commit().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(capture(&f).await, f.eligibility);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn certificate_binding_rejects_other_room_or_participant_without_progress() {
    let f = Fixture::new().await;
    let wrong_room = RoomId::new();
    assert_eq!(
        DeliveryEligibilityRepo::new(f.pool.clone())
            .check(&f.eligibility, f.actor, wrong_room)
            .await
            .unwrap(),
        EligibilityStatus::Denied
    );
    let scope = crate::SessionDeliveryScope {
        participant_id: f.owner,
        ..f.a
    };
    assert_eq!(
        f.repo()
            .advance(scope, &f.eligibility, f.room, f.messages[2].0, 3, 0)
            .await
            .unwrap(),
        DeliveryAdvance::AccessDenied
    );
    assert_eq!(f.count(f.a).await, 0);
}
