// Socket-lifetime seq de-duplication; cursors use delivery ordinals, not seqs.

// How many recently-seen seqs to remember per room/stream scope. Duplicates
// from NATS at-least-once redelivery arrive close together, so a small window
// is plenty; the cap bounds memory for very chatty rooms.
const SEQ_RECENT_CAP = 256;

// Per-scope event-seq dedup (ROADMAP v3 方向一). The server stamps every
// bus-delivered frame with a per-room/per-stream monotonic `seq`, minted at
// publish time — so an at-least-once redelivery (or a multi-instance replay)
// carries the SAME seq. Dropping a seq we've already applied dedups events
// that have no id of their own (edits, deletes, reactions, typing…).
// Gaps are legal (only dedup + relative order matter), and frames without a
// seq (legacy servers, locally-generated frames, REST backfill) always pass.
export class SeqGate {
  constructor() {
    this.scopes = new Map(); // scope -> { recent:Set<number>, order:number[], high:number }
  }
  /** True when the frame should be applied; false for an already-seen seq. */
  accept(scope, seq) {
    if (!scope || typeof seq !== 'number' || !Number.isFinite(seq)) return true;
    let s = this.scopes.get(scope);
    if (!s) { s = { recent: new Set(), order: [], high: 0 }; this.scopes.set(scope, s); }
    if (s.recent.has(seq)) return false; // duplicate delivery — drop
    s.recent.add(seq);
    s.order.push(seq);
    if (s.order.length > SEQ_RECENT_CAP) s.recent.delete(s.order.shift());
    if (seq > s.high) s.high = seq; // highest-applied, for relative ordering
    return true;
  }
  /** Highest seq applied for a scope (0 when none) — lets callers ignore
   *  events older than something newer they already applied. */
  high(scope) { return this.scopes.get(scope)?.high || 0; }
  /** Undo a just-recorded seq when application handlers rejected its frame. */
  forget(scope, seq) {
    const s = this.scopes.get(scope);
    if (!s || !s.recent.delete(seq)) return;
    s.order = s.order.filter((value) => value !== seq);
    s.high = s.order.length ? Math.max(...s.order) : 0;
    if (!s.order.length) this.scopes.delete(scope);
  }
  reset() { this.scopes.clear(); }
}

// Dedup scope of a server frame: per stream for stream events, per room for
// room events, a shared bucket for anything else that carries a seq.
export function seqScope(msg) {
  if (msg.type === 'stream_event') {
    const sid = msg.event && msg.event.stream_id;
    return sid ? `s:${sid}` : null;
  }
  const rid = msg.room_id || msg.message?.room_id || msg.event?.room_id;
  return rid ? `r:${rid}` : 'g';
}
