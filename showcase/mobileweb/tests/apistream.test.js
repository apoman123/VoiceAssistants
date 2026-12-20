// Tests for the chatStream wire transport in lib/api.js — fake fetch with
// ReadableStream bodies, no network, no DOM (spec §9 item 24): frame callback
// order, auth header, non-200 JSON error normalization, abort handling, and the
// no-stream degrade to the one-shot helper. Pure stream logic lives in
// tests/stream.test.js.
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

const encoder = new TextEncoder();

/** A 200 NDJSON stream response built from text chunks (each enqueue = one read). */
function streamRes(
  chunks,
  { status = 200, contentType = 'application/x-ndjson; charset=utf-8' } = {},
) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    body,
    text: async () => chunks.join(''),
  };
}

/** A stream that emits one chunk then stalls forever (read() stays pending). */
function stalledRes(firstChunk) {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(firstChunk));
      // Never closes: the liveness budget is the only way out.
    },
  });
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/x-ndjson' },
    body,
    text: async () => firstChunk,
  };
}

/** A plain JSON response (non-stream) for one-shot/degrade and error cases. */
function plainRes(status, body, { contentType = 'application/json' } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    body: null, // no response-body reader: the degrade path's trigger
    text: async () => text,
  };
}

/** A response whose body exposes a hand-rolled reader (abort/error injection). */
function readerRes(makeReader) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/x-ndjson' },
    body: { getReader: makeReader },
    text: async () => '',
  };
}

const abortErr = () => {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
};

// ── Request shape & auth ──────────────────────────────────────────────

test('chatStream POSTs the chat body to /hermes/chat/stream with the Bearer header', async () => {
  const fx = fixtureFetch(streamRes([]));
  const { api } = makeApi(fx);
  await api.chatStream({ text: 'hi', profile: 'work', sessionId: 's-1', execMode: 'phone' });
  assert.equal(fx.calls.length, 1);
  const call = fx.calls[0];
  assert.equal(call.url, 'http://desktop.local/api/hermes/chat/stream');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer tok-123');
  assert.equal(call.init.headers['Content-Type'], 'application/json');
  assert.equal(call.init.headers.Accept, 'application/x-ndjson');
  assert.deepEqual(JSON.parse(call.init.body), {
    text: 'hi',
    profile: 'work',
    sessionId: 's-1',
    execMode: 'phone',
  });
});

test('undefined chat body fields are dropped from the wire body', async () => {
  const fx = fixtureFetch(streamRes([]));
  const { api } = makeApi(fx);
  await api.chatStream({ text: 'hi' });
  assert.equal(fx.calls[0].init.body, '{"text":"hi"}');
});

test('no token in storage means no Authorization header', async () => {
  const fx = fixtureFetch(streamRes([]));
  const { api } = makeApi(fx, null);
  await api.chatStream({ text: 'hi' });
  assert.equal(fx.calls[0].init.headers.Authorization, undefined);
});

// ── Frame callback order (chunk-boundary splits included) ─────────────

test('onFrame receives every frame in arrival order; state accumulates the deltas', async () => {
  const fx = fixtureFetch(
    streamRes([
      '{"t":"start"}\n{"t":"del', // one line split across two chunks
      'ta","text":"lo"}\n{"t":"ping"}\n{"t":"done","reply":"Hello","sessionId":"s-1"}\n',
    ]),
  );
  const { api } = makeApi(fx);
  const seen = [];
  const state = await api.chatStream({ text: 'hi' }, { onFrame: (f) => seen.push(f) });
  assert.deepEqual(
    seen.map((f) => f.t),
    ['start', 'delta', 'ping', 'done'],
  );
  assert.equal(seen[1].text, 'lo');
  assert.equal(state.text, 'lo');
  assert.equal(state.terminal.t, 'done');
  assert.equal(state.terminal.reply, 'Hello');
  assert.equal(state.dead, false);
});

test('frames after the terminal frame are never handed to onFrame (§2.1)', async () => {
  const fx = fixtureFetch(
    streamRes(['{"t":"done","reply":"r","sessionId":null}\n{"t":"delta","text":"late"}\n']),
  );
  const { api } = makeApi(fx);
  const seen = [];
  const state = await api.chatStream({ text: 'hi' }, { onFrame: (f) => seen.push(f) });
  assert.deepEqual(
    seen.map((f) => f.t),
    ['done'],
  );
  assert.equal(state.text, ''); // the late delta never landed
});

// ── Honest outcomes: dead stream & mid-stream failure ─────────────────

test('a stream that ends without a terminal frame resolves dead, keeping the text', async () => {
  const fx = fixtureFetch(streamRes(['{"t":"start"}\n{"t":"delta","text":"partial"}\n']));
  const { api } = makeApi(fx);
  const state = await api.chatStream({ text: 'hi' });
  assert.equal(state.dead, true);
  assert.equal(state.terminal, null);
  assert.equal(state.text, 'partial');
});

test('a mid-stream reader failure without a terminal frame resolves dead (not a rejection)', async () => {
  let reads = 0;
  const fx = fixtureFetch(
    readerRes(() => ({
      read: async () => {
        reads += 1;
        if (reads === 1) {
          return { done: false, value: encoder.encode('{"t":"delta","text":"half"}\n') };
        }
        throw new Error('connection reset');
      },
      cancel: async () => {},
    })),
  );
  const { api } = makeApi(fx);
  const state = await api.chatStream({ text: 'hi' });
  assert.equal(state.dead, true);
  assert.equal(state.text, 'half');
  assert.equal(state.terminal, null);
});

test('the liveness budget cancels a stalled stream and resolves dead', async () => {
  const fx = fixtureFetch(stalledRes('{"t":"start"}\n'));
  const { api } = makeApi(fx);
  const seen = [];
  const state = await api.chatStream(
    { text: 'hi' },
    { onFrame: (f) => seen.push(f), deadMs: 30 }, // a test-sized budget, same rule
  );
  assert.equal(state.dead, true);
  assert.equal(state.terminal, null);
  assert.deepEqual(
    seen.map((f) => f.t),
    ['start'], // the chunk before the stall still arrived
  );
});

// ── Error normalization ({ code, message, status }) ───────────────────

test('a non-200 JSON error normalizes through the shared contract', async () => {
  const fx = fixtureFetch(
    plainRes(503, { error: { code: 'gateway_unavailable', message: 'Gateway is not connected.' } }),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.chatStream({ text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'gateway_unavailable');
      assert.equal(err.message, 'Gateway is not connected.');
      assert.equal(err.status, 503);
      return true;
    },
  );
});

test('a non-200 without usable JSON falls back to http_<status>', async () => {
  const fx = fixtureFetch(plainRes(500, '<html>boom</html>', { contentType: 'text/html' }));
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.chatStream({ text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'http_500');
      assert.equal(err.status, 500);
      return true;
    },
  );
});

test('a 200 that is not NDJSON is off-contract: JSON error passes through, else bad_response', async () => {
  const withError = fixtureFetch(
    plainRes(200, { error: { code: 'internal', message: 'nope' } }, { contentType: 'text/html' }),
  );
  const apiA = makeApi(withError).api;
  await assert.rejects(
    () => apiA.chatStream({ text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'internal');
      return true;
    },
  );
  const html = fixtureFetch(plainRes(200, '<html>proxy page</html>', { contentType: 'text/html' }));
  const apiB = makeApi(html).api;
  await assert.rejects(
    () => apiB.chatStream({ text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'bad_response');
      assert.equal(err.status, 200);
      return true;
    },
  );
});

test('a fetch rejection that is not an abort is the network error', async () => {
  const fx = fixtureFetch(new TypeError('fetch failed'));
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.chatStream({ text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'network');
      assert.equal(err.status, 0);
      return true;
    },
  );
});

// ── Abort handling ────────────────────────────────────────────────────

test('an already-aborted signal rejects as aborted without touching fetch', async () => {
  const fx = fixtureFetch(streamRes([]));
  const { api } = makeApi(fx);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => api.chatStream({ text: 'hi' }, { signal: controller.signal }),
    (err) => {
      assert.equal(err.code, 'aborted');
      assert.equal(err.name, 'AbortError');
      return true;
    },
  );
  assert.equal(fx.calls.length, 0);
});

test('fetch itself throwing AbortError normalizes to aborted', async () => {
  const fx = fixtureFetch(abortErr());
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.chatStream({ text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'aborted');
      return true;
    },
  );
});

test('an AbortError mid-stream normalizes to aborted', async () => {
  const fx = fixtureFetch(
    readerRes(() => ({
      read: async () => {
        throw abortErr();
      },
      cancel: async () => {},
    })),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.chatStream({ text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'aborted');
      return true;
    },
  );
});

// ── Degrade path (§3.4): no response-body reader ──────────────────────

test('without a stream body chatStream degrades to the one-shot route and synthesizes frames', async () => {
  const fx = fixtureFetch(
    // The stream route answers with its contract headers, but this webview has
    // no response-body reader — the degrade trigger is the missing body, not
    // the content type.
    plainRes(
      200,
      { ok: true, reply: 'pong', sessionId: 's-9' },
      { contentType: 'application/x-ndjson' },
    ),
    plainRes(200, { reply: 'pong', sessionId: 's-9' }), // the one-shot /hermes/chat answers
  );
  const { api } = makeApi(fx);
  const seen = [];
  const state = await api.chatStream({ text: 'hi' }, { onFrame: (f) => seen.push(f) });
  assert.equal(fx.calls.length, 2);
  assert.equal(fx.calls[1].url, 'http://desktop.local/api/hermes/chat');
  assert.equal(fx.calls[1].init.method, 'POST');
  assert.equal(fx.calls[1].init.headers.Authorization, 'Bearer tok-123');
  assert.deepEqual(
    seen.map((f) => f.t),
    ['start', 'done'], // synthesized locally: the view keeps one path
  );
  assert.equal(state.terminal.reply, 'pong');
  assert.equal(state.terminal.sessionId, 's-9');
  assert.equal(state.dead, false);
});

test('a body without getReader (odd webview) takes the same degrade path', async () => {
  const fx = fixtureFetch(
    {
      ok: true,
      status: 200,
      headers: { get: () => 'application/x-ndjson' },
      body: {},
      text: async () => '',
    },
    plainRes(200, { reply: 'r', sessionId: null }),
  );
  const { api } = makeApi(fx);
  const state = await api.chatStream({ text: 'hi' });
  assert.equal(fx.calls.length, 2);
  assert.equal(state.terminal.t, 'done');
  assert.equal(state.terminal.reply, 'r');
});

test('a failing one-shot degrade normalizes like request()', async () => {
  const fx = fixtureFetch(
    plainRes(200, null, { contentType: 'application/x-ndjson' }), // stream route answers without a body
    plainRes(503, { error: { code: 'gateway_unavailable', message: 'Down.' } }),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.chatStream({ text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'gateway_unavailable');
      assert.equal(err.status, 503);
      return true;
    },
  );
});
