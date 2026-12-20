// Tests for lib/stream.js — the pure NDJSON chunk parser, the frame reducer and
// the dead-stream liveness rule (spec §9 item 23). No DOM, no fetch, no timers:
// fixed timestamps only, in the house fixture style (tests/api.test.js:19-56).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEAD_STREAM_MS,
  createStreamState,
  markStreamDead,
  parseNdjsonChunk,
  reduceStreamEvent,
  streamIsDead,
} from '../lib/stream.js';

// ── §2.1 frozen budget ────────────────────────────────────────────────

test('the dead-stream budget is the frozen 45 s', () => {
  assert.equal(DEAD_STREAM_MS, 45000);
});

// ── Chunk-boundary splits & partial-line buffering ────────────────────

test('a delta straddling two chunks reassembles through the rest buffer', () => {
  const first = parseNdjsonChunk('{"t":"start"}\n{"t":"del');
  assert.deepEqual(first.frames, [{ t: 'start' }]);
  assert.equal(first.rest, '{"t":"del'); // the unterminated tail is kept, never parsed

  const second = parseNdjsonChunk(`${first.rest}ta","text":"x"}\n`);
  assert.deepEqual(second.frames, [{ t: 'delta', text: 'x' }]);
  assert.equal(second.rest, ''); // everything after the last \n
});

test('a three-way split keeps every fragment until the line terminates', () => {
  const a = parseNdjsonChunk('{"t":"delta",');
  assert.deepEqual(a.frames, []);
  const b = parseNdjsonChunk(`${a.rest}"text":"abc"}`);
  assert.deepEqual(b.frames, []); // still no newline: nothing may be parsed yet
  const c = parseNdjsonChunk(`${b.rest}\n`);
  assert.deepEqual(c.frames, [{ t: 'delta', text: 'abc' }]);
  assert.equal(c.rest, '');
});

test('multiple complete lines in one chunk parse in order', () => {
  const { frames, rest } = parseNdjsonChunk(
    '{"t":"start"}\n{"t":"delta","text":"a"}\n{"t":"delta","text":"b"}\n',
  );
  assert.deepEqual(frames, [{ t: 'start' }, { t: 'delta', text: 'a' }, { t: 'delta', text: 'b' }]);
  assert.equal(rest, '');
});

test('an empty buffer yields no frames and no rest', () => {
  assert.deepEqual(parseNdjsonChunk(''), { frames: [], rest: '' });
});

test('blank and whitespace-only lines are skipped', () => {
  const { frames } = parseNdjsonChunk('\n   \n\t\n{"t":"ping"}\n');
  assert.deepEqual(frames, [{ t: 'ping' }]);
});

test('a carriage return after the newline does not break parsing', () => {
  const { frames, rest } = parseNdjsonChunk('{"t":"ping"}\r\n{"t":"done"}\r\n');
  assert.deepEqual(frames, [{ t: 'ping' }, { t: 'done' }]);
  assert.equal(rest, '');
});

// ── Invalid-JSON line handling ────────────────────────────────────────

test('an invalid-JSON line is dropped without sinking the stream', () => {
  const { frames, rest } = parseNdjsonChunk('{bad\n{"t":"ping"}\n{"broken":\n');
  assert.deepEqual(frames, [{ t: 'ping' }]);
  assert.equal(rest, ''); // the corrupt line was \n-terminated: consumed and dropped
});

test('valid JSON that is not a plain object is dropped', () => {
  const { frames } = parseNdjsonChunk('42\n"str"\n[1,2]\nnull\ntrue\n{"t":"ping"}\n');
  assert.deepEqual(frames, [{ t: 'ping' }]);
});

test('the parser never throws on garbage input', () => {
  assert.doesNotThrow(() => parseNdjsonChunk(null));
  assert.doesNotThrow(() => parseNdjsonChunk(undefined));
  assert.doesNotThrow(() => parseNdjsonChunk(42));
  assert.doesNotThrow(() => parseNdjsonChunk({}));
  assert.deepEqual(parseNdjsonChunk(null), { frames: [], rest: '' });
});

// ── Ping ignore & liveness ────────────────────────────────────────────

test('a ping changes no state but refreshes the liveness clock', () => {
  let state = createStreamState(0);
  state = reduceStreamEvent(state, { t: 'delta', text: 'a' }, 10);
  const pinged = reduceStreamEvent(state, { t: 'ping' }, 20);
  assert.equal(pinged.text, 'a');
  assert.equal(pinged.terminal, null);
  assert.equal(pinged.dead, false);
  assert.equal(pinged.lastFrameAt, 20); // a ping IS a frame of some kind (§3.4)
  assert.equal(pinged.frameCount, state.frameCount + 1);
});

test('an unknown frame kind changes no state', () => {
  const state = reduceStreamEvent(createStreamState(0), { t: 'delta', text: 'a' }, 5);
  const after = reduceStreamEvent(state, { t: 'future_kind', text: 'x' }, 6);
  assert.equal(after.text, 'a');
  assert.equal(after.terminal, null);
});

// ── Terminal-frame detection ──────────────────────────────────────────

test('done settles the turn as the terminal frame', () => {
  let state = createStreamState(0);
  state = reduceStreamEvent(state, { t: 'delta', text: 'Hel' }, 1);
  state = reduceStreamEvent(state, { t: 'done', reply: 'Hello', sessionId: 's-1' }, 2);
  assert.equal(state.terminal.t, 'done');
  assert.equal(state.terminal.reply, 'Hello');
  assert.equal(state.terminal.sessionId, 's-1');
  assert.equal(state.text, 'Hel'); // deltas accumulated; done carries the full reply
});

test('error settles the turn as the terminal frame', () => {
  const state = reduceStreamEvent(
    createStreamState(0),
    { t: 'error', code: 'internal', message: 'boom' },
    3,
  );
  assert.equal(state.terminal.t, 'error');
  assert.equal(state.terminal.code, 'internal');
  assert.equal(state.terminal.message, 'boom');
});

test('frames after a terminal frame are ignored (§2.1: exactly one terminal)', () => {
  let state = createStreamState(0);
  state = reduceStreamEvent(state, { t: 'done', reply: 'r', sessionId: null }, 1);
  const after = reduceStreamEvent(state, { t: 'delta', text: 'late' }, 2);
  assert.equal(after.text, ''); // the late delta never lands
  assert.equal(after.terminal, state.terminal); // and the terminal frame is not replaced
});

// ── Delta order preservation (coalescing never reorders text) ─────────

test('split deltas accumulate in arrival order', () => {
  let split = createStreamState(0);
  for (const text of ['ab', 'cd', 'ef']) split = reduceStreamEvent(split, { t: 'delta', text }, 1);
  let coalesced = createStreamState(0);
  coalesced = reduceStreamEvent(coalesced, { t: 'delta', text: 'abcdef' }, 1);
  assert.equal(split.text, 'abcdef');
  assert.equal(split.text, coalesced.text); // backpressure coalescing changes frame sizes, never order
});

test('a delta without string text is ignored', () => {
  let state = createStreamState(0);
  state = reduceStreamEvent(state, { t: 'delta' }, 1);
  state = reduceStreamEvent(state, { t: 'delta', text: 42 }, 2);
  assert.equal(state.text, '');
});

test('deltas interleaved with prompt frames keep their text order', () => {
  let state = createStreamState(0);
  state = reduceStreamEvent(state, { t: 'delta', text: 'a' }, 1);
  state = reduceStreamEvent(state, { t: 'prompt', id: 'p1', method: 'approval', params: {} }, 2);
  state = reduceStreamEvent(state, { t: 'delta', text: 'b' }, 3);
  assert.equal(state.text, 'ab');
  assert.deepEqual(
    state.prompts.map((p) => p.id),
    ['p1'],
  );
});

// ── Prompt card tracking ──────────────────────────────────────────────

test('prompt frames open cards; a repeated id replaces, never duplicates', () => {
  let state = createStreamState(0);
  state = reduceStreamEvent(
    state,
    { t: 'prompt', id: 'srq-1', method: 'clarify', params: { questions: [] } },
    1,
  );
  state = reduceStreamEvent(
    state,
    { t: 'prompt', id: 'srq-1', method: 'clarify', params: { questions: ['q'] } },
    2,
  );
  assert.equal(state.prompts.length, 1);
  assert.deepEqual(state.prompts[0].params, { questions: ['q'] });
});

test('a prompt frame without an id is ignored', () => {
  const state = reduceStreamEvent(createStreamState(0), { t: 'prompt', method: 'approval' }, 1);
  assert.deepEqual(state.prompts, []);
});

test('prompt_cancel drops exactly the named card', () => {
  let state = createStreamState(0);
  state = reduceStreamEvent(state, { t: 'prompt', id: 'a', method: 'clarify', params: {} }, 1);
  state = reduceStreamEvent(state, { t: 'prompt', id: 'b', method: 'approval', params: {} }, 2);
  state = reduceStreamEvent(state, { t: 'prompt_cancel', id: 'a' }, 3);
  assert.deepEqual(
    state.prompts.map((p) => p.id),
    ['b'],
  );
});

test('approvals_cancelled drops every listed id', () => {
  let state = createStreamState(0);
  state = reduceStreamEvent(state, { t: 'prompt', id: 'a', method: 'approval', params: {} }, 1);
  state = reduceStreamEvent(state, { t: 'prompt', id: 'b', method: 'approval', params: {} }, 2);
  state = reduceStreamEvent(state, { t: 'approvals_cancelled', request_ids: ['a', 'ghost'] }, 3);
  assert.deepEqual(
    state.prompts.map((p) => p.id),
    ['b'],
  );
});

// ── The dead-stream rule (§3.4/§3.5: 45 s without a frame) ────────────

test('the rule flips exactly at the 45 s boundary', () => {
  const state = createStreamState(1000);
  assert.equal(streamIsDead(state, 45999), false); // 44,999 ms of silence
  assert.equal(streamIsDead(state, 46000), true); // 45,000 ms — the budget ran out
});

test('any frame of any kind resets the budget', () => {
  const state = createStreamState(0);
  const pinged = reduceStreamEvent(state, { t: 'ping' }, 40000);
  assert.equal(streamIsDead(pinged, 84999), false); // 44,999 ms after the ping
  assert.equal(streamIsDead(pinged, 85000), true);
});

test('a settled stream is never dead', () => {
  const done = reduceStreamEvent(
    createStreamState(0),
    { t: 'done', reply: 'r', sessionId: null },
    0,
  );
  assert.equal(streamIsDead(done, 10 ** 9), false);
});

test('a marked-dead stream stays dead regardless of the clock', () => {
  assert.equal(streamIsDead(markStreamDead(createStreamState(0)), 0), true);
});

test('no liveness clock yields no verdict', () => {
  assert.equal(streamIsDead(createStreamState(), 10 ** 9), false);
  assert.equal(streamIsDead(createStreamState(null), Number.NaN), false);
});

test('the budget is overridable for tests', () => {
  const state = createStreamState(0);
  assert.equal(streamIsDead(state, 100, { deadMs: 50 }), true);
  assert.equal(streamIsDead(state, 40, { deadMs: 50 }), false); // 40 ms of silence: alive
});

test('markStreamDead keeps the accumulated text and terminal', () => {
  let state = createStreamState(0);
  state = reduceStreamEvent(state, { t: 'delta', text: 'partial' }, 1);
  const dead = markStreamDead(state);
  assert.equal(dead.dead, true);
  assert.equal(dead.text, 'partial');
  assert.equal(dead.terminal, null);
  assert.equal(state.dead, false); // the input was not mutated
});

// ── Purity ────────────────────────────────────────────────────────────

test('createStreamState seeds the liveness clock only from a finite now', () => {
  assert.equal(createStreamState(123).lastFrameAt, 123);
  assert.equal(createStreamState().lastFrameAt, null);
  assert.equal(createStreamState('nope').lastFrameAt, null);
});

test('reduceStreamEvent never mutates the input state', () => {
  const before = createStreamState(0);
  reduceStreamEvent(before, { t: 'delta', text: 'x' }, 1);
  assert.equal(before.text, '');
  assert.deepEqual(before.prompts, []);
  assert.equal(before.frameCount, 0);
  assert.equal(before.lastFrameAt, 0); // the seed survives; only the copy moves
});

test('reduceStreamEvent tolerates a null state and a null frame', () => {
  const fromNull = reduceStreamEvent(null, { t: 'start' }, 5);
  assert.equal(fromNull.started, true);
  const state = createStreamState(0);
  assert.equal(reduceStreamEvent(state, null, 1), state);
  assert.equal(reduceStreamEvent(state, 'nope', 1), state);
});
