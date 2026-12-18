// End-to-end tests for the MCP management backend: a throwaway node:http server on an ephemeral
// port plays the part of `hermes serve` — dashboard HTML embedding a session token plus a
// token-checked /api/mcp/servers* family backed by an in-memory server store — and the
// hermes-gateway.mjs MCP wrappers are driven through a real HermesGateway over real fetch. The WS
// dial is the only stand-in (this server does not speak WebSocket). No real hermes binary, no
// external network; the server is always closed so the runner never hangs. The sidekick's mcp.*
// dispatch is pinned from source the way cronjobs.test.mjs does it, since sidekick.mjs boots the
// whole app on import. Run: node test/mcpconnections.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import {
  HermesGateway,
  mcpServersRest,
  mcpSetEnabledRest,
  mcpTestRest,
  mcpRemoveRest,
} from '../hermes-gateway.mjs';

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

// A miniature MCP dashboard: the server store is a Map, every /api/mcp/* route checks the
// X-Hermes-Session-Token header, and `state` flips the scenarios (rotation, plugin rows, ...).
const state = {
  token: 'mcp-tok-1',
  servers: new Map([
    [
      'playwright',
      {
        transport: 'stdio',
        command: 'npx',
        args: ['@playwright/mcp'],
        env: { API_KEY: '***' }, // redacted server-side, never raw
        auth: null,
        enabled: true,
        tools: null,
        source: 'config',
        plugin: null,
      },
    ],
    [
      'brave-search',
      {
        transport: 'http',
        url: 'https://mcp.example.test/brave',
        command: null,
        args: [],
        env: {},
        auth: 'oauth',
        enabled: false,
        tools: ['web_search'],
        source: 'config',
        plugin: null,
      },
    ],
    [
      'gh',
      {
        transport: 'http',
        url: 'https://mcp.example.test/gh',
        command: null,
        args: [],
        env: {},
        auth: null,
        enabled: true,
        tools: null,
        source: 'plugin',
        plugin: 'github',
      },
    ],
  ]),
  requests: [],
  // The test route's probe scenarios: a server listed here answers HTTP 200 {ok:false}.
  brokenProbes: new Set(['brave-search']),
};
const summary = (name, cfg) => ({ name, ...cfg });
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (u.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><script>window.__HERMES_SESSION_TOKEN__="${state.token}";</script></html>`);
    return;
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    const authed = req.headers['x-hermes-session-token'] === state.token;
    state.requests.push({
      method: req.method,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      token: req.headers['x-hermes-session-token'] ?? null,
      body,
    });
    if (!u.pathname.startsWith('/api/mcp/servers')) return send(404, { detail: 'Not Found' });
    if (!authed) return send(401, { detail: 'Unauthorized' });
    // GET /api/mcp/servers — {servers:[summary,…]} sorted by name.
    if (u.pathname === '/api/mcp/servers' && req.method === 'GET') {
      const rows = [...state.servers.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, cfg]) => summary(name, cfg));
      return send(200, { servers: rows });
    }
    const m = u.pathname.match(/^\/api\/mcp\/servers\/([^/]+)(\/(enabled|test))?$/);
    if (m) {
      const name = decodeURIComponent(m[1]);
      const sub = m[3];
      const cfg = state.servers.get(name);
      const plugin = cfg?.plugin ?? null;
      // PUT .../enabled — the MCPEnabledToggle body; plugin-provided servers answer 409.
      if (sub === 'enabled' && req.method === 'PUT') {
        if (plugin)
          return send(409, {
            detail: `Server '${name}' is provided by plugin '${plugin}' and cannot be modified`,
          });
        if (!cfg) return send(404, { detail: `Server '${name}' not found` });
        if (!body || typeof body.enabled !== 'boolean')
          return send(422, { detail: 'enabled must be a boolean' });
        cfg.enabled = body.enabled;
        return send(200, { ok: true, name, enabled: body.enabled });
      }
      // POST .../test — the probe. A broken server answers HTTP 200 {ok:false, error}.
      if (sub === 'test' && req.method === 'POST') {
        if (!cfg || plugin) return send(404, { detail: `Server '${name}' not found` });
        if (state.brokenProbes.has(name))
          return send(200, { ok: false, error: `connect ECONNREFUSED for ${name}`, tools: [] });
        return send(200, {
          ok: true,
          tools: [{ name: `tool_of_${name}`, description: 'a tool', schema_chars: 12 }],
          prompts: 1,
          resources: 2,
        });
      }
      // DELETE — plugin-provided servers answer 409, unknown names 404.
      if (!sub && req.method === 'DELETE') {
        if (plugin)
          return send(409, {
            detail: `Server '${name}' is provided by plugin '${plugin}' and cannot be modified`,
          });
        if (!cfg) return send(404, { detail: `Server '${name}' not found` });
        state.servers.delete(name);
        return send(200, { ok: true });
      }
    }
    send(404, { detail: 'Not Found' });
  });
});
server.listen(0, '127.0.0.1');
await waitUntil(() => server.listening);
const base = `http://127.0.0.1:${server.address().port}`;

try {
  // ── connect(): the real dashboard read, cached on the gateway ─────────────────────────────
  const gw = new HermesGateway({ baseUrl: base, WebSocketImpl: FakeWebSocket, profile: 'edith' });
  const connectP = gw.connect({ readyTimeout: 2000 });
  await waitUntil(() => FakeWebSocket.last);
  FakeWebSocket.last.receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'gateway.ready', payload: {} },
  });
  await connectP;
  assert.equal(gw.token, 'mcp-tok-1', 'connect() cached the session token');

  // ── mcp.list: rich summaries, sorted, profile-scoped, over real fetch ──────────────────────
  const list = await mcpServersRest(gw, {});
  assert.equal(list.ok, true);
  assert.deepEqual(
    list.data.servers.map((s) => s.name),
    ['brave-search', 'gh', 'playwright'],
  );
  const listHit = state.requests.find((r) => r.path === '/api/mcp/servers' && r.method === 'GET');
  assert.equal(listHit.token, 'mcp-tok-1', 'the cached token authenticated the request');
  assert.equal(listHit.query.profile, 'edith', 'the gateway profile scoped the list');
  const pw = list.data.servers.find((s) => s.name === 'playwright');
  assert.equal(pw.enabled, true);
  assert.equal(pw.tools, null, 'tools null = all tools');
  assert.deepEqual(pw.env, { API_KEY: '***' }, 'env values arrive redacted');
  const gh = list.data.servers.find((s) => s.name === 'gh');
  assert.equal(gh.source, 'plugin', 'plugin-provided rows are marked');
  // The caller's pick wins over the gateway's.
  await mcpServersRest(gw, { profile: 'joseph' });
  const josephHit = state.requests.filter((r) => r.path === '/api/mcp/servers').at(-1);
  assert.equal(josephHit.query.profile, 'joseph');

  // ── toggle -> test -> delete: one server's full lifecycle against fake state ──────────────
  const off = await mcpSetEnabledRest(gw, 'playwright', false);
  assert.deepEqual(off, { ok: true, data: { name: 'playwright', enabled: false } });
  assert.equal(state.servers.get('playwright').enabled, false, 'the write landed in the store');
  const offHit = state.requests.find(
    (r) => r.method === 'PUT' && r.path === '/api/mcp/servers/playwright/enabled',
  );
  assert.deepEqual(offHit.body, { enabled: false }, 'only {enabled} rides the body');
  assert.equal(offHit.query.profile, 'edith');
  // Re-enable, then re-list to see the flipped row.
  const on = await mcpSetEnabledRest(gw, 'playwright', true);
  assert.deepEqual(on, { ok: true, data: { name: 'playwright', enabled: true } });
  const relist = await mcpServersRest(gw, {});
  assert.equal(
    relist.data.servers.find((s) => s.name === 'playwright').enabled,
    true,
    'the refetch shows the write',
  );
  // A healthy probe answers with tools; a broken one answers ok:false as DATA.
  const probe = await mcpTestRest(gw, 'playwright');
  assert.deepEqual(probe, {
    ok: true,
    data: {
      probe: {
        ok: true,
        tools: [{ name: 'tool_of_playwright', description: 'a tool', schema_chars: 12 }],
        prompts: 1,
        resources: 2,
      },
    },
  });
  const probeHit = state.requests.find(
    (r) => r.method === 'POST' && r.path === '/api/mcp/servers/playwright/test',
  );
  assert.equal(probeHit.token, 'mcp-tok-1');
  const broken = await mcpTestRest(gw, 'brave-search');
  assert.equal(broken.ok, true, 'the probe failure is a result, not a transport error');
  assert.equal(broken.data.probe.ok, false);
  assert.match(broken.data.probe.error, /ECONNREFUSED/);
  assert.deepEqual(broken.data.probe.tools, []);
  // Delete removes the store entry; the refetch no longer shows it.
  const removed = await mcpRemoveRest(gw, 'brave-search');
  assert.deepEqual(removed, { ok: true, data: { name: 'brave-search' } });
  assert.equal(state.servers.has('brave-search'), false);
  const afterDelete = await mcpServersRest(gw, {});
  assert.equal(
    afterDelete.data.servers.some((s) => s.name === 'brave-search'),
    false,
  );
  // A stale name is the panel's not_found signal on every write path.
  const ghostToggle = await mcpSetEnabledRest(gw, 'ghost', true);
  assert.equal(ghostToggle.error.code, 'not_found');
  const ghostTest = await mcpTestRest(gw, 'ghost');
  assert.equal(ghostTest.error.code, 'not_found');
  const ghostRemove = await mcpRemoveRest(gw, 'ghost');
  assert.equal(ghostRemove.error.code, 'not_found');
  // Plugin-provided servers: 409 on toggle/delete with the route's detail text, 404 on test.
  const pluginToggle = await mcpSetEnabledRest(gw, 'gh', false);
  assert.equal(pluginToggle.error.code, 'rest_conflict');
  assert.equal(pluginToggle.error.status, 409);
  assert.match(pluginToggle.error.message, /provided by plugin 'github'/);
  const pluginRemove = await mcpRemoveRest(gw, 'gh');
  assert.equal(pluginRemove.error.code, 'rest_conflict');
  assert.match(pluginRemove.error.message, /provided by plugin 'github'/);
  const pluginTest = await mcpTestRest(gw, 'gh');
  assert.equal(pluginTest.error.code, 'not_found');
  assert.equal(state.servers.has('gh'), true, 'the plugin row survives untouched');
  // Empty names are rejected locally — no round-trip at all.
  const before = state.requests.length;
  for (const [fn, args] of [
    [mcpSetEnabledRest, ['  ', true]],
    [mcpTestRest, ['']],
    [mcpRemoveRest, [null]],
  ]) {
    const r = await fn(gw, ...args);
    assert.equal(r.error.code, 'bad_request');
  }
  assert.equal(state.requests.length, before, 'the rejections never hit the network');

  // ── token rotation survives a write: the stale token 401s once, the re-read wins ────────────
  state.token = 'mcp-tok-2';
  const rot = await mcpSetEnabledRest(gw, 'playwright', false);
  assert.equal(rot.ok, true, 'the retry with the rotated token succeeds');
  assert.equal(gw.token, 'mcp-tok-2', 'the rotated token is re-cached');
  const rotHits = state.requests.filter(
    (r) => r.method === 'PUT' && r.path === '/api/mcp/servers/playwright/enabled',
  );
  assert.equal(rotHits.length, 4, 'two earlier toggles + one 401 + one retry');
  assert.equal(rotHits[2].token, 'mcp-tok-1', 'the first rotation attempt used the stale token');
  assert.equal(rotHits[3].token, 'mcp-tok-2', 'the retry used the fresh token');
  assert.equal(state.servers.get('playwright').enabled, false, 'the write landed after rotation');

  gw.close();
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

// ── sidekick wiring: the mcp.* dispatch branches ──────────────────────────────────────────────
// sidekick.mjs boots the whole app on import, so the handler slice is lifted from source (the
// cronjobs.test.mjs pattern) and inspected: every mcp branch sits after the cron branches and
// before the WS-RPC proxy, all reply through gatewayRpcReply, and the shared not-connected guard
// still precedes them. The read-only CLI abilities path stays for the connectors half.
{
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const flat = (s) => s.replace(/\s+/g, ' ');
  const start = src.indexOf('async function handleHermesGateway(');
  assert.ok(start >= 0, 'handleHermesGateway exists in sidekick.mjs');
  const fn = flat(src.slice(start, src.indexOf('ensureHermesServer({ log:', start)));
  // The shared not-connected envelope comes first. Phase 2 §2.3: its message now carries the
  // recorded failure's copy (a template literal), with the bare literal as the fallback — pin
  // both halves, not the old exact shape.
  const guard = fn.indexOf('gateway not connected');
  assert.ok(guard >= 0);
  assert.ok(fn.includes("'gateway not connected'"), 'the bare fallback copy survives');
  assert.match(fn, /message: gatewayStatus\.error \? `gateway not connected: /);
  // Every mcp branch exists, delegates to its helper, and answers via gatewayRpcReply.
  for (const [method, helper] of [
    ['mcp.list', 'mcpServersRest'],
    ['mcp.setEnabled', 'mcpSetEnabledRest'],
    ['mcp.test', 'mcpTestRest'],
    ['mcp.remove', 'mcpRemoveRest'],
  ]) {
    const at = fn.indexOf(`m.method === '${method}'`);
    assert.ok(at >= 0, `the ${method} branch exists`);
    assert.ok(at > guard, `${method} sits after the not-connected guard`);
    // The branch runs until the next `if (m.method` (or the WS proxy): slice to there.
    const nextIf = fn.indexOf("if (m.method === '", at + 1);
    const proxyAt = fn.indexOf('const result = await hermesGateway.send', at);
    const end = [nextIf, proxyAt].filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? fn.length;
    const branch = fn.slice(at, end);
    assert.ok(branch.includes(`await ${helper}(hermesGateway`), `${method} delegates to ${helper}`);
    assert.ok(
      branch.includes('return gatewayRpcReply(m, r, r.ok ? r.data : null);'),
      `${method} replies through gatewayRpcReply`,
    );
    assert.ok(
      at < fn.indexOf('hermesGateway.send(String(m.method'),
      `${method} is answered before the WS-RPC proxy`,
    );
  }
  // The mcp branches sit AFTER the cron branches (the cluster order is preserved) and read
  // their params nested (m.params), matching the cron family.
  const targetsAt = fn.indexOf("m.method === 'cron.targets'");
  const listAt = fn.indexOf("m.method === 'mcp.list'");
  assert.ok(targetsAt >= 0 && targetsAt < listAt, 'mcp.list follows cron.targets');
  assert.ok(fn.includes('mcpServersRest(hermesGateway, m.params ?? {})'));
  assert.ok(fn.includes('mcpSetEnabledRest(hermesGateway, p.name, Boolean(p.enabled)'));
  assert.ok(fn.includes('timeoutMs: p.timeout_ms'));
  // The imports the branches need are all present.
  for (const helper of ['mcpServersRest', 'mcpSetEnabledRest', 'mcpTestRest', 'mcpRemoveRest']) {
    assert.ok(src.includes(`  ${helper},`), `${helper} is imported in sidekick.mjs`);
  }
  // The read-only CLI paths are untouched: abilities keeps hermesMcps for the connectors half,
  // routines keeps hermesCron.
  assert.ok(src.includes('await hermesCron(req, { env: process.env })'));
  assert.ok(src.includes('hermesMcps(req, { env: process.env })'));
}
console.log('mcp connections tests: passed');
