// Chat-parity (Group B) sidecar tests, gatewaywire pattern: the REAL sidekick gateway region
// (connectHermesGateway's forwarders, chatTurnSid) and the REAL agent_console chatSend branch
// are extracted from sidekick.mjs source and run in a vm against a throwaway node:http fake
// `hermes serve` (port 0) with a WebSocket stand-in — so the chat:true stamp is asserted on
// forwarded serverRequest/gatewayEvent frames while the turn's sid matches, omitted otherwise,
// and unchanged by a null chatTurnSid (B3). The chatSend wiring is asserted behaviorally: the
// onRuntimeSession hook arms chatTurnSid, settling clears only the turn's own sid (an overlapping
// newer turn keeps its stamp), and non-chat views get no hooks. Plus B4: agenthermes.chat with
// attachments and no gateway path (none, or phone mode) refuses with a typed bad_request instead
// of dropping them, while a connected gateway stages them unchanged. Zero requests to any live
// gateway, zero real hermes calls; the token fixture is never logged. Run: node
// test/chatparity-sidecar.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import { chat } from '../agenthermes.mjs';
import { ProviderError } from '../agenterror.mjs';
import { HermesGateway, ensureHermesServer } from '../hermes-gateway.mjs';

const waitUntil = async (fn, ms = 4000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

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
const base = `http://127.0.0.1:${state.port}`;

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

// The agent_console branch of the stdin loop, wrapped as a function so the chatSend wiring
// (onRuntimeSession arming, settle-clearing) can be driven directly. Both markers are unique
// in the source — the branch is the only agent_console handler.
const acMarker = "} else if (m.type === 'agent_console') {";
const hgMarker = "} else if (m.type === 'hermes_gateway') {";
const acStart = src.indexOf(acMarker);
const acEnd = src.indexOf(hgMarker, acStart);
assert.ok(acStart >= 0 && acEnd > acStart, 'the agent_console branch is extractable');
const branchBody = src.slice(acStart + acMarker.length, acEnd);

const pushes = [];
const sandbox = {
  // The gateway region's dependencies.
  send: (m) => pushes.push(m),
  logLine: () => {},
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
  // The agent_console branch's dependencies: inert stubs; handleAgentConsole is swapped per case.
  voiceCaptureTarget: null,
  phoneExec: null,
  gitWorkspace: null,
  speakForConsole: async () => null,
  listenForConsole: async () => null,
  handleAgentConsole: async () => ({ type: 'panel', msg: {} }),
  console: { error: () => {} },
};
vm.createContext(sandbox);
vm.runInContext(gatewaySlice, sandbox); // the boot bring-up starts here
vm.runInContext(`function agentConsoleBranch(m) {${branchBody}\n}`, sandbox);

const gs = (expr) => vm.runInContext(expr, sandbox);
await waitUntil(() =>
  pushes.some((m) => m.msg?.view === 'gatewayState' && m.msg.connected === true),
);
assert.ok(TestWebSocket.last, 'the fake socket dialed');

// ── B3 (forwarders): chat:true rides the in-flight turn's frames, and nothing else ───────────
const gwReqs = () => pushes.filter((m) => m.msg?.view === 'gatewayRequest').map((m) => m.msg);
const gwEvents = () => pushes.filter((m) => m.msg?.view === 'gatewayEvent').map((m) => m.msg);
const ws = () => TestWebSocket.last;

{
  // No turn in flight (chatTurnSid null): the key is simply absent — the frames stay
  // byte-identical to the pre-B3 shape.
  assert.equal(gs('chatTurnSid'), null);
  ws().receive({
    jsonrpc: '2.0',
    id: 'srq-1',
    method: 'clarify',
    params: { session_id: 'rt-1', questions: [] },
  });
  ws().receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'tool.start', payload: {}, session_id: 'rt-1' },
  });
  assert.ok(!('chat' in gwReqs().at(-1)), 'an unstamped request carries no chat key');
  assert.ok(!('chat' in gwEvents().at(-1)), 'an unstamped event carries no chat key');
}
{
  // Armed: the matching turn's frames are stamped; anyone else's are not.
  gs('chatTurnSid = "rt-1"');
  const reqBefore = gwReqs().length;
  const evBefore = gwEvents().length;
  ws().receive({
    jsonrpc: '2.0',
    id: 'srq-2',
    method: 'approval',
    params: { session_id: 'rt-1', request_id: 'apr-1' },
  });
  ws().receive({
    jsonrpc: '2.0',
    id: 'srq-3',
    method: 'clarify',
    params: { session_id: 'rt-2' },
  });
  ws().receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'message.delta', payload: { text: 'hi' }, session_id: 'rt-1' },
  });
  ws().receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'message.delta', payload: { text: 'hi' }, session_id: 'rt-2' },
  });
  ws().receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'status.update', payload: {} }, // no session_id at all
  });
  const [reqMatch, reqOther] = gwReqs().slice(reqBefore);
  assert.equal(reqMatch.chat, true, "the turn's server request is stamped");
  assert.equal(reqMatch.method, 'approval', 'the stamp is additive — the frame rides through');
  assert.equal(reqMatch.id, 'srq-2');
  assert.ok(!('chat' in reqOther), "another session's request is not");
  const [evMatch, evOther, evNoSid] = gwEvents().slice(evBefore);
  assert.equal(evMatch.chat, true, "the turn's event is stamped");
  assert.equal(evMatch.sessionId, 'rt-1');
  assert.ok(!('chat' in evOther), "another session's event is not");
  assert.ok(!('chat' in evNoSid), 'an event without a session id is not');
}
{
  // Disarmed: a null chatTurnSid changes nothing — the key stays absent.
  gs('chatTurnSid = null');
  ws().receive({
    jsonrpc: '2.0',
    id: 'srq-4',
    method: 'clarify',
    params: { session_id: 'rt-1' },
  });
  ws().receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'tool.start', payload: {}, session_id: 'rt-1' },
  });
  assert.ok(!('chat' in gwReqs().at(-1)), 'null chatTurnSid changes nothing');
  assert.ok(!('chat' in gwEvents().at(-1)), 'null chatTurnSid changes nothing');
}

// ── B3 (chatSend wiring): the hook arms, the settle clears, overlap keeps the newer stamp ─────
{
  const turns = [];
  sandbox.handleAgentConsole = (m, opts) => {
    const t = { opts, resolve: null, reject: null };
    turns.push(t);
    return new Promise((resolve, reject) => {
      t.resolve = resolve;
      t.reject = reject;
    });
  };
  gs(`agentConsoleBranch({ type: 'agent_console', view: 'chatSend', provider: 'hermes' })`);
  const opts = turns[0].opts;
  assert.equal(typeof opts.onRuntimeSession, 'function', 'chatSend gets the runtime-session hook');
  assert.equal(typeof opts.onDelta, 'function', 'chatSend still streams deltas');
  assert.equal(opts.gateway, gs('hermesGateway'), 'the branch wires the live gateway');
  opts.onRuntimeSession('rt-9');
  assert.equal(gs('chatTurnSid'), 'rt-9', 'the hook arms chatTurnSid');
  turns[0].resolve({ type: 'panel', msg: { view: 'chatSend' } });
  await waitUntil(() => gs('chatTurnSid') === null);
  assert.equal(gs('chatTurnSid'), null, 'settling clears the turn stamp');

  // Overlapping turns: settling the OLDER one must not clear the NEWER turn's stamp.
  gs(`agentConsoleBranch({ type: 'agent_console', view: 'chatSend' })`);
  gs(`agentConsoleBranch({ type: 'agent_console', view: 'chatSend' })`);
  turns[1].opts.onRuntimeSession('rt-a');
  turns[2].opts.onRuntimeSession('rt-b');
  assert.equal(gs('chatTurnSid'), 'rt-b');
  turns[1].resolve({ type: 'panel', msg: {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    gs('chatTurnSid'),
    'rt-b',
    'settling the older turn keeps the newer stamp — only its own sid clears',
  );
  turns[2].resolve({ type: 'panel', msg: {} });
  await waitUntil(() => gs('chatTurnSid') === null);

  // A rejected turn clears its stamp too.
  gs(`agentConsoleBranch({ type: 'agent_console', view: 'chatSend' })`);
  turns[3].opts.onRuntimeSession('rt-c');
  assert.equal(gs('chatTurnSid'), 'rt-c');
  turns[3].reject(new Error('turn failed'));
  await waitUntil(() => gs('chatTurnSid') === null);
  assert.equal(gs('chatTurnSid'), null, 'a rejected turn clears its stamp as well');

  // Non-chat views get no hooks at all: nothing to arm, nothing to clear.
  turns.length = 0;
  gs(`agentConsoleBranch({ type: 'agent_console', view: 'sessions' })`);
  assert.equal(turns[0].opts.onRuntimeSession, undefined);
  assert.equal(turns[0].opts.onDelta, undefined);
  turns[0].resolve({ type: 'panel', msg: {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(gs('chatTurnSid'), null, 'a non-chat view never touches the stamp');
}

// ── Teardown ──────────────────────────────────────────────────────────────────────────────────
ws().close();
gs('clearTimeout(gatewayReconnectTimer); gatewayReconnectTimer = null;');
server.closeAllConnections?.();
await new Promise((r) => server.close(r));

// ── B4: agenthermes.chat never drops attachments silently ─────────────────────────────────────
{
  // No gateway: the CLI path has no way to stage them — a typed bad_request, and the CLI
  // never runs (the refusal comes first).
  let cliRan = false;
  const run = async () => {
    cliRan = true;
    return 'unused';
  };
  const err = await chat(
    { text: 'look', attachments: [{ kind: 'file', path: 'x.txt' }] },
    { env: {}, run },
  ).catch((e) => e);
  assert.ok(err instanceof ProviderError, 'the refusal is a ProviderError');
  assert.equal(err.code, 'bad_request');
  assert.match(err.message, /gateway/i, 'the copy names the way out: ' + err.message);
  assert.equal(cliRan, false, 'the CLI never runs once the refusal is out');
}
{
  // Phone mode keeps the CLI path by design — the guard fires there too, gateway or not.
  let cliRan = false;
  const run = async () => {
    cliRan = true;
    return 'unused';
  };
  const err = await chat(
    { text: 'look', execMode: 'phone', attachments: [{ kind: 'image', path: 'a.png' }] },
    { env: {}, run, gateway: { fake: true } },
  ).catch((e) => e);
  assert.equal(err.code, 'bad_request');
  assert.equal(cliRan, false);
}
{
  // With a live gateway the attachments reach stageAttachments unchanged: the attach RPCs
  // record the runtime id and path, the @reference line is prepended, and onRuntimeSession
  // rides through to the turn (B3's pass-through leg).
  class RecordingGateway extends EventEmitter {
    constructor(results = {}) {
      super();
      this.sends = [];
      this.results = results;
    }
    send(method, params) {
      this.sends.push({ method, params });
      const r = this.results[method];
      return Promise.resolve(r !== undefined ? r : { status: 'streaming' });
    }
  }
  const gw = new RecordingGateway({
    'session.create': { session_id: 'rt-1', stored_session_id: 'st-1' },
    'file.attach': { attached: true, ref_text: '@file:staged/x.txt' },
  });
  const seen = [];
  const turnP = chat(
    { text: 'look', attachments: [{ kind: 'file', path: '/tmp/x.txt' }] },
    { env: {}, gateway: gw, onRuntimeSession: (sid) => seen.push(sid) },
  );
  await waitUntil(() => gw.sends.some((s) => s.method === 'prompt.submit'));
  assert.deepEqual(seen, ['rt-1'], 'chat passes onRuntimeSession through to the turn');
  const fa = gw.sends.find((s) => s.method === 'file.attach');
  assert.equal(fa.params.session_id, 'rt-1', 'the attach rides the runtime id');
  assert.equal(fa.params.path, '/tmp/x.txt', 'the attachment reaches staging unchanged');
  const sub = gw.sends.find((s) => s.method === 'prompt.submit');
  assert.match(sub.params.text, /@file:staged\/x\.txt/, 'the staged ref line is prepended');
  gw.emit('event', 'message.complete', { text: 'done' }, 'rt-1');
  const r = await turnP;
  assert.equal(r.reply, 'done');
  assert.equal(r.sessionId, 'st-1');
}

console.log('chatparity-sidecar tests: passed');
