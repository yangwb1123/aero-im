//! Pre-commit wire-size guard for room events on the NATS bus.
//!
//! # Why this exists
//!
//! A message write commits the business row **and** its `event_outbox` row in one
//! `PostgreSQL` transaction, then a relay publishes that row. Nothing between the two
//! ends measured the serialized size, so a `RoomEvent` larger than the broker's
//! `max_payload` could be committed — and then be undeliverable **forever**. Because
//! the relay's `delivery_ordinal` / `aggregate_version` fences treat an unpublished
//! row as still in flight, one such row freezes the whole room's realtime stream.
//!
//! This module is the prevention half: a pure, upper-bound estimate of the bytes the
//! relay will put on the wire, plus the knob that mirrors the broker's own cap.
//!
//! # Upper bound, never an under-count
//!
//! [`message_event_wire_size`] estimates the shape the relay actually serializes
//! (`materialize_outbox_payload` publishes the **current** message row, not the
//! send-time snapshot, and every optional field is set to its longest rendering), so
//! a guard built on it can never admit something the broker would reject.
//! [`RELAY_STAMP_HEADROOM_BYTES`] then reserves room for the stamps
//! (`event_id` / `aggregate_version` / `seq` / `traceparent`) the relay adds *after*
//! this estimate.
//!
//! # Dependency direction
//!
//! Pure leaf inside the lowest crate: it imports only [`crate::model`] types plus
//! `time` / `serde_json`, all already dependencies of `aero-common`. `aero-storage`
//! therefore reads *downward* to reach it and no crate edge is added.

use std::io::{self, Write};

use serde::Serialize;
use thiserror::Error;
use time::OffsetDateTime;

use crate::ids::{MessageId, ParticipantId, RoomId};
use crate::model::{Block, Message, MessageEnvelope, RoomEvent};

/// NATS server `max_payload` default. `async-nats` 0.36's `stream::Config` has no
/// `max_payload` field at all, so nothing in this repository configures one and the
/// broker's own 1 MiB default is the real cap in any un-tuned deployment.
///
/// Operators raise or lower [`DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES`]'s counterpart
/// (`AERO_OUTBOX_MAX_PAYLOAD_BYTES`) to mirror theirs — but never set it *equal* to
/// `max_payload`: the relay's stamps still have to fit.
pub const DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES: usize = 1024 * 1024;

/// What the relay adds to a serialized event *after* this estimate: `"event_id"` +
/// UUID (≈50), `"aggregate_version"` + i64 (≈41), `"seq"` + u64 (≈26),
/// `"traceparent"` + up to 512 chars (≈529, `CHECK` at `migrations/0162`), plus ≤4
/// separators ⇒ ≈647. 1024 leaves margin.
pub const RELAY_STAMP_HEADROOM_BYTES: usize = 1024;

/// Below this, a viable ceiling would be a unit slip (KB written as bytes). No
/// supported broker caps this low, so the resolver only warns — it does not refuse.
pub const PRACTICAL_MIN_MAX_PAYLOAD_BYTES: usize = 64 * 1024;

/// The knob. Single-underscore plain env on purpose: it mirrors a *broker* setting
/// rather than being a section of this service's figment config, the same class as
/// ``AERO_RATE_LIMIT_PER_SEC`` and ``AERO_TRUSTED_PROXY_CIDRS``.
pub const OUTBOX_MAX_PAYLOAD_ENV: &str = "AERO_OUTBOX_MAX_PAYLOAD_BYTES";

/// The instant every wire-visible timestamp is measured with: 2000-01-01T00:00:00
/// with **nine** fractional digits.
///
/// Nine beats `PostgreSQL timestamptz`'s six, so no instant that can round-trip
/// through the database ever renders longer than this one. `Rfc3339` trims trailing
/// fractional zeros, so the worst case is a full `.123456789` (30 chars); a
/// microsecond-precision value renders at most `.123456` (27). `MAX_INSTANT_LEN`
/// pins that arithmetic, and `placeholder_instant_covers_every_pg_decodable_instant`
/// pins the bound over an enumerated input space rather than over this one value.
#[must_use]
pub fn wire_placeholder() -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp_nanos(946_684_800_123_456_789)
        .expect("year-2000 instant with nanoseconds is in range")
}

/// The longest rendering [`WIRE_PLACEHOLDER`] can produce (30 chars:
/// `2000-01-01T00:00:00.123456789Z`). The estimator substitutes that instant for
/// every wire-visible timestamp (`created_at`, `edited_at`, `recalled_at`,
/// `expires_at`) so each is measured at its worst-case rendering.
pub const MAX_INSTANT_LEN: usize = 30;

/// Wire-size failures. Both map onto the existing `Error::Invalid` → HTTP 400 /
/// `invalid` surface, so no new error code is introduced.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum WireSizeError {
    /// The event would exceed the configured bus payload budget.
    #[error(
        "event wire size {actual} bytes exceeds the outbox payload budget of {max} bytes \
         (which reserves {headroom} bytes for relay stamps)",
        headroom = RELAY_STAMP_HEADROOM_BYTES
    )]
    EventTooLarge { actual: usize, max: usize },

    /// Serialization itself failed (never observed for `Block`/`Message`, but the
    /// estimator reports it rather than silently measuring 0 bytes).
    #[error("event could not be serialized for wire-size validation")]
    Serialization,
}

impl From<WireSizeError> for crate::Error {
    fn from(e: WireSizeError) -> Self {
        // E15: `Error::Invalid` is the canonical client error — HTTP 400, code
        // `invalid`. This is what preserves the 400 surface across the relocation
        // from `aero-im-core::validation` into this leaf crate.
        crate::Error::Invalid(e.to_string())
    }
}

/// The single serialization-measurement convention in the workspace.
///
/// Moved here from `aero-im-core::validation::{serialized_len, ByteCounter}` so the
/// estimator and every caller count bytes the same way; a second convention would
/// make the upper-bound comparisons in this module meaningless.
///
/// `pub`, not `pub(crate)`: `pub(crate)` inside `aero-common` is invisible to the
/// `aero-im-core` and `aero-storage` call sites that consume it.
pub fn serialized_len<T: Serialize + ?Sized>(value: &T) -> Result<usize, WireSizeError> {
    let mut counter = ByteCounter::default();
    serde_json::to_writer(&mut counter, value).map_err(|_| WireSizeError::Serialization)?;
    Ok(counter.bytes)
}

#[derive(Default)]
struct ByteCounter {
    bytes: usize,
}

impl Write for ByteCounter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.bytes = self.bytes.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// A maximal-field message with no content — the *envelope* floor.
///
/// Every id is a 26-character ULID regardless of value, so [`MessageId::nil`] /
/// [`ParticipantId::nil`] are exact length maxima, not approximations.
fn max_empty_envelope() -> RoomEvent {
    RoomEvent::Message(MessageEnvelope {
        message: Message {
            id: MessageId::nil(),
            room_id: RoomId::nil(),
            sender_id: ParticipantId::nil(),
            blocks: Vec::new(),
            reply_to: Some(MessageId::nil()),
            metadata: serde_json::Value::Null,
            created_at: wire_placeholder(),
            edited_at: Some(wire_placeholder()),
            // `current_live` filters `deleted_at`, so a live row never carries it.
            deleted_at: None,
            // …but it does NOT filter `recalled_at`: a creation row still pending
            // when its message is recalled publishes *with* these two set.
            recalled_at: Some(wire_placeholder()),
            recalled_by: Some(ParticipantId::nil()),
            // `current_live` filters *expired* instants, not *set* ones, so a live
            // expiring message always carries this.
            expires_at: Some(wire_placeholder()),
            version: i32::MAX,
        },
        // Migration 0174's BEFORE INSERT trigger always populates the column and
        // then makes it NOT NULL, so the wire payload always carries it.
        delivery_ordinal: Some(i64::MAX),
        client_message_id: Some(uuid::Uuid::max()),
        // `materialize_outbox_payload` always emits an empty recipient list.
        recipients: Vec::new(),
    })
}

/// The smallest `max_payload` that can still admit the largest possible
/// content-free envelope, i.e. [`RELAY_STAMP_HEADROOM_BYTES`] +
/// [`max_empty_envelope_bytes`].
///
/// Acceptance is `actual + HEADROOM <= max`, so any `max <= HEADROOM` rejects
/// *every* payload — a 100% send outage whose only signature is a per-request 400
/// that reads as a validation bug. Deriving the floor from the estimator it guards
/// is what keeps the two from drifting apart.
#[must_use]
pub fn min_viable_max_payload_bytes() -> usize {
    RELAY_STAMP_HEADROOM_BYTES.saturating_add(max_empty_envelope_bytes())
}

/// Wire bytes of a maximal-field envelope carrying no content.
#[must_use]
pub fn max_empty_envelope_bytes() -> usize {
    serialized_len(&max_empty_envelope()).unwrap_or(0)
}

/// Upper-bound estimate of the bytes the relay will publish for a message
/// **creation** event, using the materialized shape (current row, every optional
/// field maximal).
///
/// `metadata` and `client_message_id` are measured **as supplied**, so a message
/// that stays inside the 4 MiB block budget cannot smuggle an oversized event
/// through `metadata`.
pub fn message_event_wire_size(
    sender_id: ParticipantId,
    room_id: RoomId,
    blocks: &[Block],
    reply_to: Option<MessageId>,
    metadata: &serde_json::Value,
    _expires_at: Option<OffsetDateTime>,
    client_message_id: Option<uuid::Uuid>,
) -> Result<usize, WireSizeError> {
    // `expires_at` is deliberately *not* measured as supplied: `current_live`
    // filters expired instants, not set ones, so any live expiring message can
    // carry this field — the estimate must cover the maximal rendering, not the
    // caller's. The parameter stays in the signature to document that.
    // ULIDs are fixed-width, so `nil()` is exactly as long as a real id.
    let id = MessageId::nil();
    serialized_len(&RoomEvent::Message(MessageEnvelope {
        message: Message {
            id,
            room_id,
            sender_id,
            blocks: blocks.to_vec(),
            reply_to,
            metadata: metadata.clone(),
            created_at: wire_placeholder(),
            edited_at: Some(wire_placeholder()),
            deleted_at: None,
            recalled_at: Some(wire_placeholder()),
            recalled_by: Some(ParticipantId::nil()),
            expires_at: Some(wire_placeholder()),
            version: i32::MAX,
        },
        delivery_ordinal: Some(i64::MAX),
        client_message_id,
        recipients: Vec::new(),
    }))
}

/// Upper-bound estimate of the bytes the relay will publish for an **edit** event
/// (`RoomEvent::Edited`), which carries the full current message.
pub fn edited_event_wire_size(message: &Message) -> Result<usize, WireSizeError> {
    let mut maximal = message.clone();
    maximal.id = MessageId::nil();
    maximal.room_id = RoomId::nil();
    maximal.sender_id = ParticipantId::nil();
    maximal.created_at = wire_placeholder();
    maximal.edited_at = Some(wire_placeholder());
    // An `Edited` row is only materialized for a `current_live` message, so
    // `deleted_at` is never on the wire here.
    maximal.deleted_at = None;
    maximal.recalled_at = Some(wire_placeholder());
    maximal.recalled_by = Some(ParticipantId::nil());
    maximal.expires_at = Some(wire_placeholder());
    maximal.version = i32::MAX;
    serialized_len(&RoomEvent::Edited(maximal))
}

/// Accept `actual` bytes only if the relay's stamps still fit under `max`.
///
/// Saturating, mirroring NATS's strict `len > max_payload` rejection.
pub fn validate_event_wire_size(
    actual: usize,
    max_payload_bytes: usize,
) -> Result<(), WireSizeError> {
    if actual.saturating_add(RELAY_STAMP_HEADROOM_BYTES) <= max_payload_bytes {
        Ok(())
    } else {
        Err(WireSizeError::EventTooLarge {
            actual,
            max: max_payload_bytes,
        })
    }
}

/// Parse the raw knob value into bytes, falling back to the broker default for
/// anything that is not a usable `usize`.
///
/// Pure — the answer is a function of `raw` alone. It answers *"is this a
/// `usize`?"*, **not** *"can this value admit anything?"*; use
/// [`resolve_outbox_max_payload`] for that (and therefore at boot).
#[must_use]
pub fn parse_outbox_max_payload_bytes(raw: Option<&str>) -> usize {
    raw.map(str::trim)
        .filter(|raw| !raw.is_empty())
        .and_then(|raw| raw.parse::<usize>().ok())
        .filter(|parsed| *parsed > 0)
        .unwrap_or(DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES)
}

/// How the knob's raw value was classified, and therefore what boot should do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MaxPayloadTier {
    /// Unset / empty: assume the NATS default. `info!`.
    Defaulted,
    /// Unparseable (`"abc"`, `"0"`, `"-1"`, overflow): fall back to 1 MiB. `warn!`.
    ///
    /// The fallback direction is deliberately fail-*safe*: it can only reject more
    /// than the operator wanted, never admit something the broker would refuse.
    Fallback,
    /// Viable, but below [`PRACTICAL_MIN_MAX_PAYLOAD_BYTES`] (a KB/bytes unit slip).
    /// `warn!`.
    ImplausiblySmall,
    /// Parsed and plausible. `info!`.
    Configured,
}

impl MaxPayloadTier {
    /// The decided boot action. Every surviving tier maps to exactly one action —
    /// there is deliberately no "log nothing" branch. The fatal tier
    /// (`BelowViableFloor`) is not a `MaxPayloadTier` at all: it is the `Err` arm of
    /// [`resolve_outbox_max_payload`], so boot never reaches a log line for it.
    #[must_use]
    pub const fn boot_action(self) -> BootAction {
        match self {
            Self::Defaulted | Self::Configured => BootAction::Info,
            Self::Fallback | Self::ImplausiblySmall => BootAction::Warn,
        }
    }
}

/// Boot's decided reaction to a [`MaxPayloadTier`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BootAction {
    /// `tracing::info!` naming the effective value.
    Info,
    /// `tracing::warn!` naming the raw value and the fallback/effective value.
    Warn,
}

/// The outcome of resolving the knob: the effective budget plus its tier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedMaxPayload {
    /// Effective budget in bytes.
    pub bytes: usize,
    /// How `raw` was classified.
    pub tier: MaxPayloadTier,
}

/// Classify + resolve the knob into (effective bytes, tier).
///
/// Pure, so boot and `ImService::new` read the same variable through the same code
/// and cannot disagree; boot `?`s the fatal tier before `ImService::new` is reached.
///
/// # Errors
///
/// [`OutboxMaxPayloadError::BelowViableFloor`] when the value parses but is smaller
/// than [`min_viable_max_payload_bytes`], in which case **every** send would be
/// rejected. Refusing to start is safe here precisely because the guard is
/// pre-commit: a server that refuses has written nothing and has no in-flight state
/// to reconcile.
pub fn resolve_outbox_max_payload(
    raw: Option<&str>,
) -> Result<ResolvedMaxPayload, OutboxMaxPayloadError> {
    let trimmed = raw.map(str::trim).filter(|raw| !raw.is_empty());
    let Some(parsed) = trimmed
        .and_then(|raw| raw.parse::<usize>().ok())
        .filter(|p| *p > 0)
    else {
        return Ok(ResolvedMaxPayload {
            bytes: DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES,
            tier: if trimmed.is_some() {
                MaxPayloadTier::Fallback
            } else {
                MaxPayloadTier::Defaulted
            },
        });
    };
    let floor = min_viable_max_payload_bytes();
    if parsed < floor {
        return Err(OutboxMaxPayloadError::BelowViableFloor {
            raw: raw.unwrap_or_default().to_owned(),
            parsed,
            floor,
            headroom: RELAY_STAMP_HEADROOM_BYTES,
            envelope: floor.saturating_sub(RELAY_STAMP_HEADROOM_BYTES),
        });
    }
    Ok(ResolvedMaxPayload {
        bytes: parsed,
        tier: if parsed < PRACTICAL_MIN_MAX_PAYLOAD_BYTES {
            MaxPayloadTier::ImplausiblySmall
        } else {
            MaxPayloadTier::Configured
        },
    })
}

/// The one fatal tier. The `Display` carries raw value, floor, headroom and
/// envelope so the boot failure is self-diagnosing from the log line alone.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum OutboxMaxPayloadError {
    #[error(
        "{OUTBOX_MAX_PAYLOAD_ENV}={raw:?} ({parsed} bytes) is below the viable floor of \
         {floor} bytes (relay stamp headroom {headroom} + largest content-free envelope \
         {envelope}): every message would be rejected with 400 invalid. Refusing to start. \
         Set it strictly below the broker's max_payload."
    )]
    BelowViableFloor {
        raw: String,
        parsed: usize,
        floor: usize,
        headroom: usize,
        envelope: usize,
    },
}

#[cfg(test)]
mod tests;
