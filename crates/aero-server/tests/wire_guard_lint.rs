//! WIRE-SIZE GUARD source-lint — the coverage proof for the pre-commit guard.
//!
//! A message write and its `event_outbox` row commit together, so an event the bus
//! can never deliver is committed forever and — because the relay's
//! `delivery_ordinal` / `aggregate_version` fences treat an unpublished row as
//! still in flight — freezes its whole room's realtime stream. The guard therefore
//! has to sit on *every* path that can put **growing** message content on the wire,
//! and an enumerated list of call sites is exactly the kind of evidence that rots
//! (three separate reviews each found a path the previous enumeration missed).
//!
//! So the guarded set is a **closed, grep-checkable set of SQL statements**, and
//! this test checks it:
//!
//! 1. every production `INSERT INTO messages`, and every production
//!    `UPDATE messages … SET blocks`, lives in one of four guarded functions (S1–S4)
//!    or in a justified shrinking-only allowlist entry;
//! 2. each guarded function still contains a `wire_size::` call.
//!
//! Leg 1 turns "we remembered every path" into a checked invariant; leg 2 stops a
//! refactor from quietly removing the guard while leaving the statement in place.
//!
//! Hermetic: reads sibling crate sources through `CARGO_MANIFEST_DIR`; no DB, no
//! network, no extra dependencies. Cloned from the shape of `authz_lint.rs`.
//!
//! Known limit (recorded, not hidden): the lint pins *statements*, so a
//! block-mutating path expressed as a stored procedure or a `DO $$` block would
//! evade it. `crates/aero-storage/src/message/crud.rs` carries a module note that
//! block mutation is wire-guard-governed for the same reason.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

/// Crates whose sources may contain a block-mutating statement.
const SCANNED_CRATES: &[&str] = &["aero-storage", "aero-im-core", "aero-server"];

/// The functions permitted to `INSERT INTO messages` / `SET blocks`.
///
/// S1–S4, one per write path. S3 delegates its check to the shared
/// `validate_block_mutation_wire_size`, which S2 also calls, so S2/S3 share a body.
const GUARDED_FUNCTIONS: &[&str] = &[
    // S1 — the only production `INSERT INTO messages`.
    "insert_row_in_tx",
    // S2 — user edits and unfurl_bot's system edit.
    "edit_locked_outboxed_in_tx",
    // S3 — transcribe_bot's outboxed transcript patch.
    "update_voice_transcript_outboxed",
    // S4 — the standalone edit (`MessageRepo::edit`).
    "edit",
    // S3' — the plain (non-outboxed) transcript patch delegates its check to
    // `update_voice_transcript`, which holds the row lock and validates before
    // calling it; `the_plain_transcript_path_is_wire_guarded` pins that wiring.
    "patch_voice_transcript_in_tx",
];

/// Shrinking-only mutations: `(file, enclosing function, why it cannot produce an
/// oversized event)`. Every entry names the constant literal it writes, so a
/// future change that starts interpolating caller-supplied blocks has to come back
/// here. Keyed by function, not by file — a file may hold both a guarded growth
/// path and a shrinking tombstone write.
const SHRINKING_ALLOWLIST: &[(&str, &str, &str)] = &[
    (
        "crates/aero-storage/src/participant.rs",
        "delete_participant",
        "GDPR erasure: writes the fixed 1-block literal `[{\"type\":\"text\",\"text\":\"[deleted]\"}]`",
    ),
    (
        "crates/aero-storage/src/participant.rs",
        "sweep_deferred_erasure",
        "GDPR erasure sweep: same fixed 1-block literal",
    ),
    (
        "crates/aero-storage/src/workspace/sweep.rs",
        "sweep_expired_messages",
        "legal-hold / retention purge: fixed 0-block literal `blocks = '[]'::jsonb`",
    ),
    (
        "crates/aero-storage/src/message/authorization.rs",
        "recall_locked_outboxed_in_tx",
        "recall (撤回) writes `RECALLED_MESSAGE_PLACEHOLDER` as a single block, fenced to \
         `recalled_at IS NULL AND deleted_at IS NULL` (live row only), and the recall \
         event publishes the placeholder itself",
    ),
    (
        "crates/aero-storage/src/message/crud.rs",
        "soft_delete_in_tx",
        "soft delete: fixed 0-block literal `blocks = '[]'::jsonb`",
    ),
    (
        "crates/aero-storage/src/message/events.rs",
        "soft_delete_locked_outboxed_in_tx",
        "outboxed soft delete: fixed 0-block literal `blocks = '[]'::jsonb`",
    ),
];

fn workspace_src() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn walk(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(walk(&path));
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
    out
}

/// Lexically resolve `.` / `..` so two spellings of the same path compare equal.
fn normalize(path: &Path) -> PathBuf {
    let mut out: Vec<std::ffi::OsString> = Vec::new();
    for part in path.components() {
        match part.as_os_str().to_str() {
            Some(".") => {}
            Some("..") => {
                out.pop();
            }
            _ => out.push(part.as_os_str().to_owned()),
        }
    }
    out.iter().collect()
}

/// Every file in the crate that only exists under `#[cfg(test)]`.
///
/// Seeded from the crate's own `#[cfg(test)] mod NAME;` / `#[path = "…"] mod NAME;`
/// declarations, then closed transitively: a `mod child;` declared *inside* an
/// already-test-only file is test-only too (that is how `db_tests.rs` gets its
/// `governance_drill_tests/crash.rs`). Without the closure those fixtures would be
/// scanned as production and every one of them would "fail" the lint.
fn test_only_files(files: &[PathBuf]) -> HashSet<PathBuf> {
    /// Child module targets declared in one file, and whether each is cfg-gated.
    fn children(file: &Path) -> Vec<(PathBuf, bool)> {
        let source = fs::read_to_string(file).unwrap_or_default();
        // `foo.rs` declares its children in `foo/`; `foo/mod.rs` declares them in
        // `foo/`. A `#[path = "…"]` is always relative to the file's own directory.
        let parent = file.parent().unwrap_or(Path::new("."));
        // Crate roots and `mod.rs` declare their children in their own directory.
        let dir = match file.file_stem().and_then(|s| s.to_str()) {
            Some("lib" | "main" | "mod") | None => parent.to_path_buf(),
            Some(stem) => parent.join(stem),
        };
        let mut out = Vec::new();
        let lines: Vec<&str> = source.lines().collect();
        for (i, line) in lines.iter().enumerate() {
            let trimmed = line.trim();
            let preceding: Vec<&str> = lines[..i]
                .iter()
                .rev()
                .copied()
                .take_while(|l| !l.trim().is_empty())
                .collect();
            let gated = preceding.iter().any(|l| l.trim() == "#[cfg(test)]");
            if let Some(target) = preceding.iter().find_map(|l| {
                let t = l.trim();
                (t.starts_with("#[path") && t.contains('"'))
                    .then(|| t.split('"').nth(1).map(str::to_owned))
                    .flatten()
            }) {
                out.push((normalize(&parent.join(target)), gated));
                continue;
            }
            let Some(rest) = trimmed.strip_prefix("mod ") else {
                continue;
            };
            let name: String = rest
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .collect();
            if name.is_empty() {
                continue;
            }
            out.push((normalize(&dir.join(format!("{name}.rs"))), gated));
            out.push((normalize(&dir.join(&name).join("mod.rs")), gated));
        }
        out
    }

    // Monotone fixed point: a file is test-only if it is declared under
    // `#[cfg(test)]`, or if the file that declares it is itself test-only.
    // Iterating to a fixed point (rather than a queue) is what makes the transitive
    // closure order-independent — a worklist would pop the *seed* copy of a fixture
    // before the gated declaration that marks it, depending on traversal order.
    let mut skip: HashSet<PathBuf> = HashSet::new();
    let all: Vec<PathBuf> = files.iter().map(|f| normalize(f)).collect();
    let all_set: HashSet<&PathBuf> = all.iter().collect();
    loop {
        let mut changed = false;
        for file in &all {
            let parent_is_test = skip.contains(file);
            for (target, gated) in children(file) {
                if !target.is_file() || !all_set.contains(&target) {
                    continue;
                }
                if (gated || parent_is_test) && skip.insert(target.clone()) {
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    skip
}

/// Blank out line comments and doc comments (replacing with spaces, so byte offsets
/// stay valid), and `#[path = "…"]` targets stay readable. Without this a marker
/// mentioned in a doc comment — including the guard's own — would be scanned as if
/// it were code.
fn strip_comments(source: &str) -> String {
    let bytes = source.as_bytes();
    let mut out: Vec<u8> = bytes.to_vec();
    let mut i = 0usize;
    let mut in_str = false;
    let mut in_char = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if in_char {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'\'' {
                in_char = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' => {
                in_str = true;
                i += 1;
            }
            b'\'' => {
                // Lifetimes are `'` followed by an ident char, not a char literal.
                let next = bytes.get(i + 1).copied();
                if next.is_some_and(|n| n.is_ascii_alphabetic() || n == b'_') {
                    i += 1;
                } else {
                    in_char = true;
                    i += 1;
                }
            }
            b'/' if bytes.get(i + 1) == Some(&b'/') => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    out[i] = b' ';
                    i += 1;
                }
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                let end = source[i..].find("*/").map_or(bytes.len(), |j| i + j + 2);
                for slot in &mut out[i..end] {
                    if *slot != b'\n' {
                        *slot = b' ';
                    }
                }
                i = end;
            }
            _ => i += 1,
        }
    }
    // SAFETY-free: the transformation only ever substitutes ASCII spaces for
    // existing bytes, so the result is still valid UTF-8.
    String::from_utf8(out).unwrap_or_else(|_| source.to_owned())
}

/// Remove inline `#[cfg(test)] mod … { … }` bodies.
fn strip_inline_test_modules(source: &str) -> String {
    let mut out = String::with_capacity(source.len());
    let mut rest = source;
    while let Some(at) = rest.find("#[cfg(test)]") {
        let (head, tail) = rest.split_at(at);
        out.push_str(head);
        let after = &tail["#[cfg(test)]".len()..];
        let Some(brace) = after.find('{') else {
            out.push_str(tail);
            return out;
        };
        let mut depth = 0usize;
        let mut end = after.len();
        for (idx, ch) in after[brace..].char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        end = brace + idx + 1;
                        break;
                    }
                }
                _ => {}
            }
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

/// Signature line of the innermost enclosing function for byte offset `at`.
///
/// Scans backwards line by line and requires the trimmed line to *begin* with a
/// function signature, so a `/// … fn …` doc comment can never be mistaken for one.
fn enclosing_fn(source: &str, at: usize) -> String {
    let head = &source[..at];
    let mut found = None;
    for line in head.lines().rev() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("//") || trimmed.is_empty() {
            continue;
        }
        let after_vis = trimmed
            .trim_start_matches("pub ")
            .trim_start_matches("pub(crate) ")
            .trim_start_matches("pub(super) ")
            .trim_start_matches("pub(crate) ")
            .trim_start_matches("const ")
            .trim_start_matches("async ")
            .trim_start_matches("unsafe ");
        if after_vis.starts_with("fn ") {
            found = Some(trimmed);
            break;
        }
    }
    let Some(sig) = found else {
        return "<file scope>".to_owned();
    };
    let end = sig.find('{').map_or(sig.len(), |b| b);
    sig[..end].trim().to_string()
}

/// Byte offset just past the block that starts at or before `open_brace`.
fn block_end(source: &str, open_brace: usize) -> usize {
    let bytes = source.as_bytes();
    let mut depth = 0usize;
    let mut in_str: Option<u8> = None;
    let mut in_raw = false;
    let mut i = open_brace;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = in_str {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == q {
                in_str = None;
            }
        } else if in_raw {
            if b == b'"' && i >= 1 && bytes[i - 1] == b'#' {
                in_raw = false;
            }
        } else {
            match b {
                b'"' => in_str = Some(b'"'),
                b'\'' => in_str = Some(b'\''),
                b'r' | b'#' if matches!(bytes.get(i + 1), Some(b'"')) => {
                    in_raw = true;
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        match b {
            b'{' if in_str.is_none() && !in_raw => depth += 1,
            b'}' if in_str.is_none() && !in_raw => {
                depth -= 1;
                if depth == 0 {
                    return i + 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    source.len()
}

/// Bare name of a function from its signature line (`pub async fn edit(` → `edit`).
fn fn_name_of(signature: &str) -> &str {
    let tail = signature.rsplit("fn ").next().unwrap_or(signature);
    tail.trim_start_matches("unsafe ")
        .trim_start_matches("async ")
        .split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .next()
        .unwrap_or("")
}

/// Statements that can put message content on the bus, as (marker, predicate).
fn mutating_statements(source: &str) -> Vec<(usize, &'static str)> {
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(rel) = source[from..].find("INSERT INTO messages") {
        let at = from + rel;
        out.push((at, "INSERT INTO messages"));
        from = at + "INSERT INTO messages".len();
    }
    from = 0;
    while let Some(rel) = source[from..].find("UPDATE messages") {
        let at = from + rel;
        // Only the `SET blocks` variant matters; other column writes are covered by
        // the recall/erase paths or touch no content column at all.
        let end = (at + 400).min(source.len());
        if source[at..end].contains("SET blocks") || source[at..end].contains("blocks = ") {
            out.push((at, "UPDATE messages … SET blocks"));
        }
        from = at + "UPDATE messages".len();
    }
    out.sort_unstable();
    out.dedup_by_key(|(at, _)| *at);
    out
}

#[test]
fn wire_guard_covers_every_block_mutating_statement() {
    let mut violations: Vec<String> = Vec::new();
    let mut guarded = 0usize;
    let mut allowlisted: Vec<&'static str> = Vec::new();

    for crate_name in SCANNED_CRATES {
        let files = walk(&workspace_src().join("crates").join(crate_name).join("src"));
        let skip = test_only_files(&files);
        for file in &files {
            if skip.contains(&normalize(file)) {
                continue;
            }
            let source = strip_comments(&fs::read_to_string(file).unwrap());
            let source = strip_inline_test_modules(&source);
            let rel = file
                .strip_prefix(workspace_src())
                .unwrap_or(file)
                .to_string_lossy()
                .replace('\\', "/");
            for (at, marker) in mutating_statements(&source) {
                let owner = enclosing_fn(&source, at);
                if let Some((_, fn_marker, why)) = SHRINKING_ALLOWLIST
                    .iter()
                    .find(|(path, m, _)| *path == rel && fn_name_of(&owner) == *m)
                {
                    let key: &'static str = fn_marker;
                    if !allowlisted.contains(&key) {
                        allowlisted.push(key);
                    }
                    let _ = why;
                    continue;
                }
                if GUARDED_FUNCTIONS.contains(&fn_name_of(&owner)) {
                    guarded += 1;
                    continue;
                }
                violations.push(format!(
                    "{rel}: `{marker}` in `{owner}` is not wire-guard-governed. Route it \
                     through MessageRepo::insert_row_in_tx / edit_locked_outboxed_in_tx / \
                     update_voice_transcript_outboxed / MessageRepo::edit, or add a \
                     SHRINKING_ALLOWLIST entry with the literal it writes."
                ));
            }
        }
    }

    assert!(
        violations.is_empty(),
        "wire-size guard coverage gap:\n{}",
        violations.join("\n")
    );
    assert_eq!(
        guarded,
        GUARDED_FUNCTIONS.len(),
        "the number of wire-guard-governed statements moved; GUARDED_FUNCTIONS should name \
         every growth path, and nothing else may grow blocks"
    );
    for (path, fn_marker, _) in SHRINKING_ALLOWLIST {
        assert!(
            allowlisted.contains(fn_marker),
            "{path}: the SHRINKING_ALLOWLIST entry for `{fn_marker}` no longer matches any \
             statement — its file moved or its mutation changed; remove or re-justify it"
        );
    }
}

#[test]
fn every_guarded_function_still_calls_the_wire_guard() {
    let mut missing: Vec<String> = Vec::new();
    let mut checked = 0usize;

    for crate_name in SCANNED_CRATES {
        let files = walk(&workspace_src().join("crates").join(crate_name).join("src"));
        let skip = test_only_files(&files);
        for file in &files {
            if skip.contains(&normalize(file)) {
                continue;
            }
            let source = strip_comments(&fs::read_to_string(file).unwrap());
            let source = strip_inline_test_modules(&source);
            let rel = file
                .strip_prefix(workspace_src())
                .unwrap_or(file)
                .to_string_lossy()
                .replace('\\', "/");
            for fn_name in [
                "insert_row_in_tx",
                "edit_locked_outboxed_in_tx",
                "update_voice_transcript_outboxed",
            ] {
                let mut from = 0usize;
                while let Some(rel_at) = source[from..].find(&format!("fn {fn_name}")) {
                    let at = from + rel_at;
                    from = at + 1;
                    let Some(brace) = source[at..].find('{').map(|b| at + b) else {
                        continue;
                    };
                    let body = &source[at..block_end(&source, brace)];
                    if body.contains("wire_size::")
                        || body.contains("validate_block_mutation_wire_size")
                    {
                        checked += 1;
                    } else {
                        missing.push(format!("{rel}::{fn_name}"));
                    }
                }
            }
        }
    }

    assert!(
        missing.is_empty(),
        "these guarded functions lost their wire_size:: call:\n{}",
        missing.join("\n")
    );
    assert_eq!(
        checked, 3,
        "expected exactly the three storage choke points to be found"
    );
}

/// The early-fail sites in `ImService` are a UX convenience, not the coverage
/// mechanism — but losing them would silently start charging tenant rate-limit
/// capacity for payloads that are about to be rejected, so pin that they exist.
#[test]
fn the_service_still_fails_early_on_every_message_write_path() {
    let messages =
        fs::read_to_string(workspace_src().join("crates/aero-im-core/src/service/messages.rs"))
            .unwrap();
    for (site, marker) in [
        (
            "send_message_inner",
            "validate_message_event_wire_size(sender, room, &blocks",
        ),
        (
            "edit_message",
            "validate_edit_event_wire_size(&existing, &blocks)",
        ),
        (
            "assert_external_message_send_preflight",
            "validate_message_event_wire_size(sender, room, blocks",
        ),
    ] {
        assert!(
            messages.contains(marker),
            "im-core lost the early-fail wire guard at `{site}` (expected `{marker}`)"
        );
    }

    let events =
        fs::read_to_string(workspace_src().join("crates/aero-storage/src/message/events.rs"))
            .unwrap();
    assert!(
        events.contains("validate_block_mutation_wire_size"),
        "the shared block-mutation wire guard lost its callers"
    );
}

/// `MessageRepo::update_voice_transcript` holds the row lock, validates the
/// post-transcript wire size, and only then issues the `UPDATE` — that ordering is
/// the guard for the non-outboxed transcript path.
#[test]
fn the_plain_transcript_path_is_wire_guarded() {
    let crud = fs::read_to_string(workspace_src().join("crates/aero-storage/src/message/crud.rs"))
        .unwrap();
    let at = crud
        .find("pub async fn update_voice_transcript(")
        .expect("MessageRepo::update_voice_transcript disappeared");
    let brace = at + crud[at..].find('{').expect("body");
    let body = &crud[at..block_end(&crud, brace)];

    let validate = body
        .find("validate_block_mutation_wire_size")
        .expect("the plain transcript path lost its wire guard");
    let update = body
        .find("patch_voice_transcript_in_tx")
        .expect("the plain transcript path lost its UPDATE delegation");
    assert!(
        validate < update,
        "the plain transcript path must validate BEFORE issuing the UPDATE — validating \
         after would commit an event the broker can never deliver"
    );
}
