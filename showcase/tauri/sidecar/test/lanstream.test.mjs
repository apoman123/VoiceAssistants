// The streaming chat route over real HTTP on an ephemeral port (fixtures follow test/lan.test.mjs):
// POST /api/hermes/chat/stream — the pairing-token gate, the NDJSON frame order with a fake
// gateway (start → deltas → exactly one terminal done), the CLI fallback (the fake adapter seam
// and the phone-mode gate that keeps phone turns off the gateway), the error mapping (typed
// mid-turn codes as terminal frames, pre-stream failures as plain JSON), the chatChain
// serialization, the write-allowlist regression, and the frame writer's 256 KB delta
// coalescing as a pure-function test. Offline only: no request ever leaves this process.
// Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { HermesCliError } from '../hermes.mjs';
import { createFrameWriter, startLanServer } from '../lan.mjs';

// ---------- helpers ----------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until fn() is truthy or 5 s pass (the gatewaywire/hermes-gateway test pattern). */
const waitUntil = async (fn, label = 'condition') => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > 5000) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
};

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

/** Waits until the collected frames satisfy pred (or the stream ends); asserts on timeout. */
const waitForFrames = async (state, pred, label) => {
  const t0 = Date.now();
  while (!pred(state.frames) && !state.streamEnded) {
    if (Date.now() - t0 > 5000)
      throw new Error(`timeout waiting for ${label}; saw ${JSON.stringify(state.frames)}`);
    await sleep(5);
  }
  assert.ok(pred(state.frames), `${label}; saw ${JSON.stringify(state.frames)}`);
};

/** The frames minus the pings — the turn completes in milliseconds, pings never fire anyway. */
const dataFrames = (state) => state.frames.filter((f) => f.t !== 'ping');

/** A minimal gateway stand-in (the hermes-gateway.test.mjs MockGateway pattern) that also
 * records respond() calls; results map method → result, an Error result rejects the send. */
class MockGateway extends EventEmitter {
  constructor(results = {}) {
    super();
    this.sends = [];
    this.responds = [];
    this.results = results;
  }
  send(method, params) {
    this.sends.push({ method, params });
    const r = this.results[method];
    if (r instanceof Error) return Promise.reject(r);
    return Promise.resolve(r !== undefined ? r : { status: 'streaming' });
  }
  respond(id, result) {
    this.responds.push({ id, result });
  }
}

/** A recording hub stand-in: the stream's listener lifecycle is observable from the test. */
const makeHub = () => {
  const listeners = [];
  return {
    listeners,
    add: (sid, fn) => listeners.push({ sid, fn }),
    remove: (sid, fn) => {
      const i = listeners.findIndex((l) => l.sid === sid && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
  };
};

// ---------- 1. the pairing token gates the stream like every other /api route ----------
{
  const token = 'a'.repeat(32); // an obviously fake fixture token (never resembles a real key)
  const lan = startLanServer({
    token,
    hermes: { env: {}, run: async () => '' },
    agents: {
      adapters: {
        hermes: { chat: async () => ({ reply: 'ok', sessionId: 'sess-1' }) },
      },
    },
    isLoopback: () => false,
  });
  await lan.ready;
  const port = lan.address().port;
  {
    // Off loopback without the token: a plain JSON 401 — no stream, no NDJSON content type.
    const res = await fetch(`http://127.0.0.1:${port}/api/hermes/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal((await res.json()).error.code, 'unauthorized');
  }
  {
    // With the fixture token: 200, the NDJSON content type, and the ACAO header (§2.1).
    const state = await openStream(port, { text: 'hi' }, { authorization: `Bearer ${token}` });
    assert.equal(state.res.status, 200);
    assert.match(state.res.headers.get('content-type'), /application\/x-ndjson/);
    assert.equal(state.res.headers.get('access-control-allow-origin'), '*');
    assert.equal(state.res.headers.get('cache-control'), 'no-store');
    await waitForFrames(state, (fs) => fs.some((f) => f.t === 'done'), 'the done frame');
    assert.equal(state.streamEnded, true, 'the stream ends after the terminal frame');
  }
  await lan.close();
}

// ---------- 2. frame order with an injected fake gateway ----------
{
  const gw = new MockGateway({
    'session.create': { session_id: 'rt-1', stored_session_id: 'sess-1' },
  });
  const hub = makeHub();
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    getGateway: () => gw,
    lanPromptHub: hub,
  });
  await lan.ready;
  const port = lan.address().port;
  const state = await openStream(port, { text: 'hi' });
  assert.equal(state.res.status, 200);
  await waitUntil(() => gw.sends.some((s) => s.method === 'prompt.submit'), 'the turn to submit');
  assert.equal(hub.listeners.length, 1, 'the prompt listener registered for the runtime session');
  assert.equal(hub.listeners[0].sid, 'rt-1');
  // The verified message.delta → message.complete flow, chunk by chunk.
  gw.emit('event', 'message.delta', { text: 'Hello' }, 'rt-1');
  gw.emit('event', 'message.delta', { text: ' there' }, 'rt-1');
  gw.emit('event', 'message.delta', { text: ' world' }, 'rt-1');
  await waitForFrames(state, (fs) => fs.filter((f) => f.t === 'delta').length === 3, '3 deltas');
  gw.emit('event', 'message.complete', { text: 'Hello there world' }, 'rt-1');
  await waitForFrames(state, (fs) => fs.some((f) => f.t === 'done'), 'the done frame');
  await waitUntil(() => state.streamEnded, 'the stream to end');
  const frames = dataFrames(state);
  assert.deepEqual(
    frames,
    [
      { t: 'start' },
      { t: 'delta', text: 'Hello' },
      { t: 'delta', text: ' there' },
      { t: 'delta', text: ' world' },
      { t: 'done', reply: 'Hello there world', sessionId: 'sess-1' },
    ],
    'start → the three deltas in order → done with the full reply and the stored session id',
  );
  const terminals = frames.filter((f) => f.t === 'done' || f.t === 'error');
  assert.equal(terminals.length, 1, 'exactly one terminal frame');
  assert.equal(hub.listeners.length, 0, 'the listener is removed when the turn settles');
  await lan.close();
}

// ---------- 3a. CLI fallback: the adapter seam streams through onDelta ----------
{
  const seen = [];
  const fakeAdapter = {
    chat: async (msg, opts) => {
      seen.push({ msg, gateway: opts.gateway ?? null });
      opts.onDelta?.('chunk-1 ');
      opts.onDelta?.('chunk-2');
      return { reply: 'chunk-1 chunk-2', sessionId: 'sess-cli' };
    },
  };
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    agents: { adapters: { hermes: fakeAdapter } },
    // No getGateway: the route passes gateway null and the adapter takes the CLI path.
  });
  await lan.ready;
  const state = await openStream(lan.address().port, { text: 'hello', profile: 'edith' });
  await waitForFrames(state, (fs) => fs.some((f) => f.t === 'done'), 'the done frame');
  await waitUntil(() => state.streamEnded, 'the stream to end');
  assert.deepEqual(dataFrames(state), [
    { t: 'start' },
    { t: 'delta', text: 'chunk-1 ' },
    { t: 'delta', text: 'chunk-2' },
    { t: 'done', reply: 'chunk-1 chunk-2', sessionId: 'sess-cli' },
  ]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].msg.text, 'hello');
  assert.equal(seen[0].msg.profile, 'edith');
  assert.equal(
    seen[0].gateway,
    null,
    'without getGateway the route hands the adapter a null gateway',
  );
  await lan.close();
}

// ---------- 3b. execMode 'phone' stays on the CLI path even with a gateway present ----------
{
  // The gateway rejects every send, so if the phone turn ever rode the gateway path the test
  // would surface an internal error instead of the CLI's typed failure — the assertion below
  // proves the CLI path. VOICEASSISTANTS_HERMES_BIN points at this Node binary: the CLI spawn
  // starts, the "hermes chat" args make Node exit non-zero, and chatStream raises its typed
  // HermesCliError. Fully offline: no Hermes binary, no gateway RPC.
  const gw = new MockGateway();
  const lan = startLanServer({
    hermes: { env: { VOICEASSISTANTS_HERMES_BIN: process.execPath }, run: async () => '' },
    getGateway: () => gw,
  });
  await lan.ready;
  const state = await openStream(lan.address().port, { text: 'hi', execMode: 'phone' });
  await waitForFrames(state, (fs) => fs.some((f) => f.t === 'error'), 'the error frame');
  await waitUntil(() => state.streamEnded, 'the stream to end');
  const frames = dataFrames(state);
  const error = frames.find((f) => f.t === 'error');
  assert.equal(error.code, 'hermes_failed', 'the CLI path ran and its typed error rode the stream');
  assert.equal(gw.sends.length, 0, 'the phone turn never touched the gateway');
  assert.equal(frames.filter((f) => f.t === 'done').length, 0, 'no done frame after the error');
  await lan.close();
}

// ---------- 4. error mapping: typed mid-turn codes, plain JSON pre-stream ----------
{
  const failingAdapter = {
    chat: async (_msg, opts) => {
      opts.onDelta?.('partial ');
      throw new HermesCliError('hermes_missing', 'hermes CLI not found');
    },
  };
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    agents: { adapters: { hermes: failingAdapter } },
  });
  await lan.ready;
  const port = lan.address().port;
  {
    // A HermesCliError mid-turn: the deltas that landed stay, the terminal is the error frame
    // with its typed code (the one-shot route's 502-class code preserved), and no done follows.
    const state = await openStream(port, { text: 'hi' });
    await waitForFrames(state, (fs) => fs.some((f) => f.t === 'error'), 'the error frame');
    await waitUntil(() => state.streamEnded, 'the stream to end');
    assert.deepEqual(dataFrames(state), [
      { t: 'start' },
      { t: 'delta', text: 'partial ' },
      { t: 'error', code: 'hermes_missing', message: 'hermes CLI not found' },
    ]);
  }
  {
    // Pre-stream validation failures are plain JSON in the {error:{code}} shape, NOT NDJSON.
    let res = await fetch(`http://127.0.0.1:${port}/api/hermes/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    });
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal((await res.json()).error.code, 'bad_request');
    res = await fetch(`http://127.0.0.1:${port}/api/hermes/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');
    res = await fetch(`http://127.0.0.1:${port}/api/hermes/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(res.status, 413);
    assert.equal((await res.json()).error.code, 'payload_too_large');
  }
  await lan.close();
}

// ---------- 5. serialization: two concurrent streams run one turn at a time ----------
{
  let active = 0;
  let maxActive = 0;
  const slowAdapter = {
    chat: async (_msg, opts) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(30);
      active -= 1;
      opts.onDelta?.('pong');
      return { reply: 'pong', sessionId: 'sess-1' };
    },
  };
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    agents: { adapters: { hermes: slowAdapter } },
  });
  await lan.ready;
  const port = lan.address().port;
  const [s1, s2] = await Promise.all([
    openStream(port, { text: 'one' }),
    openStream(port, { text: 'two' }),
  ]);
  await waitUntil(() => s1.streamEnded && s2.streamEnded, 'both streams to end');
  assert.equal(maxActive, 1, 'two concurrent stream turns never run the agent at the same time');
  for (const s of [s1, s2]) {
    const done = dataFrames(s).find((f) => f.t === 'done');
    assert.ok(done, 'every stream still gets its terminal frame');
    assert.equal(done.reply, 'pong');
  }
  await lan.close();
}

// ---------- 6. the allowlist: the gate widened for the new writes only ----------
{
  const lan = startLanServer({
    token: 'a'.repeat(32),
    hermes: { env: {}, run: async () => '' },
    isLoopback: () => false,
  });
  await lan.ready;
  const port = lan.address().port;
  {
    // A POST outside the allowlist is still a 405 — with preflight headers or without.
    let res = await fetch(`http://127.0.0.1:${port}/api/hermes/profiles`, {
      method: 'POST',
      headers: {
        origin: 'tauri://localhost',
        'access-control-request-method': 'POST',
        authorization: '***' + 'a'.repeat(32),
      },
    });
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');
    res = await fetch(`http://127.0.0.1:${port}/api/hermes/profiles`, { method: 'POST' });
    assert.equal(res.status, 405, 'and without any preflight headers either');
    await res.text();
  }
  {
    // The OPTIONS preflight stays above the gate: 204 with the existing CORS header set.
    const res = await fetch(`http://127.0.0.1:${port}/api/hermes/chat/stream`, {
      method: 'OPTIONS',
      headers: {
        origin: 'tauri://localhost',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('access-control-allow-methods'), 'GET, HEAD, POST, OPTIONS');
    assert.equal(res.headers.get('access-control-max-age'), '600');
    assert.equal(await res.text(), '');
  }
  {
    // Method discipline on the stream route: a GET (token in hand, past the gate) is a 405 —
    // the write stays POST-only.
    const res = await fetch(`http://127.0.0.1:${port}/api/hermes/chat/stream`, {
      headers: { authorization: `Bearer ${'a'.repeat(32)}` },
    });
    assert.equal(res.status, 405);
    await res.text();
  }
  await lan.close();
}

// ---------- 7. the frame writer: 256 KB coalescing without changing text order ----------
{
  // Under the limit, frames go out one by one — three deltas stay three frames (§2.1).
  const written = [];
  let ended = 0;
  const plain = createFrameWriter({
    limit: 100,
    write: (frame) => {
      written.push(frame);
      return true;
    },
    end: () => {
      ended += 1;
    },
  });
  plain.enqueue({ t: 'delta', text: 'a' });
  plain.enqueue({ t: 'delta', text: 'b' });
  plain.enqueue({ t: 'delta', text: 'c' });
  assert.deepEqual(written, [
    { t: 'delta', text: 'a' },
    { t: 'delta', text: 'b' },
    { t: 'delta', text: 'c' },
  ]);
  plain.close();
  assert.equal(ended, 1, 'close() ends the response once the queue drains');

  // A full kernel buffer (write() === false) pauses; the drain callback resumes. Past the byte
  // limit the resumed flush coalesces the queued delta run into ONE frame — in arrival order.
  const coalesced = [];
  let resume = null;
  const backpressured = createFrameWriter({
    write: (frame) => {
      coalesced.push(frame);
      return false; // the kernel buffer is always full
    },
    end: () => {},
    onPause: (fn) => {
      resume = fn;
    },
  });
  const deltas = [];
  for (let i = 0; i < 600; i += 1) {
    const text = `d${i}:` + 'x'.repeat(500);
    deltas.push({ t: 'delta', text });
    backpressured.enqueue({ t: 'delta', text });
  }
  // The first delta went out before the pause; the drain flush merges the rest, order intact.
  assert.equal(coalesced.length, 1);
  assert.equal(coalesced[0].text, deltas[0].text);
  resume(); // the kernel drained: the 599 queued deltas coalesce into one frame
  assert.equal(coalesced.length, 2);
  assert.equal(coalesced[1].t, 'delta');
  assert.equal(
    coalesced[1].text,
    deltas
      .slice(1)
      .map((d) => d.text)
      .join(''),
  );

  // Terminal frames always flush past the limit, so the stream can always end.
  const endedFrames = [];
  let ended2 = 0;
  let resume2 = null;
  const small = createFrameWriter({
    limit: 100,
    write: (frame) => {
      endedFrames.push(frame);
      return false;
    },
    end: () => {
      ended2 += 1;
    },
    onPause: (fn) => {
      resume2 = fn;
    },
  });
  small.enqueue({ t: 'delta', text: 'a'.repeat(80) });
  small.enqueue({ t: 'delta', text: 'b'.repeat(80) });
  small.enqueue({ t: 'done', reply: 'x', sessionId: null });
  small.close();
  // Each drain resumes one paused write; the last pump finds the queue empty and ends the response.
  for (let i = 0; i < 10 && (endedFrames.length < 3 || ended2 < 1); i += 1) resume2();
  assert.equal(endedFrames.length, 3);
  assert.equal(endedFrames[2].t, 'done', 'the terminal frame rides out past the byte limit');
  assert.equal(ended2, 1, 'the response ends after the queue drains');

  // dispose() abandons the stream: no end call, no further writes (the client is gone).
  const abandoned = createFrameWriter({
    limit: 100,
    write: () => true,
    end: () => assert.fail('a disposed stream must never end the response'),
  });
  abandoned.enqueue({ t: 'start' });
  abandoned.dispose();
  abandoned.enqueue({ t: 'delta', text: 'ignored' });
  abandoned.close();
}

console.log('lanstream tests: passed');
