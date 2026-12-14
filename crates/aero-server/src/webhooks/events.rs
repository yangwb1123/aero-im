use aero_common::RoomEvent;
/// Match the wire discriminant, with `NotifyBatch` deliberately collapsed.
pub(super) fn event_kind(event: &RoomEvent) -> &'static str {
    match event {
        RoomEvent::Message(_) => "message",
        RoomEvent::Edited(_) => "edited",
        RoomEvent::Recalled(_) => "recalled",
        RoomEvent::Deleted { .. } => "deleted",
        RoomEvent::Reaction { .. } => "reaction",
        RoomEvent::Read { .. } => "read",
        RoomEvent::Typing { .. } => "typing",
        RoomEvent::Notify { .. } | RoomEvent::NotifyBatch { .. } => "notify",
        RoomEvent::Pin { .. } => "pin",
        RoomEvent::Membership { .. } => "membership",
        RoomEvent::ChannelTopicChanged { .. } => "channel_topic_changed",
        RoomEvent::Poll { .. } => "poll",
        RoomEvent::CanvasOp { .. } => "canvas_op",
        RoomEvent::MessageSeen { .. } => "message_seen",
        RoomEvent::Interaction { .. } => "interaction",
        RoomEvent::Call(_) => "call",
    }
}
/// Opaque stable correlation; no implied permission to navigate it.
pub(super) fn event_correlation_id(event: &RoomEvent) -> Option<String> {
    match event {
        RoomEvent::Message(e) => Some(e.message.id.to_string()),
        RoomEvent::CanvasOp { op_id, .. } => Some(op_id.to_string()),
        _ => None,
    }
}
