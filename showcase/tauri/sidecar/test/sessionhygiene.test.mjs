// End-to-end tests for the Session store hygiene backend (Phase-4 ops): a throwaway node:http
// server on an ephemeral port plays the part of `hermes serve` — dashboard HTML embedding a
// session token plus the /api/sessions hygiene family over an in-memory store that reproduces
// the REAL route behaviors (hermes_cli/web_routers/sessions.py @ v0.23.0): GET
// /api/sessions/stats answers the store counters (:538-557), GET /api/sessions/empty/count
// counts ended/non-archived rows with NO messages (:511-516), DELETE /api/sessions/empty
// deletes them in one pass behind the destructive_profile gate (:519-535, _common.py:62-84 —
// an unnamed target 400s on a multiplexed backend with the naming-rule detail), and POST
// /api/sessions/prune answers a dry_run PREVIEW (read-only open, :92, :101-114 — the gate is
// SKIPPED for a dry run, :984-985) vs the REAL delete ({removed, skipped_open}, :116-119),
// honoring older_than_days and counting open matches in skipped_open. Driven through a real
// HermesGateway + real fetch: the full hygiene → delete-empty → preview → prune → re-read
// lifecycle, the server-side naming rule riding through as bad_request, a dry-run preview
// working unnamed despite the multiplex flag, and token rotation mid-session with the write
// landing. The sidekick's sessions.* dispatch branches are source-pinned the way
// profilesroster.test.mjs does it (sidekick.mjs boots the whole app on import): they sit
// after the guard + config branches, delegate to the right helpers, reply through
// gatewayRpcReply, answer before the WS-RPC proxy, and NEVER log m.params or a response body.
// Fixtures use plain names/ids only (no API-key-shaped strings anywhere). No real hermes
// binary, no external network; the server is always closed so the runner never hangs.
// Run: node test/sessionhygiene.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import {
  HermesGateway,
  sessionsHygieneRest,
  sessionsEmptyCountRest,
  sessionsDeleteEmptyRest,
  sessionsPruneRest,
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
// Mirrors of the real server's semantics: the stats counters, the empty-row definition (ended,
// non-archived, NO messages — sessions.py:513, :523-525), the destructive_profile naming rule
// (_common.py:62-84: an unnamed target 400s while the backend hosts several profiles), and the
// prune dry_run preview vs real run (older_than_days cutoff on last_active, open matches counted
// in skipped_open — sessions.py:77-121). The store is a plain in-memory array; "now" is pinned
// at server build so the age fixtures are deterministic.
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const namingDetail = (route) =>
  `${route} requires an explicit profile: this backend serves several profiles, so an unnamed target would act on the wrong profile's data.`;
const state = {
  token: 'hyg-tok-1',
  multiplex: true, // the live gateway IS multiplexed (/api/status → gateway_mode: "multiplex")
  requests: [],
  rows: [
    // id, source, title, model, started/last_active (epoch s), message_count, ended, archived
    {
      id: 's-old-1',
      source: 'gui',
      title: 'Old chat one',
      model: 'gpt-test',
      started_at: NOW - 130 * DAY,
      last_active: NOW - 120 * DAY,
      message_count: 5,
      ended: true,
      archived: false,
    },
    {
      id: 's-old-2',
      source: 'gui',
      title: 'Old empty chat',
      model: 'gpt-test',
      started_at: NOW - 105 * DAY,
      last_active: NOW - 100 * DAY,
      message_count: 0,
      ended: true,
      archived: false,
    },
    {
      id: 's-empty-a',
      source: 'local',
      title: 'Empty one',
      model: 'gpt-test',
      started_at: NOW - 11 * DAY,
      last_active: NOW - 10 * DAY,
      message_count: 0,
      ended: true,
      archived: false,
    },
    {
      id: 's-empty-b',
      source: 'local',
      title: 'Empty two',
      model: 'gpt-test',
      started_at: NOW - 6 * DAY,
      last_active: NOW - 5 * DAY,
      message_count: 0,
      ended: true,
      archived: false,
    },
    {
      id: 's-open-old',
      source: 'oneshot',
      title: 'Old open chat',
      model: 'gpt-test',
      started_at: NOW - 210 * DAY,
      last_active: NOW - 200 * DAY,
      message_count: 3,
      ended: false,
      archived: false,
    },
    {
      id: 's-recent',
      source: 'gui',
      title: 'Recent chat',
      model: 'gpt-test',
      started_at: NOW - 3 * DAY,
      last_active: NOW - 2 * DAY,
      message_count: 7,
      ended: true,
      archived: false,
    },
  ],
};
const isEmptyRow = (r) => r.message_count === 0 && r.ended && !r.archived;
const statsOf = () => {
  const bySource = {};
  for (const r of state.rows) bySource[r.source] = (bySource[r.source] || 0) + 1;
  return {
    total: state.rows.length,
    active_store: state.rows.filter((r) => !r.archived).length,
    archived: state.rows.filter((r) => r.archived).length,
    messages: state.rows.reduce((n, r) => n + r.message_count, 0),
    by_source: bySource,
  };
};
// _prune_sessions' selection, reduced to what these fixtures exercise: ended/non-archived rows
// older than the cutoff match; open (not-ended) rows older than the cutoff count as skipped_open.
const pruneSelection = (olderDays) => {
  const cutoff = NOW - olderDays * DAY;
  const matched = state.rows
    .filter((r) => r.ended && !r.archived && r.last_active < cutoff)
    .sort((a, b) => a.last_active - b.last_active); // the route orders by last activity
  const skippedOpen = state.rows.filter((r) => !r.ended && r.last_active < cutoff).length;
  return { matched, skippedOpen };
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
    state.requests.push({
      method: req.method,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      token: req.headers['x-hermes-session-token'] ?? null,
      body,
    });
    const authed = req.headers['x-hermes-session-token'] === state.token;
    if (!authed) return send(401, { detail: 'Unauthorized' });
    // GET /api/sessions/stats — the store counters (sessions.py:538-557), read-only.
    if (u.pathname === '/api/sessions/stats' && req.method === 'GET') return send(200, statsOf());
    // GET /api/sessions/empty/count — the "Delete empty (N)" badge (sessions.py:511-516).
    if (u.pathname === '/api/sessions/empty/count' && req.method === 'GET')
      return send(200, { count: state.rows.filter(isEmptyRow).length });
    // DELETE /api/sessions/empty — one pass over the empty rows behind the naming gate
    // (sessions.py:519-535): unnamed on a multiplexed backend 400s with the rule detail.
    if (u.pathname === '/api/sessions/empty' && req.method === 'DELETE') {
      const prof = (u.searchParams.get('profile') || '').trim();
      if (!prof && state.multiplex)
        return send(400, { detail: namingDetail('DELETE /api/sessions/empty') });
      const doomed = state.rows.filter(isEmptyRow);
      state.rows = state.rows.filter((r) => !isEmptyRow(r));
      return send(200, { ok: true, deleted: doomed.length });
    }
    // POST /api/sessions/prune — dry_run preview vs real run (sessions.py:77-121, :981-991).
    // The older_than_days validation 400s for BOTH modes (:81-82); the destructive gate applies
    // ONLY to the real run (:984-989 — "a dry run deletes nothing, so it keeps working unnamed").
    if (u.pathname === '/api/sessions/prune' && req.method === 'POST') {
      const olderDays = body?.older_than_days;
      if (typeof olderDays !== 'number' || olderDays < 1)
        return send(400, { detail: 'older_than_days must be >= 1' });
      const dryRun = body?.dry_run === true;
      const prof = typeof body?.profile === 'string' ? body.profile.trim() : '';
      if (!dryRun && !prof && state.multiplex)
        return send(400, { detail: namingDetail('POST /api/sessions/prune') });
      const { matched, skippedOpen } = pruneSelection(olderDays);
      if (dryRun) {
        return send(200, {
          ok: true,
          removed: 0,
          matched: matched.length,
          skipped_open: skippedOpen,
          oldest_last_active: matched.length ? matched[0].last_active : null,
          newest_last_active: matched.length ? matched[matched.length - 1].last_active : null,
          oldest_started_at: matched.length ? Math.min(...matched.map((r) => r.started_at)) : null,
          newest_started_at: matched.length ? Math.max(...matched.map((r) => r.started_at)) : null,
          sessions: matched.map((r) => ({
            id: r.id,
            source: r.source,
            title: r.title,
            model: r.model,
            started_at: r.started_at,
            last_active: r.last_active,
            message_count: r.message_count,
          })),
        });
      }
      const ids = new Set(matched.map((r) => r.id));
      state.rows = state.rows.filter((r) => !ids.has(r.id));
      return send(200, { ok: true, removed: matched.length, skipped_open: skippedOpen });
    }
    send(404, { detail: 'Not Found' });
  });
});
server.listen(0, '127.0.0.1');
await waitUntil(() => server.listening);
const base = `http://127.0.0.1:${server.address().port}`;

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
  assert.equal(gw.token, 'hyg-tok-1', 'connect() cached the session token');

  // ── hygiene read #1: the full store summary in one shot ────────────────────────────────────
  const h1 = await sessionsHygieneRest(gw, {});
  assert.equal(h1.ok, true);
  assert.deepEqual(h1.data.stats, {
    total: 6,
    active_store: 6,
    archived: 0,
    messages: 15,
    by_source: { gui: 3, local: 2, oneshot: 1 },
  });
  assert.deepEqual(h1.data.empty, { count: 3 }, 'three ended/no-message rows are empty');
  const statHit = state.requests.find((r) => r.path === '/api/sessions/stats');
  const cntHit = state.requests.find((r) => r.path === '/api/sessions/empty/count');
  assert.equal(statHit.query.profile, 'edith', 'the gateway profile scoped both read legs');
  assert.equal(cntHit.query.profile, 'edith');
  assert.deepEqual(
    Object.keys(statHit.query),
    ['profile'],
    'the stats leg carries NO other query params',
  );
  assert.equal(statHit.token, 'hyg-tok-1', 'the cached token authenticated the request');

  // ── the server-side naming rule: an unnamed DELETE on a multiplexed backend 400s ───────────
  // (No local refusal — the pick rides through as-is and the SERVER decides, _common.py:62-84.)
  const gwBare = new HermesGateway({ baseUrl: base, WebSocketImpl: FakeWebSocket });
  const unnamed = await sessionsDeleteEmptyRest(gwBare, { profile: '' });
  assert.equal(unnamed.ok, false);
  assert.equal(unnamed.error.code, 'bad_request');
  assert.equal(
    unnamed.error.message,
    namingDetail('DELETE /api/sessions/empty'),
    'the naming-rule detail rides through verbatim',
  );
  assert.equal(state.rows.length, 6, 'the refused delete changed nothing');
  // A dry-run preview SKIPS the gate entirely (sessions.py:984-985) — unnamed still works.
  const gwBare2 = new HermesGateway({ baseUrl: base, WebSocketImpl: FakeWebSocket });
  const previewUnnamed = await sessionsPruneRest(gwBare2, { olderDays: 90, dryRun: true });
  assert.equal(previewUnnamed.ok, true, 'the preview works unnamed despite the multiplex flag');
  gwBare.close();
  gwBare2.close();

  // ── named delete-empty: the empty rows go, the counts drop ─────────────────────────────────
  const del = await sessionsDeleteEmptyRest(gw, { profile: 'edith' });
  assert.deepEqual(del, { ok: true, data: { deleted: 3 } });
  const delHit = state.requests.filter((r) => r.method === 'DELETE').at(-1);
  assert.equal(delHit.query.profile, 'edith', 'the named pick rode the query');
  assert.equal(delHit.body, null, 'DELETE carries NO body');
  assert.equal(state.rows.length, 3, 'the three empty rows are gone from the store');
  const cnt2 = await sessionsEmptyCountRest(gw, {});
  assert.deepEqual(cnt2.data, { count: 0 }, 'the badge reads zero after the delete');

  // ── prune preview (days=90): matched + skipped_open + projected sample rows ────────────────
  const pv = await sessionsPruneRest(gw, { olderDays: 90, dryRun: true, profile: 'edith' });
  assert.equal(pv.ok, true);
  assert.equal(pv.data.matched, 1, 'only s-old-1 (ended, 120d old) matches after the delete');
  assert.equal(pv.data.skipped_open, 1, 'the 200d-old OPEN session is counted, never deleted');
  assert.equal(pv.data.oldest_last_active, NOW - 120 * DAY);
  assert.equal(pv.data.newest_last_active, NOW - 120 * DAY);
  assert.equal(pv.data.sessions.length, 1);
  assert.deepEqual(Object.keys(pv.data.sessions[0]), [
    'id',
    'source',
    'title',
    'model',
    'started_at',
    'last_active',
    'message_count',
  ]);
  assert.equal(pv.data.sessions[0].id, 's-old-1');
  const pvHit = state.requests.filter((r) => r.method === 'POST').at(-1);
  assert.deepEqual(
    pvHit.body,
    { older_than_days: 90, dry_run: true, profile: 'edith' },
    'the preview body is exactly {older_than_days, dry_run} + the named profile',
  );
  assert.deepEqual(pvHit.query, {}, 'the profile rides the BODY (SessionPrune), not the query');
  assert.equal(
    state.rows.length,
    3,
    'the preview deleted NOTHING (read-only open, sessions.py:92)',
  );

  // ── the real prune run: removed + skipped_open, the store converges ────────────────────────
  const pr = await sessionsPruneRest(gw, { olderDays: 90, dryRun: false, profile: 'edith' });
  assert.deepEqual(pr, { ok: true, data: { removed: 1, skipped_open: 1 } });
  const prHit = state.requests.filter((r) => r.method === 'POST').at(-1);
  assert.deepEqual(prHit.body, { older_than_days: 90, dry_run: false, profile: 'edith' });
  assert.equal(state.rows.length, 2, 's-old-1 is gone; the open and recent rows survive');
  const h2 = await sessionsHygieneRest(gw, {});
  assert.deepEqual(h2.data.stats, {
    total: 2,
    active_store: 2,
    archived: 0,
    messages: 10,
    by_source: { oneshot: 1, gui: 1 },
  });
  assert.deepEqual(h2.data.empty, { count: 0 });

  // ── the older_than_days validation: junk is refused LOCALLY with zero fetches ───────────────
  // (The sidecar never sends < 1 — the server's own 400 for it maps cleanly as bad_request in
  // the unit suite; here the local refusal must not touch the wire.)
  const reqsBefore = state.requests.length;
  const junk = await sessionsPruneRest(gw, { olderDays: 0.5, dryRun: true }, {});
  assert.equal(junk.error.code, 'bad_request', 'the local refusal never touched the wire');
  assert.match(junk.error.message, /whole number of days, 1 or more/);
  assert.equal(state.requests.length, reqsBefore, 'no request was made for the junk days');

  // ── token rotation mid-session: the write still lands ──────────────────────────────────────
  // Plant one more empty row so the rotated delete has work to do, then rotate the token.
  state.rows.push({
    id: 's-empty-rot',
    source: 'gui',
    title: 'Rotated empty chat',
    model: 'gpt-test',
    started_at: NOW - DAY,
    last_active: NOW - DAY,
    message_count: 0,
    ended: true,
    archived: false,
  });
  state.token = 'hyg-tok-2';
  const rot = await sessionsDeleteEmptyRest(gw, { profile: 'edith' });
  assert.equal(rot.ok, true, 'the retry with the rotated token succeeds');
  assert.deepEqual(rot.data, { deleted: 1 });
  assert.equal(gw.token, 'hyg-tok-2', 'the rotated token is re-cached');
  const rotHits = state.requests.filter(
    (r) => r.method === 'DELETE' && r.query.profile === 'edith',
  );
  const rotTail = rotHits.slice(-2);
  assert.equal(rotTail.length, 2, 'one 401 + one retry');
  assert.equal(rotTail[0].token, 'hyg-tok-1', 'the first rotation attempt used the stale token');
  assert.equal(rotTail[1].token, 'hyg-tok-2', 'the retry used the fresh token');
  assert.equal(
    state.rows.some((r) => r.id === 's-empty-rot'),
    false,
    'the write landed',
  );
  // A rotated prune write lands too (the body survives the retry — gatewayRest precedent).
  state.rows.push({
    id: 's-old-rot',
    source: 'local',
    title: 'Rotated old chat',
    model: 'gpt-test',
    started_at: NOW - 100 * DAY,
    last_active: NOW - 95 * DAY,
    message_count: 2,
    ended: true,
    archived: false,
  });
  const rotPrune = await sessionsPruneRest(gw, { olderDays: 90, dryRun: false, profile: 'edith' });
  assert.equal(rotPrune.ok, true);
  assert.deepEqual(rotPrune.data, { removed: 1, skipped_open: 1 });
  assert.equal(
    state.rows.some((r) => r.id === 's-old-rot'),
    false,
  );
  gw.close();
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

// ── sidekick wiring: the sessions.* hygiene dispatch branches (source-pinned, house pattern) ─────
// sidekick.mjs boots the whole app on import, so the handler slice is lifted from source (the
// profilesroster.test.mjs pattern) and inspected: all four branches sit after the not-connected
// guard AND the config branches and before the WS-RPC proxy, all reply through gatewayRpcReply,
// delegate to the right composites, and — the family's logging rule — NEVER hand m.params or a
// response body to a logLine/console call (pure dispatch). The earlier families stay untouched.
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
  const cfgAt = fn.indexOf("m.method === 'config.setField'");
  assert.ok(cfgAt >= 0, 'the config branches exist (the hygiene branches follow them)');
  for (const [method, helper, pins] of [
    [
      'sessions.hygiene',
      'sessionsHygieneRest',
      ['sessionsHygieneRest(hermesGateway, m.params ?? {})'],
    ],
    [
      'sessions.deleteEmpty',
      'sessionsDeleteEmptyRest',
      ['sessionsDeleteEmptyRest(hermesGateway, { profile: p.profile })'],
    ],
    ['sessions.prunePreview', 'sessionsPruneRest', ['olderDays: p.older_days,', 'dryRun: true,']],
    ['sessions.prune', 'sessionsPruneRest', ['olderDays: p.older_days,', 'dryRun: false,']],
  ]) {
    const at = fn.indexOf(`m.method === '${method}'`);
    assert.ok(at >= 0, `the ${method} branch exists`);
    assert.ok(at > guard, `${method} sits after the not-connected guard`);
    assert.ok(at > cfgAt, `${method} sits after the config branches`);
    const nextIf = fn.indexOf("if (m.method === '", at + 1);
    const proxyAt = fn.indexOf('const result = await hermesGateway.send', at);
    const end = [nextIf, proxyAt].filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? fn.length;
    const branch = fn.slice(at, end);
    assert.ok(branch.includes(`await ${helper}(hermesGateway`), `${method} delegates to ${helper}`);
    assert.ok(
      branch.includes('return gatewayRpcReply(m, r, r.ok ? r.data : null);'),
      `${method} replies through gatewayRpcReply`,
    );
    for (const pin of pins) assert.ok(branch.includes(pin), `${method} carries "${pin}"`);
    assert.ok(
      at < fn.indexOf('hermesGateway.send(String(m.method'),
      `${method} is answered before the WS-RPC proxy`,
    );
    // Pure dispatch: no logLine/console may ever receive m.params or a response body.
    assert.ok(!branch.includes('logLine'), `${method} never logs`);
    assert.ok(!branch.includes('console.'), `${method} never logs`);
  }
  // The four branches are the LAST dispatch branches before the WS-RPC proxy (cluster order).
  const pruneAt = fn.indexOf("m.method === 'sessions.prune'");
  assert.ok(pruneAt > cfgAt && pruneAt < fn.indexOf('hermesGateway.send(String(m.method'));
  // The imports the branches need are all present.
  for (const helper of [
    'sessionsEmptyCountRest',
    'sessionsHygieneRest',
    'sessionsDeleteEmptyRest',
    'sessionsPruneRest',
  ]) {
    assert.ok(src.includes(`  ${helper},`), `${helper} is imported in sidekick.mjs`);
  }
  // The earlier families are untouched.
  for (const method of [
    'sessions.list',
    'sessions.search',
    'session.usage',
    'usage.overview',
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
    'config.get',
    'config.setField',
  ]) {
    assert.ok(fn.includes(`m.method === '${method}'`), `the ${method} branch is intact`);
  }
  // The read-only CLI paths stay untouched.
  assert.ok(src.includes('await hermesSkills(req, { env: process.env })'));
  assert.ok(src.includes('hermesMcps(req, { env: process.env })'));
  assert.ok(src.includes('await hermesCron(req, { env: process.env })'));
}
console.log('session hygiene tests: passed');
