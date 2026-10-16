use super::*;
#[test]
fn preference_requests_reject_typos_and_foreign_subject_fields() {
    for value in [
        serde_json::json!({"start_minute":0,"end_minuet":1440}),
        serde_json::json!({"participant_id":"someone"}),
        serde_json::json!({"start_minute":"00:00"}),
    ] {
        assert!(serde_json::from_value::<DndReq>(value).is_err());
    }
    assert!(serde_json::from_value::<LevelReq>(serde_json::json!({"leve":"all"})).is_err());
    let request: DndReq =
        serde_json::from_value(serde_json::json!({"start_minute":0,"end_minute":1440})).unwrap();
    assert!(aero_storage::notification_prefs::validate_dnd_bounds(
        request.start_minute,
        request.end_minute
    )
    .is_ok());
}
#[test]
fn private_preferences_do_not_cache_or_sniff() {
    let response = preference_json(serde_json::json!({"dnd":null}));
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    assert_eq!(
        response.headers()[header::X_CONTENT_TYPE_OPTIONS],
        "nosniff"
    );
}
