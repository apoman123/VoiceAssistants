// The S2 desktop-parity LAN routes over real HTTP on an ephemeral port (fixtures follow
// test/lan.test.mjs / test/lanstream.test.mjs): the Usage card's read (GET /api/hermes/usage),
// the activity/task strip's read (GET /api/hermes/activity), the chat attachments on the one-shot
// and streaming routes (the gateway staging parity), and the Workspace/git card family (the
// status/diff reads, the safety-gated commit/push/pr writes, the needs_confirm → confirm ladder,
// the 501-until-wired shape, and a throwaway fixture repository in the scratch dir — never the
// real one). Offline only: every request stays inside this process or its own local fixture
// servers. Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HermesCliError } from '../hermes.mjs';
import { ProviderError } from '../agenterror.mjs';
import { createGitWorkspace } from '../gitworkspace.mjs';
import { startLanServer } from '../lan.mjs';

// ---------- helpers ----------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until fn() is truthy or 5 s pass (the lanstream test pattern). */
const waitUntil = async (fn, label = 'condition') => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > 5000) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
};

const request = (port, pathname, init = {}) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, { redirect: 'manual', ...init });

const postJson = (port, pathname, body, headers = {}) =>
  request(port, pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

/** POSTs the stream route and collects its NDJSON frames in the background as they land. */
const openStream = async (port, body, headers = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/hermes/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const state = { res, frames: [], streamEnded: false };
  if (res.status !== 200) return state;
  (async () => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.trim()) state.frames.push(JSON.parse(line));
        }
      }
      if (buffer.trim()) state.frames.push(JSON.parse(buffer));
    } catch {
      /* the server closing under us ends the collection */
    }
    state.streamEnded = true;
  })();
  return state;
};

const dataFrames = (state) => state.frames.filter((f) => f.t !== 'ping');

/** A minimal gateway stand-in (the lanstream MockGateway pattern): send() answers from a results map. */
class MockGateway extends EventEmitter {
  constructor(results = {}) {
    super();
    this.sends = [];
    this.results = results;
  }
  send(method, params) {
    this.sends.push({ method, params });
    const r = this.results[method];
    if (r instanceof Error) return Promise.reject(r);
    return Promise.resolve(r !== undefined ? r : { status: 'streaming' });
  }
}

const sendOf = (gw, method) => gw.sends.find((s) => s.method === method);

// ---------- the usage fixture: a local HTTP server standing in for `hermes serve`'s REST ----------
const USAGE_BODY = {
  totals: {
    total_input: 100,
    total_output: 50,
    total_cache_read: 10,
    total_sessions: 3,
    total_api_calls: 7,
  },
  daily: [{ date: '2026-12-19', input_tokens: 60, output_tokens: 30 }],
  by_model: [{ model: 'qwen4', input_tokens: 80, output_tokens: 40 }],
};

/**
 * Starts a fixture gateway REST server on port 0 and returns its pieces: the recorded day
 * queries, the server, and the gateway stand-in gatewayRest can ride (baseUrl + token).
 */
async function startUsageFixture({ status = 200, body = USAGE_BODY } = {}) {
  const state = { days: [], bodies: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://gw.internal');
    state.days.push(url.searchParams.get('days'));
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'fixture failure' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
    gateway: { baseUrl: `http://127.0.0.1:${port}`, token: 'fixture-token' },
  };
}

// ---------- 1. the Usage card's read: GET /api/hermes/usage ----------
{
  // No gateway wired: the family's honest 503, like every gateway-backed route.
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' } });
  await lan.ready;
  const res = await request(lan.address().port, '/api/hermes/usage');
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'gateway_unavailable');
  await lan.close();
}
{
  const fixture = await startUsageFixture();
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    getGateway: () => fixture.gateway,
  });
  await lan.ready;
  const port = lan.address().port;
  {
    // The default window is the desktop picker's 30 days.
    const res = await request(port, '/api/hermes/usage');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.days, 30);
    assert.deepEqual(body.usage, USAGE_BODY);
    assert.equal(fixture.state.days.at(-1), '30');
  }
  {
    // 7 and 90 ride through to the analytics REST.
    assert.equal((await request(port, '/api/hermes/usage?days=7')).status, 200);
    assert.equal((await request(port, '/api/hermes/usage?days=90')).status, 200);
    assert.deepEqual(fixture.state.days.slice(-2), ['7', '90']);
  }
  {
    // Anything outside the desktop's picks is a 400 with zero wire calls.
    const before = fixture.state.days.length;
    const res = await request(port, '/api/hermes/usage?days=5');
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, /7, 30 or 90/);
    const res2 = await request(port, '/api/hermes/usage?days=abc');
    assert.equal(res2.status, 400);
    assert.equal(fixture.state.days.length, before, 'a rejected window never reaches the gateway');
  }
  {
    // A failing fixture: 404 → rest_not_found → 404 at the edge.
    const failing = await startUsageFixture({ status: 404 });
    const lan3 = startLanServer({
      hermes: { env: {}, run: async () => '' },
      getGateway: () => failing.gateway,
    });
    await lan3.ready;
    const res = await request(lan3.address().port, '/api/hermes/usage');
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'rest_not_found');
    await lan3.close();
    await failing.close();
  }
  {
    // An unmapped REST failure (HTTP 500 → rest_unreachable) is a 500 internal.
    const failing = await startUsageFixture({ status: 500 });
    const logs = [];
    const lan3 = startLanServer({
      hermes: { env: {}, run: async () => '' },
      getGateway: () => failing.gateway,
      log: (line) => logs.push(line),
    });
    await lan3.ready;
    const res = await request(lan3.address().port, '/api/hermes/usage');
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error.code, 'internal');
    assert.ok(
      logs.some((l) => l.includes('rest_unreachable')),
      'the real code rides the log, not the body',
    );
    await lan3.close();
    await failing.close();
  }
  {
    // The method ladder: the usage read is a GET, so a POST 405s at the write gate.
    const res = await postJson(port, '/api/hermes/usage', {});
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');
  }
  await fixture.close();
  await lan.close();
}

// ---------- 2. the activity/task strip's read: GET /api/hermes/activity ----------
{
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' } });
  await lan.ready;
  const res = await request(lan.address().port, '/api/hermes/activity?sessionId=s1');
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'gateway_unavailable');
  await lan.close();
}
{
  const gw = new MockGateway({
    'session.resume': {
      session_id: 'rt-1',
      todo_state: [{ status: 'in_progress', content: 'wire the strip' }],
    },
    'process.list': { processes: [{ status: 'running', command: 'npm test' }] },
    'subagent.list': { subagents: [{ status: 'running', goal: 'search the web' }] },
  });
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    getGateway: () => gw,
  });
  await lan.ready;
  const port = lan.address().port;
  {
    const res = await request(port, '/api/hermes/activity?sessionId=s1');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.processes, [{ status: 'running', command: 'npm test' }]);
    assert.deepEqual(body.subagents, [{ status: 'running', goal: 'search the web' }]);
    assert.deepEqual(body.todo, [{ status: 'in_progress', content: 'wire the strip' }]);
    assert.equal(sendOf(gw, 'session.resume').params.session_id, 's1');
    assert.equal(sendOf(gw, 'process.list').params.session_id, 'rt-1', 'the runtime id is used');
  }
  {
    // The id validation: missing, oversized and control-carrying ids are 400s, zero wire calls.
    const before = gw.sends.length;
    for (const qs of ['', '?sessionId=', `?sessionId=${'a'.repeat(201)}`, '?sessionId=a%00b']) {
      const res = await request(port, `/api/hermes/activity${qs}`);
      assert.equal(res.status, 400, qs);
      assert.equal((await res.json()).error.code, 'bad_request');
    }
    assert.equal(gw.sends.length, before);
  }
  await lan.close();
}
{
  // A session that cannot be resumed reads as empty activity with the todo:null clear seed;
  // a healthy resume without a todo list leaves the key off (the byte-identical shape).
  const gw = new MockGateway({
    'session.resume': new Error('expired'),
    'process.list': new Error('down'),
    'subagent.list': new Error('down'),
  });
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    getGateway: () => gw,
  });
  await lan.ready;
  const res = await request(lan.address().port, '/api/hermes/activity?sessionId=gone');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { processes: [], subagents: [], todo: null });
  await lan.close();

  const gw2 = new MockGateway({ 'session.resume': { session_id: 'rt-2' } });
  const lan2 = startLanServer({
    hermes: { env: {}, run: async () => '' },
    getGateway: () => gw2,
  });
  await lan2.ready;
  const res2 = await request(lan2.address().port, '/api/hermes/activity?sessionId=s2');
  const body2 = await res2.json();
  assert.deepEqual(body2, { processes: [], subagents: [] }, 'no todo key when none was reported');
  await lan2.close();
}

// ---------- 3. the pairing token gates the new routes like every other /api route ----------
{
  const token = 'b'.repeat(32); // an obviously fake fixture token (never resembles a real key)
  const lan = startLanServer({
    token,
    hermes: { env: {}, run: async () => '' },
    isLoopback: () => false,
  });
  await lan.ready;
  const port = lan.address().port;
  for (const p of ['/api/hermes/usage', '/api/hermes/activity?sessionId=s1', '/api/git/status']) {
    const res = await request(port, p);
    assert.equal(res.status, 401, p);
    assert.equal((await res.json()).error.code, 'unauthorized');
  }
  {
    const res = await request(port, '/api/git/status', {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 501, 'with the token the unwired git family answers 501');
  }
  await lan.close();
}

// ---------- 4. attachments on the streaming route ----------
{
  const gw = new MockGateway({
    'session.create': { session_id: 'rt-1', stored_session_id: 'sess-1' },
    'image.attach': { attached: true },
    'file.attach': { ref_text: '@file:notes.md' },
  });
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    getGateway: () => gw,
  });
  await lan.ready;
  const port = lan.address().port;
  const attachments = [
    { kind: 'image', path: 'C:/work/photo.png', name: 'photo.png' },
    { kind: 'file', path: 'C:/work/notes.md', name: 'notes.md' },
    { kind: 'paste' },
    { kind: 'url', url: 'https://example.com/x' },
  ];
  const state = await openStream(port, { text: 'hello', attachments });
  assert.equal(state.res.status, 200);
  await waitUntil(() => sendOf(gw, 'prompt.submit') != null, 'the turn to submit');
  // The desktop's staging, verbatim: images/paste ride their attach RPCs, files/urls contribute
  // @reference lines prepended to the text.
  assert.equal(sendOf(gw, 'image.attach').params.path, 'C:/work/photo.png');
  assert.equal(sendOf(gw, 'image.attach').params.session_id, 'rt-1');
  assert.equal(sendOf(gw, 'file.attach').params.name, 'notes.md');
  assert.ok(sendOf(gw, 'clipboard.paste'), 'the paste stages through clipboard.paste');
  assert.equal(
    sendOf(gw, 'prompt.submit').params.text,
    '@file:notes.md\n@url:https://example.com/x\n\nhello',
    'the reference lines lead the message',
  );
  gw.emit('event', 'message.complete', { text: 'attached reply' }, 'rt-1');
  await waitUntil(() => state.streamEnded, 'the stream to end');
  const done = dataFrames(state).find((f) => f.t === 'done');
  assert.equal(done.reply, 'attached reply');
  assert.equal(done.sessionId, 'sess-1');
  await lan.close();
}
{
  // No gateway: the adapter's own refusal lands as a terminal error frame (B4 parity).
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' } });
  await lan.ready;
  const state = await openStream(lan.address().port, {
    text: 'hi',
    attachments: [{ kind: 'url', url: 'https://example.com' }],
  });
  await waitUntil(() => state.streamEnded, 'the stream to end');
  const err = dataFrames(state).find((f) => f.t === 'error');
  assert.ok(err, 'a terminal error frame');
  assert.equal(err.code, 'bad_request');
  assert.match(err.message, /gateway/i);
  await lan.close();
}
{
  // The edge validation: malformed attachments are plain JSON 400s before any stream starts —
  // zero wire calls, the missing-text ladder.
  const gw = new MockGateway();
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    getGateway: () => gw,
  });
  await lan.ready;
  const port = lan.address().port;
  const bad = [
    { attachments: 'nope', message: /must be an array/ },
    { attachments: [{ kind: 'folder', path: 'C:/work' }], message: /Folder attachments/ },
    { attachments: [{ kind: 'image' }], message: /path on the computer/ },
    { attachments: [{ kind: 'file', path: '  ' }], message: /path on the computer/ },
    { attachments: [{ kind: 'url', url: 'ftp://example.com' }], message: /http\(s\) URL/ },
    {
      attachments: [{ kind: 'video', path: 'C:/x' }],
      message: /kind of image, file, paste or url/,
    },
    { attachments: [null], message: /must be an object/ },
    {
      attachments: Array.from({ length: 9 }, () => ({ kind: 'paste' })),
      message: /At most 8/,
    },
    {
      attachments: [{ kind: 'file', path: 'C:/a', name: 'n'.repeat(201) }],
      message: /short string/,
    },
  ];
  for (const [i, entry] of bad.entries()) {
    const res = await postJson(port, '/api/hermes/chat/stream', { text: 'hi', ...entry });
    assert.equal(res.status, 400, `case ${i}`);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/, `case ${i} json`);
    const body = await res.json();
    assert.equal(body.error.code, 'bad_request', `case ${i}`);
    assert.match(body.error.message, entry.message, `case ${i}`);
  }
  assert.equal(gw.sends.length, 0, 'a rejected body never reaches the gateway');
  {
    // An empty attachments array is no attachments: the plain turn runs.
    const fake = {
      chat: async () => ({ reply: 'ok', sessionId: 'sess-1' }),
    };
    const lan2 = startLanServer({
      hermes: { env: {}, run: async () => '' },
      agents: { adapters: { hermes: fake } },
    });
    await lan2.ready;
    const state = await openStream(lan2.address().port, { text: 'hi', attachments: [] });
    await waitUntil(() => state.streamEnded, 'the empty-attachments stream to end');
    const done = dataFrames(state).find((f) => f.t === 'done');
    assert.equal(done?.reply, 'ok');
    await lan2.close();
  }
  await lan.close();
}

// ---------- 5. attachments on the one-shot route ----------
{
  // No gateway: the honest 400 (the CLI one-shot cannot stage — never a silent drop).
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' } });
  await lan.ready;
  const res = await postJson(lan.address().port, '/api/hermes/chat', {
    text: 'hi',
    attachments: [{ kind: 'url', url: 'https://example.com' }],
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, 'bad_request');
  assert.match(body.error.message, /gateway/i);
  await lan.close();
}
{
  // With a gateway the turn rides gatewayChatTurn like the stream's: staged + submitted + answered.
  const gw = new MockGateway({
    'session.create': { session_id: 'rt-1', stored_session_id: 'sess-1' },
    'image.attach': { attached: true },
  });
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    getGateway: () => gw,
  });
  await lan.ready;
  const port = lan.address().port;
  const pending = postJson(port, '/api/hermes/chat', {
    text: 'look at this',
    attachments: [{ kind: 'image', path: 'C:/work/photo.png' }],
  });
  await waitUntil(() => sendOf(gw, 'prompt.submit') != null, 'the turn to submit');
  gw.emit('event', 'message.complete', { text: 'nice photo' }, 'rt-1');
  const res = await pending;
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { reply: 'nice photo', sessionId: 'sess-1' });
  assert.equal(sendOf(gw, 'image.attach').params.path, 'C:/work/photo.png');
  await lan.close();
}
{
  // The gateway turn failing mid-flight reads as the 500 internal the one-shot ladder gives
  // every non-typed failure (the log carries the real message).
  const gw = new MockGateway({ 'session.create': new Error('gateway went away') });
  const logs = [];
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    getGateway: () => gw,
    log: (line) => logs.push(line),
  });
  await lan.ready;
  const res = await postJson(lan.address().port, '/api/hermes/chat', {
    text: 'look at this',
    attachments: [{ kind: 'image', path: 'C:/work/photo.png' }],
  });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error.code, 'internal');
  assert.ok(
    logs.some((l) => l.includes('gateway went away')),
    'the real message rides the log',
  );
  await lan.close();
}
{
  // The adapter seam's typed failures map through the one-shot ladder like every other
  // route: a ProviderError keeps its code at its mapped status, a HermesCliError is a 502.
  const gw = new MockGateway();
  const mk = (error) =>
    startLanServer({
      hermes: { env: {}, run: async () => '' },
      agents: {
        adapters: {
          hermes: {
            chat: async () => {
              throw error;
            },
          },
        },
      },
      getGateway: () => gw,
    });
  const lanP = mk(new ProviderError('provider_missing', 'no hermes here'));
  await lanP.ready;
  const resP = await postJson(lanP.address().port, '/api/hermes/chat', {
    text: 'hi',
    attachments: [{ kind: 'paste' }],
  });
  assert.equal(resP.status, 404, 'provider_missing maps to 404');
  assert.equal((await resP.json()).error.code, 'provider_missing');
  await lanP.close();
  const lanC = mk(new HermesCliError('hermes_timeout', 'the CLI timed out'));
  await lanC.ready;
  const resC = await postJson(lanC.address().port, '/api/hermes/chat', {
    text: 'hi',
    attachments: [{ kind: 'paste' }],
  });
  assert.equal(resC.status, 502);
  assert.equal((await resC.json()).error.code, 'hermes_timeout');
  await lanC.close();
}
{
  // Malformed attachments are 400s on the one-shot route too; the no-attachment CLI path is
  // untouched (the fixture runner answers the plain chat).
  const lan = startLanServer({
    hermes: { env: {}, run: async () => 'pong\n\nsession_id: local-abc\n' },
  });
  await lan.ready;
  const port = lan.address().port;
  const res = await postJson(port, '/api/hermes/chat', {
    text: 'hi',
    attachments: [{ kind: 'folder', path: 'C:/work' }],
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /Folder attachments/);
  const plain = await postJson(port, '/api/hermes/chat', { text: 'hi' });
  assert.equal(plain.status, 200);
  assert.deepEqual(await plain.json(), { reply: 'pong', sessionId: 'local-abc' });
  await lan.close();
}

// ---------- 6. the git family: 501 until a workspace is wired ----------
{
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' } });
  await lan.ready;
  const port = lan.address().port;
  for (const p of ['/api/git/status', '/api/git/diff']) {
    const res = await request(port, p);
    assert.equal(res.status, 501, p);
    assert.equal((await res.json()).error.code, 'unsupported');
  }
  for (const p of ['/api/git/commit', '/api/git/push', '/api/git/pr']) {
    const res = await postJson(port, p, {});
    assert.equal(res.status, 501, p);
    assert.equal((await res.json()).error.message, 'The git workspace is unavailable.');
  }
  await lan.close();
}
{
  // The lanConfig.git channel: the sidekick can hand its workspace over without lancontrol
  // growing another pass-through (lanConfig rides by reference).
  const run = async (bin, args) => {
    if (bin === 'git' && args[0] === 'rev-parse') return { code: 0, stdout: 'true\n', stderr: '' };
    if (bin === 'git' && args[0] === 'status') return { code: 0, stdout: '## main\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const ws = createGitWorkspace({ repo: 'C:/work/repo', run });
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' }, lanConfig: { git: ws } });
  await lan.ready;
  const res = await request(lan.address().port, '/api/git/status');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.configured, true);
  assert.equal(body.branch, 'main');
  await lan.close();
}

// ---------- 7. the git family over a fixture workspace ----------
const REVPARSE = { bin: 'git', args: ['rev-parse', '--is-inside-work-tree'] };
const okRun = (stdout) => ({ code: 0, stdout, stderr: '' });
const failRun = (code, stderr) => ({ code, stdout: '', stderr });
const STATUS_OUT = '## main...origin/main [ahead 2, behind 1]\n M src/a.js\n?? notes.md\n';

/** A fake runner (the gitworkspace.test.mjs pattern): answers from scripted [match, response] entries. */
function fakeRun(script) {
  const calls = [];
  const run = async (bin, args) => {
    calls.push({ bin, args });
    for (const [match, resp] of script) {
      if (match.bin !== bin) continue;
      if (!match.args.every((a, i) => args[i] === a)) continue;
      if (resp instanceof Error) throw resp;
      return typeof resp === 'function' ? resp(args) : resp;
    }
    return okRun('');
  };
  return { run, calls };
}

const GIT_SCRIPT = [
  [REVPARSE, okRun('true\n')],
  [{ bin: 'git', args: ['status', '--porcelain', '--branch'] }, okRun(STATUS_OUT)],
  [
    { bin: 'git', args: ['diff', 'HEAD', '--no-color'] },
    okRun('diff --git a/src/a.js b/src/a.js\n'),
  ],
  [{ bin: 'git', args: ['diff', '--cached', '--no-color'] }, okRun('staged diff\n')],
  [{ bin: 'git', args: ['diff', '--no-color'] }, okRun('worktree diff\n')],
  [{ bin: 'git', args: ['commit'] }, okRun('[main 1234567] shipped\n')],
  [{ bin: 'git', args: ['push'] }, okRun('To github.com:x/y.git\n')],
  [{ bin: 'gh', args: ['pr', 'create'] }, okRun('https://github.com/x/y/pull/1\n')],
];

{
  const { run, calls } = fakeRun(GIT_SCRIPT);
  const ws = createGitWorkspace({ repo: 'C:/work/repo', run });
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' }, git: ws });
  await lan.ready;
  const port = lan.address().port;
  {
    // The status read: the desktop workspace card's contract shape.
    const res = await request(port, '/api/git/status');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.configured, true);
    assert.equal(body.branch, 'main');
    assert.equal(body.upstream, 'origin/main');
    assert.equal(body.ahead, 2);
    assert.equal(body.behind, 1);
    assert.equal(body.dirty, true);
    assert.deepEqual(
      body.files.map((f) => f.path),
      ['src/a.js', 'notes.md'],
    );
  }
  {
    // The diff read: worktree by default, the index with staged=1.
    const res = await request(port, '/api/git/diff');
    const body = await res.json();
    assert.equal(body.configured, true);
    assert.match(body.diff, /diff --git/);
    assert.equal(body.staged, false);
    assert.equal(body.truncated, false);
    await request(port, '/api/git/diff?staged=1');
    assert.ok(
      calls.some((c) => c.bin === 'git' && c.args[0] === 'diff' && c.args[1] === '--cached'),
      'staged=1 diffs the index',
    );
  }
  {
    // The commit write: supervised (the default mode) asks first — needs_confirm is the
    // confirm bar's state (400 confirm_required), never a bypass; the re-ask with confirm
    // runs it. Full mode commits without asking (the desktop's mode semantics).
    const asked = await postJson(port, '/api/git/commit', { message: 'ship it' });
    assert.equal(asked.status, 400);
    assert.equal((await asked.json()).error.code, 'confirm_required');
    const full = await postJson(port, '/api/git/commit', {
      message: 'ship it',
      mode: 'full',
    });
    assert.equal(full.status, 200);
    assert.deepEqual(await full.json(), { ok: true, output: '[main 1234567] shipped' });
    const confirmed = await postJson(port, '/api/git/commit', {
      message: 'ship it',
      confirm: true,
    });
    assert.equal(confirmed.status, 200);
  }
  {
    // Push: every mode confirms it first (full included) — the confirm re-ask runs it.
    const asked = await postJson(port, '/api/git/push', { mode: 'full' });
    assert.equal(asked.status, 400);
    assert.equal((await asked.json()).error.code, 'confirm_required');
    const done = await postJson(port, '/api/git/push', { mode: 'full', confirm: true });
    assert.equal(done.status, 200);
    assert.equal((await done.json()).ok, true);
  }
  {
    // The PR write: the title is required; gh rides the same confirm gate as push.
    const noTitle = await postJson(port, '/api/git/pr', { mode: 'full' });
    assert.equal(noTitle.status, 400);
    assert.match((await noTitle.json()).error.message, /title/i);
    const asked = await postJson(port, '/api/git/pr', { title: 'Ship it', mode: 'full' });
    assert.equal(asked.status, 400);
    assert.equal((await asked.json()).error.code, 'confirm_required');
    const done = await postJson(port, '/api/git/pr', {
      title: 'Ship it',
      body: 'the details',
      mode: 'full',
      confirm: true,
    });
    assert.equal(done.status, 200);
    assert.deepEqual(await done.json(), { ok: true, output: 'https://github.com/x/y/pull/1' });
  }
  {
    // The body validation: a non-JSON body, an oversized message and an oversized PR body
    // are 400s with zero git invocations.
    const raw = await request(port, '/api/git/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    assert.equal(raw.status, 400);
    assert.match((await raw.json()).error.message, /JSON object/);
    const long = await postJson(port, '/api/git/commit', { message: 'x'.repeat(4001) });
    assert.equal(long.status, 400);
    assert.match((await long.json()).error.message, /at most 4000/);
    const longPr = await postJson(port, '/api/git/pr', { title: 't', body: 'x'.repeat(8001) });
    assert.equal(longPr.status, 400);
    assert.match((await longPr.json()).error.message, /at most 8000/);
    const longTitle = await postJson(port, '/api/git/pr', { title: 'x'.repeat(201) });
    assert.equal(longTitle.status, 400);
    assert.match((await longTitle.json()).error.message, /at most 200/);
  }
  await lan.close();
}
{
  // The safety verdicts: a BLOCK from the gatekeeper is final (400 blocked with its reason),
  // a broken git invocation is a 502 git_failed, and an unconfigured workspace reads as
  // { configured: false } on the reads and a 409 not_configured on the writes.
  const { run } = fakeRun([
    [REVPARSE, okRun('true\n')],
    [{ bin: 'git', args: ['commit'] }, failRun(1, 'nothing to commit, working tree clean')],
  ]);
  const ws = createGitWorkspace({
    repo: 'C:/work/repo',
    run,
    classify: () => ({ level: 'block', reason: 'policy: no writes from the phone' }),
  });
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' }, git: ws });
  await lan.ready;
  const port = lan.address().port;
  const blocked = await postJson(port, '/api/git/commit', {
    message: 'ship it',
    mode: 'full',
    confirm: true,
  });
  assert.equal(blocked.status, 400);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.error.code, 'blocked');
  assert.equal(blockedBody.error.message, 'policy: no writes from the phone');
  await lan.close();

  const ws2 = createGitWorkspace({
    repo: 'C:/work/repo',
    run: fakeRun([
      [REVPARSE, okRun('true\n')],
      [{ bin: 'git', args: ['commit'] }, failRun(1, 'nothing to commit, working tree clean')],
    ]).run,
  });
  const lan2 = startLanServer({ hermes: { env: {}, run: async () => '' }, git: ws2 });
  await lan2.ready;
  const failed = await postJson(lan2.address().port, '/api/git/commit', {
    message: 'ship it',
    mode: 'full',
  });
  assert.equal(failed.status, 502);
  const failedBody = await failed.json();
  assert.equal(failedBody.error.code, 'git_failed');
  assert.match(failedBody.error.message, /nothing to commit/);
  await lan2.close();

  const ws3 = createGitWorkspace({ repo: '', run: fakeRun([]).run });
  const lan3 = startLanServer({ hermes: { env: {}, run: async () => '' }, git: ws3 });
  await lan3.ready;
  const status = await request(lan3.address().port, '/api/git/status');
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { configured: false });
  const write = await postJson(lan3.address().port, '/api/git/commit', { message: 'x' });
  assert.equal(write.status, 409);
  assert.equal((await write.json()).error.code, 'not_configured');
  await lan3.close();
}
{
  // The method ladder around the family: the writes are POST-only (a GET 405s in the route),
  // and the gate still 405s every other method on every path — the allowlist only admits POST.
  const { run } = fakeRun(GIT_SCRIPT);
  const ws = createGitWorkspace({ repo: 'C:/work/repo', run });
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' }, git: ws });
  await lan.ready;
  const port = lan.address().port;
  assert.equal((await request(port, '/api/git/commit')).status, 405);
  assert.equal((await request(port, '/api/git/pr')).status, 405);
  assert.equal(
    (await request(port, '/api/git/status', { method: 'PUT' })).status,
    405,
    'PUT is not a write method the gate admits',
  );
  assert.equal((await postJson(port, '/api/git/status', {})).status, 405);
  assert.equal((await request(port, '/api/git/push', { method: 'DELETE' })).status, 405);
  await lan.close();
}

// ---------- 8. the git family over a throwaway fixture repository (real git, scratch only) ----------
{
  // The production runner shape (sidekick.mjs's execFile wrapper): fixed argv arrays, no shell.
  const run = (bin, args, opts) =>
    new Promise((resolve, reject) =>
      execFile(
        bin,
        args,
        { cwd: opts?.cwd, encoding: 'utf8', timeout: 60_000 },
        (error, stdout, stderr) => {
          if (!error) resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          else if (typeof error.code === 'number')
            resolve({
              code: error.code,
              stdout: error.stdout ?? stdout ?? '',
              stderr: error.stderr ?? stderr ?? '',
            });
          else reject(error);
        },
      ),
    );
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lanextras-git-'));
  const repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
  const gx = (args, cwd = repo) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    gx(['init', '-b', 'main']);
    gx(['config', 'user.email', 'fixture@example.invalid']);
    gx(['config', 'user.name', 'Fixture']);
    gx(['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(repo, 'notes.md'), 'hello\n');
    gx(['add', 'notes.md']);
    gx(['commit', '-m', 'initial']);
    // A local bare origin so the push write is real and offline.
    gx(['init', '--bare', '-b', 'main', path.join(scratch, 'origin.git')], scratch);
    gx(['remote', 'add', 'origin', path.join(scratch, 'origin.git')]);
    gx(['push', '-u', 'origin', 'main']);
    // Dirty the worktree: the card's 'N changed' state. The commit write commits the index,
    // so the change is staged like the desktop's own flow (stage, then commit).
    fs.writeFileSync(path.join(repo, 'notes.md'), 'hello world\n');
    gx(['add', 'notes.md']);

    const ws = createGitWorkspace({ repo, run });
    const lan = startLanServer({ hermes: { env: {}, run: async () => '' }, git: ws });
    await lan.ready;
    const port = lan.address().port;
    {
      const res = await request(port, '/api/git/status');
      const body = await res.json();
      assert.equal(body.configured, true);
      assert.equal(body.branch, 'main');
      assert.equal(body.upstream, 'origin/main');
      assert.equal(body.dirty, true);
      assert.deepEqual(body.files, [{ path: 'notes.md', status: 'M' }]);
    }
    {
      const res = await request(port, '/api/git/diff');
      const body = await res.json();
      assert.match(body.diff, /hello world/);
    }
    {
      // Full mode commits without asking (gitNeedsConfirm: full + commit is the automatic one).
      const res = await postJson(port, '/api/git/commit', {
        message: 'wip from the phone',
        mode: 'full',
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).ok, true);
      assert.equal(gx(['log', '--format=%s', '-1']), 'wip from the phone\n');
    }
    {
      // Push: the confirm bar's re-ask carries it to the real bare origin.
      const asked = await postJson(port, '/api/git/push', { mode: 'full' });
      assert.equal(asked.status, 400);
      assert.equal((await asked.json()).error.code, 'confirm_required');
      const done = await postJson(port, '/api/git/push', { mode: 'full', confirm: true });
      assert.equal(done.status, 200);
      assert.equal(
        gx(['rev-parse', 'main']),
        gx(['rev-parse', 'main'], path.join(scratch, 'origin.git')),
        'the origin holds the commit',
      );
    }
    await lan.close();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

console.log('lanextras: all assertions passed');
