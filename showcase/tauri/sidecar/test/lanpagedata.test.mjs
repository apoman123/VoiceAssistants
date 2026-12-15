// Tests for the Phase 2 page-data LAN routes: the Model page's catalog (backendModels over a
// fixture Hermes catalog cache) and the What's new change log (a fixture whatsnew.json at the web
// root). Real HTTP on an ephemeral port; the catalog home and web root are temp dirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startLanServer } from '../lan.mjs';

/** Starts a tokenless LAN server with the given opts; runs fn(port); closes it. */
async function withServer(opts, fn) {
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    version: '9.9.9',
    ...opts,
  });
  await lan.ready;
  const port = lan.address().port;
  try {
    await fn(port);
  } finally {
    await lan.close();
  }
}

const get = (port, p) => fetch(`http://127.0.0.1:${port}${p}`);
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test("GET /api/model/catalog returns the fixture catalog's models", async () => {
  const home = tmp('hermes-cat-');
  fs.mkdirSync(path.join(home, 'cache'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'cache', 'model_catalog.json'),
    JSON.stringify({
      providers: { p1: { models: [{ id: 'm1', name: 'Model 1' }, { id: 'm2' }] } },
    }),
  );
  await withServer(
    { hermes: { env: { VOICEASSISTANTS_HERMES_HOME: home }, run: async () => '' } },
    async (port) => {
      const res = await get(port, '/api/model/catalog');
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, 'ready');
      assert.deepEqual(
        body.models.map((m) => m.id),
        ['m1', 'm2'],
      );
    },
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test('GET /api/model/catalog is status none when the catalog cache is missing', async () => {
  const home = tmp('hermes-nocat-');
  await withServer(
    { hermes: { env: { VOICEASSISTANTS_HERMES_HOME: home }, run: async () => '' } },
    async (port) => {
      const body = await (await get(port, '/api/model/catalog')).json();
      assert.equal(body.status, 'none');
      assert.deepEqual(body.models, []);
    },
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test('GET /api/whatsnew returns the fixture whatsnew.json updates', async () => {
  const web = tmp('web-');
  fs.writeFileSync(
    path.join(web, 'whatsnew.json'),
    JSON.stringify({
      updates: [
        { version: '1.0', date: '2026-01-01', items: [{ kind: 'new', title: 't', text: 'x' }] },
      ],
    }),
  );
  await withServer({ webDir: web }, async (port) => {
    const res = await get(port, '/api/whatsnew');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.updates.length, 1);
    assert.equal(body.updates[0].version, '1.0');
  });
  fs.rmSync(web, { recursive: true, force: true });
});

test('GET /api/whatsnew is an empty list when whatsnew.json is missing', async () => {
  const web = tmp('web-empty-');
  await withServer({ webDir: web }, async (port) => {
    const body = await (await get(port, '/api/whatsnew')).json();
    assert.deepEqual(body.updates, []);
  });
  fs.rmSync(web, { recursive: true, force: true });
});
