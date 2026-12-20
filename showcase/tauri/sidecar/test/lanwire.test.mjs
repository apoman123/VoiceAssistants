// Mobile parity (Group 2) — LAN prompt hub wiring, gatewaywire pattern: the REAL sidekick
// gateway region (lanPromptHub + connectHermesGateway's forwarders + the boot bring-up) and the
// REAL lanControl call site are extracted from sidekick.mjs source and run in a vm against a
// throwaway node:http fake `hermes serve` (port 0) with a WebSocket stand-in. Covers spec §9
// item 22 — a fake serverRequest for clarify reaches the hub, for sudo it does not, the panel
// pushes deep-equal the pre-hub shapes, and getGateway handed to lanControl returns the live
// instance across a simulated reconnect — plus items 8-9: broadcast sid filtering, the
// allowlist drop (zero listener calls, kind name only in the log), cancel-event forwarding,
// the delivered-entry purge that makes a late respond 404, the 10-minute TTL sweep, and the D1
// restore surface. Offline only: no real hermes binary, no requests to the live gateway
// (9120/9121) or the LAN port (8742); fixtures never resemble credentials. Run: node
// test/lanwire.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import { HermesGateway, ensureHermesServer } from '../hermes-gateway.mjs';

const waitUntil = async (fn, ms = 4000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};
// vm-realm objects fail strict deepEqual on prototype alone — round-trip through JSON first.
const plain = (x) => JSON.parse(JSON.stringify(x));

// ── The fake `hermes serve` ───────────────────────────────────────────────────────────────────
const state = { port: null, token: 'tok-never-logged' }; // a fixture, not a credential
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      `<html><script>window.__HERMES_SESSION_TOKEN__="${state.token}";window.__HERMES_AUTH_REQUIRED__=false</script></html>`,
    );
    return;
  }
  if (u.pathname === '/api/status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ pid: 4242, status: 'ok' }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ detail: 'Not Found' }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
state.port = server.address().port;

// The WS dial stand-in: opens with a deliverable gateway.ready frame and answers the
// capabilities RPCs, so connectHermesGateway settles without any harness polling.
class TestWebSocket {
  static last = null;
  constructor(url) {
    this.url = url;
    this.readyState = 1; // OPEN
    this.sent = [];
    TestWebSocket.last = this;
    queueMicrotask(() => {
      this.onopen && this.onopen();
      this.receive({
        jsonrpc: '2.0',
        method: 'event',
        params: { type: 'gateway.ready', payload: {} },
      });
    });
  }
  send(text) {
    this.sent.push(text);
    const frame = JSON.parse(text);
    if (frame.method === 'client.capabilities')
      queueMicrotask(() => this.receive({ jsonrpc: '2.0', id: frame.id, result: {} }));
  }
  close() {
    this.readyState = 3;
    this.onclose && this.onclose({ code: 1000, reason: 'test close' });
  }
  receive(obj) {
    this.onmessage && this.onmessage({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) });
  }
}

// The fake CLI: `--version` is the presence probe; `serve --status` is discovery.
const fakeRun = async (args) => {
  if (args[0] === '--version') return 'Hermes Agent v0.23.0';
  if (args[0] === 'serve' && args[1] === '--status')
    return `    PID 4242 [serve]: main.py serve --port ${state.port} --host 127.0.0.1`;
  throw new Error('unexpected CLI call: ' + args.join(' '));
};

// ── The vm harness: the real sidekick regions, extracted from source ──────────────────────────
const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');

const gwStart = src.indexOf('let hermesGateway = null;');
const gwEnd = src.indexOf(
  "// Read once, and again later if the keychain couldn't be read yet",
  gwStart,
);
assert.ok(gwStart >= 0 && gwEnd > gwStart, 'the gateway region is where the spec says it is');
const gatewaySlice = src.slice(gwStart, gwEnd);

// The lanControl call site lives OUTSIDE the gateway region — extract it too and run it in the
// same context, so its `getGateway: () => hermesGateway` arrow reads the region's module-level
// binding exactly like the shipped sidekick does.
const lcStart = src.indexOf('const lanCtl = lanControl({');
const lcEnd = src.indexOf('\n});', lcStart);
assert.ok(lcStart >= 0 && lcEnd > lcStart, 'the lanControl call site is extractable');
const lanCtlSlice = src.slice(lcStart, lcEnd + 4);

const pushes = [];
const logCalls = [];
const sandbox = {
  // The gateway region's dependencies.
  send: (m) => pushes.push(m),
  logLine: (kind, data) => logCalls.push({ kind, data }),
  setTimeout,
  clearTimeout,
  config: { hermesProfile: null },
  VERSION: '0.0.0-test',
  HermesGateway: class extends HermesGateway {
    constructor(o) {
      super({ ...o, WebSocketImpl: TestWebSocket });
    }
  },
  ensureHermesServer: (o) =>
    ensureHermesServer({
      ...o,
      env: {},
      runImpl: fakeRun,
      spawnImpl: () => ({ on: () => {}, kill: () => {} }),
    }),
  // The lanControl call site's dependencies: a recorder for the opts, inert values elsewhere.
  DATA_DIR: '/tmp/lanwire-test-data',
  mobileWebDir: null,
  phoneExec: {},
  lanConfig: null,
  console: { error: () => {} },
  lanControl: (opts) => {
    sandbox.lanCtlOpts = opts;
    return {
      status: () => ({}),
      enable: async () => ({}),
      disable: async () => ({}),
      reset: async () => ({}),
      close: async () => ({}),
    };
  },
};
vm.createContext(sandbox);
vm.runInContext(gatewaySlice, sandbox); // the boot bring-up starts here
await waitUntil(() =>
  pushes.some((m) => m.msg?.view === 'gatewayState' && m.msg.connected === true),
);

const gs = (expr) => vm.runInContext(expr, sandbox);
const ws = () => TestWebSocket.last;

// ── §9 items 8-9: the hub itself (pure — no sockets involved) ─────────────────────────────────
{
  const hub = gs('lanPromptHub');
  const seen1 = [];
  const seen2 = [];
  hub.add('rt-1', (f) => seen1.push(f));
  hub.add('rt-2', (f) => seen2.push(f));
  // broadcast reaches ONLY the listener whose sid matches params.session_id …
  assert.equal(hub.broadcast('clarify', { session_id: 'rt-1', questions: [] }, 'srq-1'), 1);
  assert.equal(seen2.length, 0, 'a listener on another session is not reached');
  assert.deepEqual(plain(seen1[0]), {
    t: 'prompt',
    id: 'srq-1',
    method: 'clarify',
    params: { session_id: 'rt-1', questions: [] },
  });
  // … and the frame is recorded as delivered-but-unanswered (the restore route's source).
  assert.equal(hub.has('srq-1'), true);
  assert.equal(hub.entry('srq-1').method, 'clarify');
  hub.forget('srq-1');
  assert.equal(hub.has('srq-1'), false, 'forget() drops the entry (respond-settle bookkeeping)');
  // Two listeners on one sid both hear it; remove() unregisters the exact pair.
  const fnA = (f) => seen2.push(f);
  const fnB = (f) => seen1.push(f);
  hub.add('rt-3', fnA);
  hub.add('rt-3', fnB);
  assert.equal(hub.broadcast('clarify', { session_id: 'rt-3' }, 'srq-3'), 2);
  const fn = (f) => seen1.push(f);
  hub.add('rt-5', fn);
  hub.broadcast('clarify', { session_id: 'rt-5' }, 'srq-5');
  assert.equal(seen1.filter((f) => f.id === 'srq-5').length, 1);
  hub.remove('rt-5', fn);
  hub.broadcast('clarify', { session_id: 'rt-5' }, 'srq-5b');
  assert.equal(seen1.filter((f) => f.id === 'srq-5b').length, 0, 'remove() stops delivery');
  assert.equal(hub.has('srq-5b'), true, 'a removed listener still gets the restore record');
}
{
  // The allowlist: sudo/secret/vault-kind requests are dropped — zero listener calls, zero
  // delivered records, and the drop log carries the KIND NAME only, never params content.
  const hub = gs('lanPromptHub');
  let calls = 0;
  hub.add('rt-1', () => {
    calls += 1;
  });
  const before = logCalls.length;
  assert.equal(
    hub.broadcast('sudo', { session_id: 'rt-1', command: 'fixture-sudo-command' }, 'srq-sudo'),
    0,
  );
  assert.equal(hub.broadcast('secret', { session_id: 'rt-1' }, 'srq-secret'), 0);
  assert.equal(hub.broadcast('vault.get', { session_id: 'rt-1' }, 'srq-vault'), 0);
  assert.equal(calls, 0, 'a dropped kind reaches zero listeners');
  assert.equal(hub.has('srq-sudo'), false, 'a dropped kind is never recorded as delivered');
  assert.equal(hub.has('srq-secret'), false);
  assert.equal(hub.has('srq-vault'), false);
  const logged = JSON.stringify(logCalls.slice(before));
  const drops = logCalls.slice(before).filter((c) => c.kind === 'lan_prompt_dropped');
  assert.deepEqual(
    drops.map((d) => d.data.kind),
    ['sudo', 'secret', 'vault.get'],
    'the drop log names the kind',
  );
  assert.ok(!logged.includes('fixture-sudo-command'), 'the drop log never carries params content');
}
{
  // Cancel-event forwarding + the delivered-entry purge (a late respond 404s on the null gate).
  const hub = gs('lanPromptHub');
  const seen = [];
  hub.add('rt-1', (f) => seen.push(f));
  hub.add('rt-2', (f) => seen.push(f));
  hub.broadcast('clarify', { session_id: 'rt-1' }, 'srq-c');
  hub.broadcast('approval', { session_id: 'rt-1', request_id: 'apr-1' }, 'srq-a');
  // request.cancel: the sid rides the envelope, payload.id is the FRAME id.
  assert.equal(
    hub.broadcastEvent(
      'request.cancel',
      { id: 'srq-c', method: 'clarify', reason: 'timeout' },
      'rt-1',
    ),
    true,
  );
  assert.deepEqual(plain(seen.at(-1)), { t: 'prompt_cancel', id: 'srq-c' });
  assert.equal(hub.has('srq-c'), false, 'the cancelled frame is purged — a late respond 404s');
  assert.equal(hub.entry('srq-c'), null);
  // approval.cancelled: a GLOBAL broadcast — the envelope sid is empty, the real sid is in the
  // payload, and request_ids are approval-queue ids (the delivered frame's params.request_id).
  assert.equal(
    hub.broadcastEvent(
      'approval.cancelled',
      {
        session_id: 'rt-1',
        stored_session_id: 'st-1',
        reason: 'interrupt',
        cancelled_count: 1,
        request_ids: ['apr-1'],
      },
      '',
    ),
    true,
  );
  assert.deepEqual(plain(seen.at(-1)), { t: 'approvals_cancelled', request_ids: ['apr-1'] });
  assert.equal(hub.has('srq-a'), false, 'the cancelled approval is purged — a late respond 404s');
  // A cancel aimed at another session hears nothing from this one's stream …
  const len = seen.length;
  hub.broadcastEvent(
    'request.cancel',
    { id: 'srq-x', method: 'clarify', reason: 'timeout' },
    'rt-2',
  );
  assert.equal(seen.length, len + 1, 'only the addressed session stream is reached');
  // … and other event types never reach a listener at all.
  hub.broadcastEvent('message.delta', { text: 'hi' }, 'rt-1');
  assert.equal(seen.length, len + 1, 'a non-cancel event is ignored by the hub');
  assert.equal(hub.broadcastEvent('message.delta', { text: 'hi' }, 'rt-1'), false);
}
{
  // A throwing listener (a stream whose socket died mid-write) is contained — the hub keeps
  // serving, and the failure is logged as the frame kind only.
  const hub = gs('lanPromptHub');
  hub.add('rt-6', () => {
    throw new Error('dead stream');
  });
  const before = logCalls.length;
  hub.broadcast('clarify', { session_id: 'rt-6' }, 'srq-6'); // must not throw
  const fails = logCalls.slice(before).filter((c) => c.kind === 'lan_prompt_listener_failed');
  assert.equal(fails.length, 1, 'the throwing listener is contained and logged');
  assert.equal(fails[0].data.kind, 'prompt', 'the failure log carries the frame kind only');
}
{
  // The D1 restore surface: frozen wire frames {t:"prompt", id, method, params}, all sessions
  // or one; plus the 10-minute TTL sweep on access.
  const hub = gs('lanPromptHub');
  hub.broadcast('clarify', { session_id: 'rt-9' }, 'srq-r1');
  hub.broadcast('approval', { session_id: 'rt-9', request_id: 'apr-9' }, 'srq-r2');
  hub.broadcast('clarify', { session_id: 'rt-8' }, 'srq-r3');
  const all = plain(hub.deliveredPrompts());
  assert.ok(
    all.some((p) => p.id === 'srq-r1' && p.t === 'prompt' && p.method === 'clarify'),
    'the restore surface carries the frozen wire frames',
  );
  const one = plain(hub.deliveredPrompts('rt-9'));
  assert.deepEqual(
    one.map((p) => p.id).sort(),
    ['srq-r1', 'srq-r2'],
    'the sid filter narrows the restore surface',
  );
  assert.deepEqual(
    Object.keys(one[0]).sort(),
    ['id', 'method', 'params', 't'],
    'a restore entry is exactly the frozen frame shape',
  );
  hub.forget('srq-r3');
  assert.equal(hub.has('srq-r3'), false);
  // TTL: patch the VM realm's clock (the host's stays real) — the sweep runs on access.
  vm.runInContext(
    'globalThis.__t = 1000000; globalThis.__realNow = Date.now; Date.now = () => __t;',
    sandbox,
  );
  try {
    hub.broadcast('clarify', { session_id: 'rt-ttl' }, 'srq-ttl');
    assert.equal(hub.has('srq-ttl'), true);
    sandbox.__t = 1000000 + 9 * 60 * 1000; // 9 min — still live
    assert.equal(hub.has('srq-ttl'), true, 'the entry survives inside the TTL');
    sandbox.__t = 1000000 + 10 * 60 * 1000 + 1; // past the 10-minute TTL
    assert.equal(hub.has('srq-ttl'), false, 'a stale entry is swept on access — respond 404s');
    assert.equal(hub.entry('srq-ttl'), null);
  } finally {
    vm.runInContext('Date.now = __realNow;', sandbox);
  }
}

// ── §9 item 22: the hub wired inside connectHermesGateway (fake WS frames) ────────────────────
{
  const hub = gs('lanPromptHub');
  const seen = [];
  const onFrame = (f) => seen.push(f);
  hub.add('rt-1', onFrame);
  const clarifyParams = {
    session_id: 'rt-1',
    questions: [{ qid: 'q1', question: 'Which?', choices: ['a', 'b'] }],
  };
  // A clarify serverRequest reaches the hub AND the panel, whose push is byte-identical to the
  // pre-hub shape (same keys, same order, no chat stamp while no turn is in flight).
  const pushBefore = pushes.length;
  ws().receive({ jsonrpc: '2.0', id: 'srq-w1', method: 'clarify', params: clarifyParams });
  const reqPushes = pushes.slice(pushBefore).filter((m) => m.msg?.view === 'gatewayRequest');
  assert.equal(reqPushes.length, 1, 'the forwarder pushed exactly once');
  assert.equal(reqPushes[0].type, 'panel');
  const expectedReq = {
    kind: 'agents',
    view: 'gatewayRequest',
    method: 'clarify',
    params: clarifyParams,
    id: 'srq-w1',
  };
  assert.equal(
    JSON.stringify(reqPushes[0].msg),
    JSON.stringify(expectedReq),
    'the gatewayRequest push is unchanged',
  );
  assert.ok(!('chat' in reqPushes[0].msg), 'no chat stamp while chatTurnSid is null');
  assert.deepEqual(plain(seen.at(-1)), {
    t: 'prompt',
    id: 'srq-w1',
    method: 'clarify',
    params: clarifyParams,
  });
  assert.equal(hub.has('srq-w1'), true);
  // A sudo serverRequest still rides to the panel unchanged, but never reaches the hub's wire.
  const sudoParams = { session_id: 'rt-1', command: 'fixture-sudo-command' };
  const logBefore = logCalls.length;
  ws().receive({ jsonrpc: '2.0', id: 'srq-w2', method: 'sudo', params: sudoParams });
  assert.deepEqual(plain(pushes.at(-1).msg), {
    kind: 'agents',
    view: 'gatewayRequest',
    method: 'sudo',
    params: sudoParams,
    id: 'srq-w2',
  });
  assert.equal(seen.length, 1, 'sudo reaches zero hub listeners');
  assert.equal(hub.has('srq-w2'), false);
  const dropLogs = logCalls.slice(logBefore).filter((c) => c.kind === 'lan_prompt_dropped');
  assert.equal(dropLogs.length, 1);
  assert.ok(
    !JSON.stringify(logCalls.slice(logBefore)).includes('fixture-sudo-command'),
    'the drop log carries no params content',
  );
  // Cancellation events ride the same forwarder: the panel push is unchanged, the phone's card
  // is dropped, and the delivered entry is purged (a late respond 404s).
  const cancelPayload = { id: 'srq-w1', method: 'clarify', reason: 'timeout' };
  const evBefore = pushes.length;
  ws().receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'request.cancel', payload: cancelPayload, session_id: 'rt-1' },
  });
  const evPush = pushes.slice(evBefore).find((m) => m.msg?.view === 'gatewayEvent');
  assert.ok(evPush, 'the event forwarder pushed');
  assert.deepEqual(plain(evPush.msg), {
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'request.cancel',
    payload: cancelPayload,
    sessionId: 'rt-1',
  });
  assert.deepEqual(plain(seen.at(-1)), { t: 'prompt_cancel', id: 'srq-w1' });
  assert.equal(hub.has('srq-w1'), false, 'the cancelled frame is purged — a late respond 404s');
  // approval.cancelled in its real global-broadcast shape (envelope sid '', payload sid real).
  ws().receive({
    jsonrpc: '2.0',
    id: 'srq-w3',
    method: 'approval',
    params: {
      session_id: 'rt-1',
      request_id: 'apr-w3',
      command: 'npm test',
      choices: ['once', 'deny'],
    },
  });
  assert.equal(hub.has('srq-w3'), true);
  ws().receive({
    jsonrpc: '2.0',
    method: 'event',
    params: {
      type: 'approval.cancelled',
      payload: {
        session_id: 'rt-1',
        stored_session_id: 'st-1',
        reason: 'interrupt',
        cancelled_count: 1,
        request_ids: ['apr-w3'],
      },
      session_id: '',
    },
  });
  assert.deepEqual(plain(seen.at(-1)), { t: 'approvals_cancelled', request_ids: ['apr-w3'] });
  assert.equal(hub.has('srq-w3'), false, 'the cancelled approval is purged — a late respond 404s');
  // A non-cancel event never reaches the hub.
  const seenLen = seen.length;
  ws().receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'message.delta', payload: { text: 'hi' }, session_id: 'rt-1' },
  });
  assert.equal(seen.length, seenLen, 'a non-cancel event is ignored by the hub');
  hub.remove('rt-1', onFrame);
}

// ── §9 item 22: getGateway handed to lanControl tracks the live instance across a reconnect ──
{
  vm.runInContext(lanCtlSlice, sandbox);
  const opts = sandbox.lanCtlOpts;
  assert.ok(opts, 'the lanControl call site ran');
  assert.equal(opts.lanPromptHub, gs('lanPromptHub'), 'the hub itself is handed to lanControl');
  assert.equal(typeof opts.getGateway, 'function', 'getGateway is a getter, not a snapshot');
  const gw1 = gs('hermesGateway');
  assert.ok(gw1, 'the gateway is live after boot');
  assert.equal(opts.getGateway(), gw1, 'getGateway returns the live instance');
  // Simulated reconnect: the socket dies (the backoff arms), the getter must read the
  // module-level binding — null while down — then the NEW instance after the re-attach.
  TestWebSocket.last.close();
  assert.equal(gs('hermesGateway'), null, 'the close handler dropped the instance');
  assert.equal(opts.getGateway(), null, 'the getter tracks the live binding, not a stale value');
  gs(
    'clearTimeout(gatewayReconnectTimer); gatewayReconnectTimer = null; gatewayReconnectAttempt = 0;',
  );
  gs('bringUpHermesGateway()');
  await waitUntil(() => gs('gatewayStatus.connected') === true && gs('hermesGateway') !== null);
  const gw2 = gs('hermesGateway');
  assert.ok(gw2 && gw2 !== gw1, 'the reconnect installed a NEW gateway instance');
  assert.equal(opts.getGateway(), gw2, 'getGateway returns the NEW live instance');
}

// ── Teardown ──────────────────────────────────────────────────────────────────────────────────
gs('clearTimeout(gatewayReconnectTimer); gatewayReconnectTimer = null;');
server.closeAllConnections?.();
await new Promise((r) => server.close(r));

console.log('lanwire tests: passed');
