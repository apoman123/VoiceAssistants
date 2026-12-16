// Unit tests for hermes-gateway.mjs — the WS gateway client + the dedicated-server lifecycle.
// Everything is injected (FakeWebSocket / fake fetch / fake spawn / fake run) so the suite never
// touches the real hermes binary or network; run.mjs also gives each file a fake HOME.
import assert from 'node:assert/strict';
import {
  HermesGateway,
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

console.log('hermes gateway tests: passed');
