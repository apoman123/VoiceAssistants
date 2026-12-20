// The gateway prompt routes over real HTTP on an ephemeral port, with a STUBBED prompt hub (the
// hub itself lives in sidekick.mjs and is tested by the parallel agent's lanwire.test.mjs — the
// hub BEHAVIOR cases (§9 items 8-9) are deliberately not repeated here): the respond validation
// ladder (§4.3 item 10 — the fence-key rejection that mirrors the gateway's extra="forbid"
// discipline, choice/qid validation, the explicit wire-result rebuilds, zero wire calls on every
// rejection), the ack route (item 11 — once per delivered id, silent on failure), and the D1
// restore read (session filtering, the 503 rule, the allowlist regression over the GET).
// Offline only: MockGateway stands in for the gateway; no request ever leaves this process.
// Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startLanServer } from '../lan.mjs';

// ---------- helpers ----------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until fn() is truthy or 5 s pass. */
const waitUntil = async (fn, label = 'condition') => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > 5000) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
};

/** POSTs the stream route and collects its NDJSON frames in the background as they land. */
const openStream = async (port, body) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/hermes/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const state = { res, frames: [], streamEnded: false };
  if (res.status !== 200) return state;
  (async () => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.trim()) state.frames.push(JSON.parse(line));
        }
      }
      if (buffer.trim()) state.frames.push(JSON.parse(buffer));
    } catch {
      /* the server closing under us ends the collection */
    }
    state.streamEnded = true;
  })();
  return state;
};

/** Waits until the collected frames satisfy pred (or the stream ends); asserts on timeout. */
const waitForFrames = async (state, pred, label) => {
  const t0 = Date.now();
  while (!pred(state.frames) && !state.streamEnded) {
    if (Date.now() - t0 > 5000)
      throw new Error(`timeout waiting for ${label}; saw ${JSON.stringify(state.frames)}`);
    await sleep(5);
  }
  assert.ok(pred(state.frames), `${label}; saw ${JSON.stringify(state.frames)}`);
};

/** A gateway stand-in: records sends and respond() calls; an Error result rejects the send. */
class MockGateway extends EventEmitter {
  constructor(results = {}) {
    super();
    this.sends = [];
    this.responds = [];
    this.results = results;
  }
  send(method, params) {
    this.sends.push({ method, params });
    const r = this.results[method];
    if (r instanceof Error) return Promise.reject(r);
    return Promise.resolve(r !== undefined ? r : { status: 'streaming' });
  }
  respond(id, result) {
    this.responds.push({ id, result });
  }
}

/** A stub hub (the sidekick's real hub is the parallel agent's): listeners are observable. */
const makeHub = () => {
  const listeners = [];
  return {
    listeners,
    add: (sid, fn) => listeners.push({ sid, fn }),
    remove: (sid, fn) => {
      const i = listeners.findIndex((l) => l.sid === sid && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    broadcast: (method, params, id) => {
      for (const l of [...listeners]) if (l.sid === params?.session_id) l.fn(method, params, id);
    },
    broadcastEvent: (type, payload, sid) => {
      for (const l of [...listeners]) if (sid == null || l.sid === sid) l.fn(type, payload, sid);
    },
  };
};

const post = (port, pathname, body) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const get = (port, pathname) => fetch(`http://127.0.0.1:${port}${pathname}`);

/**
 * Starts a LAN server with the stub hub + MockGateway, opens a stream turn, and waits until the
 * turn submitted and the prompt listener registered — the state every prompt test starts from.
 */
const setup = async (opts = {}) => {
  const gw = new MockGateway({
    'session.create': { session_id: 'rt-1', stored_session_id: 'sess-1' },
    ...opts.results,
  });
  const hub = makeHub();
  const lan = startLanServer({
    getGateway: opts.noGateway ? () => null : () => gw,
    lanPromptHub: hub,
    hermes: { env: {}, run: async () => '' },
  });
  await lan.ready;
  const port = lan.address().port;
  const stream = await openStream(port, { text: 'hi' });
  await waitUntil(() => gw.sends.some((s) => s.method === 'prompt.submit'), 'the turn to submit');
  await waitUntil(() => hub.listeners.length === 1, 'the prompt listener');
  return { lan, gw, hub, port, stream };
};

const CLARIFY_PARAMS = {
  session_id: 'rt-1',
  questions: [
    { qid: 'q1', question: 'Which one?', choices: ['a', 'b'], multi_select: false },
    { qid: 'q2', question: 'Where?', choices: ['x', 'y'], multi_select: true },
  ],
};

const deliverApproval = (hub, id = 'srq-ap1', params = {}) =>
  hub.broadcast(
    'approval',
    {
      session_id: 'rt-1',
      description: 'Run npm test?',
      command: 'npm test',
      choices: ['once', 'session', 'always', 'deny'],
      ...params,
    },
    id,
  );

const deliverClarify = (hub, id = 'srq-cl1', params = {}) =>
  hub.broadcast('clarify', { ...CLARIFY_PARAMS, ...params }, id);

/** The wire-relevant calls so far (responds + the prompt-surface sends), for zero-wire asserts. */
const wireTail = (gw) =>
  gw.sends.filter((s) => s.method === 'clarify.lock' || s.method === 'approval.received').length;

// ---------- the prompt frame rides the stream (§2.1, delivery side of §4.2) ----------
{
  const { lan, hub, stream } = await setup();
  deliverApproval(hub, 'srq-ap1');
  await waitForFrames(stream, (fs) => fs.some((f) => f.t === 'prompt'), 'the prompt frame');
  const frame = stream.frames.find((f) => f.t === 'prompt');
  assert.equal(frame.id, 'srq-ap1');
  assert.equal(frame.method, 'approval');
  assert.equal(frame.params.command, 'npm test', 'the frame params ride verbatim');
  assert.equal(frame.params.session_id, 'rt-1');
  await lan.close();
}

// ---------- 10. the approval respond ladder ----------
{
  const { lan, gw, hub, port } = await setup();
  deliverApproval(hub, 'srq-ap1');
  const sendsBefore = gw.sends.length;
  // A valid choice: the wire result is exactly {choice} — nothing else rides.
  let res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-ap1',
    result: { choice: 'once' },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(gw.responds, [{ id: 'srq-ap1', result: { choice: 'once' } }]);
  // The delivered entry is consumed: a second respond 404s with zero wire calls.
  res = await post(port, '/api/hermes/chat/prompt', { id: 'srq-ap1', result: { choice: 'once' } });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'not_found');
  assert.equal(gw.responds.length, 1, 'the second respond made no wire call');
  assert.equal(gw.sends.length, sendsBefore);
  await lan.close();
}
{
  // all:true rides as {all:true}; all:false is dropped (only === true adds the key).
  const a = await setup();
  deliverApproval(a.hub, 'srq-all1');
  let res = await post(a.port, '/api/hermes/chat/prompt', {
    id: 'srq-all1',
    result: { choice: 'session', all: true },
  });
  assert.equal(res.status, 200);
  await res.json();
  assert.deepEqual(a.gw.responds, [{ id: 'srq-all1', result: { choice: 'session', all: true } }]);
  deliverApproval(a.hub, 'srq-all2');
  res = await post(a.port, '/api/hermes/chat/prompt', {
    id: 'srq-all2',
    result: { choice: 'deny', all: false },
  });
  assert.equal(res.status, 200);
  await res.json();
  assert.deepEqual(a.gw.responds[1], { id: 'srq-all2', result: { choice: 'deny' } });
  await a.lan.close();
}
{
  // The choice ladder: a bogus choice, a choice outside the frame's offered set, a missing
  // choice, and a non-boolean all — every rejection is a 400 with ZERO wire calls.
  const { lan, gw, hub, port } = await setup();
  const sendsBefore = gw.sends.length;
  deliverApproval(hub, 'srq-x1');
  let res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-x1',
    result: { choice: 'bogus' },
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'invalid_choice');
  // The frame's offered set wins over the canonical one.
  deliverApproval(hub, 'srq-x2', { choices: ['yes', 'no'] });
  res = await post(port, '/api/hermes/chat/prompt', { id: 'srq-x2', result: { choice: 'once' } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'invalid_choice');
  // The rejected attempt consumed nothing: an offered choice still answers 200.
  res = await post(port, '/api/hermes/chat/prompt', { id: 'srq-x2', result: { choice: 'yes' } });
  assert.equal(res.status, 200);
  await res.json();
  assert.deepEqual(gw.responds, [{ id: 'srq-x2', result: { choice: 'yes' } }]);
  // A missing choice and a non-boolean all.
  deliverApproval(hub, 'srq-x3');
  res = await post(port, '/api/hermes/chat/prompt', { id: 'srq-x3', result: {} });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'invalid_choice');
  deliverApproval(hub, 'srq-x4');
  res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-x4',
    result: { choice: 'once', all: 'yes' },
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
  assert.equal(gw.responds.length, 1, 'only the valid choice reached the wire');
  assert.equal(wireTail(gw), 0);
  assert.equal(gw.sends.length, sendsBefore, 'no extra sends for the rejections');
  await lan.close();
}
{
  // THE regression guard that matters most: the canonical-surface fence keys are rejected by
  // name with zero wire calls (the gateway's params models are extra="forbid" — the edge must
  // never be the thing that forwards them), and unknown keys are stripped, never forwarded.
  const { lan, gw, hub, port } = await setup();
  const sendsBefore = gw.sends.length;
  deliverApproval(hub, 'srq-f1');
  let res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-f1',
    result: { choice: 'once', prompt_id: 'p1' },
  });
  assert.equal(res.status, 400);
  let body = await res.json();
  assert.equal(body.error.code, 'bad_request');
  assert.match(body.error.message, /prompt_id/, 'the 400 names the forbidden key');
  deliverApproval(hub, 'srq-f2');
  res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-f2',
    result: { choice: 'once', execution_generation: 2 },
  });
  assert.equal(res.status, 400);
  body = await res.json();
  assert.equal(body.error.code, 'bad_request');
  assert.match(body.error.message, /execution_generation/, 'the 400 names the forbidden key');
  // Unknown keys (reason, value, ...) are stripped: the wire result is rebuilt, never spread.
  deliverApproval(hub, 'srq-f3');
  res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-f3',
    result: { choice: 'always', reason: 'because', value: 42 },
  });
  assert.equal(res.status, 200);
  await res.json();
  assert.deepEqual(gw.responds, [{ id: 'srq-f3', result: { choice: 'always' } }]);
  assert.equal(wireTail(gw), 0, 'no prompt-surface sends: only respond() carried the wire');
  assert.equal(gw.sends.length, sendsBefore, 'zero wire calls rode the fence-key rejections');
  await lan.close();
}

// ---------- 10. the clarify respond ladder ----------
{
  // Valid locks + answers: one clarify.lock RPC per lock (params rebuilt explicitly — a stray
  // prompt_id on a lock never rides), then the frame result {answers, outcome:'submitted'}.
  const { lan, gw, hub, port } = await setup();
  deliverClarify(hub, 'srq-cl1');
  const res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-cl1',
    locks: [{ question_id: 'q1', answer: 'a', prompt_id: 'x' }],
    result: { answers: { q1: 'a', q2: null }, outcome: 'submitted' },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const lock = gw.sends.find((s) => s.method === 'clarify.lock');
  assert.ok(lock, 'clarify.lock recorded');
  assert.deepEqual(
    lock.params,
    { request_id: 'srq-cl1', question_id: 'q1', answer: 'a' },
    'the lock params are rebuilt explicitly — unknown keys stripped',
  );
  assert.deepEqual(gw.responds, [
    { id: 'srq-cl1', result: { answers: { q1: 'a', q2: null }, outcome: 'submitted' } },
  ]);
  await lan.close();
}
{
  // The rejection ladder: unknown qids and bad answers are 400s with ZERO wire calls.
  const { lan, gw, hub, port } = await setup();
  deliverClarify(hub, 'srq-c2');
  const sendsBefore = gw.sends.length;
  let res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-c2',
    locks: [{ question_id: 'qZ', answer: 'a' }],
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'unknown_question');
  res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-c2',
    locks: [{ question_id: 'q1', answer: 42 }],
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'invalid_answer');
  res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-c2',
    locks: [{ question_id: 'q1', answer: 'x'.repeat(4001) }],
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'invalid_answer');
  res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-c2',
    result: { answers: { qZ: 'a' } },
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'unknown_question');
  res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-c2',
    result: { answers: { q1: 42 } },
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'invalid_answer');
  assert.equal(gw.responds.length, 0, 'zero frame results rode the rejections');
  assert.equal(wireTail(gw), 0, 'zero clarify.lock sends rode the rejections');
  assert.equal(gw.sends.length, sendsBefore);
  await lan.close();
}
{
  // A result without answers is cancel-all by gateway contract: the wire result is {}.
  const { lan, gw, hub, port } = await setup();
  deliverClarify(hub, 'srq-c3');
  let res = await post(port, '/api/hermes/chat/prompt', { id: 'srq-c3' });
  assert.equal(res.status, 200);
  await res.json();
  assert.deepEqual(gw.responds[0], { id: 'srq-c3', result: {} });
  deliverClarify(hub, 'srq-c4');
  res = await post(port, '/api/hermes/chat/prompt', { id: 'srq-c4', result: {} });
  assert.equal(res.status, 200);
  await res.json();
  assert.deepEqual(gw.responds[1], { id: 'srq-c4', result: {} });
  await lan.close();
}
{
  // Fire-and-verify: an expired lock is logged, not an error, and a rejecting lock send does
  // not stop the frame result — the batch resolves either way, still 200.
  const a = await setup({ results: { 'clarify.lock': { status: 'expired' } } });
  deliverClarify(a.hub, 'srq-c5');
  let res = await post(a.port, '/api/hermes/chat/prompt', {
    id: 'srq-c5',
    locks: [{ question_id: 'q1', answer: 'a' }],
    result: { answers: { q1: 'a' } },
  });
  assert.equal(res.status, 200);
  await res.json();
  assert.deepEqual(a.gw.responds, [
    { id: 'srq-c5', result: { answers: { q1: 'a' }, outcome: 'submitted' } },
  ]);
  await a.lan.close();
  const b = await setup({ results: { 'clarify.lock': new Error('rpc down') } });
  deliverClarify(b.hub, 'srq-c6');
  res = await post(b.port, '/api/hermes/chat/prompt', {
    id: 'srq-c6',
    locks: [{ question_id: 'q1', answer: 'a' }],
  });
  assert.equal(res.status, 200, 'a rejecting lock send is logged, not surfaced');
  await res.json();
  assert.deepEqual(b.gw.responds, [{ id: 'srq-c6', result: {} }]);
  await b.lan.close();
}
{
  // An unknown or expired id is a 404 with zero wire calls. (The 10-minute TTL sweep feeds the
  // same miss path — an entry older than the TTL is deleted on access and reads as unknown.)
  const { lan, gw, port } = await setup();
  const sendsBefore = gw.sends.length;
  const res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-nope',
    result: { choice: 'once' },
  });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'not_found');
  assert.equal(gw.responds.length, 0);
  assert.equal(gw.sends.length, sendsBefore);
  await lan.close();
}

// ---------- 11. the ack route ----------
{
  const { lan, gw, hub, port } = await setup();
  deliverApproval(hub, 'srq-ack1');
  // A valid body: approval.received rides once with {session_id, request_id}, {ok:true} returns.
  let res = await post(port, '/api/hermes/chat/prompt/ack', {
    session_id: 'rt-1',
    request_id: 'srq-ack1',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const acks = () => gw.sends.filter((s) => s.method === 'approval.received');
  assert.deepEqual(acks(), [
    { method: 'approval.received', params: { session_id: 'rt-1', request_id: 'srq-ack1' } },
  ]);
  // A second ack for the same delivered id does not re-send.
  res = await post(port, '/api/hermes/chat/prompt/ack', {
    session_id: 'rt-1',
    request_id: 'srq-ack1',
  });
  assert.equal(res.status, 200);
  await res.json();
  assert.equal(acks().length, 1, 'the ack is once per delivered id');
  // Validation: control characters, missing fields and oversized ids are 400s, zero sends.
  for (const bad of [
    { session_id: 'a\nb', request_id: 'srq-ack1' },
    { session_id: 'rt-1' },
    { request_id: 'srq-ack1' },
    { session_id: 'rt-1', request_id: 'x'.repeat(201) },
  ]) {
    res = await post(port, '/api/hermes/chat/prompt/ack', bad);
    assert.equal(res.status, 400, `${JSON.stringify(bad)} must be rejected`);
    assert.equal((await res.json()).error.code, 'bad_request');
  }
  assert.equal(acks().length, 1, 'the invalid acks sent nothing');
  await lan.close();
}
{
  // Gateway failure is swallowed (the desktop rule: a reaped session answering not_found is
  // fine), and an ack for a never-delivered id still answers {ok:true} — the route is dumb.
  const { lan, gw, port } = await setup({
    results: { 'approval.received': new Error('not found') },
  });
  const res = await post(port, '/api/hermes/chat/prompt/ack', {
    session_id: 'rt-1',
    request_id: 'srq-unknown-ack',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.ok(
    gw.sends.some((s) => s.method === 'approval.received'),
    'the send was attempted (and its rejection swallowed)',
  );
  await sleep(20); // let the swallowed rejection settle: no unhandled rejection may surface
  await lan.close();
}

// ---------- D1. the restore read: GET /api/hermes/chat/prompts?sessionId= ----------
{
  const { lan, gw, hub, port, stream } = await setup();
  // Deliver a clarify whose params carry the fence keys: the STREAM rides them verbatim (§2.1),
  // the RESTORE route must never emit them (D1).
  deliverClarify(hub, 'srq-r1', { prompt_id: 'p1', execution_generation: 2 });
  await waitForFrames(stream, (fs) => fs.some((f) => f.t === 'prompt'), 'the prompt frame');
  // Mid-turn the entry is known by its runtime session id.
  let body = await (await get(port, '/api/hermes/chat/prompts?sessionId=rt-1')).json();
  assert.deepEqual(
    body.prompts,
    [
      {
        t: 'prompt',
        id: 'srq-r1',
        method: 'clarify',
        params: { session_id: 'rt-1', questions: CLARIFY_PARAMS.questions },
      },
    ],
    'the fence keys are stripped and the frame shape matches the stream',
  );
  // Settle the turn: the listed id is stamped, so the phone's own id finds it too.
  gw.emit('event', 'message.complete', { text: 'done' }, 'rt-1');
  await waitForFrames(stream, (fs) => fs.some((f) => f.t === 'done'), 'the done frame');
  body = await (await get(port, '/api/hermes/chat/prompts?sessionId=sess-1')).json();
  assert.equal(body.prompts.length, 1, 'the listed id finds the delivered entry after settle');
  body = await (await get(port, '/api/hermes/chat/prompts?sessionId=sess-other')).json();
  assert.deepEqual(
    body.prompts,
    [],
    'another session sees nothing — the route is session-filtered',
  );
  // A resolved prompt drops out of the restore.
  const respondRes = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-r1',
    result: { answers: { q1: 'a' } },
  });
  assert.equal(respondRes.status, 200);
  await respondRes.json();
  body = await (await get(port, '/api/hermes/chat/prompts?sessionId=rt-1')).json();
  assert.deepEqual(body.prompts, [], 'answering the prompt consumes the entry');
  await lan.close();
}
{
  // request.cancel purges the delivered id: the stream drops the card, the restore goes empty,
  // and a late respond 404s instead of answering a dead frame (§4.4).
  const { lan, gw, hub, port, stream } = await setup();
  deliverApproval(hub, 'srq-cancel1');
  await waitForFrames(stream, (fs) => fs.some((f) => f.t === 'prompt'), 'the prompt frame');
  hub.broadcastEvent(
    'request.cancel',
    { id: 'srq-cancel1', method: 'approval', reason: 'timeout' },
    'rt-1',
  );
  await waitForFrames(
    stream,
    (fs) => fs.some((f) => f.t === 'prompt_cancel'),
    'the prompt_cancel frame',
  );
  assert.deepEqual(
    stream.frames.find((f) => f.t === 'prompt_cancel'),
    {
      t: 'prompt_cancel',
      id: 'srq-cancel1',
    },
  );
  let body = await (await get(port, '/api/hermes/chat/prompts?sessionId=rt-1')).json();
  assert.deepEqual(body.prompts, [], 'the cancelled id is purged from the restore');
  const res = await post(port, '/api/hermes/chat/prompt', {
    id: 'srq-cancel1',
    result: { choice: 'once' },
  });
  assert.equal(res.status, 404, 'a late respond 404s');
  await res.json();
  assert.equal(gw.responds.length, 0);
  await lan.close();
}
{
  // approval.cancelled purges every listed id in one frame (§4.4).
  const { lan, hub, port, stream } = await setup();
  deliverApproval(hub, 'srq-ac1');
  await waitForFrames(stream, (fs) => fs.some((f) => f.t === 'prompt'), 'the prompt frame');
  hub.broadcastEvent(
    'approval.cancelled',
    { session_id: 'rt-1', reason: 'shutdown', cancelled_count: 1, request_ids: ['srq-ac1'] },
    'rt-1',
  );
  await waitForFrames(
    stream,
    (fs) => fs.some((f) => f.t === 'approvals_cancelled'),
    'the approvals_cancelled frame',
  );
  assert.deepEqual(
    stream.frames.find((f) => f.t === 'approvals_cancelled'),
    {
      t: 'approvals_cancelled',
      request_ids: ['srq-ac1'],
    },
  );
  const body = await (await get(port, '/api/hermes/chat/prompts?sessionId=rt-1')).json();
  assert.deepEqual(body.prompts, []);
  await lan.close();
}
{
  // The route's own discipline: sessionId is required (400), the gateway is required (503),
  // and the allowlist regression covers the GET — POST to the restore path is not a write.
  const { lan, port } = await setup();
  let res = await get(port, '/api/hermes/chat/prompts');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
  res = await get(port, '/api/hermes/chat/prompts?sessionId=');
  assert.equal(res.status, 400);
  await res.json();
  res = await post(port, '/api/hermes/chat/prompts', {});
  assert.equal(res.status, 405, 'the restore read is not a write route');
  assert.equal((await res.json()).error.code, 'method_not_allowed');
  await lan.close();
  // Without a gateway: 503 gateway_unavailable, zero side effects.
  const lonely = startLanServer({ hermes: { env: {}, run: async () => '' } });
  await lonely.ready;
  res = await get(lonely.address().port, '/api/hermes/chat/prompts?sessionId=sess-1');
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error.code, 'gateway_unavailable');
  await lonely.close();
}

console.log('lanprompt tests: passed');
