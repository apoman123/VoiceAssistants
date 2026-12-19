// Chat-parity (Group B) gateway unit tests: the resume snapshot's open_requests /
// pending_approval / todo_state / status ride through gatewaySessionOpen's live block (B1);
// gatewaySessionActivity grows the todo from the resume it already performs, and a failed
// resume still yields {processes:[], subagents:[], todo:null} (B2, the never-throw rule);
// and gatewayChatTurn hands the runtime session id to an optional onRuntimeSession hook the
// moment the session exists — on both the create and the resume path (B3). Everything is
// injected (a recording gateway + a route-matching fetch): zero requests to any live gateway,
// zero real hermes calls. Fixtures never resemble credentials ('tok-never-logged', sess-1/rt-1,
// 'npm test'). Run: node test/chatparity-gateway.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { gatewayChatTurn, gatewaySessionActivity, gatewaySessionOpen } from '../hermes-gateway.mjs';

const waitUntil = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

// A gateway stand-in: records every send() and answers from a results/errors script; the REST
// row reads ride the injected fetchImpl like every other composite. An EventEmitter so the
// chat-turn tests can emit the turn's events directly.
class FakeGateway extends EventEmitter {
  constructor({ results = {}, errors = {} } = {}) {
    super();
    this.sends = [];
    this.results = results;
    this.errors = errors;
    this.sessionAuthority = false; // the stats surface is another suite's job; stay lean here
    this.profile = null;
    this.baseUrl = 'http://127.0.0.1:9120';
    this.token = 'tok-never-logged'; // a fixture, not a credential: never printed, never a real key shape
    this.fetchToken = async () => this.token;
  }
  send(method, params) {
    this.sends.push({ method, params });
    if (method in this.errors) return Promise.reject(this.errors[method]);
    const r = this.results[method];
    return Promise.resolve(r !== undefined ? r : undefined);
  }
}

// A route-matching fetch stand-in: the first route whose pathname prefix matches answers.
// The messages route must precede the row route — the row path is its prefix.
const routeFetch = (routes) => {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const u = new URL(String(url));
    for (const [prefix, r] of routes) {
      if (!u.pathname.startsWith(prefix)) continue;
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        json: async () => r.body,
        text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
  };
  fn.calls = calls;
  return fn;
};

const openRoutes = (row) => [
  [
    '/api/sessions/sess-1/messages',
    {
      status: 200,
      body: {
        session_id: 'sess-1',
        messages: [{ role: 'user', content: 'hi' }],
        pagination: { limit: 200, offset: 0, order: 'latest', returned: 1 },
      },
    },
  ],
  ['/api/sessions/sess-1', { status: 200, body: row }],
];

// ── B1: the resume snapshot's pending prompts ride through session.open's live block ─────────
{
  const todo = { todos: [{ id: 't1', content: 'ship it', status: 'in_progress' }], revision: 1 };
  const gw = new FakeGateway({
    results: {
      'session.resume': {
        session_id: 'rt-1',
        running: true,
        status: 'streaming',
        todo_state: todo,
        open_requests: [
          {
            id: 'srq-1',
            method: 'clarify',
            params: { session_id: 'rt-1', questions: [{ id: 'q1', text: 'Which?' }] },
          },
          { id: 'srq-2', method: 'approval', params: { session_id: 'rt-1', command: 'npm test' } },
          null, // not an object: dropped
          { method: 'clarify' }, // no id: dropped
          'junk', // not an object: dropped
          { id: 'srq-3', method: 'sudo', params: 'nope' }, // params not an object: normalized to {}
        ],
        pending_approval: { request_id: 'apr-1', command: 'npm test' },
      },
      'process.list': { processes: [{ command: 'npm test', status: 'running' }] },
      'subagent.list': { subagents: [] },
    },
  });
  const r = await gatewaySessionOpen(
    gw,
    { sessionId: 'sess-1', limit: 200 },
    { fetchImpl: routeFetch(openRoutes({ id: 'sess-1', title: 'T' })) },
  );
  assert.equal(r.ok, true);
  assert.equal(r.data.messages.length, 1, 'the transcript still opens from REST');
  const live = r.data.live;
  assert.equal(live.running, true);
  assert.equal(live.status, 'streaming', 'the resume snapshot status seeds the strip');
  assert.deepEqual(live.todoState, todo, 'todoState keeps riding — additive, not replaced');
  assert.deepEqual(
    live.openRequests,
    [
      {
        id: 'srq-1',
        method: 'clarify',
        params: { session_id: 'rt-1', questions: [{ id: 'q1', text: 'Which?' }] },
      },
      { id: 'srq-2', method: 'approval', params: { session_id: 'rt-1', command: 'npm test' } },
      { id: 'srq-3', method: 'sudo', params: {} },
    ],
    'malformed replay entries are dropped; junk params normalize to {}',
  );
  assert.deepEqual(live.pendingApproval, { request_id: 'apr-1', command: 'npm test' });
  assert.deepEqual(live.processes, [{ command: 'npm test', status: 'running' }]);
  assert.deepEqual(live.subagents, []);
  assert.equal(
    gw.sends.filter((s) => s.method === 'session.resume').length,
    1,
    'the passthrough rides the resume sessionLive already performed — no extra call',
  );
}
{
  // A bare resume: the additive keys default instead of poisoning the restore.
  const gw = new FakeGateway({ results: { 'session.resume': { session_id: 'rt-1' } } });
  const r = await gatewaySessionOpen(
    gw,
    { sessionId: 'sess-1' },
    { fetchImpl: routeFetch(openRoutes({ id: 'sess-1' })) },
  );
  assert.equal(r.ok, true);
  const live = r.data.live;
  assert.deepEqual(live.openRequests, [], 'no open_requests reads as an empty list');
  assert.equal(live.pendingApproval, null);
  assert.equal(live.status, null);
  assert.equal(live.todoState, null);
  assert.equal(live.running, false);
}
{
  // A resume that rejects still degrades the whole live block to null — the thread opens.
  const gw = new FakeGateway({ errors: { 'session.resume': new Error('session gone') } });
  const r = await gatewaySessionOpen(
    gw,
    { sessionId: 'sess-1' },
    { fetchImpl: routeFetch(openRoutes({ id: 'sess-1' })) },
  );
  assert.equal(r.ok, true);
  assert.equal(r.data.live, null, 'the live block degrades, not the whole open');
}

// ── B2: activity's todo rides the resume the composite already performs ──────────────────────
{
  const todo = { todos: [{ id: 't1', content: 'ship it', status: 'in_progress' }], revision: 2 };
  const gw = new FakeGateway({
    results: {
      'session.resume': { session_id: 'rt-1', resumed: 'sess-1', todo_state: todo },
      'process.list': { processes: [{ command: 'npm test', status: 'running' }] },
      'subagent.list': { subagents: [{ goal: 'investigate', status: 'running' }] },
    },
  });
  const act = await gatewaySessionActivity(gw, 'sess-1');
  assert.deepEqual(act.todo, todo, 'todo is the same resume todo_state — no extra round-trip');
  assert.deepEqual(act.processes, [{ command: 'npm test', status: 'running' }]);
  assert.equal(act.subagents.length, 1);
  assert.equal(
    gw.sends.filter((s) => s.method === 'session.resume').length,
    1,
    'one resume, not two',
  );
  assert.equal(
    gw.sends.find((s) => s.method === 'process.list').params.session_id,
    'rt-1',
    'the runtime id still rides the queries',
  );
}
{
  // A failed resume (expired, or never ran) still yields the empty shape with todo:null —
  // the never-throw rule: the panel clears its strip instead of seeding a false one.
  const gw = new FakeGateway({ errors: { 'session.resume': new Error('session gone') } });
  const act = await gatewaySessionActivity(gw, 'sess-1');
  assert.deepEqual(act, { processes: [], subagents: [], todo: null });
}
{
  // A healthy resume without a todo list leaves the key off: the {processes, subagents} shape
  // existing consumers deep-compare stays byte-identical (the additive-keys rule).
  const gw = new FakeGateway({ results: { 'session.resume': { session_id: 'rt-1' } } });
  const act = await gatewaySessionActivity(gw, 'sess-1');
  assert.deepEqual(act, { processes: [], subagents: [] });
}

// ── B3: onRuntimeSession fires with the runtime id right after create/resume ──────────────────
{
  // Create path: the hook fires between session.create and the attach RPCs — before anything
  // else runs, so the sidekick can attribute in-flight frames to the turn.
  const order = [];
  const gw = new FakeGateway({
    results: {
      'session.create': { session_id: 'rt-1', stored_session_id: 'st-1' },
      'file.attach': { attached: true, ref_text: '@file:staged/x.txt' },
    },
  });
  const origSend = gw.send.bind(gw);
  gw.send = (method, params) => {
    order.push(method);
    return origSend(method, params);
  };
  const turnP = gatewayChatTurn(gw, {
    text: 'look',
    attachments: [{ kind: 'file', path: '/tmp/x.txt' }],
    onRuntimeSession: () => order.push('hook'),
  });
  await waitUntil(() => order.includes('prompt.submit'));
  assert.deepEqual(
    order,
    ['session.create', 'hook', 'file.attach', 'prompt.submit'],
    'the hook fires right after create, before attachments stage',
  );
  gw.emit('event', 'message.complete', { text: 'done' }, 'rt-1');
  const r = await turnP;
  assert.equal(r.reply, 'done');
  assert.equal(r.sessionId, 'st-1', 'the turn still hands back the persistent id');
}
{
  // Resume path: the hook reports the RUNTIME id, not the listed id the caller holds.
  const gw = new FakeGateway({
    results: { 'session.resume': { session_id: 'rt-2', resumed: 'sess-1' } },
  });
  const seen = [];
  const turnP = gatewayChatTurn(gw, {
    text: 'hi',
    sessionId: 'sess-1',
    onRuntimeSession: (sid) => seen.push(sid),
  });
  await waitUntil(() => seen.length === 1);
  assert.deepEqual(seen, ['rt-2'], 'resume reports the runtime id, not the listed one');
  gw.emit('event', 'message.complete', { text: 'done' }, 'rt-2');
  const r = await turnP;
  assert.equal(r.sessionId, 'sess-1', 'the listed id still rides back');
}

console.log('chatparity-gateway tests: passed');
