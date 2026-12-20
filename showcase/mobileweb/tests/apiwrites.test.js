// Tests for the new LAN endpoint helpers in lib/api.js (spec §9 item 25):
// every helper builds the right URL/method/body (incl. confirm:true on the
// delete verbs), and failures normalize through the shared { code, message,
// status } contract — 503 gateway_unavailable, 409 rest_conflict, 400
// confirm_required. Fake fetch only; no network, no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TOKEN_STORAGE_KEY, createApi } from '../lib/api.js';

// ── Fixtures (house style: tests/api.test.js:19-56) ───────────────────

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function fakeRes(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

/** fetch fixture: queues responses (or throwables) and records calls. */
function fixtureFetch(...outcomes) {
  const calls = [];
  let i = 0;
  const fn = async (url, init) => {
    calls.push({ url, init });
    const outcome = outcomes[Math.min(i, outcomes.length - 1)];
    i += 1;
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { fn, calls };
}

function makeApi(fetchFixture, token = 'tok-123') {
  const storage = fakeStorage(token != null ? { [TOKEN_STORAGE_KEY]: token } : {});
  const api = createApi({
    fetchImpl: fetchFixture.fn,
    storage,
    base: 'http://desktop.local/api',
  });
  return { api, storage };
}

const OK = { ok: true };

/** Run one helper against a 200 fixture and hand back the recorded call. */
async function capture(call, { response = OK } = {}) {
  const fx = fixtureFetch(fakeRes(200, response));
  const { api } = makeApi(fx);
  const result = await call(api);
  assert.equal(fx.calls.length, 1);
  return { call: fx.calls[0], result };
}

// ── Prompt answering (§2.2) ───────────────────────────────────────────

test('promptRespond POSTs the approval shape to /hermes/chat/prompt', async () => {
  const { call } = await capture((api) =>
    api.promptRespond({ id: 'srq-1', result: { choice: 'once' } }),
  );
  assert.equal(call.url, 'http://desktop.local/api/hermes/chat/prompt');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer tok-123');
  assert.deepEqual(JSON.parse(call.init.body), { id: 'srq-1', result: { choice: 'once' } });
});

test('promptRespond carries clarify locks and the submitted result', async () => {
  const { call } = await capture((api) =>
    api.promptRespond({
      id: 'srq-2',
      locks: [{ question_id: 'q1', answer: 'yes' }],
      result: { answers: { q1: 'yes' }, outcome: 'submitted' },
    }),
  );
  assert.deepEqual(JSON.parse(call.init.body), {
    id: 'srq-2',
    locks: [{ question_id: 'q1', answer: 'yes' }],
    result: { answers: { q1: 'yes' }, outcome: 'submitted' },
  });
});

test('promptRespond omits absent locks/result rather than sending nulls', async () => {
  const { call } = await capture((api) => api.promptRespond({ id: 'srq-3', result: {} }));
  assert.deepEqual(JSON.parse(call.init.body), { id: 'srq-3', result: {} });
});

test('promptAck POSTs the snake_case wire keys to /hermes/chat/prompt/ack', async () => {
  const { call } = await capture((api) => api.promptAck('s-1', 'srq-1'));
  assert.equal(call.url, 'http://desktop.local/api/hermes/chat/prompt/ack');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(JSON.parse(call.init.body), { session_id: 's-1', request_id: 'srq-1' });
});

test('chatPrompts (D1, frozen signature) GETs the session restore route', async () => {
  const { call, result } = await capture((api) => api.chatPrompts('s-1'), {
    response: { prompts: [] },
  });
  assert.equal(call.url, 'http://desktop.local/api/hermes/chat/prompts?sessionId=s-1');
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.body, undefined);
  assert.deepEqual(result, { prompts: [] });
});

test('chatPrompts encodes the session id', async () => {
  const { call } = await capture((api) => api.chatPrompts('s 1/x'), {
    response: { prompts: [] },
  });
  assert.equal(call.url, 'http://desktop.local/api/hermes/chat/prompts?sessionId=s%201%2Fx');
});

// ── Cron writes (§2.3) ────────────────────────────────────────────────

test('cronSave POSTs { job } to /hermes/cron (create: no id in the job)', async () => {
  const job = { name: 'Daily brief', schedule: '0 9 * * *' };
  const { call } = await capture((api) => api.cronSave({ job }));
  assert.equal(call.url, 'http://desktop.local/api/hermes/cron');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(JSON.parse(call.init.body), { job });
});

test('cronSave carries the profile pin only when given', async () => {
  const job = { id: 'job-1', schedule: '0 9 * * *' };
  const withProfile = await capture((api) => api.cronSave({ job, profile: 'work' }));
  assert.deepEqual(JSON.parse(withProfile.call.init.body), { job, profile: 'work' });
  const without = await capture((api) => api.cronSave({ job }));
  assert.deepEqual(JSON.parse(without.call.init.body), { job });
});

test('cronValidate POSTs { job } to /hermes/cron/validate', async () => {
  const job = { prompt: 'x', schedule: 'daily' };
  const { call } = await capture((api) => api.cronValidate(job), {
    response: { ok: true, job, errors: [] },
  });
  assert.equal(call.url, 'http://desktop.local/api/hermes/cron/validate');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(JSON.parse(call.init.body), { job });
});

test('cronAction POSTs the verb to /hermes/cron/<id>/action', async () => {
  const { call } = await capture((api) => api.cronAction('job-1', 'pause'));
  assert.equal(call.url, 'http://desktop.local/api/hermes/cron/job-1/action');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(JSON.parse(call.init.body), { verb: 'pause' });
});

test('cronAction adds confirm:true only when the two-step confirm passed it', async () => {
  const plain = await capture((api) => api.cronAction('job-1', 'delete'));
  assert.deepEqual(JSON.parse(plain.call.init.body), { verb: 'delete' }); // no confirm flag
  const confirmed = await capture((api) => api.cronAction('job-1', 'delete', { confirm: true }));
  assert.deepEqual(JSON.parse(confirmed.call.init.body), { verb: 'delete', confirm: true });
});

test('cronAction encodes the job id and carries the profile pin', async () => {
  const { call } = await capture((api) =>
    api.cronAction('job 1/2', 'trigger', { confirm: true, profile: 'work' }),
  );
  assert.equal(call.url, 'http://desktop.local/api/hermes/cron/job%201%2F2/action');
  assert.deepEqual(JSON.parse(call.init.body), {
    verb: 'trigger',
    confirm: true,
    profile: 'work',
  });
});

test('cronFire POSTs to /hermes/cron/<id>/fire with an empty or pinned body', async () => {
  const plain = await capture((api) => api.cronFire('job-1'));
  assert.equal(plain.call.url, 'http://desktop.local/api/hermes/cron/job-1/fire');
  assert.equal(plain.call.init.method, 'POST');
  assert.deepEqual(JSON.parse(plain.call.init.body), {});
  const pinned = await capture((api) => api.cronFire('job-1', { profile: 'work' }));
  assert.deepEqual(JSON.parse(pinned.call.init.body), { profile: 'work' });
});

// ── D2 cron blueprint routes (frozen signatures) ──────────────────────

test('cronBlueprints (D2, frozen) GETs /hermes/cron/blueprints', async () => {
  const { call, result } = await capture((api) => api.cronBlueprints(), {
    response: { blueprints: [{ key: 'daily-brief' }] },
  });
  assert.equal(call.url, 'http://desktop.local/api/hermes/cron/blueprints');
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.body, undefined);
  assert.deepEqual(result, { blueprints: [{ key: 'daily-brief' }] });
});

test('cronTargets (D2, frozen) GETs /hermes/cron/targets', async () => {
  const { call, result } = await capture((api) => api.cronTargets(), {
    response: { targets: [{ id: 'local' }] },
  });
  assert.equal(call.url, 'http://desktop.local/api/hermes/cron/targets');
  assert.equal(call.init.method, 'GET');
  assert.deepEqual(result, { targets: [{ id: 'local' }] });
});

test('cronInstantiate (D2, frozen) POSTs { key, ...values } to /hermes/cron/instantiate', async () => {
  const { call } = await capture((api) =>
    api.cronInstantiate('daily-brief', { name: 'Morning brief', schedule: '0 9 * * *' }),
  );
  assert.equal(call.url, 'http://desktop.local/api/hermes/cron/instantiate');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(JSON.parse(call.init.body), {
    key: 'daily-brief',
    name: 'Morning brief',
    schedule: '0 9 * * *',
  });
});

test('cronInstantiate with absent values still sends the required key', async () => {
  const { call } = await capture((api) => api.cronInstantiate('daily-brief'));
  assert.deepEqual(JSON.parse(call.init.body), { key: 'daily-brief' });
});

// ── Abilities writes (§2.4) ───────────────────────────────────────────

test('mcpSetEnabled POSTs { enabled } to /hermes/mcp/<name>/enabled', async () => {
  const { call } = await capture((api) => api.mcpSetEnabled('files', true));
  assert.equal(call.url, 'http://desktop.local/api/hermes/mcp/files/enabled');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(JSON.parse(call.init.body), { enabled: true });
});

test('mcpTest POSTs to /hermes/mcp/<name>/test with the snake_case timeout', async () => {
  const { call } = await capture((api) => api.mcpTest('files', { timeoutMs: 5000 }), {
    response: { ok: true, probe: { ok: true, tools: 3 } },
  });
  assert.equal(call.url, 'http://desktop.local/api/hermes/mcp/files/test');
  assert.deepEqual(JSON.parse(call.init.body), { timeout_ms: 5000 });
  const plain = await capture((api) => api.mcpTest('files'));
  assert.deepEqual(JSON.parse(plain.call.init.body), {});
});

test('mcpRemove is confirm-gated: /hermes/mcp/<name>/delete', async () => {
  const plain = await capture((api) => api.mcpRemove('files'));
  assert.equal(plain.call.url, 'http://desktop.local/api/hermes/mcp/files/delete');
  assert.equal(plain.call.init.method, 'POST');
  assert.deepEqual(JSON.parse(plain.call.init.body), {}); // no confirm flag
  const confirmed = await capture((api) => api.mcpRemove('files', { confirm: true }));
  assert.deepEqual(JSON.parse(confirmed.call.init.body), { confirm: true });
});

test('skill toggles POST to /hermes/skills/<name>/enabled and /locked', async () => {
  const enabled = await capture((api) => api.skillSetEnabled('pdf', false));
  assert.equal(enabled.call.url, 'http://desktop.local/api/hermes/skills/pdf/enabled');
  assert.equal(enabled.call.init.method, 'POST');
  assert.deepEqual(JSON.parse(enabled.call.init.body), { enabled: false });
  const locked = await capture((api) => api.skillSetLocked('pdf', true, { profile: 'work' }));
  assert.equal(locked.call.url, 'http://desktop.local/api/hermes/skills/pdf/locked');
  assert.deepEqual(JSON.parse(locked.call.init.body), { locked: true, profile: 'work' });
});

test('ability names are encoded into the path segment', async () => {
  const { call } = await capture((api) => api.mcpSetEnabled('my server', true));
  assert.equal(call.url, 'http://desktop.local/api/hermes/mcp/my%20server/enabled');
});

// ── Error normalization: 503 / 409 / 400 confirm_required (§2.5) ──────

test('a 503 gateway_unavailable normalizes to { code, message, status }', async () => {
  const fx = fixtureFetch(
    fakeRes(503, {
      error: { code: 'gateway_unavailable', message: 'The gateway is not connected.' },
    }),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.cronSave({ job: { schedule: 'daily' } }),
    (err) => {
      assert.equal(err.code, 'gateway_unavailable');
      assert.equal(err.message, 'The gateway is not connected.');
      assert.equal(err.status, 503);
      return true;
    },
  );
});

test('a 409 rest_conflict passes through (cron trigger already running)', async () => {
  const fx = fixtureFetch(
    fakeRes(409, { error: { code: 'rest_conflict', message: 'Job already running.' } }),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.cronAction('job-1', 'trigger'),
    (err) => {
      assert.equal(err.code, 'rest_conflict');
      assert.equal(err.status, 409);
      return true;
    },
  );
});

test('a 400 confirm_required passes through (delete without the confirm flag)', async () => {
  const fx = fixtureFetch(
    fakeRes(400, { error: { code: 'confirm_required', message: 'Delete needs confirm: true.' } }),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.cronAction('job-1', 'delete'), // no confirm:true — the server says so
    (err) => {
      assert.equal(err.code, 'confirm_required');
      assert.equal(err.status, 400);
      return true;
    },
  );
  // The same for the MCP delete route.
  const fx2 = fixtureFetch(
    fakeRes(400, { error: { code: 'confirm_required', message: 'Remove needs confirm: true.' } }),
  );
  const api2 = makeApi(fx2).api;
  await assert.rejects(
    () => api2.mcpRemove('files'),
    (err) => {
      assert.equal(err.code, 'confirm_required');
      return true;
    },
  );
});

test('a 404 stale row passes through its server code', async () => {
  const fx = fixtureFetch(
    fakeRes(404, { error: { code: 'rest_not_found', message: 'No such job.' } }),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.skillSetLocked('gone', true),
    (err) => {
      assert.equal(err.code, 'rest_not_found');
      assert.equal(err.status, 404);
      return true;
    },
  );
});

test('an error body without a usable shape falls back to http_<status>', async () => {
  const fx = fixtureFetch(fakeRes(500, 'not json'));
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.cronTargets(),
    (err) => {
      assert.equal(err.code, 'http_500');
      assert.equal(err.status, 500);
      return true;
    },
  );
});

test('every write helper carries the Bearer token when paired', async () => {
  const fx = fixtureFetch(fakeRes(200, OK));
  const { api } = makeApi(fx);
  await api.promptAck('s-1', 'srq-1');
  await api.cronValidate({ schedule: 'daily' });
  await api.cronFire('job-1');
  await api.mcpTest('files');
  await api.skillSetEnabled('pdf', true);
  assert.ok(fx.calls.length >= 5);
  for (const call of fx.calls) {
    assert.equal(call.init.headers.Authorization, 'Bearer tok-123');
    assert.equal(call.init.headers['Content-Type'], 'application/json');
  }
});
