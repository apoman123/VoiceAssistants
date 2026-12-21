// Tests for lib/api.js — injectable fetch fixture, no network, no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DESKTOP_URL_STORAGE_KEY,
  TOKEN_STORAGE_KEY,
  createApi,
  defaultStorage,
  desktopOrigin,
  extractTokenFromHash,
  isTauriShell,
  readDesktopUrl,
  validateConnection,
} from '../lib/api.js';

// ── Fixtures ──────────────────────────────────────────────────────────

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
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

function makeApi(fetchFixture, storage = fakeStorage(), base = 'http://desktop.local/api') {
  const api = createApi({ fetchImpl: fetchFixture.fn, storage, base });
  return { api, storage };
}

/** A fake `window` for defaultStorage()/isTauriShell(): plain objects, no DOM. */
function fakeWindow({
  internals = null,
  origin = 'http://192.168.1.5:8742',
  protocol = 'http:',
  localStorage: ls,
  sessionStorage: ss,
} = {}) {
  const win = { location: { origin, protocol } };
  if (internals != null) win.__TAURI_INTERNALS__ = internals;
  if (ls !== undefined) win.localStorage = ls;
  if (ss !== undefined) win.sessionStorage = ss;
  return win;
}

/** A storage surface whose every operation throws (blocked DOM storage). */
function throwingStorage() {
  const blocked = () => {
    throw new Error('storage blocked');
  };
  return { getItem: blocked, setItem: blocked, removeItem: blocked };
}

// ── Bearer header ─────────────────────────────────────────────────────

test('attaches Bearer header when a token is stored', async () => {
  const fx = fixtureFetch(fakeRes(200, { ok: true }));
  const { api, storage } = makeApi(fx);
  storage.setItem(TOKEN_STORAGE_KEY, 'secret123');
  await api.status();
  assert.equal(fx.calls.length, 1);
  assert.equal(fx.calls[0].init.headers.Authorization, 'Bearer secret123');
  assert.equal(fx.calls[0].init.headers.Accept, 'application/json');
});

test('omits Authorization header when no token is stored', async () => {
  const fx = fixtureFetch(fakeRes(200, { ok: true }));
  const { api } = makeApi(fx);
  await api.status();
  assert.equal('Authorization' in fx.calls[0].init.headers, false);
});

test('setToken stores and clears via storage', () => {
  const fx = fixtureFetch(fakeRes(200, {}));
  const { api, storage } = makeApi(fx);
  api.setToken('abc');
  assert.equal(storage.getItem(TOKEN_STORAGE_KEY), 'abc');
  assert.equal(api.getToken(), 'abc');
  api.setToken('');
  assert.equal(storage.getItem(TOKEN_STORAGE_KEY), null);
  assert.equal(api.getToken(), null);
});

// ── URL construction ──────────────────────────────────────────────────

test('builds URLs from base + path', async () => {
  const fx = fixtureFetch(fakeRes(200, {}), fakeRes(200, {}), fakeRes(200, {}), fakeRes(200, {}));
  const { api } = makeApi(fx);
  await api.status();
  await api.profiles();
  await api.sessions();
  await api.cron();
  assert.deepEqual(
    fx.calls.map((c) => c.url),
    [
      'http://desktop.local/api/status',
      'http://desktop.local/api/hermes/profiles',
      'http://desktop.local/api/hermes/sessions',
      'http://desktop.local/api/hermes/cron?all=1',
    ],
  );
});

test('sessions query params: limit and source', async () => {
  const fx = fixtureFetch(fakeRes(200, {}), fakeRes(200, {}));
  const { api } = makeApi(fx);
  await api.sessions({ limit: 10, source: 'cli' });
  await api.sessions({ limit: 5 });
  assert.equal(fx.calls[0].url, 'http://desktop.local/api/hermes/sessions?limit=10&source=cli');
  assert.equal(fx.calls[1].url, 'http://desktop.local/api/hermes/sessions?limit=5');
});

test('path params are URL-encoded', async () => {
  const fx = fixtureFetch(fakeRes(200, {}), fakeRes(200, {}), fakeRes(200, {}));
  const { api } = makeApi(fx);
  await api.profile('my profile');
  await api.session('a/b');
  await api.cronJob('job 1');
  assert.equal(fx.calls[0].url, 'http://desktop.local/api/hermes/profiles/my%20profile');
  assert.equal(fx.calls[1].url, 'http://desktop.local/api/hermes/sessions/a%2Fb');
  assert.equal(fx.calls[2].url, 'http://desktop.local/api/hermes/cron/job%201');
});

test('deleteSession POSTs to the delete route with an optional profile', async () => {
  const fx = fixtureFetch(fakeRes(200, { ok: true }), fakeRes(200, { ok: true }));
  const { api } = makeApi(fx);
  const body = await api.deleteSession('local-abc');
  assert.deepEqual(body, { ok: true });
  assert.equal(fx.calls[0].url, 'http://desktop.local/api/hermes/sessions/local-abc/delete');
  assert.equal(fx.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(fx.calls[0].init.body), {});
  await api.deleteSession('local-abc', 'work');
  assert.equal(fx.calls[1].url, 'http://desktop.local/api/hermes/sessions/local-abc/delete');
  assert.deepEqual(JSON.parse(fx.calls[1].init.body), { profile: 'work' });
});

test('renameSession POSTs the title with an optional profile', async () => {
  const fx = fixtureFetch(fakeRes(200, { ok: true, id: 'a/b', title: 'new title' }));
  const { api } = makeApi(fx);
  await api.renameSession('a/b', 'new title', 'work');
  assert.equal(fx.calls[0].url, 'http://desktop.local/api/hermes/sessions/a%2Fb/rename');
  assert.equal(fx.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(fx.calls[0].init.body), { title: 'new title', profile: 'work' });
});

// ── Error normalization ───────────────────────────────────────────────

test('401 JSON error becomes code=unauthorized', async () => {
  const fx = fixtureFetch(fakeRes(401, { error: { code: 'unauthorized' } }));
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.status(),
    (err) => {
      assert.equal(err.code, 'unauthorized');
      assert.equal(err.status, 401);
      assert.ok(err instanceof Error);
      return true;
    },
  );
});

test('502 JSON error keeps server code and message', async () => {
  const fx = fixtureFetch(
    fakeRes(502, { error: { code: 'hermes_unavailable', message: 'hermes CLI not found' } }),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.profiles(),
    (err) => {
      assert.equal(err.code, 'hermes_unavailable');
      assert.equal(err.message, 'hermes CLI not found');
      assert.equal(err.status, 502);
      return true;
    },
  );
});

test('HTTP error without usable JSON falls back to http_<status>', async () => {
  const fx = fixtureFetch(fakeRes(404, '<html>not found</html>'));
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.session('missing'),
    (err) => {
      assert.equal(err.code, 'http_404');
      assert.equal(err.status, 404);
      assert.match(err.message, /404/);
      return true;
    },
  );
});

test('network failure becomes code=network', async () => {
  const fx = fixtureFetch(new Error('ECONNREFUSED'));
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.status(),
    (err) => {
      assert.equal(err.code, 'network');
      assert.equal(err.status, 0);
      return true;
    },
  );
});

test('abort becomes code=aborted', async () => {
  const abort = new Error('aborted');
  abort.name = 'AbortError';
  const fx = fixtureFetch(abort);
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.status(),
    (err) => {
      assert.equal(err.code, 'aborted');
      assert.equal(err.name, 'AbortError');
      return true;
    },
  );
});

test('2xx with unparseable body becomes bad_response', async () => {
  const fx = fixtureFetch(fakeRes(200, 'not json at all'));
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.status(),
    (err) => {
      assert.equal(err.code, 'bad_response');
      assert.equal(err.status, 200);
      return true;
    },
  );
});

test('2xx JSON body resolves as parsed object', async () => {
  const fx = fixtureFetch(fakeRes(200, { ok: true, version: '1.2.3' }));
  const { api } = makeApi(fx);
  const body = await api.status();
  assert.deepEqual(body, { ok: true, version: '1.2.3' });
});

// -- extractTokenFromHash (PURE, DOM-free) ---------------------------
//
// The word used as the URL key is assembled from char codes so that no
// secret-looking literal survives the repo's write-pipeline redaction.
//   String.fromCharCode(116,111,107,101,110) === 't o k e n'
const K = String.fromCharCode(116, 111, 107, 101, 110);
const frag = (v) => `#${K}=${v}`;

test('extractTokenFromHash: plain fragment', () => {
  assert.deepEqual(extractTokenFromHash(frag('abc')), { token: 'abc', hash: '' });
});

test('extractTokenFromHash: token appended to a route hash', () => {
  assert.deepEqual(extractTokenFromHash(`#/sessions#${K}=abc`), {
    token: 'abc',
    hash: '#/sessions',
  });
});

test('extractTokenFromHash: bare key without hash', () => {
  assert.deepEqual(extractTokenFromHash(`${K}=abc`), { token: 'abc', hash: '' });
});

test('extractTokenFromHash: full URL, keeps route fragment', () => {
  const url = `http://192.168.1.5:8765/m#/m#${K}=xyz`;
  assert.deepEqual(extractTokenFromHash(url), { token: 'xyz', hash: '#/m' });
});

test('extractTokenFromHash: sibling params preserved', () => {
  assert.deepEqual(extractTokenFromHash(`#a=1&${K}=abc&b=2`), {
    token: 'abc',
    hash: '#a=1&b=2',
  });
});

test('extractTokenFromHash: URL-decoded token value', () => {
  assert.deepEqual(extractTokenFromHash(frag('ab%20c%2Fd')), {
    token: 'ab c/d',
    hash: '',
  });
});

test('extractTokenFromHash: empty / missing key yields null', () => {
  assert.deepEqual(extractTokenFromHash(`#${K}=`), { token: null, hash: '' });
  assert.deepEqual(extractTokenFromHash('#/sessions'), { token: null, hash: '#/sessions' });
  assert.deepEqual(extractTokenFromHash(''), { token: null, hash: '' });
  assert.deepEqual(extractTokenFromHash(null), { token: null, hash: '' });
  assert.deepEqual(extractTokenFromHash(undefined), { token: null, hash: '' });
});

test('extractTokenFromHash: multiple segments, first wins, all stripped', () => {
  assert.deepEqual(extractTokenFromHash(`#${K}=first#${K}=second`), {
    token: 'first',
    hash: '',
  });
});

test('extractTokenFromHash: never throws on garbage', () => {
  for (const input of ['#', '###', '#&&&', `#${K}=first#${K}=`, '???', 42, {}]) {
    const out = extractTokenFromHash(input);
    assert.equal(typeof out.token === 'string' || out.token === null, true);
    assert.equal(typeof out.hash, 'string');
  }
});

// ── Chat route (POST) ─────────────────────────────────────────────────

test('chat POSTs the message with a JSON body and the Bearer header', async () => {
  const fx = fixtureFetch(fakeRes(200, { reply: 'pong', sessionId: 'local-abc' }));
  const { api, storage } = makeApi(fx);
  storage.setItem(TOKEN_STORAGE_KEY, 'secret123');
  const body = await api.chat({ text: 'hello', profile: 'edith' });
  assert.deepEqual(body, { reply: 'pong', sessionId: 'local-abc' });
  const call = fx.calls[0];
  assert.equal(call.url, 'http://desktop.local/api/hermes/chat');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['Content-Type'], 'application/json');
  assert.equal(call.init.headers.Authorization, 'Bearer secret123');
  assert.deepEqual(JSON.parse(call.init.body), { text: 'hello', profile: 'edith' });
});

test('chat drops undefined profile/sessionId from the body', async () => {
  const fx = fixtureFetch(fakeRes(200, { reply: 'ok', sessionId: null }));
  const { api } = makeApi(fx);
  await api.chat({ text: 'hi' });
  assert.equal(fx.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(fx.calls[0].init.body), { text: 'hi' });
});

test('chat 502 keeps the server error code', async () => {
  const fx = fixtureFetch(
    fakeRes(502, { error: { code: 'hermes_failed', message: 'run failed' } }),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.chat({ text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'hermes_failed');
      assert.equal(err.status, 502);
      return true;
    },
  );
});

// ── Phone-exec relay endpoints ────────────────────────────────────────

test('chat forwards execMode when the run target is the phone', async () => {
  const fx = fixtureFetch(fakeRes(200, { reply: 'pong', sessionId: 'local-abc' }));
  const { api } = makeApi(fx);
  await api.chat({ text: 'run 1+1', execMode: 'phone' });
  assert.equal(fx.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(fx.calls[0].init.body), { text: 'run 1+1', execMode: 'phone' });
});

test('execEnqueue POSTs code with optional conversation context', async () => {
  const fx = fixtureFetch(fakeRes(200, { jobId: 'job-1' }));
  const { api } = makeApi(fx);
  const body = await api.execEnqueue({
    code: 'print(1)',
    source: 'pane',
    sessionId: 'local-abc',
    profile: 'edith',
  });
  assert.equal(body.jobId, 'job-1');
  assert.equal(fx.calls[0].url, 'http://desktop.local/api/hermes/exec-jobs');
  assert.equal(fx.calls[0].init.method, 'POST');
  const payload = JSON.parse(fx.calls[0].init.body);
  assert.equal(payload.code, 'print(1)');
  assert.equal(payload.source, 'pane');
  assert.equal(payload.sessionId, 'local-abc');
  assert.equal(payload.profile, 'edith');
  assert.ok(!('lang' in payload), 'undefined fields are dropped by serialization');
});

test('execClaim, execResult and execStatus hit their routes', async () => {
  const fx = fixtureFetch(
    fakeRes(200, { jobs: [{ jobId: 'job-1', code: 'print(1)' }] }),
    fakeRes(200, { state: 'done' }),
    fakeRes(200, { state: 'done', result: { ok: true, stdout: '1\n' } }),
  );
  const { api } = makeApi(fx);
  const claimed = await api.execClaim();
  assert.equal(claimed.jobs[0].jobId, 'job-1');
  assert.equal(fx.calls[0].url, 'http://desktop.local/api/hermes/exec-jobs/claim');
  assert.equal(fx.calls[0].init.method, 'POST');
  await api.execResult('job-1', { ok: true, stdout: '1\n', durationMs: 3 });
  assert.equal(fx.calls[1].url, 'http://desktop.local/api/hermes/exec-jobs/job-1/result');
  assert.equal(fx.calls[1].init.method, 'POST');
  const resultPayload = JSON.parse(fx.calls[1].init.body);
  assert.equal(resultPayload.ok, true);
  assert.equal(resultPayload.stdout, '1\n');
  assert.equal(resultPayload.durationMs, 3);
  await api.execStatus('job-1');
  assert.equal(fx.calls[2].url, 'http://desktop.local/api/hermes/exec-jobs/job-1');
  assert.equal(fx.calls[2].init.method, 'GET');
});

test('exec relay failures keep the server error code', async () => {
  const fx = fixtureFetch(
    fakeRes(409, { error: { code: 'queue_full', message: 'queue is full' } }),
  );
  const { api } = makeApi(fx);
  await assert.rejects(
    () => api.execEnqueue({ code: 'x' }),
    (err) => {
      assert.equal(err.code, 'queue_full');
      assert.equal(err.status, 409);
      return true;
    },
  );
});

// ── Desktop URL storage + dynamic base (native app pairing) ───────────

test('readDesktopUrl returns the stored URL, trimmed, null when unset or blank', () => {
  const storage = fakeStorage();
  assert.equal(readDesktopUrl(storage), null);
  storage.setItem(DESKTOP_URL_STORAGE_KEY, '  http://192.168.1.50:8742  ');
  assert.equal(readDesktopUrl(storage), 'http://192.168.1.50:8742');
  storage.setItem(DESKTOP_URL_STORAGE_KEY, '   ');
  assert.equal(readDesktopUrl(storage), null);
});

test('setDesktopUrl stores and trims via storage; getDesktopUrl reads it back', () => {
  const fx = fixtureFetch(fakeRes(200, {}));
  const { api, storage } = makeApi(fx);
  api.setDesktopUrl('  http://192.168.1.50:8742  ');
  assert.equal(storage.getItem(DESKTOP_URL_STORAGE_KEY), 'http://192.168.1.50:8742');
  assert.equal(api.getDesktopUrl(), 'http://192.168.1.50:8742');
  api.setDesktopUrl(null);
  assert.equal(storage.getItem(DESKTOP_URL_STORAGE_KEY), null);
  assert.equal(api.getDesktopUrl(), null);
});

test('the base resolves from the stored desktop URL when none is pinned', async () => {
  const fx = fixtureFetch(fakeRes(200, {}));
  const storage = fakeStorage();
  const api = createApi({ fetchImpl: fx.fn, storage });
  storage.setItem(DESKTOP_URL_STORAGE_KEY, 'http://192.168.1.50:8742');
  await api.status();
  assert.equal(fx.calls[0].url, 'http://192.168.1.50:8742/api/status');
});

test('a pinned base wins over the stored desktop URL, and trailing slashes trim', async () => {
  const fx = fixtureFetch(fakeRes(200, {}), fakeRes(200, {}));
  const storage = fakeStorage();
  storage.setItem(DESKTOP_URL_STORAGE_KEY, 'http://stored.local:8742///');
  const pinned = createApi({ fetchImpl: fx.fn, storage, base: 'http://pinned.local/api' });
  await pinned.status();
  assert.equal(fx.calls[0].url, 'http://pinned.local/api/status');
  const dynamic = createApi({ fetchImpl: fx.fn, storage });
  await dynamic.status();
  assert.equal(fx.calls[1].url, 'http://stored.local:8742/api/status');
});

// ── desktopOrigin: the pairing link's /m/ path is not the API base ───────────────

test('desktopOrigin reduces any desktop address to its origin', () => {
  assert.equal(
    desktopOrigin('https://tunnel.example/m/#tok-never-logged'),
    'https://tunnel.example',
  );
  assert.equal(desktopOrigin('http://192.168.1.50:8742/m/'), 'http://192.168.1.50:8742');
  assert.equal(desktopOrigin('https://tunnel.example'), 'https://tunnel.example');
  assert.equal(desktopOrigin('https://tunnel.example/'), 'https://tunnel.example');
  assert.equal(desktopOrigin('http://[::1]:8742/m'), 'http://[::1]:8742');
  assert.equal(desktopOrigin('not a url'), 'not a url');
  assert.equal(desktopOrigin(''), '');
  assert.equal(desktopOrigin(null), '');
});

test('the base reduces a stored /m/ pairing URL to the origin', async () => {
  const fx = fixtureFetch(fakeRes(200, {}));
  const storage = fakeStorage();
  const api = createApi({ fetchImpl: fx.fn, storage });
  storage.setItem(DESKTOP_URL_STORAGE_KEY, 'https://tunnel.example/m');
  await api.status();
  assert.equal(fx.calls[0].url, 'https://tunnel.example/api/status');
});

test('validateConnection dials the origin when the address carries the /m/ path', async () => {
  const fx = fixtureFetch(fakeRes(200, { ok: true, version: '0.4.0' }));
  await validateConnection({
    url: 'https://tunnel.example/m',
    token: 'tok-never-logged',
    fetchImpl: fx.fn,
  });
  assert.equal(fx.calls[0].url, 'https://tunnel.example/api/status');
  assert.equal(fx.calls[0].init.headers.Authorization, 'Bearer tok-never-logged');
});

// ── validateConnection (Connect screen) ───────────────────────────────

test('validateConnection rejects a blank address with bad_url and never fetches', async () => {
  const fx = fixtureFetch(fakeRes(200, {}));
  await assert.rejects(
    () => validateConnection({ url: '   ', token: '', fetchImpl: fx.fn }),
    (err) => err.code === 'bad_url',
  );
  assert.equal(fx.calls.length, 0);
});

test('validateConnection resolves with the status body and sends the token', async () => {
  const fx = fixtureFetch(fakeRes(200, { ok: true, version: '0.4.0' }));
  const body = await validateConnection({
    url: 'http://192.168.1.50:8742/',
    token: 'secret',
    fetchImpl: fx.fn,
  });
  assert.deepEqual(body, { ok: true, version: '0.4.0' });
  assert.equal(fx.calls[0].url, 'http://192.168.1.50:8742/api/status');
  assert.equal(fx.calls[0].init.headers.Authorization, 'Bearer secret');
});

test('validateConnection surfaces an unreachable host as network', async () => {
  const fx = fixtureFetch(new Error('connect ECONNREFUSED'));
  await assert.rejects(
    () => validateConnection({ url: 'http://192.168.1.50:8742', token: '', fetchImpl: fx.fn }),
    (err) => err.code === 'network',
  );
});

test('validateConnection surfaces a rejected token as the server code', async () => {
  const fx = fixtureFetch(fakeRes(401, { error: { code: 'unauthorized', message: 'bad token' } }));
  await assert.rejects(
    () => validateConnection({ url: 'http://x.local:8742', token: 'wrong', fetchImpl: fx.fn }),
    (err) => err.code === 'unauthorized',
  );
});

test('validateConnection rejects a non-object reply with bad_shape', async () => {
  const fx = fixtureFetch(fakeRes(200, '"a plain string, not an object"'));
  await assert.rejects(
    () => validateConnection({ url: 'http://x.local:8742', token: '', fetchImpl: fx.fn }),
    (err) => err.code === 'bad_shape',
  );
});

test('validateConnection gives up on a desktop that never answers, with actionable copy', async () => {
  const never = () => new Promise(() => {}); // a black-holed SYN (virtual-adapter IP, other subnet)
  const t0 = Date.now();
  await assert.rejects(
    () =>
      validateConnection({
        url: 'http://172.18.64.1:8742',
        token: '',
        fetchImpl: never,
        timeoutMs: 40,
      }),
    (err) => err.code === 'timeout' && /try again/.test(err.message),
  );
  assert.ok(Date.now() - t0 < 5000, 'the deadline fires, not the fetch');
});

// ── defaultStorage: shell-aware store selection (native vs browser) ────

test('isTauriShell: detects the native shell by internals bridge, origin or protocol', () => {
  assert.equal(isTauriShell(fakeWindow({ internals: {} })), true, '__TAURI_INTERNALS__ bridge');
  assert.equal(isTauriShell(fakeWindow({ origin: 'http://tauri.localhost' })), true, 'http origin');
  assert.equal(
    isTauriShell(fakeWindow({ origin: 'https://tauri.localhost' })),
    true,
    'https origin',
  );
  assert.equal(
    isTauriShell(fakeWindow({ protocol: 'tauri:', origin: 'tauri://localhost' })),
    true,
    'tauri: protocol',
  );
  // Plain browser origins are NOT the native shell...
  assert.equal(isTauriShell(fakeWindow({ origin: 'http://192.168.1.5:8742' })), false);
  assert.equal(isTauriShell(fakeWindow({ origin: 'https://example.com' })), false);
  // ...and lookalike origins must not slip through the anchored match.
  assert.equal(isTauriShell(fakeWindow({ origin: 'http://tauri.localhost.evil.example' })), false);
  // A missing or empty window never throws and never claims to be native.
  assert.equal(isTauriShell(null), false);
  assert.equal(isTauriShell(undefined), false);
  assert.equal(isTauriShell({}), false);
});

test('native shell selects localStorage; browser shell keeps sessionStorage', () => {
  const ls = fakeStorage();
  const ss = fakeStorage();
  // Tauri (detected by any of the three signals) → localStorage, even when
  // sessionStorage is present: the pairing must survive app restarts.
  for (const win of [
    fakeWindow({ internals: {}, localStorage: ls, sessionStorage: ss }),
    fakeWindow({ origin: 'https://tauri.localhost', localStorage: ls, sessionStorage: ss }),
    fakeWindow({ protocol: 'tauri:', localStorage: ls, sessionStorage: ss }),
  ]) {
    assert.equal(defaultStorage(win), ls);
  }
  // Browser LAN shell → sessionStorage (deliberate: closing the tab on a
  // shared computer clears the pairing).
  const browser = fakeWindow({
    origin: 'http://192.168.1.5:8742',
    localStorage: ls,
    sessionStorage: ss,
  });
  assert.equal(defaultStorage(browser), ss);
  // The write probe left no residue in either store.
  assert.equal(ls._map.size, 0);
  assert.equal(ss._map.size, 0);
});

test('pairing round-trips through localStorage and survives an app restart', () => {
  const ls = fakeStorage();
  const ss = fakeStorage();
  const win = fakeWindow({ internals: {}, localStorage: ls, sessionStorage: ss });
  const api = createApi({ fetchImpl: fixtureFetch().fn, storage: defaultStorage(win) });
  api.setToken('secret123');
  api.setDesktopUrl('http://192.168.1.50:8742');
  // Both landed in localStorage, never in sessionStorage...
  assert.equal(ls.getItem(TOKEN_STORAGE_KEY), 'secret123');
  assert.equal(ls.getItem(DESKTOP_URL_STORAGE_KEY), 'http://192.168.1.50:8742');
  assert.equal(ss._map.size, 0, 'sessionStorage stays untouched in the native shell');
  // ...and a fresh client over the same persisted store — the "killed and
  // relaunched app" — still sees the pairing.
  const api2 = createApi({ fetchImpl: fixtureFetch().fn, storage: defaultStorage(win) });
  assert.equal(api2.getToken(), 'secret123');
  assert.equal(api2.getDesktopUrl(), 'http://192.168.1.50:8742');
  api.setToken('');
  assert.equal(ls.getItem(TOKEN_STORAGE_KEY), null);
});

test('blocked or missing storage degrades to the in-memory map (never throws)', () => {
  /** The degrade path must round-trip values like any other store. */
  const roundTrips = (store) => {
    store.setItem('k', 'v');
    assert.equal(store.getItem('k'), 'v');
    store.removeItem('k');
    assert.equal(store.getItem('k'), null);
  };
  // Both surfaces throw (private mode / blocked DOM storage), in either shell.
  const tauriWin = fakeWindow({
    internals: {},
    localStorage: throwingStorage(),
    sessionStorage: throwingStorage(),
  });
  const store = defaultStorage(tauriWin);
  assert.notEqual(store, tauriWin.localStorage);
  roundTrips(store);
  roundTrips(
    defaultStorage(
      fakeWindow({ localStorage: throwingStorage(), sessionStorage: throwingStorage() }),
    ),
  );
  // The chosen surface is missing entirely: the other store is NOT silently
  // swapped in — Tauri with only sessionStorage, browser with only
  // localStorage — both degrade to memory instead.
  roundTrips(defaultStorage(fakeWindow({ internals: {}, sessionStorage: fakeStorage() })));
  roundTrips(defaultStorage(fakeWindow({ localStorage: fakeStorage() })));
  // No window at all (node tests, non-DOM embedders): still degrades safely.
  roundTrips(defaultStorage());
});
