// End-to-end tests for the Config settings backend: a throwaway node:http server on an
// ephemeral port plays the part of `hermes serve` — dashboard HTML embedding a session token
// plus a token-checked /api/config family over an in-memory config document that reproduces
// the REAL route behaviors (hermes_cli/web_routers/config_env.py @ v0.23.0): GET /api/config
// answers the defaults-merged effective config with `_`-keys stripped and the two profile
// error shapes (400 naming rule / 404 ghost), GET /api/config/defaults answers DEFAULT_CONFIG
// verbatim with NO params (machine-global), and PUT /api/config DEEP-MERGES the incoming
// single leaf over the stored doc (_deep_merge, config.py:1373-1388) and then strips values
// equal to the defaults (save_config, config.py:2400-2403) — so a one-leaf save never touches
// siblings and reverting a field to its default REMOVES the override. A fixture secret is
// planted in the stored doc (a legacy literal `model.api_key`) to prove the sidecar's
// projection is fail-closed over real fetch. Driven through a real HermesGateway: the full
// get → set → get lifecycle, token rotation mid-session with the body preserved, the
// machine-global-vs-profile query pins, and the sidekick's config.* dispatch source-pinned
// the way profilesroster.test.mjs does it (sidekick.mjs boots the whole app on import).
// No real hermes binary, no external network; the server is always closed so the runner
// never hangs. Run: node test/configsettings.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { HermesGateway, configGetRest, configSetFieldRest } from '../hermes-gateway.mjs';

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

// ── the fake `hermes serve` ─────────────────────────────────────────────────────────────────────
// Mirrors of the real server's semantics: the defaults-merged GET with `_`-keys stripped
// (config_env.py:88-92), the verbatim DEFAULT_CONFIG defaults route (:95-97), the deep merge
// over the stored doc plus default stripping on PUT (:129-152; config.py:1373-1388,
// :2400-2403), and the profile scope shapes (400 naming rule / 404 ghost). The stored doc is
// the "on-disk" overrides-only view; GET merges it over the defaults on the fly.
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const namingDetail = (name) =>
  `'${name}' is not a valid profile name. Use lowercase letters, numbers, '-' or '_', starting with a letter or number, up to 64 characters.`;
// The DEFAULT_CONFIG stand-in for the five curated fields plus two neighbors (model carries
// an empty api_key like the real defaults, config_defaults_auxiliary.py:10).
const DEFAULTS = {
  timezone: '',
  display: { language: 'en' },
  logging: { level: 'INFO' },
  agent: { gateway_timeout: 1800 },
  max_live_sessions: 16,
  model: { api_key: '' },
  _config_version: 1,
};
// A legacy literal secret planted in the stored doc: the real GET /api/config is NOT
// redacted (config.py:2283 expands env refs, and a literal rides through as-is), so this
// proves the sidecar's projection is the only guard.
const FIXTURE_SECRET = 'sk-fixture-doc-secret-77d1';
const state = {
  token: 'cfg-tok-1',
  profiles: new Set(['default', 'edith', 'echo422', 'boom500']),
  doc: { model: { api_key: FIXTURE_SECRET } },
  requests: [],
};
// _deep_merge (config.py:1373-1388): dict-over-dict recurses so one leaf keeps siblings;
// None over a dict section is ignored.
const deepMerge = (base, override) => {
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const overDict =
      result[key] != null && typeof result[key] === 'object' && !Array.isArray(result[key]);
    const valDict = value != null && typeof value === 'object' && !Array.isArray(value);
    if (overDict && valDict) result[key] = deepMerge(result[key], value);
    else if (!(overDict && value === null)) result[key] = value;
  }
  return result;
};
// save_config's default stripping (config.py:2400-2403), reduced to what these fields need:
// a leaf equal to its default is removed and emptied sections are pruned, so the "customized"
// chip clears itself on the next GET.
const stripDefaults = (doc, defaults) => {
  const out = {};
  for (const [key, value] of Object.entries(doc)) {
    const valDict = value != null && typeof value === 'object' && !Array.isArray(value);
    const defDict =
      defaults[key] != null && typeof defaults[key] === 'object' && !Array.isArray(defaults[key]);
    if (valDict && defDict) {
      const sub = stripDefaults(value, defaults[key]);
      if (Object.keys(sub).length) out[key] = sub;
      continue;
    }
    if (key in defaults && value === defaults[key]) continue;
    out[key] = value;
  }
  return out;
};
// The profile scope: an invalid-format name 400s with the naming rule, a valid-format
// nonexistent one 404s (profiles.py:344-360 shapes).
const profileError = (p) => {
  if (p == null || p === '') return null;
  const canon = String(p).trim().toLowerCase();
  if (!PROFILE_ID_RE.test(canon)) return { status: 400, detail: namingDetail(p) };
  if (!state.profiles.has(canon))
    return { status: 404, detail: `Profile '${canon}' does not exist.` };
  return null;
};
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
    if (!u.pathname.startsWith('/api/config')) return send(404, { detail: 'Not Found' });
    if (!authed) return send(401, { detail: 'Unauthorized' });
    // GET /api/config — the defaults-merged effective config, `_`-keys stripped
    // (config_env.py:88-92). The stored doc's secret rides through UNREDACTED: the real
    // route does not redact, so the sidecar's projection is the only guard.
    if (u.pathname === '/api/config' && req.method === 'GET') {
      const pErr = profileError(u.searchParams.get('profile'));
      if (pErr) return send(pErr.status, { detail: pErr.detail });
      const merged = deepMerge(DEFAULTS, state.doc);
      return send(
        200,
        Object.fromEntries(Object.entries(merged).filter(([k]) => !k.startsWith('_'))),
      );
    }
    // GET /api/config/defaults — DEFAULT_CONFIG VERBATIM, no params, no scoping
    // (config_env.py:95-97); `_config_version` rides along here.
    if (u.pathname === '/api/config/defaults' && req.method === 'GET') return send(200, DEFAULTS);
    // PUT /api/config — the ConfigUpdate body {config, profile?} (web_models.py:11-13); the
    // profile rides the query or the body (:124-128). Deep-merge the single leaf over the
    // stored doc, then strip defaults (config.py:1373-1388, :2400-2403). The echo422 profile
    // simulates a pydantic validation error that ECHOES the submitted config; boom500 is the
    // route's http_failure 500 (config_env.py:160-161).
    if (u.pathname === '/api/config' && req.method === 'PUT') {
      if (
        !body ||
        body.config == null ||
        typeof body.config !== 'object' ||
        Array.isArray(body.config)
      )
        return send(422, { detail: [{ msg: 'config must be a dict' }] });
      const pErr = profileError(body.profile ?? u.searchParams.get('profile'));
      if (pErr) return send(pErr.status, { detail: pErr.detail });
      const scope = String(body.profile ?? u.searchParams.get('profile') ?? '')
        .trim()
        .toLowerCase();
      if (scope === 'echo422')
        return send(422, { detail: `Input error: config ${JSON.stringify(body.config)} rejected` });
      if (scope === 'boom500') return send(500, { detail: 'Internal server error' });
      state.doc = stripDefaults(deepMerge(state.doc, body.config), DEFAULTS);
      return send(200, { ok: true });
    }
    send(404, { detail: 'Not Found' });
  });
});
server.listen(0, '127.0.0.1');
await waitUntil(() => server.listening);
const base = `http://127.0.0.1:${server.address().port}`;

// Console capture: nothing the family logs may contain the fixture secret (§2.1).
const captured = [];
const realLog = console.log;
const realWarn = console.warn;
const realError = console.error;
console.log = (...a) => captured.push(a.map(String).join(' '));
console.warn = (...a) => captured.push(a.map(String).join(' '));
console.error = (...a) => captured.push(a.map(String).join(' '));

const rowOf = (r, key) => r.data.fields.find((f) => f.key === key);

try {
  // ── connect(): the real dashboard read, cached on the gateway ─────────────────────────────
  const gw = new HermesGateway({
    baseUrl: base,
    WebSocketImpl: FakeWebSocket,
    profile: 'edith',
  });
  const connectP = gw.connect({ readyTimeout: 2000 });
  await waitUntil(() => FakeWebSocket.last);
  FakeWebSocket.last.receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'gateway.ready', payload: {} },
  });
  await connectP;
  assert.equal(gw.token, 'cfg-tok-1', 'connect() cached the session token');

  // ── get #1: every field sits at its default; nothing is customized ────────────────────────
  const g1 = await configGetRest(gw, {});
  assert.equal(g1.ok, true);
  assert.deepEqual(
    g1.data.fields.map((f) => f.key),
    ['timezone', 'display.language', 'logging.level', 'agent.gateway_timeout', 'max_live_sessions'],
  );
  assert.equal(rowOf(g1, 'timezone').value, '');
  assert.equal(rowOf(g1, 'timezone').customized, false);
  assert.equal(rowOf(g1, 'display.language').value, 'en');
  assert.equal(rowOf(g1, 'display.language').customized, false);
  assert.equal(rowOf(g1, 'logging.level').value, 'INFO');
  assert.deepEqual(rowOf(g1, 'logging.level').options, ['DEBUG', 'INFO', 'WARNING', 'ERROR']);
  assert.equal(rowOf(g1, 'agent.gateway_timeout').value, 1800);
  assert.equal(rowOf(g1, 'max_live_sessions').value, 16);
  // Query pins: the config leg is profile-scoped, the defaults leg is MACHINE-GLOBAL.
  const cfgHit = state.requests.find((r) => r.path === '/api/config' && r.method === 'GET');
  assert.equal(cfgHit.query.profile, 'edith', 'the gateway profile scoped the config read');
  assert.equal(
    cfgHit.query.include_defaults,
    'true',
    'the config read asks for the defaults-merged document explicitly',
  );
  const defHit = state.requests.find((r) => r.path === '/api/config/defaults');
  assert.deepEqual(defHit.query, {}, 'the defaults read carries NO query params');
  assert.equal(cfgHit.token, 'cfg-tok-1', 'the cached token authenticated the request');
  // The fixture secret in the stored doc rides the raw GET — and never the projection.
  assert.equal(
    JSON.stringify(g1).includes(FIXTURE_SECRET),
    false,
    'the doc secret never rides the projected fields',
  );

  // ── set timezone: one leaf moves, siblings survive; the chip lights up ────────────────────
  const s1 = await configSetFieldRest(gw, 'timezone', '  Asia/Taipei  ');
  assert.deepEqual(s1, { ok: true, data: { key: 'timezone', value: 'Asia/Taipei' } });
  const put1 = state.requests.filter((r) => r.method === 'PUT').at(-1);
  assert.deepEqual(put1.body, { config: { timezone: 'Asia/Taipei' } }, 'trimmed single leaf');
  assert.equal(put1.query.profile, 'edith', 'the profile rides the query');
  assert.equal(put1.contentType, 'application/json');
  const g2 = await configGetRest(gw, {});
  assert.equal(rowOf(g2, 'timezone').value, 'Asia/Taipei');
  assert.equal(rowOf(g2, 'timezone').customized, true, 'set vs the "" default');
  assert.equal(rowOf(g2, 'display.language').value, 'en', 'the sibling survived the merge');
  assert.equal(rowOf(g2, 'display.language').customized, false);
  assert.deepEqual(state.doc, { model: { api_key: FIXTURE_SECRET }, timezone: 'Asia/Taipei' });

  // ── nested leaf: agent.gateway_timeout moves alone ────────────────────────────────────────
  const s2 = await configSetFieldRest(gw, 'agent.gateway_timeout', 900);
  assert.deepEqual(s2.data, { key: 'agent.gateway_timeout', value: 900 });
  assert.deepEqual(
    state.requests.filter((r) => r.method === 'PUT').at(-1).body,
    { config: { agent: { gateway_timeout: 900 } } },
    'the nested leaf shape',
  );
  const g3 = await configGetRest(gw, {});
  assert.equal(rowOf(g3, 'agent.gateway_timeout').value, 900);
  assert.equal(rowOf(g3, 'agent.gateway_timeout').customized, true, '900 vs the 1800 default');
  assert.equal(rowOf(g3, 'timezone').value, 'Asia/Taipei', 'the earlier leaf is untouched');
  assert.equal(rowOf(g3, 'logging.level').value, 'INFO');
  assert.deepEqual(state.doc, {
    model: { api_key: FIXTURE_SECRET },
    timezone: 'Asia/Taipei',
    agent: { gateway_timeout: 900 },
  });

  // ── revert to the default REMOVES the override (save_config stripping) ────────────────────
  await configSetFieldRest(gw, 'logging.level', 'DEBUG');
  const g4 = await configGetRest(gw, {});
  assert.equal(rowOf(g4, 'logging.level').value, 'DEBUG');
  assert.equal(rowOf(g4, 'logging.level').customized, true);
  await configSetFieldRest(gw, 'logging.level', 'INFO'); // back to the default
  assert.equal(state.doc.logging, undefined, 'the override was stripped from the stored doc');
  const g5 = await configGetRest(gw, {});
  assert.equal(rowOf(g5, 'logging.level').value, 'INFO');
  assert.equal(rowOf(g5, 'logging.level').customized, false, 'the chip cleared itself');
  assert.equal(rowOf(g5, 'timezone').customized, true, 'the other leaves are untouched');
  // '' is the same revert for a string field.
  await configSetFieldRest(gw, 'timezone', '');
  assert.equal(state.doc.timezone, undefined, "'' stripped the timezone override");
  const g6 = await configGetRest(gw, {});
  assert.equal(rowOf(g6, 'timezone').value, '');
  assert.equal(rowOf(g6, 'timezone').customized, false);

  // ── profile scoping: invalid format 400s, nonexistent 404s (both routes) ──────────────────
  const badProf = await configGetRest(gw, { profile: 'Bad Profile' });
  assert.equal(badProf.error.code, 'bad_request');
  assert.match(badProf.error.message, /not a valid profile name/);
  const ghostGet = await configGetRest(gw, { profile: 'zz-probe-nope' });
  assert.equal(ghostGet.error.code, 'not_found');
  assert.match(ghostGet.error.message, /does not exist/);
  const ghostSet = await configSetFieldRest(gw, 'timezone', 'UTC', { profile: 'zz-probe-nope' });
  assert.equal(ghostSet.error.code, 'not_found');

  // ── 422 that ECHOES the submitted config: the fixed message replaces it ───────────────────
  const e422 = await configSetFieldRest(gw, 'timezone', 'UTC', { profile: 'echo422' });
  assert.equal(e422.error.code, 'bad_request');
  assert.equal(e422.error.status, 422);
  assert.equal(e422.error.message, 'the Hermes backend rejected the request');
  assert.equal(JSON.stringify(e422).includes('UTC'), false, 'the echoed input never surfaces');
  // The route's 500 rides rest_unreachable.
  const boom = await configSetFieldRest(gw, 'timezone', 'UTC', { profile: 'boom500' });
  assert.equal(boom.error.code, 'rest_unreachable');
  assert.equal(state.doc.timezone, undefined, 'the failed writes never landed');

  // ── token rotation mid-session: the write still lands, the body survives ──────────────────
  state.token = 'cfg-tok-2';
  const rot = await configSetFieldRest(gw, 'max_live_sessions', 4);
  assert.equal(rot.ok, true, 'the retry with the rotated token succeeds');
  assert.equal(gw.token, 'cfg-tok-2', 'the rotated token is re-cached');
  const rotHits = state.requests.filter(
    (r) => r.method === 'PUT' && r.body?.config?.max_live_sessions === 4,
  );
  const rotTail = rotHits.slice(-2);
  assert.equal(rotTail.length, 2, 'one 401 + one retry');
  assert.equal(rotTail[0].token, 'cfg-tok-1', 'the first rotation attempt used the stale token');
  assert.equal(rotTail[1].token, 'cfg-tok-2', 'the retry used the fresh token');
  assert.deepEqual(rotTail[1].body, { config: { max_live_sessions: 4 } }, 'the body survived');
  assert.equal(state.doc.max_live_sessions, 4, 'the write landed after rotation');
  const g7 = await configGetRest(gw, {});
  assert.equal(rowOf(g7, 'max_live_sessions').value, 4);
  assert.equal(rowOf(g7, 'max_live_sessions').customized, true);

  // ── machine-global pin: NOT ONE defaults request carried a query param ────────────────────
  for (const r of state.requests.filter((r) => r.path === '/api/config/defaults'))
    assert.deepEqual(r.query, {}, `${r.method} ${r.path} carried query params`);
  // The raw GET really does serve the unredacted doc secret — the guard is the sidecar.
  const rawRes = await fetch(`${base}/api/config?profile=edith`, {
    headers: { 'x-hermes-session-token': state.token },
  });
  const rawDoc = await rawRes.json();
  assert.equal(rawDoc.model.api_key, FIXTURE_SECRET, 'the fake serves the literal through');

  // ── hygiene (§2.1): the fixture secret rode NO reply, URL, request body or log line ────────
  const returned = JSON.stringify([g1, g2, g3, g4, g5, g6, g7, s1, s2, rot, e422, boom]);
  assert.equal(returned.includes(FIXTURE_SECRET), false, 'the doc secret never rides a reply');
  assert.equal(
    state.requests.some(
      (r) =>
        JSON.stringify(r.body ?? null).includes(FIXTURE_SECRET) ||
        String(r.path).includes(FIXTURE_SECRET) ||
        Object.values(r.query).some((v) => String(v).includes(FIXTURE_SECRET)),
    ),
    false,
    'the doc secret never rides a request',
  );
  assert.equal(
    captured.some((l) => l.includes(FIXTURE_SECRET)),
    false,
    'the doc secret never rides a log line',
  );
  gw.close();
} finally {
  console.log = realLog;
  console.warn = realWarn;
  console.error = realError;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

// ── sidekick wiring: the config.* dispatch branches (source-pinned, house pattern) ──────────────
// sidekick.mjs boots the whole app on import, so the handler slice is lifted from source (the
// profilesroster.test.mjs pattern) and inspected: both config branches sit after the profiles
// branches and before the WS-RPC proxy, all reply through gatewayRpcReply, and — the family's
// HARD rule (§2.1) — NEVER log m.params or any response body (the raw GET is unredacted, so
// the branches stay pure dispatch and the projection keeps values out). The earlier families
// plus the read-only CLI paths stay untouched.
{
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const flat = (s) => s.replace(/\s+/g, ' ');
  const start = src.indexOf('async function handleHermesGateway(');
  assert.ok(start >= 0, 'handleHermesGateway exists in sidekick.mjs');
  const fn = flat(src.slice(start, src.indexOf('ensureHermesServer({ log:', start)));
  const guard = fn.indexOf('gateway not connected');
  assert.ok(guard >= 0);
  // Phase 2 §2.3: the envelope's message now carries the recorded failure's copy (a template
  // literal), with the bare literal as the fallback — pin both halves, not the old exact shape.
  assert.ok(fn.includes("'gateway not connected'"), 'the bare fallback copy survives');
  assert.match(fn, /message: gatewayStatus\.error \? `gateway not connected: /);
  for (const [method, helper] of [
    ['config.get', 'configGetRest'],
    ['config.setField', 'configSetFieldRest'],
  ]) {
    const at = fn.indexOf(`m.method === '${method}'`);
    assert.ok(at >= 0, `the ${method} branch exists`);
    assert.ok(at > guard, `${method} sits after the not-connected guard`);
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
    // §2.1: the config branches never log params or any field of them.
    assert.ok(!branch.includes('logLine'), `${method} never logs`);
    assert.ok(!branch.includes('console.'), `${method} never logs`);
  }
  // The config branches sit AFTER the profiles branches (the cluster order is preserved).
  const profAt = fn.indexOf("m.method === 'profiles.remove'");
  const cfgAt = fn.indexOf("m.method === 'config.get'");
  assert.ok(profAt >= 0 && profAt < cfgAt, 'config.get follows profiles.remove');
  // The nested-params call shapes.
  assert.ok(fn.includes('configGetRest(hermesGateway, m.params ?? {})'));
  assert.ok(fn.includes('configSetFieldRest(hermesGateway, p.key, p.value'));
  assert.ok(fn.includes('profile: p.profile'));
  // The imports the branches need are all present.
  for (const helper of ['configGetRest', 'configSetFieldRest']) {
    assert.ok(src.includes(`  ${helper},`), `${helper} is imported in sidekick.mjs`);
  }
  // The earlier families are untouched.
  for (const method of [
    'cron.list',
    'cron.targets',
    'mcp.list',
    'mcp.remove',
    'skills.list',
    'skills.setLocked',
    'env.list',
    'env.removeKey',
    'profiles.list',
    'profiles.remove',
  ]) {
    assert.ok(fn.includes(`m.method === '${method}'`), `the ${method} branch is intact`);
  }
  // The read-only CLI paths stay untouched.
  assert.ok(src.includes('await hermesSkills(req, { env: process.env })'));
  assert.ok(src.includes('hermesMcps(req, { env: process.env })'));
  assert.ok(src.includes('await hermesCron(req, { env: process.env })'));
}
console.log('config settings tests: passed');
