// Tests for the wave-2 settings-page helpers in lib/api.js (A1): getShortcuts/saveShortcuts,
// cloneVoice, getGatewayConfig/saveGatewayConfigField and the memory writes. Every helper
// builds the right URL/method/body, and failures normalize through the shared
// { code, message, status } contract. Fake fetch only; no network, no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TOKEN_STORAGE_KEY, createApi } from '../lib/api.js';

// ── Fixtures (house style: tests/apiwrites.test.js:13-64) ───────────────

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

/** Run one helper against a failure fixture; assert the typed rejection. */
async function rejects(call, status, body, check) {
  const fx = fixtureFetch(fakeRes(status, body));
  const { api } = makeApi(fx);
  await assert.rejects(() => call(api), check);
  assert.equal(fx.calls.length, 1);
}

// ── The Shortcuts page ──────────────────────────────────────────────────

const SHORTCUTS_BODY = {
  os: 'win',
  shortcuts: { talk: { value: 'control+shift', pairs: [] }, keys: [], highlight: null },
  writeKeys: { value: 'off', pairs: [] },
  bind: null,
};

test('getShortcuts GETs the shortcuts route with the pairing token', async () => {
  const { call, result } = await capture((api) => api.getShortcuts(), {
    response: SHORTCUTS_BODY,
  });
  assert.equal(call.url, 'http://desktop.local/api/shortcuts');
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.headers.Authorization, 'Bearer tok-123');
  assert.equal(call.init.body, undefined);
  assert.deepEqual(result, SHORTCUTS_BODY);
});

test('saveShortcuts POSTs the wire patch verbatim', async () => {
  const patch = { talk: 'control+option', write: 'off', summon: 'Control+Alt+KeyS' };
  const { call } = await capture((api) => api.saveShortcuts(patch), {
    response: SHORTCUTS_BODY,
  });
  assert.equal(call.url, 'http://desktop.local/api/shortcuts');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer tok-123');
  assert.deepEqual(JSON.parse(call.init.body), patch);
});

test('saveShortcuts defaults to an empty patch', async () => {
  const { call } = await capture((api) => api.saveShortcuts());
  assert.deepEqual(JSON.parse(call.init.body), {});
});

test('a refused rebind rejects with the desktop copy', async () => {
  await rejects(
    (api) => api.saveShortcuts({ talk: 'control+control' }),
    400,
    { error: { code: 'bad_request', message: 'Pick two different modifier keys.' } },
    (e) => e.code === 'bad_request' && e.status === 400 && /two different modifier/.test(e.message),
  );
});

test('an unwired shortcuts bridge rejects as unsupported', async () => {
  await rejects(
    (api) => api.getShortcuts(),
    501,
    { error: { code: 'unsupported', message: 'Shortcuts control is unavailable.' } },
    (e) => e.code === 'unsupported' && e.status === 501,
  );
});

// ── The Speaking page: clone-a-voice ────────────────────────────────────

const FILES = [{ name: 'me.wav', data: 'UklGRgAAAABJRU5ErkJggg==' }];

test('cloneVoice POSTs the samples and the title', async () => {
  const { call, result } = await capture(
    (api) => api.cloneVoice({ files: FILES, title: 'Jarvis voice' }),
    { response: { state: 'trained', id: 'v9' } },
  );
  assert.equal(call.url, 'http://desktop.local/api/voice/clone');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer tok-123');
  assert.deepEqual(JSON.parse(call.init.body), { files: FILES, title: 'Jarvis voice' });
  assert.deepEqual(result, { state: 'trained', id: 'v9' });
});

test('cloneVoice omits a blank or absent title so the bridge applies its default', async () => {
  const { call } = await capture((api) => api.cloneVoice({ files: FILES, title: '' }));
  assert.deepEqual(JSON.parse(call.init.body), { files: FILES });
  const { call: c2 } = await capture((api) => api.cloneVoice({ files: FILES }));
  assert.deepEqual(JSON.parse(c2.init.body), { files: FILES });
});

test('a failed clone resolves with its detail — a result, not an error', async () => {
  const { result } = await capture((api) => api.cloneVoice({ files: FILES }), {
    response: { state: 'failed', detail: 'Fish Audio said no.' },
  });
  assert.deepEqual(result, { state: 'failed', detail: 'Fish Audio said no.' });
});

// ── The Settings page: the gateway config group ─────────────────────────

test('getGatewayConfig GETs the gateway config route', async () => {
  const fields = [{ key: 'timezone', label: 'Timezone', type: 'string', value: 'UTC' }];
  const { call, result } = await capture((api) => api.getGatewayConfig(), {
    response: { fields },
  });
  assert.equal(call.url, 'http://desktop.local/api/gateway/config');
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.headers.Authorization, 'Bearer tok-123');
  assert.deepEqual(result, { fields });
});

test('saveGatewayConfigField POSTs the key and value', async () => {
  const { call, result } = await capture(
    (api) => api.saveGatewayConfigField('timezone', 'Europe/Berlin'),
    { response: { key: 'timezone', value: 'Europe/Berlin' } },
  );
  assert.equal(call.url, 'http://desktop.local/api/gateway/config');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(JSON.parse(call.init.body), { key: 'timezone', value: 'Europe/Berlin' });
  assert.deepEqual(result, { key: 'timezone', value: 'Europe/Berlin' });
});

test('a disconnected gateway rejects as unavailable', async () => {
  await rejects(
    (api) => api.getGatewayConfig(),
    503,
    { error: { code: 'gateway_unavailable', message: 'The Hermes gateway is not connected.' } },
    (e) => e.code === 'gateway_unavailable' && e.status === 503,
  );
});

// ── The Memory page: the writes ─────────────────────────────────────────

test('forgetFact POSTs the encoded id path with no body', async () => {
  const { call } = await capture((api) => api.forgetFact('f-abc123'));
  assert.equal(call.url, 'http://desktop.local/api/memory/facts/f-abc123/forget');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.body, undefined);
  assert.equal(call.init.headers.Authorization, 'Bearer tok-123');
});

test('the memory helpers encode ids that need it', async () => {
  const { call } = await capture((api) => api.forgetFact('f 1/x'));
  assert.equal(call.url, 'http://desktop.local/api/memory/facts/f%201%2Fx/forget');
  const { call: c2 } = await capture((api) => api.completeCommitment('c 2/y'));
  assert.equal(c2.url, 'http://desktop.local/api/memory/commitments/c%202%2Fy/done');
  const { call: c3 } = await capture((api) => api.dropCommitment('c 3/z'));
  assert.equal(c3.url, 'http://desktop.local/api/memory/commitments/c%203%2Fz/drop');
});

test('forgetAllFacts POSTs the forget-all route', async () => {
  const { call, result } = await capture((api) => api.forgetAllFacts(), {
    response: { ok: true, removed: 3 },
  });
  assert.equal(call.url, 'http://desktop.local/api/memory/forget-all');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.body, undefined);
  assert.deepEqual(result, { ok: true, removed: 3 });
});

test('completeCommitment POSTs the done route', async () => {
  const { call } = await capture((api) => api.completeCommitment('c-1'));
  assert.equal(call.url, 'http://desktop.local/api/memory/commitments/c-1/done');
  assert.equal(call.init.method, 'POST');
});

test('dropCommitment POSTs the drop route', async () => {
  const { call } = await capture((api) => api.dropCommitment('c-1'));
  assert.equal(call.url, 'http://desktop.local/api/memory/commitments/c-1/drop');
  assert.equal(call.init.method, 'POST');
});

test('a stale memory row rejects as not_found', async () => {
  await rejects(
    (api) => api.forgetFact('f-gone'),
    404,
    { error: { code: 'not_found', message: 'That fact is no longer on the list.' } },
    (e) => e.code === 'not_found' && e.status === 404,
  );
});

// ── The shared contract across the family ───────────────────────────────

test('every wave-2 write carries the pairing token', async () => {
  const writes = [
    (api) => api.saveShortcuts({}),
    (api) => api.cloneVoice({ files: FILES }),
    (api) => api.saveGatewayConfigField('timezone', 'UTC'),
    (api) => api.forgetFact('f-1'),
    (api) => api.forgetAllFacts(),
    (api) => api.completeCommitment('c-1'),
    (api) => api.dropCommitment('c-1'),
  ];
  for (const write of writes) {
    const fx = fixtureFetch(fakeRes(200, OK));
    const { api } = makeApi(fx);
    await write(api);
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.calls[0].init.method, 'POST');
    assert.equal(fx.calls[0].init.headers.Authorization, 'Bearer tok-123');
  }
});

test('the wave-2 reads GET with the pairing token and no body', async () => {
  for (const read of [(api) => api.getShortcuts(), (api) => api.getGatewayConfig()]) {
    const fx = fixtureFetch(fakeRes(200, OK));
    const { api } = makeApi(fx);
    await read(api);
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.calls[0].init.method, 'GET');
    assert.equal(fx.calls[0].init.headers.Authorization, 'Bearer tok-123');
    assert.equal(fx.calls[0].init.body, undefined);
  }
});

test('a dead desktop rejects as a network error', async () => {
  const fx = fixtureFetch(new Error('ECONNREFUSED'));
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.getShortcuts(),
    (e) => e.code === 'network' && e.status === 0,
  );
});
