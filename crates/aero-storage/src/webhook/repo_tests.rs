use super::*;
use crate::webhook::breaker::{
    event_matches, outcome_of, BREAKER_BASE_COOLDOWN_SECS, BREAKER_FAILURE_THRESHOLD,
    BREAKER_MAX_COOLDOWN_SECS, BREAKER_RATE_LIMIT_COOLDOWN_SECS,
};
use crate::webhook::delivery::{
    build_delivery, parse_retry_after, DeliveryResponse, FakeSender, SIGNATURE_HEADER,
    TIMESTAMP_HEADER,
};

// ----- sign_payload: stable, known-vector, body-sensitive -----

#[test]
fn sign_payload_is_stable_and_known_vector() {
    // Fixed secret/timestamp/body ⇒ exact, stable signature. Pinned to a
    // vector computed independently (HMAC-SHA256 over "1700000000.hello world"
    // keyed with "shhh", verified via `openssl dgst -sha256 -hmac shhh`).
    // HMAC-SHA256 is deterministic so this must never drift.
    let sig = sign_payload("shhh", 1_700_000_000, b"hello world");
    assert_eq!(
        sig,
        "v0=1deaa0f017994de229ea76bdc11d5b2b157da142b275a41629b27b9f26b3cdfa"
    );
    // Slack-style prefix.
    assert!(sig.starts_with("v0="));
    // 32-byte tag ⇒ 64 hex chars after the prefix.
    assert_eq!(sig.len(), 3 + 64);
    // Recomputation is identical (purity).
    assert_eq!(sig, sign_payload("shhh", 1_700_000_000, b"hello world"));
}

#[test]
fn sign_payload_changes_when_body_changes() {
    let a = sign_payload("k", 1, b"a");
    let b = sign_payload("k", 1, b"b");
    assert_ne!(a, b, "a different body must change the signature");
    // Timestamp and secret are also bound into the signature.
    assert_ne!(sign_payload("k", 1, b"a"), sign_payload("k", 2, b"a"));
    assert_ne!(sign_payload("k1", 1, b"a"), sign_payload("k2", 1, b"a"));
}

// ----- hash_token / generate_token -----

#[test]
fn hash_token_is_deterministic_and_known_vector() {
    // SHA-256("aero") — a fixed, well-known vector (verified via `sha256sum`).
    assert_eq!(
        hash_token("aero"),
        "101a07e5f182ba079644cac91eff0a8586945de26c519ad0736147a74094e275"
    );
    assert_eq!(hash_token("x"), hash_token("x"));
    assert_ne!(hash_token("x"), hash_token("y"));
    // 32-byte digest ⇒ 64 hex chars.
    assert_eq!(hash_token("anything").len(), 64);
}

#[test]
fn generated_tokens_are_random_and_hex() {
    let a = generate_token();
    let b = generate_token();
    assert_ne!(a, b, "tokens must be unpredictable");
    assert_eq!(a.len(), TOKEN_BYTES * 2, "hex of 32 bytes");
    assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
    // A token never equals its own stored form (so a DB leak ≠ a usable token).
    assert_ne!(hash_token(&a), a);
}

// ----- build_delivery -----

#[test]
fn build_delivery_signs_body_and_sets_headers() {
    let event = serde_json::json!({ "kind": "message", "room_id": "r1" });
    let now = 1_700_000_123;
    let d = build_delivery("https://example.test/hook", "sekret", &event, now);

    assert_eq!(d.url, "https://example.test/hook");
    // Content-Type is JSON.
    assert_eq!(d.header("Content-Type"), Some("application/json"));
    // Timestamp header is the stamp we passed.
    assert_eq!(d.header(TIMESTAMP_HEADER), Some(now.to_string().as_str()));
    // Signature header is present and matches re-signing the EXACT body bytes —
    // i.e. a receiver re-running sign_payload over what it received verifies.
    let sig = d
        .header(SIGNATURE_HEADER)
        .expect("signature header present");
    assert_eq!(sig, sign_payload("sekret", now, &d.body));
    assert!(sig.starts_with("v0="));
    // The body is the serialized event.
    assert_eq!(d.body, serde_json::to_vec(&event).unwrap());
}

#[test]
fn build_delivery_header_lookup_is_case_insensitive() {
    let d = build_delivery("u", "s", &serde_json::json!({}), 0);
    assert!(d.header("x-aero-signature").is_some());
    assert!(d.header("X-AERO-TIMESTAMP").is_some());
    assert!(d.header("content-type").is_some());
    assert!(d.header("nope").is_none());
}

// ----- event_matches -----

#[test]
fn event_matches_empty_filter_is_all() {
    assert!(event_matches(&[], "message"));
    assert!(event_matches(&[], "anything"));
}

#[test]
fn event_matches_non_empty_filter_requires_membership() {
    let filter = vec!["message".to_string(), "edited".to_string()];
    assert!(event_matches(&filter, "message"));
    assert!(event_matches(&filter, "edited"));
    assert!(!event_matches(&filter, "reaction"));
    assert!(!event_matches(&filter, "typing"));
}

// ----- FakeSender + delivery via the trait seam -----

#[tokio::test]
async fn fake_sender_captures_calls_and_returns_status() {
    let sender = FakeSender::new(202);
    let d = build_delivery("https://h", "s", &serde_json::json!({ "a": 1 }), 7);
    let resp = sender.deliver(&d).await.unwrap();
    assert_eq!(resp.status, 202);
    // No Retry-After by default.
    assert_eq!(resp.retry_after_secs, None);
    let calls = sender.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0], d);
    // A second delivery accumulates.
    sender.deliver(&d).await.unwrap();
    assert_eq!(sender.calls().len(), 2);
}

#[tokio::test]
async fn fake_sender_can_surface_a_canned_retry_after() {
    // The builder pairs a 429 with an explicit Retry-After the breaker honors.
    let sender = FakeSender::new(429).with_retry_after(300);
    let d = build_delivery("https://h", "s", &serde_json::json!({}), 0);
    let resp = sender.deliver(&d).await.unwrap();
    assert_eq!(resp.status, 429);
    assert_eq!(resp.retry_after_secs, Some(300));
}

// ----- parse_retry_after -----

#[test]
fn parse_retry_after_accepts_delta_seconds_only() {
    // Integer delta-seconds parse; 0 is valid ("retry immediately").
    assert_eq!(parse_retry_after("120"), Some(120));
    assert_eq!(parse_retry_after("0"), Some(0));
    // Surrounding whitespace is tolerated.
    assert_eq!(parse_retry_after("  90  "), Some(90));
    // Negative, garbage, empty, and the HTTP-date form all yield None.
    assert_eq!(parse_retry_after("-5"), None);
    assert_eq!(parse_retry_after("soon"), None);
    assert_eq!(parse_retry_after(""), None);
    assert_eq!(parse_retry_after("Wed, 21 Oct 2025 07:28:00 GMT"), None);
}

// ----- Circuit breaker (pure state machine) -----

#[test]
fn outcome_classifies_status_codes() {
    assert_eq!(
        outcome_of(&Ok(DeliveryResponse::new(200))),
        DeliveryOutcome::Success
    );
    assert_eq!(
        outcome_of(&Ok(DeliveryResponse::new(204))),
        DeliveryOutcome::Success
    );
    // A 429 with no Retry-After ⇒ rate-limited with None (default cooldown).
    assert_eq!(
        outcome_of(&Ok(DeliveryResponse::new(429))),
        DeliveryOutcome::RateLimited {
            retry_after_secs: None
        }
    );
    assert_eq!(
        outcome_of(&Ok(DeliveryResponse::new(500))),
        DeliveryOutcome::Failure
    );
    assert_eq!(
        outcome_of(&Ok(DeliveryResponse::new(404))),
        DeliveryOutcome::Failure
    );
    assert_eq!(
        outcome_of(&Err("timeout".to_string())),
        DeliveryOutcome::Failure
    );
}

#[test]
fn outcome_surfaces_retry_after_on_429() {
    // A 429 carrying a parsed Retry-After flows straight through to the breaker
    // outcome, so the cooldown can be honored exactly (not just the default).
    let resp = DeliveryResponse {
        status: 429,
        retry_after_secs: Some(90),
    };
    assert_eq!(
        outcome_of(&Ok(resp)),
        DeliveryOutcome::RateLimited {
            retry_after_secs: Some(90)
        }
    );
    // A non-429 ignores any (spurious) Retry-After it might carry.
    let resp = DeliveryResponse {
        status: 503,
        retry_after_secs: Some(90),
    };
    assert_eq!(outcome_of(&Ok(resp)), DeliveryOutcome::Failure);
}

#[test]
fn breaker_opens_until_exactly_now_plus_retry_after() {
    // End-to-end of the plumbed value: a 429 with Retry-After: 300 makes the
    // breaker open until exactly now + 300 (reusing the breaker-test style).
    let now = 10_000;
    let resp: Result<DeliveryResponse, String> = Ok(DeliveryResponse {
        status: 429,
        retry_after_secs: Some(300),
    });
    let s = BreakerState::default().after(outcome_of(&resp), now);
    assert_eq!(s.open_until, Some(now + 300));
    assert!(
        s.is_open_at(now + 299),
        "still open just before the deadline"
    );
    assert!(
        !s.is_open_at(now + 300),
        "half-open exactly at now + retry_after"
    );
}

#[test]
fn breaker_stays_closed_below_threshold() {
    let mut s = BreakerState::default();
    // Up to THRESHOLD-1 failures: failures count climbs but the breaker is closed.
    for n in 1..BREAKER_FAILURE_THRESHOLD {
        s = s.after(DeliveryOutcome::Failure, 1000);
        assert_eq!(s.failures, n);
        assert!(s.open_until.is_none(), "closed below threshold");
        assert!(!s.is_open_at(1000));
    }
}

#[test]
fn breaker_opens_at_threshold_with_base_cooldown() {
    let mut s = BreakerState::default();
    for _ in 0..BREAKER_FAILURE_THRESHOLD {
        s = s.after(DeliveryOutcome::Failure, 1000);
    }
    assert_eq!(s.failures, BREAKER_FAILURE_THRESHOLD);
    assert_eq!(s.open_until, Some(1000 + BREAKER_BASE_COOLDOWN_SECS));
    assert!(s.is_open_at(1000), "open right after tripping");
    assert!(
        s.is_open_at(1000 + BREAKER_BASE_COOLDOWN_SECS - 1),
        "still open mid-cooldown"
    );
    assert!(
        !s.is_open_at(1000 + BREAKER_BASE_COOLDOWN_SECS),
        "half-open once elapsed"
    );
}

#[test]
fn breaker_cooldown_grows_exponentially_and_caps() {
    // One step past threshold is exactly 2× the base.
    let two = BreakerState {
        failures: BREAKER_FAILURE_THRESHOLD,
        open_until: None,
    }
    .after(DeliveryOutcome::Failure, 0);
    assert_eq!(two.open_until, Some(BREAKER_BASE_COOLDOWN_SECS * 2));
    // Drive well past the threshold; the cooldown saturates at the max.
    let mut s = BreakerState::default();
    for _ in 0..20 {
        s = s.after(DeliveryOutcome::Failure, 0);
    }
    assert_eq!(
        s.open_until,
        Some(BREAKER_MAX_COOLDOWN_SECS),
        "cooldown saturates at the cap"
    );
}

#[test]
fn success_fully_closes_the_breaker() {
    let open = BreakerState {
        failures: 9,
        open_until: Some(5000),
    };
    let closed = open.after(DeliveryOutcome::Success, 4000);
    assert_eq!(
        closed,
        BreakerState {
            failures: 0,
            open_until: None
        }
    );
    assert!(!closed.is_open_at(4000));
}

#[test]
fn rate_limited_trips_immediately_before_threshold() {
    // A single 429 from a healthy endpoint opens the breaker at once (the server
    // explicitly asked us to slow down) — no need to reach the failure threshold.
    let s = BreakerState::default().after(
        DeliveryOutcome::RateLimited {
            retry_after_secs: None,
        },
        2000,
    );
    assert_eq!(s.failures, 1);
    assert_eq!(s.open_until, Some(2000 + BREAKER_RATE_LIMIT_COOLDOWN_SECS));
    assert!(s.is_open_at(2000));
}

#[test]
fn rate_limited_honors_retry_after_when_present() {
    let s = BreakerState::default().after(
        DeliveryOutcome::RateLimited {
            retry_after_secs: Some(900),
        },
        0,
    );
    assert_eq!(s.open_until, Some(900));
    // A retry-after beyond the cap is clamped.
    let capped = BreakerState::default().after(
        DeliveryOutcome::RateLimited {
            retry_after_secs: Some(99_999),
        },
        0,
    );
    assert_eq!(capped.open_until, Some(BREAKER_MAX_COOLDOWN_SECS));
}

#[test]
fn half_open_probe_failure_reopens_longer() {
    // Open at threshold (cooldown = base), elapse to half-open, then fail the
    // probe → re-opens with a longer (2× base) cooldown.
    let mut s = BreakerState::default();
    for _ in 0..BREAKER_FAILURE_THRESHOLD {
        s = s.after(DeliveryOutcome::Failure, 0);
    }
    let elapsed = BREAKER_BASE_COOLDOWN_SECS; // half-open boundary
    assert!(!s.is_open_at(elapsed));
    let reopened = s.after(DeliveryOutcome::Failure, elapsed);
    assert_eq!(
        reopened.open_until,
        Some(elapsed + BREAKER_BASE_COOLDOWN_SECS * 2)
    );
    assert!(reopened.is_open_at(elapsed));
}

#[test]
fn non_success_fold_never_shortens_an_existing_gate() {
    // A 429 sets a long cooldown; a (concurrent/stale) generic failure folded on
    // top must NOT walk it back to the shorter generic cooldown — the receiver's
    // explicit back-off survives. Guards the concurrency-race fix.
    let after_429 = BreakerState::default().after(
        DeliveryOutcome::RateLimited {
            retry_after_secs: Some(3000),
        },
        0,
    );
    assert_eq!(after_429.open_until, Some(3000));
    let after_fail = after_429.after(DeliveryOutcome::Failure, 10);
    assert_eq!(
        after_fail.open_until,
        Some(3000),
        "longer 429 gate preserved, not shortened"
    );
    assert!(
        after_fail.is_open_at(2999),
        "still open for the full 429 window"
    );
    // Symmetric: a shorter 429 can't shorten a longer existing generic gate.
    let mut long = BreakerState::default();
    for _ in 0..(BREAKER_FAILURE_THRESHOLD + 6) {
        long = long.after(DeliveryOutcome::Failure, 0); // grows to the cap (3600)
    }
    assert_eq!(long.open_until, Some(BREAKER_MAX_COOLDOWN_SECS));
    let after_short_429 = long.after(
        DeliveryOutcome::RateLimited {
            retry_after_secs: Some(5),
        },
        0,
    );
    assert_eq!(
        after_short_429.open_until,
        Some(BREAKER_MAX_COOLDOWN_SECS),
        "kept the longer gate"
    );
}
