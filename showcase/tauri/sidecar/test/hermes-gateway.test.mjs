// Unit tests for hermes-gateway.mjs — the WS gateway client + the dedicated-server lifecycle.
// Everything is injected (FakeWebSocket / fake fetch / fake spawn / fake run) so the suite never
// touches the real hermes binary or network; run.mjs also gives each file a fake HOME.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  HermesGateway,
  gatewayChatTurn,
  gatewayLogs,
  gatewayRest,
  listSessionsRest,
  searchSessionsRest,
  sessionMessagesRest,
  sessionTimelineRest,
  sessionStatsRest,
  sessionDetailRest,
  analyticsUsageRest,
  analyticsModelsRest,
  sessionUsage,
  gatewaySessionOpen,
  gatewaySessionTranscript,
  gatewaySessionExport,
  gatewayUsageOverview,
  listCronJobsRest,
  cronJobRunsRest,
  saveCronJobRest,
  cronJobActionRest,
  cronFireRest,
  listCronBlueprintsRest,
  instantiateCronBlueprintRest,
  cronDeliveryTargetsRest,
  mcpServersRest,
  mcpSetEnabledRest,
  mcpTestRest,
  mcpRemoveRest,
  skillsListRest,
  skillsSetEnabledRest,
  skillsSetLockedRest,
  envListRest,
  envSetKeyRest,
  envValidateKeyRest,
  envRemoveKeyRest,
  profilesListRest,
  profileGetSoulRest,
  profileSetSoulRest,
  profileSetDescriptionRest,
  profileRenameRest,
  profileRemoveRest,
  configGetRest,
  configSetFieldRest,
  sessionsEmptyCountRest,
  sessionsHygieneRest,
  sessionsDeleteEmptyRest,
  sessionsPruneRest,
  gatewaySessionActivity,
  ensureHermesServer,
  stopHermesServer,
  parseServeStatus,
  hermesServePort,
  hermesServeUrl,
  HERMES_SERVE_DEFAULT_PORT,
} from '../hermes-gateway.mjs';
import { HermesCliError } from '../hermes.mjs';

const waitUntil = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

// A WebSocket stand-in: records what the client sends and lets the test deliver server frames.
class FakeWebSocket {
  static last = null;
  constructor(url) {
    this.url = url;
    this.readyState = 1; // OPEN
    this.sent = [];
    FakeWebSocket.last = this;
    queueMicrotask(() => this.onopen && this.onopen());
  }
  send(text) {
    this.sent.push(text);
  }
  close() {
    this.readyState = 3;
    this.onclose && this.onclose({ code: 1000, reason: 'test close' });
  }
  receive(obj) {
    this.onmessage && this.onmessage({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) });
  }
}

const htmlWithToken = (token) =>
  `<html><script>window.__HERMES_SESSION_TOKEN__="${token}";window.__HERMES_AUTH_REQUIRED__=false</script></html>`;
const fetchHtml = (html) => async () => ({ ok: true, text: async () => html });

// ── parseServeStatus ──────────────────────────────────────────────────────────────────────────
assert.equal(
  parseServeStatus('    PID 57064 [serve]: main.py serve --port 9120 --host 127.0.0.1'),
  9120,
);
assert.equal(parseServeStatus('0 hermes dashboard/serve process(es) running'), null);
assert.equal(parseServeStatus(''), null);

// ── hermesServePort / hermesServeUrl ──────────────────────────────────────────────────────────
assert.equal(HERMES_SERVE_DEFAULT_PORT, 9121);
assert.equal(hermesServePort({}), 9121);
assert.equal(hermesServePort({ VOICEASSISTANTS_HERMES_SERVE_PORT: '9200' }), 9200);
assert.equal(hermesServePort({ VOICEASSISTANTS_HERMES_SERVE_PORT: 'abc' }), 9121);
assert.equal(hermesServePort({ VOICEASSISTANTS_HERMES_SERVE_PORT: '0' }), 9121);
assert.equal(hermesServeUrl(9121), 'http://127.0.0.1:9121');

// ── fetchToken ────────────────────────────────────────────────────────────────────────────────
{
  const gw = new HermesGateway({
    baseUrl: 'http://127.0.0.1:9120/',
    fetchImpl: fetchHtml(htmlWithToken('tok123')),
  });
  assert.equal(await gw.fetchToken(), 'tok123'); // trailing slash on baseUrl is trimmed
  const gwNo = new HermesGateway({ fetchImpl: fetchHtml('<html>nothing here</html>') });
  await assert.rejects(gwNo.fetchToken(), (e) => {
    assert.match(e.message, /no __HERMES_SESSION_TOKEN__/);
    assert.equal(e.code, 'token_missing', 'typed: the sidecar maps this without string-matching');
    assert.equal(e.baseUrl, 'http://127.0.0.1:9120', 'the offending origin rides on the error');
    return true;
  });
}

// ── connect: URL, gateway.ready, events, server requests, send/respond, errors, close ────────
{
  const gw = new HermesGateway({
    baseUrl: 'http://127.0.0.1:9120',
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetchHtml(htmlWithToken('tok456')),
    profile: 'edith',
  });
  const events = [];
  const typed = [];
  const serverRequests = [];
  gw.on('event', (type, payload, sid) => events.push({ type, payload, sid }));
  gw.on('message.token', (payload) => typed.push(payload));
  gw.on('serverRequest', (method, params, id) => serverRequests.push({ method, params, id }));

  const connectP = gw.connect({ readyTimeout: 2000 });
  await waitUntil(() => FakeWebSocket.last);
  const ws = FakeWebSocket.last;

  // The dial carries the token, and the profile is not baked into the URL (it rides on RPCs).
  assert.ok(ws.url.startsWith('ws://127.0.0.1:9120/api/ws?token='), 'ws url: ' + ws.url);
  assert.ok(ws.url.includes(encodeURIComponent('tok456')));

  // gateway.ready resolves connect() and is NOT re-emitted as a plain event.
  ws.receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'gateway.ready', payload: { skin: { name: 'default' } } },
  });
  const ready = await connectP;
  assert.equal(ready.skin.name, 'default');
  assert.equal(events.length, 0, 'gateway.ready must not surface as a plain event');
  assert.equal(gw.token, 'tok456', 'connect() caches the session token for the REST logs endpoint');

  // A normal event surfaces both as ('event', type, payload, sessionId) and as a typed event.
  ws.receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'message.token', payload: { text: 'hi' }, session_id: 's1' },
  });
  assert.deepEqual(events, [{ type: 'message.token', payload: { text: 'hi' }, sid: 's1' }]);
  assert.deepEqual(typed, [{ text: 'hi' }]);

  // A server->client request (clarify/approval) is emitted with its id for a respond() later.
  ws.receive({ jsonrpc: '2.0', id: 'srv1', method: 'clarify', params: { question: 'pick' } });
  assert.deepEqual(serverRequests, [
    { method: 'clarify', params: { question: 'pick' }, id: 'srv1' },
  ]);

  // send() frames a JSON-RPC request, injects the profile, and resolves on the matching result.
  const sendP = gw.send('session.list', { limit: 5 });
  const frame = JSON.parse(ws.sent[ws.sent.length - 1]);
  assert.equal(frame.jsonrpc, '2.0');
  assert.equal(frame.method, 'session.list');
  assert.deepEqual(frame.params, { profile: 'edith', limit: 5 });
  ws.receive({ jsonrpc: '2.0', id: frame.id, result: { sessions: [1, 2] } });
  assert.deepEqual(await sendP, { sessions: [1, 2] });

  // An error result rejects the matching send().
  const badP = gw.send('nope.method', {});
  const badFrame = JSON.parse(ws.sent[ws.sent.length - 1]);
  ws.receive({ jsonrpc: '2.0', id: badFrame.id, error: { message: 'unknown method' } });
  await assert.rejects(badP, /unknown method/);

  // respond() answers a server request with a same-id result frame.
  gw.respond('srv1', { choice: 0 });
  assert.deepEqual(JSON.parse(ws.sent[ws.sent.length - 1]), {
    jsonrpc: '2.0',
    id: 'srv1',
    result: { choice: 0 },
  });

  // Closing rejects any in-flight send().
  const slowP = gw.send('slow', {});
  ws.close();
  await assert.rejects(slowP, /closed/);
}

// ── send() before connect rejects ─────────────────────────────────────────────────────────────
{
  const gw = new HermesGateway({ WebSocketImpl: FakeWebSocket, fetchImpl: fetchHtml('<html/>') });
  await assert.rejects(gw.send('anything', {}), /not connected/);
}

// ── ensureHermesServer: attach to a running server (no spawn) ────────────────────────────────
{
  stopHermesServer(); // clear any module state from earlier runs
  let spawned = false;
  const base = await ensureHermesServer({
    runImpl: async () => '    PID 1 [serve]: main.py serve --port 9120 --host 127.0.0.1',
    fetchImpl: async () => ({ ok: true }),
    spawnImpl: () => {
      spawned = true;
      return { on: () => {}, kill: () => {} };
    },
    port: 9121,
  });
  assert.equal(base, 'http://127.0.0.1:9120');
  assert.equal(spawned, false, 'must attach, not spawn, when a server already runs');
}

// ── ensureHermesServer: spawn when nothing is running ────────────────────────────────────────
{
  stopHermesServer();
  let spawned = false;
  let spawnArgs = null;
  const base = await ensureHermesServer({
    runImpl: async () => '0 hermes dashboard/serve process(es) running',
    fetchImpl: async () => ({ ok: true }),
    spawnImpl: (exe, args) => {
      spawned = true;
      spawnArgs = { exe, args };
      return { on: () => {}, kill: () => {} };
    },
    port: 9121,
    pollMs: 5,
  });
  assert.equal(base, 'http://127.0.0.1:9121');
  assert.equal(spawned, true);
  assert.deepEqual(spawnArgs.args, [
    'serve',
    '--port',
    '9121',
    '--host',
    '127.0.0.1',
    '--skip-build',
  ]);
  stopHermesServer();
}

// ── ensureHermesServer: --status failure falls through to spawn ──────────────────────────────
{
  stopHermesServer();
  let spawned = false;
  const base = await ensureHermesServer({
    runImpl: async (args) => {
      // The presence pre-check runs `--version` first (default presenceImpl wraps hermesPresence
      // on this runImpl): it passes, so the probe below is the only thing that fails.
      if (args[0] === '--version') return 'Hermes Agent v0.23.0';
      throw new Error('status unavailable');
    },
    fetchImpl: async () => ({ ok: true }),
    spawnImpl: () => {
      spawned = true;
      return { on: () => {}, kill: () => {} };
    },
    port: 9121,
    pollMs: 5,
  });
  assert.equal(base, 'http://127.0.0.1:9121');
  assert.equal(spawned, true);
  stopHermesServer();
}

// ── ensureHermesServer: the presence pre-check fails fast with hermes_missing ────────────────
// No binary: nothing is spawned, nothing is polled, and the 90 s budget never runs (G3).
{
  stopHermesServer();
  let spawned = 0,
    fetched = 0,
    ran = 0;
  const t0 = Date.now();
  const err = await ensureHermesServer({
    presenceImpl: async () => ({ found: false, version: null }),
    runImpl: async () => {
      ran += 1;
      return '0 hermes dashboard/serve process(es) running';
    },
    fetchImpl: async () => {
      fetched += 1;
      return { ok: false };
    },
    spawnImpl: () => {
      spawned += 1;
      return { on: () => {}, kill: () => {} };
    },
    port: 9121,
    timeoutMs: 100,
    pollMs: 5,
  }).then(
    () => null,
    (e) => e,
  );
  assert.equal(err?.code, 'hermes_missing');
  assert.equal(spawned, 0, 'nothing is spawned when the presence probe says absent');
  assert.equal(fetched, 0, 'no readiness poll runs when the presence probe says absent');
  assert.equal(ran, 0, 'not even the discovery call runs: the pre-check comes first');
  assert.ok(Date.now() - t0 < 5000, 'fails fast, not after the poll budget');
}

// The default presenceImpl wraps hermesPresence on runImpl: a CLI that fails `--version`
// (ENOENT) is the same verdict — fail fast, no spawn.
{
  stopHermesServer();
  let spawned = 0;
  const err = await ensureHermesServer({
    runImpl: async (args) => {
      if (args[0] === '--version')
        throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
      return '0 hermes dashboard/serve process(es) running';
    },
    fetchImpl: async () => ({ ok: false }),
    spawnImpl: () => {
      spawned += 1;
      return { on: () => {}, kill: () => {} };
    },
    port: 9121,
    timeoutMs: 100,
    pollMs: 5,
  }).then(
    () => null,
    (e) => e,
  );
  assert.equal(err?.code, 'hermes_missing');
  assert.equal(spawned, 0);
}

// ── ensureHermesServer: the poll timeout is typed serve_not_ready with {port, timeoutMs} ─────
{
  stopHermesServer();
  const err = await ensureHermesServer({
    runImpl: async (args) =>
      args[0] === '--version'
        ? 'Hermes Agent v0.23.0'
        : '0 hermes dashboard/serve process(es) running',
    fetchImpl: async () => ({ ok: false }), // nothing ever answers /api/status
    spawnImpl: () => ({ on: () => {}, kill: () => {} }),
    port: 9121,
    timeoutMs: 30,
    pollMs: 5,
  }).then(
    () => null,
    (e) => e,
  );
  assert.equal(err?.code, 'serve_not_ready');
  assert.equal(err.port, 9121, 'the port rides on the error for the copy');
  assert.equal(err.timeoutMs, 30, 'and the budget that ran out');
  stopHermesServer();
}

// ── ensureHermesServer: a spawn error (ENOENT) cuts the poll short, typed hermes_missing ─────
{
  stopHermesServer();
  const t0 = Date.now();
  const err = await ensureHermesServer({
    runImpl: async (args) =>
      args[0] === '--version'
        ? 'Hermes Agent v0.23.0'
        : '0 hermes dashboard/serve process(es) running',
    fetchImpl: async () => ({ ok: false }),
    spawnImpl: () => ({
      on: (ev, fn) => {
        if (ev === 'error')
          queueMicrotask(() => fn(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
      },
      kill: () => {},
    }),
    port: 9121,
    timeoutMs: 60_000, // the poll budget stays huge: the spawn error must cut it short
    pollMs: 5,
  }).then(
    () => null,
    (e) => e,
  );
  assert.equal(err?.code, 'hermes_missing');
  assert.ok(Date.now() - t0 < 5000, 'the spawn error ends the poll, not the budget');
  stopHermesServer();
}

// ── connect(): the ready timeout is typed ready_timeout with baseUrl ─────────────────────────
{
  // The ready timer is unref'd (production: it must never hold the app open), so the test holds
  // the loop open for it explicitly.
  const keepAlive = setInterval(() => {}, 5);
  const gw = new HermesGateway({
    baseUrl: 'http://127.0.0.1:9120',
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetchHtml(htmlWithToken('tok789')),
  });
  const connectP = gw.connect({ readyTimeout: 20 }); // the fake never delivers gateway.ready
  await assert.rejects(connectP, (e) => {
    assert.equal(e.message, 'gateway.ready timed out');
    assert.equal(e.code, 'ready_timeout');
    assert.equal(e.baseUrl, 'http://127.0.0.1:9120');
    return true;
  });
  clearInterval(keepAlive);
  FakeWebSocket.last?.close(); // settle the fake socket
}

// ── gatewayChatTurn ──────────────────────────────────────────────────────────────────────────
// A minimal gateway stand-in: records sends and resolves them from a results map; the test emits
// the turn's events directly — the verified message.delta -> message.complete flow.
class MockGateway extends EventEmitter {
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
const submitted = (gw) => gw.sends.find((s) => s.method === 'prompt.submit');

// A fresh session streams a reply chunk by chunk and resolves with the complete text.
{
  const gw = new MockGateway({ 'session.create': { session_id: 'rt1', stored_session_id: 'st1' } });
  const deltas = [];
  const turnP = gatewayChatTurn(gw, { text: 'hi', onDelta: (t) => deltas.push(t) });
  await waitUntil(() => submitted(gw));
  assert.equal(submitted(gw).params.session_id, 'rt1', 'submit targets the runtime session id');
  gw.emit('event', 'message.delta', { text: 'Hello' }, 'rt1');
  gw.emit('event', 'message.delta', { text: ' there' }, 'rt1');
  gw.emit('event', 'message.complete', { text: 'Hello there' }, 'rt1');
  const result = await turnP;
  assert.equal(
    result.sessionId,
    'st1',
    'hands back the persistent (stored) id, not the runtime id',
  );
  assert.equal(result.reply, 'Hello there');
  assert.deepEqual(deltas, ['Hello', ' there']);
  assert.equal(gw.listenerCount('event'), 0, 'turn unsubscribes on completion');
}

// Resuming an existing session resumes it to a runtime id, then submits to that id.
{
  const gw = new MockGateway({ 'session.resume': { session_id: 'rt2', resumed: 'existing1' } });
  const turnP = gatewayChatTurn(gw, { text: 'hi', sessionId: 'existing1' });
  await waitUntil(() => submitted(gw));
  assert.equal(
    gw.sends.find((s) => s.method === 'session.resume').params.session_id,
    'existing1',
    'resume targets the listed session id',
  );
  assert.equal(
    gw.sends.some((s) => s.method === 'session.create'),
    false,
    'no session.create when resuming',
  );
  assert.equal(submitted(gw).params.session_id, 'rt2', 'submit uses the runtime id from resume');
  gw.emit('event', 'message.complete', { text: 'done' }, 'rt2');
  const result = await turnP;
  assert.equal(
    result.sessionId,
    'existing1',
    'hands back the listed id so the thread stays resumable',
  );
  assert.equal(result.reply, 'done');
}

// An error event rejects the turn and still cleans up its listener.
{
  const gw = new MockGateway({ 'session.create': { session_id: 'rt1' } });
  const turnP = gatewayChatTurn(gw, { text: 'hi' });
  await waitUntil(() => submitted(gw));
  gw.emit('event', 'error', { message: 'model exploded' }, 'rt1');
  await assert.rejects(turnP, /model exploded/);
  assert.equal(gw.listenerCount('event'), 0, 'turn unsubscribes on error');
}

// Events belonging to a different session are ignored.
{
  const gw = new MockGateway({ 'session.create': { session_id: 'rt1' } });
  const deltas = [];
  const turnP = gatewayChatTurn(gw, { text: 'hi', onDelta: (t) => deltas.push(t) });
  await waitUntil(() => submitted(gw));
  gw.emit('event', 'message.delta', { text: 'OTHER' }, 'other-session');
  gw.emit('event', 'message.delta', { text: 'MINE' }, 'rt1');
  gw.emit('event', 'message.complete', { text: 'MINE' }, 'rt1');
  const result = await turnP;
  assert.deepEqual(deltas, ['MINE'], 'events from other sessions are ignored');
  assert.equal(result.reply, 'MINE');
}

// ── gatewaySessionActivity ─────────────────────────────────────────────────────────────────
// Resume the listed id to a runtime id, then pull that session's processes + subagents with it.
{
  const gw = new MockGateway({
    'session.resume': { session_id: 'rt1', resumed: 'listed-1' },
    'process.list': { processes: [{ command: 'npm run build', status: 'running' }] },
    'subagent.list': { subagents: [{ goal: 'investigate', status: 'running' }] },
  });
  const act = await gatewaySessionActivity(gw, 'listed-1');
  assert.equal(
    gw.sends.find((s) => s.method === 'session.resume').params.session_id,
    'listed-1',
    'resumes the listed id',
  );
  assert.equal(
    gw.sends.find((s) => s.method === 'process.list').params.session_id,
    'rt1',
    'queries processes with the runtime id',
  );
  assert.equal(
    gw.sends.find((s) => s.method === 'subagent.list').params.session_id,
    'rt1',
    'queries subagents with the runtime id',
  );
  assert.deepEqual(act.processes, [{ command: 'npm run build', status: 'running' }]);
  assert.equal(act.subagents.length, 1);
}

// A session with no recorded activity yields empty lists, not an error.
{
  const gw = new MockGateway({});
  const act = await gatewaySessionActivity(gw, 'listed-x');
  assert.deepEqual(act, { processes: [], subagents: [] });
}

// No session id — nothing to query at all.
{
  const gw = new MockGateway({});
  const act = await gatewaySessionActivity(gw, null);
  assert.deepEqual(act, { processes: [], subagents: [] });
  assert.equal(gw.sends.length, 0, 'no RPCs without a session id');
}

// ── gatewayChatTurn idle timeout ──────────────────────────────────────────────────────────────
// A turn that emits nothing is cancelled after idleTimeoutMs instead of hanging the chat forever.
{
  const gw = new MockGateway({ 'session.create': { session_id: 'rt1', stored_session_id: 'st1' } });
  const turnP = gatewayChatTurn(gw, { text: 'hi', idleTimeoutMs: 30 });
  const err = await turnP.catch((e) => e);
  assert.ok(err instanceof Error, 'the silent turn rejects');
  assert.match(err.message, /silent|cancelled/i);
}

// A delta re-arms the idle timer: a turn still streaming after the first window is not cut off.
{
  const gw = new MockGateway({ 'session.create': { session_id: 'rt1', stored_session_id: 'st1' } });
  const turnP = gatewayChatTurn(gw, { text: 'hi', idleTimeoutMs: 200 });
  await new Promise((r) => setTimeout(r, 120));
  gw.emit('event', 'message.delta', { text: 'w' }, 'rt1'); // re-arms the deadline to ~320ms
  await new Promise((r) => setTimeout(r, 120)); // ~240ms: past the original 200ms deadline
  gw.emit('event', 'message.complete', { text: 'w' }, 'rt1');
  const result = await turnP;
  assert.equal(result.reply, 'w', 'the streamed delta kept the turn alive past its idle window');
}

// ── gatewayChatTurn attachments ───────────────────────────────────────────────────────────────
// Images/paste queue through their attach RPCs; files/folders/urls become @reference lines that are
// prepended to the user's text. Every attach RPC uses the session's runtime id.
{
  const gw = new MockGateway({
    'session.create': { session_id: 'rt1', stored_session_id: 'st1' },
    'image.attach': { attached: true },
    'file.attach': { attached: true, ref_text: '@file:staged/report.pdf' },
    'clipboard.paste': { attached: true },
  });
  const turnP = gatewayChatTurn(gw, {
    text: 'look at this',
    attachments: [
      { kind: 'image', path: '/tmp/a.png' },
      { kind: 'file', path: '/tmp/report.pdf', name: 'report.pdf' },
      { kind: 'folder', path: '/tmp/proj' },
      { kind: 'url', url: 'https://example.com' },
      { kind: 'paste' },
    ],
  });
  await waitUntil(() => submitted(gw));
  const submit = submitted(gw);
  assert.equal(submit.params.session_id, 'rt1');
  assert.match(submit.params.text, /@file:staged\/report\.pdf/, 'the file ref line is prepended');
  assert.match(submit.params.text, /@folder:\/tmp\/proj/, 'the folder ref line is prepended');
  assert.match(submit.params.text, /@url:https:\/\/example\.com/, 'the url ref line is prepended');
  assert.ok(
    submit.params.text.indexOf('@file:') < submit.params.text.indexOf('look at this'),
    'reference lines precede the user text',
  );
  assert.equal(
    gw.sends.find((s) => s.method === 'image.attach').params.session_id,
    'rt1',
    'image.attach uses the runtime id',
  );
  assert.ok(
    gw.sends.some((s) => s.method === 'image.attach' && s.params.path === '/tmp/a.png'),
    'the image is queued via image.attach',
  );
  assert.ok(
    gw.sends.some((s) => s.method === 'clipboard.paste'),
    'the paste is queued via clipboard.paste',
  );
  gw.emit('event', 'message.complete', { text: 'done' }, 'rt1');
  const result = await turnP;
  assert.equal(result.reply, 'done');
}

// A refused image attach fails the turn with the gateway's message, before any submit.
{
  const gw = new MockGateway({
    'session.create': { session_id: 'rt1' },
    'image.attach': { attached: false, message: 'unsupported image' },
  });
  const turnP = gatewayChatTurn(gw, {
    text: 'hi',
    attachments: [{ kind: 'image', path: '/tmp/bad.xyz' }],
  });
  await assert.rejects(turnP, /unsupported image/);
  assert.equal(submitted(gw), undefined, 'no submit happens when an attach is refused');
}

// ── gatewayLogs: the REST logs endpoint ──────────────────────────────────────────────────────
// A fetch stand-in that records every (url, init) pair and answers from a queue of scripted
// responses; the last entry repeats once the queue is exhausted.
const logsFetch = (responses) => {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const r = responses.length > 1 ? responses.shift() : responses[0];
    if (r instanceof Error) throw r;
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
    };
  };
  fn.calls = calls;
  return fn;
};
// A gateway whose dashboard reads are counted, so token caching/re-reads are observable.
const logsGateway = (o = {}) => {
  let htmlReads = 0;
  const gw = new HermesGateway({
    baseUrl: 'http://127.0.0.1:9120',
    profile: o.profile ?? null,
    fetchImpl: async () => {
      htmlReads += 1;
      return { ok: true, text: async () => htmlWithToken(o.token ?? 'tok-html') };
    },
  });
  gw.token = o.tokenCached ?? null;
  gw.htmlReads = () => htmlReads;
  return gw;
};

// URL + query: file defaults, lines clamp to 1-500, 'ALL'/null/'' filters are dropped, the
// profile rides only when the gateway has one, and the request is time-boxed.
{
  const f = logsFetch([{ status: 200, body: { file: 'errors', lines: ['a'] } }]);
  const gw = logsGateway({ profile: 'edith' });
  gw.token = 'tok-q';
  const r = await gatewayLogs(
    gw,
    { file: 'errors', lines: 99999, level: 'ALL', component: null, search: '' },
    { fetchImpl: f },
  );
  assert.equal(r.ok, true);
  assert.equal(f.calls.length, 1);
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/logs?file=errors&lines=500&profile=edith',
    "'ALL' level and empty search are dropped; lines clamp to the server cap",
  );
  assert.ok(f.calls[0].init.signal instanceof AbortSignal, 'the request carries a timeout signal');
  assert.equal(f.calls[0].init.headers['X-Hermes-Session-Token'], 'tok-q');
  assert.equal(gw.htmlReads(), 0, 'a cached token is never re-read');

  // Defaults and the other clamp edges.
  await gatewayLogs(gw, { lines: 0 }, { fetchImpl: f });
  await gatewayLogs(gw, { lines: 'abc' }, { fetchImpl: f });
  await gatewayLogs(gw, { lines: null, level: 'all', component: 'ALL' }, { fetchImpl: f });
  assert.equal(f.calls[1].url, 'http://127.0.0.1:9120/api/logs?file=agent&lines=1&profile=edith');
  assert.equal(f.calls[2].url, 'http://127.0.0.1:9120/api/logs?file=agent&lines=100&profile=edith');
  assert.equal(f.calls[3].url, 'http://127.0.0.1:9120/api/logs?file=agent&lines=100&profile=edith');

  // No profile on the gateway -> no profile param at all.
  const bare = logsFetch([{ status: 200, body: { lines: [] } }]);
  await gatewayLogs(logsGateway(), { search: 'boom' }, { fetchImpl: bare });
  assert.equal(
    bare.calls[0].url,
    'http://127.0.0.1:9120/api/logs?file=agent&lines=100&search=boom',
  );
}

// Token handling: the cached token rides the header; when absent it is read from the dashboard,
// and a 401 re-reads it once and retries with the fresh value.
{
  const gw = logsGateway({ token: 'tok-html' }); // tokenCached null -> must fetchToken()
  const f = logsFetch([{ status: 200, body: { lines: ['x'] } }]);
  const r = await gatewayLogs(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(f.calls[0].init.headers['X-Hermes-Session-Token'], 'tok-html');
  assert.equal(gw.htmlReads(), 1, 'the absent token was read from the dashboard HTML');
}
{
  // 401 then 200: exactly one re-read of the token, one retry, and the cache is refreshed.
  const gw = logsGateway({ tokenCached: 'stale' });
  const f = logsFetch([
    { status: 401, body: { error: 'expired' } },
    { status: 200, body: { file: 'agent', lines: ['ok'] } },
  ]);
  const r = await gatewayLogs(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines, ['ok']);
  assert.equal(f.calls.length, 2, 'one retry after the 401');
  assert.equal(f.calls[0].init.headers['X-Hermes-Session-Token'], 'stale');
  assert.equal(
    f.calls[1].init.headers['X-Hermes-Session-Token'],
    'tok-html',
    'retry uses the fresh token',
  );
  assert.equal(gw.htmlReads(), 1, 'the token was re-read exactly once');
  assert.equal(gw.token, 'tok-html', 'the rotated token is cached for later calls');
}
{
  // 401 twice: still one retry only, then the typed logs_unauthorized.
  const gw = logsGateway({ tokenCached: 'stale' });
  const f = logsFetch([{ status: 401, body: { error: 'expired' } }]);
  const r = await gatewayLogs(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'logs_unauthorized');
  assert.equal(f.calls.length, 2, 'the retry happens exactly once');
  assert.equal(gw.htmlReads(), 1);
}

// Success shapes: 200 returns the backend's file/lines; a missing or null lines key is [].
{
  const gw = logsGateway({ tokenCached: 't' });
  const f = logsFetch([
    { status: 200, body: { file: 'gateway', lines: ['l1', 'l2'] } },
    { status: 200, body: { file: 'gateway' } },
    { status: 200, body: { lines: null } },
  ]);
  const r1 = await gatewayLogs(gw, { file: 'gateway' }, { fetchImpl: f });
  assert.deepEqual(JSON.parse(JSON.stringify(r1)), {
    ok: true,
    file: 'gateway',
    lines: ['l1', 'l2'],
  });
  const r2 = await gatewayLogs(gw, { file: 'gateway' }, { fetchImpl: f });
  assert.deepEqual(r2.lines, [], 'a missing lines key reads as an empty page');
  const r3 = await gatewayLogs(gw, {}, { fetchImpl: f });
  assert.deepEqual(r3.lines, [], 'a null lines key reads as an empty page');
  assert.equal(r3.file, 'agent', 'the file falls back to the requested one');
}

// Typed failures: 404 -> logs_unavailable, 400 -> bad_request with the backend detail,
// a throwing fetch -> logs_unreachable, and unknown file/component -> bad_request with no
// round-trip at all.
{
  const gw = logsGateway({ tokenCached: 't' });
  const nf = logsFetch([{ status: 404, body: { error: 'no route' } }]);
  const r = await gatewayLogs(gw, {}, { fetchImpl: nf });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'logs_unavailable');
  assert.equal(r.error.message, "This Hermes version doesn't expose the logs API.");

  const ok400 = logsFetch([{ status: 400, body: { error: 'unknown level "TRACE"' } }]);
  const r400 = await gatewayLogs(gw, { level: 'TRACE' }, { fetchImpl: ok400 });
  assert.equal(r400.error.code, 'bad_request');
  assert.equal(r400.error.message, 'unknown level "TRACE"', 'the backend detail passes through');

  const text400 = logsFetch([{ status: 400, body: 'lines out of range' }]);
  const rText = await gatewayLogs(gw, {}, { fetchImpl: text400 });
  assert.equal(rText.error.code, 'bad_request');
  assert.equal(rText.error.message, 'lines out of range', 'a plain-text detail passes through too');

  const boom = logsFetch([new Error('ECONNREFUSED')]);
  const rNet = await gatewayLogs(gw, {}, { fetchImpl: boom });
  assert.equal(rNet.ok, false);
  assert.equal(rNet.error.code, 'logs_unreachable');
  assert.match(rNet.error.message, /ECONNREFUSED/);

  const never = logsFetch([{ status: 200, body: { lines: [] } }]);
  const badFile = await gatewayLogs(gw, { file: 'nope' }, { fetchImpl: never });
  assert.equal(badFile.ok, false);
  assert.equal(badFile.error.code, 'bad_request');
  const badComp = await gatewayLogs(gw, { component: 'nope' }, { fetchImpl: never });
  assert.equal(badComp.error.code, 'bad_request');
  assert.equal(never.calls.length, 0, 'whitelist rejections never hit the network');
}

// ── gatewayRest: the shared session-store REST core ──────────────────────────────────────────
// A route-matching fetch stand-in: the first route whose pathname prefix matches answers; a
// route's value is {status, body}, an Error (the fetch itself throws), or a function of the URL.
const routeFetch = (routes) => {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const u = new URL(String(url));
    for (const [prefix, r] of routes) {
      if (!u.pathname.startsWith(prefix)) continue;
      const resp = typeof r === 'function' ? r(u) : r;
      if (resp instanceof Error) throw resp;
      return {
        ok: resp.status >= 200 && resp.status < 300,
        status: resp.status,
        json: async () => resp.body,
        text: async () => (typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body)),
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
  };
  fn.calls = calls;
  return fn;
};

// A gateway stand-in for the WS-side composites: records send() calls and answers them from a
// script; the REST row reads ride the injected fetchImpl like every other composite.
class RpcGateway {
  constructor({ results = {}, errors = {}, authority = false, profile = null } = {}) {
    this.sends = [];
    this.results = results;
    this.errors = errors;
    this.sessionAuthority = authority;
    this.profile = profile;
    this.baseUrl = 'http://127.0.0.1:9120';
    this.token = 'tok-rpc';
    this.fetchToken = async () => 'tok-rpc';
  }
  send(method, params) {
    this.sends.push({ method, params });
    if (method in this.errors) return Promise.reject(this.errors[method]);
    return Promise.resolve(this.results[method]);
  }
}

{
  // URL + query + headers: the baseUrl anchors the request, null/'' query values are dropped,
  // the cached token rides the header, and the call is time-boxed.
  const gw = logsGateway({ profile: 'edith' });
  gw.token = 'tok-rest';
  const f = routeFetch([['/api/sessions', { status: 200, body: { sessions: [], total: 0 } }]]);
  const r = await gatewayRest(gw, '/api/sessions', {
    query: {
      limit: 20,
      offset: null,
      order: 'created',
      archived: 'exclude',
      profile: 'edith',
      blank: '',
    },
    fetchImpl: f,
  });
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { sessions: [], total: 0 });
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/sessions?limit=20&order=created&archived=exclude&profile=edith',
  );
  assert.equal(f.calls[0].init.headers['X-Hermes-Session-Token'], 'tok-rest');
  assert.ok(f.calls[0].init.signal instanceof AbortSignal, 'the request carries a timeout signal');
  assert.equal(gw.htmlReads(), 0, 'a cached token is never re-read');
}
{
  // 401: the token is re-read once and the call retried; a second 401 is rest_unauthorized.
  const gw = logsGateway({ tokenCached: 'stale' });
  const f = logsFetch([
    { status: 401, body: { detail: 'expired' } },
    { status: 200, body: { ok: 1 } },
  ]);
  const r = await gatewayRest(gw, '/api/sessions', { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].init.headers['X-Hermes-Session-Token'], 'tok-html');
  assert.equal(gw.token, 'tok-html', 'the rotated token is cached');
  assert.equal(gw.htmlReads(), 1);

  const gw2 = logsGateway({ tokenCached: 'stale' });
  const f2 = logsFetch([{ status: 401, body: { detail: 'expired' } }]);
  const r2 = await gatewayRest(gw2, '/api/sessions', { fetchImpl: f2 });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'rest_unauthorized');
  assert.equal(r2.error.status, 401);
  assert.equal(f2.calls.length, 2, 'the retry happens exactly once');
}
{
  // Typed failures: 404 keeps the backend detail, 400/422 are bad_request, a state_db_* 503 is
  // rest_corrupt, any other 503 is rest_unavailable, and a throwing fetch is rest_unreachable.
  const gw = logsGateway({ tokenCached: 't' });
  const nf = logsFetch([{ status: 404, body: { detail: 'Session not found' } }]);
  const r = await gatewayRest(gw, '/api/sessions/ghost', { fetchImpl: nf });
  assert.equal(r.error.code, 'rest_not_found');
  assert.equal(r.error.message, 'Session not found');
  assert.equal(r.error.status, 404);

  const bad = logsFetch([{ status: 400, body: { detail: 'invalid order' } }]);
  const r400 = await gatewayRest(gw, '/api/sessions', { fetchImpl: bad });
  assert.equal(r400.error.code, 'bad_request');
  assert.equal(r400.error.message, 'invalid order');

  const bad422 = logsFetch([{ status: 422, body: { detail: { message: 'field required' } } }]);
  const r422 = await gatewayRest(gw, '/api/sessions', { fetchImpl: bad422 });
  assert.equal(r422.error.code, 'bad_request');
  assert.equal(r422.error.message, 'field required');

  const corrupt = logsFetch([
    {
      status: 503,
      body: { detail: { error: 'state_db_corrupt', message: 'state.db is unreadable' } },
    },
  ]);
  const rc = await gatewayRest(gw, '/api/sessions', { fetchImpl: corrupt });
  assert.equal(rc.error.code, 'rest_corrupt');
  assert.match(rc.error.message, /unreadable/);

  const busy = logsFetch([{ status: 503, body: { detail: 'Session store is busy' } }]);
  const rb = await gatewayRest(gw, '/api/sessions', { fetchImpl: busy });
  assert.equal(rb.error.code, 'rest_unavailable');

  const oops = logsFetch([{ status: 500, body: { detail: 'internal' } }]);
  const r5 = await gatewayRest(gw, '/api/sessions', { fetchImpl: oops });
  assert.equal(r5.error.code, 'rest_unreachable');
  assert.equal(r5.error.status, 500);

  const boom = logsFetch([new Error('ECONNREFUSED')]);
  const rn = await gatewayRest(gw, '/api/sessions', { fetchImpl: boom });
  assert.equal(rn.error.code, 'rest_unreachable');
  assert.match(rn.error.message, /ECONNREFUSED/);
}
{
  // A 2xx with a non-JSON body reads as no data, not a failure.
  const gw = logsGateway({ tokenCached: 't' });
  const f = async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new Error('not json');
    },
    text: async () => 'raw',
  });
  const r = await gatewayRest(gw, '/api/sessions', { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.data, null);
}

// ── listSessionsRest / searchSessionsRest ──────────────────────────────────────────────────────
{
  // Defaults + clamping + the profile pick: limit clamps into 0..100, offset floors at 0, and
  // the caller's profile wins over the gateway's.
  const gw = logsGateway({ profile: 'edith' });
  gw.token = 't';
  const f = routeFetch([
    [
      '/api/sessions',
      {
        status: 200,
        body: { sessions: [{ id: 's1' }], total: 1, limit: 100, offset: 0, storage: { db: '/x' } },
      },
    ],
  ]);
  const r = await listSessionsRest(
    gw,
    { limit: 999, offset: -5, profile: 'joseph' },
    { fetchImpl: f },
  );
  assert.equal(r.ok, true);
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/sessions?limit=100&offset=0&order=created&archived=exclude&profile=joseph',
  );
  assert.deepEqual(r.data.sessions, [{ id: 's1' }]);
  assert.equal(r.data.total, 1);
  assert.deepEqual(r.data.storage, { db: '/x' });
}
{
  // Junk numbers fall back to the defaults; no profile on the gateway -> no profile param;
  // a body without the keys normalizes to empties.
  const gw = logsGateway();
  gw.token = 't';
  const f = routeFetch([['/api/sessions', { status: 200, body: {} }]]);
  const r = await listSessionsRest(
    gw,
    { limit: 'abc', offset: null, order: '', archived: '' },
    { fetchImpl: f },
  );
  assert.equal(r.ok, true);
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/sessions?limit=20&offset=0&order=created&archived=exclude',
  );
  assert.deepEqual(r.data, { sessions: [], total: 0, limit: 0, offset: 0, storage: {} });
}
{
  // Unknown enums are rejected locally, with no round-trip at all.
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([['/api/sessions', { status: 200, body: {} }]]);
  const bad = await listSessionsRest(gw, { order: 'sideways' }, { fetchImpl: f });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'bad_request');
  assert.match(bad.error.message, /created, recent/);
  const badArch = await listSessionsRest(gw, { archived: 'sometimes' }, { fetchImpl: f });
  assert.equal(badArch.error.code, 'bad_request');
  assert.match(badArch.error.message, /exclude, only, include/);
  assert.equal(f.calls.length, 0, 'whitelist rejections never hit the network');
}
{
  // Search: q rides the query, limit clamps into 1..100; an empty/blank q never hits the wire.
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    ['/api/sessions/search', { status: 200, body: { results: [{ session_id: 's1' }] } }],
  ]);
  const r = await searchSessionsRest(gw, { q: 'deploy', limit: 500 }, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/sessions/search?q=deploy&limit=100&profile=edith',
  );
  assert.deepEqual(r.data.results, [{ session_id: 's1' }]);
  const empty = await searchSessionsRest(gw, { q: '   ' }, { fetchImpl: f });
  assert.deepEqual(empty, { ok: true, data: { results: [] } });
  const missing = await searchSessionsRest(gw, {}, { fetchImpl: f });
  assert.deepEqual(missing.data, { results: [] });
  assert.equal(f.calls.length, 1, 'the empty queries made no extra request');
}

// ── sessionMessagesRest / sessionTimelineRest ───────────────────────────────────────────────────
{
  // The id is URL-encoded and the limit clamps to the server cap; order passes through.
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([
    [
      '/api/sessions/',
      {
        status: 200,
        body: {
          session_id: 'a b',
          messages: [{ role: 'user', content: 'hi' }],
          pagination: { limit: 500, offset: 0, order: 'oldest', returned: 1 },
        },
      },
    ],
  ]);
  const r = await sessionMessagesRest(
    gw,
    'a b',
    { limit: 9999, order: 'oldest' },
    { fetchImpl: f },
  );
  assert.equal(r.ok, true);
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/sessions/a%20b/messages?limit=500&order=oldest',
  );
  assert.equal(r.data.session_id, 'a b');
  assert.deepEqual(r.data.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(r.data.pagination.order, 'oldest');
}
{
  // An omitted limit leaves the param out entirely (the backend's latest page applies); a
  // missing id or unknown order is a local bad_request; a 404 is the stale-row signal.
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([['/api/sessions/', { status: 200, body: { messages: [] } }]]);
  await sessionMessagesRest(gw, 's1', {}, { fetchImpl: f });
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/sessions/s1/messages');
  const noId = await sessionMessagesRest(gw, '  ', {}, { fetchImpl: f });
  assert.equal(noId.error.code, 'bad_request');
  const badOrd = await sessionMessagesRest(gw, 's1', { order: 'middle' }, { fetchImpl: f });
  assert.equal(badOrd.error.code, 'bad_request');
  assert.match(badOrd.error.message, /oldest, latest/);
  assert.equal(f.calls.length, 1, 'the rejections made no extra request');
  const f404 = routeFetch([
    ['/api/sessions/', { status: 404, body: { detail: 'Session not found' } }],
  ]);
  const nf = await sessionMessagesRest(gw, 'ghost', {}, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
}
{
  // Timeline: limit/after_row_id clamp into the backend window; junk falls back to defaults.
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([
    [
      '/api/sessions/',
      { status: 200, body: { entries: [{ row_id: 3 }], pagination: { limit: 200 } } },
    ],
  ]);
  const r = await sessionTimelineRest(gw, 's1', { limit: 200, afterRowId: 7 }, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/sessions/s1/timeline?limit=200&after_row_id=7',
  );
  assert.deepEqual(r.data.entries, [{ row_id: 3 }]);
  const f2 = routeFetch([['/api/sessions/', { status: 200, body: { entries: [] } }]]);
  await sessionTimelineRest(gw, 's1', { limit: 'abc', afterRowId: -3 }, { fetchImpl: f2 });
  assert.equal(
    f2.calls[0].url,
    'http://127.0.0.1:9120/api/sessions/s1/timeline?limit=500&after_row_id=0',
  );
  const noId = await sessionTimelineRest(gw, '', {}, { fetchImpl: f2 });
  assert.equal(noId.error.code, 'bad_request');
}

// ── sessionDetailRest / sessionStatsRest / analytics ────────────────────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    [
      '/api/sessions/stats',
      {
        status: 200,
        body: { total: '3', active_store: 2, archived: 0, messages: 10, by_source: { local: 3 } },
      },
    ],
    ['/api/sessions/', { status: 200, body: { id: 's1', title: 'T' } }],
    ['/api/analytics/usage', { status: 200, body: { daily: [] } }],
    ['/api/analytics/models', { status: 200, body: { models: [] } }],
  ]);
  const st = await sessionStatsRest(gw, {}, { fetchImpl: f });
  assert.equal(st.ok, true);
  assert.deepEqual(st.data, {
    total: 3,
    active_store: 2,
    archived: 0,
    messages: 10,
    by_source: { local: 3 },
  });
  const d = await sessionDetailRest(gw, 's1', {}, { fetchImpl: f });
  assert.equal(d.ok, true);
  assert.equal(d.data.title, 'T');
  assert.equal(f.calls[1].url, 'http://127.0.0.1:9120/api/sessions/s1?profile=edith');
  const noId = await sessionDetailRest(gw, '', {}, { fetchImpl: f });
  assert.equal(noId.error.code, 'bad_request');
  const f404 = routeFetch([
    ['/api/sessions/', { status: 404, body: { detail: 'Session not found' } }],
  ]);
  const d404 = await sessionDetailRest(gw, 'ghost', {}, { fetchImpl: f404 });
  assert.equal(d404.error.code, 'not_found');
  // days clamps into the backend's 1..365 window; junk falls back to 30.
  const au = await analyticsUsageRest(gw, { days: 9999 }, { fetchImpl: f });
  assert.ok(au.ok);
  assert.ok(f.calls.some((c) => c.url.includes('/api/analytics/usage?days=365&profile=edith')));
  const am = await analyticsModelsRest(gw, { days: 'abc' }, { fetchImpl: f });
  assert.ok(am.ok);
  assert.ok(f.calls.some((c) => c.url.includes('/api/analytics/models?days=30&profile=edith')));
}

// ── sessionUsage: one normalized shape across every surface ─────────────────────────────────────
{
  // Authority surface: session.stats resolves the listed id itself — no resume happens — and
  // the long names fold into the normalized shape.
  const gw = new RpcGateway({
    authority: true,
    results: {
      'session.stats': {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_tokens: 10,
        total_tokens: 150,
        api_calls: 3,
        last_prompt_tokens: 800,
        context_length: 2000,
        context_source: 'provider_usage',
        avg_latency_s: 1.2,
        tokens_per_s: 30,
        cost_usd: 0.05,
        plan_gauge: { id: 'day', label: 'D' },
      },
    },
  });
  const f = routeFetch([['/api/sessions/', { status: 200, body: { input_tokens: 1 } }]]);
  const r = await sessionUsage(gw, 'listed-1', {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.usage.tokens, { input: 100, output: 50, total: 150, calls: 3, cacheRead: 10 });
  assert.deepEqual(r.usage.context, {
    used: 800,
    max: 2000,
    percent: 40,
    source: 'provider_usage',
  });
  assert.deepEqual(r.usage.latency, { avgS: 1.2, tps: 30 });
  assert.deepEqual(r.usage.cost, { estimated: 0.05 });
  assert.deepEqual(r.usage.planGauge, { id: 'day', label: 'D' });
  assert.deepEqual(
    gw.sends.map((s) => s.method),
    ['session.stats'],
    'the authority surface never resumes',
  );
  assert.equal(gw.sends[0].params.session_id, 'listed-1');
  assert.equal(f.calls.length, 0, 'a warm stats answer never touches the REST row');
}
{
  // Legacy surface: resume (omit_messages) translates the listed id, session.usage reads the
  // runtime id — and the Usage short names fold to the SAME shape as the authority path.
  const statsSrc = {
    input_tokens: 100,
    output_tokens: 50,
    cache_read_tokens: 10,
    total_tokens: 150,
    api_calls: 3,
    last_prompt_tokens: 800,
    context_length: 2000,
    context_source: 'provider_usage',
    avg_latency_s: 1.2,
    tokens_per_s: 30,
    cost_usd: 0.05,
    plan_gauge: { id: 'day', label: 'D' },
  };
  const usageSrc = {
    input: 100,
    output: 50,
    cache_read: 10,
    total: 150,
    calls: 3,
    context_used: 800,
    context_max: 2000,
    context_percent: 40,
    context_source: 'provider_usage',
    avg_latency_s: 1.2,
    avg_tps: 30,
    cost_usd: 0.05,
    plan_gauge: { id: 'day', label: 'D' },
  };
  const auth = new RpcGateway({ authority: true, results: { 'session.stats': statsSrc } });
  const fromStats = await sessionUsage(auth, 'listed-1');
  const leg = new RpcGateway({
    results: { 'session.resume': { session_id: 'rt-1' }, 'session.usage': usageSrc },
  });
  const fromUsage = await sessionUsage(leg, 'listed-1');
  assert.equal(fromStats.ok, true);
  assert.equal(fromUsage.ok, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(fromUsage.usage)),
    JSON.parse(JSON.stringify(fromStats.usage)),
    'both surfaces normalize identically',
  );
  assert.deepEqual(
    leg.sends.map((s) => s.method),
    ['session.resume', 'session.usage'],
  );
  assert.equal(leg.sends[0].params.omit_messages, true, 'the resume skips the transcript payload');
  assert.equal(leg.sends[1].params.session_id, 'rt-1', 'usage reads the runtime id');
}
{
  // Failover: a refused RPC (e.g. -32601 on a locked-down surface) falls back to the stored
  // row's cumulative counters and costs; total is derived when the row lacks it.
  const gw = new RpcGateway({
    authority: true,
    errors: { 'session.stats': Object.assign(new Error('Method not found'), { code: -32601 }) },
  });
  const f = routeFetch([
    [
      '/api/sessions/cold-1',
      {
        status: 200,
        body: {
          id: 'cold-1',
          input_tokens: 900,
          output_tokens: 300,
          api_call_count: 7,
          estimated_cost_usd: 0.42,
          actual_cost_usd: 0.4,
          avg_latency_s: 2,
          avg_tps: 25,
        },
      },
    ],
  ]);
  const r = await sessionUsage(gw, 'cold-1', {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.usage.tokens, { input: 900, output: 300, total: 1200, calls: 7 });
  assert.deepEqual(r.usage.cost, { estimated: 0.42, actual: 0.4 });
  assert.deepEqual(r.usage.latency, { avgS: 2, tps: 25 });
}
{
  // Cold session: the live read answered with nothing but zeros — the stored row wins.
  const gw = new RpcGateway({
    authority: true,
    results: {
      'session.stats': {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        api_calls: 0,
        cache_read_tokens: 0,
      },
    },
  });
  const f = routeFetch([
    [
      '/api/sessions/',
      { status: 200, body: { input_tokens: 12, output_tokens: 3, api_call_count: 1 } },
    ],
  ]);
  const r = await sessionUsage(gw, 's1', {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.usage.tokens, { input: 12, output: 3, total: 15, calls: 1 });
}
{
  // Gone everywhere: no live answer and the row 404s -> the typed not_found.
  const gw = new RpcGateway({ authority: true, errors: { 'session.stats': new Error('nope') } });
  const f = routeFetch([
    ['/api/sessions/', { status: 404, body: { detail: 'Session not found' } }],
  ]);
  const r = await sessionUsage(gw, 'ghost', {}, { fetchImpl: f });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'not_found');
}
{
  // The live answer still stands when the row read fails underneath it (fetch failure).
  const gw = new RpcGateway({
    authority: true,
    results: {
      'session.stats': { input_tokens: 0, output_tokens: 0, total_tokens: 0, api_calls: 0 },
    },
  });
  const f = routeFetch([['/api/sessions/', new Error('ECONNREFUSED')]]);
  const r = await sessionUsage(gw, 's1', {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.usage.tokens, { input: 0, output: 0, total: 0, calls: 0 });
}
{
  // Legacy: a rejected resume (stale/deleted) skips session.usage and reads the stored row.
  const gw = new RpcGateway({ errors: { 'session.resume': new Error('not found') } });
  const f = routeFetch([
    [
      '/api/sessions/',
      { status: 200, body: { input_tokens: 5, output_tokens: 2, api_call_count: 1 } },
    ],
  ]);
  const r = await sessionUsage(gw, 'stale-1', {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(
    gw.sends.map((s) => s.method),
    ['session.resume'],
  );
  assert.deepEqual(r.usage.tokens, { input: 5, output: 2, total: 7, calls: 1 });
}
{
  // A missing session id is a local bad_request; the profile pick rides the RPC params.
  const gw = new RpcGateway({
    authority: true,
    profile: 'edith',
    results: {
      'session.stats': { input_tokens: 1, output_tokens: 1, total_tokens: 2, api_calls: 1 },
    },
  });
  const bad = await sessionUsage(gw, '   ');
  assert.equal(bad.error.code, 'bad_request');
  assert.equal(gw.sends.length, 0);
  await sessionUsage(gw, 's1', { profile: 'joseph' });
  assert.equal(
    gw.sends[0].params.profile,
    'joseph',
    'the caller pick wins over the gateway profile',
  );
}

// ── gatewaySessionOpen over a real gateway + FakeWebSocket ──────────────────────────────────────
// The WS side is auto-answered from a script (the frame log doubles as the ordering assertion);
// the REST side is a route-matching fetch. Covers resume->stats ordering on the authority
// surface, degradation when the resume rejects (live:null, not an error), and not_found for a
// deleted row.
{
  const prev = FakeWebSocket.last;
  const gw = new HermesGateway({
    baseUrl: 'http://127.0.0.1:9120',
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetchHtml(htmlWithToken('tok-open')),
    profile: 'edith',
  });
  const connectP = gw.connect({ readyTimeout: 2000 });
  await waitUntil(() => FakeWebSocket.last && FakeWebSocket.last !== prev);
  const ws = FakeWebSocket.last;
  ws.receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'gateway.ready', payload: { session_authority: true } },
  });
  await connectP;
  assert.equal(gw.sessionAuthority, true, 'the ready payload latched the authority surface');

  const rpc = [];
  const script = {
    'session.resume': { session_id: 'rt-9', running: true, todo_state: { items: [] } },
    'session.stats': { input_tokens: 4, output_tokens: 2, total_tokens: 6, api_calls: 1 },
    'process.list': { processes: [{ id: 'p1' }] },
    'subagent.list': { subagents: [] },
  };
  ws.send = (text) => {
    ws.sent.push(text);
    const frame = JSON.parse(text);
    if (frame.id == null || frame.method == null) return;
    rpc.push({ method: frame.method, session_id: frame.params?.session_id });
    queueMicrotask(() =>
      ws.receive({ jsonrpc: '2.0', id: frame.id, result: script[frame.method] }),
    );
  };
  const rest = routeFetch([
    [
      '/api/sessions/s1/messages',
      {
        status: 200,
        body: {
          session_id: 's1',
          profile: 'default',
          messages: [{ role: 'user', content: 'hi' }],
          pagination: { limit: 200, offset: 0, order: 'latest', returned: 1 },
        },
      },
    ],
    ['/api/sessions/s1', { status: 200, body: { id: 's1', title: 'T', input_tokens: 4 } }],
  ]);
  const r = await gatewaySessionOpen(gw, { sessionId: 's1', limit: 200 }, { fetchImpl: rest });
  assert.equal(r.ok, true);
  assert.equal(r.data.sessionId, 's1');
  assert.equal(r.data.meta.title, 'T');
  assert.deepEqual(r.data.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(r.data.live.running, true);
  assert.deepEqual(r.data.live.todoState, { items: [] });
  assert.deepEqual(r.data.live.usage.tokens, { input: 4, output: 2, total: 6, calls: 1 });
  assert.deepEqual(r.data.live.processes, [{ id: 'p1' }]);
  assert.deepEqual(
    rpc,
    [
      { method: 'session.resume', session_id: 's1' },
      { method: 'session.stats', session_id: 'rt-9' },
      { method: 'process.list', session_id: 'rt-9' },
      { method: 'subagent.list', session_id: 'rt-9' },
    ],
    'resume precedes stats, and stats reads the runtime id',
  );
  gw.close();
}
{
  // A resume that rejects degrades the live block to null — the thread still opens from REST.
  const prev = FakeWebSocket.last;
  const gw = new HermesGateway({
    baseUrl: 'http://127.0.0.1:9120',
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetchHtml(htmlWithToken('tok-open2')),
  });
  const connectP = gw.connect({ readyTimeout: 2000 });
  await waitUntil(() => FakeWebSocket.last && FakeWebSocket.last !== prev);
  const ws = FakeWebSocket.last;
  ws.receive({ jsonrpc: '2.0', method: 'event', params: { type: 'gateway.ready', payload: {} } });
  await connectP;
  assert.equal(
    gw.sessionAuthority,
    false,
    'a ready payload without the flag keeps the legacy path',
  );
  ws.send = (text) => {
    ws.sent.push(text);
    const frame = JSON.parse(text);
    if (frame.id == null || frame.method == null) return;
    if (frame.method === 'session.resume')
      queueMicrotask(() =>
        ws.receive({ jsonrpc: '2.0', id: frame.id, error: { message: 'session not found' } }),
      );
    else queueMicrotask(() => ws.receive({ jsonrpc: '2.0', id: frame.id, result: {} }));
  };
  const rest = routeFetch([
    [
      '/api/sessions/s1/messages',
      { status: 200, body: { messages: [{ role: 'user', content: 'hi' }] } },
    ],
    ['/api/sessions/s1', { status: 200, body: { id: 's1', title: 'T' } }],
  ]);
  const r = await gatewaySessionOpen(gw, { sessionId: 's1' }, { fetchImpl: rest });
  assert.equal(r.ok, true);
  assert.equal(r.data.live, null, 'the resume failure degrades live, not the whole open');
  assert.equal(r.data.meta.title, 'T');
  gw.close();
}
{
  // A deleted row is the panel's stale-session signal; a dead session is never resumed.
  const prev = FakeWebSocket.last;
  const gw = new HermesGateway({
    baseUrl: 'http://127.0.0.1:9120',
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetchHtml(htmlWithToken('tok-open3')),
  });
  const connectP = gw.connect({ readyTimeout: 2000 });
  await waitUntil(() => FakeWebSocket.last && FakeWebSocket.last !== prev);
  FakeWebSocket.last.receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'gateway.ready', payload: {} },
  });
  await connectP;
  let wsCalls = 0;
  FakeWebSocket.last.send = (text) => {
    FakeWebSocket.last.sent.push(text);
    const frame = JSON.parse(text);
    if (frame.id != null && frame.method != null) wsCalls += 1;
  };
  const rest = routeFetch([
    ['/api/sessions/', { status: 404, body: { detail: 'Session not found' } }],
  ]);
  const r = await gatewaySessionOpen(gw, { sessionId: 'ghost' }, { fetchImpl: rest });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'not_found');
  assert.equal(wsCalls, 0, 'a dead session is never resumed');
  const noId = await gatewaySessionOpen(gw, {});
  assert.equal(noId.error.code, 'bad_request');
  gw.close();
}

// ── gatewaySessionTranscript ────────────────────────────────────────────────────────────────────
{
  // REST-only (no resume needed — dead sessions read fine); the timeline is an opt-in page that
  // degrades quietly when it fails.
  const f = routeFetch([
    [
      '/api/sessions/s1/timeline',
      {
        status: 200,
        body: { session_id: 's1', entries: [{ row_id: 2 }], pagination: { limit: 200 } },
      },
    ],
    [
      '/api/sessions/s1/messages',
      {
        status: 200,
        body: {
          session_id: 's1',
          profile: 'default',
          messages: [{ role: 'user', content: 'hi' }],
          pagination: { limit: 500, order: 'latest' },
        },
      },
    ],
  ]);
  const r = await gatewaySessionTranscript(
    new RpcGateway({}),
    { sessionId: 's1', limit: 500, timeline: true, timelineLimit: 200 },
    { fetchImpl: f },
  );
  assert.equal(r.ok, true);
  assert.equal(r.data.sessionId, 's1');
  assert.deepEqual(r.data.messages, [{ role: 'user', content: 'hi' }]);
  assert.deepEqual(r.data.timeline.entries, [{ row_id: 2 }]);
  assert.ok(f.calls[0].url.includes('order=latest'), 'the transcript defaults to the latest page');
  assert.ok(f.calls[1].url.includes('after_row_id=0'));

  // No timeline flag -> one request only.
  const f2 = routeFetch([['/api/sessions/s1/messages', { status: 200, body: { messages: [] } }]]);
  const r2 = await gatewaySessionTranscript(
    new RpcGateway({}),
    { sessionId: 's1' },
    { fetchImpl: f2 },
  );
  assert.equal(r2.ok, true);
  assert.equal('timeline' in r2.data, false);
  assert.equal(f2.calls.length, 1);

  // A failed timeline degrades to no jump list rather than failing the transcript.
  const f3 = routeFetch([
    ['/api/sessions/s1/timeline', { status: 503, body: { detail: 'store busy' } }],
    ['/api/sessions/s1/messages', { status: 200, body: { messages: [] } }],
  ]);
  const r3 = await gatewaySessionTranscript(
    new RpcGateway({}),
    { sessionId: 's1', timeline: true },
    { fetchImpl: f3 },
  );
  assert.equal(r3.ok, true);
  assert.equal('timeline' in r3.data, false);

  // A dead session 404s as not_found; a missing id is a local bad_request.
  const f4 = routeFetch([
    ['/api/sessions/', { status: 404, body: { detail: 'Session not found' } }],
  ]);
  const r4 = await gatewaySessionTranscript(
    new RpcGateway({}),
    { sessionId: 'ghost' },
    { fetchImpl: f4 },
  );
  assert.equal(r4.error.code, 'not_found');
  const noId = await gatewaySessionTranscript(new RpcGateway({}), {});
  assert.equal(noId.error.code, 'bad_request');
}

// ── gatewaySessionExport ────────────────────────────────────────────────────────────────────────
{
  // REST success: the streamed row + raw messages normalize to the CLI's export contract,
  // joining array-content parts into text.
  const f = routeFetch([
    [
      '/api/sessions/s1/export',
      {
        status: 200,
        body: {
          id: 's1',
          title: 'T',
          model: 'm',
          source: 'local',
          profile_name: 'edith',
          started_at: '2026-01-01',
          message_count: 2,
          messages: [
            { role: 'user', content: 'hello', timestamp: 't1' },
            { role: 'assistant', content: [{ text: 'part one ' }, { text: 'part two' }] },
          ],
        },
      },
    ],
  ]);
  const r = await gatewaySessionExport(new RpcGateway({}), { sessionId: 's1' }, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.data.session.id, 's1');
  assert.equal(r.data.session.profile, 'edith');
  assert.equal(r.data.session.startedAt, '2026-01-01');
  assert.equal(r.data.session.messageCount, 2);
  assert.deepEqual(r.data.messages, [
    { role: 'user', text: 'hello', at: 't1' },
    { role: 'assistant', text: 'part one part two', at: null },
  ]);
}
{
  // REST 404 -> the CLI's exportSessionAnywhere takes over, with the profile pick riding the
  // -p flag; both paths hand the panel the same {session, messages} contract.
  const f = routeFetch([
    ['/api/sessions/', { status: 404, body: { detail: 'Session not found' } }],
  ]);
  const runs = [];
  const runImpl = async (args) => {
    runs.push(args);
    return JSON.stringify({
      id: 's1',
      title: 'T',
      profile_name: 'joseph',
      messages: [{ role: 'user', content: 'hi' }],
    });
  };
  const r = await gatewaySessionExport(
    new RpcGateway({}),
    { sessionId: 's1', profile: 'joseph' },
    { fetchImpl: f, runImpl, env: {} },
  );
  assert.equal(r.ok, true);
  assert.equal(f.calls.length, 1, 'REST was tried first');
  assert.equal(runs.length, 1, 'the CLI ran exactly once');
  assert.deepEqual(runs[0], [
    '-p',
    'joseph',
    'sessions',
    'export',
    '--session-id',
    's1',
    '--format',
    'jsonl',
    '-',
  ]);
  assert.equal(r.data.session.id, 's1');
  assert.equal(r.data.session.profile, 'joseph');
  assert.deepEqual(r.data.messages, [{ role: 'user', text: 'hi', at: null }]);
}
{
  // A corrupt/busy store is surfaced as-is; the CLI never masks a typed store state.
  for (const [detail, code] of [
    [{ error: 'state_db_corrupt', message: 'state.db is unreadable' }, 'rest_corrupt'],
    ['Session store is busy', 'rest_unavailable'],
  ]) {
    const f = routeFetch([['/api/sessions/', { status: 503, body: { detail } }]]);
    let cliRan = false;
    const r = await gatewaySessionExport(
      new RpcGateway({}),
      { sessionId: 's1' },
      {
        fetchImpl: f,
        runImpl: async () => {
          cliRan = true;
          return '{}';
        },
      },
    );
    assert.equal(r.ok, false);
    assert.equal(r.error.code, code);
    assert.equal(cliRan, false, 'a typed store state never falls through to the CLI');
  }
}
{
  // The CLI's own failure is a typed error; a missing id never spawns anything.
  const f = routeFetch([
    ['/api/sessions/', { status: 404, body: { detail: 'Session not found' } }],
  ]);
  const runImpl = async () => {
    throw new HermesCliError('not_found', "No session 's1'.");
  };
  const r = await gatewaySessionExport(
    new RpcGateway({}),
    { sessionId: 's1', profile: 'joseph' },
    { fetchImpl: f, runImpl },
  );
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'not_found');
  assert.match(r.error.message, /No session 's1'/);
  const noId = await gatewaySessionExport(new RpcGateway({}), {});
  assert.equal(noId.error.code, 'bad_request');
}

// ── gatewayUsageOverview ────────────────────────────────────────────────────────────────────────
{
  // Both analytics bodies merge into one card payload, with the clamped days echoed back.
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    [
      '/api/analytics/usage',
      { status: 200, body: { daily: [{ day: '2026-01-01' }], totals: { input: 5 } } },
    ],
    [
      '/api/analytics/models',
      { status: 200, body: { models: [{ model: 'm1' }], totals: { distinct_models: 1 } } },
    ],
  ]);
  const r = await gatewayUsageOverview(gw, { days: 7 }, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.data.days, 7);
  assert.deepEqual(r.data.usage.totals, { input: 5 });
  assert.deepEqual(r.data.models.totals, { distinct_models: 1 });
  assert.ok(f.calls.every((c) => c.url.includes('days=7&profile=edith')));

  // Days clamp into the backend window; junk falls back to 30. Each overview fires usage
  // first, then models, so the pairs land at (0,1), (2,3), ...
  const f2 = routeFetch([['/api/analytics/', { status: 200, body: {} }]]);
  await gatewayUsageOverview(gw, { days: 9999 }, { fetchImpl: f2 });
  assert.ok(f2.calls[0].url.includes('days=365') && f2.calls[1].url.includes('days=365'));
  await gatewayUsageOverview(gw, { days: 'abc' }, { fetchImpl: f2 });
  assert.ok(f2.calls[2].url.includes('days=30') && f2.calls[3].url.includes('days=30'));

  // Either body failing fails the composite with its typed error.
  const f3 = routeFetch([
    ['/api/analytics/usage', { status: 503, body: { detail: 'store busy' } }],
    ['/api/analytics/models', { status: 200, body: {} }],
  ]);
  const r3 = await gatewayUsageOverview(gw, {}, { fetchImpl: f3 });
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 'rest_unavailable');
}

// ── listCronJobsRest: the raw-array jobs list wrapped for the panel ────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([['/api/cron/jobs', { status: 200, body: [{ id: 'j1', name: 'N' }] }]]);
  const r = await listCronJobsRest(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, { jobs: [{ id: 'j1', name: 'N' }] });
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/cron/jobs?profile=edith',
    'the gateway profile scopes the list',
  );
  // A wrapped {jobs:[...]} body is tolerated; a non-array body reads as no jobs.
  const f2 = routeFetch([['/api/cron/jobs', { status: 200, body: { jobs: [{ id: 'j2' }] } }]]);
  const r2 = await listCronJobsRest(gw, {}, { fetchImpl: f2 });
  assert.deepEqual(r2.data.jobs, [{ id: 'j2' }]);
  const f3 = routeFetch([['/api/cron/jobs', { status: 200, body: null }]]);
  const r3 = await listCronJobsRest(gw, {}, { fetchImpl: f3 });
  assert.deepEqual(r3.data, { jobs: [] });
  // No profile anywhere -> no profile param; the backend's all-profiles default applies.
  const bare = logsGateway({ tokenCached: 't' });
  const f4 = routeFetch([['/api/cron/jobs', { status: 200, body: [] }]]);
  await listCronJobsRest(bare, {}, { fetchImpl: f4 });
  assert.equal(f4.calls[0].url, 'http://127.0.0.1:9120/api/cron/jobs');
}

// ── cronJobRunsRest: per-job run history ────────────────────────────────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([
    ['/api/cron/jobs/', { status: 200, body: { runs: [{ id: 'r1' }], limit: 5 } }],
  ]);
  const r = await cronJobRunsRest(gw, 'j 1', { limit: 5 }, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, { runs: [{ id: 'r1' }] });
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/cron/jobs/j%201/runs?limit=5',
    'the job id is URL-encoded and the limit rides',
  );
  // Junk limit falls back to the server default (20); a missing id is a local bad_request.
  const f2 = routeFetch([['/api/cron/jobs/', { status: 200, body: { runs: [] } }]]);
  await cronJobRunsRest(gw, 'j1', { limit: 'abc' }, { fetchImpl: f2 });
  assert.ok(f2.calls[0].url.includes('limit=20'));
  const noId = await cronJobRunsRest(gw, '  ', {}, { fetchImpl: f2 });
  assert.equal(noId.error.code, 'bad_request');
  // A stale job id is the panel's not_found signal.
  const f404 = routeFetch([
    ['/api/cron/jobs/', { status: 404, body: { detail: 'Job not found' } }],
  ]);
  const nf = await cronJobRunsRest(gw, 'ghost', {}, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
}

// ── saveCronJobRest: create (POST) vs update (PUT + updates dict), whitelisted fields only ──────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([['/api/cron/jobs', { status: 200, body: { id: 'new1', name: 'N' } }]]);
  const r = await saveCronJobRest(
    gw,
    {
      job: {
        // editable + derived junk mixed: only the create whitelist may ride
        prompt: 'do the thing',
        schedule: 'every day 9am',
        name: 'N',
        state: 'scheduled', // derived — must NOT ride
        enabled: true, // lifecycle — must NOT ride
        next_run_at: '2026-01-01', // derived — must NOT ride
        profile: 'edith', // server-owned — must NOT ride
        id: '', // empty id reads as create
      },
    },
    { fetchImpl: f },
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, { job: { id: 'new1', name: 'N' } });
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), {
    prompt: 'do the thing',
    schedule: 'every day 9am',
    name: 'N',
  });
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/cron/jobs?profile=edith');
}
{
  // An id present -> PUT /api/cron/jobs/{id} with {updates:{...}}; id and derived keys drop.
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([['/api/cron/jobs/', { status: 200, body: { id: 'j1', name: 'N2' } }]]);
  const r = await saveCronJobRest(
    gw,
    { job: { id: 'j1', name: 'N2', prompt: 'x', state: 'paused', last_run_at: 5 } },
    { fetchImpl: f },
  );
  assert.equal(r.ok, true);
  assert.equal(f.calls[0].init.method, 'PUT');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { updates: { name: 'N2', prompt: 'x' } });
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/cron/jobs/j1');
  // An update with nothing editable is a local bad_request, never a no-op write.
  const f2 = routeFetch([['/api/cron/jobs/', { status: 200, body: {} }]]);
  const noop = await saveCronJobRest(
    gw,
    { job: { id: 'j1', state: 'scheduled' } },
    { fetchImpl: f2 },
  );
  assert.equal(noop.error.code, 'bad_request');
  assert.equal(f2.calls.length, 0, 'the rejection never hits the network');
  // A missing/non-object job is a local bad_request too.
  const noJob = await saveCronJobRest(gw, {}, { fetchImpl: f2 });
  assert.equal(noJob.error.code, 'bad_request');
  const arrJob = await saveCronJobRest(gw, { job: [] }, { fetchImpl: f2 });
  assert.equal(arrJob.error.code, 'bad_request');
  // A deleted job on update is not_found.
  const f404 = routeFetch([
    ['/api/cron/jobs/', { status: 404, body: { detail: 'Job not found' } }],
  ]);
  const nf = await saveCronJobRest(gw, { job: { id: 'ghost', name: 'x' } }, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  // A 400 detail (e.g. the backend's empty-payload rejection) passes through as bad_request.
  const f400 = routeFetch([
    [
      '/api/cron/jobs',
      { status: 400, body: { detail: 'agent cron jobs require a prompt, skill, or script' } },
    ],
  ]);
  const bad = await saveCronJobRest(gw, { job: { schedule: 'x' } }, { fetchImpl: f400 });
  assert.equal(bad.error.code, 'bad_request');
  assert.match(bad.error.message, /require a prompt/);
}

// ── cronJobActionRest / cronFireRest: verb -> endpoint mapping ──────────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't' });
  const ok = { status: 200, body: { id: 'j1' } };
  const f = routeFetch([
    ['/api/cron/jobs/j1/pause', ok],
    ['/api/cron/jobs/j1/resume', ok],
    ['/api/cron/jobs/j1/trigger', ok],
    ['/api/cron/jobs/j1/cancel', ok],
    ['/api/cron/jobs/j1', ok],
  ]);
  for (const verb of ['pause', 'resume', 'trigger', 'cancel']) {
    const r = await cronJobActionRest(gw, 'j1', verb, {}, { fetchImpl: f });
    assert.equal(r.ok, true, verb);
    assert.deepEqual(r.data, { ok: true }, `${verb} answers {ok:true}`);
  }
  const del = await cronJobActionRest(gw, 'j1', 'delete', {}, { fetchImpl: f });
  assert.deepEqual(del.data, { ok: true });
  const methods = f.calls.map((c) => `${c.init.method ?? 'GET'} ${new URL(c.url).pathname}`);
  assert.deepEqual(
    methods,
    [
      'POST /api/cron/jobs/j1/pause',
      'POST /api/cron/jobs/j1/resume',
      'POST /api/cron/jobs/j1/trigger',
      'POST /api/cron/jobs/j1/cancel',
      'DELETE /api/cron/jobs/j1',
    ],
    'each verb maps to its dashboard route; delete is the DELETE on the job',
  );
  // An unknown verb or a missing id is a local bad_request, never sent.
  const f2 = routeFetch([]);
  const badVerb = await cronJobActionRest(gw, 'j1', 'explode', {}, { fetchImpl: f2 });
  assert.equal(badVerb.error.code, 'bad_request');
  assert.match(badVerb.error.message, /pause, resume, trigger, cancel, delete/);
  const noId = await cronJobActionRest(gw, '', 'pause', {}, { fetchImpl: f2 });
  assert.equal(noId.error.code, 'bad_request');
  assert.equal(f2.calls.length, 0);
  // A trigger that loses the claim race surfaces the backend's 409 as rest_conflict.
  const f409 = routeFetch([
    [
      '/api/cron/jobs/',
      {
        status: 409,
        body: { detail: 'Job is already running or was claimed by another scheduler' },
      },
    ],
  ]);
  const clash = await cronJobActionRest(gw, 'j1', 'trigger', {}, { fetchImpl: f409 });
  assert.equal(clash.ok, false);
  assert.equal(clash.error.code, 'rest_conflict');
  assert.equal(clash.error.status, 409);
}
{
  // cron.fire rides the same trigger route with the longer synchronous-run budget.
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([['/api/cron/jobs/', { status: 200, body: { id: 'j1' } }]]);
  const r = await cronFireRest(gw, 'j1', {}, { fetchImpl: f });
  assert.deepEqual(r, { ok: true, data: { ok: true } });
  assert.equal(f.calls[0].init.method, 'POST');
  assert.ok(f.calls[0].url.endsWith('/api/cron/jobs/j1/trigger'));
  const noId = await cronFireRest(gw, null, {}, { fetchImpl: f });
  assert.equal(noId.error.code, 'bad_request');
}

// ── blueprints / instantiate / delivery targets ─────────────────────────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    ['/api/cron/blueprints', { status: 200, body: { blueprints: [{ key: 'morning-brief' }] } }],
    ['/api/cron/delivery-targets', { status: 200, body: { targets: [{ id: 'local' }] } }],
  ]);
  const bp = await listCronBlueprintsRest(gw, {}, { fetchImpl: f });
  assert.equal(bp.ok, true);
  assert.deepEqual(bp.data, { blueprints: [{ key: 'morning-brief' }] });
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/cron/blueprints?profile=edith');
  const tg = await cronDeliveryTargetsRest(gw, {}, { fetchImpl: f });
  assert.deepEqual(tg.data, { targets: [{ id: 'local' }] });
  assert.equal(f.calls[1].url, 'http://127.0.0.1:9120/api/cron/delivery-targets?profile=edith');
  // A missing key or a body without the list normalizes safely.
  const f2 = routeFetch([
    ['/api/cron/blueprints', { status: 200, body: {} }],
    ['/api/cron/delivery-targets', { status: 200, body: null }],
  ]);
  const bp2 = await listCronBlueprintsRest(gw, {}, { fetchImpl: f2 });
  assert.deepEqual(bp2.data, { blueprints: [] });
  const tg2 = await cronDeliveryTargetsRest(gw, {}, { fetchImpl: f2 });
  assert.deepEqual(tg2.data, { targets: [] });
}
{
  // instantiate: key + slot overrides ride as {blueprint, values}; profile scopes the call.
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    ['/api/cron/blueprints/instantiate', { status: 200, body: { id: 'j9', name: 'Brief' } }],
  ]);
  const r = await instantiateCronBlueprintRest(
    gw,
    { key: 'morning-brief', time: '07:15', deliver: 'local' },
    { fetchImpl: f },
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, { job: { id: 'j9', name: 'Brief' } });
  assert.equal(f.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), {
    blueprint: 'morning-brief',
    values: { time: '07:15', deliver: 'local' },
  });
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/cron/blueprints/instantiate?profile=edith',
  );
  // A missing key is a local bad_request; an unknown key is the backend's 404.
  const f2 = routeFetch([]);
  const noKey = await instantiateCronBlueprintRest(gw, { time: '07:15' }, { fetchImpl: f2 });
  assert.equal(noKey.error.code, 'bad_request');
  assert.equal(f2.calls.length, 0);
  const f404 = routeFetch([
    [
      '/api/cron/blueprints/instantiate',
      { status: 404, body: { detail: 'Unknown blueprint: nope' } },
    ],
  ]);
  const unk = await instantiateCronBlueprintRest(gw, { key: 'nope' }, { fetchImpl: f404 });
  assert.equal(unk.error.code, 'rest_not_found');
  // A slot-fill error is the backend's 422 -> bad_request with its detail.
  const f422 = routeFetch([
    ['/api/cron/blueprints/instantiate', { status: 422, body: { detail: 'time is required' } }],
  ]);
  const fill = await instantiateCronBlueprintRest(
    gw,
    { key: 'morning-brief' },
    { fetchImpl: f422 },
  );
  assert.equal(fill.error.code, 'bad_request');
  assert.equal(fill.error.message, 'time is required');
}

// ── gatewayRest writes: method/body ride; the GET shape is unchanged ────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([['/api/echo', { status: 200, body: { ok: 1 } }]]);
  const r = await gatewayRest(gw, '/api/echo', {
    method: 'post',
    body: { a: 1 },
    fetchImpl: f,
  });
  assert.equal(r.ok, true);
  assert.equal(f.calls[0].init.method, 'POST', 'the verb is upper-cased');
  assert.equal(f.calls[0].init.body, JSON.stringify({ a: 1 }));
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  // A plain GET keeps its historical shape: no method, no body, no content-type.
  const f2 = routeFetch([['/api/echo', { status: 200, body: {} }]]);
  await gatewayRest(gw, '/api/echo', { fetchImpl: f2 });
  assert.equal(f2.calls[0].init.method, undefined);
  assert.equal(f2.calls[0].init.body, undefined);
  assert.equal(f2.calls[0].init.headers['content-type'], undefined);
  // A write whose token 401s once still retries with the fresh token, body intact.
  const gw2 = logsGateway({ tokenCached: 'stale' });
  let n = 0;
  const f4 = async (url, init) => {
    n += 1;
    const resp =
      n === 1 ? { status: 401, body: { detail: 'expired' } } : { status: 200, body: { ok: n } };
    return {
      ok: resp.status < 300,
      status: resp.status,
      json: async () => resp.body,
      text: async () => JSON.stringify(resp.body),
    };
  };
  const r4 = await gatewayRest(gw2, '/api/echo', { method: 'PUT', body: { x: 1 }, fetchImpl: f4 });
  assert.equal(r4.ok, true);
  assert.equal(n, 2);
  assert.equal(gw2.token, 'tok-html', 'the rotated token is cached for later writes');
}

// ── mcpServersRest: list normalization ───────────────────────────────────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    [
      '/api/mcp/servers',
      {
        status: 200,
        body: {
          servers: [
            {
              name: 'playwright',
              transport: 'stdio',
              url: null,
              command: 'npx',
              args: ['@playwright/mcp'],
              env: { API_KEY: '***' },
              auth: null,
              enabled: 1, // truthy junk — coerced to Boolean
              tools: null, // null = all tools
              source: 'config',
              plugin: null,
            },
            { name: 'brave', transport: 'http', enabled: true, tools: ['search'] },
            { transport: 'stdio' }, // nameless — dropped
            { name: '   ', enabled: true }, // blank name — dropped
            'junk', // non-object — dropped
          ],
        },
      },
    ],
  ]);
  const r = await mcpServersRest(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.data.servers.map((s) => s.name),
    ['playwright', 'brave'],
  );
  assert.equal(r.data.servers[0].enabled, true, 'enabled is coerced to Boolean');
  assert.equal(r.data.servers[0].tools, null, 'tools stays null (all tools)');
  assert.deepEqual(r.data.servers[0].env, { API_KEY: '***' }, 'summary keys pass through');
  assert.equal(r.data.servers[0].command, 'npx');
  assert.deepEqual(r.data.servers[1].tools, ['search']);
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/mcp/servers?profile=edith',
    'the gateway profile scopes the list',
  );
  assert.equal(f.calls[0].init.method, undefined, 'the list is a plain GET');
  // The caller's pick beats the gateway's; no profile anywhere -> no param.
  const f2 = routeFetch([['/api/mcp/servers', { status: 200, body: { servers: [] } }]]);
  await mcpServersRest(gw, { profile: 'joseph' }, { fetchImpl: f2 });
  assert.ok(f2.calls[0].url.endsWith('?profile=joseph'));
  const bare = logsGateway({ tokenCached: 't' });
  const f3 = routeFetch([['/api/mcp/servers', { status: 200, body: [] }]]);
  const r3 = await mcpServersRest(bare, {}, { fetchImpl: f3 });
  assert.equal(f3.calls[0].url, 'http://127.0.0.1:9120/api/mcp/servers');
  // A bare-array body is tolerated too; a non-array body reads as no servers.
  assert.deepEqual(r3.data, { servers: [] });
  const f4 = routeFetch([['/api/mcp/servers', { status: 200, body: null }]]);
  const r4 = await mcpServersRest(gw, {}, { fetchImpl: f4 });
  assert.deepEqual(r4.data, { servers: [] });
}

// ── mcpSetEnabledRest: PUT + {enabled} body, local rejection, 404/409 mapping ───────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    ['/api/mcp/servers/', { status: 200, body: { ok: true, name: 'playwright', enabled: false } }],
  ]);
  const r = await mcpSetEnabledRest(
    gw,
    'playwright',
    false,
    { profile: 'edith' },
    { fetchImpl: f },
  );
  assert.deepEqual(r, { ok: true, data: { name: 'playwright', enabled: false } });
  assert.equal(f.calls[0].init.method, 'PUT');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { enabled: false });
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/mcp/servers/playwright/enabled?profile=edith',
  );
  // The name is URL-encoded on the path.
  const f2 = routeFetch([
    ['/api/mcp/servers/', { status: 200, body: { ok: true, name: 'a b', enabled: true } }],
  ]);
  await mcpSetEnabledRest(gw, 'a b', true, {}, { fetchImpl: f2 });
  assert.ok(f2.calls[0].url.includes('/api/mcp/servers/a%20b/enabled'));
  // An empty/blank/non-string name is a local bad_request — zero fetches.
  const f3 = routeFetch([]);
  for (const bad of ['   ', '', null, undefined, 42]) {
    const rr = await mcpSetEnabledRest(gw, bad, true, {}, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  assert.equal(f3.calls.length, 0, 'the rejection never hits the network');
  // A stale name is the panel's not_found signal.
  const f404 = routeFetch([
    ['/api/mcp/servers/', { status: 404, body: { detail: "Server 'ghost' not found" } }],
  ]);
  const nf = await mcpSetEnabledRest(gw, 'ghost', true, {}, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  assert.match(nf.error.message, /ghost/);
  // A plugin-provided server stays rest_conflict with the route's detail text.
  const f409 = routeFetch([
    [
      '/api/mcp/servers/',
      {
        status: 409,
        body: {
          detail: "Server 'gh' is provided by plugin 'github' and cannot be modified",
        },
      },
    ],
  ]);
  const clash = await mcpSetEnabledRest(gw, 'gh', true, {}, { fetchImpl: f409 });
  assert.equal(clash.ok, false);
  assert.equal(clash.error.code, 'rest_conflict');
  assert.equal(clash.error.status, 409);
  assert.match(clash.error.message, /provided by plugin 'github'/);
}

// ── mcpTestRest: probe budget, probe failure as DATA, 404 mapping ───────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([
    [
      '/api/mcp/servers/playwright/test',
      {
        status: 200,
        body: { ok: true, tools: [{ name: 'click', description: 'd' }], prompts: 2, resources: 3 },
      },
    ],
  ]);
  const r = await mcpTestRest(gw, 'playwright', { profile: 'edith' }, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, {
    probe: { ok: true, tools: [{ name: 'click', description: 'd' }], prompts: 2, resources: 3 },
  });
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/mcp/servers/playwright/test?profile=edith',
  );
  // An HTTP-200 {ok:false, error} probe failure is DATA, not a transport error.
  const f2 = routeFetch([
    [
      '/api/mcp/servers/brave/test',
      { status: 200, body: { ok: false, error: 'connect ECONNREFUSED 127.0.0.1:9', tools: [] } },
    ],
  ]);
  const bad = await mcpTestRest(gw, 'brave', {}, { fetchImpl: f2 });
  assert.equal(bad.ok, true, 'the probe answered — the composite succeeded');
  assert.equal(bad.data.probe.ok, false);
  assert.equal(bad.data.probe.error, 'connect ECONNREFUSED 127.0.0.1:9');
  assert.deepEqual(bad.data.probe.tools, []);
  assert.ok(!('prompts' in bad.data.probe), 'prompts/resources ride only when the probe answered');
  // A stale name is not_found.
  const f404 = routeFetch([
    ['/api/mcp/servers/', { status: 404, body: { detail: "Server 'ghost' not found" } }],
  ]);
  const nf = await mcpTestRest(gw, 'ghost', {}, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  // An empty name is a local bad_request — zero fetches.
  const f3 = routeFetch([]);
  const noName = await mcpTestRest(gw, '  ', {}, { fetchImpl: f3 });
  assert.equal(noName.error.code, 'bad_request');
  assert.equal(f3.calls.length, 0);
}
{
  // timeoutMs is honored: the default budget is 60s (the server probe alone takes 30s+), an
  // explicit budget rides through, junk falls back to the default. Recorded via AbortSignal.
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([
    ['/api/mcp/servers/slow/test', { status: 200, body: { ok: true, tools: [] } }],
  ]);
  const realTimeout = AbortSignal.timeout;
  const budgets = [];
  AbortSignal.timeout = (ms) => {
    budgets.push(ms);
    return realTimeout(ms);
  };
  try {
    await mcpTestRest(gw, 'slow', {}, { fetchImpl: f });
    assert.equal(budgets.at(-1), 60_000, 'the default probe budget is 60s');
    await mcpTestRest(gw, 'slow', { timeoutMs: 90_000 }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 90_000, 'an explicit budget rides through');
    await mcpTestRest(gw, 'slow', { timeoutMs: 'abc' }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 60_000, 'junk falls back to the default');
  } finally {
    AbortSignal.timeout = realTimeout;
  }
}

// ── mcpRemoveRest: DELETE, {name} echo, 404/409 mapping ─────────────────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([['/api/mcp/servers/', { status: 200, body: { ok: true } }]]);
  const r = await mcpRemoveRest(gw, 'stale', { profile: 'edith' }, { fetchImpl: f });
  assert.deepEqual(r, { ok: true, data: { name: 'stale' } });
  assert.equal(f.calls[0].init.method, 'DELETE');
  assert.equal(f.calls[0].init.body, undefined, 'the delete route takes no body');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/mcp/servers/stale?profile=edith');
  // A stale name is not_found; a plugin-provided server stays rest_conflict with its detail.
  const f404 = routeFetch([
    ['/api/mcp/servers/', { status: 404, body: { detail: "Server 'ghost' not found" } }],
  ]);
  const nf = await mcpRemoveRest(gw, 'ghost', {}, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  const f409 = routeFetch([
    [
      '/api/mcp/servers/',
      {
        status: 409,
        body: { detail: "Server 'gh' is provided by plugin 'github' and cannot be modified" },
      },
    ],
  ]);
  const clash = await mcpRemoveRest(gw, 'gh', {}, { fetchImpl: f409 });
  assert.equal(clash.error.code, 'rest_conflict');
  assert.equal(clash.error.status, 409);
  assert.match(clash.error.message, /provided by plugin 'github'/);
  // An empty name is a local bad_request — zero fetches.
  const f3 = routeFetch([]);
  const noName = await mcpRemoveRest(gw, '', {}, { fetchImpl: f3 });
  assert.equal(noName.error.code, 'bad_request');
  assert.equal(f3.calls.length, 0);
}

// ── token-rotation retry on a write (cron precedent) ────────────────────────────────────────────
{
  const gw = logsGateway({ tokenCached: 'stale' });
  let n = 0;
  const f = async (url, init) => {
    n += 1;
    const first = n === 1;
    const body = first ? { detail: 'expired' } : { ok: true, name: 'playwright', enabled: true };
    return {
      ok: !first,
      status: first ? 401 : 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const r = await mcpSetEnabledRest(gw, 'playwright', true, {}, { fetchImpl: f });
  assert.equal(r.ok, true, 'the retry with the rotated token succeeds');
  assert.deepEqual(r.data, { name: 'playwright', enabled: true });
  assert.equal(n, 2, 'one 401 + one retry');
  assert.equal(gw.token, 'tok-html', 'the rotated token is re-cached');
}

// ── skillsListRest: bare-array normalization, sort order, row dropping ───────────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  // The live route answers a BARE array (skills.py:376) and does NOT sort — the wrapper does.
  const f = routeFetch([
    [
      '/api/skills',
      {
        status: 200,
        body: [
          // Deliberately out of (category||'', name) order to prove the wrapper sorts.
          {
            name: 'zeta',
            description: 'zzz',
            category: 'tools',
            enabled: true,
            locked: false,
            usage: 3,
            provenance: 'external',
          },
          {
            name: 'alpha',
            description: 'aaa',
            category: null,
            enabled: 1, // truthy junk — coerced to Boolean
            locked: '',
            usage: 'junk', // non-finite — falls back to 0
            provenance: 'agent',
          },
          {
            name: 'beta',
            description: 'bbb',
            category: 'tools',
            enabled: false,
            locked: true,
            usage: -4, // negative — clamped to 0
            provenance: 'hub',
          },
          { description: 'nameless' }, // nameless — dropped
          { name: '   ', enabled: true }, // blank name — dropped
          'junk', // non-object — dropped
        ],
      },
    ],
  ]);
  const r = await skillsListRest(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.data.skills.map((s) => s.name),
    ['alpha', 'beta', 'zeta'], // null category sorts first, then category asc, name asc
  );
  assert.equal(r.data.skills[0].enabled, true, 'enabled is coerced to Boolean');
  assert.equal(r.data.skills[0].locked, false, 'locked is coerced to Boolean');
  assert.equal(r.data.skills[0].usage, 0, 'junk usage falls back to 0');
  assert.equal(r.data.skills[1].usage, 0, 'negative usage clamps to 0');
  assert.equal(r.data.skills[0].description, 'aaa', 'row keys pass through');
  assert.equal(r.data.skills[0].provenance, 'agent');
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/skills?profile=edith',
    'the gateway profile scopes the list',
  );
  assert.equal(f.calls[0].init.method, undefined, 'the list is a plain GET');
  // The caller's pick beats the gateway's; no profile anywhere -> no param.
  const f2 = routeFetch([['/api/skills', { status: 200, body: [] }]]);
  await skillsListRest(gw, { profile: 'joseph' }, { fetchImpl: f2 });
  assert.ok(f2.calls[0].url.endsWith('?profile=joseph'));
  const bare = logsGateway({ tokenCached: 't' });
  const f3 = routeFetch([['/api/skills', { status: 200, body: [] }]]);
  const r3 = await skillsListRest(bare, {}, { fetchImpl: f3 });
  assert.equal(f3.calls[0].url, 'http://127.0.0.1:9120/api/skills');
  assert.deepEqual(r3.data, { skills: [] });
  // An object-wrapped body is tolerated for forward-compat; a non-array body reads as no rows.
  const f4 = routeFetch([
    ['/api/skills', { status: 200, body: { skills: [{ name: 'ok', enabled: true }] } }],
  ]);
  const r4 = await skillsListRest(gw, {}, { fetchImpl: f4 });
  assert.deepEqual(
    r4.data.skills.map((s) => s.name),
    ['ok'],
  );
  const f5 = routeFetch([['/api/skills', { status: 200, body: null }]]);
  const r5 = await skillsListRest(gw, {}, { fetchImpl: f5 });
  assert.deepEqual(r5.data, { skills: [] });
  // An unknown profile is the panel's not_found signal.
  const f404 = routeFetch([
    ['/api/skills', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await skillsListRest(gw, { profile: 'ghost' }, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  assert.match(nf.error.message, /ghost/);
}

// ── skillsSetEnabledRest: PUT + {name, enabled} body, local rejection, echo, error mapping ──────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    ['/api/skills/toggle', { status: 200, body: { ok: true, name: 'alpha', enabled: false } }],
  ]);
  const r = await skillsSetEnabledRest(gw, 'alpha', false, { profile: 'edith' }, { fetchImpl: f });
  // The echo is the REQUEST — the route never 404s an unknown skill and silently drops the
  // essential set; the wrapper passes the echo through, no special casing.
  assert.deepEqual(r, { ok: true, data: { name: 'alpha', enabled: false } });
  assert.equal(f.calls[0].init.method, 'PUT');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/skills/toggle?profile=edith');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  // The name rides the BODY (unlike MCP's path param).
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { name: 'alpha', enabled: false });
  // An empty/blank/non-string name is a local bad_request — zero fetches.
  const f3 = routeFetch([]);
  for (const bad of ['   ', '', null, undefined, 42]) {
    const rr = await skillsSetEnabledRest(gw, bad, true, {}, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  assert.equal(f3.calls.length, 0, 'the rejection never hits the network');
  // An unknown profile 404s through sessionScoped -> not_found.
  const f404 = routeFetch([
    ['/api/skills/toggle', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await skillsSetEnabledRest(
    gw,
    'alpha',
    true,
    { profile: 'ghost' },
    { fetchImpl: f404 },
  );
  assert.equal(nf.error.code, 'not_found');
  // 422 (malformed body) passes through as bad_request.
  const f422 = routeFetch([
    ['/api/skills/toggle', { status: 422, body: { detail: [{ msg: 'field required' }] } }],
  ]);
  const bad = await skillsSetEnabledRest(gw, 'alpha', true, {}, { fetchImpl: f422 });
  assert.equal(bad.error.code, 'bad_request');
  assert.equal(bad.error.status, 422);
  // A config-write failure escapes as 500 -> rest_unreachable.
  const f500 = routeFetch([
    ['/api/skills/toggle', { status: 500, body: { detail: 'config.yaml is not writable' } }],
  ]);
  const down = await skillsSetEnabledRest(gw, 'alpha', true, {}, { fetchImpl: f500 });
  assert.equal(down.error.code, 'rest_unreachable');
  assert.match(down.error.message, /not writable/);
}

// ── skillsSetLockedRest: PUT + {name, locked} body, 404 (stale row), 500 (usage.json) ───────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    ['/api/skills/lock', { status: 200, body: { ok: true, name: 'alpha', locked: true } }],
  ]);
  const r = await skillsSetLockedRest(gw, 'alpha', true, { profile: 'edith' }, { fetchImpl: f });
  assert.deepEqual(r, { ok: true, data: { name: 'alpha', locked: true } });
  assert.equal(f.calls[0].init.method, 'PUT');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/skills/lock?profile=edith');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { name: 'alpha', locked: true });
  // An empty name is a local bad_request — zero fetches.
  const f3 = routeFetch([]);
  for (const bad of ['  ', '', null]) {
    const rr = await skillsSetLockedRest(gw, bad, true, {}, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  assert.equal(f3.calls.length, 0, 'the rejection never hits the network');
  // Unlike toggle, lock DOES 404 an unknown skill -> not_found (the panel's stale-row signal).
  const f404 = routeFetch([
    ['/api/skills/lock', { status: 404, body: { detail: "Skill 'ghost' not found." } }],
  ]);
  const nf = await skillsSetLockedRest(gw, 'ghost', true, {}, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  assert.match(nf.error.message, /ghost/);
  // A 500 (.usage.json unwritable) rides rest_unreachable CARRYING the route's detail.
  const f500 = routeFetch([
    [
      '/api/skills/lock',
      {
        status: 500,
        body: { detail: "Could not lock 'alpha': skills/.usage.json is not writable." },
      },
    ],
  ]);
  const down = await skillsSetLockedRest(gw, 'alpha', true, {}, { fetchImpl: f500 });
  assert.equal(down.error.code, 'rest_unreachable');
  assert.equal(down.error.status, 500);
  assert.match(down.error.message, /\.usage\.json is not writable/);
}

// ── token-rotation retry on a WRITE (skills precedent: body preserved across the retry) ─────────
{
  const gw = logsGateway({ tokenCached: 'stale' });
  let n = 0;
  let retriedBody = null;
  const f = async (url, init) => {
    n += 1;
    const first = n === 1;
    if (!first) retriedBody = init.body;
    const body = first ? { detail: 'expired' } : { ok: true, name: 'alpha', enabled: false };
    return {
      ok: !first,
      status: first ? 401 : 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const r = await skillsSetEnabledRest(gw, 'alpha', false, {}, { fetchImpl: f });
  assert.equal(r.ok, true, 'the retry with the rotated token succeeds');
  assert.deepEqual(r.data, { name: 'alpha', enabled: false });
  assert.equal(n, 2, 'one 401 + one retry');
  assert.equal(gw.token, 'tok-html', 'the rotated token is re-cached');
  assert.deepEqual(JSON.parse(retriedBody), { name: 'alpha', enabled: false }, 'body preserved');
}

// ── envListRest: object-map normalization, fail-closed redaction, sort, profile errors ─────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  // The live route answers an OBJECT MAP keyed by var name (config_env.py:312-330) and the
  // rows carry no name — the wrapper attaches it from the key. Deliberately out of sort
  // order, with every normalization edge in one body.
  const row = (o) => ({
    is_set: false,
    redacted_value: null,
    description: '',
    url: null,
    category: '',
    is_password: false,
    tools: [],
    advanced: false,
    channel_managed: false,
    provider: '',
    provider_label: '',
    provider_profiles: [],
    provider_primary: false,
    custom: false,
    ...o,
  });
  const f = routeFetch([
    [
      '/api/env',
      {
        status: 200,
        body: {
          // Set-row sentinel shapes that MUST pass the allowlist untouched.
          OPENROUTER_API_KEY: row({
            is_set: 1, // truthy junk — coerced to Boolean
            redacted_value: '«redacted:sk-p...7890»',
            provider: 'openrouter',
            provider_label: 'OpenRouter',
            provider_primary: 1,
            url: 'https://openrouter.ai/keys',
            description: 'OpenRouter API key',
          }),
          GEMINI_API_KEY: row({
            is_set: true,
            redacted_value: '***', // floor placeholder passes
            provider: 'gemini',
            provider_label: 'Gemini',
            tools: 'not-an-array', // coerced to []
            provider_profiles: null, // coerced to []
          }),
          XAI_API_KEY: row({
            is_set: true,
            redacted_value: 'abcd...efgh', // legacy bare mask passes
            provider: 'xai',
            provider_label: '', // falls back to provider for the sort key
          }),
          // The §2.1 guarantee: a FULL value the server failed to redact dies here.
          LEAKED_API_KEY: row({
            is_set: true,
            redacted_value: 'sk-live-FULLVALUE-NEVER-RENDER-9999',
            provider: 'leaky',
            provider_label: 'Leaky',
            channel_managed: 'yes', // coerced to Boolean, row KEPT (panel filters)
          }),
          // Nameless/blank keys and non-object rows are dropped.
          '   ': row({ is_set: true }),
          '': row({ is_set: true }),
          JUNK_ROW: 'not-an-object',
          NULL_ROW: null,
          // A custom .env row (config_env.py:323-329 shape).
          MY_CUSTOM_VAR: row({
            is_set: true,
            redacted_value: '«redacted-secret»',
            category: 'custom',
            custom: true,
            is_password: true,
          }),
        },
      },
    ],
  ]);
  const r = await envListRest(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.data.vars.map((v) => v.name),
    // sort by (provider_label||provider||category, name):
    // 'Gemini' < 'Leaky' < 'OpenRouter' < 'custom' < 'xai'
    ['GEMINI_API_KEY', 'LEAKED_API_KEY', 'OPENROUTER_API_KEY', 'MY_CUSTOM_VAR', 'XAI_API_KEY'],
  );
  const byName = Object.fromEntries(r.data.vars.map((v) => [v.name, v]));
  assert.equal(byName.OPENROUTER_API_KEY.is_set, true, 'is_set is coerced to Boolean');
  assert.equal(byName.OPENROUTER_API_KEY.provider_primary, true);
  assert.equal(byName.OPENROUTER_API_KEY.redacted_value, '«redacted:sk-p...7890»');
  assert.equal(byName.GEMINI_API_KEY.redacted_value, '***');
  assert.deepEqual(byName.GEMINI_API_KEY.tools, [], 'junk tools coerced to []');
  assert.deepEqual(byName.GEMINI_API_KEY.provider_profiles, []);
  assert.equal(byName.XAI_API_KEY.redacted_value, 'abcd...efgh', 'legacy mask passes');
  // FAIL-CLOSED: the non-allowlisted string is replaced with null while is_set survives.
  assert.equal(
    byName.LEAKED_API_KEY.redacted_value,
    null,
    'a full value can never reach the panel',
  );
  assert.equal(byName.LEAKED_API_KEY.is_set, true, 'is_set is kept when the preview is dropped');
  assert.equal(byName.LEAKED_API_KEY.channel_managed, true);
  assert.equal(byName.MY_CUSTOM_VAR.custom, true);
  assert.equal(byName.MY_CUSTOM_VAR.redacted_value, '«redacted-secret»');
  assert.equal(JSON.stringify(r).includes('NEVER-RENDER'), false, 'the leaked value is nowhere');
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/env?profile=edith',
    'the gateway profile scopes the list',
  );
  assert.equal(f.calls[0].init.method, undefined, 'the list is a plain GET');
  // The caller's pick beats the gateway's; no profile anywhere -> no param.
  const f2 = routeFetch([['/api/env', { status: 200, body: {} }]]);
  await envListRest(gw, { profile: 'joseph' }, { fetchImpl: f2 });
  assert.ok(f2.calls[0].url.endsWith('?profile=joseph'));
  const bare = logsGateway({ tokenCached: 't' });
  const f3 = routeFetch([['/api/env', { status: 200, body: {} }]]);
  const r3 = await envListRest(bare, {}, { fetchImpl: f3 });
  assert.equal(f3.calls[0].url, 'http://127.0.0.1:9120/api/env');
  assert.deepEqual(r3.data, { vars: [] });
  // A non-object body (null/array) reads as no rows, not a crash.
  const f4 = routeFetch([['/api/env', { status: 200, body: null }]]);
  const r4 = await envListRest(gw, {}, { fetchImpl: f4 });
  assert.deepEqual(r4.data, { vars: [] });
  // An invalid-format profile name 400s -> bad_request CARRYING the route's detail.
  const f400 = routeFetch([
    [
      '/api/env',
      {
        status: 400,
        body: {
          detail:
            "'Bad Profile' is not a valid profile name. Use lowercase letters, numbers, '-' or '_'.",
        },
      },
    ],
  ]);
  const br = await envListRest(gw, { profile: 'Bad Profile' }, { fetchImpl: f400 });
  assert.equal(br.error.code, 'bad_request');
  assert.match(br.error.message, /not a valid profile name/);
  // A valid-format but nonexistent profile 404s -> not_found (the stale-pick signal).
  const f404 = routeFetch([
    ['/api/env', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await envListRest(gw, { profile: 'ghost' }, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  assert.match(nf.error.message, /ghost/);
}

// ── envSetKeyRest: PUT single-key merge, local refusals, 400/422/404 mapping ────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    [
      '/api/env',
      { status: 200, body: { ok: true, key: 'OPENAI_API_KEY', config_updates: ['model.api_key'] } },
    ],
  ]);
  const r = await envSetKeyRest(
    gw,
    'OPENAI_API_KEY',
    'sk-test-1234',
    { profile: 'edith' },
    { fetchImpl: f },
  );
  // The reply is the route's echo MINUS config_updates (panel noise) — {key} only, no value.
  assert.deepEqual(r, { ok: true, data: { key: 'OPENAI_API_KEY' } });
  assert.equal(f.calls[0].init.method, 'PUT');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/env?profile=edith');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  // SINGLE-KEY merge wire shape: the body carries exactly one key+value (web_models.py:15-24).
  assert.deepEqual(JSON.parse(f.calls[0].init.body), {
    key: 'OPENAI_API_KEY',
    value: 'sk-test-1234',
  });
  assert.equal(
    JSON.stringify(r).includes('sk-test-1234'),
    false,
    'the value never rides the reply',
  );
  // provider_setup rides when asked (web_models.py:22-24); it is absent otherwise.
  const f2 = routeFetch([['/api/env', { status: 200, body: { ok: true, key: 'K' } }]]);
  await envSetKeyRest(gw, 'K', 'v', { providerSetup: true }, { fetchImpl: f2 });
  assert.deepEqual(JSON.parse(f2.calls[0].init.body), {
    key: 'K',
    value: 'v',
    provider_setup: true,
  });
  // Local refusals with ZERO fetches: empty name, non-string/empty value, every placeholder
  // shape (_common.py:168-176). The masked preview must never touch the wire.
  const f3 = routeFetch([]);
  for (const bad of ['   ', '', null, undefined, 42]) {
    const rr = await envSetKeyRest(gw, bad, 'sk-test-1234', {}, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
    assert.match(rr.error.message, /env var name is required/);
  }
  for (const bad of [null, undefined, 42, {}, [], '', '   ', '\n\t ']) {
    const rr = await envSetKeyRest(gw, 'OPENAI_API_KEY', bad, {}, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
    assert.match(rr.error.message, /key value is required/);
  }
  for (const mask of [
    '«redacted:sk-p...7890»',
    '«redacted-secret»',
    '«redacted-vault-secret»',
    '***',
    'abcd...efgh',
  ]) {
    const rr = await envSetKeyRest(gw, 'OPENAI_API_KEY', mask, {}, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', mask);
    assert.match(rr.error.message, /masked preview/);
  }
  assert.equal(f3.calls.length, 0, 'the refusals never hit the network');
  // Server 400 detail passes through — the writer's ValueErrors cite the KEY, never the value.
  const f400 = routeFetch([
    [
      '/api/env',
      {
        status: 400,
        body: {
          detail:
            "Environment variable 'LD_PRELOAD' is on the writer denylist. Names that influence subprocess execution cannot be persisted.",
        },
      },
    ],
  ]);
  const denied = await envSetKeyRest(gw, 'LD_PRELOAD', 'sk-test-1234', {}, { fetchImpl: f400 });
  assert.equal(denied.error.code, 'bad_request');
  assert.match(denied.error.message, /denylist/);
  // 422 detail NEVER rides through: a pydantic RequestValidationError may echo the input —
  // here as a STRING detail carrying the submitted value, the worst shape.
  const f422 = routeFetch([
    [
      '/api/env',
      { status: 422, body: { detail: "Input error: value 'sk-test-1234' is not a valid string" } },
    ],
  ]);
  const bad = await envSetKeyRest(gw, 'OPENAI_API_KEY', 'sk-test-1234', {}, { fetchImpl: f422 });
  assert.equal(bad.error.code, 'bad_request');
  assert.equal(bad.error.status, 422);
  assert.equal(bad.error.message, 'the Hermes backend rejected the request');
  assert.equal(
    JSON.stringify(bad).includes('sk-test-1234'),
    false,
    'the echoed input never surfaces',
  );
  // An unknown profile 404s -> not_found via sessionScoped.
  const f404 = routeFetch([
    ['/api/env', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await envSetKeyRest(
    gw,
    'OPENAI_API_KEY',
    'sk-test-1234',
    { profile: 'ghost' },
    { fetchImpl: f404 },
  );
  assert.equal(nf.error.code, 'not_found');
  // A 500 ('Internal server error', config_env.py:76-78) rides rest_unreachable.
  const f500 = routeFetch([
    ['/api/env', { status: 500, body: { detail: 'Internal server error' } }],
  ]);
  const down = await envSetKeyRest(gw, 'OPENAI_API_KEY', 'sk-test-1234', {}, { fetchImpl: f500 });
  assert.equal(down.error.code, 'rest_unreachable');
}

// ── token-rotation retry on an env WRITE (body preserved across the retry) ────────────────────────
{
  const gw = logsGateway({ tokenCached: 'stale' });
  let n = 0;
  let retriedBody = null;
  const f = async (url, init) => {
    n += 1;
    const first = n === 1;
    if (!first) retriedBody = init.body;
    const body = first
      ? { detail: 'expired' }
      : { ok: true, key: 'OPENAI_API_KEY', config_updates: [] };
    return {
      ok: !first,
      status: first ? 401 : 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const r = await envSetKeyRest(gw, 'OPENAI_API_KEY', 'sk-rotated-5678', {}, { fetchImpl: f });
  assert.equal(r.ok, true, 'the retry with the rotated token succeeds');
  assert.deepEqual(r.data, { key: 'OPENAI_API_KEY' });
  assert.equal(n, 2, 'one 401 + one retry');
  assert.equal(gw.token, 'tok-html', 'the rotated token is re-cached');
  assert.deepEqual(
    JSON.parse(retriedBody),
    { key: 'OPENAI_API_KEY', value: 'sk-rotated-5678' },
    'body preserved',
  );
}

// ── envValidateKeyRest: POST body, no profile anywhere, timeout tier, probe-as-data ───────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    ['/api/providers/validate', { status: 200, body: { ok: true, reachable: true, message: '' } }],
  ]);
  const r = await envValidateKeyRest(
    gw,
    'OPENROUTER_API_KEY',
    'sk-test-1234',
    {},
    { fetchImpl: f },
  );
  assert.deepEqual(r, { ok: true, data: { probe: { ok: true, reachable: true, message: '' } } });
  assert.equal(f.calls[0].init.method, 'POST');
  // NO profile rides anywhere: the route takes no profile param (config_env.py:1011).
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/providers/validate');
  assert.equal(f.calls[0].url.includes('profile'), false);
  const body = JSON.parse(f.calls[0].init.body);
  assert.deepEqual(body, { key: 'OPENROUTER_API_KEY', value: 'sk-test-1234', api_key: '' });
  assert.equal('profile' in body, false, 'the body carries no profile either');
  // The optional bearer rides api_key when the caller passes one.
  const f2 = routeFetch([
    ['/api/providers/validate', { status: 200, body: { ok: true, reachable: true, message: '' } }],
  ]);
  await envValidateKeyRest(
    gw,
    'OPENAI_BASE_URL',
    'http://localhost:8000',
    { apiKey: 'bearer-x' },
    { fetchImpl: f2 },
  );
  assert.equal(JSON.parse(f2.calls[0].init.body).api_key, 'bearer-x');
  // Probe verdicts are DATA, not errors (mcpTestRest precedent): a rejected key and an
  // unprobed key name both ride through as data.probe.
  const f3 = routeFetch([
    [
      '/api/providers/validate',
      { status: 200, body: { ok: false, reachable: true, message: 'That API key was rejected.' } },
    ],
  ]);
  const rej = await envValidateKeyRest(gw, 'OPENAI_API_KEY', 'sk-bad', {}, { fetchImpl: f3 });
  assert.equal(rej.ok, true);
  assert.deepEqual(rej.data.probe, {
    ok: false,
    reachable: true,
    message: 'That API key was rejected.',
  });
  const f4 = routeFetch([
    ['/api/providers/validate', { status: 200, body: { ok: true, reachable: false, message: '' } }],
  ]);
  const unprobed = await envValidateKeyRest(gw, 'MY_CUSTOM_VAR', 'whatever', {}, { fetchImpl: f4 });
  assert.equal(unprobed.ok, true);
  assert.deepEqual(unprobed.data.probe, { ok: true, reachable: false, message: '' });
  // The base-url branch carries models + resolved_base_url; junk models are filtered out.
  const f5 = routeFetch([
    [
      '/api/providers/validate',
      {
        status: 200,
        body: {
          ok: true,
          reachable: true,
          message: '',
          models: ['gpt-4o', 42, 'llama'],
          resolved_base_url: 'http://localhost:8000/v1',
        },
      },
    ],
  ]);
  const base = await envValidateKeyRest(
    gw,
    'OPENAI_BASE_URL',
    'http://localhost:8000',
    {},
    { fetchImpl: f5 },
  );
  assert.deepEqual(base.data.probe.models, ['gpt-4o', 'llama']);
  assert.equal(base.data.probe.resolved_base_url, 'http://localhost:8000/v1');
  // Local refusals with ZERO fetches (same shapes as the set path).
  const f6 = routeFetch([]);
  for (const bad of ['', null, 42]) {
    const rr = await envValidateKeyRest(gw, bad, 'sk-test-1234', {}, { fetchImpl: f6 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  for (const mask of ['«redacted:sk-p...7890»', '***', 'abcd...efgh']) {
    const rr = await envValidateKeyRest(gw, 'OPENAI_API_KEY', mask, {}, { fetchImpl: f6 });
    assert.equal(rr.error.code, 'bad_request', mask);
    assert.match(rr.error.message, /masked preview/);
  }
  const empty = await envValidateKeyRest(gw, 'OPENAI_API_KEY', '  ', {}, { fetchImpl: f6 });
  assert.equal(empty.error.code, 'bad_request');
  assert.equal(f6.calls.length, 0, 'the refusals never hit the network');
  // 422/4xx/5xx surface NO server detail — the request body carries the value (§2.3).
  const f422 = routeFetch([
    [
      '/api/providers/validate',
      {
        status: 422,
        body: { detail: "Input error: value 'sk-secret-echo' is not a valid string" },
      },
    ],
  ]);
  const e422 = await envValidateKeyRest(
    gw,
    'OPENAI_API_KEY',
    'sk-secret-echo',
    {},
    { fetchImpl: f422 },
  );
  assert.equal(e422.error.code, 'bad_request');
  assert.equal(e422.error.message, 'the Hermes backend could not validate the key');
  assert.equal(JSON.stringify(e422).includes('sk-secret-echo'), false);
  const f500 = routeFetch([
    ['/api/providers/validate', { status: 500, body: { detail: 'boom sk-secret-echo' } }],
  ]);
  const e500 = await envValidateKeyRest(
    gw,
    'OPENAI_API_KEY',
    'sk-secret-echo',
    {},
    { fetchImpl: f500 },
  );
  assert.equal(e500.error.code, 'rest_unreachable');
  assert.equal(e500.error.message, 'the Hermes backend could not validate the key');
  assert.equal(JSON.stringify(e500).includes('sk-secret-echo'), false);
  // A surviving 401 keeps gatewayRest's fixed house text (rest_unauthorized).
  const gw2 = logsGateway({ tokenCached: 'stale' });
  const f401 = async () => ({
    ok: false,
    status: 401,
    json: async () => ({}),
    text: async () => '{}',
  });
  const e401 = await envValidateKeyRest(
    gw2,
    'OPENAI_API_KEY',
    'sk-test-1234',
    {},
    { fetchImpl: f401 },
  );
  assert.equal(e401.error.code, 'rest_unauthorized');
  assert.match(e401.error.message, /rejected twice/);
}

// ── envValidateKeyRest timeout tier: default 20s, clamp [1, 600_000], junk falls back ─────────────
{
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([
    ['/api/providers/validate', { status: 200, body: { ok: true, reachable: false, message: '' } }],
  ]);
  const realTimeout = AbortSignal.timeout;
  const budgets = [];
  AbortSignal.timeout = (ms) => {
    budgets.push(ms);
    return realTimeout(ms);
  };
  try {
    await envValidateKeyRest(gw, 'K', 'v', {}, { fetchImpl: f });
    assert.equal(budgets.at(-1), 20_000, 'the default validate budget is 20s');
    await envValidateKeyRest(gw, 'K', 'v', { timeoutMs: 45_000 }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 45_000, 'an explicit budget rides through');
    await envValidateKeyRest(gw, 'K', 'v', { timeoutMs: 'abc' }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 20_000, 'junk falls back to the default');
    await envValidateKeyRest(gw, 'K', 'v', { timeoutMs: 99_999_999 }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 600_000, 'the budget clamps at 10 minutes');
    await envValidateKeyRest(gw, 'K', 'v', { timeoutMs: 0 }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 1, 'the budget floors at 1ms');
    // The write paths ride the default REST tier (5s), not the validate tier.
    await envSetKeyRest(
      gw,
      'K',
      'v',
      {},
      { fetchImpl: routeFetch([['/api/env', { status: 200, body: { ok: true, key: 'K' } }]]) },
    );
    assert.equal(budgets.at(-1), 5_000, 'the write paths ride the default 5s REST tier');
  } finally {
    AbortSignal.timeout = realTimeout;
  }
}

// ── envRemoveKeyRest: DELETE-with-body, minimal echo, 404/422 mapping ─────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    [
      '/api/env',
      {
        status: 200,
        body: {
          ok: true,
          key: 'OPENAI_API_KEY',
          removed: true,
          pool_pruned: 1,
          providers: ['openai'],
          config_scrubbed: [],
          found: true,
        },
      },
    ],
  ]);
  const r = await envRemoveKeyRest(gw, 'OPENAI_API_KEY', { profile: 'edith' }, { fetchImpl: f });
  // The minimal {key} echo — the lifecycle detail is panel noise, the refetch is the truth.
  assert.deepEqual(r, { ok: true, data: { key: 'OPENAI_API_KEY' } });
  assert.equal(f.calls[0].init.method, 'DELETE');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/env?profile=edith');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { key: 'OPENAI_API_KEY' });
  // A 200 carrying found:false (which the real route never sends — it 404s) is tolerated.
  const f2 = routeFetch([
    ['/api/env', { status: 200, body: { ok: true, key: 'K', found: false } }],
  ]);
  const tolerated = await envRemoveKeyRest(gw, 'K', {}, { fetchImpl: f2 });
  assert.deepEqual(tolerated, { ok: true, data: { key: 'K' } });
  // Empty name -> local bad_request, ZERO fetches.
  const f3 = routeFetch([]);
  for (const bad of ['   ', '', null, 42]) {
    const rr = await envRemoveKeyRest(gw, bad, {}, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  assert.equal(f3.calls.length, 0, 'the refusal never hits the network');
  // The route 404s '<key>' not found in .env -> not_found (the stale-row signal).
  const f404 = routeFetch([
    ['/api/env', { status: 404, body: { detail: "'GHOST_KEY' not found in .env" } }],
  ]);
  const nf = await envRemoveKeyRest(gw, 'GHOST_KEY', {}, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  assert.match(nf.error.message, /not found/);
  // 422 detail never rides through (the body carries the key name; stay uniform with set).
  const f422 = routeFetch([
    ['/api/env', { status: 422, body: { detail: [{ msg: 'key', input: 'sk-secret-echo' }] } }],
  ]);
  const e422 = await envRemoveKeyRest(gw, 'OPENAI_API_KEY', {}, { fetchImpl: f422 });
  assert.equal(e422.error.code, 'bad_request');
  assert.equal(e422.error.message, 'the Hermes backend rejected the request');
  assert.equal(JSON.stringify(e422).includes('sk-secret-echo'), false);
}

// ── env hygiene (§2.3): a fixture secret rides ONLY request bodies — never a reply, URL or log ────
{
  const FIXTURE = 'sk-fixture-NEVERLOG-1234567890abcdef';
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const bodies = [];
  const urls = [];
  const f = routeFetch([
    ['/api/env', { status: 200, body: { ok: true, key: 'OPENAI_API_KEY', config_updates: [] } }],
    ['/api/providers/validate', { status: 200, body: { ok: true, reachable: true, message: '' } }],
  ]);
  const logged = [];
  const realLog = console.log;
  const realWarn = console.warn;
  const realError = console.error;
  console.log = (...a) => logged.push(a.map(String).join(' '));
  console.warn = (...a) => logged.push(a.map(String).join(' '));
  console.error = (...a) => logged.push(a.map(String).join(' '));
  let setR;
  let valR;
  try {
    const wrapped = async (url, init) => {
      urls.push(String(url));
      if (init?.body != null) bodies.push(String(init.body));
      return f(url, init);
    };
    setR = await envSetKeyRest(
      gw,
      'OPENAI_API_KEY',
      FIXTURE,
      { profile: 'edith' },
      { fetchImpl: wrapped },
    );
    valR = await envValidateKeyRest(gw, 'OPENAI_API_KEY', FIXTURE, {}, { fetchImpl: wrapped });
  } finally {
    console.log = realLog;
    console.warn = realWarn;
    console.error = realError;
  }
  assert.equal(setR.ok, true);
  assert.equal(valR.ok, true);
  // (a) no returned result/error object contains the fixture as a substring.
  const replies = JSON.stringify([setR, valR]);
  assert.equal(replies.includes(FIXTURE), false, 'the fixture never rides a reply');
  // (b) the fetch recorder sees it ONLY in the PUT/validate request bodies.
  assert.equal(bodies.length, 2, 'both writes carried a body');
  assert.equal(
    bodies.some((b) => b.includes(FIXTURE)),
    true,
  );
  assert.equal(
    urls.some((u) => u.includes(FIXTURE)),
    false,
    'the fixture never rides a URL',
  );
  // (c) stubbed console output captured nothing containing it.
  assert.equal(
    logged.some((l) => l.includes(FIXTURE)),
    false,
    'the fixture never rides a log line',
  );
}

// ── profilesListRest: machine-global roster, no ?profile=, order preserved, row normalization ────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  // The 16-key live row shape (_profile_to_dict, profiles.py:84-100). Deliberately NOT in
  // name order: the wrapper must preserve the server's default-first order, never sort.
  const prow = (o) => ({
    name: '',
    path: '/home/x',
    is_default: false,
    model: null,
    provider: null,
    has_env: false,
    skill_count: 0,
    gateway_running: false,
    description: '',
    description_auto: false,
    display_name: '',
    bot_title: '',
    distribution_name: null,
    distribution_version: null,
    distribution_source: null,
    has_alias: false,
    ...o,
  });
  const f = routeFetch([
    [
      '/api/profiles',
      {
        status: 200,
        body: {
          profiles: [
            prow({
              name: 'default',
              is_default: 1,
              gateway_running: 1,
              has_env: 1,
              skill_count: 204,
            }),
            prow({
              name: 'zeta',
              description: 'zzz',
              display_name: 'Zeta',
              has_alias: 1,
              model: 'm',
              provider: 'p',
              distribution_name: 'd',
              distribution_version: '1.0',
              distribution_source: 'hub',
            }),
            // The fallback directory-scan shape (web_server_profiles.py:145-158): 15 keys,
            // NO display_name, and junk/negative skill_count values.
            {
              name: 'alpha',
              path: '/home/alpha',
              is_default: false,
              model: null,
              provider: null,
              has_env: false,
              skill_count: 'junk',
              gateway_running: false,
              description: '',
              description_auto: false,
              bot_title: '',
              distribution_name: null,
              distribution_version: null,
              distribution_source: null,
              has_alias: false,
            },
            prow({ name: 'neg', skill_count: -4 }),
            prow({ name: '   ' }), // blank name — dropped
            { description: 'nameless' }, // nameless — dropped
            'junk', // non-object — dropped
            null, // null — dropped
          ],
        },
      },
    ],
  ]);
  const r = await profilesListRest(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.data.profiles.map((p) => p.name),
    ['default', 'zeta', 'alpha', 'neg'],
    'the server order is preserved (default first, no sort)',
  );
  // MACHINE-GLOBAL: the URL is exactly /api/profiles — no ?profile= even though the
  // gateway carries a profile pick (unlike skills/mcp/env).
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/profiles');
  assert.equal(f.calls[0].url.includes('?'), false, 'the roster takes no query params at all');
  assert.equal(f.calls[0].init.method, undefined, 'the list is a plain GET');
  const byName = Object.fromEntries(r.data.profiles.map((p) => [p.name, p]));
  assert.equal(byName.default.is_default, true, 'flags are coerced to Boolean');
  assert.equal(byName.default.gateway_running, true);
  assert.equal(byName.default.has_env, true);
  assert.equal(byName.default.skill_count, 204);
  assert.equal(byName.zeta.display_name, 'Zeta');
  assert.equal(byName.zeta.has_alias, true);
  assert.equal(byName.zeta.model, 'm', 'pass-through keys ride');
  assert.equal(byName.zeta.distribution_name, 'd');
  assert.equal(byName.zeta.distribution_version, '1.0');
  assert.equal(byName.zeta.distribution_source, 'hub');
  // The fallback row: display_name defaults to '' (and the key is present), junk → 0.
  assert.equal(byName.alpha.display_name, '');
  assert.equal('display_name' in byName.alpha, true);
  assert.equal(byName.alpha.skill_count, 0, 'junk skill_count falls back to 0');
  assert.equal(byName.neg.skill_count, 0, 'negative skill_count clamps to 0');
  // A bare-array body is tolerated; a non-array body reads as no rows.
  const f2 = routeFetch([['/api/profiles', { status: 200, body: [prow({ name: 'solo' })] }]]);
  const r2 = await profilesListRest(gw, {}, { fetchImpl: f2 });
  assert.deepEqual(
    r2.data.profiles.map((p) => p.name),
    ['solo'],
  );
  const f3 = routeFetch([['/api/profiles', { status: 200, body: null }]]);
  const r3 = await profilesListRest(gw, {}, { fetchImpl: f3 });
  assert.deepEqual(r3.data, { profiles: [] });
  // 401 surviving the retry is rest_unauthorized; a 500 is rest_unreachable with detail.
  const gw2 = logsGateway({ tokenCached: 'stale' });
  const f401 = async () => ({
    ok: false,
    status: 401,
    json: async () => ({}),
    text: async () => '{}',
  });
  const e401 = await profilesListRest(gw2, {}, { fetchImpl: f401 });
  assert.equal(e401.error.code, 'rest_unauthorized');
  const f500 = routeFetch([['/api/profiles', { status: 500, body: { detail: 'roster boom' } }]]);
  const down = await profilesListRest(gw, {}, { fetchImpl: f500 });
  assert.equal(down.error.code, 'rest_unreachable');
  assert.match(down.error.message, /roster boom/);
}

// ── profileGetSoulRest: GET {name}/soul, {content, exists} passthrough, 400/404/500 mapping ──────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    ['/api/profiles/edith/soul', { status: 200, body: { content: 'a soul', exists: true } }],
  ]);
  const r = await profileGetSoulRest(gw, 'edith', { fetchImpl: f });
  assert.deepEqual(r, { ok: true, data: { content: 'a soul', exists: true } });
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/profiles/edith/soul',
    'no ?profile= on a profiles route',
  );
  assert.equal(f.calls[0].init.method, undefined, 'the read is a plain GET');
  // A missing SOUL.md is {content:'', exists:false} — data, not an error.
  const f2 = routeFetch([
    ['/api/profiles/karen/soul', { status: 200, body: { content: '', exists: false } }],
  ]);
  const r2 = await profileGetSoulRest(gw, 'karen', { fetchImpl: f2 });
  assert.deepEqual(r2.data, { content: '', exists: false });
  // Empty name -> local bad_request, ZERO fetches.
  const f3 = routeFetch([]);
  for (const bad of ['  ', '', null, 42]) {
    const rr = await profileGetSoulRest(gw, bad, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  assert.equal(f3.calls.length, 0, 'the refusal never hits the network');
  // Unknown profile 404s -> not_found; an invalid name 400s with the naming-rule text.
  const f404 = routeFetch([
    ['/api/profiles/', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await profileGetSoulRest(gw, 'ghost', { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  assert.match(nf.error.message, /ghost/);
  const f400 = routeFetch([
    [
      '/api/profiles/',
      {
        status: 400,
        body: {
          detail:
            "'Bad Name!' is not a valid profile name. Use lowercase letters, numbers, '-' or '_'.",
        },
      },
    ],
  ]);
  const bad = await profileGetSoulRest(gw, 'Bad Name!', { fetchImpl: f400 });
  assert.equal(bad.error.code, 'bad_request');
  assert.match(bad.error.message, /not a valid profile name/);
  // A read OSError 500s -> rest_unreachable CARRYING the route's detail.
  const f500 = routeFetch([
    [
      '/api/profiles/',
      { status: 500, body: { detail: 'Could not read SOUL.md: permission denied' } },
    ],
  ]);
  const down = await profileGetSoulRest(gw, 'edith', { fetchImpl: f500 });
  assert.equal(down.error.code, 'rest_unreachable');
  assert.match(down.error.message, /Could not read SOUL\.md/);
}

// ── profileSetSoulRest: PUT {content}, '' clears, local refusals, 422 echo-absent ────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([['/api/profiles/edith/soul', { status: 200, body: { ok: true } }]]);
  const r = await profileSetSoulRest(gw, 'edith', 'a new soul', { fetchImpl: f });
  assert.deepEqual(r, { ok: true, data: { name: 'edith' } });
  assert.equal(f.calls[0].init.method, 'PUT');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/profiles/edith/soul');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { content: 'a new soul' });
  // '' is LEGAL — it clears the soul and is SENT (web_models.py ProfileSoulUpdate).
  const f2 = routeFetch([['/api/profiles/edith/soul', { status: 200, body: { ok: true } }]]);
  const cleared = await profileSetSoulRest(gw, 'edith', '', { fetchImpl: f2 });
  assert.equal(cleared.ok, true);
  assert.deepEqual(JSON.parse(f2.calls[0].init.body), { content: '' }, "'' rides the wire");
  // Local refusals with ZERO fetches: empty name; non-string content.
  const f3 = routeFetch([]);
  for (const bad of ['  ', '', null, 42]) {
    const rr = await profileSetSoulRest(gw, bad, 'text', { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  for (const bad of [null, undefined, 42, {}, []]) {
    const rr = await profileSetSoulRest(gw, 'edith', bad, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  assert.equal(f3.calls.length, 0, 'the refusals never hit the network');
  // 422 detail NEVER rides through: pydantic can echo the submitted soul content.
  const LEAK = 'NEVER-RENDER-soul-content-9f3a';
  const f422 = routeFetch([
    [
      '/api/profiles/edith/soul',
      { status: 422, body: { detail: `Input error: content '${LEAK}' is not a valid string` } },
    ],
  ]);
  const e422 = await profileSetSoulRest(gw, 'edith', LEAK, { fetchImpl: f422 });
  assert.equal(e422.error.code, 'bad_request');
  assert.equal(e422.error.status, 422);
  assert.equal(e422.error.message, 'the Hermes backend rejected the request');
  assert.equal(JSON.stringify(e422).includes(LEAK), false, 'the echoed content never surfaces');
  // 404 -> not_found; a write OSError 500 -> rest_unreachable with the detail.
  const f404 = routeFetch([
    ['/api/profiles/', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await profileSetSoulRest(gw, 'ghost', 'text', { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  const f500 = routeFetch([
    ['/api/profiles/', { status: 500, body: { detail: 'Could not write SOUL.md: disk full' } }],
  ]);
  const down = await profileSetSoulRest(gw, 'edith', 'text', { fetchImpl: f500 });
  assert.equal(down.error.code, 'rest_unreachable');
  assert.match(down.error.message, /Could not write SOUL\.md/);
}

// ── profileSetDescriptionRest: PUT {description}, trimmed echo, local refusals ───────────────────
{
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([
    [
      '/api/profiles/edith/description',
      {
        status: 200,
        body: { ok: true, description: 'A routed work profile', description_auto: false },
      },
    ],
  ]);
  const r = await profileSetDescriptionRest(gw, 'edith', '  A routed work profile  ', {
    fetchImpl: f,
  });
  // Trimmed locally for echo fidelity (the server strips anyway, profiles.py:1048).
  assert.deepEqual(r, {
    ok: true,
    data: { name: 'edith', description: 'A routed work profile' },
  });
  assert.equal(f.calls[0].init.method, 'PUT');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/profiles/edith/description');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { description: 'A routed work profile' });
  // '' clears (the server stores the empty text; description_auto is forced false there).
  const f2 = routeFetch([
    [
      '/api/profiles/edith/description',
      { status: 200, body: { ok: true, description: '', description_auto: false } },
    ],
  ]);
  const cleared = await profileSetDescriptionRest(gw, 'edith', '', { fetchImpl: f2 });
  assert.deepEqual(cleared.data, { name: 'edith', description: '' });
  // Local refusals with ZERO fetches.
  const f3 = routeFetch([]);
  for (const bad of ['  ', '', null]) {
    const rr = await profileSetDescriptionRest(gw, bad, 'text', { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  for (const bad of [null, undefined, 42, {}]) {
    const rr = await profileSetDescriptionRest(gw, 'edith', bad, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  assert.equal(f3.calls.length, 0, 'the refusals never hit the network');
  // 404 -> not_found.
  const f404 = routeFetch([
    ['/api/profiles/', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await profileSetDescriptionRest(gw, 'ghost', 'text', { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
}

// ── profileRenameRest: PATCH {new_name}, same-name zero-fetch, default displayName echo ──────────
{
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([
    ['/api/profiles/', { status: 200, body: { ok: true, name: 'edwin', path: '/home/edwin' } }],
  ]);
  const r = await profileRenameRest(gw, 'edith', 'edwin', {}, { fetchImpl: f });
  assert.deepEqual(
    r,
    { ok: true, data: { name: 'edwin' } },
    'a named rename carries no displayName',
  );
  assert.equal(f.calls[0].init.method, 'PATCH');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/profiles/edith');
  assert.equal(f.calls[0].url.includes('profile='), false, 'no ?profile= on a profiles route');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { new_name: 'edwin' });
  // The default profile's rename answers display_name (profiles.py:979-980).
  const f2 = routeFetch([
    [
      '/api/profiles/',
      {
        status: 200,
        body: { ok: true, name: 'default', display_name: 'Home profile', path: '/home/x' },
      },
    ],
  ]);
  const d = await profileRenameRest(gw, 'default', 'Home profile', {}, { fetchImpl: f2 });
  assert.deepEqual(d, { ok: true, data: { name: 'default', displayName: 'Home profile' } });
  // Local refusals with ZERO fetches: empty name/newName; trimmed same-name.
  const f3 = routeFetch([]);
  for (const bad of ['  ', '', null]) {
    const rr = await profileRenameRest(gw, bad, 'x1', {}, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
    const rr2 = await profileRenameRest(gw, 'edith', bad, {}, { fetchImpl: f3 });
    assert.equal(rr2.error.code, 'bad_request', String(bad));
  }
  const same = await profileRenameRest(gw, ' edith ', 'edith', {}, { fetchImpl: f3 });
  assert.equal(same.error.code, 'bad_request');
  assert.match(same.error.message, /already the profile's name/);
  assert.equal(f3.calls.length, 0, 'the refusals never hit the network');
  // 400 collision text passes through; 404 -> not_found; the owner-wait 500 rides its detail.
  const f400 = routeFetch([
    [
      '/api/profiles/',
      {
        status: 400,
        body: {
          detail:
            "A profile named 'edith' already exists. Choose a different name, or remove the existing profile first.",
        },
      },
    ],
  ]);
  const clash = await profileRenameRest(gw, 'jarvis', 'edith', {}, { fetchImpl: f400 });
  assert.equal(clash.error.code, 'bad_request');
  assert.match(clash.error.message, /already exists/);
  const f404 = routeFetch([
    ['/api/profiles/', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await profileRenameRest(gw, 'ghost', 'x1', {}, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  const f500 = routeFetch([
    [
      '/api/profiles/',
      {
        status: 500,
        body: {
          detail: 'a running gateway still owns this profile; retry the rename once it settles',
        },
      },
    ],
  ]);
  const down = await profileRenameRest(gw, 'jarvis', 'x1', {}, { fetchImpl: f500 });
  assert.equal(down.error.code, 'rest_unreachable');
  assert.match(down.error.message, /retry the rename once it settles/);
}

// ── profileRemoveRest: DELETE no body, settlement 200 is ok DATA, 400/404 mapping ────────────────
{
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([
    ['/api/profiles/', { status: 200, body: { ok: true, path: '/home/karen' } }],
  ]);
  const r = await profileRemoveRest(gw, 'karen', {}, { fetchImpl: f });
  assert.deepEqual(r, { ok: true, data: { name: 'karen' } });
  assert.equal(f.calls[0].init.method, 'DELETE');
  assert.equal(f.calls[0].init.body, undefined, 'the delete route takes no body');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/profiles/karen');
  // SETTLEMENT PENDING is ok:true DATA, never an error (profiles.py:999-1001).
  const f2 = routeFetch([
    [
      '/api/profiles/',
      {
        status: 200,
        body: {
          ok: true,
          path: '/home/karen',
          identity_settled: false,
          settlement_pending: true,
          retry_command: 'hermes profile purge-identity karen',
        },
      },
    ],
  ]);
  const settle = await profileRemoveRest(gw, 'karen', {}, { fetchImpl: f2 });
  assert.equal(settle.ok, true, 'settlement_pending rides as ok data, not an error');
  assert.deepEqual(settle.data, {
    name: 'karen',
    settlementPending: true,
    retryCommand: 'hermes profile purge-identity karen',
  });
  // Empty name -> local bad_request, ZERO fetches.
  const f3 = routeFetch([]);
  for (const bad of ['  ', '', null, 42]) {
    const rr = await profileRemoveRest(gw, bad, {}, { fetchImpl: f3 });
    assert.equal(rr.error.code, 'bad_request', String(bad));
  }
  assert.equal(f3.calls.length, 0, 'the refusal never hits the network');
  // The default refusal 400s with the server's text; unknown 404s -> not_found.
  const f400 = routeFetch([
    [
      '/api/profiles/',
      {
        status: 400,
        body: {
          detail:
            'Cannot delete the default profile (~/.hermes).\nTo remove everything, use: hermes uninstall',
        },
      },
    ],
  ]);
  const refused = await profileRemoveRest(gw, 'default', {}, { fetchImpl: f400 });
  assert.equal(refused.error.code, 'bad_request');
  assert.match(refused.error.message, /Cannot delete the default profile/);
  const f404 = routeFetch([
    ['/api/profiles/', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await profileRemoveRest(gw, 'ghost', {}, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
}

// ── profiles op tier: rename/delete default 20s + clamp [1, 600_000]; reads ride the 5s tier ─────
{
  const gw = logsGateway({ tokenCached: 't' });
  const f = routeFetch([['/api/profiles/', { status: 200, body: { ok: true, name: 'x2' } }]]);
  const realTimeout = AbortSignal.timeout;
  const budgets = [];
  AbortSignal.timeout = (ms) => {
    budgets.push(ms);
    return realTimeout(ms);
  };
  try {
    await profileRenameRest(gw, 'x', 'x2', {}, { fetchImpl: f });
    assert.equal(budgets.at(-1), 20_000, 'the rename default budget is 20s');
    await profileRenameRest(gw, 'x', 'x2', { timeoutMs: 45_000 }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 45_000, 'an explicit budget rides through');
    await profileRenameRest(gw, 'x', 'x2', { timeoutMs: 'abc' }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 20_000, 'junk falls back to the default');
    await profileRenameRest(gw, 'x', 'x2', { timeoutMs: 99_999_999 }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 600_000, 'the budget clamps at 10 minutes');
    await profileRenameRest(gw, 'x', 'x2', { timeoutMs: 0 }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 1, 'the budget floors at 1ms');
    await profileRemoveRest(gw, 'x', {}, { fetchImpl: f });
    assert.equal(budgets.at(-1), 20_000, 'the delete default budget is 20s');
    await profileRemoveRest(gw, 'x', { timeoutMs: 99_999_999 }, { fetchImpl: f });
    assert.equal(budgets.at(-1), 600_000);
    // The roster + soul/description reads and writes ride the default 5s REST tier.
    const f5 = routeFetch([['/api/profiles', { status: 200, body: { profiles: [] } }]]);
    await profilesListRest(gw, {}, { fetchImpl: f5 });
    assert.equal(budgets.at(-1), 5_000, 'the roster rides the default 5s REST tier');
    await profileGetSoulRest(gw, 'x', { fetchImpl: f });
    assert.equal(budgets.at(-1), 5_000);
    await profileSetSoulRest(gw, 'x', 'v', { fetchImpl: f });
    assert.equal(budgets.at(-1), 5_000, 'the soul write rides the default tier');
    await profileSetDescriptionRest(gw, 'x', 'v', { fetchImpl: f });
    assert.equal(budgets.at(-1), 5_000);
  } finally {
    AbortSignal.timeout = realTimeout;
  }
}

// ── token-rotation retry on a profiles WRITE (body preserved across the retry) ───────────────────
{
  const gw = logsGateway({ tokenCached: 'stale' });
  let n = 0;
  let retriedBody = null;
  const f = async (url, init) => {
    n += 1;
    const first = n === 1;
    if (!first) retriedBody = init.body;
    const body = first ? { detail: 'expired' } : { ok: true };
    return {
      ok: !first,
      status: first ? 401 : 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const r = await profileSetSoulRest(gw, 'edith', 'soul after rotation', { fetchImpl: f });
  assert.equal(r.ok, true, 'the retry with the rotated token succeeds');
  assert.deepEqual(r.data, { name: 'edith' });
  assert.equal(n, 2, 'one 401 + one retry');
  assert.equal(gw.token, 'tok-html', 'the rotated token is re-cached');
  assert.deepEqual(JSON.parse(retriedBody), { content: 'soul after rotation' }, 'body preserved');
}

// ── configGetRest: five-field projection, fail-closed against the unredacted document ────────────
// The live GET /api/config is NOT redacted (config.py:2283 expands ${VAR} refs), so the
// composite reads ONLY the allowlisted dotted paths and builds a fresh result. The fixture
// plants a fake secret under a non-allowlisted key; it must never appear in the result.
const CFG_SECRET = 'sk-NEVER-RENDER-fixture-9f3a';
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  // NOTE: route order matters — '/api/config/defaults' must be listed BEFORE '/api/config'
  // because routeFetch matches by pathname prefix.
  const f = routeFetch([
    [
      '/api/config/defaults',
      {
        status: 200,
        body: {
          timezone: '',
          display: { language: 'en' },
          logging: { level: 'INFO' },
          agent: { gateway_timeout: 1800 },
          max_live_sessions: 16,
          model: { api_key: '' },
        },
      },
    ],
    [
      '/api/config',
      {
        status: 200,
        body: {
          timezone: 'Asia/Taipei',
          display: { language: 'en' },
          logging: { level: 'INFO' },
          agent: { gateway_timeout: 900 },
          max_live_sessions: 8,
          model: { api_key: CFG_SECRET, name: 'gpt-x' },
          security: { redact_secrets: true },
          _config_version: 3,
        },
      },
    ],
  ]);
  const r = await configGetRest(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  const urls = f.calls.map((c) => c.url);
  assert.deepEqual(
    urls,
    [
      'http://127.0.0.1:9120/api/config?profile=edith&include_defaults=true',
      'http://127.0.0.1:9120/api/config/defaults',
    ],
    'the config read is profile-scoped with explicit include_defaults; the defaults read is machine-global (NO ?profile=)',
  );
  assert.deepEqual(
    r.data.fields.map((x) => x.key),
    ['timezone', 'display.language', 'logging.level', 'agent.gateway_timeout', 'max_live_sessions'],
    'the five allowlisted rows in CONFIG_FIELDS order',
  );
  const byKey = Object.fromEntries(r.data.fields.map((x) => [x.key, x]));
  assert.equal(byKey.timezone.value, 'Asia/Taipei');
  assert.equal(byKey.timezone.customized, true, 'set vs the "" default');
  assert.equal(byKey.timezone.label, 'Timezone');
  assert.equal(byKey.timezone.type, 'string');
  assert.ok(byKey.timezone.hint.includes('Asia/Taipei'));
  assert.equal('options' in byKey.timezone, false, 'string rows carry no options');
  assert.equal(byKey['display.language'].value, 'en');
  assert.equal(byKey['display.language'].customized, false, '"en" equals the default');
  assert.equal(byKey['logging.level'].value, 'INFO');
  assert.equal(byKey['logging.level'].customized, false);
  assert.deepEqual(byKey['logging.level'].options, ['DEBUG', 'INFO', 'WARNING', 'ERROR']);
  assert.equal(byKey['agent.gateway_timeout'].value, 900);
  assert.equal(byKey['agent.gateway_timeout'].customized, true, '900 vs the 1800 default');
  assert.equal(byKey.max_live_sessions.value, 8);
  assert.equal(byKey.max_live_sessions.customized, true, '8 vs the 16 default');
  // FAIL-CLOSED (§2.1): the raw document never leaves the composite — the planted secret and
  // every non-allowlisted key are absent from the serialized result.
  const serialized = JSON.stringify(r);
  assert.equal(serialized.includes(CFG_SECRET), false, 'the planted secret is nowhere');
  assert.equal(serialized.includes('gpt-x'), false);
  assert.equal(serialized.includes('redact_secrets'), false);
  assert.equal(serialized.includes('_config_version'), false);
  // The caller's pick beats the gateway's; no profile anywhere -> no param on the config leg.
  const f2 = routeFetch([
    ['/api/config/defaults', { status: 200, body: {} }],
    ['/api/config', { status: 200, body: {} }],
  ]);
  await configGetRest(gw, { profile: 'joseph' }, { fetchImpl: f2 });
  assert.ok(f2.calls[0].url.endsWith('/api/config?profile=joseph&include_defaults=true'));
  const bare = logsGateway({ tokenCached: 't' });
  const f3 = routeFetch([
    ['/api/config/defaults', { status: 200, body: {} }],
    ['/api/config', { status: 200, body: {} }],
  ]);
  const r3 = await configGetRest(bare, {}, { fetchImpl: f3 });
  assert.equal(r3.ok, true);
  assert.equal(f3.calls[0].url, 'http://127.0.0.1:9120/api/config?include_defaults=true');
  // Missing keys and off-type values read as null (the row renders "—"), never customized.
  const f4 = routeFetch([
    ['/api/config/defaults', { status: 200, body: { timezone: '', max_live_sessions: 16 } }],
    ['/api/config', { status: 200, body: { max_live_sessions: 'abc' } }],
  ]);
  const r4 = await configGetRest(gw, {}, { fetchImpl: f4 });
  const by4 = Object.fromEntries(r4.data.fields.map((x) => [x.key, x]));
  assert.equal(by4.timezone.value, null, 'a missing key reads as null');
  assert.equal(by4.timezone.customized, false);
  assert.equal(by4['display.language'].value, null);
  assert.equal(by4.max_live_sessions.value, null, 'an off-type number reads as null');
  assert.equal(by4.max_live_sessions.customized, false);
  // A non-string in a string field reads as null too.
  const f5 = routeFetch([
    ['/api/config/defaults', { status: 200, body: { timezone: '' } }],
    ['/api/config', { status: 200, body: { timezone: 42 } }],
  ]);
  const r5 = await configGetRest(gw, {}, { fetchImpl: f5 });
  assert.equal(r5.data.fields[0].value, null);
  // Error mapping: 400 detail passthrough, 404 -> not_found, 500 -> rest_unreachable.
  const f400 = routeFetch([
    ['/api/config/defaults', { status: 200, body: {} }],
    [
      '/api/config',
      {
        status: 400,
        body: {
          detail:
            "'Bad Profile' is not a valid profile name. Use lowercase letters, numbers, '-' or '_'.",
        },
      },
    ],
  ]);
  const br = await configGetRest(gw, { profile: 'Bad Profile' }, { fetchImpl: f400 });
  assert.equal(br.error.code, 'bad_request');
  assert.match(br.error.message, /not a valid profile name/);
  const f404 = routeFetch([
    ['/api/config/defaults', { status: 200, body: {} }],
    ['/api/config', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await configGetRest(gw, { profile: 'ghost' }, { fetchImpl: f404 });
  assert.equal(nf.error.code, 'not_found');
  assert.match(nf.error.message, /ghost/);
  const f500 = routeFetch([
    ['/api/config/defaults', { status: 200, body: {} }],
    ['/api/config', { status: 500, body: { detail: 'Internal server error' } }],
  ]);
  const down = await configGetRest(gw, {}, { fetchImpl: f500 });
  assert.equal(down.error.code, 'rest_unreachable');
  // A failing defaults leg fails the whole composite too (a half-summary is not a thing).
  const fDef = routeFetch([
    ['/api/config/defaults', { status: 404, body: { detail: 'no route' } }],
    ['/api/config', { status: 200, body: {} }],
  ]);
  const dnf = await configGetRest(gw, {}, { fetchImpl: fDef });
  assert.equal(dnf.error.code, 'not_found');
  // A non-object body reads as an empty document, not a crash.
  const fNull = routeFetch([
    ['/api/config/defaults', { status: 200, body: null }],
    ['/api/config', { status: 200, body: null }],
  ]);
  const rn = await configGetRest(gw, {}, { fetchImpl: fNull });
  assert.equal(rn.ok, true);
  assert.ok(rn.data.fields.every((x) => x.value === null));
}

// ── configGetRest token rotation: one 401 per leg, the fresh token wins ─────────────────────────
{
  const gw = logsGateway({ tokenCached: 'stale' });
  let cfgAttempts = 0;
  const f = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/config/defaults')
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '{}',
      };
    cfgAttempts += 1;
    const body = cfgAttempts === 1 ? { detail: 'expired' } : { timezone: 'UTC' };
    return {
      ok: cfgAttempts !== 1,
      status: cfgAttempts === 1 ? 401 : 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const r = await configGetRest(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true, 'the retry with the rotated token succeeds');
  assert.equal(r.data.fields[0].value, 'UTC');
  assert.equal(cfgAttempts, 2, 'one 401 + one retry on the config leg');
  assert.equal(gw.token, 'tok-html', 'the rotated token is re-cached');
  // Both legs 401 twice -> rest_unauthorized (the house fixed text).
  const gw2 = logsGateway({ tokenCached: 'stale' });
  const f2 = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ detail: 'expired' }),
    text: async () => '{"detail":"expired"}',
  });
  const r2 = await configGetRest(gw2, {}, { fetchImpl: f2 });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'rest_unauthorized');
}

// ── configSetFieldRest: single nested leaf per save, zero-fetch local refusals ───────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([['/api/config', { status: 200, body: { ok: true } }]]);
  // The nested-leaf body shape is EXACT per field (config_env.py:138 deep merge — one leaf).
  const shapes = [
    ['timezone', 'Asia/Taipei', { timezone: 'Asia/Taipei' }],
    ['display.language', 'zh', { display: { language: 'zh' } }],
    ['logging.level', 'DEBUG', { logging: { level: 'DEBUG' } }],
    ['agent.gateway_timeout', 900, { agent: { gateway_timeout: 900 } }],
    ['max_live_sessions', 8, { max_live_sessions: 8 }],
  ];
  for (const [key, value, leaf] of shapes) {
    const rr = routeFetch([['/api/config', { status: 200, body: { ok: true } }]]);
    const res = await configSetFieldRest(gw, key, value, {}, { fetchImpl: rr });
    assert.equal(res.ok, true, key);
    assert.deepEqual(res.data, { key, value }, `${key} echoes {key, value}`);
    assert.equal(rr.calls[0].init.method, 'PUT');
    assert.equal(rr.calls[0].url, 'http://127.0.0.1:9120/api/config?profile=edith');
    assert.equal(rr.calls[0].init.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(rr.calls[0].init.body), { config: leaf }, `${key} body leaf`);
  }
  // Strings are trimmed on the wire AND in the echo; '' is LEGAL (= revert to the default).
  const ft = routeFetch([['/api/config', { status: 200, body: { ok: true } }]]);
  const trimmed = await configSetFieldRest(
    gw,
    'timezone',
    '  Asia/Taipei  ',
    {},
    { fetchImpl: ft },
  );
  assert.deepEqual(trimmed.data, { key: 'timezone', value: 'Asia/Taipei' });
  assert.deepEqual(JSON.parse(ft.calls[0].init.body), { config: { timezone: 'Asia/Taipei' } });
  const fe = routeFetch([['/api/config', { status: 200, body: { ok: true } }]]);
  const empty = await configSetFieldRest(gw, 'timezone', '', {}, { fetchImpl: fe });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.data, { key: 'timezone', value: '' });
  assert.deepEqual(JSON.parse(fe.calls[0].init.body), { config: { timezone: '' } });
  // The caller's pick rides the query; the gateway profile is the fallback.
  const fp = routeFetch([['/api/config', { status: 200, body: { ok: true } }]]);
  await configSetFieldRest(gw, 'max_live_sessions', 4, { profile: 'joseph' }, { fetchImpl: fp });
  assert.ok(fp.calls[0].url.endsWith('/api/config?profile=joseph'));
  // Zero-fetch local refusals: unknown keys (incl. near-misses with whitespace) and the
  // excluded families — model, security.*, approvals.mode, tts/stt — never touch the wire.
  const fr = routeFetch([]);
  for (const bad of [
    'model',
    'model.api_key',
    'security.redact_secrets',
    'approvals.mode',
    'tts.provider',
    'stt.provider',
    'logging.level ',
    ' timezone',
    '',
    null,
    42,
  ]) {
    const res = await configSetFieldRest(gw, bad, 'x', {}, { fetchImpl: fr });
    assert.equal(res.error.code, 'bad_request', String(bad));
    assert.match(res.error.message, /not editable here/);
  }
  // Type refusals per descriptor.
  for (const bad of [42, null, {}, [], true]) {
    const res = await configSetFieldRest(gw, 'timezone', bad, {}, { fetchImpl: fr });
    assert.equal(res.error.code, 'bad_request', String(bad));
    assert.match(res.error.message, /must be text/);
  }
  const longTz = await configSetFieldRest(gw, 'timezone', 'a'.repeat(65), {}, { fetchImpl: fr });
  assert.equal(longTz.error.code, 'bad_request');
  assert.match(longTz.error.message, /too long \(max 64/);
  const longLang = await configSetFieldRest(
    gw,
    'display.language',
    'a'.repeat(33),
    {},
    { fetchImpl: fr },
  );
  assert.match(longLang.error.message, /too long \(max 32/);
  // Select values are case-exact.
  for (const bad of ['debug', 'TRACE', '', 42, null]) {
    const res = await configSetFieldRest(gw, 'logging.level', bad, {}, { fetchImpl: fr });
    assert.equal(res.error.code, 'bad_request', String(bad));
    assert.match(res.error.message, /must be one of: DEBUG, INFO, WARNING, ERROR/);
  }
  // Numbers must be whole and >= 0.
  for (const bad of [-1, -0.5, 1.5, '300', NaN, Infinity, null, true]) {
    const res = await configSetFieldRest(gw, 'agent.gateway_timeout', bad, {}, { fetchImpl: fr });
    assert.equal(res.error.code, 'bad_request', String(bad));
    assert.match(res.error.message, /whole number of 0 or more/);
  }
  assert.equal(fr.calls.length, 0, 'the refusals never hit the network');
  // Boundary values that ARE legal: 0 for both numbers, the 64/32-char caps exactly.
  const fok = routeFetch([['/api/config', { status: 200, body: { ok: true } }]]);
  const zero = await configSetFieldRest(gw, 'agent.gateway_timeout', 0, {}, { fetchImpl: fok });
  assert.equal(zero.ok, true);
  assert.deepEqual(zero.data, { key: 'agent.gateway_timeout', value: 0 });
  const cap = await configSetFieldRest(gw, 'timezone', 'a'.repeat(64), {}, { fetchImpl: fok });
  assert.equal(cap.ok, true);
  // Server errors: 400 detail passthrough, 422 FIXED message (the echo never surfaces),
  // 404 -> not_found, 500 -> rest_unreachable.
  const f400 = routeFetch([
    [
      '/api/config',
      {
        status: 400,
        body: {
          detail:
            "'Bad Profile' is not a valid profile name. Use lowercase letters, numbers, '-' or '_'.",
        },
      },
    ],
  ]);
  const br = await configSetFieldRest(
    gw,
    'timezone',
    'UTC',
    { profile: 'Bad Profile' },
    { fetchImpl: f400 },
  );
  assert.equal(br.error.code, 'bad_request');
  assert.match(br.error.message, /not a valid profile name/);
  const f422 = routeFetch([
    [
      '/api/config',
      { status: 422, body: { detail: `Input error: config '${CFG_SECRET}' rejected` } },
    ],
  ]);
  const e422 = await configSetFieldRest(gw, 'timezone', 'UTC', {}, { fetchImpl: f422 });
  assert.equal(e422.error.code, 'bad_request');
  assert.equal(e422.error.status, 422);
  assert.equal(e422.error.message, 'the Hermes backend rejected the request');
  assert.equal(JSON.stringify(e422).includes(CFG_SECRET), false, 'the echoed input never surfaces');
  const f404 = routeFetch([
    ['/api/config', { status: 404, body: { detail: "Profile 'ghost' does not exist." } }],
  ]);
  const nf = await configSetFieldRest(
    gw,
    'timezone',
    'UTC',
    { profile: 'ghost' },
    { fetchImpl: f404 },
  );
  assert.equal(nf.error.code, 'not_found');
  const f500 = routeFetch([
    ['/api/config', { status: 500, body: { detail: 'Internal server error' } }],
  ]);
  const down = await configSetFieldRest(gw, 'timezone', 'UTC', {}, { fetchImpl: f500 });
  assert.equal(down.error.code, 'rest_unreachable');
}

// ── config timeout tier: both composites ride the 5 s default (no override param exists) ────────
{
  const gw = logsGateway({ tokenCached: 't' });
  const realTimeout = AbortSignal.timeout;
  const budgets = [];
  AbortSignal.timeout = (ms) => {
    budgets.push(ms);
    return realTimeout(ms);
  };
  try {
    const fg = routeFetch([
      ['/api/config/defaults', { status: 200, body: {} }],
      ['/api/config', { status: 200, body: {} }],
    ]);
    await configGetRest(gw, {}, { fetchImpl: fg });
    assert.deepEqual(budgets, [5_000, 5_000], 'both get legs ride the default 5s tier');
    budgets.length = 0;
    const fs2 = routeFetch([['/api/config', { status: 200, body: { ok: true } }]]);
    await configSetFieldRest(gw, 'timezone', 'UTC', {}, { fetchImpl: fs2 });
    assert.deepEqual(budgets, [5_000], 'the set rides the default 5s tier');
  } finally {
    AbortSignal.timeout = realTimeout;
  }
}

// ── token-rotation retry on a config WRITE (body preserved across the retry) ─────────────────────
{
  const gw = logsGateway({ tokenCached: 'stale' });
  let n = 0;
  let retriedBody = null;
  const f = async (url, init) => {
    n += 1;
    const first = n === 1;
    if (!first) retriedBody = init.body;
    const body = first ? { detail: 'expired' } : { ok: true };
    return {
      ok: !first,
      status: first ? 401 : 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const r = await configSetFieldRest(gw, 'agent.gateway_timeout', 600, {}, { fetchImpl: f });
  assert.equal(r.ok, true, 'the retry with the rotated token succeeds');
  assert.deepEqual(r.data, { key: 'agent.gateway_timeout', value: 600 });
  assert.equal(n, 2, 'one 401 + one retry');
  assert.equal(gw.token, 'tok-html', 'the rotated token is re-cached');
  assert.deepEqual(
    JSON.parse(retriedBody),
    { config: { agent: { gateway_timeout: 600 } } },
    'body preserved',
  );
}

// ── config hygiene (§2.1): a fixture secret planted in the GET response rides NO reply, URL,
// request body or log line — the projection is the only guard (§ SECURITY, hermes-gateway.mjs) ────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const urls = [];
  const bodies = [];
  const f = routeFetch([
    [
      '/api/config/defaults',
      { status: 200, body: { timezone: '', model: { api_key: CFG_SECRET } } },
    ],
    [
      '/api/config',
      {
        status: 200,
        body: {
          timezone: 'Asia/Taipei',
          model: { api_key: CFG_SECRET },
          security: { redact_secrets: true },
        },
      },
    ],
  ]);
  const logged = [];
  const realLog = console.log;
  const realWarn = console.warn;
  const realError = console.error;
  console.log = (...a) => logged.push(a.map(String).join(' '));
  console.warn = (...a) => logged.push(a.map(String).join(' '));
  console.error = (...a) => logged.push(a.map(String).join(' '));
  let getr;
  let setr;
  try {
    const wrapped = async (url, init) => {
      urls.push(String(url));
      if (init?.body != null) bodies.push(String(init.body));
      return f(url, init);
    };
    getr = await configGetRest(gw, {}, { fetchImpl: wrapped });
    setr = await configSetFieldRest(gw, 'timezone', 'UTC', {}, { fetchImpl: wrapped });
  } finally {
    console.log = realLog;
    console.warn = realWarn;
    console.error = realError;
  }
  assert.equal(getr.ok, true);
  assert.equal(setr.ok, true);
  // (a) no returned result/error object contains the fixture as a substring.
  const replies = JSON.stringify([getr, setr]);
  assert.equal(replies.includes(CFG_SECRET), false, 'the fixture never rides a reply');
  // (b) the fetch recorder sees request bodies/URLs without it.
  assert.equal(bodies.length, 1, 'only the PUT carried a body');
  assert.equal(
    bodies.some((b) => b.includes(CFG_SECRET)),
    false,
  );
  assert.equal(
    urls.some((u) => u.includes(CFG_SECRET)),
    false,
  );
  // (c) stubbed console output captured nothing containing it.
  assert.equal(
    logged.some((l) => l.includes(CFG_SECRET)),
    false,
    'the fixture never rides a log line',
  );
}

// ── sessionsEmptyCountRest: the "Delete empty (N)" badge read ────────────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([['/api/sessions/empty/count', { status: 200, body: { count: '2' } }]]);
  const r = await sessionsEmptyCountRest(gw, {}, { fetchImpl: f });
  assert.deepEqual(r, { ok: true, data: { count: 2 } }, 'the count coerces through Number');
  assert.equal(
    f.calls[0].url,
    'http://127.0.0.1:9120/api/sessions/empty/count?profile=edith',
    'exact URL + profile-scoped query',
  );
  // No profile anywhere -> no param at all; junk count reads as 0.
  const bare = logsGateway({ tokenCached: 't' });
  const f2 = routeFetch([['/api/sessions/empty/count', { status: 200, body: { count: 'abc' } }]]);
  const r2 = await sessionsEmptyCountRest(bare, { profile: '' }, { fetchImpl: f2 });
  assert.deepEqual(r2, { ok: true, data: { count: 0 } });
  assert.equal(f2.calls[0].url, 'http://127.0.0.1:9120/api/sessions/empty/count');
  // A 404 is the panel's stale signal -> not_found.
  const f404 = routeFetch([
    ['/api/sessions/empty/count', { status: 404, body: { detail: 'no route' } }],
  ]);
  const r404 = await sessionsEmptyCountRest(gw, {}, { fetchImpl: f404 });
  assert.equal(r404.error.code, 'not_found');
}

// ── sessionsHygieneRest: stats + empty-count in one shot, either leg failing fails the pair ──────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    [
      '/api/sessions/stats',
      {
        status: 200,
        body: { total: '3', active_store: 2, archived: 0, messages: 10, by_source: { local: 3 } },
      },
    ],
    ['/api/sessions/empty/count', { status: 200, body: { count: '1' } }],
  ]);
  const r = await sessionsHygieneRest(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, {
    stats: { total: 3, active_store: 2, archived: 0, messages: 10, by_source: { local: 3 } },
    empty: { count: 1 },
  });
  assert.deepEqual(
    f.calls.map((c) => c.url),
    [
      'http://127.0.0.1:9120/api/sessions/stats?profile=edith',
      'http://127.0.0.1:9120/api/sessions/empty/count?profile=edith',
    ],
    'both legs are profile-scoped and carry NO other query params',
  );
  // The caller's pick beats the gateway's; no profile anywhere -> no param on either leg.
  const f2 = routeFetch([
    ['/api/sessions/stats', { status: 200, body: {} }],
    ['/api/sessions/empty/count', { status: 200, body: {} }],
  ]);
  await sessionsHygieneRest(gw, { profile: 'joseph' }, { fetchImpl: f2 });
  assert.ok(f2.calls[0].url.endsWith('/api/sessions/stats?profile=joseph'));
  assert.ok(f2.calls[1].url.endsWith('/api/sessions/empty/count?profile=joseph'));
  const bare = logsGateway({ tokenCached: 't' });
  const f3 = routeFetch([
    ['/api/sessions/stats', { status: 200, body: {} }],
    ['/api/sessions/empty/count', { status: 200, body: {} }],
  ]);
  const r3 = await sessionsHygieneRest(bare, { profile: '' }, { fetchImpl: f3 });
  assert.equal(r3.ok, true);
  assert.equal(f3.calls[0].url, 'http://127.0.0.1:9120/api/sessions/stats');
  assert.equal(f3.calls[1].url, 'http://127.0.0.1:9120/api/sessions/empty/count');
  // EITHER leg failing rides that failure back (sessionScoped on it) — a half-summary is not a thing.
  const fStats404 = routeFetch([
    ['/api/sessions/stats', { status: 404, body: { detail: 'no route' } }],
    ['/api/sessions/empty/count', { status: 200, body: { count: 1 } }],
  ]);
  const rStats = await sessionsHygieneRest(gw, {}, { fetchImpl: fStats404 });
  assert.equal(rStats.error.code, 'not_found');
  const fEmpty503 = routeFetch([
    ['/api/sessions/stats', { status: 200, body: {} }],
    [
      '/api/sessions/empty/count',
      {
        status: 503,
        body: { detail: { error: 'state_db_corrupt', message: 'the store is unreadable' } },
      },
    ],
  ]);
  const rEmpty = await sessionsHygieneRest(gw, {}, { fetchImpl: fEmpty503 });
  assert.equal(rEmpty.error.code, 'rest_corrupt');
}

// ── sessionsDeleteEmptyRest: DELETE no body, {deleted} echo, server-side naming rule ─────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([['/api/sessions/empty', { status: 200, body: { ok: true, deleted: 3 } }]]);
  const r = await sessionsDeleteEmptyRest(gw, {}, { fetchImpl: f });
  assert.deepEqual(r, { ok: true, data: { deleted: 3 } }, "the route's {deleted} echo");
  assert.equal(f.calls[0].init.method, 'DELETE');
  assert.equal(f.calls[0].url, 'http://127.0.0.1:9120/api/sessions/empty?profile=edith');
  assert.equal(f.calls[0].init.body, undefined, 'DELETE carries NO body');
  assert.equal(f.calls[0].init.headers['content-type'], undefined);
  // '' pick with no gateway profile -> the param is omitted and the SERVER's rule decides.
  const bare = logsGateway({ tokenCached: 't' });
  const f2 = routeFetch([['/api/sessions/empty', { status: 200, body: { ok: true, deleted: 0 } }]]);
  const r2 = await sessionsDeleteEmptyRest(bare, { profile: '' }, { fetchImpl: f2 });
  assert.equal(r2.ok, true);
  assert.equal(f2.calls[0].url, 'http://127.0.0.1:9120/api/sessions/empty');
  // Junk deleted count reads as 0.
  const f3 = routeFetch([
    ['/api/sessions/empty', { status: 200, body: { ok: true, deleted: 'x' } }],
  ]);
  const r3 = await sessionsDeleteEmptyRest(gw, {}, { fetchImpl: f3 });
  assert.deepEqual(r3, { ok: true, data: { deleted: 0 } });
  // 400 naming-rule detail rides through verbatim as bad_request (server rule, no local refusal).
  const naming =
    "DELETE /api/sessions/empty requires an explicit profile: this backend serves several profiles, so an unnamed target would act on the wrong profile's data.";
  const f400 = routeFetch([['/api/sessions/empty', { status: 400, body: { detail: naming } }]]);
  const r400 = await sessionsDeleteEmptyRest(bare, { profile: '' }, { fetchImpl: f400 });
  assert.equal(r400.error.code, 'bad_request');
  assert.equal(r400.error.message, naming);
  // 503 state_db_* -> rest_corrupt.
  const f503 = routeFetch([
    [
      '/api/sessions/empty',
      {
        status: 503,
        body: { detail: { error: 'state_db_corrupt', message: 'the store is unreadable' } },
      },
    ],
  ]);
  const r503 = await sessionsDeleteEmptyRest(gw, {}, { fetchImpl: f503 });
  assert.equal(r503.error.code, 'rest_corrupt');
}

// ── sessionsDeleteEmptyRest token rotation: one 401, the fresh token wins (no body to preserve) ──
{
  const gw = logsGateway({ tokenCached: 'stale' });
  let n = 0;
  const f = async () => {
    n += 1;
    const first = n === 1;
    const body = first ? { detail: 'expired' } : { ok: true, deleted: 1 };
    return {
      ok: !first,
      status: first ? 401 : 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const r = await sessionsDeleteEmptyRest(gw, {}, { fetchImpl: f });
  assert.equal(r.ok, true, 'the retry with the rotated token succeeds');
  assert.deepEqual(r.data, { deleted: 1 });
  assert.equal(n, 2, 'one 401 + one retry');
  assert.equal(gw.token, 'tok-html', 'the rotated token is re-cached');
}

// ── sessionsPruneRest: exact body, zero-fetch local refusals, projections, tiers ─────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  // Zero-fetch local refusals: olderDays must be an integer >= 1 — no round-trip for junk.
  const fr = routeFetch([]);
  for (const bad of [0, -5, 1.5, '90', null, undefined, NaN, Infinity, '', true, {}]) {
    const res = await sessionsPruneRest(gw, { olderDays: bad, dryRun: true }, { fetchImpl: fr });
    assert.equal(res.error.code, 'bad_request', String(bad));
    assert.match(res.error.message, /whole number of days, 1 or more/);
  }
  assert.equal(fr.calls.length, 0, 'the refusals never hit the network');
  // The body is EXACTLY {older_than_days, dry_run} (+ profile ONLY when named).
  const fp = routeFetch([
    [
      '/api/sessions/prune',
      {
        status: 200,
        body: {
          ok: true,
          removed: 0,
          matched: 1,
          skipped_open: 0,
          oldest_last_active: 100,
          newest_last_active: 100,
          sessions: [],
        },
      },
    ],
  ]);
  await sessionsPruneRest(
    gw,
    { olderDays: 90, dryRun: true, profile: 'joseph' },
    { fetchImpl: fp },
  );
  assert.equal(fp.calls[0].init.method, 'POST');
  assert.equal(
    fp.calls[0].url,
    'http://127.0.0.1:9120/api/sessions/prune',
    'the query stays empty',
  );
  assert.equal(fp.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(
    JSON.parse(fp.calls[0].init.body),
    { older_than_days: 90, dry_run: true, profile: 'joseph' },
    'named pick rides the BODY (SessionPrune carries profile)',
  );
  const fu = routeFetch([
    [
      '/api/sessions/prune',
      { status: 200, body: { ok: true, removed: 0, matched: 0, skipped_open: 0, sessions: [] } },
    ],
  ]);
  // A gateway WITHOUT a profile + an '' pick -> the key is absent and the SERVER decides.
  const bareGw = logsGateway({ tokenCached: 't' });
  await sessionsPruneRest(bareGw, { olderDays: 30, dryRun: false, profile: '' }, { fetchImpl: fu });
  const unnamed = JSON.parse(fu.calls[0].init.body);
  assert.equal('profile' in unnamed, false, 'the profile key is ABSENT for an unnamed pick');
  assert.deepEqual(unnamed, { older_than_days: 30, dry_run: false });
  // dryRun coerces: anything not === true rides dry_run:false.
  const fd = routeFetch([
    [
      '/api/sessions/prune',
      { status: 200, body: { ok: true, removed: 0, matched: 0, skipped_open: 0, sessions: [] } },
    ],
  ]);
  await sessionsPruneRest(gw, { olderDays: 7, dryRun: 'yes' }, { fetchImpl: fd });
  assert.equal(JSON.parse(fd.calls[0].init.body).dry_run, false);
}

// ── sessionsPruneRest preview projection: 20-row cap, _PRUNE_ROW_KEYS, number coercion ───────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const rows = Array.from({ length: 25 }, (_, i) => ({
    id: `s${i}`,
    source: 'gui',
    title: `Chat ${i}`,
    model: 'gpt-test',
    started_at: 1000 + i,
    last_active: 2000 + i,
    message_count: String(i),
    // Server-side extras that must NOT ride the projection:
    cost_usd: 0.5,
    tokens: 100,
  }));
  rows[3].message_count = 'abc';
  rows[4].started_at = null;
  const f = routeFetch([
    [
      '/api/sessions/prune',
      {
        status: 200,
        body: {
          ok: true,
          removed: 0,
          matched: 25,
          skipped_open: 2,
          oldest_last_active: 2000,
          newest_last_active: 2024,
          oldest_started_at: 1000,
          newest_started_at: 1024,
          sessions: rows,
        },
      },
    ],
  ]);
  const r = await sessionsPruneRest(gw, { olderDays: 90, dryRun: true }, { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.data.matched, 25, 'matched is the authoritative count, not the row cap');
  assert.equal(r.data.skipped_open, 2);
  assert.equal(r.data.oldest_last_active, 2000);
  assert.equal(r.data.newest_last_active, 2024);
  assert.equal(r.data.sessions.length, 20, 'the sample rows cap at 20');
  assert.deepEqual(Object.keys(r.data.sessions[0]), [
    'id',
    'source',
    'title',
    'model',
    'started_at',
    'last_active',
    'message_count',
  ]);
  assert.equal(r.data.sessions[0].message_count, 0, 'numeric strings coerce');
  assert.equal(r.data.sessions[3].message_count, null, 'junk numbers read as null');
  assert.equal(r.data.sessions[4].started_at, null);
  assert.equal(r.data.sessions[0].cost_usd, undefined, 'non-_PRUNE_ROW_KEYS extras never ride');
  // Missing/non-finite scalars read as null, never crash.
  const f2 = routeFetch([
    [
      '/api/sessions/prune',
      {
        status: 200,
        body: {
          ok: true,
          matched: 'abc',
          skipped_open: null,
          oldest_last_active: undefined,
          sessions: 'not-an-array',
        },
      },
    ],
  ]);
  const r2 = await sessionsPruneRest(gw, { olderDays: 90, dryRun: true }, { fetchImpl: f2 });
  assert.deepEqual(r2.data, {
    matched: null,
    skipped_open: null,
    oldest_last_active: null,
    newest_last_active: null,
    sessions: [],
  });
}

// ── sessionsPruneRest real projection + server error mapping ────────────────────────────────────
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const f = routeFetch([
    ['/api/sessions/prune', { status: 200, body: { ok: true, removed: 4, skipped_open: 1 } }],
  ]);
  const r = await sessionsPruneRest(gw, { olderDays: 90, dryRun: false }, { fetchImpl: f });
  assert.deepEqual(r, { ok: true, data: { removed: 4, skipped_open: 1 } });
  // The older_than_days validation 400 and the naming-rule 400 both pass their detail through.
  const fVal = routeFetch([
    ['/api/sessions/prune', { status: 400, body: { detail: 'older_than_days must be >= 1' } }],
  ]);
  const rVal = await sessionsPruneRest(gw, { olderDays: 90, dryRun: false }, { fetchImpl: fVal });
  assert.equal(rVal.error.code, 'bad_request');
  assert.equal(rVal.error.message, 'older_than_days must be >= 1');
  const naming =
    "POST /api/sessions/prune requires an explicit profile: this backend serves several profiles, so an unnamed target would act on the wrong profile's data.";
  const f400 = routeFetch([['/api/sessions/prune', { status: 400, body: { detail: naming } }]]);
  const r400 = await sessionsPruneRest(gw, { olderDays: 90, dryRun: false }, { fetchImpl: f400 });
  assert.equal(r400.error.code, 'bad_request');
  assert.equal(r400.error.message, naming);
  const f503 = routeFetch([
    [
      '/api/sessions/prune',
      {
        status: 503,
        body: { detail: { error: 'state_db_corrupt', message: 'the store is unreadable' } },
      },
    ],
  ]);
  const r503 = await sessionsPruneRest(gw, { olderDays: 90, dryRun: false }, { fetchImpl: f503 });
  assert.equal(r503.error.code, 'rest_corrupt');
}

// ── sessionsPruneRest token rotation: the body survives the retry ───────────────────────────────
{
  const gw = logsGateway({ tokenCached: 'stale' });
  let n = 0;
  let retriedBody = null;
  const f = async (url, init) => {
    n += 1;
    const first = n === 1;
    if (!first) retriedBody = init.body;
    const body = first ? { detail: 'expired' } : { ok: true, removed: 2, skipped_open: 0 };
    return {
      ok: !first,
      status: first ? 401 : 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const r = await sessionsPruneRest(
    gw,
    { olderDays: 45, dryRun: false, profile: 'edith' },
    { fetchImpl: f },
  );
  assert.equal(r.ok, true, 'the retry with the rotated token succeeds');
  assert.deepEqual(r.data, { removed: 2, skipped_open: 0 });
  assert.equal(n, 2, 'one 401 + one retry');
  assert.equal(gw.token, 'tok-html', 'the rotated token is re-cached');
  assert.deepEqual(
    JSON.parse(retriedBody),
    { older_than_days: 45, dry_run: false, profile: 'edith' },
    'body preserved across the retry',
  );
}

// ── store-hygiene timeout tiers: reads 5 s, delete 10 s, preview 10 s, real prune 15 s + clamp ───
{
  const gw = logsGateway({ tokenCached: 't', profile: 'edith' });
  const realTimeout = AbortSignal.timeout;
  const budgets = [];
  AbortSignal.timeout = (ms) => {
    budgets.push(ms);
    return realTimeout(ms);
  };
  try {
    const fr = routeFetch([
      ['/api/sessions/stats', { status: 200, body: {} }],
      ['/api/sessions/empty/count', { status: 200, body: {} }],
    ]);
    await sessionsHygieneRest(gw, {}, { fetchImpl: fr });
    assert.deepEqual(budgets, [5_000, 5_000], 'both hygiene read legs ride the 5s default tier');
    budgets.length = 0;
    await sessionsEmptyCountRest(gw, {}, { fetchImpl: fr });
    assert.equal(budgets.at(-1), 5_000, 'the empty-count read rides the 5s default tier');
    budgets.length = 0;
    const fd = routeFetch([
      ['/api/sessions/empty', { status: 200, body: { ok: true, deleted: 0 } }],
    ]);
    await sessionsDeleteEmptyRest(gw, {}, { fetchImpl: fd });
    assert.equal(budgets.at(-1), 10_000, 'the delete-empty default budget is 10s');
    await sessionsDeleteEmptyRest(gw, {}, { timeoutMs: 45_000, fetchImpl: fd });
    assert.equal(budgets.at(-1), 45_000, 'an explicit budget rides through');
    await sessionsDeleteEmptyRest(gw, {}, { timeoutMs: 'abc', fetchImpl: fd });
    assert.equal(budgets.at(-1), 10_000, 'junk falls back to the default');
    await sessionsDeleteEmptyRest(gw, {}, { timeoutMs: 99_999_999, fetchImpl: fd });
    assert.equal(budgets.at(-1), 600_000, 'the budget clamps at 10 minutes');
    await sessionsDeleteEmptyRest(gw, {}, { timeoutMs: 0, fetchImpl: fd });
    assert.equal(budgets.at(-1), 1, 'the budget floors at 1ms');
    budgets.length = 0;
    const fpv = routeFetch([
      [
        '/api/sessions/prune',
        { status: 200, body: { ok: true, matched: 0, skipped_open: 0, sessions: [] } },
      ],
    ]);
    await sessionsPruneRest(gw, { olderDays: 90, dryRun: true }, { fetchImpl: fpv });
    assert.equal(budgets.at(-1), 10_000, 'the preview default budget is 10s');
    await sessionsPruneRest(gw, { olderDays: 90, dryRun: false }, { fetchImpl: fpv });
    assert.equal(budgets.at(-1), 15_000, 'the real prune default budget is 15s');
    await sessionsPruneRest(
      gw,
      { olderDays: 90, dryRun: false },
      { timeoutMs: 99_999_999, fetchImpl: fpv },
    );
    assert.equal(budgets.at(-1), 600_000);
  } finally {
    AbortSignal.timeout = realTimeout;
  }
}

console.log('hermes gateway tests: passed');
