// Tests for the Phase 2 Model-page LAN routes (/api/backend*) that ride the injected lanConfig.
// Real HTTP on an ephemeral port; a fake lanConfig records the writes and returns a canned
// backend state, so these exercise the route wiring without the desktop's real config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startLanServer } from '../lan.mjs';

/** A fake lanConfig: records writes, returns a canned backend state. */
function fakeLanConfig(state = { provider: 'hermes', model: null, profile: null, auto: true }) {
  const writes = [];
  return {
    writes,
    readBackend: () => state,
    setProfile: (name) => writes.push(['profile', name]),
    setModel: (model) => writes.push(['model', model]),
  };
}

/** Starts a tokenless LAN server with the given lanConfig; runs fn(port); closes it. */
async function withServer(lanConfig, fn) {
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    version: '9.9.9',
    lanConfig,
  });
  await lan.ready;
  const port = lan.address().port;
  try {
    await fn(port);
  } finally {
    await lan.close();
  }
}

const get = (port, path) => fetch(`http://127.0.0.1:${port}${path}`);
const postJson = (port, path, body) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('GET /api/backend returns the effective backend', async () => {
  const cfg = fakeLanConfig({ provider: 'hermes', model: 'm1', profile: 'edith', auto: false });
  await withServer(cfg, async (port) => {
    const res = await get(port, '/api/backend');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      provider: 'hermes',
      model: 'm1',
      profile: 'edith',
      auto: false,
    });
  });
});

test('POST /api/backend/profile sets the profile and returns the new backend', async () => {
  const cfg = fakeLanConfig();
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/backend/profile', { profile: 'edith' });
    assert.equal(res.status, 200);
    assert.deepEqual(cfg.writes, [['profile', 'edith']]);
    assert.deepEqual(await res.json(), {
      provider: 'hermes',
      model: null,
      profile: null,
      auto: true,
    });
  });
});

test('POST /api/backend/model sets the model', async () => {
  const cfg = fakeLanConfig();
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/backend/model', { model: 'm2' });
    assert.equal(res.status, 200);
    assert.deepEqual(cfg.writes, [['model', 'm2']]);
  });
});

test('a POST with no usable JSON body is a 400 and writes nothing', async () => {
  const cfg = fakeLanConfig();
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/backend/profile', 'not json');
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');
    assert.equal(cfg.writes.length, 0);
  });
});

test('the backend routes are 501 when no lanConfig is wired', async () => {
  await withServer(null, async (port) => {
    const res = await get(port, '/api/backend');
    assert.equal(res.status, 501);
    assert.equal((await res.json()).error.code, 'unsupported');
  });
});
