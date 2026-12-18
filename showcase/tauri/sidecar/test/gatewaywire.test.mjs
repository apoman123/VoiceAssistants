// Integration tests for the sidecar's gateway wiring: a throwaway node:http server on an
// ephemeral port plays the part of `hermes serve` (dashboard HTML embedding a session token +
// /api/status), and the REAL sidekick gateway region (gatewayStatus, pushGatewayState,
// connectHermesGateway, scheduleGatewayReconnect, bringUpHermesGateway, handleHermesGateway's
// retry/guard branches) plus panel()/panelState() are extracted from sidekick.mjs source and run
// in a vm against it — boot → discovery attach → gatewayState{connected:true} push; a killed
// socket → connected:false + backoff; a foreign dashboard on the port → token_missing copy;
// hermes_missing → the backoff stops and gateway.retry re-attaches (cache dropped, roster
// refreshed, backoff reset); panelState().gateway carries the truth and panel_open's re-push
// delivers it (G1). The WS dial is a stand-in (the fake server does not speak WebSocket; the
// gateway's WebSocketImpl injectable takes it). No real hermes binary, no external network; the
// token fixture is never logged. Run: node test/gatewaywire.test.mjs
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

// ── The fake `hermes serve` ───────────────────────────────────────────────────────────────────
const state = {
  port: null,
  token: 'tok-never-logged', // a fixture, not a credential: never printed, never a real key shape
  foreign: false, // true: the port serves someone else's dashboard (no session token)
  hermesMissing: false, // true: the CLI probe fails (the presence pre-check's verdict)
};
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      state.foreign
        ? '<html><body>some other app owns this port</body></html>'
        : `<html><script>window.__HERMES_SESSION_TOKEN__="${state.token}";window.__HERMES_AUTH_REQUIRED__=false</script></html>`,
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
  if (args[0] === '--version') {
    if (state.hermesMissing) throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    return 'Hermes Agent v0.23.0';
  }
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

const panelStart = src.indexOf('function panel() {');
const panelEnd = src.indexOf('\n}\n', panelStart) + 3;
assert.ok(panelStart >= 0 && panelEnd > panelStart, 'panel() is extractable');
const panelSlice = src.slice(panelStart, panelEnd);

const psStart = src.indexOf('function panelState() {');
const psEnd = src.indexOf('\n}\n', psStart) + 3;
assert.ok(psStart >= 0 && psEnd > psStart, 'panelState() is extractable');
const panelStateSlice = src.slice(psStart, psEnd);

// G1's mechanism pin: the panel_open branch re-pushes through panel(), which sends the full
// state (which now carries gateway).
const poAt = src.indexOf("m.type === 'panel_open'");
assert.ok(poAt >= 0, 'the panel_open branch exists');
assert.ok(
  src.slice(poAt, poAt + 800).includes('panel()'),
  'panel_open re-pushes the state via panel()',
);

const pushes = [];
const calls = { spawned: 0, dropBackends: 0, refreshAgentBackends: 0, refreshHomeHermes: 0 };
const sandbox = {
  // The gateway region's dependencies.
  send: (m) => pushes.push(m),
  logLine: () => {},
  setTimeout,
  clearTimeout,
  config: { hermesProfile: null, agentBackend: null, model: null },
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
      spawnImpl: () => {
        calls.spawned += 1;
        return { on: () => {}, kill: () => {} };
      },
    }),
  hermesCheck: { at: Date.now(), found: true, version: '0.23.0' },
  dropBackends: () => {
    calls.dropBackends += 1;
  },
  refreshAgentBackends: () => {
    calls.refreshAgentBackends += 1;
  },
  // panel()/panelState()'s dependencies: the fields the state push is asserted on are real
  // (gatewayStatus rides the gateway region); everything else is inert.
  panelOpen: false,
  panelTab: null,
  panelQueued: false,
  panelAt: 0,
  setImmediate,
  backendsStale: () => false,
  homeStale: () => false,
  refreshHomeHermes: () => {
    calls.refreshHomeHermes += 1;
  },
  getModel: () => null,
  activity: { doing: () => null },
  backendsSnapshot: () => [],
  hermesInstalled: () => true,
  homeHermes: null,
  MAC: true,
  LINUX: false,
  SNAP_OK: false,
  WAYLAND: false,
  HOTKEYS_OK: false,
  BIND: {},
  busy: false,
  loggingIn: null,
  loginStatus: '',
  PROVIDER_LABELS: {},
  session: null,
  servers: () => [],
  local: { status: new Map() },
  storedKeys: new Set(),
  listFacts: () => [],
  listJobs: () => [],
  jobRow: (x) => x,
  mcp: { status: () => [] },
  listSkills: () => [],
  openCommitments: () => [],
  LOOKS: [['classic', 'Classic']],
  lookName: () => 'Jarvis',
  sizeNow: () => 'medium',
  SIZES: ['small', 'medium', 'large'],
  voiceModeOf: () => 'classic',
  VOICE_ON: () => false,
  VOICE_OK: false,
  tts: () => ({ id: 'local' }),
  hasVoiceKey: () => false,
  geminiVoice: () => null,
  GEMINI_VOICES: [],
  ttsKeys: {},
  FISH_CHOICES: [],
  GEMINI_CHOICES: [],
  studioState: () => null,
  neuttsState: () => null,
  liveVoiceOf: () => null,
  usageToday: { requests: 0, tokens: 0 },
  JOB_KINDS: [],
  parseSpec: () => null,
  routed: null,
  codexState: {},
  codexModels: () => [],
  SUBAGENTS: [],
  activeCrew: () => [],
  crewRunnable: [],
  hybridActive: () => false,
  DELEGATE_MODES: ['ask'],
  SLOTS: ['low'],
  limits: { list: () => [] },
  isQuota: () => false,
  becauseOf: () => '',
  modelName: () => null,
  notchMode: () => 'off',
  notchScreen: null,
  HANDS_OK: false,
  focusBlock: null,
  distractionList: () => [],
  syncInfo: { at: 0, error: null, paused: false },
  login: { supported: false },
  update: {
    available: false,
    installing: false,
    checking: false,
    result: null,
    page: null,
    done: null,
  },
  intro: null,
  lastProblem: null,
  DEFAULT_LOOK: 'default',
};
vm.createContext(sandbox);
vm.runInContext(gatewaySlice, sandbox); // the boot bring-up starts here
vm.runInContext(panelStateSlice, sandbox);
vm.runInContext(panelSlice, sandbox);

const gs = (expr) => vm.runInContext(expr, sandbox);
const gatewayPushes = () => pushes.filter((m) => m.msg?.view === 'gatewayState');

// ── Boot: discovery attach → gatewayState{connected:true, baseUrl, error:null} ────────────────
await waitUntil(() => gatewayPushes().some((m) => m.msg.connected));
const connectedPush = gatewayPushes().find((m) => m.msg.connected);
assert.equal(connectedPush.msg.baseUrl, base, 'the push names the attached server');
assert.equal(connectedPush.msg.error, null);
assert.equal(gs('gatewayStatus.connected'), true);
assert.equal(calls.spawned, 0, 'discovery attached: nothing was spawned');
assert.equal(
  TestWebSocket.last.url.startsWith('ws://127.0.0.1:'),
  true,
  'the dial rides the base URL',
);

// ── A killed socket: connected:false (transient, no typed error) + the backoff arms ───────────
{
  const before = gatewayPushes().length;
  TestWebSocket.last.close();
  await waitUntil(() => gatewayPushes().length > before);
  const closePush = gatewayPushes()[before];
  assert.equal(closePush.msg.connected, false);
  assert.equal(closePush.msg.error, null, 'a dropped connection is transient, not a typed failure');
  assert.equal(gs('gatewayReconnectAttempt'), 1, 'the backoff armed');
  assert.ok(gs('gatewayReconnectTimer') !== null, 'the retry timer is pending');
  gs(
    'clearTimeout(gatewayReconnectTimer); gatewayReconnectTimer = null; gatewayReconnectAttempt = 0;',
  );
}

// ── A foreign dashboard on the port: token_missing, and the copy names the URL ────────────────
{
  state.foreign = true;
  gs('bringUpHermesGateway()');
  await waitUntil(() => gs('gatewayStatus.error?.code') === 'token_missing');
  const err = gs('gatewayStatus.error');
  assert.equal(err.code, 'token_missing');
  assert.ok(err.message.includes(base), 'the copy names the offending origin: ' + err.message);
  assert.ok(err.message.includes("isn't a Hermes server"), err.message);
  const st = gs('panelState()');
  assert.equal(st.gateway.connected, false);
  assert.equal(st.gateway.error.code, 'token_missing', 'panelState().gateway reflects the failure');
  state.foreign = false;
  gs(
    'clearTimeout(gatewayReconnectTimer); gatewayReconnectTimer = null; gatewayReconnectAttempt = 0;',
  );
}

// ── hermes_missing: the backoff stops; the typed guard carries the copy; Retry wakes it ───────
{
  state.hermesMissing = true;
  gs(
    'gatewayReconnectAttempt = 0; clearTimeout(gatewayReconnectTimer); gatewayReconnectTimer = null;',
  );
  gs('bringUpHermesGateway()');
  await waitUntil(() => gs('gatewayStatus.error?.code') === 'hermes_missing');
  assert.equal(gs('gatewayReconnectTimer'), null, 'hermes_missing stops the auto-retry (G3)');
  assert.equal(gs('gatewayReconnectAttempt'), 0, 'and the backoff never arms');

  // The typed not-connected guard carries the recorded failure's copy.
  const down = await gs('handleHermesGateway({ method: "sessions.list", echo: "gwdown" })');
  assert.match(down.msg.error.message, /^gateway not connected: Hermes is not installed/);

  // Retry: presence is back, the stale cache drops, the roster refreshes, the gateway re-attaches.
  state.hermesMissing = false;
  sandbox.hermesCheck = { at: Date.now(), found: false, version: null };
  const before = { drop: calls.dropBackends, refresh: calls.refreshAgentBackends };
  const retry = await gs('handleHermesGateway({ method: "gateway.retry", echo: "gwtretry" })');
  assert.equal(retry.msg.echo, 'gwtretry');
  assert.equal(retry.msg.result.connected, true, 'the retry re-attached');
  assert.equal(retry.msg.result.error, null);
  assert.equal(retry.msg.result.baseUrl, base);
  assert.equal(gs('hermesCheck'), null, 'the retry drops the presence cache');
  assert.equal(gs('gatewayReconnectAttempt'), 0, 'the retry resets the backoff');
  assert.equal(gs('gatewayStatus.connected'), true);
  assert.ok(calls.dropBackends > before.drop, 'the retry drops the backend snapshot');
  assert.ok(calls.refreshAgentBackends > before.refresh, 'the retry refreshes the roster');
  assert.equal(calls.spawned, 0, 'attach is a GET: the retry never spawns');
}

// ── G1: panelState().gateway carries the truth, and panel()'s push delivers it ────────────────
{
  const st = gs('panelState()');
  assert.equal(st.gateway.connected, true);
  assert.equal(st.gateway.baseUrl, base);
  assert.equal(st.gateway.error, null);
  sandbox.panelOpen = true;
  sandbox.panelTab = 'home';
  const before = pushes.length;
  vm.runInContext('panel()', sandbox); // what the panel_open branch runs
  await waitUntil(() => pushes.slice(before).some((m) => m.msg?.kind === 'state'));
  const statePush = pushes.slice(before).find((m) => m.msg?.kind === 'state');
  assert.equal(
    statePush.msg.state.gateway.connected,
    true,
    'the late-opened panel reads the truth',
  );
  assert.equal(statePush.msg.state.gateway.baseUrl, base);
  assert.equal(statePush.msg.state.tab, 'home');
}

// ── Teardown ──────────────────────────────────────────────────────────────────────────────────
gs('clearTimeout(gatewayReconnectTimer); gatewayReconnectTimer = null;');
server.closeAllConnections?.();
await new Promise((r) => server.close(r));

console.log('gatewaywire tests: passed');
