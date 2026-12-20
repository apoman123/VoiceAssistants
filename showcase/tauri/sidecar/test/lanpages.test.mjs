// The wave-2 settings-page LAN routes over real HTTP on ephemeral ports: the Shortcuts page's
// bridge read/write, the Speaking page's voice-clone upload, the Settings page's gateway config
// group (against a fixture `hermes serve` REST) and the Memory page's writes (against the real
// store in an isolated data dir). Fixtures follow test/lansettings.test.mjs (fake lanConfig)
// and test/lancronwrite.test.mjs (fixture REST + gateway stand-in). Offline only: no request
// ever leaves this process, and the fixture token never resembles a real credential.
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Isolate the data dir BEFORE lan.mjs/store.mjs compute their paths at import time (datadir.mjs
// reads VOICEASSISTANTS_DATA_DIR first), so the memory tests never touch the real home folder
// however this file is run — run.mjs isolates HOME per file, direct runs get this sandbox.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'lanpages-'));
process.env.VOICEASSISTANTS_DATA_DIR = sandbox;
const { startLanServer } = await import('../lan.mjs');
const { addCommitment, addFact, getCommitment, listFacts, openCommitments } =
  await import('../store.mjs');

/** The pairing-token fixture — never resembles a real credential (lancronwrite precedent). */
const TOK = 'tok-never-logged';

/** Starts a LAN server with the given opts; runs fn(port); closes it. */
async function withServer(fn, { lanConfig = null, gateway = null, token = null, isLoopback } = {}) {
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    version: '9.9.9',
    lanConfig,
    ...(gateway ? { getGateway: () => gateway } : {}),
    ...(token ? { token } : {}),
    ...(isLoopback ? { isLoopback } : {}),
  });
  await lan.ready;
  const port = lan.address().port;
  try {
    await fn(port);
  } finally {
    await lan.close();
  }
}

const authHeaders = (token) => (token ? { authorization: `Bearer ${token}` } : {});
const call = (port, method, p, { body = null, token = null } = {}) =>
  fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: {
      ...(body != null ? { 'content-type': 'application/json' } : {}),
      ...authHeaders(token),
    },
    ...(body != null ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
const get = (port, p, token = null) => call(port, 'GET', p, { token });
const post = (port, p, token = null) => call(port, 'POST', p, { token });
const postJson = (port, p, body, token = null) => call(port, 'POST', p, { body, token });

// ---------- The Shortcuts page: the bridge read/write ----------

/** The shortcuts body the sidekick's panelState computes — the bridge's canned answer. */
const SHORTCUTS_BODY = {
  os: 'win',
  shortcuts: {
    talk: {
      value: 'control+shift',
      pairs: [
        ['control+shift', 'Control+Shift'],
        ['option+shift', 'Option+Shift'],
      ],
    },
    keys: [{ id: 'summon', words: 'Control+Alt+KeyS' }],
    highlight: null,
  },
  writeKeys: {
    value: 'off',
    pairs: [
      ['control+shift', 'Control+Shift'],
      ['off', 'Off'],
    ],
  },
  bind: null,
};

/** A fake lanConfig carrying the wave-2 bridge methods; records the bridge calls. */
function fakeBridge({ noShortcuts = false, noClone = false, ...over } = {}) {
  const shortcutWrites = [];
  const cloneCalls = [];
  const lanConfig = {
    readSettings: () => ({}),
    setSettings: () => {},
    readShortcuts: () => SHORTCUTS_BODY,
    setShortcuts: (patch) => {
      shortcutWrites.push(patch);
      return over.shortcutError ?? '';
    },
    cloneVoice: async (m) => {
      cloneCalls.push(m);
      if (over.cloneThrow) throw over.cloneThrow;
      // `=== undefined` (not `??`): an explicit null result must reach the route, not the default.
      return over.cloneResult === undefined ? { state: 'trained', id: 'v9' } : over.cloneResult;
    },
  };
  if (noShortcuts) {
    delete lanConfig.readShortcuts;
    delete lanConfig.setShortcuts;
  }
  if (noClone) delete lanConfig.cloneVoice;
  return { lanConfig, shortcutWrites, cloneCalls };
}

test('GET /api/shortcuts answers the bridge body', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      const res = await get(port, '/api/shortcuts');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), SHORTCUTS_BODY);
    },
    { lanConfig: b.lanConfig },
  );
});

test('the shortcuts routes are 501 when the bridge is missing', async () => {
  await withServer(
    async (port) => {
      const g = await get(port, '/api/shortcuts');
      assert.equal(g.status, 501);
      assert.equal((await g.json()).error.code, 'unsupported');
      const p = await postJson(port, '/api/shortcuts', { talk: 'control+shift' });
      assert.equal(p.status, 501);
    },
    { lanConfig: fakeBridge({ noShortcuts: true }).lanConfig },
  );
  await withServer(async (port) => {
    assert.equal((await get(port, '/api/shortcuts')).status, 501);
  });
});

test('POST /api/shortcuts passes the wire patch through and answers the refreshed body', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      const patch = { talk: 'control+option', write: 'off', summon: 'Control+Alt+KeyS' };
      const res = await postJson(port, '/api/shortcuts', patch);
      assert.equal(res.status, 200);
      // The bridge receives the wire-format patch as-is (pair ids stay strings — the sidekick
      // splits them exactly like its menu handlers do).
      assert.deepEqual(b.shortcutWrites, [patch]);
      assert.deepEqual(await res.json(), SHORTCUTS_BODY);
    },
    { lanConfig: b.lanConfig },
  );
});

test('POST /api/shortcuts refuses bad wire shapes with zero bridge calls', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      for (const body of [
        '[1,2]', // not an object
        { nope: 'x' }, // unknown key
        { talk: 42 }, // not a string
        { talk: '' }, // empty
        { talk: 'off' }, // talk must be a pair
        { talk: 'Control+Shift' }, // pair ids are lowercase
        { talk: 'control+shift+alt' }, // not two lowercase parts
        { write: 'sideways' }, // neither 'off' nor a pair
        { summon: 'x'.repeat(65) }, // over the length cap
        { summon: 'a\nb' }, // control character
        { snap: true }, // not a string
      ]) {
        const res = await postJson(port, '/api/shortcuts', body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal((await res.json()).error.code, 'bad_request');
      }
      const unk = await postJson(port, '/api/shortcuts', { nope: 'x' });
      assert.match((await unk.json()).error.message, /Unknown shortcut "nope"/);
      assert.equal(b.shortcutWrites.length, 0);
    },
    { lanConfig: b.lanConfig },
  );
});

test('POST /api/shortcuts maps the bridge error string to a 400', async () => {
  const b = fakeBridge({
    shortcutError: 'That shortcut is already used for something else here.',
  });
  await withServer(
    async (port) => {
      const res = await postJson(port, '/api/shortcuts', { talk: 'control+shift' });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error.code, 'bad_request');
      assert.equal(body.error.message, 'That shortcut is already used for something else here.');
      assert.equal(b.shortcutWrites.length, 1);
    },
    { lanConfig: b.lanConfig },
  );
});

test('a thrown bridge error keeps its own status and code', async () => {
  const thrown = new Error('no');
  thrown.statusCode = 400;
  thrown.code = 'bad_request';
  const lanConfig = {
    readSettings: () => ({}),
    setSettings: () => {},
    readShortcuts: () => SHORTCUTS_BODY,
    setShortcuts: () => {
      throw thrown;
    },
  };
  await withServer(
    async (port) => {
      const res = await postJson(port, '/api/shortcuts', { talk: 'control+shift' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'bad_request');
    },
    { lanConfig },
  );
  const plain = {
    readSettings: () => ({}),
    setSettings: () => {},
    readShortcuts: () => SHORTCUTS_BODY,
    setShortcuts: () => {
      throw new Error('boom');
    },
  };
  await withServer(
    async (port) => {
      const res = await postJson(port, '/api/shortcuts', { talk: 'control+shift' });
      assert.equal(res.status, 500);
    },
    { lanConfig: plain },
  );
});

test('the shortcuts write is method-gated', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      assert.equal((await call(port, 'PUT', '/api/shortcuts', { body: {} })).status, 405);
      assert.equal((await call(port, 'DELETE', '/api/shortcuts')).status, 405);
    },
    { lanConfig: b.lanConfig },
  );
});

test('the shortcuts routes need the pairing token off loopback', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      assert.equal((await get(port, '/api/shortcuts')).status, 401);
      assert.equal((await get(port, '/api/shortcuts', TOK)).status, 200);
      const p = await postJson(port, '/api/shortcuts', { talk: 'control+shift' });
      assert.equal(p.status, 401);
      const ok = await postJson(port, '/api/shortcuts', { talk: 'control+shift' }, TOK);
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).os, 'win');
    },
    { lanConfig: b.lanConfig, token: TOK, isLoopback: () => false },
  );
});

// ---------- The Speaking page: the voice-clone upload ----------

/** A small fixture sample: base64 of a few bytes, never real audio. */
const SAMPLE = {
  name: 'me.wav',
  data: Buffer.from('riff-wav-fixture', 'utf8').toString('base64'),
};

test('POST /api/voice/clone passes the samples and title to the bridge', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      const res = await postJson(port, '/api/voice/clone', {
        files: [SAMPLE],
        title: '  Jarvis voice  ',
      });
      assert.equal(res.status, 200);
      assert.deepEqual(b.cloneCalls, [{ files: [SAMPLE], title: 'Jarvis voice' }]);
      assert.deepEqual(await res.json(), { state: 'trained', id: 'v9' });
    },
    { lanConfig: b.lanConfig },
  );
});

test('a blank or absent title is omitted so the bridge applies its default', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      assert.equal((await postJson(port, '/api/voice/clone', { files: [SAMPLE] })).status, 200);
      assert.equal(
        (await postJson(port, '/api/voice/clone', { files: [SAMPLE], title: '  ' })).status,
        200,
      );
      assert.deepEqual(b.cloneCalls, [{ files: [SAMPLE] }, { files: [SAMPLE] }]);
    },
    { lanConfig: b.lanConfig },
  );
});

test('a failed clone is a 200 result the row renders', async () => {
  const b = fakeBridge({ cloneResult: { state: 'failed', detail: 'Fish Audio said no.' } });
  await withServer(
    async (port) => {
      const res = await postJson(port, '/api/voice/clone', { files: [SAMPLE] });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { state: 'failed', detail: 'Fish Audio said no.' });
    },
    { lanConfig: b.lanConfig },
  );
});

test('POST /api/voice/clone is 501 without the bridge', async () => {
  await withServer(
    async (port) => {
      const res = await postJson(port, '/api/voice/clone', { files: [SAMPLE] });
      assert.equal(res.status, 501);
      assert.equal((await res.json()).error.code, 'unsupported');
    },
    { lanConfig: fakeBridge({ noClone: true }).lanConfig },
  );
});

test('POST /api/voice/clone refuses bad bodies with zero bridge calls', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      for (const body of [
        '[1,2]',
        '{oops', // unparseable JSON: the route's own parse catch, not readJsonBody
        { files: [] },
        { files: 'x' },
        { files: [null] },
        { files: [[]] },
        { files: [{ data: 'AAA' }] },
        { files: [{ name: 'a.wav' }] },
        { files: [{ name: '   ', data: 'AAA' }] },
        { files: [{ name: 'x'.repeat(121), data: 'AAA' }] },
        { files: [{ name: 'a.wav', data: '' }] },
        { files: [{ name: 'a.wav', data: 'AAA' }], title: 'x'.repeat(81) },
      ]) {
        const res = await postJson(port, '/api/voice/clone', body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal((await res.json()).error.code, 'bad_request');
      }
      assert.equal(b.cloneCalls.length, 0);
    },
    { lanConfig: b.lanConfig },
  );
});

test('a decoded sample over 25 MB is refused', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      const big = Buffer.alloc(25 * 1024 * 1024 + 1).toString('base64');
      const res = await postJson(port, '/api/voice/clone', {
        files: [{ name: 'big.wav', data: big }],
      });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error.message, /too large/);
      assert.equal(b.cloneCalls.length, 0);
    },
    { lanConfig: b.lanConfig },
  );
});

test('a body over the clone cap is a 413', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      const res = await postJson(port, '/api/voice/clone', 'x'.repeat(36 * 1024 * 1024 + 64));
      assert.equal(res.status, 413);
      assert.equal((await res.json()).error.code, 'payload_too_large');
      assert.equal(b.cloneCalls.length, 0);
    },
    { lanConfig: b.lanConfig },
  );
});

test('a thrown or garbage bridge outcome is a mapped error', async () => {
  const thrown = new Error('fish is down');
  thrown.statusCode = 503;
  thrown.code = 'gateway_unavailable';
  await withServer(
    async (port) => {
      const res = await postJson(port, '/api/voice/clone', { files: [SAMPLE] });
      assert.equal(res.status, 200); // sanity: the default bridge trains
    },
    { lanConfig: fakeBridge().lanConfig },
  );
  const errBridge = fakeBridge({ cloneThrow: thrown });
  await withServer(
    async (port) => {
      const res = await postJson(port, '/api/voice/clone', { files: [SAMPLE] });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error.code, 'gateway_unavailable');
    },
    { lanConfig: errBridge.lanConfig },
  );
  for (const cloneResult of [null, { state: 'weird' }, 'trained']) {
    const bad = fakeBridge({ cloneResult });
    await withServer(
      async (port) => {
        const res = await postJson(port, '/api/voice/clone', { files: [SAMPLE] });
        assert.equal(res.status, 500, JSON.stringify(cloneResult));
      },
      { lanConfig: bad.lanConfig },
    );
  }
});

test('the clone route is POST-only', async () => {
  const b = fakeBridge();
  await withServer(
    async (port) => {
      assert.equal((await get(port, '/api/voice/clone')).status, 405);
      assert.equal((await call(port, 'PUT', '/api/voice/clone', { body: {} })).status, 405);
    },
    { lanConfig: b.lanConfig },
  );
});

// ---------- The Settings page: the gateway config group ----------

/** The config documents the fixture gateway serves (values differ from the defaults on purpose). */
const CONFIG_DOC = {
  timezone: 'Asia/Taipei',
  display: { language: 'en' },
  logging: { level: 'INFO' },
  agent: { gateway_timeout: 120 },
  max_live_sessions: 4,
};
const CONFIG_DEFAULTS = {
  timezone: '',
  display: { language: 'en' },
  logging: { level: 'INFO' },
  agent: { gateway_timeout: 60 },
  max_live_sessions: 8,
};

/** A fixture `hermes serve` REST for the config family; records every request. */
const startConfigFixture = async ({ failGet = false } = {}) => {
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
      if (p === '/api/config' && req.method === 'GET')
        return failGet ? json(500, { detail: 'boom' }) : json(200, CONFIG_DOC);
      if (p === '/api/config/defaults' && req.method === 'GET') return json(200, CONFIG_DEFAULTS);
      if (p === '/api/config' && req.method === 'PUT') return json(200, { ok: true });
      return json(404, { detail: 'no such fixture route' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    calls,
    gateway: {
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      token: TOK,
      profile: null,
    },
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
};

test('GET /api/gateway/config answers the projected fields', async () => {
  const fx = await startConfigFixture();
  try {
    await withServer(
      async (port) => {
        const res = await get(port, '/api/gateway/config');
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.fields.length, 5);
        const tz = body.fields.find((f) => f.key === 'timezone');
        assert.equal(tz.value, 'Asia/Taipei');
        assert.equal(tz.customized, true, 'differs from the default');
        assert.equal(tz.label, 'Timezone');
        assert.equal(tz.type, 'string');
        const lvl = body.fields.find((f) => f.key === 'logging.level');
        assert.equal(lvl.customized, false, 'equals the default');
        assert.deepEqual(lvl.options, ['DEBUG', 'INFO', 'WARNING', 'ERROR']);
        const to = body.fields.find((f) => f.key === 'agent.gateway_timeout');
        assert.equal(to.value, 120);
        assert.equal(to.customized, true);
      },
      { gateway: fx.gateway },
    );
  } finally {
    await fx.close();
  }
});

test('POST /api/gateway/config writes one trimmed leaf and echoes the pair', async () => {
  const fx = await startConfigFixture();
  try {
    await withServer(
      async (port) => {
        const res = await postJson(port, '/api/gateway/config', {
          key: 'timezone',
          value: '  Europe/Berlin  ',
        });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { key: 'timezone', value: 'Europe/Berlin' });
        const put = fx.calls.filter((c) => c.method === 'PUT' && c.path === '/api/config');
        assert.equal(put.length, 1);
        assert.deepEqual(put[0].body, { config: { timezone: 'Europe/Berlin' } });
        const nested = await postJson(port, '/api/gateway/config', {
          key: 'display.language',
          value: 'de',
        });
        assert.equal(nested.status, 200);
        assert.deepEqual(await nested.json(), { key: 'display.language', value: 'de' });
        const put2 = fx.calls.filter((c) => c.method === 'PUT' && c.path === '/api/config');
        assert.deepEqual(put2[1].body, { config: { display: { language: 'de' } } });
      },
      { gateway: fx.gateway },
    );
  } finally {
    await fx.close();
  }
});

test('POST /api/gateway/config refuses uneditable and mis-typed values with zero fetches', async () => {
  const fx = await startConfigFixture();
  try {
    await withServer(
      async (port) => {
        const before = fx.calls.length;
        for (const body of [
          '[1,2]', // not an object
          { key: '', value: 'x' },
          { key: 42, value: 'x' },
          { key: 'x'.repeat(201), value: 'x' },
          { key: 'a\nb', value: 'x' },
          { key: 'secrets.fish', value: 'x' }, // not editable
          { key: 'model', value: 'x' }, // not editable
          { key: 'timezone', value: 42 }, // must be text
          { key: 'timezone', value: 'x'.repeat(65) }, // over the field cap
          { key: 'logging.level', value: 'TRACE' }, // not in the options
          { key: 'agent.gateway_timeout', value: 1.5 }, // not a whole number
          { key: 'agent.gateway_timeout', value: -1 }, // negative
          { key: 'max_live_sessions', value: '8' }, // not a number
        ]) {
          const res = await postJson(port, '/api/gateway/config', body);
          assert.equal(res.status, 400, JSON.stringify(body));
          assert.equal((await res.json()).error.code, 'bad_request');
        }
        const un = await postJson(port, '/api/gateway/config', { key: 'secrets.fish', value: 'x' });
        assert.equal((await un.json()).error.message, 'that setting is not editable here');
        assert.equal(fx.calls.length, before, 'the refusals fetch nothing');
      },
      { gateway: fx.gateway },
    );
  } finally {
    await fx.close();
  }
});

test('a failing gateway maps through the typed ladder', async () => {
  const fx = await startConfigFixture({ failGet: true });
  try {
    await withServer(
      async (port) => {
        const res = await get(port, '/api/gateway/config');
        // An unmapped gateway failure is a 500 at the edge; the real code rides the log line.
        assert.equal(res.status, 500);
      },
      { gateway: fx.gateway },
    );
  } finally {
    await fx.close();
  }
});

test('the gateway config routes are 503 without a gateway', async () => {
  await withServer(async (port) => {
    const g = await get(port, '/api/gateway/config');
    assert.equal(g.status, 503);
    assert.equal((await g.json()).error.code, 'gateway_unavailable');
    const p = await postJson(port, '/api/gateway/config', { key: 'timezone', value: 'x' });
    assert.equal(p.status, 503);
  });
});

test('a pinned profile rides the gateway query', async () => {
  const fx = await startConfigFixture();
  try {
    await withServer(
      async (port) => {
        await get(port, '/api/gateway/config?profile=work');
        await postJson(port, '/api/gateway/config', {
          key: 'timezone',
          value: 'UTC',
          profile: 'work',
        });
        const got = fx.calls.filter((c) => c.method === 'GET' && c.path === '/api/config');
        assert.equal(got[0].query.profile, 'work');
        const put = fx.calls.filter((c) => c.method === 'PUT');
        assert.equal(put[0].query.profile, 'work');
      },
      { gateway: fx.gateway },
    );
  } finally {
    await fx.close();
  }
});

test('the gateway config write is method-gated', async () => {
  const fx = await startConfigFixture();
  try {
    await withServer(
      async (port) => {
        assert.equal(
          (await call(port, 'PUT', '/api/gateway/config', { body: { key: 'timezone' } })).status,
          405,
        );
        assert.equal((await call(port, 'DELETE', '/api/gateway/config')).status, 405);
      },
      { gateway: fx.gateway },
    );
  } finally {
    await fx.close();
  }
});

// ---------- The Memory page: the writes ----------

test('POST /api/memory/facts/<id>/forget removes the fact', async () => {
  const fact = await addFact('the user prefers short answers');
  await withServer(async (port) => {
    const res = await post(port, `/api/memory/facts/${encodeURIComponent(fact.id)}/forget`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(
      listFacts().some((f) => f.id === fact.id),
      false,
    );
  });
});

test('forgetting an unknown fact is a 404', async () => {
  await withServer(async (port) => {
    const res = await post(port, '/api/memory/facts/f-nope/forget');
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'not_found');
  });
});

test('a bad fact id is a 400 with zero store calls', async () => {
  const before = listFacts().length;
  await withServer(async (port) => {
    // fetch normalizes literal '..' segments away before they reach the server, so the
    // id-rule cases ride percent-encoding (abilitiesNameOf decodes and rejects them).
    for (const seg of ['a%00b', 'x'.repeat(201)]) {
      const res = await post(port, `/api/memory/facts/${seg}/forget`);
      assert.equal(res.status, 400, seg);
      assert.equal((await res.json()).error.code, 'bad_request');
    }
    assert.equal(listFacts().length, before);
  });
});

test('POST /api/memory/forget-all empties the list', async () => {
  await addFact('fact one for forget-all');
  await addFact('fact two for forget-all');
  await withServer(async (port) => {
    const res = await post(port, '/api/memory/forget-all');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.removed >= 2);
    assert.deepEqual(listFacts(), []);
  });
});

test('POST /api/memory/commitments/<id>/done closes a one-off', async () => {
  const c = await addCommitment('call the bank', null);
  await withServer(async (port) => {
    const res = await post(port, `/api/memory/commitments/${c.id}/done`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(
      openCommitments().some((x) => x.id === c.id),
      false,
    );
    assert.equal(getCommitment(c.id).status, 'done');
  });
});

test('done on a repeating commitment advances the series instead of closing it', async () => {
  const c = await addCommitment('gym', Date.now() + 24 * 3600 * 1000, 'commitment', 'daily');
  await withServer(async (port) => {
    const res = await post(port, `/api/memory/commitments/${c.id}/done`);
    assert.equal(res.status, 200);
    const after = getCommitment(c.id);
    assert.equal(after.status, 'open', 'the series continues');
    assert.ok(after.due >= c.due, 'moved on to its next time');
    assert.equal(after.timesDone, 1);
  });
});

test('drop ends a commitment', async () => {
  const c = await addCommitment('buy milk', null);
  await withServer(async (port) => {
    const res = await post(port, `/api/memory/commitments/${c.id}/drop`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(getCommitment(c.id).status, 'dropped');
    assert.equal(
      openCommitments().some((x) => x.id === c.id),
      false,
    );
  });
});

test('an unknown commitment id is a 404 and a bad one a 400', async () => {
  await withServer(async (port) => {
    const nf = await post(port, '/api/memory/commitments/c-nope/done');
    assert.equal(nf.status, 404);
    assert.equal((await nf.json()).error.code, 'not_found');
    const nf2 = await post(port, '/api/memory/commitments/c-nope/drop');
    assert.equal(nf2.status, 404);
    const bad = await post(port, '/api/memory/commitments/a%00b/done');
    assert.equal(bad.status, 400);
  });
});

test('the memory writes are method-gated', async () => {
  await withServer(async (port) => {
    assert.equal((await get(port, '/api/memory/facts/f-1/forget')).status, 405);
    assert.equal((await get(port, '/api/memory/forget-all')).status, 405);
    assert.equal((await get(port, '/api/memory/commitments/c-1/done')).status, 405);
    // The reads keep their GET; a POST to the bare reads is not an allowlisted write.
    assert.equal((await post(port, '/api/memory/facts')).status, 405);
    assert.equal((await call(port, 'PUT', '/api/memory/forget-all')).status, 405);
  });
});

test('the memory writes need the pairing token off loopback', async () => {
  await withServer(
    async (port) => {
      assert.equal((await post(port, '/api/memory/forget-all')).status, 401);
      const ok = await post(port, '/api/memory/forget-all', TOK);
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).ok, true);
    },
    { token: TOK, isLoopback: () => false },
  );
});
