// Tests for views/sessions.js — the V8 desktop alignment (parity spec §4.10, §5.16, §6.4)
// on top of the parity-batch behavior. Two layers, both offline:
//   1. PURE unit tests of maskToken (the masked pairing-token display).
//   2. Integration tests through the REAL lib/api.js client (createApi + a fetch stub
//      serving /api/hermes/sessions, the session detail + delete/rename routes,
//      /api/agents/providers, /api/agents/hermes/status and /api/hermes/profiles), so the
//      aligned page — head, rail, thread rows with the inline delete confirm, the Status /
//      Phone-connection (inverted, §5.16) / Profiles cards and their typed-error+Retry
//      frames — is verified as real data flow, not view-logic mocks.
// Same shim pattern as tests/shell.test.js; that file keeps the pre-alignment contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createApi, DESKTOP_URL_STORAGE_KEY, TOKEN_STORAGE_KEY } from '../lib/api.js';
import { initialViewState, reduceViews } from '../lib/state.js';
import * as chatView from '../views/chat.js';
import * as sessionsView from '../views/sessions.js';

// ── A minimal fake DOM (shell.test.js's shim) ───────────────────────────

class FakeText {
  constructor(data) {
    this.nodeType = 3;
    this.data = String(data);
    this.parentElement = null;
  }
}

class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.value = '';
    this.isConnected = true;
    this.parentElement = null;
    this.style = {};
    this.dataset = {};
  }
  get children() {
    return this.childNodes.filter((n) => n instanceof FakeEl);
  }
  set textContent(v) {
    this.childNodes = [];
    if (v != null && v !== '') this.append(String(v));
  }
  get textContent() {
    return this.childNodes.map((n) => (n instanceof FakeEl ? n.textContent : n.data)).join('');
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (list != null)
      this.listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
  }
  dispatch(type, event = {}) {
    const list = this.listeners.get(type) ?? [];
    const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...event };
    return Promise.all(list.map((fn) => fn(ev)));
  }
  append(...nodes) {
    for (const raw of nodes) {
      if (raw == null) continue;
      const n = typeof raw === 'string' || typeof raw === 'number' ? new FakeText(raw) : raw;
      n.parentElement = this;
      this.childNodes.push(n);
    }
  }
  appendChild(child) {
    this.append(child);
    return child;
  }
  remove() {
    this.isConnected = false;
    if (this.parentElement != null) {
      this.parentElement.childNodes = this.parentElement.childNodes.filter((n) => n !== this);
      this.parentElement = null;
    }
  }
  get classList() {
    const self = this;
    const parts = () => self.className.split(/\s+/).filter(Boolean);
    return {
      toggle(name, force) {
        const has = parts().includes(name);
        const want = force === undefined ? !has : Boolean(force);
        if (want && !has) self.className = [...parts(), name].join(' ');
        else if (!want && has)
          self.className = parts()
            .filter((n) => n !== name)
            .join(' ');
        return want;
      },
      contains(name) {
        return parts().includes(name);
      },
    };
  }
  focus() {}
}

const fakeDoc = {
  hidden: false,
  body: new FakeEl('body'),
  createElement: (tag) => new FakeEl(tag),
  createTextNode: (data) => new FakeText(data),
  getElementById: () => null,
  querySelectorAll: () => [],
  activeElement: null,
  addEventListener() {},
  removeEventListener() {},
};

const fakeWin = {
  location: { hash: '#/sessions', pathname: '/', search: '', origin: 'http://localhost' },
  navigator: { language: 'en-US' },
  speechSynthesis: undefined,
};

globalThis.document = fakeDoc;
globalThis.window = fakeWin;

// ── Tree helpers ───────────────────────────────────────────────────────

function walk(node, fn) {
  fn(node);
  for (const child of node.childNodes) if (child instanceof FakeEl) walk(child, fn);
}

function findAll(root, pred) {
  const out = [];
  walk(root, (n) => {
    if (pred(n)) out.push(n);
  });
  return out;
}

const byClass = (root, cls) => findAll(root, (n) => n.className.split(/\s+/).includes(cls));
const byTag = (root, tag) => findAll(root, (n) => n.tagName === tag);
const buttonsWithText = (root, text) =>
  findAll(root, (n) => n.tagName === 'BUTTON' && n.textContent.trim() === text);
const headings = (root) => byTag(root, 'H2').map((n) => n.textContent);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// ── The fake LAN server ─────────────────────────────────────────────────

const SESSION_ROWS = () => [
  {
    id: 's1',
    title: 'Alpha task',
    profile: 'edith',
    source: 'cli',
    lastActive: '2m ago',
    updatedAt: '2026-12-20T08:00:00Z',
    tokens: 1200,
  },
  {
    id: 's2',
    title: 'Beta session',
    profile: 'work',
    source: 'cli',
    lastActive: '1h ago',
    updatedAt: '2026-12-19T08:00:00Z',
  },
];

const PROVIDERS_BODY = {
  providers: [
    {
      id: 'hermes',
      label: 'Hermes Agent',
      found: true,
      version: '0.23.0',
      capabilities: { sessions: true },
    },
  ],
};

const STATUS_BODY = {
  presence: { found: true, version: '0.23.0' },
  status: { gatewayRunning: true, pid: 4242, heartbeat: '3s ago' },
};

const PROFILES_BODY = {
  profiles: [
    { name: 'edith', current: true, model: 'claude-sonnet-4.5', alias: 'main' },
    { name: 'work', current: false },
  ],
};

const SESSION_BODY = {
  session: { id: 's1', title: 'Alpha task', profile: 'edith' },
  messages: [
    { role: 'user', text: 'hello', at: '2026-12-20T07:58:00Z' },
    { role: 'assistant', text: 'hi there', at: '2026-12-20T07:59:00Z' },
  ],
};

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});
const errorRes = (f) =>
  jsonResponse(f.status ?? 500, {
    error: { code: f.code ?? 'boom', message: f.message ?? 'Something went wrong.' },
  });

/** One NDJSON stream response (the detail's send route answers a settled turn). */
function ndjsonRes(frames) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(`${JSON.stringify(f)}\n`));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    headers: {
      get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/x-ndjson' : null),
    },
    body: stream,
    text: async () => '',
  };
}

/**
 * The fake desktop server: the sessions list (mutable — the delete route removes the
 * row like the real one), the session detail, providers/status/profiles and the chat
 * prompts read. The fail* slots force typed failures; `gate` holds every answer.
 */
function createServer(over = {}) {
  const state = {
    sessions: over.sessions ?? SESSION_ROWS(),
    warnings: over.warnings ?? [],
    session: over.session ?? SESSION_BODY,
    providers: over.providers ?? PROVIDERS_BODY,
    status: over.status ?? STATUS_BODY,
    profiles: over.profiles ?? PROFILES_BODY,
    failSessions: null,
    failProviders: null,
    failStatus: null,
    failProfiles: null,
    failDelete: null,
    failRename: null,
    failSessionDetail: null,
    gate: null,
    calls: [],
  };
  return {
    state,
    fetch: async (url, init = {}) => {
      if (state.gate) await state.gate;
      const { pathname } = new URL(url);
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(init.body) : null;
      state.calls.push({ method, path: pathname, body });
      if (method === 'GET' && pathname === '/api/hermes/sessions') {
        if (state.failSessions) return errorRes(state.failSessions);
        return jsonResponse(200, { sessions: state.sessions, warnings: state.warnings });
      }
      const del = /^\/api\/hermes\/sessions\/([^/]+)\/delete$/.exec(pathname);
      if (method === 'POST' && del) {
        if (state.failDelete) return errorRes(state.failDelete);
        state.sessions = state.sessions.filter((s) => s.id !== decodeURIComponent(del[1]));
        return jsonResponse(200, { ok: true });
      }
      const ren = /^\/api\/hermes\/sessions\/([^/]+)\/rename$/.exec(pathname);
      if (method === 'POST' && ren) {
        if (state.failRename) return errorRes(state.failRename);
        return jsonResponse(200, { ok: true });
      }
      const detail = /^\/api\/hermes\/sessions\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && detail) {
        if (state.failSessionDetail) return errorRes(state.failSessionDetail);
        return jsonResponse(200, state.session);
      }
      if (method === 'GET' && pathname === '/api/agents/providers') {
        if (state.failProviders) return errorRes(state.failProviders);
        return jsonResponse(200, state.providers);
      }
      if (method === 'GET' && pathname === '/api/agents/hermes/status') {
        if (state.failStatus) return errorRes(state.failStatus);
        return jsonResponse(200, state.status);
      }
      if (method === 'GET' && pathname === '/api/hermes/profiles') {
        if (state.failProfiles) return errorRes(state.failProfiles);
        return jsonResponse(200, state.profiles);
      }
      if (method === 'GET' && pathname === '/api/hermes/chat/prompts')
        return jsonResponse(200, { prompts: [] });
      if (method === 'POST' && pathname === '/api/hermes/chat/stream')
        return ndjsonRes([{ t: 'done', reply: 'pong', sessionId: 's1' }]);
      return jsonResponse(404, { error: { code: 'not_found' } });
    },
  };
}

// ── The shell context (both views, the real API client) ─────────────────

function memStore(seed) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function fakeCtx(server = createServer(), opts = {}) {
  const calls = { render: 0, setViewState: [], retryView: [] };
  const state = {
    route: { view: 'sessions', param: null },
    views: { sessions: initialViewState() },
    activeProvider: 'hermes',
    filters: { query: '', profile: null },
    sessionsWarnings: [],
    sessionCache: null,
    chat: { key: null, sending: false, error: null, stream: null, note: null },
    prompts: { key: null, items: [], note: null, restoredFor: null, acked: new Set() },
    newChatProfile: null,
    profilesCache: null,
    execMode: 'desktop',
    permMode: 'auto',
    voice: { listening: false, error: null },
    execNote: null,
  };
  const seed = opts.seed ?? { [TOKEN_STORAGE_KEY]: 'test-pairing-token-9876' };
  const api = createApi({ fetchImpl: server.fetch, storage: memStore(seed) });
  const ctx = {
    calls,
    state,
    api,
    server,
    render: () => {
      calls.render += 1;
    },
    setViewState: (view, action) => {
      calls.setViewState.push([view, action]);
      state.views = reduceViews(state.views, view, action);
    },
    retryView: (view) => calls.retryView.push(view),
    notifier: { notify: () => true },
    dictation: {
      started: 0,
      stopped: 0,
      start() {
        this.started += 1;
        return true;
      },
      stop() {
        this.stopped += 1;
      },
    },
    saveExecMode: () => {},
    savePermMode: () => {},
  };
  // The detail rides the chat machinery: both modules share one shell state.
  chatView.attachShell(ctx);
  sessionsView.attachShell(ctx);
  return ctx;
}

/** Clean module state + a mount of the list (or the detail with a param). */
async function mount(ctx, param = null) {
  sessionsView.resetSessionsList();
  sessionsView.resetSessionDetailMode();
  chatView.setVoiceMode(false);
  fakeWin.location.hash = param == null ? '#/sessions' : `#/sessions/${param}`;
  return sessionsView.render(param);
}

const cardCalls = (server, path) => server.state.calls.filter((c) => c.path === path).length;

// ── 1. Pure helpers ────────────────────────────────────────────────────

test('maskToken: dots plus the last four characters, never the whole token', () => {
  assert.equal(sessionsView.maskToken(''), '');
  assert.equal(sessionsView.maskToken(null), '');
  assert.equal(sessionsView.maskToken(42), '');
  assert.equal(sessionsView.maskToken('abc'), '••••');
  assert.equal(sessionsView.maskToken('abcd'), '••••');
  assert.equal(sessionsView.maskToken('abcdefgh'), '•••• efgh');
});

// ── 2. The aligned list page ───────────────────────────────────────────

test('the head: Sessions + the sub line + Refresh, and the + New chat link', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  assert.ok(headings(node).includes('Sessions'), 'the desktop page head');
  assert.ok(node.textContent.includes('Pick a thread to open it in the Chat tab.'));
  assert.equal(buttonsWithText(node, 'Refresh').length, 1);
  const fresh = byClass(node, 'new-chat-btn')[0];
  assert.equal(fresh.textContent, '+ New chat');
  assert.equal(fresh.attributes.get('href'), '#/chat');
  assert.equal(byClass(node, 'count-pill')[0].textContent, '2');
});

test('the rail: the Hermes agent group with the presence dot and the version', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const rail = findAll(node, (n) => n.attributes.get('role') === 'group')[0];
  assert.ok(rail, 'the rail is a group like the desktop’s');
  assert.equal(rail.attributes.get('aria-label'), 'Hermes agent');
  const dot = byClass(rail, 'status-dot')[0];
  assert.equal(dot.attributes.get('data-state'), 'ok');
  assert.ok(rail.textContent.includes('Hermes Agent'));
  assert.ok(byClass(rail, 'chip').some((c) => c.textContent === '0.23.0'));
});

test('the rail: a missing agent reads as not-found with its hint; a failed read offers Retry', async () => {
  const missing = fakeCtx(
    createServer({
      providers: {
        providers: [
          { id: 'hermes', label: 'Hermes Agent', found: false, hint: 'Install it first.' },
        ],
      },
    }),
  );
  const node = await mount(missing);
  const rail = findAll(node, (n) => n.attributes.get('role') === 'group')[0];
  assert.equal(byClass(rail, 'status-dot')[0].attributes.get('data-state'), 'error');
  assert.ok(rail.textContent.includes('Install it first.'));

  const broken = fakeCtx();
  broken.server.state.failProviders = { status: 500, code: 'internal', message: 'Rail down.' };
  const bad = await mount(broken);
  const warn = byClass(bad, 'warn-note').find((n) => n.textContent.includes('Rail down.'));
  assert.ok(warn, 'the failed rail read is honest');
  const retry = buttonsWithText(warn, 'Retry')[0];
  assert.ok(retry);
  broken.server.state.failProviders = null;
  await retry.dispatch('click');
  await flush();
  const fixed = await sessionsView.render(null);
  const rail2 = findAll(fixed, (n) => n.attributes.get('role') === 'group')[0];
  assert.equal(rail2.attributes.get('aria-label'), 'Hermes agent', 'the Retry restored the rail');
});

test('the search: the desktop’s placeholder/aria, the data-k focus key, and the filter', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const search = byClass(node, 'search-field')[0];
  assert.equal(search.attributes.get('placeholder'), 'Search threads…');
  assert.equal(search.attributes.get('aria-label'), 'Search threads');
  assert.equal(search.attributes.get('data-k'), 'sessions-search');
  search.value = 'beta';
  await search.dispatch('input');
  assert.equal(ctx.state.filters.query, 'beta');
  assert.ok(ctx.calls.render >= 1);
  const filtered = await sessionsView.render(null);
  assert.equal(byClass(filtered, 'row').length, 1);
  assert.ok(filtered.textContent.includes('Beta session'));
});

test('a profile chip filters AND becomes the new-chat profile (desktop :574)', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const work = buttonsWithText(node, 'work')[0];
  await work.dispatch('click');
  assert.equal(ctx.state.filters.profile, 'work');
  assert.equal(ctx.state.newChatProfile, 'work', 'the pick also serves the new chats');
  const filtered = await sessionsView.render(null);
  // Tapping it again clears the filter (the new-chat pick stays, like the desktop’s).
  await buttonsWithText(filtered, 'work')[0].dispatch('click');
  assert.equal(ctx.state.filters.profile, null);
  assert.equal(ctx.state.newChatProfile, 'work');
});

test('the thread rows: the desktop’s meta line and the token pill', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const rows = byClass(node, 'row');
  assert.equal(rows.length, 2);
  const meta = (row) => byClass(row, 'row-meta')[0]?.textContent;
  // [profile, lastActive] joined — the source column is not in the desktop’s meta (:648).
  assert.equal(meta(rows[0]), 'edith · 2m ago');
  assert.equal(meta(rows[1]), 'work · 1h ago');
  assert.ok(
    byClass(rows[0], 'chip').some((c) => c.textContent === '1.2k tok'),
    'the token pill rides the row',
  );
  assert.equal(rows[0].attributes.get('href'), '#/sessions/s1');
});

test('the row delete: the × arms the inline confirm; Cancel closes it', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const x = buttonsWithText(node, '×');
  assert.equal(x.length, 2);
  assert.equal(x[0].attributes.get('aria-label'), 'Delete Alpha task');
  await x[0].dispatch('click');
  const armed = await sessionsView.render(null);
  assert.ok(armed.textContent.includes('Delete this session?'));
  assert.equal(buttonsWithText(armed, 'Cancel').length >= 1, true);
  await buttonsWithText(armed, 'Cancel')[0].dispatch('click');
  const closed = await sessionsView.render(null);
  assert.equal(byClass(closed, 'row').length, 2, 'Cancel left the list intact');
  assert.equal(cardCalls(ctx.server, '/api/hermes/sessions/s1/delete'), 0);
});

test('the row delete: the confirmed tap posts the row’s profile and re-reads the list', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  await buttonsWithText(node, '×')[0].dispatch('click');
  const armed = await sessionsView.render(null);
  await buttonsWithText(armed, 'Delete')[0].dispatch('click');
  await flush();
  const del = ctx.server.state.calls.find((c) => c.path === '/api/hermes/sessions/s1/delete');
  assert.ok(del, 'the delete rode the session route');
  assert.deepEqual(del.body, { profile: 'edith' });
  // Success resets the list: the re-fetch is the truth (Alpha is gone server-side).
  assert.equal(ctx.state.views.sessions.phase, 'idle');
  const after = await sessionsView.render(null);
  assert.equal(byClass(after, 'row').length, 1);
  assert.ok(after.textContent.includes('Beta session'));
});

test('the row delete: busy shows Deleting…, and a failure keeps the confirm open', async () => {
  const ctx = fakeCtx();
  let node = await mount(ctx);
  await buttonsWithText(node, '×')[0].dispatch('click');
  node = await sessionsView.render(null);
  // Gate the delete so the busy state is observable mid-flight.
  let release;
  ctx.server.state.gate = new Promise((r) => (release = r));
  const pending = buttonsWithText(node, 'Delete')[0].dispatch('click');
  await flush();
  const busy = await sessionsView.render(null);
  assert.ok(buttonsWithText(busy, 'Deleting…').length >= 1, 'the busy verb is honest');
  release();
  await pending;
  await flush();
  // Now fail a delete: the confirm stays with the typed error.
  node = await sessionsView.render(null);
  ctx.server.state.gate = null;
  ctx.server.state.failDelete = { status: 500, code: 'internal', message: 'Delete failed.' };
  const node2 = await sessionsView.render(null);
  await buttonsWithText(node2, '×')[0].dispatch('click');
  const armed = await sessionsView.render(null);
  await buttonsWithText(armed, 'Delete')[0].dispatch('click');
  await flush();
  const failed = await sessionsView.render(null);
  assert.ok(failed.textContent.includes('Delete this session?'), 'the confirm stayed open');
  assert.ok(
    byClass(failed, 'chat-error').some((n) => n.textContent.includes('Delete failed.')),
    'the typed error rides the strip',
  );
});

test('the warnings read as the desktop’s “Not read:” lines', async () => {
  const ctx = fakeCtx(createServer({ warnings: ['work', 'legacy'] }));
  const node = await mount(ctx);
  const warns = byClass(node, 'warn-note').map((n) => n.textContent);
  assert.ok(warns.includes('Not read: work'));
  assert.ok(warns.includes('Not read: legacy'));
});

test('the empty states: no sessions, no search matches, no filter matches', async () => {
  const empty = fakeCtx(createServer({ sessions: [] }));
  const node = await mount(empty);
  assert.ok(node.textContent.includes('No sessions yet'));
  assert.ok(node.textContent.includes('Send your first message below.'));

  const searched = fakeCtx();
  searched.state.filters.query = 'zzz';
  const noMatch = await mount(searched);
  assert.ok(noMatch.textContent.includes('No threads match the search.'));

  const filtered = fakeCtx();
  filtered.state.filters.profile = 'nobody';
  const noFilter = await mount(filtered);
  assert.ok(noFilter.textContent.includes('Send your first message below.'));
});

test('a failed list read shows the error panel; Try again resets the view', async () => {
  const ctx = fakeCtx();
  ctx.server.state.failSessions = { status: 503, code: 'hermes_failed', message: 'CLI down.' };
  const node = await mount(ctx);
  const err = byClass(node, 'state').find((n) => n.attributes.get('data-kind') === 'error');
  assert.ok(err, 'the error panel is up');
  assert.ok(err.textContent.includes('CLI down.'));
  await buttonsWithText(err, 'Try again')[0].dispatch('click');
  assert.deepEqual(ctx.calls.retryView, ['sessions']);
});

// ── 3. The cards: cache, Refresh, Status, Phone connection, Profiles ───

test('the cards read once and cache; the head’s Refresh re-reads everything', async () => {
  const ctx = fakeCtx();
  await mount(ctx);
  assert.equal(cardCalls(ctx.server, '/api/agents/providers'), 1);
  assert.equal(cardCalls(ctx.server, '/api/agents/hermes/status'), 1);
  assert.equal(cardCalls(ctx.server, '/api/hermes/profiles'), 1);
  // A re-render (a search keystroke, a repaint) rides the cache.
  await sessionsView.render(null);
  assert.equal(cardCalls(ctx.server, '/api/agents/providers'), 1);
  // Refresh clears the cache and resets the list.
  const node = await sessionsView.render(null);
  await buttonsWithText(node, 'Refresh')[0].dispatch('click');
  await flush();
  const after = await sessionsView.render(null);
  assert.equal(cardCalls(ctx.server, '/api/agents/providers'), 2, 'Refresh re-read the cards');
  assert.equal(cardCalls(ctx.server, '/api/hermes/sessions'), 2, 'and re-read the list');
  assert.ok(after.textContent.includes('Alpha task'));
});

test('the Status card: the desktop’s items in order (Installed/Gateway/PID/heartbeat)', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const statusHeading = headings(node).indexOf('Status');
  assert.ok(statusHeading >= 0);
  // The whole page carries the desktop’s wording.
  assert.ok(node.textContent.includes('Installed: '));
  assert.ok(node.textContent.includes('Gateway: '));
  assert.ok(node.textContent.includes('PID 4242'));
  assert.ok(node.textContent.includes('3s ago'));
  const chips = byClass(node, 'chip').map(
    (c) => `${c.attributes.get('data-tone')}:${c.textContent}`,
  );
  assert.ok(chips.includes('green:v0.23.0'), 'the version pill is ok-green');
  assert.ok(chips.includes('green:running'), 'the gateway pill is ok-green');
});

test('the Status card: stopped, not-found and the count items', async () => {
  const ctx = fakeCtx(
    createServer({
      status: {
        presence: { found: false, hint: 'Install Hermes first.' },
        status: { gatewayRunning: false, sessionsOnDisk: 7, sessionFiles: 9, skills: 3 },
      },
    }),
  );
  const node = await mount(ctx);
  const chips = byClass(node, 'chip').map(
    (c) => `${c.attributes.get('data-tone')}:${c.textContent}`,
  );
  assert.ok(chips.includes('red:not found'), 'the not-found pill is bad-red');
  assert.ok(chips.includes('red:stopped'), 'the stopped pill is bad-red');
  assert.ok(node.textContent.includes('Install Hermes first.'));
  assert.ok(node.textContent.includes('7 sessions on disk'));
  assert.ok(node.textContent.includes('9 session files'));
  assert.ok(node.textContent.includes('3 skills'));
  assert.equal(node.textContent.includes('PID'), false, 'no pid line without a pid');
});

test('the Status card: a failed read is a typed frame whose Retry re-reads', async () => {
  const ctx = fakeCtx();
  ctx.server.state.failStatus = { status: 500, code: 'internal', message: 'Status down.' };
  const node = await mount(ctx);
  const err = byClass(node, 'chat-error').find((n) => n.textContent.includes('Status down.'));
  assert.ok(err, 'the card’s frame shows the typed error');
  const retry = buttonsWithText(err.parentElement, 'Retry')[0];
  assert.ok(retry);
  ctx.server.state.failStatus = null;
  await retry.dispatch('click');
  await flush();
  const fixed = await sessionsView.render(null);
  assert.ok(fixed.textContent.includes('PID 4242'), 'the Retry restored the card');
});

test('the Phone connection card (inverted, §5.16): paired status, masked token, no QR', async () => {
  const ctx = fakeCtx(createServer(), {
    seed: {
      [TOKEN_STORAGE_KEY]: 'test-pairing-token-9876',
      [DESKTOP_URL_STORAGE_KEY]: 'http://192.168.1.50:8742',
    },
  });
  const node = await mount(ctx);
  assert.ok(headings(node).includes('Phone connection'));
  assert.ok(node.textContent.includes('Paired with the desktop at'));
  assert.ok(
    byTag(node, 'CODE').some((c) => c.textContent === 'http://192.168.1.50:8742'),
    'the desktop URL rides as code, wrappable',
  );
  // The token is masked — the full value never reaches the DOM.
  assert.ok(node.textContent.includes('•••• 9876'));
  assert.equal(node.textContent.includes('test-pairing-token-9876'), false);
  // The inversion: no QR to scan — the phone IS the paired device.
  assert.equal(byTag(node, 'IMG').length, 0, 'no QR image on a phone');
  assert.equal(node.textContent.includes('scan'), false);
  // The reconnect path: Forget pairing clears the token and lands on Connect.
  const forget = buttonsWithText(node, 'Forget pairing')[0];
  assert.ok(forget);
  await forget.dispatch('click');
  assert.equal(ctx.api.getToken(), null, 'the stored token is gone');
  assert.equal(fakeWin.location.hash, '#/connect');
});

test('the Phone connection card: same-origin pairing and the unpaired reconnect path', async () => {
  // Paired without a stored desktop URL (the LAN web app’s case).
  const same = fakeCtx();
  const node = await mount(same);
  assert.ok(node.textContent.includes('Paired with this server.'));
  // Unpaired: the status line plus the Connect path.
  const bare = fakeCtx(createServer(), { seed: {} });
  const unplugged = await mount(bare);
  assert.ok(
    unplugged.textContent.includes('Not paired — a pairing token from the desktop unlocks it.'),
  );
  const open = buttonsWithText(unplugged, 'Open Connect')[0];
  assert.ok(open);
  await open.dispatch('click');
  assert.equal(fakeWin.location.hash, '#/connect');
  assert.equal(byClass(unplugged, 'new-chat-btn').length, 1, 'only the list’s + New chat');
});

test('the Profiles card: a collapsible section with the ◆ current mark and the details', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const details = byTag(node, 'DETAILS');
  assert.equal(details.length >= 1, true, 'the card collapses like the desktop’s');
  assert.equal(details[0].tagName, 'DETAILS');
  const summary = byTag(details[0], 'SUMMARY')[0];
  assert.equal(summary.textContent, 'Profiles');
  const dts = byTag(node, 'DT').map((n) => n.textContent);
  const dds = byTag(node, 'DD').map((n) => n.textContent);
  assert.ok(dts.includes('◆ edith'), 'the current profile keeps the desktop’s mark');
  assert.ok(dts.includes('work'));
  assert.ok(dds.includes('claude-sonnet-4.5 · main'));
  assert.ok(dds.includes('—'), 'a profile without model/alias reads as an em dash');
});

test('the Profiles card: empty and failed reads degrade honestly', async () => {
  const empty = fakeCtx(createServer({ profiles: { profiles: [] } }));
  const node = await mount(empty);
  assert.ok(node.textContent.includes('No profiles found.'));

  const broken = fakeCtx();
  broken.server.state.failProfiles = { status: 500, code: 'internal', message: 'Profiles down.' };
  const bad = await mount(broken);
  const err = byClass(bad, 'chat-error').find((n) => n.textContent.includes('Profiles down.'));
  assert.ok(err, 'the card’s frame shows the typed error');
  broken.server.state.failProfiles = null;
  await buttonsWithText(err.parentElement, 'Retry')[0].dispatch('click');
  await flush();
  const fixed = await sessionsView.render(null);
  assert.ok(fixed.textContent.includes('◆ edith'), 'the Retry restored the list');
});

// ── 4. The detail: the aligned actions over the real API ───────────────

test('the detail rides the real API: head, bubbles, composer and the + New chat link', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx, 's1');
  assert.equal(
    ctx.server.state.calls.some((c) => c.path === '/api/hermes/sessions/s1'),
    true,
  );
  assert.equal(byClass(node, 'detail-title')[0].textContent, 'Alpha task');
  assert.equal(byClass(node, 'bubble').length, 2);
  assert.equal(byClass(node, 'composer-input').length, 1);
  const fresh = byClass(node, 'new-chat-btn').find((n) => n.tagName === 'A');
  assert.ok(fresh, 'the desktop chat head’s + New chat rides the action row');
  assert.equal(fresh.attributes.get('href'), '#/chat');
  assert.equal(buttonsWithText(node, 'Rename').length, 1);
  assert.equal(buttonsWithText(node, 'Delete').length, 1);
});

test('the detail read-aloud caps one read at SPEAK_LIMIT', async () => {
  const spoken = [];
  fakeWin.speechSynthesis = { speak: (u) => spoken.push(String(u?.text ?? '')) };
  try {
    const ctx = fakeCtx(
      createServer({
        session: {
          session: { id: 's1', title: 'Alpha task', profile: 'edith' },
          messages: [{ role: 'assistant', text: 'z'.repeat(9000) }],
        },
      }),
    );
    const node = await mount(ctx, 's1');
    await byClass(node, 'bubble-speak')[0].dispatch('click');
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].length, chatView.SPEAK_LIMIT);
  } finally {
    fakeWin.speechSynthesis = undefined;
  }
});

test('the detail’s voice loop speaks the reply and lands the speak note when it cannot', async () => {
  fakeWin.speechSynthesis = undefined; // no synth: the honest note path
  const ctx = fakeCtx();
  const node = await mount(ctx, 's1');
  chatView.setVoiceMode(true);
  byClass(node, 'composer-input')[0].value = 'keep talking';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  // The turn rode the hermes stream route with the session pinned…
  assert.equal(
    ctx.server.state.calls.some((c) => c.path === '/api/hermes/chat/stream'),
    true,
  );
  const after = await sessionsView.render('s1');
  const note = byClass(after, 'warn-note').find((n) =>
    n.textContent.includes('The reply could not be spoken.'),
  );
  assert.ok(note, 'the voice loop’s speak note rides the detail’s notes');
});
// ── 5. Branch closure: degraded reads, guards, loading windows ─────────

test('the rail degrades: no hermes entry, a non-array list, a versionless entry', async () => {
  const noEntry = fakeCtx(
    createServer({ providers: { providers: [{ id: 'codex', label: 'Codex', found: true }] } }),
  );
  const n1 = await mount(noEntry);
  assert.ok(n1.textContent.includes('Detecting agents…'));
  const garbage = fakeCtx(createServer({ providers: { providers: 'nope' } }));
  const n2 = await mount(garbage);
  assert.ok(n2.textContent.includes('Detecting agents…'));
  const versionless = fakeCtx(
    createServer({ providers: { providers: [{ id: 'hermes', found: true }] } }),
  );
  const n3 = await mount(versionless);
  const rail = findAll(n3, (n) => n.attributes.get('role') === 'group')[0];
  assert.ok(rail);
  assert.equal(byClass(rail, 'chip').length, 0, 'no version pill without a version');
  assert.ok(rail.textContent.includes('Hermes Agent'), 'the label falls back to the desktop’s');
});

test('the Status card degrades: versionless presence, an empty status, a top-level hint', async () => {
  const ctx = fakeCtx(createServer({ status: { presence: { found: true }, status: {} } }));
  const node = await mount(ctx);
  assert.ok(
    byClass(node, 'chip').some((c) => c.textContent === 'yes'),
    'a versionless install reads as yes',
  );
  assert.equal(node.textContent.includes('Gateway: '), false, 'no gateway line without the field');
  assert.equal(node.textContent.includes('PID'), false);
  const hinted = fakeCtx(
    createServer({ status: { presence: { found: false }, hint: 'Top-level hint.', status: {} } }),
  );
  const n2 = await mount(hinted);
  assert.ok(n2.textContent.includes('Top-level hint.'));
});

test('the phone card degrades: an empty URL reads same-origin; a bare API reads unpaired', async () => {
  const emptyUrl = fakeCtx(createServer(), {
    seed: { [TOKEN_STORAGE_KEY]: 'tok-1234', [DESKTOP_URL_STORAGE_KEY]: '' },
  });
  const n1 = await mount(emptyUrl);
  assert.ok(n1.textContent.includes('Paired with this server.'));
  assert.ok(n1.textContent.includes('•••• 1234'));
  // A minimal API without the token helpers: the card probes them defensively.
  const ctx = fakeCtx();
  const bare = { sessions: async () => ({ sessions: [] }) };
  chatView.attachShell({ ...ctx, api: bare });
  sessionsView.attachShell({ ...ctx, api: bare });
  sessionsView.resetSessionsList();
  chatView.setVoiceMode(false);
  const n2 = await sessionsView.render(null);
  assert.ok(n2.textContent.includes('Not paired'), 'the unpaired line is the safe default');
  chatView.attachShell(ctx); // restore the real client for the next mount
  sessionsView.attachShell(ctx);
});

test('the Profiles card filters junk entries and names without a name', async () => {
  const ctx = fakeCtx(
    createServer({
      profiles: { profiles: [null, 'junk', { current: true }, { name: 'ok', model: 'm' }] },
    }),
  );
  const node = await mount(ctx);
  const dts = byTag(node, 'DT').map((n) => n.textContent);
  assert.ok(dts.includes('◆ '), 'a nameless current profile still carries the mark');
  assert.ok(dts.includes('ok'));
  assert.equal(dts.filter((d) => d === 'junk').length, 0, 'junk entries are dropped');
});

test('the delete guards: a busy second tap is a no-op; a Refresh mid-flight drops the confirm', async () => {
  const ctx = fakeCtx();
  let node = await mount(ctx);
  await buttonsWithText(node, '×')[0].dispatch('click');
  node = await sessionsView.render(null);
  let release;
  ctx.server.state.gate = new Promise((r) => (release = r));
  const pending = buttonsWithText(node, 'Delete')[0].dispatch('click');
  await flush();
  // A second tap on the busy button: the guard drops it — one POST only.
  const busyNode = await sessionsView.render(null);
  const busyBtn = buttonsWithText(busyNode, 'Deleting…')[0];
  assert.ok(busyBtn);
  await busyBtn.dispatch('click');
  // A Refresh mid-flight clears the confirm; the late answer must not resurrect it.
  await buttonsWithText(busyNode, 'Refresh')[0].dispatch('click');
  release();
  await pending;
  await flush();
  const after = await sessionsView.render(null);
  assert.equal(
    ctx.server.state.calls.filter((c) => c.path === '/api/hermes/sessions/s1/delete').length,
    1,
    'the busy guard held: one delete went out',
  );
  assert.equal(
    after.textContent.includes('Delete this session?'),
    false,
    'the confirm stayed dropped',
  );
});

test('an untagged row deletes without a profile pin', async () => {
  const ctx = fakeCtx(
    createServer({
      sessions: [{ id: 's3', lastActive: '5m ago', updatedAt: '2026-12-20T09:00:00Z' }],
    }),
  );
  const node = await mount(ctx);
  // No title: the truncated id stands in (the parity batch's fallback).
  assert.ok(byClass(node, 'row-title').some((n) => n.textContent === 's3'));
  await buttonsWithText(node, '×')[0].dispatch('click');
  const armed = await sessionsView.render(null);
  await buttonsWithText(armed, 'Delete')[0].dispatch('click');
  await flush();
  const del = ctx.server.state.calls.find((c) => c.path === '/api/hermes/sessions/s3/delete');
  assert.ok(del);
  assert.deepEqual(del.body, {}, 'no profile: the store is not pinned');
});

test('the list survives a null query and null warnings', async () => {
  const ctx = fakeCtx();
  ctx.state.filters.query = null;
  ctx.state.sessionsWarnings = null;
  const node = await mount(ctx);
  assert.equal(byClass(node, 'row').length, 2);
});

test('the detail degrades: empty messages and a titleless session', async () => {
  const ctx = fakeCtx(createServer({ session: { session: { id: 's9' }, messages: [] } }));
  const node = await mount(ctx, 's9');
  assert.ok(node.textContent.includes('No messages'));
  assert.equal(byClass(node, 'detail-title')[0].textContent, 's9');
});

test('the cards’ loading windows render while a gated Retry is in flight', async () => {
  const ctx = fakeCtx();
  ctx.server.state.failProviders = { status: 500, code: 'internal', message: 'x down' };
  ctx.server.state.failStatus = { status: 500, code: 'internal', message: 'y down' };
  ctx.server.state.failProfiles = { status: 500, code: 'internal', message: 'z down' };
  const node = await mount(ctx);
  assert.ok(node.textContent.includes('x down'), 'the rail frame is honest');
  assert.equal(byClass(node, 'chat-error').length, 2, 'status + profiles frames');
  ctx.server.state.failProviders = null;
  ctx.server.state.failStatus = null;
  ctx.server.state.failProfiles = null;
  let release;
  ctx.server.state.gate = new Promise((r) => (release = r));
  const retries = findAll(node, (n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'Retry');
  assert.equal(retries.length, 3);
  const pending = Promise.all(retries.map((b) => b.dispatch('click')));
  await flush();
  const loading = await sessionsView.render(null);
  assert.ok(loading.textContent.includes('Detecting agents…'), 'the rail slot loads');
  assert.equal((loading.textContent.match(/Loading…/g) ?? []).length, 2, 'status + profiles load');
  assert.equal(byClass(loading, 'chat-error').length, 0);
  release();
  await pending;
  await flush();
  const done = await sessionsView.render(null);
  assert.ok(done.textContent.includes('PID 4242'));
  assert.ok(done.textContent.includes('◆ edith'));
  ctx.server.state.gate = null;
});

test('the degraded bodies: a non-array profiles list, a sessions-less body, a null status', async () => {
  // The profiles read without the field degrades to the empty state.
  const p = fakeCtx();
  p.api.profiles = async () => ({ profiles: 'nope' });
  const n1 = await mount(p);
  assert.ok(n1.textContent.includes('No profiles found.'));

  // The sessions body without the field reads as the empty list.
  const s = fakeCtx();
  s.api.sessions = async () => ({});
  const n2 = await mount(s);
  assert.ok(n2.textContent.includes('No sessions yet'));

  // A null status body: the card degrades to 'not found' without a hint line.
  const t = fakeCtx();
  t.api.agentStatus = async () => null;
  const n3 = await mount(t);
  assert.ok(
    byClass(n3, 'chip').some(
      (c) => c.textContent === 'not found' && c.attributes.get('data-tone') === 'red',
    ),
  );
  assert.equal(n3.textContent.includes('Gateway: '), false);
});

test('the rail and the rows degrade: a hintless not-found entry, an id-less untitled row', async () => {
  const ctx = fakeCtx(
    createServer({
      providers: { providers: [{ id: 'hermes', label: 'Hermes Agent', found: false }] },
      sessions: [{ id: null, lastActive: '5m ago', updatedAt: '2026-12-20T09:00:00Z' }],
    }),
  );
  const node = await mount(ctx);
  const rail = findAll(node, (n) => n.attributes.get('role') === 'group')[0];
  assert.equal(byClass(rail, 'status-dot')[0].attributes.get('data-state'), 'error');
  assert.ok(byClass(node, 'row-title').some((n) => n.textContent === '(untitled)'));
  assert.equal(byClass(node, 'row')[0].attributes.get('href'), '#/sessions');
});

test('the detail forms show their busy verbs; leaving mid-save drops the late answer', async () => {
  const ctx = fakeCtx();
  ctx.state.sessionCache = { key: 'session:s1', phase: 'ready', body: SESSION_BODY };
  let node = await mount(ctx, 's1');
  // Rename: gate the save, watch 'Saving…', then leave the form mid-flight.
  await buttonsWithText(node, 'Rename')[0].dispatch('click');
  node = await sessionsView.render('s1');
  const input = byClass(node, 'search-field')[0];
  input.value = 'Renamed';
  await input.dispatch('input');
  let release;
  ctx.server.state.gate = new Promise((r) => (release = r));
  const pending = buttonsWithText(node, 'Save')[0].dispatch('click');
  await flush();
  const busy = await sessionsView.render('s1');
  assert.ok(buttonsWithText(busy, 'Saving…').length >= 1, 'the busy verb is honest');
  sessionsView.resetSessionDetailMode(); // the route leaves mid-save
  release();
  await pending;
  await flush();
  assert.equal(
    ctx.server.state.calls.filter((c) => c.path === '/api/hermes/sessions/s1/rename').length,
    1,
    'the save went out',
  );
  // A FAILING save while the form is closed: the guard drops the late error.
  ctx.server.state.failRename = { status: 500, code: 'internal', message: 'Rename failed.' };
  node = await sessionsView.render('s1');
  await buttonsWithText(node, 'Rename')[0].dispatch('click');
  node = await sessionsView.render('s1');
  const input2 = byClass(node, 'search-field')[0];
  input2.value = 'Again';
  await input2.dispatch('input');
  let release3;
  ctx.server.state.gate = new Promise((r) => (release3 = r));
  const pending3 = buttonsWithText(node, 'Save')[0].dispatch('click');
  await flush();
  sessionsView.resetSessionDetailMode(); // the user leaves while the failing save flies
  release3();
  await pending3;
  await flush();
  ctx.server.state.gate = null;
  const settled = await sessionsView.render('s1');
  assert.equal(
    byClass(settled, 'chat-error').length,
    0,
    'the late error never touched a form the user left',
  );
  ctx.server.state.failRename = null;
  // Delete: gate it, watch 'Deleting…', and the confirmed tap lands back on the list.
  ctx.server.state.gate = null;
  node = await sessionsView.render('s1');
  await buttonsWithText(node, 'Delete')[0].dispatch('click');
  const armed = await sessionsView.render('s1');
  let release2;
  ctx.server.state.gate = new Promise((r) => (release2 = r));
  const pending2 = buttonsWithText(armed, 'Delete')[0].dispatch('click');
  await flush();
  const delBusy = await sessionsView.render('s1');
  assert.ok(buttonsWithText(delBusy, 'Deleting…').length >= 1, 'the busy verb is honest');
  release2();
  await pending2;
  await flush();
  assert.equal(fakeWin.location.hash, '#/sessions', 'the confirmed delete lands back on the list');
  ctx.server.state.gate = null;
});
