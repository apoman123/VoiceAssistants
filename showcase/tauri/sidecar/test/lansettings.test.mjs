// Tests for the General (Settings) page LAN route (/api/settings): read the desktop's settings and
// write the phone-writable subset. Real HTTP on an ephemeral port; a fake lanConfig records the
// writes, while the route's own validation (unknown key / wrong type / bad body) is exercised live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startLanServer } from '../lan.mjs';

/** A fake lanConfig: records writes, returns a canned settings state. */
function fakeLanConfig(state = { sound: true, allowActions: false, learnSkills: true }) {
  const writes = [];
  return {
    writes,
    readSettings: () => state,
    setSettings: (patch) => writes.push(patch),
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

test('GET /api/settings returns the desktop settings', async () => {
  const cfg = fakeLanConfig({ sound: true, allowActions: false, learnSkills: true, lite: false });
  await withServer(cfg, async (port) => {
    const res = await get(port, '/api/settings');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      sound: true,
      allowActions: false,
      learnSkills: true,
      lite: false,
    });
  });
});

test('POST /api/settings writes the subset and returns the fresh settings', async () => {
  const cfg = fakeLanConfig();
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/settings', { sound: false, allowActions: true });
    assert.equal(res.status, 200);
    assert.deepEqual(cfg.writes, [{ sound: false, allowActions: true }]);
    assert.deepEqual(await res.json(), { sound: true, allowActions: false, learnSkills: true });
  });
});

test('an unknown settings key is a 400 and writes nothing', async () => {
  const cfg = fakeLanConfig();
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/settings', { notch: 'drop' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');
    assert.equal(cfg.writes.length, 0);
  });
});

test('a non-boolean settings value is a 400 and writes nothing', async () => {
  const cfg = fakeLanConfig();
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/settings', { sound: 'yes' });
    assert.equal(res.status, 400);
    assert.equal(cfg.writes.length, 0);
  });
});

test('a non-object body is a 400 and writes nothing', async () => {
  const cfg = fakeLanConfig();
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/settings', '[1,2]');
    assert.equal(res.status, 400);
    assert.equal(cfg.writes.length, 0);
  });
});

test('the settings route is 501 when no lanConfig is wired', async () => {
  await withServer(null, async (port) => {
    const res = await get(port, '/api/settings');
    assert.equal(res.status, 501);
    assert.equal((await res.json()).error.code, 'unsupported');
  });
});
