import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  NeuttsVoice,
  neuttsStatus,
  neuttsUrl,
  plain,
  ensureNeuttsServer,
  resolveNeuttsPython,
  neuttsPort,
  neuttsServerScript,
  NEUTTS_DEFAULT_URL,
} from '../neutts.mjs';

// A stand-in for the NeuTTS server: /health + /synthesize on a random loopback port; `mode` switches answers.
const api = { mode: 'ready', synthCalls: 0 };
const server = http.createServer((req, res) => {
  const json = (status, o) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(o));
  };
  if (req.url === '/health') {
    if (api.mode === 'starting') return json(503, { status: 'loading' });
    if (api.mode === 'error') return json(200, { status: 'error', error: 'model failed to load' });
    return json(200, { status: 'ready', loaded_s: 16.2 });
  }
  if (req.url === '/synthesize') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { text } = JSON.parse(body || '{}');
      if (api.mode === 'synth503') {
        api.synthCalls += 1;
        if (api.synthCalls === 1) return json(503, { error: 'model not ready', status: 'loading' });
      }
      if (api.mode === 'syntherr') return json(500, { error: 'synthesis failed: boom' });
      if (!text) return json(400, { error: 'no text' });
      return json(200, {
        pcm: Buffer.from([1, 0, 2, 0, 3, 0]).toString('base64'),
        rate: 24000,
        ms: 42,
      });
    });
    return;
  }
  json(404, {});
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const waitUntil = async (fn, ms = 5000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 5));
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

{
  // The address and the port: loopback http only, the defaults otherwise; the script path resolves next to us.
  assert.equal(neuttsUrl({}), NEUTTS_DEFAULT_URL);
  assert.equal(
    neuttsUrl({ VOICEASSISTANTS_NEUTTS_URL: 'http://localhost:4901/x' }),
    'http://localhost:4901',
  );
  assert.equal(
    neuttsUrl({ VOICEASSISTANTS_NEUTTS_URL: 'http://example.com:3901' }),
    NEUTTS_DEFAULT_URL,
    'never a remote host',
  );
  assert.equal(neuttsPort({}), 3901);
  assert.equal(neuttsPort({ VOICEASSISTANTS_NEUTTS_PORT: '4901' }), 4901);
  assert.match(neuttsServerScript({}), /neutts-server\.py$/);
  assert.equal(neuttsServerScript({ VOICEASSISTANTS_NEUTTS_SERVER: '/x/y.py' }), '/x/y.py');
}
{
  // Fish voice cues are taken out: NeuTTS would read them aloud.
  assert.equal(plain('[warm] Hi there. [chuckling] Heh.'), 'Hi there. Heh.');
}
{
  // Status: ready, still loading, failed, and not running — each with its own reason.
  api.mode = 'ready';
  const s = await neuttsStatus({ base });
  assert.equal(s.ok, true);
  assert.equal(s.loaded_s, 16.2);
  api.mode = 'starting';
  assert.equal((await neuttsStatus({ base })).reason, 'starting');
  api.mode = 'error';
  const e = await neuttsStatus({ base });
  assert.equal(e.reason, 'error');
  assert.match(e.message, /model failed to load/);
  const off = await neuttsStatus({ base: 'http://127.0.0.1:1' });
  assert.equal(off.reason, 'offline');
  assert.match(off.message, /isn’t running/);
  api.mode = 'ready';
}
{
  // A reply: sentences one at a time, each one's PCM at the server's rate, then end.
  const got = { audio: [], rates: [], ended: 0, errors: [] };
  const v = new NeuttsVoice({
    base,
    onAudio: (a, r) => {
      got.audio.push([...a]);
      got.rates.push(r);
    },
    onEnd: () => (got.ended += 1),
    onError: (e) => got.errors.push(e),
  });
  v.open();
  v.say('One.');
  v.say('Two.');
  v.end();
  await waitUntil(() => got.ended === 1);
  assert.equal(got.audio.length, 2, 'one audio chunk per sentence');
  assert.deepEqual(got.audio[0], [1, 0, 2, 0, 3, 0]);
  assert.deepEqual(got.rates, [24000, 24000]);
  assert.equal(got.errors.length, 0);
}
{
  // The model is still loading (503): wait and retry instead of failing.
  api.mode = 'synth503';
  api.synthCalls = 0;
  const got = { audio: [], ended: 0, errors: [] };
  const v = new NeuttsVoice({
    base,
    readyRetryMs: 5,
    onAudio: (a) => got.audio.push([...a]),
    onEnd: () => (got.ended += 1),
    onError: (e) => got.errors.push(e),
  });
  v.open();
  v.say('Hi.');
  v.end();
  await waitUntil(() => got.ended === 1 || got.errors.length === 1);
  assert.equal(got.errors.length, 0, 'the 503 was retried, not failed');
  assert.equal(got.audio.length, 1);
  api.mode = 'ready';
}
{
  // The server reports an error for the sentence: onError with the reason and detail, and no audio.
  api.mode = 'syntherr';
  const got = { audio: [], ended: 0, errors: [] };
  const v = new NeuttsVoice({
    base,
    onAudio: (a) => got.audio.push(a),
    onEnd: () => (got.ended += 1),
    onError: (e) => got.errors.push(e),
  });
  v.open();
  v.say('Hi.');
  v.end();
  await waitUntil(() => got.errors.length === 1);
  assert.equal(got.errors[0].reason, 'error');
  assert.match(got.errors[0].message, /synthesis failed/);
  assert.equal(got.audio.length, 0);
  api.mode = 'ready';
}
{
  // abort() stops at once: the reply is done with no end and no error.
  const got = { audio: [], ended: 0, errors: [] };
  const v = new NeuttsVoice({
    base,
    onAudio: (a) => got.audio.push(a),
    onEnd: () => (got.ended += 1),
    onError: (e) => got.errors.push(e),
  });
  v.open();
  v.say('Hi.');
  v.abort();
  await sleep(60);
  assert.equal(v.state, 'done');
  assert.equal(got.ended, 0);
  assert.equal(got.errors.length, 0);
}
{
  // Nothing was said: end() finishes at once, without touching the server.
  const got = { ended: 0, errors: [] };
  const v = new NeuttsVoice({
    base,
    onEnd: () => (got.ended += 1),
    onError: (e) => got.errors.push(e),
  });
  v.end();
  assert.equal(got.ended, 1);
  assert.equal(v.state, 'done');
}
{
  // resolveNeuttsPython: an explicit override, else the venv in the data dir, else null.
  assert.equal(
    resolveNeuttsPython({ env: { VOICEASSISTANTS_NEUTTS_PYTHON: '/custom/python' } }),
    '/custom/python',
  );
  assert.equal(resolveNeuttsPython({ dataDir: null, env: {} }), null);
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'neutts-py-'));
  try {
    const exe =
      process.platform === 'win32'
        ? path.join('Scripts', 'python.exe')
        : path.join('bin', 'python');
    const full = path.join(tmp, 'neutts-venv2', exe);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, '');
    assert.equal(resolveNeuttsPython({ dataDir: tmp, env: {} }), full);
    assert.equal(
      resolveNeuttsPython({ dataDir: path.join(tmp, 'nothing'), env: {} }),
      null,
      'no venv there',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
{
  // ensureNeuttsServer: already up → ready, and nothing is spawned.
  let spawned = 0;
  const fakeSpawn = () => {
    spawned += 1;
    return { on() {}, stdout: { on() {} }, stderr: { on() {} }, exitCode: null, kill() {} };
  };
  api.mode = 'ready';
  const s = await ensureNeuttsServer({ base, spawnImpl: fakeSpawn });
  assert.equal(s.ok, true);
  assert.equal(spawned, 0, 'no spawn when the server is already up');
}
{
  // ensureNeuttsServer: no Python around → a message that says so, and nothing spawned.
  const s = await ensureNeuttsServer({
    dataDir: null,
    base: 'http://127.0.0.1:1',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
    spawnImpl: () => {
      throw new Error('should not spawn');
    },
  });
  assert.equal(s.ok, false);
  assert.match(s.message, /Python environment/);
}
{
  // ensureNeuttsServer: offline → spawn it once → wait for /health to say ready.
  let spawned = 0,
    health = 0;
  const fakeProc = { on() {}, stdout: { on() {} }, stderr: { on() {} }, exitCode: null, kill() {} };
  const fetchImpl = async (url) => {
    if (!url.endsWith('/health')) throw new Error('unexpected ' + url);
    health += 1;
    if (health === 1) throw new Error('ECONNREFUSED'); // offline at first
    return { ok: true, status: 200, json: async () => ({ status: 'ready', loaded_s: 1 }) };
  };
  const s = await ensureNeuttsServer({
    base: 'http://127.0.0.1:3901',
    pythonPath: '/fake/python',
    spawnImpl: () => {
      spawned += 1;
      return fakeProc;
    },
    fetchImpl,
    readyTimeout: 5000,
  });
  assert.equal(s.ok, true);
  assert.equal(spawned, 1, 'spawned the server once');
}
server.close();
console.log('neutts tests: passed');
