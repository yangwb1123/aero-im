//! CSV quoting and spreadsheet-safe presentation; source evidence is untouched.
use super::AuditEvent;

/// RFC 4180 quoting only. Formula neutralization belongs to the export layer.
#[must_use]
pub fn csv_escape(field: &str) -> String {
    if field.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", field.replace('"', "\"\""))
    } else {
        field.to_string()
    }
}

fn export_cell(field: &str) -> String {
    let significant =
        field.trim_start_matches(|c: char| c.is_whitespace() || c.is_control() || c == '\u{feff}');
    let dangerous =
        significant.starts_with(['=', '+', '-', '@']) || field.starts_with(['\t', '\r', '\n']);
    if dangerous {
        csv_escape(&format!("'{field}"))
    } else {
        csv_escape(field)
    }
}

pub const AUDIT_CSV_HEADER: &str = "timestamp,actor,action,target,details";

/// Export cells beginning with a spreadsheet formula/control prefix as text.
/// CSV consumers may see a leading apostrophe; the database/JSON record stays
/// unchanged. The signature, when enabled, covers these actual exported bytes.
#[must_use]
pub fn events_to_csv(events: &[AuditEvent]) -> String {
    let mut out = String::from(AUDIT_CSV_HEADER);
    out.push('\n');
    for event in events {
        let timestamp = event
            .created_at
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default();
        let actor = event.actor_id.map(|id| id.to_string()).unwrap_or_default();
        let detail = serde_json::to_string(&event.detail).unwrap_or_default();
        let fields = [
            timestamp.as_str(),
            actor.as_str(),
            event.action.as_str(),
            event.target.as_deref().unwrap_or_default(),
            detail.as_str(),
        ];
        out.push_str(&fields.map(export_cell).join(","));
        out.push('\n');
    }
    out
}

/// HMAC-SHA256 of the exact downloaded CSV, hex encoded; opt-in server config.
#[must_use]
pub fn sign_csv(csv: &str, key: &[u8]) -> String {
    use hmac::{Hmac, Mac};
    use sha2::Sha256;
    let mut mac = <Hmac<Sha256>>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(csv.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn formula_and_control_prefixes_are_neutralized_without_mutating_evidence() {
        for field in [
            "=HYPERLINK(\"https://invalid\")",
            "+SUM(1,2)",
            "-1+2",
            "@SUM(1)",
            " \t=1",
            "\u{feff}=1",
            "\tplain",
            "\rplain",
            "\nplain",
        ] {
            let protected = export_cell(field);
            assert!(
                protected.starts_with('\'') || protected.starts_with("\"'"),
                "{field:?}"
            );
        }
        assert_eq!(export_cell("member.add"), "member.add");
        let event = AuditEvent {
            id: aero_common::AuditId::new(),
            workspace_id: aero_common::WorkspaceId::new(),
            actor_id: None,
            action: "member.add".into(),
            target: Some("=1+1".into()),
            detail: serde_json::json!({ "value": "<script>" }),
            created_at: time::OffsetDateTime::UNIX_EPOCH,
        };
        assert!(events_to_csv(std::slice::from_ref(&event)).contains(",'=1+1,"));
        assert_eq!(event.target.as_deref(), Some("=1+1"));
    }
}
