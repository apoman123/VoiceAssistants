// The abilities write routes over real HTTP on an ephemeral port: the LAN server against a
// fixture `hermes serve` REST (node:http on port 0, recorded per request) through a gateway
// stand-in. Covers the MCP enable toggle with its boolean enforcement and name validation
// (§9 item 17), the probe-result-is-data rule (item 18), MCP delete's confirm_required and
// the 409 plugin-provided passthrough (item 19), the skills enable echo and the lock route's
// stale-row 404 (item 20), the gateway-unavailable 503, and the no-env invariant: every
// abilities response body carries only the helper echoes — no env/token/key material (item 21).
// Offline only: no request ever leaves this process.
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
      const mcpEnabled = /^\/api\/mcp\/servers\/([^/]+)\/enabled$/.exec(p);
      if (mcpEnabled && req.method === 'PUT') {
        if (mcpEnabled[1] === 'plugin-srv')
          return json(409, { detail: 'plugin-provided servers cannot be toggled' });
        if (mcpEnabled[1] === 'ghost') return json(404, { detail: 'no such server' });
        return json(200, { name: mcpEnabled[1], enabled: body.enabled });
      }
      const mcpTest = /^\/api\/mcp\/servers\/([^/]+)\/test$/.exec(p);
      if (mcpTest && req.method === 'POST') {
        if (mcpTest[1] === 'ghost') return json(404, { detail: 'no such server' });
        if (mcpTest[1] === 'broken')
          return json(200, { ok: false, error: 'connection refused', tools: [] });
        return json(200, { ok: true, tools: ['t1', 't2'], prompts: 1, resources: 0 });
      }
      const mcpDelete = /^\/api\/mcp\/servers\/([^/]+)$/.exec(p);
      if (mcpDelete && req.method === 'DELETE') {
        if (mcpDelete[1] === 'plugin-srv')
          return json(409, { detail: 'plugin-provided servers cannot be removed' });
        if (mcpDelete[1] === 'ghost') return json(404, { detail: 'no such server' });
        return json(200, {});
      }
      if (p === '/api/skills/toggle' && req.method === 'PUT')
        return json(200, { name: body.name, enabled: body.enabled });
      if (p === '/api/skills/lock' && req.method === 'PUT') {
        if (body.name === 'ghost') return json(404, { detail: "Skill 'ghost' not found." });
        return json(200, { name: body.name, locked: body.locked });
      }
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

const post = (port, pathname, body) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** The no-env invariant (§9 item 21): the body must carry only the helper echoes. */
const assertNoSecretMaterial = (body) => {
  const text = JSON.stringify(body);
  assert.doesNotMatch(
    text,
    /env|token|secret|password|api.?key/i,
    `an abilities answer must never carry env/token/key material: ${text}`,
  );
};

// ---------- 17. the MCP enable toggle: boolean enforcement, name validation, typed failures ----------
await withFixture(async ({ port, fx }) => {
  {
    // A valid toggle: PUT recorded with {enabled} + the profile query; the route echo rides back.
    const res = await post(port, '/api/hermes/mcp/playwright/enabled', {
      enabled: true,
      profile: 'edith',
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, name: 'playwright', enabled: true });
    assertNoSecretMaterial(body);
    const call = fx.calls.at(-1);
    assert.equal(call.method, 'PUT');
    assert.equal(call.path, '/api/mcp/servers/playwright/enabled');
    assert.deepEqual(call.body, { enabled: true });
    assert.equal(call.query.profile, 'edith', 'the profile rides the query');
  }
  {
    // Non-boolean toggles are rejected at the edge — the mobile client can't send "false".
    const before = fx.calls.length;
    for (const bad of [{ enabled: 'false' }, { enabled: 1 }, {}, { enabled: null }]) {
      const res = await post(port, '/api/hermes/mcp/playwright/enabled', bad);
      assert.equal(res.status, 400, `${JSON.stringify(bad)} must be rejected`);
      assert.equal((await res.json()).error.code, 'bad_request');
    }
    assert.equal(fx.calls.length, before, 'zero fetches rode the non-boolean toggles');
  }
  {
    // The name validator: '..', control characters, oversized and blank names are 400s with
    // ZERO wire calls (a bare ".." segment never reaches a route — the URL parser resolves it).
    const before = fx.calls.length;
    for (const rawName of ['my..srv', 'a%0Ab', `a%00b`, 'x'.repeat(201), '%20', '%zz']) {
      const res = await post(port, `/api/hermes/mcp/${rawName}/enabled`, { enabled: true });
      assert.equal(res.status, 400, `name "${rawName}" must be rejected`);
      assert.equal((await res.json()).error.code, 'bad_request');
    }
    assert.equal(fx.calls.length, before, 'zero fetches rode the rejected names');
  }
  {
    // A 200-character name is legal.
    const res = await post(port, `/api/hermes/mcp/${'n'.repeat(200)}/enabled`, { enabled: false });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, name: 'n'.repeat(200), enabled: false });
  }
  {
    // Typed failures: a stale name is a 404 (the removed-row signal), a plugin-provided server
    // is a 409 rest_conflict passthrough.
    let res = await post(port, '/api/hermes/mcp/ghost/enabled', { enabled: true });
    assert.equal(res.status, 404);
    let body = await res.json();
    assert.equal(body.error.code, 'not_found');
    assertNoSecretMaterial(body);
    res = await post(port, '/api/hermes/mcp/plugin-srv/enabled', { enabled: true });
    assert.equal(res.status, 409);
    body = await res.json();
    assert.equal(body.error.code, 'rest_conflict');
    assert.match(body.error.message, /plugin-provided/);
    assertNoSecretMaterial(body);
  }
  {
    // Method discipline: a GET on the write route is a 405.
    const res = await fetch(`http://127.0.0.1:${port}/api/hermes/mcp/playwright/enabled`);
    assert.equal(res.status, 405);
    await res.text();
  }
});

// ---------- 18. the MCP test: a failed probe is a 200 RESULT, never an error ----------
await withFixture(async ({ port, fx }) => {
  {
    // The fixture's {ok:false} body rides through as {ok:true, probe:{ok:false, …}} (§6.2).
    const res = await post(port, '/api/hermes/mcp/broken/test', {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      ok: true,
      probe: { ok: false, error: 'connection refused', tools: [] },
    });
    assertNoSecretMaterial(body);
    assert.equal(fx.calls.at(-1).path, '/api/mcp/servers/broken/test');
    assert.equal(fx.calls.at(-1).method, 'POST');
  }
  {
    // A healthy probe answers with its tool counts; timeout_ms rides the budget clamp.
    const res = await post(port, '/api/hermes/mcp/playwright/test', { timeout_ms: 5000 });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      ok: true,
      probe: { ok: true, tools: ['t1', 't2'], prompts: 1, resources: 0 },
    });
    assertNoSecretMaterial(body);
  }
  {
    // A stale name is a 404; an invalid name never reaches the wire.
    let res = await post(port, '/api/hermes/mcp/ghost/test', {});
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'not_found');
    const before = fx.calls.length;
    res = await post(port, '/api/hermes/mcp/a..b/test', {});
    assert.equal(res.status, 400);
    await res.json();
    assert.equal(fx.calls.length, before);
  }
});

// ---------- 19. MCP delete: the two-step confirm, the 409 and 404 passthroughs ----------
await withFixture(async ({ port, fx }) => {
  {
    // No confirm (or a truthy non-true): 400 confirm_required, zero fetches.
    const before = fx.calls.length;
    let res = await post(port, '/api/hermes/mcp/playwright/delete', {});
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'confirm_required');
    res = await post(port, '/api/hermes/mcp/playwright/delete', { confirm: 'yes' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'confirm_required');
    assert.equal(fx.calls.length, before, 'zero fetches rode the unconfirmed deletes');
  }
  {
    // confirm:true rides as the DELETE on the server itself; the echo is {name}.
    const res = await post(port, '/api/hermes/mcp/playwright/delete', { confirm: true });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, name: 'playwright' });
    assertNoSecretMaterial(body);
    const call = fx.calls.at(-1);
    assert.equal(call.method, 'DELETE');
    assert.equal(call.path, '/api/mcp/servers/playwright');
  }
  {
    // A plugin-provided server is a 409 passthrough; a stale name is a 404.
    let res = await post(port, '/api/hermes/mcp/plugin-srv/delete', { confirm: true });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'rest_conflict');
    res = await post(port, '/api/hermes/mcp/ghost/delete', { confirm: true });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'not_found');
  }
});

// ---------- 20. skills: the enable echo, the lock route's stale-row 404 ----------
await withFixture(async ({ port, fx }) => {
  {
    // The enable echo passes through ({name, enabled}) — the client refetches the list after it.
    const res = await post(port, '/api/hermes/skills/review-skill/enabled', { enabled: false });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, name: 'review-skill', enabled: false });
    assertNoSecretMaterial(body);
    const call = fx.calls.at(-1);
    assert.equal(call.method, 'PUT');
    assert.equal(call.path, '/api/skills/toggle');
    assert.deepEqual(
      call.body,
      { name: 'review-skill', enabled: false },
      'the skill name rides the body',
    );
  }
  {
    // The lock route 404s an unknown skill — the stale-row signal ("removed, refetch").
    const res = await post(port, '/api/hermes/skills/ghost/locked', { locked: true });
    assert.equal(res.status, 404, 'a lock on a removed skill reads as 404 — refetch the list');
    assert.equal((await res.json()).error.code, 'not_found');
    // A valid lock echoes {name, locked}.
    const ok = await post(port, '/api/hermes/skills/review-skill/locked', { locked: true });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, name: 'review-skill', locked: true });
  }
  {
    // Non-boolean toggles and invalid names are edge rejections with zero fetches.
    const before = fx.calls.length;
    let res = await post(port, '/api/hermes/skills/review-skill/enabled', { enabled: 'true' });
    assert.equal(res.status, 400);
    await res.json();
    res = await post(port, '/api/hermes/skills/review-skill/locked', { locked: 1 });
    assert.equal(res.status, 400);
    await res.json();
    res = await post(port, '/api/hermes/skills/a..b/enabled', { enabled: true });
    assert.equal(res.status, 400);
    await res.json();
    assert.equal(fx.calls.length, before, 'zero fetches rode the rejections');
  }
});

// ---------- the gateway-unavailable 503 rides every abilities write ----------
await withFixture(
  async ({ port, fx }) => {
    for (const [pathname, body] of [
      ['/api/hermes/mcp/playwright/enabled', { enabled: true }],
      ['/api/hermes/mcp/playwright/test', {}],
      ['/api/hermes/mcp/playwright/delete', { confirm: true }],
      ['/api/hermes/skills/review-skill/enabled', { enabled: true }],
      ['/api/hermes/skills/review-skill/locked', { locked: true }],
    ]) {
      const res = await post(port, pathname, body);
      assert.equal(res.status, 503, `${pathname} must 503 without a gateway`);
      const json = await res.json();
      assert.equal(json.error.code, 'gateway_unavailable');
    }
    assert.equal(fx.calls.length, 0, 'zero fetches rode the gateway-unavailable answers');
  },
  { noGateway: true },
);

console.log('lanabilitieswrite tests: passed');
