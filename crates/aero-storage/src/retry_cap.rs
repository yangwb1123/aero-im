//! The single definition of retry terminality for the message outbox queues.
//!
//! # Why one module
//!
//! `event_outbox` and `message_side_effect_jobs` are two queues with two claim
//! paths, two finish paths and two sweeps. Terminality defined in either repo would
//! drift from the other silently, so the predicate, the cap and the backoff-bound
//! arithmetic all live here — a leaf inside `aero-storage` with no new
//! dependencies, reachable by every crate above it without adding an edge.
//!
//! # `attempts` counts lease claims, not publish failures
//!
//! `attempts` is incremented inside the *claim* statement's `RETURNING` CTE, and is
//! the fencing value both `mark_published` and `mark_failed` compare against. A
//! worker that dies between claim and finish therefore spends budget without ever
//! attempting a publish (the abandoned-lease case). That is why the stored terminal
//! marker and the derived `attempts` disjunct are kept together:
//!
//! > dead ⟺ `published_at IS NULL AND (dead_at IS NOT NULL OR attempts >= MAX_ATTEMPTS)`
//!
//! `dead_at` is written **only** by `mark_failed`, i.e. exactly once per *real*
//! failure, so it is immune to that. `attempts >= MAX_ATTEMPTS` is the liveness
//! backstop for rows whose budget went to abandoned leases or client-retry storms.

use time::OffsetDateTime;

/// Lease claims a row gets before it stops being claimable.
///
/// Chosen so the *total* wait is bounded and known: with the existing 300 s backoff
/// ceiling, `Σ outbox_backoff_delay(1..=12) = 1+2+…+256+300×3 = 1411 s ≈ 23.5 min`.
/// `retry_budget_is_bounded_below_two_hours` pins that sum rather than trusting the
/// arithmetic in prose. Mirrors the spirit of `aero_ai::worker::MAX_ATTEMPTS`
/// (a repo precedent for a terminal attempt cap) at a larger value, because a
/// message event has no second delivery path while an AI job can be re-enqueued by
/// its caller.
pub const MAX_ATTEMPTS: i32 = 12;

/// The same cap as a SQL **literal**.
///
/// The claim queries interpolate this instead of binding `$n`, because `PostgreSQL`
/// cannot prove `attempts < $4` implies a partial-index predicate (it needs a
/// `Const` on the operator side) and would lose the `migrations/0250` claimable
/// indexes under a generic plan. The duplication is real, so it is pinned:
/// `the_sql_literal_matches_the_constant` asserts the two agree.
pub const MAX_ATTEMPTS_SQL: &str = "12";

/// The claimability predicate as a SQL fragment, using [`MAX_ATTEMPTS_SQL`].
///
/// Interpolated into both claim queries and both ordering fences. A dead row is
/// never claimed, and a row whose lease-claim budget is spent is treated as dead
/// too — that second disjunct is what stops an abandoned-lease crash loop from
/// blocking its own aggregate and its room forever.
pub fn cap_claimable() -> String {
    format!("dead_at IS NULL AND attempts < {MAX_ATTEMPTS_SQL}")
}

/// The one place terminality is defined for both queues.
///
/// A row is dead when a `mark_failed` recorded a terminal failure
/// (`dead_at IS NOT NULL`, authoritative — written once per real failure) **or**
/// when the liveness backstop ran out of lease claims.
#[must_use]
pub fn is_dead_row(dead_at: Option<OffsetDateTime>, attempts: i32) -> bool {
    dead_at.is_some() || is_terminal_attempt(attempts)
}

/// This claim consumed the last legitimate try.
///
/// `attempts == MAX_ATTEMPTS` is the 12th claim, which is a *legitimate* publish
/// attempt: `mark_published` carries no cap bound, so if that try succeeds the row
/// publishes normally. Only a failure *at* that attempt is terminal.
#[must_use]
pub fn is_terminal_attempt(attempts: i32) -> bool {
    attempts >= MAX_ATTEMPTS
}

/// Diagnostic-only: strictly past the budget.
///
/// No production caller. The claim path is bounded at `attempts < MAX_ATTEMPTS`, so
/// a claimed row has `attempts <= MAX_ATTEMPTS` and this can never be true there —
/// keeping it as a predicate rather than a branch avoids a dead "defence in depth"
/// arm that reads as coverage but can never fire. Exposed for operator queries and
/// for `truth-check.sh`'s allowlist.
#[must_use]
pub fn is_over_attempt_cap(attempts: i32) -> bool {
    attempts > MAX_ATTEMPTS
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{event_outbox::outbox_backoff_delay, message_side_effect::side_effect_backoff};
    use time::Duration;

    // H9 — the bracket table, including every edge the claim path can produce.
    #[test]
    fn h9_attempt_cap_brackets_the_last_legitimate_try() {
        // The operator runbook quotes "12 lease claims"; pin it so the two cannot
        // drift apart silently.
        assert_eq!(
            MAX_ATTEMPTS, 12,
            "the documented cap moved; update MAX_ATTEMPTS's doc, the runbook and the \
             retry-budget figure together"
        );

        for attempts in [MAX_ATTEMPTS - 2, MAX_ATTEMPTS - 1] {
            assert!(!is_terminal_attempt(attempts), "{attempts}");
            assert!(!is_dead_row(None, attempts), "{attempts}");
        }
        for attempts in [MAX_ATTEMPTS, MAX_ATTEMPTS + 1, i32::MAX, 1_000] {
            assert!(is_terminal_attempt(attempts), "{attempts}");
            assert!(is_dead_row(None, attempts), "{attempts}");
        }
        // Below the budget and nothing recorded ⇒ alive.
        for attempts in [-1, 0, 1] {
            assert!(!is_terminal_attempt(attempts), "{attempts}");
            assert!(!is_dead_row(None, attempts), "{attempts}");
        }
        // A recorded failure is authoritative at *every* attempt count.
        let marked = OffsetDateTime::UNIX_EPOCH;
        for attempts in [-1, 0, 1, MAX_ATTEMPTS - 1, MAX_ATTEMPTS, i32::MAX] {
            assert!(is_dead_row(Some(marked), attempts), "{attempts}");
        }
        // The diagnostic predicate is strictly past the budget.
        assert!(!is_over_attempt_cap(MAX_ATTEMPTS));
        assert!(is_over_attempt_cap(MAX_ATTEMPTS + 1));
    }

    // The cap is written twice (a typed constant and a SQL literal, because
    // PostgreSQL needs a `Const` to use the partial indexes). Pin the pairing so
    // the two cannot drift apart silently.
    #[test]
    fn the_sql_literal_matches_the_constant() {
        assert_eq!(
            MAX_ATTEMPTS_SQL.parse::<i32>().expect("literal is an i32"),
            MAX_ATTEMPTS,
            "MAX_ATTEMPTS_SQL drifted from MAX_ATTEMPTS"
        );
        assert_eq!(MAX_ATTEMPTS_SQL.len(), MAX_ATTEMPTS.to_string().len());
    }

    // H10 — the budget is a measured number, and the two queues cannot diverge.
    #[test]
    fn h10_retry_budget_is_bounded_below_two_hours() {
        let outbox_total: i64 = (1..=MAX_ATTEMPTS)
            .map(|n| outbox_backoff_delay(n).whole_seconds())
            .sum();
        let side_effect_total: i64 = (1..=MAX_ATTEMPTS)
            .map(|n| side_effect_backoff(n).whole_seconds())
            .sum();

        assert_eq!(
            outbox_total, side_effect_total,
            "the two queues share one cap, so they must share one backoff curve"
        );
        assert!(
            outbox_total < 2 * 3600,
            "retry budget {outbox_total}s exceeded the 2 h bound"
        );
        // Pinned against the figure the runbook quotes (1+2+…+256+300×3).
        assert_eq!(outbox_total, 1411, "documented budget moved");
        assert!(outbox_backoff_delay(MAX_ATTEMPTS) == Duration::seconds(300));
    }
}
