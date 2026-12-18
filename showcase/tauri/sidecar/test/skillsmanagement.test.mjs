// End-to-end tests for the Skills management backend: a throwaway node:http server on an
// ephemeral port plays the part of `hermes serve` — dashboard HTML embedding a session token
// plus a token-checked /api/skills* family over an in-memory skill store that reproduces the
// REAL route error behaviors (toggle NEVER 404s an unknown name; lock 404s one; lock 500s when
// .usage.json is unwritable; unknown profiles 404) — and the hermes-gateway.mjs skills
// wrappers are driven through a real HermesGateway over real fetch. The WS dial is the only
// stand-in (this server does not speak WebSocket). No real hermes binary, no external network;
// the server is always closed so the runner never hangs. The sidekick's skills.* dispatch is
// pinned from source the way mcpconnections.test.mjs does it, since sidekick.mjs boots the
// whole app on import. Run: node test/skillsmanagement.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import {
  HermesGateway,
  skillsListRest,
  skillsSetEnabledRest,
  skillsSetLockedRest,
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

// A miniature skills dashboard. The store reproduces the real semantics: `disabled` is a Set
// (toggle writes names in regardless of existence — essential skills are silently dropped),
// locks are per-skill booleans, and `state.usageWritable` flips the lock route's 500 case.
const ESSENTIAL_SKILLS = new Set(['hermes-agent']);
const state = {
  token: 'skills-tok-1',
  skills: new Map([
    [
      'vastai',
      {
        name: 'vastai',
        description: 'Rent and manage GPU instances on Vast.ai',
        category: 'devops',
        usage: 12,
        provenance: 'external',
      },
    ],
    [
      'hermes-agent',
      {
        name: 'hermes-agent',
        description: 'Configure, extend, or contribute to Hermes Agent',
        category: null,
        usage: 180,
        provenance: 'bundled',
      },
    ],
    [
      'alpha',
      {
        name: 'alpha',
        description: 'an uncategoryd skill',
        category: null,
        usage: 0,
        provenance: 'agent',
      },
    ],
  ]),
  disabled: new Set(), // mirrors config.yaml skills.disabled (essential names dropped on save)
  locked: new Set(), // mirrors skills/.usage.json lock keys
  usageWritable: true, // false -> lock answers the route's 500
  profiles: new Set(['default', 'edith']),
  requests: [],
};
const row = (name) => {
  const s = state.skills.get(name);
  return {
    ...s,
    enabled: !state.disabled.has(name),
    locked: state.locked.has(name),
  };
};
const knownProfile = (p) => p == null || p === '' || state.profiles.has(p);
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
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const authed = req.headers['x-hermes-session-token'] === state.token;
    state.requests.push({
      method: req.method,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      token: req.headers['x-hermes-session-token'] ?? null,
      body,
      contentType: req.headers['content-type'] ?? null,
    });
    if (!u.pathname.startsWith('/api/skills')) return send(404, { detail: 'Not Found' });
    if (!authed) return send(401, { detail: 'Unauthorized' });
    // GET /api/skills — a BARE array (skills.py:376), UNSORTED, profile query only.
    if (u.pathname === '/api/skills' && req.method === 'GET') {
      const prof = u.searchParams.get('profile');
      if (!knownProfile(prof)) return send(404, { detail: `Profile '${prof}' does not exist.` });
      return send(200, [...state.skills.keys()].map(row)); // insertion order, NOT sorted
    }
    // The writes read `body.profile or profile` (query) exactly like the real routes.
    const prof = body?.profile ?? u.searchParams.get('profile');
    if (!knownProfile(prof)) return send(404, { detail: `Profile '${prof}' does not exist.` });
    // PUT /api/skills/toggle — the SkillToggle body {name, enabled}. The route NEVER 404s an
    // unknown skill: the name is written into the disabled set regardless (skills.py:422-430),
    // and essential skills are silently dropped on save (skills_config.py:43-52).
    if (u.pathname === '/api/skills/toggle' && req.method === 'PUT') {
      if (!body || typeof body.name !== 'string' || typeof body.enabled !== 'boolean')
        return send(422, { detail: [{ msg: 'name/enabled malformed' }] });
      if (body.enabled) state.disabled.delete(body.name);
      else if (!ESSENTIAL_SKILLS.has(body.name)) state.disabled.add(body.name);
      return send(200, { ok: true, name: body.name, enabled: body.enabled });
    }
    // PUT /api/skills/lock — the SkillLock body {name, locked}. This route DOES 404 an
    // unknown skill (skills.py:404-406) and 500s when .usage.json is unwritable (:408-412).
    if (u.pathname === '/api/skills/lock' && req.method === 'PUT') {
      if (!body || typeof body.name !== 'string' || typeof body.locked !== 'boolean')
        return send(422, { detail: [{ msg: 'name/locked malformed' }] });
      if (!state.skills.has(body.name))
        return send(404, { detail: `Skill '${body.name}' not found.` });
      if (!state.usageWritable) {
        const verb = body.locked ? 'lock' : 'unlock';
        return send(500, {
          detail: `Could not ${verb} '${body.name}': skills/.usage.json is not writable.`,
        });
      }
      if (body.locked) state.locked.add(body.name);
      else state.locked.delete(body.name);
      return send(200, { ok: true, name: body.name, locked: body.locked });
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
  assert.equal(gw.token, 'skills-tok-1', 'connect() cached the session token');

  // ── skills.list: bare-array body, wrapper sort, profile scoping, over real fetch ──────────
  const list = await skillsListRest(gw, {});
  assert.equal(list.ok, true);
  assert.deepEqual(
    list.data.skills.map((s) => s.name),
    ['alpha', 'hermes-agent', 'vastai'], // (category||'', name): null-category names asc, then category
  );
  const listHit = state.requests.find((r) => r.path === '/api/skills' && r.method === 'GET');
  assert.equal(listHit.token, 'skills-tok-1', 'the cached token authenticated the request');
  assert.equal(listHit.query.profile, 'edith', 'the gateway profile scoped the list');
  const vastai = list.data.skills.find((s) => s.name === 'vastai');
  assert.equal(vastai.enabled, true);
  assert.equal(vastai.locked, false);
  assert.equal(vastai.usage, 12);
  assert.equal(vastai.provenance, 'external');
  // The caller's pick wins over the gateway's.
  await skillsListRest(gw, { profile: 'default' });
  assert.equal(
    state.requests.filter((r) => r.path === '/api/skills').at(-1).query.profile,
    'default',
  );
  // An unknown profile 404s -> not_found on every route in the family.
  const ghostList = await skillsListRest(gw, { profile: 'ghost' });
  assert.equal(ghostList.error.code, 'not_found');
  assert.match(ghostList.error.message, /ghost/);

  // ── disable -> enable lifecycle: the write lands in the store, the refetch shows it ───────
  const off = await skillsSetEnabledRest(gw, 'vastai', false);
  assert.deepEqual(off, { ok: true, data: { name: 'vastai', enabled: false } });
  assert.equal(state.disabled.has('vastai'), true, 'the write landed in the disabled set');
  const offHit = state.requests.find((r) => r.method === 'PUT' && r.path === '/api/skills/toggle');
  assert.deepEqual(offHit.body, { name: 'vastai', enabled: false }, 'name rides the BODY');
  assert.equal(offHit.contentType, 'application/json');
  assert.equal(offHit.query.profile, 'edith');
  const relist = await skillsListRest(gw, {});
  assert.equal(
    relist.data.skills.find((s) => s.name === 'vastai').enabled,
    false,
    'the refetch shows the write',
  );
  const on = await skillsSetEnabledRest(gw, 'vastai', true);
  assert.deepEqual(on, { ok: true, data: { name: 'vastai', enabled: true } });
  assert.equal(state.disabled.has('vastai'), false);

  // The server truth: toggle never 404s an unknown name (a dead name lands in config), and
  // the essential skill's disable echoes success but is silently dropped — the echo is the
  // request, the refetch is the truth. No special casing in the wrapper.
  const ghostToggle = await skillsSetEnabledRest(gw, 'ghost', false);
  assert.deepEqual(ghostToggle, { ok: true, data: { name: 'ghost', enabled: false } });
  assert.equal(state.disabled.has('ghost'), true, 'the route wrote the dead name regardless');
  state.disabled.delete('ghost'); // undo so later list assertions stay clean
  const essentialOff = await skillsSetEnabledRest(gw, 'hermes-agent', false);
  assert.deepEqual(essentialOff, { ok: true, data: { name: 'hermes-agent', enabled: false } });
  const afterEssential = await skillsListRest(gw, {});
  assert.equal(
    afterEssential.data.skills.find((s) => s.name === 'hermes-agent').enabled,
    true,
    'the refetch restores the essential skill',
  );

  // ── lock lifecycle: lock -> relist -> unlock; unknown skill 404s; unwritable usage 500s ───
  const locked = await skillsSetLockedRest(gw, 'vastai', true);
  assert.deepEqual(locked, { ok: true, data: { name: 'vastai', locked: true } });
  assert.equal(state.locked.has('vastai'), true, 'the lock landed in the store');
  const lockHit = state.requests.find((r) => r.method === 'PUT' && r.path === '/api/skills/lock');
  assert.deepEqual(lockHit.body, { name: 'vastai', locked: true }, 'name rides the BODY');
  const afterLock = await skillsListRest(gw, {});
  assert.equal(
    afterLock.data.skills.find((s) => s.name === 'vastai').locked,
    true,
    'the refetch shows the lock',
  );
  // Unlike toggle, lock 404s an unknown skill -> not_found (the panel's stale-row signal).
  const ghostLock = await skillsSetLockedRest(gw, 'ghost', true);
  assert.equal(ghostLock.error.code, 'not_found');
  assert.match(ghostLock.error.message, /ghost/);
  // An unwritable .usage.json is rest_unreachable CARRYING the route's detail.
  state.usageWritable = false;
  const down = await skillsSetLockedRest(gw, 'vastai', false);
  assert.equal(down.error.code, 'rest_unreachable');
  assert.equal(down.error.status, 500);
  assert.match(down.error.message, /\.usage\.json is not writable/);
  state.usageWritable = true;
  const unlocked = await skillsSetLockedRest(gw, 'vastai', false);
  assert.deepEqual(unlocked, { ok: true, data: { name: 'vastai', locked: false } });

  // Empty names are rejected locally — no round-trip at all.
  const before = state.requests.length;
  for (const [fn, args] of [
    [skillsSetEnabledRest, ['  ', true]],
    [skillsSetLockedRest, ['']],
    [skillsSetEnabledRest, [null, false]],
  ]) {
    const r = await fn(gw, ...args);
    assert.equal(r.error.code, 'bad_request');
  }
  assert.equal(state.requests.length, before, 'the rejections never hit the network');

  // ── token rotation survives a write: the stale token 401s once, the re-read wins ────────────
  state.token = 'skills-tok-2';
  const rot = await skillsSetEnabledRest(gw, 'alpha', false);
  assert.equal(rot.ok, true, 'the retry with the rotated token succeeds');
  assert.equal(gw.token, 'skills-tok-2', 'the rotated token is re-cached');
  const rotHits = state.requests.filter(
    (r) => r.method === 'PUT' && r.path === '/api/skills/toggle',
  );
  const rotTail = rotHits.slice(-2);
  assert.equal(rotTail[0].token, 'skills-tok-1', 'the first rotation attempt used the stale token');
  assert.equal(rotTail[1].token, 'skills-tok-2', 'the retry used the fresh token');
  assert.deepEqual(rotTail[1].body, { name: 'alpha', enabled: false }, 'the body survived');
  assert.equal(state.disabled.has('alpha'), true, 'the write landed after rotation');

  gw.close();
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

// ── sidekick wiring: the skills.* dispatch branches ─────────────────────────────────────────────
// sidekick.mjs boots the whole app on import, so the handler slice is lifted from source (the
// mcpconnections.test.mjs pattern) and inspected: every skills branch sits after the mcp
// branches and before the WS-RPC proxy, all reply through gatewayRpcReply, and the shared
// not-connected guard still precedes them. The read-only CLI abilities path stays untouched.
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
  // Every skills branch exists, delegates to its helper, and answers via gatewayRpcReply.
  for (const [method, helper] of [
    ['skills.list', 'skillsListRest'],
    ['skills.setEnabled', 'skillsSetEnabledRest'],
    ['skills.setLocked', 'skillsSetLockedRest'],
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
  // The skills branches sit AFTER the mcp branches (the cluster order is preserved) and read
  // their params nested (m.params / p), matching the mcp family.
  const removeAt = fn.indexOf("m.method === 'mcp.remove'");
  const listAt = fn.indexOf("m.method === 'skills.list'");
  assert.ok(removeAt >= 0 && removeAt < listAt, 'skills.list follows mcp.remove');
  assert.ok(fn.includes('skillsListRest(hermesGateway, m.params ?? {})'));
  assert.ok(fn.includes('skillsSetEnabledRest(hermesGateway, p.name, Boolean(p.enabled)'));
  assert.ok(fn.includes('skillsSetLockedRest(hermesGateway, p.name, Boolean(p.locked)'));
  // The imports the branches need are all present.
  for (const helper of ['skillsListRest', 'skillsSetEnabledRest', 'skillsSetLockedRest']) {
    assert.ok(src.includes(`  ${helper},`), `${helper} is imported in sidekick.mjs`);
  }
  // The read-only CLI paths are untouched: abilities keeps hermesSkills for the skills view,
  // connections keeps hermesMcps for the connectors half.
  assert.ok(src.includes('await hermesSkills(req, { env: process.env })'));
  assert.ok(src.includes('hermesMcps(req, { env: process.env })'));
}
console.log('skills management tests: passed');
