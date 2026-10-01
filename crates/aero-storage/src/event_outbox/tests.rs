//! `event_outbox` hermetic unit tests — moved verbatim out of `event_outbox.rs`
//! so the queue module stays under the repo's 800-line WARN gate.

use super::*;

#[test]
fn retry_backoff_is_exponential_and_bounded() {
    assert_eq!(outbox_backoff_delay(-5), Duration::seconds(1));
    assert_eq!(outbox_backoff_delay(0), Duration::seconds(1));
    assert_eq!(outbox_backoff_delay(1), Duration::seconds(1));
    assert_eq!(outbox_backoff_delay(2), Duration::seconds(2));
    assert_eq!(outbox_backoff_delay(9), Duration::seconds(256));
    assert_eq!(outbox_backoff_delay(10), Duration::seconds(300));
    assert_eq!(outbox_backoff_delay(i32::MAX), Duration::seconds(300));
}

#[test]
fn error_truncation_is_utf8_safe_and_schema_bounded() {
    let error = "故".repeat(MAX_ERROR_CHARS + 10);
    let truncated = truncate_error(&error);
    assert_eq!(truncated.chars().count(), MAX_ERROR_CHARS);
    assert!(truncated.is_char_boundary(truncated.len()));
}

#[test]
fn lease_is_positive_and_bounded() {
    let now = OffsetDateTime::UNIX_EPOCH + Duration::days(2);
    assert_eq!(
        lease_stale_before(now, Duration::ZERO),
        now - Duration::seconds(1)
    );
    assert_eq!(
        lease_stale_before(now, Duration::days(30)),
        now - Duration::seconds(MAX_LEASE_SECONDS)
    );
}

// H11 — adding a retry cap must not move the backoff curve. Every pre-cap
// assertion in this module pins a value; these pin the endpoints the operator
// runbook quotes (`1+2+…+256+300×3 = 1411 s ≈ 23.5 min`).
#[test]
fn backoff_curve_is_unchanged_by_the_cap() {
    assert_eq!(outbox_backoff_delay(1), Duration::seconds(1));
    assert_eq!(outbox_backoff_delay(9), Duration::seconds(256));
    assert_eq!(
        outbox_backoff_delay(10),
        Duration::seconds(300),
        "the ceiling is reached at attempt 10, well before the cap"
    );
    assert_eq!(
        outbox_backoff_delay(crate::retry_cap::MAX_ATTEMPTS),
        Duration::seconds(300),
        "the last attempt uses the unchanged ceiling"
    );

    // Every attempt before the terminal one still waits, so the cap bounds the
    // total wait rather than truncating the curve.
    let total: i64 = (1..crate::retry_cap::MAX_ATTEMPTS)
        .map(|n| outbox_backoff_delay(n).whole_seconds())
        .sum();
    assert_eq!(total, 1411 - 300, "Σ attempts 1..11 must be 1111 s");
}

/// The shipped claim statement must carry the cap — and carry it as a **literal**,
/// not a bind parameter.
///
/// A bind (`attempts < $4`) is not provably implied by a partial-index predicate
/// (`predicate_implied_by` needs a `Const` on the operator side), so `PostgreSQL`
/// would lose `idx_event_outbox_claimable` under a generic plan and the 250 ms
/// relay poll would go back to re-walking every dead row forever. Asserting the
/// literal here is the cheap guard on that regression.
#[test]
fn claim_statement_carries_the_cap_as_a_sql_literal() {
    for sql in [
        EventOutboxRepo::claim_due_sql(),
        EventOutboxRepo::claim_by_id_sql(),
    ] {
        let literal = format!(
            "dead_at IS NULL AND attempts < {}",
            crate::retry_cap::MAX_ATTEMPTS
        );
        assert_eq!(
            sql.matches(&literal).count(),
            3,
            "claimability + the aggregate fence + the delivery-ordinal fence must all \
             carry the cap, once each:\n{sql}"
        );
        assert!(
            !sql.contains("attempts < $"),
            "the cap must never be a bind parameter:\n{sql}"
        );
        assert!(
            sql.contains("RETURNING"),
            "the RETURNING list must survive the split into a statement builder:\n{sql}"
        );
    }
}

/// A dead row is never claimed and never blocks a later one — asserted at the
/// statement level, because that is where the regression would be reintroduced.
#[test]
fn both_ordering_fences_skip_terminal_rows() {
    let sql = EventOutboxRepo::claim_due_sql();
    // The per-message `aggregate_version` fence and the room-wide
    // `delivery_ordinal` fence each gained the cap terms alongside
    // `published_at IS NULL`.
    assert_eq!(
        sql.matches("published_at IS NULL").count(),
        3,
        "the candidate plus both fences:\n{sql}"
    );
    // The cap fragment is emitted unqualified, so each single-table scope resolves
    // it against its own alias — `candidate` (claimability), `earlier`
    // (per-message `aggregate_version`), `earlier_message` (room-wide
    // `delivery_ordinal`). Assert both fences are still present, i.e. the cap was
    // added to them rather than replacing them.
    assert!(
        sql.contains("earlier.aggregate_version < candidate.aggregate_version"),
        "the per-message aggregate fence must survive:\n{sql}"
    );
    assert!(
        sql.contains("earlier_message.delivery_ordinal <"),
        "the room-wide delivery-ordinal fence must survive:\n{sql}"
    );
}
