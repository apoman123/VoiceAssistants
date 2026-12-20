// Tests for the Settings page LAN route (/api/settings): read the desktop's settings and write the
// phone-writable keys (General, Appearance, Speaking, Listening). Real HTTP on an ephemeral port; a
// fake lanConfig records the writes, while the route's own validation (unknown key / bad value /
// bad body) and the setSettings error mapping are exercised live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linuxSession, seesPointer } from '../platform.mjs';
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

test('a desktop-bound settings key is a 400 and writes nothing', async () => {
  // muteWhileTalking exists in the desktop config but is deliberately not phone-writable (the
  // SETTINGS_VALIDATORS doc comment lists it); notch IS phone-writable since the wave-2 pages.
  const cfg = fakeLanConfig();
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/settings', { muteWhileTalking: true });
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

test('valid Appearance/Speaking/Listening values are written through', async () => {
  const cfg = fakeLanConfig({});
  const patch = {
    look: 'jarvis',
    voiceMode: 'live',
    replies: 'text',
    tts: 'gemini',
    fishModel: 'drama-3',
    geminiModel: 'gemini-3.8-flash-tts',
    geminiVoice: 'Kore',
    studioVoice: 'default',
    studioSpeak: 'short',
    voice: true,
    autoListen: true,
    listenEvery: false,
    listenSecs: 10,
    snoozeListen: true,
    wakeWord: true,
    wakeName: 'Friday',
    mic: '',
  };
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/settings', patch);
    assert.equal(res.status, 200);
    assert.deepEqual(cfg.writes, [patch]);
  });
});

test('an out-of-range enum value is a 400 and writes nothing', async () => {
  const cfg = fakeLanConfig({});
  await withServer(cfg, async (port) => {
    for (const body of [
      { look: 'nope' },
      { voiceMode: 'live2' },
      { tts: 'x' },
      { replies: 'maybe' },
      { fishModel: 'nope' },
      { geminiModel: 'nope' },
      { geminiVoice: 'NotAVoice' },
      { studioSpeak: 'huge' },
    ]) {
      const res = await postJson(port, '/api/settings', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await res.json()).error.code, 'bad_request');
    }
    assert.equal(cfg.writes.length, 0);
  });
});

test('listenSecs must be one of the allowed whole numbers', async () => {
  const cfg = fakeLanConfig({});
  await withServer(cfg, async (port) => {
    for (const bad of [7, '8', 8.5, 100]) {
      const res = await postJson(port, '/api/settings', { listenSecs: bad });
      assert.equal(res.status, 400, String(bad));
    }
    assert.equal(cfg.writes.length, 0);
    const ok = await postJson(port, '/api/settings', { listenSecs: 15 });
    assert.equal(ok.status, 200);
    assert.deepEqual(cfg.writes, [{ listenSecs: 15 }]);
  });
});

test('wakeName must clean to a valid wake name', async () => {
  const cfg = fakeLanConfig({});
  await withServer(cfg, async (port) => {
    for (const bad of ['hi there', 'ab', 'siri', 'hey jarvis x']) {
      const res = await postJson(port, '/api/settings', { wakeName: bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    assert.equal(cfg.writes.length, 0);
  });
});

test('a setSettings rejection is mapped to its own status and code', async () => {
  const err = new Error('Add a Gemini key on the computer to hear me talk.');
  err.statusCode = 400;
  err.code = 'bad_request';
  await withServer(
    {
      readSettings: () => ({}),
      setSettings: async () => {
        throw err;
      },
    },
    async (port) => {
      const res = await postJson(port, '/api/settings', { replies: 'voice' });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error.code, 'bad_request');
      assert.match(body.error.message, /Gemini key/);
    },
  );
});

test('an unexpected setSettings failure is a 500', async () => {
  await withServer(
    {
      readSettings: () => ({}),
      setSettings: async () => {
        throw new Error('boom');
      },
    },
    async (port) => {
      const res = await postJson(port, '/api/settings', { look: 'jarvis' });
      assert.equal(res.status, 500);
    },
  );
});

test('setSettings is awaited before the fresh settings come back', async () => {
  const writes = [];
  const cfg = {
    readSettings: () => ({ sound: true }),
    setSettings: async (patch) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      writes.push(patch);
    },
  };
  await withServer(cfg, async (port) => {
    const res = await postJson(port, '/api/settings', { look: 'sarah' });
    assert.equal(res.status, 200);
    assert.deepEqual(writes, [{ look: 'sarah' }]);
  });
});

test('GET passes presence booleans through without any key material', async () => {
  const cfg = fakeLanConfig({ hasFishKey: true, hasGeminiKey: false, geminiShared: true });
  await withServer(cfg, async (port) => {
    const body = await (await get(port, '/api/settings')).json();
    assert.equal(body.hasFishKey, true);
    assert.equal(body.hasGeminiKey, false);
    assert.equal(body.geminiShared, true);
  });
});

test('the wave-2 keys (size, speechVolume, notch, gameMode, login) are written through', async () => {
  const cfg = fakeLanConfig({});
  await withServer(cfg, async (port) => {
    const patch = {
      size: 'default',
      speechVolume: 80,
      notch: 'spread',
      gameMode: true,
      login: false,
    };
    const res = await postJson(port, '/api/settings', patch);
    assert.equal(res.status, 200);
    assert.deepEqual(cfg.writes, [patch]);
    // The ladder's edges, and the platform-dependent cursor size (sidekick SIZES parity).
    const pointer = seesPointer(
      process.platform,
      process.platform === 'linux' ? linuxSession() : '',
    );
    let expected = 1;
    for (const body of [{ speechVolume: 0 }, { speechVolume: 100 }, { size: 'small' }]) {
      const ok = await postJson(port, '/api/settings', body);
      assert.equal(ok.status, 200, JSON.stringify(body));
      expected += 1;
    }
    if (pointer) {
      const cur = await postJson(port, '/api/settings', { size: 'cursor' });
      assert.equal(cur.status, 200);
      expected += 1;
    }
    assert.equal(cfg.writes.length, expected);
  });
});

test('an out-of-range wave-2 value is a 400 and writes nothing', async () => {
  const cfg = fakeLanConfig({});
  await withServer(cfg, async (port) => {
    for (const body of [
      { size: 'huge' },
      { size: 42 },
      { speechVolume: -1 },
      { speechVolume: 101 },
      { speechVolume: 1.5 },
      { speechVolume: '50' },
      { speechVolume: true },
      { notch: 'sideways' },
      { notch: null },
      { gameMode: 'yes' },
      { login: 1 },
    ]) {
      const res = await postJson(port, '/api/settings', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await res.json()).error.code, 'bad_request');
    }
    assert.equal(cfg.writes.length, 0);
  });
});
