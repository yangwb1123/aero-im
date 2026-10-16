//! Existing worker concurrency/budget configuration, separated from the loop.

use std::time::Duration;

/// Tunables for the AI worker, sourced from `AERO__AI__*` env vars.
///
/// Follows the project's `AERO__SECTION__KEY` double-underscore convention:
/// - `AERO__AI__MAX_CONCURRENCY` — max jobs processed in parallel (default 4).
/// - `AERO__AI__MAX_CALLS_PER_WINDOW` — global paid-call ceiling per window (default 120).
/// - `AERO__AI__MAX_CALLS_PER_WINDOW_PER_WS` — per-workspace paid-call ceiling per
///   window (default 120 — same as global, i.e. permissive until tightened).
/// - `AERO__AI__BUDGET_WINDOW_SECS` — rolling window length in seconds (default 60).
#[derive(Debug, Clone, Copy)]
pub struct WorkerConfig {
    /// Maximum number of jobs processed concurrently within one worker process.
    pub max_concurrency: usize,
    /// Global ceiling on paid-API-bearing jobs admitted per [`Self::budget_window`].
    pub max_calls_per_window: u32,
    /// Per-workspace ceiling per window. Bounds any single tenant's share so one
    /// busy/abusive workspace cannot consume the whole global window. A job whose
    /// workspace has hit this is *deferred* to the next window, not dropped.
    pub max_calls_per_window_per_workspace: u32,
    /// Length of the rolling budget window.
    pub budget_window: Duration,
}

impl Default for WorkerConfig {
    fn default() -> Self {
        Self {
            max_concurrency: 4,
            max_calls_per_window: 120,
            max_calls_per_window_per_workspace: 120,
            budget_window: Duration::from_secs(60),
        }
    }
}

impl WorkerConfig {
    /// Load tunables from the environment, falling back to [`Default`] for any
    /// unset or unparseable key. Never fails — a misconfigured value degrades to
    /// the safe default rather than panicking the worker at startup.
    #[must_use]
    pub fn from_env() -> Self {
        let d = Self::default();
        Self {
            max_concurrency: env_parse::<usize>("AERO__AI__MAX_CONCURRENCY")
                .filter(|&n| n >= 1)
                .unwrap_or(d.max_concurrency),
            max_calls_per_window: env_parse::<u32>("AERO__AI__MAX_CALLS_PER_WINDOW")
                .filter(|&n| n >= 1)
                .unwrap_or(d.max_calls_per_window),
            max_calls_per_window_per_workspace: env_parse::<u32>(
                "AERO__AI__MAX_CALLS_PER_WINDOW_PER_WS",
            )
            .filter(|&n| n >= 1)
            .unwrap_or(d.max_calls_per_window_per_workspace),
            budget_window: env_parse::<u64>("AERO__AI__BUDGET_WINDOW_SECS")
                .filter(|&n| n >= 1)
                .map_or(d.budget_window, Duration::from_secs),
        }
    }
}

fn env_parse<T: std::str::FromStr>(key: &str) -> Option<T> {
    std::env::var(key).ok()?.trim().parse().ok()
}
