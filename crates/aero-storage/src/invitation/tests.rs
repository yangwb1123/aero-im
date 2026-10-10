use super::*;

fn t(secs: i64) -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp(secs).expect("valid timestamp")
}

#[test]
fn hash_is_deterministic_and_differs_per_token() {
    assert_eq!(hash_token("abc"), hash_token("abc"));
    assert_ne!(hash_token("abc"), hash_token("abd"));
    assert_eq!(hash_token("anything").len(), 64);
}

#[test]
fn generated_tokens_are_unique_hex() {
    let a = generate_token();
    let b = generate_token();
    assert_ne!(a, b, "two tokens must not collide");
    assert_eq!(a.len(), 64);
    assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
}

#[test]
fn redeemable_when_fresh_unlimited_and_active() {
    assert!(invitation_is_redeemable(false, None, 0, None, t(1_000)));
    assert!(invitation_is_redeemable(false, None, 9_999, None, t(1_000)));
}

#[test]
fn not_redeemable_when_revoked() {
    assert!(!invitation_is_redeemable(true, None, 0, None, t(1_000)));
    assert!(!invitation_is_redeemable(
        true,
        Some(t(2_000)),
        0,
        Some(10),
        t(1_000)
    ));
}

#[test]
fn not_redeemable_when_expired_boundary_inclusive() {
    let exp = t(2_000);
    assert!(invitation_is_redeemable(
        false,
        Some(exp),
        0,
        None,
        t(1_999)
    ));
    assert!(!invitation_is_redeemable(false, Some(exp), 0, None, exp));
    assert!(!invitation_is_redeemable(
        false,
        Some(exp),
        0,
        None,
        t(2_001)
    ));
}

#[test]
fn not_redeemable_when_exhausted() {
    assert!(invitation_is_redeemable(false, None, 2, Some(3), t(1_000)));
    assert!(!invitation_is_redeemable(false, None, 3, Some(3), t(1_000)));
    assert!(!invitation_is_redeemable(false, None, 4, Some(3), t(1_000)));
    assert!(invitation_is_redeemable(false, None, 0, Some(1), t(1_000)));
    assert!(!invitation_is_redeemable(false, None, 1, Some(1), t(1_000)));
}
