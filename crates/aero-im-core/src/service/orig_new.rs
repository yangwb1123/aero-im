//! `ImService::new` — split out of `orig.rs` for file-size governance.
//!
//! `orig.rs` sat at 1182 lines against the repo's 1200-line HARD gate
//! (`scripts/file-size-check.sh`), so the constructor moved here verbatim: the
//! `impl ImService {` block in `orig.rs` continues with `with_moderator`, and
//! this file re-opens it to hold only `new`.

use super::orig::ImService;
use crate::moderator::Moderator;
use crate::seq::LocalSeqProvider;
use crate::service::BusSink;
use aero_bus::EventBus;
use aero_common::wire_size::{self, BootAction, ResolvedMaxPayload};
use aero_storage::{
    AiJobRepo, CallRepo, MessageRepo, ParticipantRepo, ReactionRepo, ReceiptRepo, RoomRepo,
};
use std::sync::Arc;

impl ImService {
    /// Construct from any [`EventBus`] implementation. Repositories are passed
    /// in to keep this crate independent of `PgPool`/Redis types.
    ///
    /// Picks a default moderator from `AERO_BLOCKED_WORDS` env at construction
    /// time, or `AllowAllModerator` if unset.
    #[allow(clippy::too_many_arguments)]
    pub fn new<B: EventBus + 'static>(
        rooms: RoomRepo,
        messages: MessageRepo,
        participants: ParticipantRepo,
        receipts: ReceiptRepo,
        reactions: ReactionRepo,
        calls: CallRepo,
        _ai_jobs: AiJobRepo,
        bus: Arc<B>,
    ) -> Self {
        let moderator: Arc<dyn Moderator> = match crate::moderator::KeywordModerator::from_env() {
            Some(m) => Arc::new(m),
            None => Arc::new(crate::moderator::AllowAllModerator),
        };
        let outbox_max_payload = resolve_outbox_max_payload();
        let recall_window = crate::service::messages::recall_window_from_env();
        // Ops signal (security/db review F1): a typo'd AERO_RECALL_WINDOW_SECS
        // silently falls back to the default, and `0` disables the window — log
        // the effective value once so the two states are distinguishable.
        tracing::info!(
            recall_window_secs = recall_window.whole_seconds(),
            recall_window_unlimited = recall_window.is_zero(),
            "AERO_RECALL_WINDOW_SECS effective value (0 = unlimited)"
        );
        Self {
            rooms,
            workspaces: None,
            messages,
            participants,
            receipts,
            reactions,
            calls,
            notifications: None,
            notification_bundles: None,
            pins: None,
            prefs: None,
            user_groups: None,
            message_edits: None,
            keyword_alerts: None,
            thread_subs: None,
            thread_mutes: None,
            deactivations: None,
            totp: None,
            thread_notification_prefs: None,
            workspace_mutes: None,
            block_repo: None,
            auto_mod_rules: None,
            workspace_notif_defaults: None,
            presence: None,
            bus: bus as Arc<dyn BusSink>,
            moderator,
            recall_window,
            spam_guard: None,
            pii_detector: None,
            seq: Arc::new(LocalSeqProvider::new()),
            outbox_max_payload_bytes: outbox_max_payload.bytes,
        }
    }
}

/// Read and log the bus payload budget mirror.
///
/// Boot resolves the same variable through the same pure resolver and `?`s the
/// fatal tier (`crates/aero-server/src/bin/boot/services.rs`), so reaching here
/// with `Err` is impossible in a normally booted process; it degrades to
/// fail-*safe* 1 MiB plus a loud `warn!` rather than panicking in a constructor.
///
/// The one-shot line is the whole contract: there is no runtime log for this
/// value, because it is read exactly once.
pub(crate) fn resolve_outbox_max_payload() -> ResolvedMaxPayload {
    let raw = std::env::var(wire_size::OUTBOX_MAX_PAYLOAD_ENV).ok();
    match wire_size::resolve_outbox_max_payload(raw.as_deref()) {
        Ok(resolved) => {
            match resolved.tier.boot_action() {
                BootAction::Info => tracing::info!(
                    effective_bytes = resolved.bytes,
                    env = wire_size::OUTBOX_MAX_PAYLOAD_ENV,
                    "outbox payload budget (must stay strictly below the broker's \
                     max_payload; relay stamps reserve 1024 bytes)"
                ),
                BootAction::Warn => tracing::warn!(
                    effective_bytes = resolved.bytes,
                    env = wire_size::OUTBOX_MAX_PAYLOAD_ENV,
                    "outbox payload budget is implausibly small; no supported broker \
                     caps this low"
                ),
            }
            resolved
        }
        Err(error) => {
            tracing::warn!(
                %error,
                effective_bytes = wire_size::DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES,
                "outbox payload budget below the viable floor; boot should already have \
                 refused. Falling back to the NATS default"
            );
            ResolvedMaxPayload {
                bytes: wire_size::DEFAULT_OUTBOX_MAX_PAYLOAD_BYTES,
                tier: wire_size::MaxPayloadTier::Fallback,
            }
        }
    }
}

impl ImService {
    /// Test seam: pin the effective bus payload budget.
    ///
    /// Deliberately a *lowering* seam only in production — boot and
    /// [`ImService::new`] both read the same env through the same resolver, so the
    /// only way this value ever differs from the process env is an explicit test
    /// call. It exists so guard-boundary tests need no process-global env mutation
    /// (which is parallel-unsafe).
    #[must_use]
    pub fn with_outbox_max_payload_bytes(mut self, bytes: usize) -> Self {
        self.outbox_max_payload_bytes = bytes;
        self
    }
}
