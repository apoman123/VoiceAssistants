// End-to-end tests for the logs viewer backend: a throwaway node:http server on an ephemeral
// port plays the part of `hermes serve` — dashboard HTML embedding a session token plus a
// token-checked /api/logs — and a real HermesGateway is driven through connect() -> gatewayLogs()
// over real fetch. The WS dial is the only stand-in (this server does not speak WebSocket).
// No real hermes binary, no external network; the server is always closed so run.mjs never
// hangs. The sidekick's action:'logs' envelope is pinned from source the way areaask.test.mjs
// does it, since sidekick.mjs boots the whole app on import.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { HermesGateway, gatewayLogs } from '../hermes-gateway.mjs';

const waitUntil = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

// The WS dial stand-in: connect() only needs onopen plus a deliverable gateway.ready frame.
class FakeWebSocket {
  static last = null;
  constructor(url) {
    this.url = url;
    this.readyState = 1; // OPEN
    FakeWebSocket.last = this;
    queueMicrotask(() => this.onopen && this.onopen());
  }
  send(text) {
    (this.sent ??= []).push(text);
  }
  close() {
    this.readyState = 3;
    this.onclose && this.onclose({ code: 1000, reason: 'test close' });
  }
  receive(obj) {
    this.onmessage && this.onmessage({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) });
  }
}

// A miniature `hermes serve`: the dashboard HTML carries the current token, /api/logs checks the
// X-Hermes-Session-Token header, and `state` flips the scenarios (rotation, missing route, ...).
const FILES = new Set(['agent', 'errors', 'gateway', 'gui', 'desktop', 'update', 'handoff', 'mcp']);
const state = {
  token: 'srv-tok-1',
  hasLogsRoute: true,
  alwaysReject: false,
  lines: {},
  requests: [],
};
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  state.requests.push({
    path: u.pathname,
    query: Object.fromEntries(u.searchParams),
    token: req.headers['x-hermes-session-token'] ?? null,
  });
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (u.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><script>window.__HERMES_SESSION_TOKEN__="${state.token}";</script></html>`);
    return;
  }
  if (u.pathname === '/api/logs' && state.hasLogsRoute) {
    if (state.alwaysReject || req.headers['x-hermes-session-token'] !== state.token)
      return send(401, { error: 'unauthorized' });
    if (u.searchParams.get('level') === 'NOPE') return send(400, { error: 'invalid level' });
    const file = u.searchParams.get('file') ?? 'agent';
    if (!FILES.has(file)) return send(400, { error: `unknown log file "${file}"` });
    return send(200, {
      file,
      lines: state.lines[file] ?? [`[server] ${file} one`, '[server] two'],
    });
  }
  send(404, { error: 'not found' });
});
server.listen(0, '127.0.0.1');
await waitUntil(() => server.listening);
const base = `http://127.0.0.1:${server.address().port}`;

try {
  // ── connect(): the real dashboard read, cached on the gateway ─────────────────────────────
  const gw = new HermesGateway({ baseUrl: base, WebSocketImpl: FakeWebSocket });
  const connectP = gw.connect({ readyTimeout: 2000 });
  await waitUntil(() => FakeWebSocket.last);
  FakeWebSocket.last.receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'gateway.ready', payload: {} },
  });
  await connectP;
  assert.equal(gw.token, 'srv-tok-1', 'connect() cached the session token');

  // ── happy path: real fetch, real token header, real query ──────────────────────────────────
  state.lines.errors = ['[errors] first', '[errors] second'];
  const r = await gatewayLogs(gw, { file: 'errors', lines: 250, level: 'WARNING' });
  assert.equal(r.ok, true);
  assert.equal(r.file, 'errors');
  assert.deepEqual(r.lines, ['[errors] first', '[errors] second']);
  const hit = state.requests.find((x) => x.path === '/api/logs');
  assert.equal(hit.token, 'srv-tok-1', 'the cached token authenticated the request');
  assert.deepEqual(hit.query, { file: 'errors', lines: '250', level: 'WARNING' });

  // ── token rotation: the stale cached token 401s once, the re-read token wins ───────────────
  state.token = 'srv-tok-2';
  const rot = await gatewayLogs(gw, { file: 'agent' });
  assert.equal(rot.ok, true, 'the retry with the rotated token succeeds');
  assert.equal(gw.token, 'srv-tok-2', 'the rotated token is re-cached');

  // ── an older backend without the route ─────────────────────────────────────────────────────
  state.hasLogsRoute = false;
  const nf = await gatewayLogs(gw, {});
  assert.equal(nf.ok, false);
  assert.equal(nf.error.code, 'logs_unavailable');
  assert.equal(nf.error.message, "This Hermes version doesn't expose the logs API.");
  state.hasLogsRoute = true;

  // ── a backend 400 detail passes through ────────────────────────────────────────────────────
  const bad = await gatewayLogs(gw, { level: 'NOPE' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'bad_request');
  assert.equal(bad.error.message, 'invalid level');

  // ── a token the server rejects no matter what ──────────────────────────────────────────────
  state.alwaysReject = true;
  const un = await gatewayLogs(gw, {});
  assert.equal(un.ok, false);
  assert.equal(un.error.code, 'logs_unauthorized');
  state.alwaysReject = false;

  gw.close();
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

// ── sidekick wiring: the action:'logs' envelope ──────────────────────────────────────────────
// sidekick.mjs boots the whole app on import, so its handler is pinned from the source the way
// test/areaask.test.mjs does it: whitespace collapsed, so the patterns survive any reformat.
{
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const flat = (s) => s.replace(/\s+/g, ' ');
  const start = src.indexOf('async function handleHermesGateway(');
  assert.ok(start >= 0, 'handleHermesGateway exists in sidekick.mjs');
  const fn = flat(src.slice(start, src.indexOf('ensureHermesServer({ log:', start)));
  // The shared not-connected envelope comes first and keeps its exact shape.
  const guard = fn.indexOf('gateway not connected');
  const logsAt = fn.indexOf("m.action === 'logs'");
  assert.ok(guard >= 0 && guard < logsAt, 'the not-connected envelope precedes the logs branch');
  // Phase 2 §2.3: the envelope's message now carries the recorded failure's copy (a template
  // literal), with the bare literal as the fallback — pin both halves, not the old exact shape.
  assert.ok(fn.includes("'gateway not connected'"), 'the bare fallback copy survives');
  assert.match(fn, /message: gatewayStatus\.error \? `gateway not connected: /);
  // The logs branch delegates to gatewayLogs and is answered before the WS-RPC proxy path.
  assert.match(
    fn,
    /if \(m\.action === 'logs'\) \{ const r = await gatewayLogs\(hermesGateway, m, \{\}\);/,
  );
  assert.ok(logsAt < fn.indexOf('hermesGateway.send('), 'logs is answered before the RPC proxy');
  assert.match(fn, /view: 'gatewayRpc', echo: m\.echo \?\? null, method: 'logs'/);
  assert.match(
    fn,
    /\.\.\.\(r\.ok \? \{ result: \{ file: r\.file, lines: r\.lines \} \} : \{ error: r\.error \}\)/,
  );
}
console.log('hermes logs tests: passed');
