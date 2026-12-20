// The cron write routes over real HTTP on an ephemeral port: the LAN server against a fixture
// `hermes serve` REST (node:http on port 0, recorded per request — the same-origin token header
// rides like the real one) through a gateway stand-in. Covers create-vs-update with the
// whitelist drop (§9 item 12), the action verb gate and delete's confirm_required (item 13),
// fire's 409 passthrough and the gateway-unavailable 503 on every write route (item 14), the
// zero-fetch validate dry-run (item 15), the id/field caps (item 16), and the D2 blueprint/
// targets/instantiate routes. Offline only: no request ever leaves this process, and the
// fixture token never resembles a real credential.
// Run: npm test
import assert from 'node:assert/strict';
import http from 'node:http';
import { startLanServer } from '../lan.mjs';

// ---------- the fixture `hermes serve` REST: records every request, answers from route rules ----------
const startFixture = async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fixture.internal');
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : null;
      calls.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body,
      });
      const json = (status, data) => {
        const text = JSON.stringify(data);
        res.writeHead(status, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(text),
        });
        res.end(text);
      };
      const p = url.pathname;
      if (p === '/api/cron/jobs' && req.method === 'POST')
        return json(200, {
          id: 'job-new',
          name: body.name,
          prompt: body.prompt,
          schedule: body.schedule,
        });
      const jobRoute = /^\/api\/cron\/jobs\/([^/]+)$/.exec(p);
      if (jobRoute && req.method === 'PUT') {
        if (jobRoute[1] === 'gone') return json(404, { detail: 'Job not found' });
        return json(200, { id: jobRoute[1], ...body.updates });
      }
      if (jobRoute && req.method === 'DELETE') return json(200, { ok: true });
      const jobVerb = /^\/api\/cron\/jobs\/([^/]+)\/(pause|resume|trigger|cancel)$/.exec(p);
      if (jobVerb && req.method === 'POST') {
        if (jobVerb[1] === 'busy' && jobVerb[2] === 'trigger')
          return json(409, { detail: 'already running or claimed' });
        return json(200, { ok: true });
      }
      if (p === '/api/cron/blueprints/instantiate' && req.method === 'POST') {
        if (body.blueprint === 'missing') return json(404, { detail: 'unknown blueprint' });
        return json(200, { id: 'job-bp', blueprint: body.blueprint, values: body.values });
      }
      if (p === '/api/cron/blueprints' && req.method === 'GET')
        return json(200, { blueprints: [{ key: 'daily-review', title: 'Daily review' }] });
      if (p === '/api/cron/delivery-targets' && req.method === 'GET')
        return json(200, { targets: [{ id: 'local', label: 'This computer' }] });
      return json(404, { detail: 'no such fixture route' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    calls,
    port: server.address().port,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
};

/** Runs fn against a LAN server whose getGateway() returns a stand-in pointed at the fixture. */
const withFixture = async (fn, { noGateway = false } = {}) => {
  const fx = await startFixture();
  const gateway = {
    baseUrl: `http://127.0.0.1:${fx.port}`,
    token: 'tok-never-logged',
    profile: null,
  };
  const lan = startLanServer({
    getGateway: noGateway ? () => null : () => gateway,
    hermes: { env: {}, run: async () => '' },
  });
  await lan.ready;
  try {
    await fn({ port: lan.address().port, fx });
  } finally {
    await lan.close();
    await fx.close();
  }
};

const post = (port, pathname, body, raw) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ?? JSON.stringify(body),
  });

const get = (port, pathname) => fetch(`http://127.0.0.1:${port}${pathname}`);

// ---------- 12. create vs update: POST without an id, PUT with one, derived keys never ride ----------
await withFixture(async ({ port, fx }) => {
  {
    // Create: the record's derived/runtime keys (state, enabled, next_run_at, profile) are
    // dropped by the whitelist — only the create fields ride.
    const res = await post(port, '/api/hermes/cron', {
      job: {
        name: 'Fixture job',
        prompt: 'npm test',
        schedule: '0 9 * * *',
        state: 'active',
        enabled: true,
        next_run_at: '2026-12-21T09:00:00',
        profile: 'sneaky',
      },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.job.id, 'job-new', 'the stored record the backend answered rides back');
    const call = fx.calls.at(-1);
    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/api/cron/jobs');
    assert.deepEqual(
      call.body,
      { name: 'Fixture job', prompt: 'npm test', schedule: '0 9 * * *' },
      'derived/runtime keys are dropped so a save cannot smuggle server-owned state back in',
    );
  }
  {
    // Update: PUT with the id and an `updates` dict; id-immutable and lifecycle keys drop.
    const res = await post(port, '/api/hermes/cron', {
      job: { id: 'job-1', name: 'Renamed', enabled: true, state: 'x' },
      profile: 'edith',
    });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).job, { id: 'job-1', name: 'Renamed' });
    const call = fx.calls.at(-1);
    assert.equal(call.method, 'PUT');
    assert.equal(call.path, '/api/cron/jobs/job-1');
    assert.deepEqual(call.body, { updates: { name: 'Renamed' } }, 'only editable fields ride');
    assert.equal(call.query.profile, 'edith', 'the profile pins the scope');
  }
  {
    // An update of a deleted job is a 404 (rest_not_found → not_found at the edge).
    const res = await post(port, '/api/hermes/cron', { job: { id: 'gone', name: 'x' } });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'not_found');
  }
  {
    // Create without a schedule: a local 400, zero fixture calls.
    const before = fx.calls.length;
    const res = await post(port, '/api/hermes/cron', { job: { name: 'x', prompt: 'npm test' } });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');
    assert.equal(fx.calls.length, before, 'the rejection made zero wire calls');
  }
});

// ---------- 13. the action route: verb gate first, delete behind confirm:true ----------
await withFixture(async ({ port, fx }) => {
  {
    // Every verb maps to its route.
    for (const verb of ['pause', 'resume', 'trigger', 'cancel']) {
      const res = await post(port, '/api/hermes/cron/job-1/action', { verb });
      assert.equal(res.status, 200, `${verb} answers ok`);
      assert.deepEqual(await res.json(), { ok: true });
      const call = fx.calls.at(-1);
      assert.equal(call.method, 'POST');
      assert.equal(call.path, `/api/cron/jobs/job-1/${verb}`);
    }
  }
  {
    // An unknown verb is a local bad_request, never sent.
    const before = fx.calls.length;
    const res = await post(port, '/api/hermes/cron/job-1/action', { verb: 'launch' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');
    assert.equal(fx.calls.length, before, 'zero wire calls on an unknown verb');
  }
  {
    // delete without confirm:true (or with a truthy non-true) is 400 confirm_required, zero fetches.
    let before = fx.calls.length;
    let res = await post(port, '/api/hermes/cron/job-1/action', { verb: 'delete' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'confirm_required');
    res = await post(port, '/api/hermes/cron/job-1/action', { verb: 'delete', confirm: 'yes' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'confirm_required');
    assert.equal(fx.calls.length, before, 'zero wire calls without confirm:true');
  }
  {
    // delete with confirm:true rides as the DELETE on the job itself.
    const res = await post(port, '/api/hermes/cron/job-1/action', {
      verb: 'delete',
      confirm: true,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    const call = fx.calls.at(-1);
    assert.equal(call.method, 'DELETE');
    assert.equal(call.path, '/api/cron/jobs/job-1');
  }
  {
    // An oversized id is rejected at the edge before any wire call (16. id caps).
    const before = fx.calls.length;
    const res = await post(port, `/api/hermes/cron/${'x'.repeat(201)}/action`, { verb: 'pause' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');
    assert.equal(fx.calls.length, before);
  }
  {
    // Method discipline: a GET on the action route is a 405.
    const res = await get(port, '/api/hermes/cron/job-1/action');
    assert.equal(res.status, 405);
    await res.text();
  }
});

// ---------- 14. fire: the trigger alias, the 409 passthrough, and the 503 on every write route ----------
await withFixture(async ({ port, fx }) => {
  {
    const res = await post(port, '/api/hermes/cron/job-1/fire', {});
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    const call = fx.calls.at(-1);
    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/api/cron/jobs/job-1/trigger', 'fire rides the trigger route');
  }
  {
    // A busy job's 409 passes through as rest_conflict — the job is fine, it is busy (§5.2).
    const res = await post(port, '/api/hermes/cron/busy/fire', {});
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error.code, 'rest_conflict');
    assert.match(body.error.message, /already running or claimed/);
  }
});
await withFixture(
  async ({ port, fx }) => {
    // Gateway absent: every write route (and the D2 reads) answers 503 gateway_unavailable
    // before any side effect — zero fixture calls across the board. The validate dry-run is
    // the one exception: it never touches the wire, so it still previews locally (§2.3 lists
    // only 400 for it).
    const routes = [
      ['/api/hermes/cron', { job: { name: 'x', prompt: 'npm test', schedule: '0 9 * * *' } }],
      ['/api/hermes/cron/instantiate', { key: 'daily-review' }],
      ['/api/hermes/cron/job-1/action', { verb: 'pause' }],
      ['/api/hermes/cron/job-1/fire', {}],
    ];
    for (const [pathname, body] of routes) {
      const res = await post(port, pathname, body);
      assert.equal(res.status, 503, `${pathname} must 503 without a gateway`);
      const json = await res.json();
      assert.equal(json.error.code, 'gateway_unavailable');
    }
    for (const pathname of ['/api/hermes/cron/blueprints', '/api/hermes/cron/targets']) {
      const res = await get(port, pathname);
      assert.equal(res.status, 503, `${pathname} must 503 without a gateway`);
      await res.json();
    }
    const preview = await post(port, '/api/hermes/cron/validate', {
      job: { name: 'x', prompt: 'npm test', schedule: '0 9 * * *' },
    });
    assert.equal(preview.status, 200, 'the dry-run previews without a gateway');
    const body = await preview.json();
    assert.deepEqual(body.errors, []);
    assert.equal(fx.calls.length, 0, 'zero fetches rode the gateway-unavailable answers');
  },
  { noGateway: true },
);

// ---------- 15. validate: the dry-run preview, ZERO wire calls ----------
await withFixture(async ({ port, fx }) => {
  {
    const res = await post(port, '/api/hermes/cron/validate', {
      job: { name: 'Fixture job', prompt: 'npm test', schedule: '0 9 * * *', state: 'active' },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      job: { name: 'Fixture job', prompt: 'npm test', schedule: '0 9 * * *' },
      errors: [],
    });
  }
  {
    // An oversized prompt is a field error in `errors`, not a throw; the record still previews.
    const res = await post(port, '/api/hermes/cron/validate', {
      job: { name: 'x', prompt: 'p'.repeat(8001), schedule: '0 9 * * *' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.deepEqual(body.errors, ['"prompt" is too long (max 8000 characters).']);
  }
  {
    // A create without a schedule reports the missing field in-band.
    const res = await post(port, '/api/hermes/cron/validate', { job: { name: 'x' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(
      body.errors.includes('"schedule" is required on create.'),
      'the schedule error rides in errors',
    );
  }
  {
    // Unparseable or shapeless bodies are 400s.
    let res = await post(port, '/api/hermes/cron/validate', null, 'not json');
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');
    res = await post(port, '/api/hermes/cron/validate', {});
    assert.equal(res.status, 400);
    res = await post(port, '/api/hermes/cron/validate', { job: 'x' });
    assert.equal(res.status, 400);
    await res.json();
  }
  assert.equal(fx.calls.length, 0, 'validate is a local dry-run: ZERO wire calls');
});

// ---------- 16. the caps: ids and fields are capped at the edge ----------
await withFixture(async ({ port, fx }) => {
  const before = fx.calls.length;
  // An oversized id on save is a 400 (the same trimmed-string 1..200 rule as the session ids).
  let res = await post(port, '/api/hermes/cron', { job: { id: 'x'.repeat(201), name: 'a' } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
  // Oversized fields are 400s on save (the validate route reports them in-band instead).
  for (const [field, value] of [
    ['name', 'n'.repeat(121)],
    ['prompt', 'p'.repeat(8001)],
    ['schedule', 's'.repeat(201)],
    ['deliver', 'd'.repeat(121)],
    ['model', 'm'.repeat(301)],
    ['timezone', 't'.repeat(65)],
  ]) {
    res = await post(port, '/api/hermes/cron', {
      job: { name: 'x', schedule: '0 9 * * *', [field]: value },
    });
    assert.equal(res.status, 400, `${field} over its cap must 400`);
    assert.equal((await res.json()).error.code, 'bad_request');
  }
  assert.equal(fx.calls.length, before, 'every cap rejection is a local 400: zero wire calls');
});

// ---------- D2. blueprints, targets, instantiate ----------
await withFixture(async ({ port, fx }) => {
  {
    const res = await get(port, '/api/hermes/cron/blueprints');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      blueprints: [{ key: 'daily-review', title: 'Daily review' }],
    });
    assert.equal(fx.calls.at(-1).path, '/api/cron/blueprints');
  }
  {
    const res = await get(port, '/api/hermes/cron/targets');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { targets: [{ id: 'local', label: 'This computer' }] });
    assert.equal(fx.calls.at(-1).path, '/api/cron/delivery-targets');
  }
  {
    // Instantiate: the key names the blueprint, the field values ride as `values`.
    const res = await post(port, '/api/hermes/cron/instantiate', {
      key: 'daily-review',
      name: 'Review',
      schedule: '0 9 * * *',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      job: {
        id: 'job-bp',
        blueprint: 'daily-review',
        values: { name: 'Review', schedule: '0 9 * * *' },
      },
    });
    const call = fx.calls.at(-1);
    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/api/cron/blueprints/instantiate');
    assert.deepEqual(call.body, {
      blueprint: 'daily-review',
      values: { name: 'Review', schedule: '0 9 * * *' },
    });
  }
  {
    // The key is required and capped; field values pass the same caps as cron.save — all local.
    const before = fx.calls.length;
    let res = await post(port, '/api/hermes/cron/instantiate', { name: 'x' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');
    res = await post(port, '/api/hermes/cron/instantiate', { key: 'k'.repeat(201) });
    assert.equal(res.status, 400);
    res = await post(port, '/api/hermes/cron/instantiate', {
      key: 'daily-review',
      prompt: 'p'.repeat(8001),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');
    assert.equal(fx.calls.length, before, 'zero fetches rode the instantiate rejections');
  }
  {
    // An unknown blueprint key passes the typed failure through (D2): the status maps to 404,
    // the gateway's own code rides along.
    const res = await post(port, '/api/hermes/cron/instantiate', { key: 'missing' });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'rest_not_found');
  }
  {
    // Method discipline: instantiate/validate are POST-only; blueprints/targets are reads.
    let res = await get(port, '/api/hermes/cron/instantiate');
    assert.equal(res.status, 405);
    await res.text();
    res = await get(port, '/api/hermes/cron/validate');
    assert.equal(res.status, 405);
    await res.text();
    res = await post(port, '/api/hermes/cron/blueprints', {});
    assert.equal(res.status, 405, 'the blueprint read is not a write route');
    await res.text();
  }
});

console.log('lancronwrite tests: passed');
