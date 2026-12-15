// Tests for the provider-scoped agent API helpers (lib/api.js) and the providers view state
// (lib/state.js) — injectable fetch fixture, no network, no DOM. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TOKEN_STORAGE_KEY, createApi, extractTokenFromHash } from '../lib/api.js';
import {
  DEFAULT_VIEW,
  VIEWS,
  buildHash,
  initialViews,
  parseHash,
  reduceViews,
} from '../lib/state.js';

// ── Fixtures (the same shapes tests/api.test.js uses) ─────────────────

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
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

/** fetch fixture: queues responses and records calls. */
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

const makeApi = (fx, storage = fakeStorage()) =>
  createApi({ fetchImpl: fx.fn, storage, base: 'http://desktop.local/api' });

// ── The agents API endpoints ──────────────────────────────────────────

test('providers() GETs /agents/providers', async () => {
  const fx = fixtureFetch(fakeRes(200, { providers: [{ id: 'hermes', found: true }] }));
  const api = makeApi(fx);
  const body = await api.providers();
  assert.equal(fx.calls[0].url, 'http://desktop.local/api/agents/providers');
  assert.equal(fx.calls[0].init.method, 'GET');
  assert.equal(body.providers[0].id, 'hermes');
});

test('agentSessions() builds the provider-scoped URL with query', async () => {
  const fx = fixtureFetch(fakeRes(200, { sessions: [] }));
  const api = makeApi(fx);
  await api.agentSessions('codex', { limit: 5, profile: 'edith' });
  assert.equal(
    fx.calls[0].url,
    'http://desktop.local/api/agents/codex/sessions?limit=5&profile=edith',
  );
});

test('agentSessions() omits empty query parts', async () => {
  const fx = fixtureFetch(fakeRes(200, { sessions: [] }));
  const api = makeApi(fx);
  await api.agentSessions('hermes');
  assert.equal(fx.calls[0].url, 'http://desktop.local/api/agents/hermes/sessions');
});

test('the per-provider view helpers hit their routes', async () => {
  const fx = fixtureFetch(
    fakeRes(200, {}),
    fakeRes(200, {}),
    fakeRes(200, {}),
    fakeRes(200, {}),
    fakeRes(200, {}),
  );
  const api = makeApi(fx);
  await api.agentSession('claude', 's 1');
  await api.agentCron('hermes');
  await api.agentSkills('claude');
  await api.agentArtifacts('codex');
  await api.agentStatus('agy');
  const paths = fx.calls.map((c) => c.url.replace('http://desktop.local/api', ''));
  assert.deepEqual(paths, [
    '/agents/claude/sessions/s%201',
    '/agents/hermes/cron',
    '/agents/claude/skills',
    '/agents/codex/artifacts',
    '/agents/agy/status',
  ]);
});

test('agentChat() POSTs the provider chat route with the payload', async () => {
  const fx = fixtureFetch(fakeRes(200, { reply: 'hi', sessionId: null }));
  const api = makeApi(fx);
  const body = await api.agentChat({ provider: 'codex', text: 'hello', execMode: 'phone' });
  assert.equal(fx.calls[0].url, 'http://desktop.local/api/agents/codex/chat');
  assert.equal(fx.calls[0].init.method, 'POST');
  // JSON.stringify drops the undefined sessionId/profile: only the given fields ride.
  assert.deepEqual(JSON.parse(fx.calls[0].init.body), { text: 'hello', execMode: 'phone' });
  assert.deepEqual(body, { reply: 'hi', sessionId: null });
});

test('agentChat() errors normalize to { code, message, status }', async () => {
  const fx = fixtureFetch(
    fakeRes(404, {
      error: { code: 'provider_missing', message: 'Codex is not installed. Install it first.' },
    }),
  );
  const api = makeApi(fx);
  await assert.rejects(
    () => api.agentChat({ provider: 'codex', text: 'hi' }),
    (err) => {
      assert.equal(err.code, 'provider_missing');
      assert.match(err.message, /Install it first/);
      assert.equal(err.status, 404);
      return true;
    },
  );
});

test('the agents API carries the Bearer token like every route', async () => {
  const fx = fixtureFetch(fakeRes(200, { providers: [] }));
  const storage = fakeStorage();
  const api = makeApi(fx, storage);
  storage.setItem(TOKEN_STORAGE_KEY, 'tok');
  await api.providers();
  assert.equal(fx.calls[0].init.headers.Authorization, 'Bearer tok');
});

// ── The providers view in the pure state logic ────────────────────────

test('providers is a routable view', () => {
  assert.ok(VIEWS.includes('providers'), 'VIEWS declares providers');
  assert.equal(DEFAULT_VIEW, 'sessions', 'the default route is unchanged');
  assert.deepEqual(parseHash('#/providers'), { view: 'providers', param: null });
  assert.deepEqual(parseHash('#/providers/codex'), { view: 'providers', param: 'codex' });
  assert.equal(buildHash('providers'), '#/providers');
  assert.equal(buildHash('providers', 'claude'), '#/providers/claude');
});

test('the providers view state machine loads, reads and errors', () => {
  const views = initialViews();
  assert.ok(views.providers, 'initialViews includes providers');
  // reduceViews maps a view name onto the whole views object, the way app.js drives it.
  let current = reduceViews(views, 'providers', { type: 'load' });
  assert.equal(current.providers.phase, 'loading');
  current = reduceViews(current, 'providers', { type: 'ready', data: [{ id: 'hermes' }] });
  assert.equal(current.providers.phase, 'ready');
  assert.equal(current.providers.data.length, 1);
  current = reduceViews(current, 'providers', { type: 'error', error: { code: 'network' } });
  assert.equal(current.providers.phase, 'error');
  assert.equal(current.providers.error.code, 'network');
});

test('an unknown provider route still parses to the providers view', () => {
  // #/providers/<garbage> keeps the view with a param the renderer answers as unknown-agent.
  assert.deepEqual(parseHash('#/providers/nope'), { view: 'providers', param: 'nope' });
});

// ── The token handoff still works with the new view present ───────────

test('extractTokenFromHash is unaffected by the providers route', () => {
  const { token, hash } = extractTokenFromHash('#/providers/codex&token=abc');
  assert.equal(token, 'abc');
  assert.equal(hash, '#/providers/codex');
});
