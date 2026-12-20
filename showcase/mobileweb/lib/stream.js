// Pure chat-stream logic for the LAN NDJSON stream (spec §2.1, §3.5): the chunked
// NDJSON parser, the frame reducer and the dead-stream liveness rule. No DOM, no
// fetch, no timers — every function here is deterministic and unit-testable in the
// house style (tests/stream.test.js). The wire transport lives in lib/api.js
// (chatStream), which feeds these pure pieces.

/**
 * §3.4 liveness budget: no frame of any kind for this long means the stream is
 * dead. The server pings every 15 s while idle (§2.1), so 45 s of silence is
 * three missed pings — the connection is gone even though the turn may still
 * land server-side (the reply arrives in the session transcript either way).
 */
export const DEAD_STREAM_MS = 45_000;

/**
 * The initial stream-reducer state. `now` seeds the liveness clock (the stream
 * open time) so the dead-stream rule works even before the first frame arrives.
 */
export function createStreamState(now = null) {
  return {
    started: false,
    text: '',
    prompts: [],
    terminal: null,
    dead: false,
    lastFrameAt: Number.isFinite(now) ? now : null,
    frameCount: 0,
  };
}

/**
 * PURE: split one buffered chunk of the NDJSON body into frames plus the
 * leftover. Complete '\n'-terminated lines are parsed; a line that is blank,
 * invalid JSON or not a plain object is dropped (the server writes one JSON
 * object per line — §2.1 — so anything else is corrupt and must not sink the
 * stream). `rest` is everything after the last '\n': feed it back, prepended
 * to the next chunk, until it terminates. Never throws.
 */
export function parseNdjsonChunk(buffer) {
  const raw = typeof buffer === 'string' ? buffer : String(buffer ?? '');
  const frames = [];
  const lines = raw.split('\n');
  const rest = lines.pop() ?? '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (value != null && typeof value === 'object' && !Array.isArray(value)) {
      frames.push(value);
    }
  }
  return { frames, rest };
}

/**
 * PURE: fold one parsed frame into the stream state (§3.5). Deltas accumulate
 * append-only in arrival order — backpressure coalescing merges adjacent
 * deltas server-side (§3.3), which changes frame sizes but never the text
 * order. `ping` only proves liveness. `done`/`error` settle the turn as the
 * terminal frame, and everything after a terminal frame is ignored (§2.1:
 * exactly one terminal frame, then the stream ends). Prompt frames track the
 * open clarify/approval cards and the cancel events drop them. `now` (a
 * timestamp) refreshes the liveness clock. The input state is never mutated.
 */
export function reduceStreamEvent(state, frame, now = null) {
  const base = state != null && typeof state === 'object' ? state : createStreamState(now);
  if (frame == null || typeof frame !== 'object') return base;
  const next = {
    ...base,
    prompts: Array.isArray(base.prompts) ? [...base.prompts] : [],
    frameCount: (Number.isFinite(base.frameCount) ? base.frameCount : 0) + 1,
  };
  if (Number.isFinite(now)) next.lastFrameAt = now;
  // A terminal frame settles the turn: later frames are ignored.
  if (base.terminal != null) return next;
  const t = typeof frame.t === 'string' ? frame.t : '';
  if (t === 'start') {
    next.started = true;
  } else if (t === 'delta') {
    if (typeof frame.text === 'string') next.text = (base.text ?? '') + frame.text;
  } else if (t === 'prompt') {
    const id = typeof frame.id === 'string' ? frame.id : '';
    if (id !== '') {
      const entry = {
        id,
        method: typeof frame.method === 'string' ? frame.method : null,
        params: frame.params != null && typeof frame.params === 'object' ? frame.params : {},
      };
      const at = next.prompts.findIndex((p) => p.id === id);
      if (at >= 0) next.prompts[at] = entry;
      else next.prompts.push(entry);
    }
  } else if (t === 'prompt_cancel') {
    const id = typeof frame.id === 'string' ? frame.id : '';
    next.prompts = next.prompts.filter((p) => p.id !== id);
  } else if (t === 'approvals_cancelled') {
    const ids = Array.isArray(frame.request_ids) ? frame.request_ids : [];
    next.prompts = next.prompts.filter((p) => !ids.includes(p.id));
  } else if (t === 'done' || t === 'error') {
    next.terminal = frame;
  }
  // 'ping' and any unknown frame kind: liveness only, no state change.
  return next;
}

/** PURE: mark the stream dead without a terminal frame (the liveness budget ran out). */
export function markStreamDead(state) {
  const base = state != null && typeof state === 'object' ? state : createStreamState();
  return { ...base, dead: true };
}

/**
 * PURE: the §3.4 dead-stream rule — true when no frame of any kind has arrived
 * for `deadMs` (default: the frozen 45 s budget) and no terminal frame settled
 * the turn. A settled stream (done/error) is never "dead"; a state with no
 * liveness clock (lastFrameAt null) gets no verdict.
 */
export function streamIsDead(state, now, { deadMs = DEAD_STREAM_MS } = {}) {
  if (state == null || typeof state !== 'object') return false;
  if (state.terminal != null) return false;
  if (state.dead === true) return true;
  if (!Number.isFinite(state.lastFrameAt) || !Number.isFinite(now)) return false;
  return now - state.lastFrameAt >= deadMs;
}
