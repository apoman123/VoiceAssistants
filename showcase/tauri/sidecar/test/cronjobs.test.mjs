// End-to-end tests for the cron CRUD backend: a throwaway node:http server on an ephemeral port
// plays the part of `hermes serve` — dashboard HTML embedding a session token plus a token-checked
// /api/cron/* family — and the hermes-gateway.mjs cron wrappers are driven through a real
// HermesGateway over real fetch. The WS dial is the only stand-in (this server does not speak
// WebSocket). No real hermes binary, no external network; the server is always closed so the
// runner never hangs. The sidekick's cron.* dispatch is pinned from source the way
// hermeslogs.test.mjs / sessionsbrowse.test.mjs do it, since sidekick.mjs boots the whole app on
// import. Run: node test/cronjobs.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import {
  HermesGateway,
  listCronJobsRest,
  cronJobRunsRest,
  saveCronJobRest,
  cronJobActionRest,
  cronFireRest,
  listCronBlueprintsRest,
  instantiateCronBlueprintRest,
  cronDeliveryTargetsRest,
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

// A miniature cron dashboard: the job store is a Map, every /api/cron/* route checks the
// X-Hermes-Session-Token header, and `state` flips the scenarios (rotation, missing job, ...).
const state = {
  token: 'cron-tok-1',
  jobs: new Map([
    [
      'aaaaaaaaaaaa',
      {
        id: 'aaaaaaaaaaaa',
        name: 'Morning brief',
        prompt: 'summarize the day',
        schedule: { kind: 'cron', expr: '0 9 * * *' },
        schedule_display: 'every day 9:00 AM',
        enabled: true,
        state: 'scheduled',
        next_run_at: '2026-12-20T09:00:00',
        last_run_at: null,
        deliver: 'local',
      },
    ],
  ]),
  runs: [{ id: 'cron_output:aaaaaaaaaaaa:2026-12-18_09-00-00', title: 'COMPLETED', started_at: 1 }],
  requests: [],
  failTrigger: false, // the 409 "already running or claimed" scenario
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
    const body = raw ? JSON.parse(raw) : null;
    const authed = req.headers['x-hermes-session-token'] === state.token;
    state.requests.push({
      method: req.method,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      token: req.headers['x-hermes-session-token'] ?? null,
      body,
    });
    if (!u.pathname.startsWith('/api/cron/')) return send(404, { detail: 'Not Found' });
    if (!authed) return send(401, { detail: 'Unauthorized' });
    // GET /api/cron/jobs — the RAW array of job records (profile param scopes, here it does not).
    if (u.pathname === '/api/cron/jobs' && req.method === 'GET') {
      return send(200, [...state.jobs.values()]);
    }
    // POST /api/cron/jobs — create; the body is the CronJobCreate shape.
    if (u.pathname === '/api/cron/jobs' && req.method === 'POST') {
      if (!body || typeof body.schedule !== 'string' || !body.schedule)
        return send(422, { detail: 'schedule is required' });
      const id = 'cccccccccccc';
      const job = {
        id,
        name: body.name || body.prompt?.slice(0, 50) || 'cron job',
        prompt: body.prompt ?? '',
        schedule: { kind: 'cron', expr: body.schedule },
        enabled: body.paused ? false : true,
        state: body.paused ? 'paused' : 'scheduled',
        deliver: body.deliver ?? 'local',
      };
      state.jobs.set(id, job);
      return send(200, job);
    }
    const m = u.pathname.match(
      /^\/api\/cron\/jobs\/([^/]+)(\/(runs|pause|resume|trigger|cancel))?$/,
    );
    if (m) {
      const id = decodeURIComponent(m[1]);
      const sub = m[3];
      const job = state.jobs.get(id);
      if (!job) return send(404, { detail: 'Job not found' });
      if (!sub && req.method === 'PUT') {
        // PUT — update via the {updates:{...}} envelope; `id` is immutable.
        if (!body || typeof body.updates !== 'object' || body.updates === null)
          return send(422, { detail: 'updates is required' });
        if ('id' in body.updates)
          return send(400, { detail: 'Cron job field(s) cannot be updated: id' });
        Object.assign(job, body.updates);
        return send(200, job);
      }
      if (!sub && req.method === 'DELETE') {
        state.jobs.delete(id);
        return send(200, { ok: true });
      }
      if (sub === 'runs' && req.method === 'GET') {
        const limit = Math.min(100, Math.max(1, Number(u.searchParams.get('limit')) || 20));
        return send(200, { runs: state.runs.slice(0, limit), limit });
      }
      if (sub === 'pause' && req.method === 'POST') {
        job.enabled = false;
        job.state = 'paused';
        return send(200, job);
      }
      if (sub === 'resume' && req.method === 'POST') {
        job.enabled = true;
        job.state = 'scheduled';
        return send(200, job);
      }
      if (sub === 'trigger' && req.method === 'POST') {
        if (state.failTrigger)
          return send(409, {
            detail: 'Job is already running or was claimed by another scheduler',
          });
        job.last_run_at = '2026-12-19T00:00:00';
        return send(200, job);
      }
      if (sub === 'cancel' && req.method === 'POST') {
        return send(200, {
          success: true,
          cancelled: false,
          execution_id: null,
          detail: 'No run of this job is in flight — nothing to cancel.',
          job_id: id,
        });
      }
    }
    if (u.pathname === '/api/cron/blueprints' && req.method === 'GET') {
      return send(200, {
        blueprints: [
          {
            key: 'morning-brief',
            title: 'Morning briefing',
            description: 'A short daily briefing.',
            category: 'daily',
            tags: ['daily'],
            fields: [{ name: 'time', type: 'time', label: 'Time', default: '07:30' }],
          },
        ],
      });
    }
    if (u.pathname === '/api/cron/blueprints/instantiate' && req.method === 'POST') {
      if (!body || body.blueprint !== 'morning-brief')
        return send(404, { detail: `Unknown blueprint: ${body?.blueprint}` });
      const values = body.values ?? {};
      if (!values.time) return send(422, { detail: 'time is required' });
      const id = 'dddddddddddd';
      const job = { id, name: 'Morning briefing', prompt: `brief at ${values.time}` };
      state.jobs.set(id, job);
      return send(200, job);
    }
    if (u.pathname === '/api/cron/delivery-targets' && req.method === 'GET') {
      return send(200, {
        targets: [
          { id: 'local', name: 'Local (save only)', home_target_set: true, home_env_var: null },
        ],
      });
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
  assert.equal(gw.token, 'cron-tok-1', 'connect() cached the session token');

  // ── cron.list: the raw array rides through, wrapped for the panel ───────────────────────────
  const list = await listCronJobsRest(gw, {});
  assert.equal(list.ok, true);
  assert.deepEqual(
    list.data.jobs.map((j) => j.id),
    ['aaaaaaaaaaaa'],
  );
  const listHit = state.requests.find((r) => r.path === '/api/cron/jobs' && r.method === 'GET');
  assert.equal(listHit.token, 'cron-tok-1', 'the cached token authenticated the request');
  assert.equal(listHit.query.profile, 'edith', 'the gateway profile scoped the list');

  // ── cron.runs: per-job history over real fetch ──────────────────────────────────────────────
  const runs = await cronJobRunsRest(gw, 'aaaaaaaaaaaa', { limit: 5 });
  assert.equal(runs.ok, true);
  assert.equal(runs.data.runs.length, 1);
  assert.equal(runs.data.runs[0].id, 'cron_output:aaaaaaaaaaaa:2026-12-18_09-00-00');
  const runsHit = state.requests.find((r) => r.path === '/api/cron/jobs/aaaaaaaaaaaa/runs');
  assert.equal(runsHit.query.limit, '5');
  const ghostRuns = await cronJobRunsRest(gw, 'ghost', {});
  assert.equal(ghostRuns.error.code, 'not_found', 'a stale job id is the panel signal');

  // ── cron.save: create then update, with the field whitelist enforced end-to-end ─────────────
  const created = await saveCronJobRest(gw, {
    job: {
      prompt: 'nightly scan',
      schedule: '0 22 * * *',
      name: 'Nightly scan',
      deliver: 'local',
      // derived/runtime keys must never reach the wire:
      state: 'scheduled',
      enabled: true,
      next_run_at: '2026-01-01T00:00:00',
      last_run_at: 123,
      profile: 'edith',
    },
  });
  assert.equal(created.ok, true);
  assert.equal(created.data.job.id, 'cccccccccccc');
  const createHit = state.requests.find((r) => r.method === 'POST' && r.path === '/api/cron/jobs');
  assert.deepEqual(
    Object.keys(createHit.body).sort(),
    ['deliver', 'name', 'prompt', 'schedule'],
    'only whitelisted create fields ride the wire',
  );
  const updated = await saveCronJobRest(gw, {
    job: { id: 'cccccccccccc', name: 'Nightly scan v2', state: 'paused', last_run_at: 9 },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.data.job.name, 'Nightly scan v2');
  const updateHit = state.requests.find(
    (r) => r.method === 'PUT' && r.path === '/api/cron/jobs/cccccccccccc',
  );
  assert.deepEqual(updateHit.body, { updates: { name: 'Nightly scan v2' } });
  // An update naming a deleted job is not_found.
  const goneUpdate = await saveCronJobRest(gw, { job: { id: 'ghost', name: 'x' } });
  assert.equal(goneUpdate.error.code, 'not_found');

  // ── cron.action: every verb over real fetch, delete last (it removes the store entry) ───────
  const paused = await cronJobActionRest(gw, 'cccccccccccc', 'pause');
  assert.deepEqual(paused, { ok: true, data: { ok: true } });
  assert.equal(state.jobs.get('cccccccccccc').state, 'paused');
  const resumed = await cronJobActionRest(gw, 'cccccccccccc', 'resume');
  assert.deepEqual(resumed, { ok: true, data: { ok: true } });
  assert.equal(state.jobs.get('cccccccccccc').state, 'scheduled');
  const triggered = await cronJobActionRest(gw, 'cccccccccccc', 'trigger');
  assert.deepEqual(triggered, { ok: true, data: { ok: true } });
  const cancelled = await cronJobActionRest(gw, 'cccccccccccc', 'cancel');
  assert.deepEqual(cancelled, { ok: true, data: { ok: true } });
  // The 409 scenario: a trigger that loses the claim race is rest_conflict, not a crash.
  state.failTrigger = true;
  const clash = await cronJobActionRest(gw, 'cccccccccccc', 'trigger');
  assert.equal(clash.ok, false);
  assert.equal(clash.error.code, 'rest_conflict');
  assert.equal(clash.error.status, 409);
  state.failTrigger = false;
  // fire rides the same trigger route.
  const fired = await cronFireRest(gw, 'cccccccccccc');
  assert.deepEqual(fired, { ok: true, data: { ok: true } });
  // delete removes the job.
  const deleted = await cronJobActionRest(gw, 'cccccccccccc', 'delete');
  assert.deepEqual(deleted, { ok: true, data: { ok: true } });
  assert.equal(state.jobs.has('cccccccccccc'), false);
  const afterDelete = await cronJobActionRest(gw, 'cccccccccccc', 'pause');
  assert.equal(afterDelete.error.code, 'not_found');

  // ── cron.blueprints / cron.instantiate / cron.targets ───────────────────────────────────────
  const bps = await listCronBlueprintsRest(gw, {});
  assert.equal(bps.ok, true);
  assert.equal(bps.data.blueprints[0].key, 'morning-brief');
  const inst = await instantiateCronBlueprintRest(gw, { key: 'morning-brief', time: '07:15' });
  assert.equal(inst.ok, true);
  assert.equal(inst.data.job.id, 'dddddddddddd');
  const instHit = state.requests.find(
    (r) => r.method === 'POST' && r.path === '/api/cron/blueprints/instantiate',
  );
  assert.deepEqual(instHit.body, { blueprint: 'morning-brief', values: { time: '07:15' } });
  const badInst = await instantiateCronBlueprintRest(gw, { key: 'morning-brief' });
  assert.equal(badInst.error.code, 'bad_request', 'the 422 fill error rides through');
  assert.equal(badInst.error.message, 'time is required');
  const targets = await cronDeliveryTargetsRest(gw, {});
  assert.deepEqual(targets.data.targets, [
    { id: 'local', name: 'Local (save only)', home_target_set: true, home_env_var: null },
  ]);

  // ── token rotation survives a write: the stale token 401s once, the re-read wins ────────────
  state.token = 'cron-tok-2';
  const rot = await cronJobActionRest(gw, 'aaaaaaaaaaaa', 'pause');
  assert.equal(rot.ok, true, 'the retry with the rotated token succeeds');
  assert.equal(gw.token, 'cron-tok-2', 'the rotated token is re-cached');
  const rotHit = state.requests.filter(
    (r) => r.path === '/api/cron/jobs/aaaaaaaaaaaa/pause' && r.method === 'POST',
  );
  assert.equal(rotHit.length, 2, 'one 401 + one retry');
  assert.equal(rotHit[0].token, 'cron-tok-1');
  assert.equal(rotHit[1].token, 'cron-tok-2');
  state.token = 'cron-tok-1'; // restore for any later assertions

  // ── cron.changed reaches the panel like every other gateway event ───────────────────────────
  // _onMessage emits any event type untouched (and re-emits it by type); the sidekick's
  // gw.on('event') forwarder then ships it to the panel. Drive a real frame through the socket.
  const events = [];
  const typed = [];
  gw.on('event', (type, payload) => events.push({ type, payload }));
  gw.on('cron.changed', (payload) => typed.push(payload));
  FakeWebSocket.last.receive({
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'cron.changed', payload: {} },
  });
  assert.deepEqual(events, [{ type: 'cron.changed', payload: {} }]);
  assert.deepEqual(typed, [{}], 'the per-type convenience event fires too');

  gw.close();
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

// ── sidekick wiring: the cron.* dispatch branches ──────────────────────────────────────────────
// sidekick.mjs boots the whole app on import, so the handler slice is lifted from source (the
// hermeslogs.test.mjs pattern) and inspected: every cron branch sits after the sessions/usage
// branches and before the WS-RPC proxy, all reply through gatewayRpcReply, and the shared
// not-connected guard still precedes them.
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
  // Every cron branch exists, delegates to its helper, and answers via gatewayRpcReply.
  for (const [method, helper] of [
    ['cron.list', 'listCronJobsRest'],
    ['cron.runs', 'cronJobRunsRest'],
    ['cron.save', 'saveCronJobRest'],
    ['cron.action', 'cronJobActionRest'],
    ['cron.fire', 'cronFireRest'],
    ['cron.blueprints', 'listCronBlueprintsRest'],
    ['cron.instantiate', 'instantiateCronBlueprintRest'],
    ['cron.targets', 'cronDeliveryTargetsRest'],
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
  // The cron branches sit AFTER the sessions/usage branches (the cluster order is preserved).
  const usageAt = fn.indexOf("m.method === 'usage.overview'");
  const listAt = fn.indexOf("m.method === 'cron.list'");
  assert.ok(usageAt >= 0 && usageAt < listAt, 'cron.list follows usage.overview');
  // The imports the branches need are all present.
  for (const helper of [
    'listCronJobsRest',
    'cronJobRunsRest',
    'saveCronJobRest',
    'cronJobActionRest',
    'cronFireRest',
    'listCronBlueprintsRest',
    'instantiateCronBlueprintRest',
    'cronDeliveryTargetsRest',
  ]) {
    assert.ok(src.includes(`  ${helper},`), `${helper} is imported in sidekick.mjs`);
  }
  // The read-only cron path (abilities view -> hermesCron) is untouched.
  assert.ok(src.includes('await hermesCron(req, { env: process.env })'));
}
console.log('cron jobs tests: passed');
