// Unit tests for hermes-gateway.mjs — the WS gateway client + the dedicated-server lifecycle.
// Everything is injected (FakeWebSocket / fake fetch / fake spawn / fake run) so the suite never
// touches the real hermes binary or network; run.mjs also gives each file a fake HOME.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  HermesGateway,
  gatewayChatTurn,
  gatewaySessionActivity,
  ensureHermesServer,
  stopHermesServer,
  parseServeStatus,
  hermesServePort,
  hermesServeUrl,
  HERMES_SERVE_DEFAULT_PORT,
} from '../hermes-gateway.mjs';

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
  await assert.rejects(gwNo.fetchToken(), /no __HERMES_SESSION_TOKEN__/);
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
    runImpl: async () => {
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

console.log('hermes gateway tests: passed');
