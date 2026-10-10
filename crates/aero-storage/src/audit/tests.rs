use super::*;

#[test]
fn clamp_limit_defaults_and_bounds() {
    assert_eq!(clamp_limit(None), MAX_PAGE);
    assert_eq!(clamp_limit(Some(0)), MAX_PAGE);
    assert_eq!(clamp_limit(Some(-5)), MAX_PAGE);
    assert_eq!(clamp_limit(Some(1)), 1);
    assert_eq!(clamp_limit(Some(50)), 50);
    assert_eq!(clamp_limit(Some(10_000)), MAX_PAGE);
}

// ----- csv_escape: RFC 4180-ish quoting -----

#[test]
fn csv_escape_leaves_simple_values_bare() {
    assert_eq!(csv_escape("member.add"), "member.add");
    assert_eq!(csv_escape("01H..."), "01H...");
    assert_eq!(csv_escape(""), "");
}

#[test]
fn csv_escape_quotes_and_doubles_special_chars() {
    // Comma ⇒ quoted.
    assert_eq!(csv_escape("a,b"), "\"a,b\"");
    // Embedded quote ⇒ quoted + doubled.
    assert_eq!(csv_escape("he said \"hi\""), "\"he said \"\"hi\"\"\"");
    // Newline ⇒ quoted (keeps the row intact).
    assert_eq!(csv_escape("line1\nline2"), "\"line1\nline2\"");
    assert_eq!(csv_escape("cr\rlf"), "\"cr\rlf\"");
}

// ----- events_to_csv: header + rows, JSON details, escaping -----

fn sample_event(
    action: &str,
    actor: Option<ParticipantId>,
    detail: serde_json::Value,
) -> AuditEvent {
    AuditEvent {
        id: AuditId::new(),
        workspace_id: WorkspaceId::new(),
        actor_id: actor,
        action: action.to_string(),
        target: Some("tgt".to_string()),
        detail,
        created_at: time::OffsetDateTime::UNIX_EPOCH,
    }
}

#[test]
fn events_to_csv_emits_header_then_rows() {
    let actor = ParticipantId::new();
    let csv = events_to_csv(&[
        sample_event(
            "member.add",
            Some(actor),
            serde_json::json!({ "role": "member" }),
        ),
        sample_event("workspace.create", None, serde_json::json!({})),
    ]);
    let lines: Vec<&str> = csv.lines().collect();
    assert_eq!(lines[0], AUDIT_CSV_HEADER, "first line is the header");
    assert_eq!(lines.len(), 3, "header + 2 rows");
    // The timestamp is RFC3339 (UNIX_EPOCH).
    assert!(lines[1].starts_with("1970-01-01T00:00:00Z,"));
    // The actor id appears for the first row, blank for the system row.
    assert!(lines[1].contains(&actor.to_string()));
    // The details JSON is escaped because it contains a comma-free object but
    // a quote (`{"role":"member"}` has quotes) ⇒ quoted+doubled.
    assert!(lines[1].contains("\"\"role\"\":\"\"member\"\""));
    // System actor row has an empty actor field (two consecutive commas).
    assert!(lines[2].contains(",,workspace.create,"));
}

#[test]
fn events_to_csv_empty_is_header_only() {
    let csv = events_to_csv(&[]);
    assert_eq!(csv, format!("{AUDIT_CSV_HEADER}\n"));
}

#[test]
fn sign_csv_is_deterministic_and_tamper_evident() {
    let key = b"audit-signing-key";
    let csv = "timestamp,actor,action,target,details\n2026-01-01T00:00:00Z,,workspace.create,,{}\n";
    let sig = sign_csv(csv, key);
    // 64-char lowercase-hex SHA-256 digest, deterministic for the same input.
    assert_eq!(sig.len(), 64);
    assert_eq!(sign_csv(csv, key), sig, "same csv+key ⇒ same signature");
    // Any tamper to the CSV changes the signature (one altered byte).
    let tampered = csv.replacen("workspace.create", "workspace.delete", 1);
    assert_ne!(
        sign_csv(&tampered, key),
        sig,
        "altered csv ⇒ different signature"
    );
    // A different key changes the signature.
    assert_ne!(
        sign_csv(csv, b"other-key"),
        sig,
        "different key ⇒ different signature"
    );
}
