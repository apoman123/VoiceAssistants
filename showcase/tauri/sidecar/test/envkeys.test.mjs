// End-to-end tests for the Provider API keys backend: a throwaway node:http server on an
// ephemeral port plays the part of `hermes serve` — dashboard HTML embedding a session token
// plus a token-checked /api/env (GET/PUT/DELETE) + /api/providers/validate family over an
// in-memory .env store that reproduces the REAL route behaviors (object-map list with the
// «redacted:…» sentinel; PUT 400s a display-mask preview with the server's fixed refusal
// text and a denylisted/invalid name; DELETE 404s an unknown key; invalid-format profiles
// 400 and nonexistent ones 404; validate 200s {ok:false, reachable:true} for a rejected key
// and {ok:true, reachable:false} for an unprobed name) — and the hermes-gateway.mjs env
// wrappers are driven through a real HermesGateway over real fetch. The WS dial is the only
// stand-in (this server does not speak WebSocket). No real hermes binary, no external
// network; the server is always closed so the runner never hangs. The sidekick's env.*
// dispatch is pinned from source the way skillsmanagement.test.mjs does it, since
// sidekick.mjs boots the whole app on import. Run: node test/envkeys.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import {
  HermesGateway,
  envListRest,
  envSetKeyRest,
  envValidateKeyRest,
  envRemoveKeyRest,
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

// ── the fake `hermes serve` ─────────────────────────────────────────────────────────────────────
// Mirrors of the real server's shapes (hermes_cli/web_routers/config_env.py @ v0.23.0):
// the «redacted:head4...tail4» sentinel (redacted_credential_preview + mask_secret floor 12),
// the fixed mask-write refusal (REDACTED_CREDENTIAL_WRITE_DETAIL), the name/denylist 400s
// (config.py validate_env_var_name_for_write), the two profile-error shapes
// (profiles.py PROFILE_ID_RE + the scope's 404), and the validate verdicts.
const REDACTED_WRITE_DETAIL =
  'Refusing to save a redacted credential preview; re-enter the full secret to replace it.';
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DENYLIST = new Set(['LD_PRELOAD', 'PATH', 'PYTHONPATH', 'NODE_OPTIONS', 'HERMES_HOME']);
const PROBED_KEYS = new Set([
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'XAI_API_KEY',
  'GEMINI_API_KEY',
]);
const CATALOG = {
  OPENROUTER_API_KEY: {
    description: 'OpenRouter API key',
    url: 'https://openrouter.ai/keys',
    category: 'providers',
    is_password: true,
    provider: 'openrouter',
    provider_label: 'OpenRouter',
    provider_primary: true,
  },
  OPENAI_API_KEY: {
    description: 'OpenAI API key',
    url: 'https://platform.openai.com/api-keys',
    category: 'providers',
    is_password: true,
    provider: 'openai',
    provider_label: 'OpenAI',
    provider_primary: true,
  },
  GEMINI_API_KEY: {
    description: 'Gemini API key',
    url: null,
    category: 'providers',
    is_password: true,
    provider: 'gemini',
    provider_label: 'Gemini',
    provider_primary: true,
  },
  XAI_API_KEY: {
    description: 'xAI API key',
    url: null,
    category: 'providers',
    is_password: true,
    provider: 'xai',
    provider_label: 'xAI',
    provider_primary: true,
  },
  DISCORD_BOT_TOKEN: {
    description: 'Discord bot token',
    url: null,
    category: 'messaging',
    is_password: true,
    channel_managed: true,
    provider: '',
    provider_label: '',
  },
};
const isMask = (v) => {
  const s = String(v ?? '');
  return s.startsWith('«redacted') || s === '***' || /^.{4}\.\.\..{4}$/.test(s);
};
// mask_secret (agent/redact.py:904-912) wrapped in the sentinel (_common.py:154-159).
const sentinel = (v) => {
  if (!v) return null;
  const s = String(v).replace(/[\x00-\x1f\x7f]/g, '');
  if (!s) return null;
  return s.length < 12 ? '«redacted:***»' : `«redacted:${s.slice(0, 4)}...${s.slice(-4)}»`;
};
const rowFor = (name, value, custom = false) => {
  const meta = CATALOG[name] ?? {};
  return {
    is_set: Boolean(value),
    redacted_value: sentinel(value),
    description: meta.description ?? '',
    url: meta.url ?? null,
    category: custom ? 'custom' : (meta.category ?? ''),
    is_password: custom ? true : (meta.is_password ?? false),
    tools: [],
    advanced: false,
    channel_managed: Boolean(meta.channel_managed),
    provider: meta.provider ?? '',
    provider_label: meta.provider_label ?? '',
    provider_profiles: [],
    provider_primary: Boolean(meta.provider_primary),
    custom,
  };
};

const state = {
  token: 'env-tok-1',
  env: new Map([
    ['OPENROUTER_API_KEY', 'sk-router-seed-value-0001'],
    ['DISCORD_BOT_TOKEN', 'discord-seed-token-value'],
    ['MY_CUSTOM_VAR', 'custom-seed-value'],
  ]),
  profiles: new Set(['default', 'edith']),
  requests: [],
};
// The real route reads `body.profile or profile` (query) on writes; the scope answers an
// invalid-format name with 400 and a valid-format nonexistent one with 404.
const profileError = (p) => {
  if (p == null || p === '') return null;
  const canon = String(p).trim().toLowerCase();
  if (!PROFILE_ID_RE.test(canon))
    return {
      status: 400,
      detail: `'${p}' is not a valid profile name. Use lowercase letters, numbers, '-' or '_', starting with a letter or number, up to 64 characters.`,
    };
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
    if (!u.pathname.startsWith('/api/')) return send(404, { detail: 'Not Found' });
    if (!authed) return send(401, { detail: 'Unauthorized' });
    // GET /api/env — an OBJECT MAP keyed by var name (config_env.py:312-330), unsorted.
    if (u.pathname === '/api/env' && req.method === 'GET') {
      const pErr = profileError(u.searchParams.get('profile'));
      if (pErr) return send(pErr.status, { detail: pErr.detail });
      const map = {};
      for (const name of Object.keys(CATALOG)) map[name] = rowFor(name, state.env.get(name));
      for (const [name, value] of state.env)
        if (!(name in CATALOG)) map[name] = rowFor(name, value, true);
      return send(200, map);
    }
    // PUT /api/env — the EnvVarUpdate body {key, value, profile?, api_key?, provider_setup?}.
    // Real order: pydantic 422 shape, then the mask refusal, then the profile scope, then
    // the writer's name/denylist ValueErrors (config_env.py:333-343, config.py:144-158).
    if (u.pathname === '/api/env' && req.method === 'PUT') {
      if (!body || typeof body.key !== 'string' || typeof body.value !== 'string')
        return send(422, { detail: [{ msg: 'key/value must be strings' }] });
      if (isMask(body.value)) return send(400, { detail: REDACTED_WRITE_DETAIL });
      const pErr = profileError(body.profile ?? u.searchParams.get('profile'));
      if (pErr) return send(pErr.status, { detail: pErr.detail });
      if (!ENV_NAME_RE.test(body.key))
        return send(400, { detail: `Invalid environment variable name: '${body.key}'` });
      if (DENYLIST.has(body.key))
        return send(400, {
          detail: `Environment variable '${body.key}' is on the writer denylist. Names that influence subprocess execution (LD_PRELOAD, PYTHONPATH, PATH, EDITOR, ...) cannot be persisted via the env writer.`,
        });
      state.env.set(body.key, body.value.replace(/\n/g, '').replace(/\r/g, ''));
      return send(200, { ok: true, key: body.key, config_updates: ['config.yaml:model.api_key'] });
    }
    // DELETE /api/env — the EnvVarDelete body {key, profile?}; 404 when nothing was found
    // (config_env.py:1080-1095), else the full lifecycle echo.
    if (u.pathname === '/api/env' && req.method === 'DELETE') {
      if (!body || typeof body.key !== 'string')
        return send(422, { detail: [{ msg: 'key must be a string' }] });
      const pErr = profileError(body.profile ?? u.searchParams.get('profile'));
      if (pErr) return send(pErr.status, { detail: pErr.detail });
      if (!ENV_NAME_RE.test(body.key))
        return send(400, { detail: `Invalid environment variable name: '${body.key}'` });
      if (!state.env.has(body.key)) return send(404, { detail: `${body.key} not found in .env` });
      state.env.delete(body.key);
      return send(200, {
        ok: true,
        key: body.key,
        removed: true,
        pool_pruned: 0,
        providers: [],
        config_scrubbed: [],
        found: true,
      });
    }
    // POST /api/providers/validate — the same EnvVarUpdate body, NO profile param, token
    // required (config_env.py:1010-1077). Probe verdicts are HTTP-200 DATA.
    if (u.pathname === '/api/providers/validate' && req.method === 'POST') {
      if (!body || typeof body.key !== 'string' || typeof body.value !== 'string')
        return send(422, { detail: [{ msg: 'key/value must be strings' }] });
      const value = body.value.trim();
      if (!value) return send(200, { ok: false, reachable: true, message: 'Enter a value first.' });
      if (body.key === 'OPENAI_BASE_URL')
        return send(200, {
          ok: true,
          reachable: true,
          message: '',
          models: ['fake-model-a', 'fake-model-b'],
          resolved_base_url: value,
        });
      if (!PROBED_KEYS.has(body.key)) return send(200, { ok: true, reachable: false, message: '' });
      if (value.startsWith('sk-good')) return send(200, { ok: true, reachable: true, message: '' });
      return send(200, {
        ok: false,
        reachable: true,
        message: 'That API key was rejected. Double-check it and try again.',
      });
    }
    send(404, { detail: 'Not Found' });
  });
});
server.listen(0, '127.0.0.1');
await waitUntil(() => server.listening);
const serverBase = `http://127.0.0.1:${server.address().port}`;

const FIXTURE_SAVE = 'fixture-save-value-1234';
const FIXTURE_ROTATE = 'fixture-rotate-value-5678';

// Console capture: nothing the family logs may contain a fixture secret (§2.3).
const captured = [];
const realLog = console.log;
const realWarn = console.warn;
const realError = console.error;
console.log = (...a) => captured.push(a.map(String).join(' '));
console.warn = (...a) => captured.push(a.map(String).join(' '));
console.error = (...a) => captured.push(a.map(String).join(' '));

try {
  // ── connect(): the real dashboard read, cached on the gateway ─────────────────────────────
  const gw = new HermesGateway({
    baseUrl: serverBase,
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
  assert.equal(gw.token, 'env-tok-1', 'connect() cached the session token');

  // ── list: object-map -> normalized rows, name attached from the key, sentinel preserved ────
  const list = await envListRest(gw, {});
  assert.equal(list.ok, true);
  assert.deepEqual(
    list.data.vars.map((v) => v.name),
    // sort by (provider_label||provider||category, name):
    // 'Gemini' < 'OpenAI' < 'OpenRouter' < 'custom' < 'messaging' < 'xAI'
    [
      'GEMINI_API_KEY',
      'OPENAI_API_KEY',
      'OPENROUTER_API_KEY',
      'MY_CUSTOM_VAR',
      'DISCORD_BOT_TOKEN',
      'XAI_API_KEY',
    ],
  );
  const listHit = state.requests.find((r) => r.path === '/api/env' && r.method === 'GET');
  assert.equal(listHit.token, 'env-tok-1', 'the cached token authenticated the request');
  assert.equal(listHit.query.profile, 'edith', 'the gateway profile scoped the list');
  const byName = Object.fromEntries(list.data.vars.map((v) => [v.name, v]));
  assert.equal(byName.OPENROUTER_API_KEY.is_set, true);
  assert.equal(
    byName.OPENROUTER_API_KEY.redacted_value,
    '«redacted:sk-r...0001»',
    'the server sentinel passes the allowlist',
  );
  assert.equal(byName.GEMINI_API_KEY.is_set, false, 'unset rows read is_set:false');
  assert.equal(byName.GEMINI_API_KEY.redacted_value, null);
  assert.equal(byName.DISCORD_BOT_TOKEN.channel_managed, true, 'channel rows are KEPT');
  assert.equal(byName.MY_CUSTOM_VAR.custom, true, 'custom .env rows round-trip');
  assert.equal(
    JSON.stringify(list.data).includes('sk-router-seed-value-0001'),
    false,
    'the raw seed value never rides the list',
  );

  // ── set: single-key merge lands in the store, the reply is {key} only ──────────────────────
  const setR = await envSetKeyRest(gw, 'OPENAI_API_KEY', FIXTURE_SAVE, { profile: 'edith' });
  assert.deepEqual(setR, { ok: true, data: { key: 'OPENAI_API_KEY' } });
  assert.equal(state.env.get('OPENAI_API_KEY'), FIXTURE_SAVE, 'the write landed in the store');
  const putHit = state.requests.filter((r) => r.method === 'PUT').at(-1);
  assert.deepEqual(putHit.body, { key: 'OPENAI_API_KEY', value: FIXTURE_SAVE });
  assert.equal(putHit.contentType, 'application/json');
  assert.equal(putHit.query.profile, 'edith');
  assert.equal(
    state.env.get('OPENROUTER_API_KEY'),
    'sk-router-seed-value-0001',
    'merge, not replace',
  );
  assert.equal(
    JSON.stringify(setR).includes(FIXTURE_SAVE),
    false,
    'the value never rides the reply',
  );
  // The refetch shows the write through the server sentinel — never the raw value.
  const relist = await envListRest(gw, {});
  const openaiRow = relist.data.vars.find((v) => v.name === 'OPENAI_API_KEY');
  assert.equal(openaiRow.is_set, true);
  assert.equal(openaiRow.redacted_value, '«redacted:fixt...1234»');
  assert.equal(JSON.stringify(relist.data).includes(FIXTURE_SAVE), false);
  // provider_setup rides when asked (web_models.py:22-24).
  const setupR = await envSetKeyRest(gw, 'XAI_API_KEY', 'sk-good-xai-key-42', {
    providerSetup: true,
  });
  assert.equal(setupR.ok, true);
  assert.deepEqual(state.requests.filter((r) => r.method === 'PUT').at(-1).body, {
    key: 'XAI_API_KEY',
    value: 'sk-good-xai-key-42',
    provider_setup: true,
  });

  // ── server-side refusals ride through as bad_request (400 detail passthrough) ──────────────
  const denied = await envSetKeyRest(gw, 'LD_PRELOAD', 'sk-good-value-1');
  assert.equal(denied.error.code, 'bad_request');
  assert.match(denied.error.message, /denylist/);
  assert.equal(state.env.has('LD_PRELOAD'), false, 'the denied write never landed');
  const badName = await envSetKeyRest(gw, 'bad name!', 'sk-good-value-1');
  assert.equal(badName.error.code, 'bad_request');
  assert.match(badName.error.message, /Invalid environment variable name/);

  // ── placeholder refusals are LOCAL: zero network hits (the wire is never touched) ───────────
  const before = state.requests.length;
  const maskSet = await envSetKeyRest(gw, 'OPENAI_API_KEY', '***');
  assert.equal(maskSet.error.code, 'bad_request');
  assert.match(maskSet.error.message, /masked preview/);
  const maskSet2 = await envSetKeyRest(gw, 'OPENAI_API_KEY', '«redacted:sk-r...0001»');
  assert.equal(maskSet2.error.code, 'bad_request');
  const maskVal = await envValidateKeyRest(gw, 'OPENROUTER_API_KEY', '«redacted:sk-r...0001»');
  assert.equal(maskVal.error.code, 'bad_request');
  assert.match(maskVal.error.message, /masked preview/);
  const emptyKey = await envSetKeyRest(gw, '   ', 'sk-good-x-12345');
  assert.equal(emptyKey.error.code, 'bad_request');
  const emptyVal = await envValidateKeyRest(gw, 'OPENAI_API_KEY', '   ');
  assert.equal(emptyVal.error.code, 'bad_request');
  assert.equal(state.requests.length, before, 'the refusals never hit the network');
  // The fake still reproduces the SERVER's own mask refusal (defense in depth behind the
  // sidecar's local check) — a direct wire probe with the fixed detail text.
  const rawRes = await fetch(`${serverBase}/api/env`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-hermes-session-token': state.token },
    body: JSON.stringify({ key: 'OPENAI_API_KEY', value: '***' }),
  });
  assert.equal(rawRes.status, 400);
  assert.equal((await rawRes.json()).detail, REDACTED_WRITE_DETAIL);

  // ── validate: probe verdicts are DATA; no profile rides anywhere ───────────────────────────
  const good = await envValidateKeyRest(gw, 'OPENROUTER_API_KEY', 'sk-good-router-key-77');
  assert.deepEqual(good.data.probe, { ok: true, reachable: true, message: '' });
  const badKey = await envValidateKeyRest(gw, 'OPENROUTER_API_KEY', 'sk-bad-router-key-77');
  assert.equal(badKey.ok, true, 'a rejected key is a probe RESULT, not a transport failure');
  assert.equal(badKey.data.probe.ok, false);
  assert.equal(badKey.data.probe.reachable, true);
  assert.match(badKey.data.probe.message, /rejected/);
  const unprobed = await envValidateKeyRest(gw, 'MY_CUSTOM_VAR', 'anything-at-all');
  assert.deepEqual(unprobed.data.probe, { ok: true, reachable: false, message: '' });
  const baseProbe = await envValidateKeyRest(gw, 'OPENAI_BASE_URL', 'http://127.0.0.1:9/v1');
  assert.equal(baseProbe.data.probe.ok, true);
  assert.deepEqual(baseProbe.data.probe.models, ['fake-model-a', 'fake-model-b']);
  assert.equal(baseProbe.data.probe.resolved_base_url, 'http://127.0.0.1:9/v1');
  const valHits = state.requests.filter((r) => r.path === '/api/providers/validate');
  assert.ok(valHits.length >= 4);
  for (const h of valHits) {
    assert.equal(h.query.profile, undefined, 'validate carries no profile query');
    assert.equal(h.body.profile, undefined, 'validate carries no profile body field');
  }
  assert.equal(valHits.at(-1).body.api_key, '', 'the optional bearer defaults to empty');
  // The validate body carries the value on the wire — the fake never echoes it back.
  assert.equal(JSON.stringify(good).includes('sk-good-router-key-77'), false);

  // ── profile scoping: invalid format 400s, nonexistent 404s (both distinct from skills) ─────
  const badProf = await envListRest(gw, { profile: 'Bad Profile' });
  assert.equal(badProf.error.code, 'bad_request');
  assert.match(badProf.error.message, /not a valid profile name/);
  const ghostProf = await envListRest(gw, { profile: 'zz-probe-nope' });
  assert.equal(ghostProf.error.code, 'not_found');
  assert.match(ghostProf.error.message, /does not exist/);

  // ── remove: DELETE-with-body lands, the unknown key 404s -> not_found ──────────────────────
  const rmR = await envRemoveKeyRest(gw, 'OPENAI_API_KEY', { profile: 'edith' });
  assert.deepEqual(rmR, { ok: true, data: { key: 'OPENAI_API_KEY' } });
  assert.equal(state.env.has('OPENAI_API_KEY'), false, 'the removal landed in the store');
  const delHit = state.requests.filter((r) => r.method === 'DELETE').at(-1);
  assert.deepEqual(delHit.body, { key: 'OPENAI_API_KEY' });
  assert.equal(delHit.query.profile, 'edith');
  const ghost = await envRemoveKeyRest(gw, 'NO_SUCH_KEY');
  assert.equal(ghost.error.code, 'not_found');
  assert.match(ghost.error.message, /NO_SUCH_KEY/);
  // The refetch after the removal shows the row unset again.
  const afterRm = await envListRest(gw, {});
  assert.equal(afterRm.data.vars.find((v) => v.name === 'OPENAI_API_KEY').is_set, false);

  // ── token rotation survives a write: the stale token 401s once, the re-read wins ────────────
  state.token = 'env-tok-2';
  const rot = await envSetKeyRest(gw, 'GEMINI_API_KEY', FIXTURE_ROTATE);
  assert.equal(rot.ok, true, 'the retry with the rotated token succeeds');
  assert.equal(gw.token, 'env-tok-2', 'the rotated token is re-cached');
  const rotHits = state.requests.filter(
    (r) => r.method === 'PUT' && r.body?.key === 'GEMINI_API_KEY',
  );
  const rotTail = rotHits.slice(-2);
  assert.equal(rotTail[0].token, 'env-tok-1', 'the first rotation attempt used the stale token');
  assert.equal(rotTail[1].token, 'env-tok-2', 'the retry used the fresh token');
  assert.deepEqual(
    rotTail[1].body,
    { key: 'GEMINI_API_KEY', value: FIXTURE_ROTATE },
    'the body survived the rotation',
  );
  assert.equal(state.env.get('GEMINI_API_KEY'), FIXTURE_ROTATE, 'the write landed after rotation');

  // ── hygiene (§2.3): no fixture secret rode a log line or a returned object ──────────────────
  const returned = JSON.stringify([
    list,
    setR,
    relist,
    good,
    badKey,
    unprobed,
    baseProbe,
    rmR,
    rot,
  ]);
  assert.equal(returned.includes(FIXTURE_SAVE), false, 'the save fixture never rides a reply');
  assert.equal(
    returned.includes(FIXTURE_ROTATE),
    false,
    'the rotation fixture never rides a reply',
  );
  assert.equal(
    captured.some((l) => l.includes(FIXTURE_SAVE) || l.includes(FIXTURE_ROTATE)),
    false,
    'the fixtures never ride a log line',
  );
  gw.close();
} finally {
  console.log = realLog;
  console.warn = realWarn;
  console.error = realError;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

// ── sidekick wiring: the env.* dispatch branches ────────────────────────────────────────────────
// sidekick.mjs boots the whole app on import, so the handler slice is lifted from source (the
// skillsmanagement.test.mjs pattern) and inspected: every env branch sits after the skills
// branches and before the WS-RPC proxy, all reply through gatewayRpcReply, read their params
// nested, and NEVER log m.params or any field of it (the §2.3 rule — the key VALUE rides the
// set/validate params). The earlier families stay intact.
{
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const flat = (s) => s.replace(/\s+/g, ' ');
  const start = src.indexOf('async function handleHermesGateway(');
  assert.ok(start >= 0, 'handleHermesGateway exists in sidekick.mjs');
  const fn = flat(src.slice(start, src.indexOf('ensureHermesServer({ log:', start)));
  // The shared not-connected envelope comes first and keeps its exact shape.
  const guard = fn.indexOf('gateway not connected');
  assert.ok(guard >= 0);
  // Phase 2 §2.3: the envelope's message now carries the recorded failure's copy (a template
  // literal), with the bare literal as the fallback — pin both halves, not the old exact shape.
  assert.ok(fn.includes("'gateway not connected'"), 'the bare fallback copy survives');
  assert.match(fn, /message: gatewayStatus\.error \? `gateway not connected: /);
  // Every env branch exists, delegates to its helper, and answers via gatewayRpcReply.
  for (const [method, helper] of [
    ['env.list', 'envListRest'],
    ['env.setKey', 'envSetKeyRest'],
    ['env.validateKey', 'envValidateKeyRest'],
    ['env.removeKey', 'envRemoveKeyRest'],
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
    // §2.3: the env branches never log params or any field of them.
    assert.ok(!branch.includes('logLine'), `${method} never logs`);
    assert.ok(!branch.includes('console.'), `${method} never logs`);
  }
  // The env branches sit AFTER the skills branches (the cluster order is preserved).
  const lockedAt = fn.indexOf("m.method === 'skills.setLocked'");
  const listAt = fn.indexOf("m.method === 'env.list'");
  assert.ok(lockedAt >= 0 && lockedAt < listAt, 'env.list follows skills.setLocked');
  // The nested-params call shapes.
  assert.ok(fn.includes('envListRest(hermesGateway, m.params ?? {})'));
  assert.ok(fn.includes('envSetKeyRest(hermesGateway, p.key, p.value'));
  assert.ok(fn.includes('profile: p.profile'));
  assert.ok(fn.includes('providerSetup: p.provider_setup'));
  assert.ok(fn.includes('envValidateKeyRest(hermesGateway, p.key, p.value'));
  assert.ok(fn.includes('apiKey: p.api_key ?? p.apiKey'));
  assert.ok(fn.includes('timeoutMs: p.timeout_ms'));
  assert.ok(fn.includes('envRemoveKeyRest(hermesGateway, p.key, { profile: p.profile })'));
  // The imports the branches need are all present.
  for (const helper of ['envListRest', 'envSetKeyRest', 'envValidateKeyRest', 'envRemoveKeyRest']) {
    assert.ok(src.includes(`  ${helper},`), `${helper} is imported in sidekick.mjs`);
  }
  // The earlier families are untouched: cron, mcp and skills branches all still dispatch.
  for (const method of [
    'cron.list',
    'cron.targets',
    'mcp.list',
    'mcp.remove',
    'skills.list',
    'skills.setLocked',
  ]) {
    assert.ok(fn.includes(`m.method === '${method}'`), `the ${method} branch is intact`);
  }
  // The read-only CLI paths stay untouched.
  assert.ok(src.includes('await hermesSkills(req, { env: process.env })'));
  assert.ok(src.includes('hermesMcps(req, { env: process.env })'));
  assert.ok(src.includes('await hermesCron(req, { env: process.env })'));
}
console.log('env keys tests: passed');
