//! `service::outbox` hermetic tests — moved out of `mod.rs` so the relay module
//! stays under the repo's 800-line WARN gate (`scripts/file-size-check.sh`).
//!
//! H3 (the estimate upper-bounds the *materialized* payload) and H4 live here
//! because `materialize_outbox_payload` is private to `super`.

use super::*;
use aero_common::wire_size;
use aero_common::{
    Block, MessageId, NotificationKind, NotifyTarget, ParticipantId, ReactionOp, RoomId,
};

fn row(kind: EventOutboxKind, payload: serde_json::Value) -> EventOutboxRow {
    EventOutboxRow {
        id: uuid::Uuid::new_v4(),
        event_id: uuid::Uuid::new_v4(),
        message_id: MessageId::new(),
        event_kind: kind,
        aggregate_version: 1,
        delivery_ordinal: Some(17),
        subject: "im.room.test".into(),
        payload,
        traceparent: None,
        seq: None,
        attempts: 1,
        available_at: OffsetDateTime::UNIX_EPOCH,
        claimed_at: None,
        published_at: None,
        last_error: None,
        created_at: OffsetDateTime::UNIX_EPOCH,
    }
}

fn message(version: i32, text: &str) -> Message {
    Message {
        id: MessageId::new(),
        room_id: RoomId::new(),
        sender_id: ParticipantId::new(),
        blocks: vec![Block::text(text)],
        reply_to: None,
        metadata: serde_json::Value::Null,
        created_at: OffsetDateTime::UNIX_EPOCH,
        edited_at: None,
        deleted_at: None,
        recalled_at: None,
        recalled_by: None,
        expires_at: None,
        version,
    }
}

/// The estimate must be an **upper bound** for what the relay actually
/// serializes — not for the *persisted* payload, which is a different and
/// smaller shape.
///
/// Two corrections make the difference concrete:
///
/// * `delivery_ordinal` — the persisted payload carries `None` (so the
///   `skip_serializing_if` omits it), but migration 0174's trigger always
///   populates the column and makes it `NOT NULL`, so the *wire* payload always
///   carries it.
/// * `message` — `materialize_outbox_payload` republishes the **current** row for
///   `EventOutboxKind::Message`, with no version check, so a pending creation row
///   publishes post-edit (and post-recall) content, not the send-time snapshot.
///
/// The right-hand side deliberately calls `wire_size::serialized_len`: a second
/// measurement convention would make the byte comparison meaningless.
fn assert_estimates_upper_bound(
    row: &EventOutboxRow,
    current: Option<&Message>,
    client_message_id: Option<uuid::Uuid>,
) {
    let now = OffsetDateTime::UNIX_EPOCH;
    let materialized = materialize_outbox_payload(row, current, now)
        .expect("materialization serializes")
        .expect("fixture is live at `now`");
    let actual = wire_size::serialized_len(&materialized).expect("measurable");
    let estimate = wire_size::message_event_wire_size(
        ParticipantId::new(),
        RoomId::new(),
        current.map(|m| m.blocks.as_slice()).unwrap_or_default(),
        None,
        &serde_json::Value::Null,
        None,
        client_message_id,
    )
    .expect("estimator serializes");
    assert!(
        estimate >= actual,
        "estimate {estimate} < materialized {actual} — the guard would admit a \
             payload the broker rejects"
    );
}

#[test]
fn h3_materialized_message_event_is_the_estimate_upper_bound() {
    let client_message_id = Some(uuid::Uuid::new_v4());
    let blocks = vec![Block::text("hello"), Block::text("world")];

    // plain — the happy path.
    let plain = message(1, "plain");
    let plain_row = row(
        EventOutboxKind::Message,
        serde_json::to_value(RoomEvent::Message(MessageEnvelope {
            message: plain.clone(),
            delivery_ordinal: None,
            client_message_id,
            recipients: Vec::new(),
        }))
        .unwrap(),
    );
    assert_estimates_upper_bound(&plain_row, Some(&plain), client_message_id);

    // edited — the wire payload is the *current* row, so it is larger than the
    // send-time snapshot the estimate was taken against.
    let edited = {
        let mut m = message(4, "much longer post-edit body than the original send");
        m.blocks = blocks.clone();
        m
    };
    assert_estimates_upper_bound(&plain_row, Some(&edited), client_message_id);

    // recalled — `current_live` filters `deleted_at`/`expires_at` but NOT
    // `recalled_at`, so a still-pending creation row publishes *with*
    // `recalled_at`/`recalled_by` populated. This is the fixture that fails if
    // the estimator stops maximising those two fields.
    let mut recalled = message(2, "[此消息已被撤回]");
    recalled.recalled_at = Some(OffsetDateTime::UNIX_EPOCH);
    recalled.recalled_by = Some(ParticipantId::new());
    assert_estimates_upper_bound(&plain_row, Some(&recalled), client_message_id);

    // version-maxed — the published row carries the current version.
    let mut versioned = message(i32::MAX, "v");
    versioned.blocks = blocks.clone();
    assert_estimates_upper_bound(&plain_row, Some(&versioned), client_message_id);

    // reply-linked — `reply_to` is present on every threaded reply.
    let mut reply = message(1, "r");
    reply.reply_to = Some(MessageId::new());
    reply.blocks = blocks.clone();
    assert_estimates_upper_bound(&plain_row, Some(&reply), client_message_id);

    // expires-at-set — `current_live` filters *expired* instants, not *set*
    // ones, so a live expiring message always carries the field.
    let mut expiring = message(1, "e");
    expiring.expires_at = Some(OffsetDateTime::UNIX_EPOCH + Duration::days(365));
    expiring.blocks = blocks;
    assert_estimates_upper_bound(&plain_row, Some(&expiring), client_message_id);

    // deleted (suppressed) — nothing is published, so there is nothing to bound.
    let mut deleted = message(1, "d");
    deleted.deleted_at = Some(OffsetDateTime::UNIX_EPOCH);
    assert!(
        materialize_outbox_payload(&plain_row, Some(&deleted), OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .is_none()
    );

    // expired (suppressed) — same.
    let mut expired = message(1, "x");
    expired.expires_at = Some(OffsetDateTime::UNIX_EPOCH - Duration::seconds(1));
    assert!(
        materialize_outbox_payload(&plain_row, Some(&expired), OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .is_none()
    );
}

#[test]
fn h4_edited_event_wire_size_matches_the_materialized_edited_event() {
    let mut current = message(2, "post-edit body");
    current.recalled_at = Some(OffsetDateTime::UNIX_EPOCH);
    current.recalled_by = Some(ParticipantId::new());
    let edit_row = row(
        EventOutboxKind::Edited,
        serde_json::to_value(RoomEvent::Edited(message(2, "post-edit body"))).unwrap(),
    );
    let materialized =
        materialize_outbox_payload(&edit_row, Some(&current), OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .expect("edit at the matching version is delivered");
    let actual = wire_size::serialized_len(&materialized).expect("measurable");
    let estimate = wire_size::edited_event_wire_size(&current).expect("estimator serializes");
    assert!(
        estimate >= actual,
        "estimate {estimate} < materialized {actual}"
    );
}

#[test]
fn relay_stamps_persisted_metadata_without_mutating_stored_payload() {
    let stored = serde_json::json!({
        "kind": "deleted",
        "room_id": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "message_id": "01ARZ3NDEKTSV4RRFFQ69G5FAW",
        "by": "01ARZ3NDEKTSV4RRFFQ69G5FAX"
    });
    let event_id = uuid::Uuid::new_v4();
    let bytes = outbox_wire_bytes(
        &stored,
        event_id,
        3,
        Some(42),
        Some("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
    )
    .unwrap();
    let wire: serde_json::Value = serde_json::from_slice(&bytes).unwrap();

    assert_eq!(wire["event_id"], event_id.to_string());
    assert_eq!(wire["aggregate_version"], 3);
    assert_eq!(wire["seq"], 42);
    assert_eq!(
        wire["traceparent"],
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    );
    assert!(stored.get("seq").is_none());
    assert!(stored.get("traceparent").is_none());
    assert!(stored.get("event_id").is_none());
    assert!(stored.get("aggregate_version").is_none());
}

#[test]
fn identical_retry_metadata_produces_identical_wire_bytes() {
    let stored = serde_json::json!({"kind": "message", "envelope": {"x": 1}});
    let event_id = uuid::Uuid::new_v4();
    let first = outbox_wire_bytes(&stored, event_id, 4, Some(7), Some("trace")).unwrap();
    let retry = outbox_wire_bytes(&stored, event_id, 4, Some(7), Some("trace")).unwrap();
    assert_eq!(first, retry);
}

#[test]
fn delayed_create_is_rebuilt_from_current_blocks_without_recipient_snapshot() {
    let old = message(1, "secret-old");
    let mut current = old.clone();
    current.blocks = vec![Block::text("current")];
    current.version = 2;
    let source = serde_json::to_value(RoomEvent::Message(MessageEnvelope {
        message: old,
        delivery_ordinal: Some(17),
        client_message_id: Some(uuid::Uuid::new_v4()),
        recipients: vec![ParticipantId::new()],
    }))
    .unwrap();
    let materialized = materialize_outbox_payload(
        &row(EventOutboxKind::Message, source),
        Some(&current),
        OffsetDateTime::UNIX_EPOCH,
    )
    .unwrap()
    .expect("live create is delivered");
    let RoomEvent::Message(envelope) = serde_json::from_value(materialized).unwrap() else {
        panic!("message event");
    };
    assert_eq!(
        serde_json::to_value(&envelope.message.blocks).unwrap(),
        serde_json::to_value(&current.blocks).unwrap()
    );
    assert!(envelope.recipients.is_empty());
    assert!(!serde_json::to_string(&envelope)
        .unwrap()
        .contains("secret-old"));
}

#[test]
fn stale_edit_and_any_predelete_payload_are_suppressed() {
    let old = message(1, "old");
    let current = message(2, "new");
    let edit = row(
        EventOutboxKind::Edited,
        serde_json::to_value(RoomEvent::Edited(old.clone())).unwrap(),
    );
    assert!(
        materialize_outbox_payload(&edit, Some(&current), OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .is_none()
    );

    let mut deleted = current;
    deleted.deleted_at = Some(OffsetDateTime::UNIX_EPOCH);
    let create = row(
        EventOutboxKind::Message,
        serde_json::to_value(RoomEvent::Message(MessageEnvelope {
            message: old,
            delivery_ordinal: Some(17),
            client_message_id: None,
            recipients: Vec::new(),
        }))
        .unwrap(),
    );
    assert!(
        materialize_outbox_payload(&create, Some(&deleted), OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .is_none()
    );
}

#[test]
fn recalled_payload_is_delivered_at_version_and_suppressed_when_superseded() {
    // Gap ① (plan §5.1): the Recalled materialization arm must mirror the
    // Edited semantics — deliver the placeholder event while the live row
    // still carries the recall version, suppress it once a later mutation
    // (post-recall edit would be fenced, but delete/version bump) moved on.
    let mut recalled = message(2, "[此消息已被撤回]");
    recalled.recalled_at = Some(OffsetDateTime::UNIX_EPOCH);
    recalled.recalled_by = Some(ParticipantId::new());
    let payload = serde_json::to_value(RoomEvent::Recalled(recalled.clone())).unwrap();
    let recalled_row = row(EventOutboxKind::Recalled, payload.clone());

    // Live row at the same version → the recall event is delivered with the
    // current (placeholder) blocks, not the send-time original.
    let materialized =
        materialize_outbox_payload(&recalled_row, Some(&recalled), OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .expect("recall at matching version is delivered");
    let RoomEvent::Recalled(delivered) = serde_json::from_value(materialized).unwrap() else {
        panic!("recalled event");
    };
    assert_eq!(delivered.version, 2);
    assert!(delivered.recalled_at.is_some());
    assert_eq!(
        serde_json::to_value(&delivered.blocks).unwrap(),
        serde_json::to_value(&recalled.blocks).unwrap(),
        "materialized recall carries the current placeholder blocks"
    );

    // A later mutation bumped the version past the recall → suppressed.
    let mut superseded = recalled.clone();
    superseded.version = 3;
    assert!(
        materialize_outbox_payload(&recalled_row, Some(&superseded), OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .is_none(),
        "recall superseded by a later mutation is suppressed"
    );

    // Message tombstoned → suppressed (Deleted frame already conveys it).
    let mut deleted = recalled.clone();
    deleted.deleted_at = Some(OffsetDateTime::UNIX_EPOCH);
    assert!(
        materialize_outbox_payload(&recalled_row, Some(&deleted), OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .is_none()
    );

    // Row gone entirely → suppressed.
    assert!(
        materialize_outbox_payload(&recalled_row, None, OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .is_none()
    );
}

#[test]
fn reaction_payload_is_durable_for_live_message_and_suppressed_after_delete() {
    let current = message(1, "reactable");
    let payload = serde_json::to_value(RoomEvent::Reaction {
        room_id: current.room_id,
        message_id: current.id,
        participant: ParticipantId::new(),
        emoji: "✅".into(),
        op: ReactionOp::Add,
    })
    .unwrap();
    let reaction = row(EventOutboxKind::Reaction, payload.clone());
    assert_eq!(
        materialize_outbox_payload(&reaction, Some(&current), OffsetDateTime::UNIX_EPOCH).unwrap(),
        Some(payload)
    );

    let mut deleted = current;
    deleted.deleted_at = Some(OffsetDateTime::UNIX_EPOCH);
    assert!(
        materialize_outbox_payload(&reaction, Some(&deleted), OffsetDateTime::UNIX_EPOCH)
            .unwrap()
            .is_none()
    );
}

#[test]
fn canvas_op_payload_is_delivered_without_a_message_aggregate() {
    let payload = serde_json::json!({
        "kind": "canvas_op",
        "room_id": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "canvas_id": "01ARZ3NDEKTSV4RRFFQ69G5FAW",
        "op_id": uuid::Uuid::new_v4(),
        "op_seq": 1,
        "author_id": "01ARZ3NDEKTSV4RRFFQ69G5FAX",
        "op": {"type": "insert", "text": "durable"}
    });
    let canvas_op = row(EventOutboxKind::CanvasOp, payload.clone());
    assert_eq!(
        materialize_outbox_payload(&canvas_op, None, OffsetDateTime::UNIX_EPOCH).unwrap(),
        Some(payload)
    );
}

#[test]
fn managed_call_control_needs_no_message_row_or_delivery_ordinal() {
    let call_id = aero_common::CallId::new();
    let payload = serde_json::to_value(RoomEvent::Call(aero_common::CallEvent::End {
        call_id,
        room_id: RoomId::new(),
        by: ParticipantId::new(),
        reason: "disconnected".into(),
    }))
    .unwrap();
    let mut control = row(EventOutboxKind::CallControl, payload.clone());
    control.delivery_ordinal = None;
    assert_eq!(
        materialize_outbox_payload(&control, None, OffsetDateTime::UNIX_EPOCH).unwrap(),
        Some(payload)
    );
}

#[test]
fn notify_materialization_removes_departed_recipients() {
    let room_id = RoomId::new();
    let message_id = MessageId::new();
    let actor = ParticipantId::new();
    let current = ParticipantId::new();
    let departed = ParticipantId::new();
    let payload = serde_json::to_value(RoomEvent::NotifyBatch {
        room_id,
        message_id,
        by: actor,
        delivery_id: uuid::Uuid::new_v4(),
        recipients: vec![
            NotifyTarget {
                participant: current,
                kind: NotificationKind::Mention,
            },
            NotifyTarget {
                participant: departed,
                kind: NotificationKind::Reply,
            },
        ],
    })
    .unwrap();
    let filtered = filter_notify_recipients(&payload, &[current])
        .unwrap()
        .expect("one member remains");
    let RoomEvent::NotifyBatch { recipients, .. } = serde_json::from_value(filtered).unwrap()
    else {
        panic!("notify batch");
    };
    assert_eq!(recipients.len(), 1);
    assert_eq!(recipients[0].participant, current);
    assert!(filter_notify_recipients(&payload, &[]).unwrap().is_none());
}
