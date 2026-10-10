//! Core domain model — mirrors the SQL schema in `migrations/`.
//!
//! These types are wire-format AND storage-format. The `Block` enum is intentionally
//! the same shape as Slack Block Kit / Discord Embeds / LLM tool-call payloads,
//! so messages can flow through the system without lossy transformations.

use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use crate::ids::{ParticipantId, RoomId, WorkspaceId};

// ---------- Room ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoomKind {
    Direct,
    Group,
    Channel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Room {
    pub id: RoomId,
    /// Required tenant identity on every room response, including DM and listings.
    pub workspace_id: WorkspaceId,
    pub kind: RoomKind,
    pub name: Option<String>,
    pub created_by: ParticipantId,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_wire_preserves_owning_workspace() {
        let room = Room {
            id: RoomId::new(),
            workspace_id: WorkspaceId::new(),
            kind: RoomKind::Group,
            name: None,
            created_by: ParticipantId::new(),
            created_at: OffsetDateTime::UNIX_EPOCH,
        };
        let value = serde_json::to_value(&room).unwrap();
        assert_eq!(value["workspace_id"], room.workspace_id.to_string());
        let decoded: Room = serde_json::from_value(value).unwrap();
        assert_eq!(decoded.workspace_id, room.workspace_id);
    }

    #[test]
    fn room_wire_does_not_infer_a_missing_tenant() {
        let value = serde_json::json!({
            "id": RoomId::new(),
            "kind": "group",
            "name": null,
            "created_by": ParticipantId::new(),
            "created_at": "1970-01-01T00:00:00Z"
        });
        assert!(serde_json::from_value::<Room>(value).is_err());
    }
}
