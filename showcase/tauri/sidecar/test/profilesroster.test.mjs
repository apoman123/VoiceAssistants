// End-to-end tests for the Profiles roster backend: a throwaway node:http server on an
// ephemeral port plays the part of `hermes serve` — dashboard HTML embedding a session token
// plus a token-checked /api/profiles* family over an in-memory roster whose souls live in a
// real tmp directory — reproducing the REAL route behaviors (16-key rows plus one fallback-
// shaped row without display_name; soul GET/PUT with 400 invalid / 404 unknown and an atomic
// file write; description strip + echo + description_auto:false; PATCH collision 400 with the
// server's text, unknown 404, same-name 400 mirror, default = display-name-only; DELETE
// default 400, unknown 404, normal 200, and the settlement-pending 200 variant) — and the
// hermes-gateway.mjs profiles wrappers are driven through a real HermesGateway over real
// fetch: the full list → soul get/set → description set → rename → remove lifecycle, token
// rotation mid-session, and the machine-global "no ?profile= anywhere" pin. The WS dial is
// the only stand-in (this server does not speak WebSocket). No real hermes binary, no
// external network; the server is always closed and the tmp dir removed so the runner never
// hangs. The sidekick's profiles.* dispatch is pinned from source the way
// skillsmanagement.test.mjs does it, and its rename/remove post-actions (retarget of
// config.hermesProfile, agent rebuild, saveConfig, dropBackends, panel) are pinned
// BEHAVIORALLY by extracting the branch bodies from source and running them in a vm against
// the real agentbackends snapshot. Run: node test/profilesroster.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  HermesGateway,
  profilesListRest,
  profileGetSoulRest,
  profileSetSoulRest,
  profileSetDescriptionRest,
  profileRenameRest,
  profileRemoveRest,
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
// Mirrors of the real server's shapes (hermes_cli/web_routers/profiles.py @ v0.23.0): the
// 16-key _profile_to_dict row plus the 15-key fallback row WITHOUT display_name
// (web_server_profiles.py:145-158), the naming-rule 400 (PROFILE_ID_RE, hermes_constants.py:401)
// and the does-not-exist 404, the soul file read/write against a real tmp dir, the description
// strip + description_auto:false write, the rename semantics (directory MOVE, default =
// display-name-only with a 64-char cap, collision/same-name FileExistsError 400), and the
// delete refusals plus ProfileIdentitySettlementPending's HTTP-200 pending variant.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'profilesroster-'));
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RESERVED = new Set(['hermes', 'default', 'test', 'tmp', 'root', 'sudo']);
const namingDetail = (name) =>
  `'${name}' is not a valid profile name. Use lowercase letters, numbers, '-' or '_', starting with a letter or number, up to 64 characters.`;
const home = (name) => path.join(tmpRoot, name);
const state = {
  token: 'prof-tok-1',
  profiles: new Map(),
  requests: [],
};
const seed = (name, o = {}) => {
  fs.mkdirSync(home(name), { recursive: true });
  state.profiles.set(name, {
    home: home(name),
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
};
// Insertion order = the served order (the real route answers default first, then by name).
seed('default', {
  is_default: true,
  has_env: true,
  gateway_running: true,
  skill_count: 204,
  display_name: '',
});
seed('edith', {
  description: 'seed desc',
  description_auto: true,
  has_alias: true,
  skill_count: 3,
  model: 'm1',
  provider: 'p1',
});
seed('friday', {});
seed('karen', {});
seed('settle', {});
// The fallback-shaped row: the directory-scan shape carries NO display_name key at all.
seed('legacy', { fallback: true });
seed('echo422', {});
fs.writeFileSync(path.join(home('edith'), 'SOUL.md'), 'Edith seed soul.');
fs.writeFileSync(path.join(home('friday'), 'SOUL.md'), 'Friday soul.');
// rowFor serves the 16-key shape; the fallback row omits display_name like the real scan.
const rowFor = (name) => {
  const p = state.profiles.get(name);
  const row = {
    name,
    path: p.home,
    is_default: p.is_default,
    model: p.model,
    provider: p.provider,
    has_env: p.has_env,
    skill_count: p.skill_count,
    gateway_running: p.gateway_running,
    description: p.description,
    description_auto: p.description_auto,
    bot_title: p.bot_title,
    distribution_name: p.distribution_name,
    distribution_version: p.distribution_version,
    distribution_source: p.distribution_source,
    has_alias: p.has_alias,
  };
  if (!p.fallback) row.display_name = p.display_name;
  return row;
};
// _resolve_profile_dir: invalid shape 400s with the naming rule, unknown 404s.
const resolveErr = (name) => {
  if (!PROFILE_ID_RE.test(name)) return { status: 400, detail: namingDetail(name) };
  if (!state.profiles.has(name))
    return { status: 404, detail: `Profile '${name}' does not exist.` };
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
    if (!u.pathname.startsWith('/api/profiles')) return send(404, { detail: 'Not Found' });
    if (!authed) return send(401, { detail: 'Unauthorized' });
    const m = u.pathname.match(/^\/api\/profiles(?:\/([^/]+)(?:\/(soul|description))?)?$/);
    if (!m) return send(404, { detail: 'Not Found' });
    const name = m[1] ? decodeURIComponent(m[1]) : null;
    const sub = m[2] ?? null;
    // GET /api/profiles — the machine-global roster: {profiles:[row,…]}, insertion order.
    if (!name && req.method === 'GET')
      return send(200, { profiles: [...state.profiles.keys()].map(rowFor) });
    if (!name) return send(404, { detail: 'Not Found' });
    const pErr = resolveErr(name);
    if (pErr) return send(pErr.status, { detail: pErr.detail });
    const p = state.profiles.get(name);
    const soulPath = path.join(p.home, 'SOUL.md');
    // GET .../soul — the file's content, or {content:'', exists:false} when absent.
    if (sub === 'soul' && req.method === 'GET') {
      if (!fs.existsSync(soulPath)) return send(200, { content: '', exists: false });
      return send(200, { content: fs.readFileSync(soulPath, 'utf8'), exists: true });
    }
    // PUT .../soul — the ProfileSoulUpdate body {content}; '' is legal (clears). The
    // echo422 profile simulates a server-side validation error that ECHOES the input.
    if (sub === 'soul' && req.method === 'PUT') {
      if (!body || typeof body.content !== 'string')
        return send(422, { detail: [{ msg: 'content must be a string' }] });
      if (name === 'echo422')
        return send(422, {
          detail: `Input error: content '${body.content}' is not a valid string`,
        });
      fs.writeFileSync(soulPath, body.content, 'utf8');
      return send(200, { ok: true });
    }
    // PUT .../description — strip + echo + description_auto:false (profiles.py:1042-1053).
    if (sub === 'description' && req.method === 'PUT') {
      if (!body || typeof body.description !== 'string')
        return send(422, { detail: [{ msg: 'description must be a string' }] });
      const text = (body.description || '').trim();
      p.description = text;
      p.description_auto = false;
      return send(200, { ok: true, description: text, description_auto: false });
    }
    // PATCH .../{name} — the ProfileRename body {new_name}. default is display-name-only
    // (64-char cap); named profiles MOVE the directory; collision/same-name 400s with the
    // server's FileExistsError text.
    if (!sub && req.method === 'PATCH') {
      if (!body || typeof body.new_name !== 'string')
        return send(422, { detail: [{ msg: 'new_name must be a string' }] });
      if (name === 'default') {
        const dn = body.new_name.trim();
        if (!dn) return send(400, { detail: 'Display name cannot be empty.' });
        if (dn.length > 64)
          return send(400, { detail: 'Display name is too long (max 64 characters).' });
        p.display_name = dn;
        return send(200, { ok: true, name: 'default', display_name: dn, path: p.home });
      }
      const canon = body.new_name.trim().toLowerCase();
      if (!PROFILE_ID_RE.test(canon)) return send(400, { detail: namingDetail(canon) });
      if (RESERVED.has(canon))
        return send(400, { detail: `Cannot rename to the reserved name '${canon}'.` });
      if (state.profiles.has(canon))
        return send(400, {
          detail: `A profile named '${canon}' already exists. Choose a different name, or remove the existing profile first.`,
        });
      fs.renameSync(p.home, home(canon));
      p.home = home(canon);
      state.profiles.delete(name);
      state.profiles.set(canon, p);
      return send(200, { ok: true, name: canon, path: p.home });
    }
    // DELETE .../{name} — default refuses; the settle profile answers the settlement-
    // pending 200 variant; everyone else is removed with its directory.
    if (!sub && req.method === 'DELETE') {
      if (name === 'default')
        return send(400, {
          detail:
            'Cannot delete the default profile (~/.hermes).\nTo remove everything, use: hermes uninstall',
        });
      fs.rmSync(p.home, { recursive: true, force: true });
      state.profiles.delete(name);
      if (name === 'settle')
        return send(200, {
          ok: true,
          path: p.home,
          identity_settled: false,
          settlement_pending: true,
          retry_command: 'hermes profile purge-identity settle',
        });
      return send(200, { ok: true, path: p.home });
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
  assert.equal(gw.token, 'prof-tok-1', 'connect() cached the session token');

  // ── list: 16-key rows + the fallback-shaped row, server order, MACHINE-GLOBAL ─────────────
  const list = await profilesListRest(gw, {});
  assert.equal(list.ok, true);
  assert.deepEqual(
    list.data.profiles.map((p) => p.name),
    ['default', 'edith', 'friday', 'karen', 'settle', 'legacy', 'echo422'],
    'the server order is preserved (default first, no re-sort)',
  );
  const listHit = state.requests.find((r) => r.path === '/api/profiles' && r.method === 'GET');
  assert.equal(listHit.token, 'prof-tok-1', 'the cached token authenticated the request');
  assert.deepEqual(
    listHit.query,
    {},
    'the roster is machine-global: even with a gateway profile pick, NO query params ride',
  );
  const byName = Object.fromEntries(list.data.profiles.map((p) => [p.name, p]));
  assert.equal(byName.default.is_default, true);
  assert.equal(byName.default.skill_count, 204);
  assert.equal(byName.edith.display_name, '');
  assert.equal(byName.edith.has_alias, true);
  assert.equal(byName.edith.description, 'seed desc');
  assert.equal(byName.edith.description_auto, true);
  // The fallback row (no display_name on the wire) normalizes to '' — the key is present.
  assert.equal(byName.legacy.display_name, '');
  assert.equal('display_name' in byName.legacy, true);
  assert.equal(byName.legacy.skill_count, 0);

  // ── soul: seeded read, missing read, write-to-tmp, '' clear, 400/404, 422 echo-absent ─────
  const soul = await profileGetSoulRest(gw, 'edith');
  assert.deepEqual(soul, { ok: true, data: { content: 'Edith seed soul.', exists: true } });
  const soulHit = state.requests.find((r) => r.path === '/api/profiles/edith/soul');
  assert.deepEqual(soulHit.query, {}, 'the soul route carries no query params');
  const noSoul = await profileGetSoulRest(gw, 'karen');
  assert.deepEqual(noSoul.data, { content: '', exists: false }, 'a missing file is data');
  const written = await profileSetSoulRest(gw, 'edith', 'a rewritten soul.');
  assert.deepEqual(written, { ok: true, data: { name: 'edith' } });
  assert.equal(
    fs.readFileSync(path.join(home('edith'), 'SOUL.md'), 'utf8'),
    'a rewritten soul.',
    'the write landed in the tmp profile dir',
  );
  const putHit = state.requests.filter((r) => r.method === 'PUT').at(-1);
  assert.deepEqual(putHit.body, { content: 'a rewritten soul.' });
  assert.equal(putHit.contentType, 'application/json');
  const reread = await profileGetSoulRest(gw, 'edith');
  assert.deepEqual(reread.data, { content: 'a rewritten soul.', exists: true });
  // '' is LEGAL — it clears the soul (the file is rewritten empty, so exists stays true).
  const cleared = await profileSetSoulRest(gw, 'edith', '');
  assert.equal(cleared.ok, true);
  const afterClear = await profileGetSoulRest(gw, 'edith');
  assert.deepEqual(afterClear.data, { content: '', exists: true });
  // Unknown profile 404s -> not_found; an invalid name 400s with the naming-rule text.
  const ghost = await profileGetSoulRest(gw, 'ghost');
  assert.equal(ghost.error.code, 'not_found');
  assert.match(ghost.error.message, /does not exist/);
  const badName = await profileGetSoulRest(gw, 'Bad Name!');
  assert.equal(badName.error.code, 'bad_request');
  assert.match(badName.error.message, /not a valid profile name/);
  // A server-side 422 that ECHOES the submitted content: the fixed message replaces it.
  const LEAK = 'NEVER-RENDER-soul-content-7b1c';
  const e422 = await profileSetSoulRest(gw, 'echo422', LEAK);
  assert.equal(e422.error.code, 'bad_request');
  assert.equal(e422.error.status, 422);
  assert.equal(e422.error.message, 'the Hermes backend rejected the request');
  assert.equal(
    JSON.stringify(e422).includes(LEAK),
    false,
    'the echoed soul content never surfaces',
  );

  // ── description: strip + echo + description_auto:false, visible on the refetch ────────────
  const desc = await profileSetDescriptionRest(gw, 'edith', '  a routed work profile  ');
  assert.deepEqual(desc, {
    ok: true,
    data: { name: 'edith', description: 'a routed work profile' },
  });
  const descHit = state.requests.filter((r) => r.method === 'PUT').at(-1);
  assert.deepEqual(descHit.body, { description: 'a routed work profile' }, 'trimmed on the wire');
  const relist = await profilesListRest(gw, {});
  const edithRow = relist.data.profiles.find((p) => p.name === 'edith');
  assert.equal(edithRow.description, 'a routed work profile');
  assert.equal(edithRow.description_auto, false, 'the server forces description_auto:false');
  // '' clears the description.
  const descClear = await profileSetDescriptionRest(gw, 'edith', '');
  assert.deepEqual(descClear.data, { name: 'edith', description: '' });

  // ── rename: same-name zero-fetch, collision 400, unknown 404, default display name, move ──
  const before = state.requests.length;
  const same = await profileRenameRest(gw, ' edith ', 'edith');
  assert.equal(same.error.code, 'bad_request');
  assert.match(same.error.message, /already the profile's name/);
  assert.equal(state.requests.length, before, 'the same-name refusal never hit the network');
  const clash = await profileRenameRest(gw, 'friday', 'edith');
  assert.equal(clash.error.code, 'bad_request');
  assert.match(clash.error.message, /A profile named 'edith' already exists/);
  const ghostRename = await profileRenameRest(gw, 'ghost', 'x1');
  assert.equal(ghostRename.error.code, 'not_found');
  const patchHit = state.requests.filter((r) => r.method === 'PATCH').at(-1);
  assert.deepEqual(patchHit.query, {}, 'the rename route carries no query params');
  // default: display-name-only — the id stays 'default', the reply carries display_name.
  const dflt = await profileRenameRest(gw, 'default', 'Home Base');
  assert.deepEqual(dflt, { ok: true, data: { name: 'default', displayName: 'Home Base' } });
  const dfltRow = (await profilesListRest(gw, {})).data.profiles.find((p) => p.name === 'default');
  assert.equal(dfltRow.display_name, 'Home Base');
  // Named: the directory MOVES — the soul rides along, the old name is gone.
  const renamed = await profileRenameRest(gw, 'friday', 'friday2');
  assert.deepEqual(renamed, { ok: true, data: { name: 'friday2' } });
  assert.equal(state.profiles.has('friday'), false);
  assert.equal(state.profiles.has('friday2'), true);
  assert.equal(fs.existsSync(path.join(home('friday'), 'SOUL.md')), false);
  const movedSoul = await profileGetSoulRest(gw, 'friday2');
  assert.deepEqual(movedSoul.data, { content: 'Friday soul.', exists: true }, 'the soul moved');

  // ── remove: default 400 passthrough, unknown 404, settlement 200 is ok DATA, normal 200 ───
  const defRm = await profileRemoveRest(gw, 'default');
  assert.equal(defRm.error.code, 'bad_request');
  assert.match(defRm.error.message, /Cannot delete the default profile/);
  const ghostRm = await profileRemoveRest(gw, 'ghost');
  assert.equal(ghostRm.error.code, 'not_found');
  const delHit = state.requests.filter((r) => r.method === 'DELETE').at(-1);
  assert.equal(delHit.body, null, 'the delete route takes no body');
  const settleRm = await profileRemoveRest(gw, 'settle');
  assert.equal(settleRm.ok, true, 'settlement_pending rides as ok data, never an error');
  assert.deepEqual(settleRm.data, {
    name: 'settle',
    settlementPending: true,
    retryCommand: 'hermes profile purge-identity settle',
  });
  const karenRm = await profileRemoveRest(gw, 'karen');
  assert.deepEqual(karenRm, { ok: true, data: { name: 'karen' } });
  assert.equal(fs.existsSync(path.join(home('karen'))), false, 'the directory is gone');
  const afterRm = await profilesListRest(gw, {});
  assert.deepEqual(
    afterRm.data.profiles.map((p) => p.name),
    // Insertion order: friday2 moved to the end on rename; settle + karen were removed.
    ['default', 'edith', 'legacy', 'echo422', 'friday2'],
    'the removed rows left the roster',
  );

  // ── empty-name refusals are LOCAL: zero network hits across the whole family ───────────────
  const beforeLocal = state.requests.length;
  for (const [fn, args] of [
    [profileGetSoulRest, ['  ']],
    [profileSetSoulRest, ['', 'text']],
    [profileSetSoulRest, ['edith', 42]],
    [profileSetDescriptionRest, [null, 'text']],
    [profileRenameRest, ['', 'x1']],
    [profileRemoveRest, ['']],
  ]) {
    const r = await fn(gw, ...args);
    assert.equal(r.error.code, 'bad_request', `${fn.name} ${JSON.stringify(args)}`);
  }
  assert.equal(state.requests.length, beforeLocal, 'the rejections never hit the network');

  // ── machine-global pin: NOT ONE profiles request carried a ?profile= query ─────────────────
  for (const r of state.requests.filter((r) => r.path.startsWith('/api/profiles')))
    assert.deepEqual(r.query, {}, `${r.method} ${r.path} carried query params`);

  // ── token rotation survives a write: the stale token 401s once, the re-read wins ────────────
  state.token = 'prof-tok-2';
  const rot = await profileSetSoulRest(gw, 'edith', 'rotated soul');
  assert.equal(rot.ok, true, 'the retry with the rotated token succeeds');
  assert.equal(gw.token, 'prof-tok-2', 'the rotated token is re-cached');
  const rotHits = state.requests.filter(
    (r) => r.method === 'PUT' && r.path === '/api/profiles/edith/soul',
  );
  const rotTail = rotHits.slice(-2);
  assert.equal(rotTail[0].token, 'prof-tok-1', 'the first rotation attempt used the stale token');
  assert.equal(rotTail[1].token, 'prof-tok-2', 'the retry used the fresh token');
  assert.deepEqual(rotTail[1].body, { content: 'rotated soul' }, 'the body survived');
  assert.equal(
    fs.readFileSync(path.join(home('edith'), 'SOUL.md'), 'utf8'),
    'rotated soul',
    'the write landed after rotation',
  );

  gw.close();
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// ── sidekick wiring: the profiles.* dispatch branches (source-pinned, house pattern) ────────────
// sidekick.mjs boots the whole app on import, so the handler slice is lifted from source (the
// skillsmanagement.test.mjs pattern) and inspected: every profiles branch sits after the env
// branches and before the WS-RPC proxy, all reply through gatewayRpcReply, the shared
// not-connected guard still precedes them, the imports are present, and the earlier families
// plus the read-only CLI paths stay untouched — INCLUDING the byte-identical hermesprofile:
// switch flow (sidekick.mjs:6030-6044), which this batch must not change.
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
    ['profiles.list', 'profilesListRest'],
    ['profiles.getSoul', 'profileGetSoulRest'],
    ['profiles.setSoul', 'profileSetSoulRest'],
    ['profiles.setDescription', 'profileSetDescriptionRest'],
    ['profiles.rename', 'profileRenameRest'],
    ['profiles.remove', 'profileRemoveRest'],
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
  }
  // The profiles branches sit AFTER the env branches (the cluster order is preserved).
  const envAt = fn.indexOf("m.method === 'env.removeKey'");
  const profAt = fn.indexOf("m.method === 'profiles.list'");
  assert.ok(envAt >= 0 && envAt < profAt, 'profiles.list follows env.removeKey');
  // The nested-params call shapes.
  assert.ok(fn.includes('profilesListRest(hermesGateway, m.params ?? {})'));
  assert.ok(fn.includes('profileGetSoulRest(hermesGateway, p.name)'));
  assert.ok(fn.includes('profileSetSoulRest(hermesGateway, p.name, p.content)'));
  assert.ok(fn.includes('profileSetDescriptionRest(hermesGateway, p.name, p.description)'));
  assert.ok(fn.includes('profileRenameRest(hermesGateway, p.name, p.new_name'));
  assert.ok(fn.includes('profileRemoveRest(hermesGateway, p.name, { timeoutMs: p.timeout_ms })'));
  // The retarget source pins: rename moves the pick old -> new, remove resets it to null,
  // and both drop the backend snapshot (the behavioral runs below prove they fire).
  const renameFlat = fn.slice(
    fn.indexOf("m.method === 'profiles.rename'"),
    fn.indexOf("m.method === 'profiles.remove'"),
  );
  assert.ok(renameFlat.includes('config.hermesProfile === p.name'));
  assert.ok(renameFlat.includes('config.hermesProfile = r.data.name'));
  assert.ok(renameFlat.includes('dropBackends()'));
  const removeFlat = fn.slice(
    fn.indexOf("m.method === 'profiles.remove'"),
    fn.indexOf('const result = await hermesGateway.send'),
  );
  assert.ok(removeFlat.includes('config.hermesProfile === p.name'));
  assert.ok(removeFlat.includes('config.hermesProfile = null'));
  assert.ok(removeFlat.includes('dropBackends()'));
  // The imports the branches need are all present.
  for (const helper of [
    'profilesListRest',
    'profileGetSoulRest',
    'profileSetSoulRest',
    'profileSetDescriptionRest',
    'profileRenameRest',
    'profileRemoveRest',
  ]) {
    assert.ok(src.includes(`  ${helper},`), `${helper} is imported in sidekick.mjs`);
  }
  // The hermesprofile: switch flow stays BYTE-IDENTICAL (sidekick.mjs:6030-6044).
  const SWITCH_FLOW = [
    "} else if (id.startsWith('hermesprofile:')) {",
    "    // The Model page's profile pick: which Hermes profile answers the chat from the next turn",
    "    // on; an empty name goes back to the CLI's active profile.",
    "    const name = id.slice('hermesprofile:'.length) || null;",
    '    config.hermesProfile = name;',
    '    agent = null; // the next turn builds on the new profile',
    '    saveConfig();',
    '    menu();',
    '    panel();',
    '    say(',
    '      name',
    '        ? `The chat now answers as the ${name} profile.`',
    '        : "The chat answers as the CLI\'s active profile again.",',
    "      'happy',",
    '    );',
  ].join('\n');
  assert.ok(src.includes(SWITCH_FLOW), 'the hermesprofile: switch flow is byte-identical');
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
  ]) {
    assert.ok(fn.includes(`m.method === '${method}'`), `the ${method} branch is intact`);
  }
  // The read-only CLI paths stay untouched.
  assert.ok(src.includes('await hermesSkills(req, { env: process.env })'));
  assert.ok(src.includes('hermesMcps(req, { env: process.env })'));
  assert.ok(src.includes('await hermesCron(req, { env: process.env })'));
}

// ── sidekick post-actions, RUN for real: the rename/remove branches in a vm ─────────────────────
// The branch bodies are extracted from sidekick.mjs source and executed against stubbed
// composites + the REAL agentbackends module: renaming the chat's profile must retarget
// config.hermesProfile old -> new, deleting it must reset the pick to null (including a
// settlement-pending delete — the directory is gone), and both must null the agent, save the
// config, push the panel, and call dropBackends() so the snapshot goes stale. A rename of a
// DIFFERENT profile, or a failed write, must touch nothing.
{
  const { listAgentBackends, backendsStale, dropBackends } = await import('../agentbackends.mjs');
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const renameAt = src.indexOf("if (m.method === 'profiles.rename') {");
  const removeAt = src.indexOf("if (m.method === 'profiles.remove') {");
  const proxyAt = src.indexOf('const result = await hermesGateway.send', removeAt);
  assert.ok(renameAt >= 0 && removeAt > renameAt && proxyAt > removeAt, 'the branches exist');
  const renameSlice = src.slice(renameAt, removeAt);
  const removeSlice = src.slice(removeAt, proxyAt);
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'profilesroster-sidekick-'));
  // Seed a FRESH detection snapshot so staleness is observable (fake adapters: no CLI runs).
  const seedSnapshot = async () => {
    await listAgentBackends({
      env: { VOICEASSISTANTS_HERMES_HOME: fakeHome },
      adapters: { hermes: { presence: async () => ({ found: true }) } },
      force: true,
    });
    assert.equal(backendsStale(), false, 'the snapshot is fresh before the branch runs');
  };
  const runBranch = async ({ pick, method, params, renameResult, removeResult }) => {
    await seedSnapshot();
    const calls = { save: 0, panel: 0, rename: [], remove: [] };
    const sandbox = {
      hermesGateway: {},
      config: { hermesProfile: pick },
      agent: { sentinel: true },
      saveConfig: () => {
        calls.save += 1;
      },
      dropBackends, // the REAL module function — its effect is backendsStale()
      panel: () => {
        calls.panel += 1;
      },
      gatewayRpcReply: (m, r, result) => ({
        type: 'panel',
        msg: {
          kind: 'agents',
          view: 'gatewayRpc',
          echo: m.echo ?? null,
          method: m.method,
          ...(r.ok ? { result } : { error: r.error }),
        },
      }),
      profileRenameRest: async (g, name, newName, opts) => {
        calls.rename.push({ name, newName, opts });
        return renameResult;
      },
      profileRemoveRest: async (g, name, opts) => {
        calls.remove.push({ name, opts });
        return removeResult;
      },
    };
    sandbox.__msg = { method, params, echo: 'x' };
    vm.createContext(sandbox);
    vm.runInContext(
      `globalThis.renameBranch = async (m) => { ${renameSlice} };` +
        `globalThis.removeBranch = async (m) => { ${removeSlice} };`,
      sandbox,
    );
    const branch = method === 'profiles.rename' ? 'renameBranch' : 'removeBranch';
    const reply = await vm.runInContext(`${branch}(__msg)`, sandbox);
    const after = vm.runInContext('({ agent, pick: config.hermesProfile })', sandbox);
    return { reply, after, calls };
  };

  // Rename of the chat's profile: the pick retargets old -> new, everything else fires.
  const ren = await runBranch({
    pick: 'oldname',
    method: 'profiles.rename',
    params: { name: 'oldname', new_name: 'newname', timeout_ms: 25_000 },
    renameResult: { ok: true, data: { name: 'newname' } },
  });
  assert.equal(ren.reply.type, 'panel');
  assert.deepEqual(ren.reply.msg.result, { name: 'newname' });
  assert.equal(ren.after.pick, 'newname', 'the chat pick retargets old -> new');
  assert.equal(ren.after.agent, null, 'the agent is dropped for the next turn');
  assert.equal(ren.calls.save, 1, 'the config is saved');
  assert.equal(ren.calls.panel, 1, 'the panel is pushed');
  assert.equal(ren.calls.rename[0].opts.timeoutMs, 25_000, 'the op timeout rides the params');
  assert.equal(backendsStale(), true, 'dropBackends() ran: the snapshot is stale');

  // Rename of a DIFFERENT profile: the pick and the snapshot stay untouched.
  const renOther = await runBranch({
    pick: 'other',
    method: 'profiles.rename',
    params: { name: 'friday', new_name: 'friday2' },
    renameResult: { ok: true, data: { name: 'friday2' } },
  });
  assert.equal(renOther.after.pick, 'other');
  assert.equal(renOther.calls.save, 0);
  assert.equal(renOther.calls.panel, 0);
  assert.equal(backendsStale(), false, 'a foreign rename leaves the snapshot fresh');

  // A FAILED rename retargets nothing either.
  const renFail = await runBranch({
    pick: 'oldname',
    method: 'profiles.rename',
    params: { name: 'oldname', new_name: 'newname' },
    renameResult: { ok: false, error: { code: 'bad_request', message: 'nope' } },
  });
  assert.equal(renFail.after.pick, 'oldname');
  assert.deepEqual(
    renFail.after.agent,
    { sentinel: true },
    'a failed write must NOT drop the agent',
  );
  assert.equal(renFail.calls.save, 0);
  assert.equal(backendsStale(), false);

  // Delete of the chat's profile: the pick resets to null, everything else fires.
  const del = await runBranch({
    pick: 'oldname',
    method: 'profiles.remove',
    params: { name: 'oldname', timeout_ms: 25_000 },
    removeResult: { ok: true, data: { name: 'oldname' } },
  });
  assert.equal(del.after.pick, null, 'the chat pick resets to null');
  assert.equal(del.after.agent, null);
  assert.equal(del.calls.save, 1);
  assert.equal(del.calls.panel, 1);
  assert.equal(del.calls.remove[0].opts.timeoutMs, 25_000);
  assert.equal(backendsStale(), true, 'dropBackends() ran: the snapshot is stale');

  // A settlement-pending delete (ok:true DATA) still resets the pick — the directory is gone.
  const delSettle = await runBranch({
    pick: 'oldname',
    method: 'profiles.remove',
    params: { name: 'oldname' },
    removeResult: {
      ok: true,
      data: {
        name: 'oldname',
        settlementPending: true,
        retryCommand: 'hermes profile purge-identity oldname',
      },
    },
  });
  assert.equal(delSettle.after.pick, null);
  assert.equal(delSettle.calls.save, 1);
  assert.equal(backendsStale(), true);

  // Delete of a DIFFERENT profile: nothing fires.
  const delOther = await runBranch({
    pick: 'other',
    method: 'profiles.remove',
    params: { name: 'karen' },
    removeResult: { ok: true, data: { name: 'karen' } },
  });
  assert.equal(delOther.after.pick, 'other');
  assert.equal(delOther.calls.save, 0);
  assert.equal(backendsStale(), false);
  fs.rmSync(fakeHome, { recursive: true, force: true });
}
console.log('profiles roster tests: passed');
