//! Filter existing notification candidates, never widen fan-out or gate messages.
use super::ImService;
use aero_common::{NotificationKind, ParticipantId, RoomId};
use aero_storage::notification_prefs::{should_deliver, should_deliver_at_level};
use std::collections::{BTreeMap, HashMap, HashSet};
use tracing::warn;
impl ImService {
    pub(super) async fn filter_room_notification_preferences(
        &self,
        room: RoomId,
        targets: BTreeMap<ParticipantId, NotificationKind>,
    ) -> Vec<(ParticipantId, NotificationKind)> {
        let Some(prefs) = self.prefs.as_ref() else {
            return targets.into_iter().collect();
        };
        let ids: Vec<ParticipantId> = targets.keys().copied().collect();
        // Each lookup is batched, not one database round-trip per recipient.
        // Missing store/row or temporary failure remains fail-open, as before.
        let muted = prefs.muted_set(room, &ids).await.unwrap_or_else(|error| {
            warn!(?error, %room, "batch mute lookup failed; not suppressing");
            HashSet::new()
        });
        let rows = prefs.dnd_snooze_many(&ids).await.unwrap_or_else(|error| {
            warn!(?error, %room, "batch DND/snooze lookup failed; not suppressing");
            HashMap::new()
        });
        let levels = prefs.level_map(room, &ids).await.unwrap_or_else(|error| {
            warn!(?error, %room, "batch room-level lookup failed; not suppressing");
            HashMap::new()
        });
        let now = time::OffsetDateTime::now_utc();
        targets
            .into_iter()
            .filter(|(participant, kind)| {
                let row = rows.get(participant).copied().unwrap_or_default();
                // Mention includes broadcast/group/keyword-class notifications in
                // the existing classifier. "all" preserves candidates; it does NOT
                // turn every ordinary room message into a new notification.
                should_deliver_at_level(
                    levels.get(participant).map_or("all", String::as_str),
                    *kind == NotificationKind::Mention,
                ) && should_deliver(muted.contains(participant), row.dnd, row.snooze_until, now)
            })
            .collect()
    }
}
