//! Hermetic tests for the pre-commit wire-size guard. No database, no broker.
//!
//! H1/H1b/H1c · H2 · H3b · H5 · H6 · H7 · H8 of the design's acceptance mapping.

use pretty_assertions::assert_eq;
use time::{Date, Month, OffsetDateTime, Time};

use super::*;
use crate::ids::{MessageId, ParticipantId, RoomId};

fn maximal_metadata() -> &'static serde_json::Value {
    &serde_json::Value::Null
}

fn envelope_for(blocks: &[Block], metadata: &serde_json::Value) -> usize {
    message_event_wire_size(
        ParticipantId::nil(),
        RoomId::nil(),
        blocks,
        Some(MessageId::nil()),
        metadata,
        Some(wire_placeholder()),
        Some(uuid::Uuid::max()),
    )
    .expect("estimator serializes")
}

fn card_block(payload_bytes: usize) -> Block {
    Block::Card {
        schema: "x".into(),
        payload: serde_json::Value::String("x".repeat(payload_bytes)),
    }
}

// ---------------------------------------------------------------------------
// H1 — the parse. Deliberately unchanged: it pins *parsing*, and parsing is not
// where the bug was (see H1c for the semantic failure mode).
// ---------------------------------------------------------------------------

#[test]
fn h1_outbox_max_payload_bytes_falls_back_to_broker_default() {
    for raw in [
        None,
        Some(""),
        Some("0"),
        Some("-1"),
        Some("abc"),
        Some("   "),
        Some("18446744073709551616"), // u64::MAX + 1
    ] {
        assert_eq!(
            parse_outbox_max_payload_bytes(raw),
            DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES,
            "raw {raw:?} must fall back to the NATS default"
        );
    }
    assert_eq!(parse_outbox_max_payload_bytes(Some("512")), 512);
    assert_eq!(parse_outbox_max_payload_bytes(Some(" 1048576 ")), 1_048_576);
}

// ---------------------------------------------------------------------------
// H1b — the viable floor is *derived from the estimator it guards*, so the two
// cannot drift out of step.
// ---------------------------------------------------------------------------

#[test]
fn h1b_viable_floor_covers_headroom_plus_the_maximal_envelope() {
    let envelope = serialized_len(&max_empty_envelope()).expect("envelope serializes");
    assert_eq!(
        min_viable_max_payload_bytes(),
        RELAY_STAMP_HEADROOM_BYTES + envelope,
        "the floor must be headroom + the largest content-free envelope"
    );

    // Pinned in a band so neither an estimator regression nor a fat-fingered
    // constant can move it silently.
    let floor = min_viable_max_payload_bytes();
    assert!(
        (1024..64 * 1024).contains(&floor),
        "viable floor {floor} left the pinned [1 KiB, 64 KiB) band"
    );

    // The arithmetic that makes the floor necessary: at the floor the largest
    // content-free envelope is admitted; one byte below it, nothing is.
    assert_eq!(
        validate_event_wire_size(envelope, floor - 1),
        Err(WireSizeError::EventTooLarge {
            actual: envelope,
            max: floor - 1
        }),
        "one byte under the floor admits nothing at all"
    );
    assert!(validate_event_wire_size(envelope, floor).is_ok());
}

// ---------------------------------------------------------------------------
// H1c — the §2.1.1 tier table, as data, plus totality of the boot action.
// ---------------------------------------------------------------------------

#[test]
fn h1c_knob_tiers_and_their_boot_actions_are_total() {
    let floor = min_viable_max_payload_bytes();

    // Unset / empty → Defaulted.
    for raw in [None, Some(""), Some("  ")] {
        assert_eq!(
            resolve_outbox_max_payload(raw).expect("not fatal").tier,
            MaxPayloadTier::Defaulted
        );
    }
    // Unparseable → Fallback (and the fallback is the safe 1 MiB).
    for raw in ["abc", "0", "-1", "12x", "18446744073709551616"] {
        let resolved = resolve_outbox_max_payload(Some(raw)).expect("not fatal");
        assert_eq!(resolved.tier, MaxPayloadTier::Fallback, "raw {raw:?}");
        assert_eq!(resolved.bytes, DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES);
    }
    // Parses but below the floor → the ONLY Err.
    for raw in ["512", "1024"] {
        match resolve_outbox_max_payload(Some(raw)) {
            Err(
                err @ OutboxMaxPayloadError::BelowViableFloor {
                    parsed,
                    floor: f,
                    headroom,
                    envelope,
                    ..
                },
            ) => {
                assert_eq!(parsed, raw.parse::<usize>().unwrap());
                assert_eq!(f, floor);
                assert_eq!(headroom, RELAY_STAMP_HEADROOM_BYTES);
                assert_eq!(envelope + headroom, f);
                // Self-diagnosing from the log line alone.
                let rendered = err.to_string();
                assert!(rendered.contains(raw), "{rendered}");
                assert!(rendered.contains(&floor.to_string()), "{rendered}");
                assert!(rendered.contains("400 invalid"), "{rendered}");
            }
            other => panic!("{raw:?} must be fatal, got {other:?}"),
        }
    }
    // Viable but implausibly small → warn.
    assert_eq!(
        resolve_outbox_max_payload(Some("2048"))
            .expect("not fatal")
            .tier,
        MaxPayloadTier::ImplausiblySmall
    );
    // The default is viable → configured.
    assert_eq!(
        resolve_outbox_max_payload(Some("1048576"))
            .expect("not fatal")
            .tier,
        MaxPayloadTier::Configured
    );

    // Totality: every tier has exactly one decided action, and the floor is
    // reachable only through `Err` — no tier falls through to "log nothing".
    let tiers = [
        (MaxPayloadTier::Defaulted, BootAction::Info),
        (MaxPayloadTier::Configured, BootAction::Info),
        (MaxPayloadTier::Fallback, BootAction::Warn),
        (MaxPayloadTier::ImplausiblySmall, BootAction::Warn),
    ];
    for (tier, action) in tiers {
        assert_eq!(tier.boot_action(), action, "tier {tier:?}");
    }
}

// ---------------------------------------------------------------------------
// H2 — the acceptance predicate is exact and saturating.
// ---------------------------------------------------------------------------

#[test]
fn h2_event_wire_size_guard_boundary_is_exact() {
    let max = 4096;
    let limit = max - RELAY_STAMP_HEADROOM_BYTES;
    assert!(
        validate_event_wire_size(limit, max).is_ok(),
        "exact fit passes"
    );
    assert_eq!(
        validate_event_wire_size(limit + 1, max),
        Err(WireSizeError::EventTooLarge {
            actual: limit + 1,
            max
        }),
        "one byte over is rejected"
    );
    // `max < headroom` ⇒ nothing is admissible, and the arithmetic must not wrap.
    for max in [0usize, 1, RELAY_STAMP_HEADROOM_BYTES - 1] {
        assert!(validate_event_wire_size(0, max).is_err(), "max={max}");
    }
    // `max == headroom` is the degenerate cap: only a literally empty payload
    // would fit, and there is none.
    assert_eq!(
        validate_event_wire_size(0, RELAY_STAMP_HEADROOM_BYTES),
        Ok(())
    );
}

// ---------------------------------------------------------------------------
// H3b — the estimator's deliberate maximality costs a *content-independent*,
// bounded amount. That is what makes the published compatibility figure a number.
// ---------------------------------------------------------------------------

/// Same content, every optional field minimal vs. maximal.
fn slack_for(blocks: &[Block], metadata: &serde_json::Value) -> usize {
    let minimal = message_event_wire_size(
        ParticipantId::nil(),
        RoomId::nil(),
        blocks,
        None,
        metadata,
        None,
        None,
    )
    .expect("estimator serializes");
    let maximal = envelope_for(blocks, metadata);
    maximal.checked_sub(minimal).expect("maximal >= minimal")
}

#[test]
fn h3b_estimate_slack_is_bounded_and_content_independent() {
    let small = vec![Block::text("hi")];
    let mut large: Vec<Block> = vec![card_block(384)];
    for i in 1..8 {
        large.push(Block::Text {
            content: format!("block {i}"),
            spans: Vec::new(),
        });
    }

    let slack_small = slack_for(&small, maximal_metadata());
    let slack_large = slack_for(&large, &serde_json::json!({"k": "v"}));

    assert!(
        (0..=512).contains(&slack_small),
        "slack {slack_small} left the pinned (0, 512] band"
    );
    assert_eq!(
        slack_small, slack_large,
        "slack must depend only on the maximised optional fields, not on content"
    );
    assert!(
        RELAY_STAMP_HEADROOM_BYTES + slack_small <= 2 * 1024,
        "narrowing must stay at or below the ≈1.25 KiB figure published in the compatibility table"
    );
}

// ---------------------------------------------------------------------------
// H5 — a bound over the input space, not a fact about one value.
// ---------------------------------------------------------------------------

fn rendered_len(dt: OffsetDateTime) -> Option<usize> {
    dt.format(&time::format_description::well_known::Rfc3339)
        .ok()
        .map(|s| s.len())
}

#[test]
fn h5_placeholder_instant_is_no_longer_than_any_pg_timestamptz() {
    assert_eq!(MAX_INSTANT_LEN, 30, "the pinned rendering length moved");
    assert_eq!(rendered_len(wire_placeholder()), Some(MAX_INSTANT_LEN));

    // Enumerated, hermetic, non-flaky: "sqlx-decodable" means `timestamptz`, which
    // carries microseconds, so the nanosecond field is always ≡ 0 (mod 1000).
    let mut worst = 0usize;
    for year in [-9999, -100, -1, 0, 1, 100, 1970, 9999] {
        for (month, day) in [(1, 1), (2, 28), (12, 31)] {
            let Ok(date) = Date::from_calendar_date(year, Month::try_from(month).unwrap(), day)
            else {
                continue;
            };
            for (h, m, s, nanos) in [
                (0u8, 0u8, 0u8, 0u32),
                (12, 34, 56, 1_000),
                (23, 59, 59, 999_999_000),
                (1, 2, 3, 123_456_000),
                (10, 20, 30, 10_000_000),
            ] {
                assert_eq!(nanos % 1_000, 0, "input must be PG-decodable");
                let dt = OffsetDateTime::new_utc(
                    date,
                    Time::from_hms_nano(h, m, s, nanos).expect("valid time"),
                );
                if let Some(len) = rendered_len(dt) {
                    worst = worst.max(len);
                }
            }
        }
    }
    assert!(
        worst <= MAX_INSTANT_LEN,
        "a PostgreSQL-decodable instant rendered {worst} chars, placeholder only {MAX_INSTANT_LEN}"
    );
    assert!(worst > 0);
}

// ---------------------------------------------------------------------------
// H6 / H7 — the guard catches what the 4 MiB block budget does not.
// ---------------------------------------------------------------------------

#[test]
fn h6_oversized_blocks_trip_the_wire_guard_not_only_the_block_budget() {
    let blocks = vec![card_block(2 * 1024 * 1024)];
    // Inside `aero_im_core::validation::MAX_MESSAGE_BYTES` (4 MiB)…
    assert!(serialized_len(&blocks).unwrap() <= 4 * 1024 * 1024);
    // …but far past the default 1 MiB bus budget.
    assert!(matches!(
        validate_event_wire_size(
            envelope_for(&blocks, maximal_metadata()),
            DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES
        ),
        Err(WireSizeError::EventTooLarge { .. })
    ));

    // A composition where only the SUM is over budget.
    let many = vec![card_block(100 * 1024); 16];
    let total = serialized_len(&many).unwrap();
    assert!(total > DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES, "sum is {total}");
    assert!(matches!(
        validate_event_wire_size(
            envelope_for(&many, maximal_metadata()),
            DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES
        ),
        Err(WireSizeError::EventTooLarge { .. })
    ));
}

#[test]
fn h7_metadata_is_measured() {
    // Tiny blocks, oversized metadata — the HTTP body limit (33 MiB) is far above
    // both budgets, so this is the only thing that can catch it.
    let blocks = vec![Block::text("hi")];
    let metadata = serde_json::json!({ "blob": "x".repeat(2 * 1024 * 1024) });
    assert!(matches!(
        validate_event_wire_size(
            envelope_for(&blocks, &metadata),
            DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES
        ),
        Err(WireSizeError::EventTooLarge { .. })
    ));
    // The same content without the metadata is comfortably inside.
    assert!(validate_event_wire_size(
        envelope_for(&blocks, maximal_metadata()),
        DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES
    )
    .is_ok());
}

// ---------------------------------------------------------------------------
// H8 — the 400 surface survives the relocation into this leaf crate.
// ---------------------------------------------------------------------------

#[test]
fn h8_wire_size_error_maps_to_invalid_400() {
    let err: crate::Error = WireSizeError::EventTooLarge { actual: 10, max: 5 }.into();
    assert!(matches!(err, crate::Error::Invalid(_)));
    assert_eq!(err.status_code(), 400);
    assert_eq!(err.code(), "invalid");
    assert!(
        err.to_string().contains("event wire size 10 bytes"),
        "the message must name the measured size: {err}"
    );

    // The other variant travels the same path: both are `From<WireSizeError> for
    // Error`, so both are 400/`invalid`. (A *storage* `?` on `serde_json::to_value`
    // is a different path and still maps to 500 via `Error::Serde`.)
    let err: crate::Error = WireSizeError::Serialization.into();
    assert_eq!(err.status_code(), 400);
    assert_eq!(err.code(), "invalid");
}

// ---------------------------------------------------------------------------
// Estimator maximality: the properties the upper bound depends on.
// ---------------------------------------------------------------------------

#[test]
fn estimator_maximises_every_wire_visible_optional_field() {
    let blocks = vec![Block::text("hi")];
    let maximal = envelope_for(&blocks, maximal_metadata());

    // Dropping each maximised field must shrink the estimate — otherwise the field
    // is NOT being maximised and the upper bound silently under-counts it.
    let no_reply = message_event_wire_size(
        ParticipantId::nil(),
        RoomId::nil(),
        &blocks,
        None,
        maximal_metadata(),
        Some(wire_placeholder()),
        Some(uuid::Uuid::max()),
    )
    .unwrap();
    assert!(maximal > no_reply, "reply_to must be maximised");

    // `expires_at` is maximised, so the *supplied* value is irrelevant: both
    // `None` and a real instant estimate identically.
    let no_expiry = message_event_wire_size(
        ParticipantId::nil(),
        RoomId::nil(),
        &blocks,
        Some(MessageId::nil()),
        maximal_metadata(),
        None,
        Some(uuid::Uuid::max()),
    )
    .unwrap();
    assert_eq!(
        maximal, no_expiry,
        "expires_at must be maximised, not measured as supplied"
    );

    let no_client_id = message_event_wire_size(
        ParticipantId::nil(),
        RoomId::nil(),
        &blocks,
        Some(MessageId::nil()),
        maximal_metadata(),
        Some(wire_placeholder()),
        None,
    )
    .unwrap();
    assert!(
        maximal > no_client_id,
        "client_message_id is measured as supplied"
    );
}

/// The two shapes an edit site must hold to budget: the `Edited` event it appends
/// now, *and* the creation event that may still be in flight behind it. The second
/// leg is the drift hole — `materialize_outbox_payload` republishes the **current**
/// row for `EventOutboxKind::Message`, so the post-edit content is what a pending
/// `v1` row will eventually put on the wire.
#[test]
fn edit_site_must_hold_both_event_shapes_to_the_budget() {
    let mut message = Message {
        id: MessageId::new(),
        room_id: RoomId::new(),
        sender_id: ParticipantId::new(),
        blocks: vec![Block::text("hi")],
        reply_to: None,
        metadata: serde_json::Value::Null,
        created_at: wire_placeholder(),
        edited_at: Some(wire_placeholder()),
        deleted_at: None,
        recalled_at: Some(wire_placeholder()),
        recalled_by: Some(ParticipantId::new()),
        expires_at: Some(wire_placeholder()),
        version: i32::MAX,
    };
    let edited = edited_event_wire_size(&message).unwrap();
    let create = envelope_for(&message.blocks, &message.metadata);

    // `RoomEvent::Message` wraps the message in a `MessageEnvelope`, so it is the
    // wider of the two — which is exactly why the *creation* leg is the one that
    // has to be checked unconditionally.
    assert!(
        create > edited,
        "the creation envelope is the wider shape ({create} vs {edited})"
    );
    // Both must fit under any budget the create leg fits under.
    let max = create + RELAY_STAMP_HEADROOM_BYTES;
    assert!(validate_event_wire_size(edited, max).is_ok());
    assert!(validate_event_wire_size(create, max).is_ok());

    // A tombstoned row must not shrink the estimate.
    message.deleted_at = Some(wire_placeholder());
    assert!(
        edited_event_wire_size(&message).unwrap() >= edited,
        "an `Edited` row is only materialized for a live message, so `deleted_at` \
         must stay maximised regardless of the supplied row"
    );
}
