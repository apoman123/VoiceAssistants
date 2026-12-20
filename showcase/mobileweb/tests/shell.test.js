// Shell + extracted-view tests (F1, wave 1): the routing contract for every
// destination, the shared lib/ui.js helpers, and the two views extracted from app.js
// (views/chat.js, views/sessions.js) against a minimal fake DOM + fake shell context.
// No network, no browser: node:test only. The extracted views receive their shell
// references through attachShell(), so every test builds its own context.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_VIEW,
  isLoading,
  VIEWS,
  buildHash,
  initialViewState,
  parseHash,
  reduceViews,
} from '../lib/state.js';
import {
  backButton,
  el,
  emptyBlock,
  errorBlock,
  group,
  isUnauthorized,
  kvRow,
  loadingBlock,
  stateBlock,
} from '../lib/ui.js';
import * as chatView from '../views/chat.js';
import * as sessionsView from '../views/sessions.js';

// ── A minimal fake DOM ─────────────────────────────────────────────────
// Only what lib/ui.js and the extracted views touch: createElement, text nodes,
// class/text/attr/listener plumbing, append/children/parentElement, classList.toggle
// (the mode buttons), remove() (the approval overlay) and document-level listeners
// (the overlay's Escape key).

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
    for (const fn of list) fn(ev);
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
  _docListeners: new Map(),
  createElement: (tag) => new FakeEl(tag),
  createTextNode: (data) => new FakeText(data),
  getElementById: () => null,
  querySelectorAll: () => [],
  activeElement: null,
  addEventListener(type, fn) {
    if (!this._docListeners.has(type)) this._docListeners.set(type, []);
    this._docListeners.get(type).push(fn);
  },
  removeEventListener(type, fn) {
    const list = this._docListeners.get(type);
    if (list != null)
      this._docListeners.set(
        type,
        list.filter((f) => f !== fn),
      );
  },
  dispatchDoc(type, event = {}) {
    for (const fn of this._docListeners.get(type) ?? [])
      fn({ type, preventDefault() {}, ...event });
  },
};

const fakeWin = {
  location: { hash: '#/home', pathname: '/', search: '', origin: 'http://localhost' },
  navigator: { language: 'en-US' },
  sessionStorage: (() => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };
  })(),
  setInterval: () => 0,
  clearInterval: () => {},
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
const buttonsWithText = (root, text) =>
  findAll(root, (n) => n.tagName === 'BUTTON' && n.textContent.trim() === text);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// ── Fixtures ───────────────────────────────────────────────────────────

const SESSIONS = [
  {
    id: 's1',
    title: 'Alpha task',
    profile: 'edith',
    source: 'cli',
    lastActive: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-20T08:00:00Z',
  },
  {
    id: 's2',
    title: 'Beta session',
    profile: 'work',
    source: 'cli',
    lastActive: '2026-12-19T08:00:00Z',
    updatedAt: '2026-12-19T08:00:00Z',
  },
];

const SESSION_BODY = {
  session: { id: 's1', title: 'Alpha task', profile: 'edith' },
  messages: [
    { role: 'user', text: 'hello', at: '2026-12-20T07:58:00Z' },
    { role: 'assistant', text: 'hi there', at: '2026-12-20T07:59:00Z' },
  ],
};

/** A fake shell context: records every interaction, serves fixture bodies. */
function fakeCtx(apiOverrides = {}) {
  const calls = {
    render: 0,
    setViewState: [],
    retryView: [],
    saveExecMode: [],
    savePermMode: [],
    rename: [],
    del: [],
    promptRespond: [],
    promptAck: [],
    chatStream: [],
    agentChat: [],
    chatPrompts: 0,
    profiles: 0,
    sessions: 0,
    session: null,
  };
  const state = {
    route: { view: 'chat', param: null },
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
    connect: { url: '', token: '', phase: 'idle', error: null },
  };
  const api = {
    sessions: async () => {
      calls.sessions += 1;
      return { sessions: SESSIONS, warnings: [] };
    },
    session: async (id) => {
      calls.session = id;
      return SESSION_BODY;
    },
    renameSession: async (id, title, profile) => {
      calls.rename.push([id, title, profile]);
      return { ok: true };
    },
    deleteSession: async (id, profile) => {
      calls.del.push([id, profile]);
      return { ok: true };
    },
    profiles: async () => {
      calls.profiles += 1;
      return { profiles: [{ name: 'edith', current: true }, { name: 'work' }] };
    },
    chatPrompts: async () => {
      calls.chatPrompts += 1;
      return { prompts: [] };
    },
    promptRespond: async (payload) => {
      calls.promptRespond.push(payload);
      return { ok: true };
    },
    promptAck: async (sessionId, requestId) => {
      calls.promptAck.push([sessionId, requestId]);
      return { ok: true };
    },
    chatStream: async (body, opts = {}) => {
      calls.chatStream.push(body);
      return {
        terminal: { t: 'done', reply: 'pong', sessionId: 'new-1' },
        dead: false,
        text: 'pong',
      };
    },
    agentChat: async (body) => {
      calls.agentChat.push(body);
      return { reply: 'pong', sessionId: 's-agent' };
    },
    ...apiOverrides,
  };
  const ctx = {
    calls,
    state,
    api,
    render: () => {
      calls.render += 1;
    },
    // The same reducer the shell uses, so a view's phase machine behaves for real.
    setViewState: (view, action) => {
      calls.setViewState.push([view, action]);
      state.views = reduceViews(state.views, view, action);
    },
    retryView: (view) => {
      calls.retryView.push(view);
    },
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
    saveExecMode: (mode) => {
      calls.saveExecMode.push(mode);
    },
    savePermMode: (mode) => {
      calls.savePermMode.push(mode);
    },
  };
  return ctx;
}

/** Attach a fresh context to one extracted view module. */
function attach(view, ctx) {
  view.attachShell(ctx);
  return ctx;
}

/**
 * Attach one context to BOTH extracted modules: the sessions detail rides the chat
 * machinery (composer, notes, send), so the two modules must share one shell state.
 */
function attachBoth(ctx) {
  chatView.attachShell(ctx);
  sessionsView.attachShell(ctx);
  return ctx;
}

// ── Routing: every destination resolves (lib/state.js) ────────────────

const DESTINATIONS = [
  'home',
  'memory',
  'abilities',
  'model',
  'appearance',
  'speaking',
  'listening',
  'shortcuts',
  'settings',
  'sessions',
  'chat',
  'whatsnew',
  'profiles',
  'cron',
  'connect',
  'status',
];

test('VIEWS covers all 16 destinations (12 desktop + 4 phone-only)', () => {
  for (const view of DESTINATIONS) {
    assert.ok(VIEWS.includes(view), `${view} is a known view`);
  }
  assert.equal(DEFAULT_VIEW, 'home');
});

test('parseHash resolves every destination, with and without a param', () => {
  for (const view of DESTINATIONS) {
    assert.deepEqual(parseHash(`#/${view}`), { view, param: null }, view);
    assert.deepEqual(parseHash(`#/${view}/abc`), { view, param: 'abc' }, `${view}/abc`);
  }
  // The four wave-2 settings pages parse like any other view.
  for (const view of ['appearance', 'speaking', 'listening', 'shortcuts']) {
    assert.equal(parseHash(`#/${view}`).view, view);
  }
});

test('buildHash round-trips every destination through parseHash', () => {
  for (const view of DESTINATIONS) {
    assert.deepEqual(parseHash(buildHash(view)), { view, param: null });
  }
  assert.equal(buildHash('sessions', 's1'), '#/sessions/s1');
  assert.equal(buildHash('nope'), `#/${DEFAULT_VIEW}`);
});

test('reduceViews carries the new views through the state machine', () => {
  let views = {};
  for (const view of ['appearance', 'speaking', 'listening', 'shortcuts']) {
    views = reduceViews(views, view, { type: 'load' });
    assert.equal(views[view].phase, 'loading');
    views = reduceViews(views, view, { type: 'ready', data: { ok: true } });
    assert.equal(views[view].phase, 'ready');
    views = reduceViews(views, view, { type: 'error', error: { code: 'network' } });
    assert.equal(views[view].phase, 'error');
    views = reduceViews(views, view, { type: 'reset' });
    assert.deepEqual(views[view], initialViewState());
  }
});

// ── lib/ui.js helpers (fake DOM) ───────────────────────────────────────

test('el: class, text, listeners, attributes, boolean attrs, flattened children', () => {
  let clicks = 0;
  const node = el(
    'div',
    {
      class: 'card',
      'data-kind': 'x',
      'aria-hidden': true,
      hidden: false,
      onclick: () => (clicks += 1),
    },
    'a',
    42,
    null,
    false,
    el('span', { text: 'b' }),
    [el('i', { text: 'c' })],
  );
  assert.equal(node.className, 'card');
  assert.equal(node.getAttribute('data-kind'), 'x');
  assert.equal(node.getAttribute('aria-hidden'), '');
  assert.equal(node.getAttribute('hidden'), null, 'false attributes are skipped');
  assert.equal(node.textContent, 'a42bc');
  assert.equal(node.children.length, 2, 'strings/numbers became text, the arrays flattened');
  node.dispatch('click');
  assert.equal(clicks, 1);
});

test('stateBlock: spinner only while loading; the action button needs label + handler', () => {
  const loading = stateBlock('loading', 'Wait');
  assert.equal(loading.getAttribute('data-kind'), 'loading');
  assert.equal(byClass(loading, 'spinner').length, 1);
  const empty = stateBlock('empty', 'Nothing', 'Add one first.');
  assert.equal(byClass(empty, 'spinner').length, 0);
  assert.equal(empty.textContent.includes('Add one first.'), true);
  const withAction = stateBlock('empty', 'T', 'M', 'Go', () => {});
  assert.equal(buttonsWithText(withAction, 'Go').length, 1);
  const noHandler = stateBlock('empty', 'T', 'M', 'Go', null);
  assert.equal(buttonsWithText(noHandler, 'Go').length, 0);
});

test('errorBlock: 401s read as pairing required; network and typed errors carry their message', () => {
  const pairing = errorBlock({ code: 'unauthorized', message: 'x' }, () => {});
  assert.equal(pairing.textContent.includes('Pairing required'), true);
  assert.equal(buttonsWithText(pairing, 'Try again').length, 1);
  const byStatus = errorBlock({ status: 401 }, null);
  assert.equal(byStatus.textContent.includes('Pairing required'), true);
  assert.equal(buttonsWithText(byStatus, 'Try again').length, 0, 'no retry, no button');
  const network = errorBlock({ code: 'network' }, null);
  assert.equal(network.textContent.includes('Could not reach the desktop server.'), true);
  const typed = errorBlock({ code: 'boom', message: 'It failed.' }, null);
  assert.equal(typed.textContent.includes('It failed.'), true);
});

test('emptyBlock / loadingBlock / group / kvRow / isUnauthorized / backButton', () => {
  const empty = emptyBlock('No sessions', 'Send one.');
  assert.equal(empty.getAttribute('data-kind'), 'empty');
  assert.equal(empty.textContent.includes('Send one.'), true);
  const loading = loadingBlock('Loading…');
  assert.equal(loading.getAttribute('data-kind'), 'loading');
  assert.equal(loadingBlock().textContent.includes('Loading…'), true);
  const g = group(el('div', { text: 'r1' }), el('div', { text: 'r2' }));
  assert.equal(g.className, 'group');
  assert.equal(g.children.length, 2);
  assert.equal(kvRow('Key', null), null);
  assert.equal(kvRow('Key', ''), null);
  const pair = kvRow('Key', 'Value');
  assert.equal(pair[0].tagName, 'DT');
  assert.equal(pair[1].tagName, 'DD');
  assert.equal(pair[1].textContent, 'Value');
  assert.equal(isUnauthorized({ code: 'unauthorized' }), true);
  assert.equal(isUnauthorized({ status: 401 }), true);
  assert.equal(isUnauthorized({ code: 'network' }), false);
  assert.equal(isUnauthorized(null), false);
  const back = backButton('#/sessions');
  assert.equal(back.className, 'back-btn');
  assert.equal(back.getAttribute('href'), '#/sessions');
  assert.equal(back.getAttribute('aria-label'), 'Back');
  assert.equal(back.textContent, '‹');
});

test('the extracted views honour the view contract (render + attachShell exports)', () => {
  for (const view of [chatView, sessionsView]) {
    assert.equal(typeof view.render, 'function', 'render(param) is exported');
    assert.equal(typeof view.attachShell, 'function', 'attachShell(ctx) is exported');
  }
  assert.equal(typeof chatView.approveRun, 'function');
  assert.equal(typeof chatView.setStreamBodyNode, 'function');
  assert.equal(typeof chatView.getComposerInput, 'function');
  assert.equal(typeof chatView.loadChatProfiles, 'function');
  assert.equal(typeof sessionsView.resetSessionDetailMode, 'function');
});

// ── views/sessions.js ──────────────────────────────────────────────────

test('sessions list: search, chips, rows, count and the new-chat link', async () => {
  const ctx = attachBoth(fakeCtx());
  const node = await sessionsView.render(null);
  assert.equal(byClass(node, 'search-field').length, 1);
  const chips = byClass(node, 'filter-chip').map((c) => c.textContent);
  assert.deepEqual(chips, ['All', 'edith', 'work']);
  assert.equal(byClass(node, 'row').length, 2);
  assert.equal(node.textContent.includes('Alpha task'), true);
  assert.equal(node.textContent.includes('Beta session'), true);
  assert.equal(byClass(node, 'count-pill')[0].textContent, '2');
  assert.equal(byClass(node, 'new-chat-btn')[0].getAttribute('href'), '#/chat');
  assert.equal(ctx.calls.sessions, 1);
});

test('sessions list: the empty state and the profile warnings', async () => {
  const ctx = fakeCtx();
  ctx.api.sessions = async () => ({ sessions: [], warnings: ['work'] });
  attachBoth(ctx);
  ctx.state.sessionsWarnings = ['work']; // the render sets it from the body; pre-set for the note
  const node = await sessionsView.render(null);
  assert.equal(node.textContent.includes('No sessions yet'), true);
  assert.equal(byClass(node, 'new-chat-btn').length, 1);
});

test('sessions list: a failed read shows the error block; its retry resets the view', async () => {
  const ctx = fakeCtx();
  ctx.api.sessions = async () => {
    throw { code: 'network', message: 'down' };
  };
  attachBoth(ctx);
  const node = await sessionsView.render(null);
  assert.equal(byClass(node, 'state')[0].getAttribute('data-kind'), 'error');
  buttonsWithText(node, 'Try again')[0].dispatch('click');
  assert.deepEqual(ctx.calls.retryView, ['sessions']);
});

test('sessions list: the search field and the profile chips filter + re-render', async () => {
  const ctx = attachBoth(fakeCtx());
  const node = await sessionsView.render(null);
  // Type in the search field: the filter updates and the shell re-renders.
  const search = byClass(node, 'search-field')[0];
  search.value = 'beta';
  search.dispatch('input');
  assert.equal(ctx.state.filters.query, 'beta');
  assert.ok(ctx.calls.render >= 1);
  ctx.state.filters.query = '';
  // Tap the 'work' chip: only Beta survives; tapping again clears the pick.
  const workChip = buttonsWithText(node, 'work')[0];
  workChip.dispatch('click');
  assert.equal(ctx.state.filters.profile, 'work');
  const fresh = await sessionsView.render(null);
  assert.equal(byClass(fresh, 'row').length, 1);
  assert.equal(fresh.textContent.includes('Beta session'), true);
  const workChip2 = buttonsWithText(fresh, 'work')[0];
  // el() writes a boolean true attribute as the empty string (the pre-extraction
  // behavior verbatim), so the pressed chip carries aria-pressed="" and the
  // unpressed ones carry no attribute at all.
  assert.equal(workChip2.getAttribute('aria-pressed'), '');
  workChip2.dispatch('click');
  assert.equal(ctx.state.filters.profile, null);
});

test('session detail: head, bubbles, read-aloud, composer and the prompt rehydrate', async () => {
  const ctx = attachBoth(fakeCtx());
  fakeWin.location.hash = '#/sessions/s1';
  const node = await sessionsView.render('s1');
  assert.equal(ctx.calls.session, 's1');
  assert.equal(byClass(node, 'detail-title')[0].textContent, 'Alpha task');
  const bubbles = byClass(node, 'bubble');
  assert.equal(bubbles.length, 2);
  assert.equal(bubbles[0].getAttribute('data-role'), 'user');
  assert.equal(bubbles[1].getAttribute('data-role'), 'assistant');
  assert.equal(byClass(node, 'bubble-speak').length, 1, 'assistant bubbles read aloud');
  assert.equal(byClass(node, 'composer-input').length, 1);
  assert.equal(buttonsWithText(node, 'Rename').length, 1);
  assert.equal(buttonsWithText(node, 'Delete').length, 1);
  assert.equal(byClass(node, 'back-btn')[0].getAttribute('href'), '#/sessions');
  await flush();
  assert.equal(ctx.calls.chatPrompts, 1, 'the open prompts rehydrate once per mount');
});

test('session detail: a 404 reads as "session is gone"; a 401 as pairing required', async () => {
  const ctx404 = fakeCtx();
  ctx404.api.session = async () => {
    throw { code: 'http_404', status: 404 };
  };
  attach(sessionsView, ctx404);
  const notFound = await sessionsView.render('gone');
  assert.equal(byClass(notFound, 'detail-title')[0].textContent, 'Session not found');
  assert.equal(notFound.textContent.includes('This session is gone'), true);

  const ctx401 = fakeCtx();
  ctx401.api.session = async () => {
    throw { code: 'unauthorized', status: 401 };
  };
  attach(sessionsView, ctx401);
  const denied = await sessionsView.render('s1');
  assert.equal(denied.textContent.includes('Pairing required'), true);
  assert.equal(buttonsWithText(denied, 'Try again').length, 0, 'pairing errors offer no retry');
});

test('session detail rename: inline form, Enter saves, the cache + list reset', async () => {
  const ctx = attachBoth(fakeCtx());
  ctx.state.sessionCache = { key: 'session:s1', phase: 'ready', body: SESSION_BODY };
  const node = await sessionsView.render('s1');
  buttonsWithText(node, 'Rename')[0].dispatch('click'); // opens the inline form
  assert.ok(ctx.calls.render >= 1);
  const fresh = await sessionsView.render('s1');
  const input = byClass(fresh, 'search-field')[0];
  assert.equal(input.getAttribute('aria-label'), 'Session title');
  input.value = 'Renamed task';
  input.dispatch('input');
  input.dispatch('keydown', { key: 'Enter', isComposing: false }); // Enter saves
  await flush();
  assert.deepEqual(ctx.calls.rename, [['s1', 'Renamed task', 'edith']]);
  assert.equal(ctx.state.sessionCache, null, 'the transcript cache dropped for a refetch');
  assert.ok(
    ctx.calls.setViewState.some(([view, action]) => view === 'sessions' && action.type === 'reset'),
  );
  const after = await sessionsView.render('s1');
  assert.equal(buttonsWithText(after, 'Rename').length, 1, 'the form closed after the save');
});

test('session detail rename: an empty title warns inline instead of writing', async () => {
  const ctx = attachBoth(fakeCtx());
  const node = await sessionsView.render('s1');
  buttonsWithText(node, 'Rename')[0].dispatch('click');
  const fresh = await sessionsView.render('s1');
  const input = byClass(fresh, 'search-field')[0];
  input.value = '   ';
  input.dispatch('input');
  buttonsWithText(fresh, 'Save')[0].dispatch('click');
  await flush();
  assert.equal(ctx.calls.rename.length, 0);
  const warned = await sessionsView.render('s1');
  assert.equal(warned.textContent.includes('Enter a title first.'), true);
  // Cancel closes the form without a write.
  buttonsWithText(warned, 'Cancel')[0].dispatch('click');
  const closed = await sessionsView.render('s1');
  assert.equal(buttonsWithText(closed, 'Rename').length, 1);
});

test('session detail delete: the confirm writes, then lands back on the list', async () => {
  const ctx = attachBoth(fakeCtx());
  fakeWin.location.hash = '#/sessions/s1';
  const node = await sessionsView.render('s1');
  buttonsWithText(node, 'Delete')[0].dispatch('click'); // arms the confirm
  const armed = await sessionsView.render('s1');
  assert.equal(armed.textContent.includes('Delete this session?'), true);
  buttonsWithText(armed, 'Delete')[0].dispatch('click'); // the confirmed tap
  await flush();
  assert.deepEqual(ctx.calls.del, [['s1', 'edith']]);
  assert.equal(fakeWin.location.hash, '#/sessions', 'the list is the honest place to land');
});

test('resetSessionDetailMode drops a half-open form when the route leaves', async () => {
  const ctx = attachBoth(fakeCtx());
  const node = await sessionsView.render('s1');
  buttonsWithText(node, 'Rename')[0].dispatch('click');
  const open = await sessionsView.render('s1');
  assert.equal(byClass(open, 'search-field').length >= 1, true);
  sessionsView.resetSessionDetailMode();
  const closed = await sessionsView.render('s1');
  assert.equal(buttonsWithText(closed, 'Rename').length, 1, 'back to the action row');
});

// ── views/chat.js ──────────────────────────────────────────────────────

test('new chat: head, profile picker, empty state, composer dock + mode row', async () => {
  const ctx = attach(chatView, fakeCtx());
  fakeWin.location.hash = '#/chat';
  const node = await chatView.render();
  assert.equal(byClass(node, 'detail-title')[0].textContent, 'New chat — Hermes Agent');
  assert.equal(node.textContent.includes('Say hello'), true);
  // The picker: CLI default + the two fixture profiles.
  const select = byClass(node, 'chat-profile-select')[0];
  assert.ok(select != null);
  assert.equal(select.children.length, 3);
  // The composer: field, mic (disabled without a dictation API), send.
  const input = byClass(node, 'composer-input')[0];
  assert.equal(input.getAttribute('aria-label'), 'Message');
  assert.equal(byClass(node, 'composer-mic')[0].getAttribute('disabled'), '');
  assert.equal(buttonsWithText(node, 'Send').length, 1);
  // The mode row: the permission picker + the run-target toggle.
  const perm = byClass(node, 'composer-perm-select')[0];
  assert.equal(perm.children.length, 3);
  const desktop = buttonsWithText(node, '🖥 Desktop')[0];
  const phone = buttonsWithText(node, '📱 Phone')[0];
  assert.equal(desktop.getAttribute('aria-pressed'), 'true');
  assert.equal(phone.getAttribute('aria-pressed'), 'false');
  assert.equal(ctx.state.chat.key, null);
});

test('the shell reads the composer through getComposerInput; the stream node via setStreamBodyNode', async () => {
  attach(chatView, fakeCtx());
  const node = await chatView.render();
  const input = byClass(node, 'composer-input')[0];
  assert.equal(chatView.getComposerInput(), input, 'the mounted field is the one dictation reads');
  const body = new FakeEl('div');
  chatView.setStreamBodyNode(body);
  chatView.setStreamBodyNode(null); // clearing is safe
  assert.equal(typeof chatView.setStreamBodyNode, 'function');
});

test('send (hermes): the stream folds the reply, clears the send and jumps to the new session', async () => {
  const ctx = attach(chatView, fakeCtx());
  fakeWin.location.hash = '#/chat';
  const node = await chatView.render();
  const input = byClass(node, 'composer-input')[0];
  input.value = 'hello there';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.calls.chatStream.length, 1);
  assert.deepEqual(
    { text: ctx.calls.chatStream[0].text, sessionId: ctx.calls.chatStream[0].sessionId },
    { text: 'hello there', sessionId: null },
  );
  assert.equal(ctx.state.chat.key, null, 'the send settled');
  assert.equal(ctx.state.sessionCache.phase, 'ready');
  assert.equal(ctx.state.sessionCache.body.messages.length, 2);
  assert.equal(ctx.state.sessionCache.body.session.id, 'new-1');
  assert.equal(fakeWin.location.hash, '#/sessions/new-1', 'the CLI stored it: open the session');
});

test('send: delta frames patch the captured stream body in place (§3.3)', async () => {
  const ctx = fakeCtx();
  ctx.api.chatStream = async (body, opts = {}) => {
    ctx.calls.chatStream.push(body);
    opts.onFrame?.({ t: 'start' });
    opts.onFrame?.({ t: 'delta', text: 'pon' });
    opts.onFrame?.({ t: 'delta', text: 'g' });
    return { terminal: { t: 'done', reply: 'pong', sessionId: null }, dead: false, text: 'pong' };
  };
  attach(chatView, ctx);
  fakeWin.location.hash = '#/chat';
  const node = await chatView.render();
  const bodyNode = new FakeEl('div');
  bodyNode.isConnected = true;
  chatView.setStreamBodyNode(bodyNode);
  const input = byClass(node, 'composer-input')[0];
  input.value = 'hi';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(bodyNode.textContent, 'pong', 'the deltas landed in the live bubble');
  assert.equal(fakeWin.location.hash, '#/chat', 'no session id: the view stays put');
});

test('send: a dead stream shows the honest connection-lost note, never a retry (§3.4)', async () => {
  const ctx = fakeCtx();
  ctx.api.chatStream = async (body) => {
    ctx.calls.chatStream.push(body);
    return { terminal: null, dead: true, text: 'part' };
  };
  attach(chatView, ctx);
  const node = await chatView.render();
  const input = byClass(node, 'composer-input')[0];
  input.value = 'hi';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.state.chat.sending, false);
  assert.equal(ctx.state.chat.error, null);
  assert.equal(ctx.state.chat.note.href, '#/sessions');
});

test('send: a terminal error frame lands on the inline error note', async () => {
  const ctx = fakeCtx();
  ctx.api.chatStream = async (body) => {
    ctx.calls.chatStream.push(body);
    return {
      terminal: { t: 'error', code: 'internal', message: 'The agent hit an error.' },
      dead: false,
    };
  };
  attach(chatView, ctx);
  const node = await chatView.render();
  byClass(node, 'composer-input')[0].value = 'hi';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.state.chat.error.message, 'The agent hit an error.');
  assert.equal(ctx.state.chat.sending, false);
});

test('send: a non-hermes provider keeps the one-shot agents route', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.state.activeProvider = 'codex';
  const node = await chatView.render();
  byClass(node, 'composer-input')[0].value = 'hi';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.calls.chatStream.length, 0, 'the stream route is hermes-only');
  assert.equal(ctx.calls.agentChat.length, 1);
  assert.equal(ctx.state.sessionCache.body.session.id, 's-agent');
  assert.equal(fakeWin.location.hash, '#/sessions/s-agent');
});

test('phone mode: the reply’s phone-run snippets execute and ride back as one follow-up', async () => {
  const ctx = fakeCtx();
  let call = 0;
  ctx.api.chatStream = async (body) => {
    ctx.calls.chatStream.push(body);
    call += 1;
    if (call === 1) {
      return {
        terminal: {
          t: 'done',
          reply: 'Sure:\n```phone-run\nconsole.log(21 * 2);\n```\nDone.',
          sessionId: 's-phone',
        },
        dead: false,
      };
    }
    return { terminal: { t: 'done', reply: 'Got it.', sessionId: 's-phone' }, dead: false };
  };
  attach(chatView, ctx);
  ctx.state.execMode = 'phone';
  const node = await chatView.render();
  byClass(node, 'composer-input')[0].value = 'run it';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  await flush();
  assert.equal(ctx.calls.chatStream.length, 2, 'the feedback rode back as round 2');
  assert.equal(
    ctx.calls.chatStream[1].text.includes('42'),
    true,
    'the sandbox output is in the feedback',
  );
  assert.equal(ctx.state.execNote, null, 'the running note cleared');
});

test('approveRun: auto runs straight through; supervised asks (Run / Cancel / backdrop / Escape)', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.state.permMode = 'auto';
  assert.equal(await chatView.approveRun('print(1)'), true);
  assert.equal(fakeDoc.body.children.length, 0, 'auto mode never builds the overlay');

  ctx.state.permMode = 'supervised';
  // Run.
  let pending = chatView.approveRun('print(2)');
  await flush();
  let overlay = byClass(fakeDoc.body, 'exec-approve-overlay')[0];
  assert.ok(overlay != null, 'the overlay is on the body');
  assert.equal(overlay.textContent.includes('Run this code on your phone?'), true);
  assert.equal(overlay.textContent.includes('print(2)'), true);
  buttonsWithText(overlay, 'Run')[0].dispatch('click');
  assert.equal(await pending, true);
  assert.equal(fakeDoc.body.children.length, 0, 'the overlay came off');

  // Cancel.
  pending = chatView.approveRun('print(3)');
  await flush();
  overlay = byClass(fakeDoc.body, 'exec-approve-overlay')[0];
  buttonsWithText(overlay, 'Cancel')[0].dispatch('click');
  assert.equal(await pending, false);

  // Backdrop click.
  pending = chatView.approveRun('print(4)');
  await flush();
  overlay = byClass(fakeDoc.body, 'exec-approve-overlay')[0];
  overlay.dispatch('click', { target: overlay });
  assert.equal(await pending, false);

  // Escape.
  pending = chatView.approveRun('print(5)');
  await flush();
  fakeDoc.dispatchDoc('keydown', { key: 'Escape' });
  assert.equal(await pending, false);
  assert.equal(fakeDoc.body.children.length, 0);
});

test('the run-target toggle switches in place and persists; the permission pick normalizes', async () => {
  const ctx = attach(chatView, fakeCtx());
  const node = await chatView.render();
  const phone = buttonsWithText(node, '📱 Phone')[0];
  phone.dispatch('click');
  assert.equal(ctx.state.execMode, 'phone');
  assert.deepEqual(ctx.calls.saveExecMode, ['phone']);
  assert.equal(phone.getAttribute('aria-pressed'), 'true');
  assert.equal(phone.className.includes('active'), true);
  const desktop = buttonsWithText(node, '🖥 Desktop')[0];
  assert.equal(desktop.getAttribute('aria-pressed'), 'false');
  // Tapping the active one is a no-op.
  phone.dispatch('click');
  assert.deepEqual(ctx.calls.saveExecMode, ['phone']);
  // The permission select normalizes through lib/perm.js and persists.
  const perm = byClass(node, 'composer-perm-select')[0];
  perm.value = ' Full ';
  perm.dispatch('change');
  assert.equal(ctx.state.permMode, 'full');
  assert.deepEqual(ctx.calls.savePermMode, ['full']);
});

test('the mic drives dictation state (listening class + start/stop)', async () => {
  const ctx = attach(chatView, fakeCtx());
  fakeWin.SpeechRecognition = function FakeRecognition() {};
  try {
    let node = await chatView.render();
    const mic = byClass(node, 'composer-mic')[0];
    assert.equal(mic.getAttribute('disabled'), null, 'a dictation API enables the mic');
    mic.dispatch('click');
    assert.equal(ctx.state.voice.listening, true);
    assert.equal(ctx.dictation.started, 1);
    node = await chatView.render();
    assert.equal(byClass(node, 'composer-mic')[0].className.includes('listening'), true);
    byClass(node, 'composer-mic')[0].dispatch('click');
    assert.equal(ctx.state.voice.listening, false);
    assert.equal(ctx.dictation.stopped, 1);
    // A start failure reports the reason inline.
    ctx.dictation.start = () => false;
    byClass(node, 'composer-mic')[0].dispatch('click');
    assert.equal(ctx.state.voice.error, 'dictation_unavailable');
  } finally {
    delete fakeWin.SpeechRecognition;
  }
});

test('the voice error note renders every dictation failure reason', async () => {
  const ctx = attach(chatView, fakeCtx());
  const expectations = [
    ['not-allowed', 'Microphone access was denied'],
    ['no-speech', 'No speech heard'],
    ['audio-capture', 'No microphone found'],
    ['dictation_unavailable', 'This browser cannot dictate'],
    ['dictation_start_failed', 'Dictation could not start'],
    ['whatever', 'Dictation failed'],
  ];
  for (const [reason, expected] of expectations) {
    ctx.state.voice.error = reason;
    const node = await chatView.render();
    assert.equal(
      byClass(node, 'chat-error').some((n) => n.textContent.includes(expected)),
      true,
      reason,
    );
  }
  ctx.state.voice.error = null;
});

test('prompt cards: an approval answers through the API and drops; the ack rides once', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'approval',
        id: 'p1',
        command: 'rm -rf build',
        description: 'Delete the build folder?',
        choices: ['once', 'session', 'always', 'deny'],
        requestId: 'r1',
        sessionId: 's-1',
        busy: false,
        error: null,
      },
    ],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await chatView.render();
  const card = byClass(node, 'prompt-card')[0];
  assert.equal(card.getAttribute('data-kind'), 'approval');
  assert.equal(card.textContent.includes('Approval required'), true);
  assert.equal(card.textContent.includes('rm -rf build'), true);
  await flush();
  assert.deepEqual(ctx.calls.promptAck, [['s-1', 'r1']], 'the courtesy ack fired once');
  buttonsWithText(card, 'once')[0].dispatch('click');
  await flush();
  assert.deepEqual(ctx.calls.promptRespond, [{ id: 'p1', result: { choice: 'once' } }]);
  assert.equal(ctx.state.prompts.items.length, 0, 'the settled card dropped');
});

test('prompt cards: a batch offers Deny all / Allow all riding all:true', async () => {
  const ctx = attach(chatView, fakeCtx());
  const approval = (id) => ({
    kind: 'approval',
    id,
    command: `cmd ${id}`,
    description: '',
    choices: ['once', 'deny'],
    requestId: null,
    sessionId: null,
    busy: false,
    error: null,
  });
  ctx.state.prompts = {
    key: 'chat:new',
    items: [approval('p1'), approval('p2')],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await chatView.render();
  assert.equal(buttonsWithText(node, 'Deny all').length, 2);
  buttonsWithText(node, 'Deny all')[0].dispatch('click');
  await flush();
  assert.deepEqual(ctx.calls.promptRespond, [{ id: 'p1', result: { choice: 'deny', all: true } }]);
  assert.equal(ctx.state.prompts.items.length, 0, 'every approval card dropped');
});

test('prompt cards: a clarify batch collects choices + locks and submits once', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'clarify',
        id: 'c1',
        questions: [
          { qid: 'q0', question: 'Pick one', choices: ['a', 'b'], multiSelect: true },
          { qid: 'q1', question: 'Pick another', choices: ['c', 'd'], multiSelect: false },
        ],
        answers: {},
        sel: {},
        busy: false,
        error: null,
      },
    ],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await chatView.render();
  assert.equal(node.textContent.includes('The agent has 2 questions'), true);
  buttonsWithText(node, 'a')[0].dispatch('click'); // multi-select toggle
  buttonsWithText(node, 'b')[0].dispatch('click'); // the multi question needs >= 2 picks
  buttonsWithText(node, 'c')[0].dispatch('click'); // the lone single-select answer
  await flush();
  // Rebuild so the send gate reads the fresh selection state.
  const fresh = await chatView.render();
  const send = buttonsWithText(fresh, 'Send answers')[0];
  assert.equal(send.getAttribute('disabled'), null, 'both questions answered → sendable');
  send.dispatch('click');
  await flush();
  assert.equal(ctx.calls.promptRespond.length, 1);
  const payload = ctx.calls.promptRespond[0];
  assert.equal(payload.id, 'c1');
  assert.deepEqual(payload.locks, [
    { question_id: 'q0', answer: '["a","b"]' },
    { question_id: 'q1', answer: 'c' },
  ]);
  assert.deepEqual(payload.result, {
    answers: { q0: '["a","b"]', q1: 'c' },
    outcome: 'submitted',
  });
  assert.equal(ctx.state.prompts.items.length, 0);
});

test('prompt cards: a lone single-select choice answers at once; a failed answer shows inline', async () => {
  const ctx = fakeCtx();
  ctx.api.promptRespond = async (payload) => {
    ctx.calls.promptRespond.push(payload);
    throw { code: 'not_found', message: 'That prompt is gone.' };
  };
  attach(chatView, ctx);
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'clarify',
        id: 'c9',
        questions: [{ qid: 'q0', question: 'Sure?', choices: ['yes', 'no'], multiSelect: false }],
        answers: {},
        sel: {},
        busy: false,
        error: null,
      },
    ],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await chatView.render();
  buttonsWithText(node, 'yes')[0].dispatch('click');
  await flush();
  assert.deepEqual(ctx.calls.promptRespond, [
    { id: 'c9', result: { answers: { q0: 'yes' }, outcome: 'submitted' } },
  ]);
  assert.equal(ctx.state.prompts.items.length, 1, 'the card stayed');
  assert.equal(ctx.state.prompts.items[0].error.message, 'That prompt is gone.');
  const errored = await chatView.render();
  assert.equal(byClass(errored, 'prompt-error')[0].textContent, 'That prompt is gone.');
});

test('the chat notes render from state: error, dead-stream link, exec note, cancelled note', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.state.chat = {
    key: 'chat:new',
    sending: false,
    error: { code: 'x', message: 'The send failed.' },
    stream: null,
    note: { href: '#/sessions/s1' },
  };
  ctx.state.execNote = { key: 'chat:new', text: 'Running 1 snippet on this phone…' };
  // The stack only renders while a card is open — the note rides above the composer.
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'approval',
        id: 'p-note',
        command: 'ls',
        description: '',
        choices: ['once', 'deny'],
        requestId: null,
        sessionId: null,
        busy: false,
        error: null,
      },
    ],
    note: 'The approval was cancelled (not refused).',
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await chatView.render();
  assert.equal(byClass(node, 'chat-error')[0].textContent, 'The send failed.');
  const lost = byClass(node, 'chat-lost-note')[0];
  assert.equal(lost.textContent.includes('Connection lost.'), true);
  const link = findAll(lost, (n) => n.tagName === 'A')[0];
  assert.equal(link.getAttribute('href'), '#/sessions/s1');
  assert.equal(byClass(node, 'chat-exec-note')[0].textContent, 'Running 1 snippet on this phone…');
  assert.equal(
    byClass(node, 'prompt-note')[0].textContent,
    'The approval was cancelled (not refused).',
  );
});

test('the pending bubble shows the live text while a send is in flight (§3.3)', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.state.chat = {
    key: 'chat:new',
    sending: true,
    error: null,
    stream: { text: 'streaming…', controller: new AbortController() },
    note: null,
  };
  const node = await chatView.render();
  const pending = byClass(node, 'bubble')[0];
  assert.equal(pending.className.includes('pending'), true);
  assert.equal(pending.className.includes('streaming'), true);
  assert.equal(byClass(pending, 'bubble-body')[0].textContent, 'streaming…');
  // Without deltas the bubble says "Thinking…".
  ctx.state.chat.stream = { text: '', controller: new AbortController() };
  const plain = await chatView.render();
  assert.equal(byClass(plain, 'bubble-body')[0].textContent, 'Thinking…');
  // A send for another view key never leaks into this one.
  ctx.state.chat = { key: 'session:s1', sending: true, error: null, stream: null, note: null };
  const other = await chatView.render();
  assert.equal(byClass(other, 'bubble').length, 0);
});

test('loadChatProfiles caches once and degrades to no picker', async () => {
  const ctx = attach(chatView, fakeCtx());
  const first = await chatView.loadChatProfiles();
  assert.equal(first.length, 2);
  assert.equal(ctx.calls.profiles, 1);
  const second = await chatView.loadChatProfiles();
  assert.equal(ctx.calls.profiles, 1, 'the cache answered the second call');
  assert.deepEqual(second, first);
  // A failing read degrades to [] (the CLI default rides the chat).
  const ctx2 = fakeCtx();
  ctx2.api.profiles = async () => {
    throw { code: 'network' };
  };
  attach(chatView, ctx2);
  assert.deepEqual(await chatView.loadChatProfiles(), []);
  assert.equal(ctx2.state.profilesCache.phase, 'error');
});

test('the sessions detail rides the chat composer: sending from a transcript resumes the session', async () => {
  const ctx = attachBoth(fakeCtx());
  fakeWin.location.hash = '#/sessions/s1';
  const node = await sessionsView.render('s1');
  const input = byClass(node, 'composer-input')[0];
  input.value = 'keep talking';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.calls.chatStream.length, 1);
  assert.equal(ctx.calls.chatStream[0].sessionId, 's1', 'the CLI resumes the session by id');
  assert.equal(ctx.calls.chatStream[0].profile, 'edith');
});
// ── Coverage closure: wire frames, stream cancels, failure paths ──────

test('isLoading reads the phase machine', () => {
  assert.equal(isLoading({ phase: 'loading' }), true);
  assert.equal(isLoading({ phase: 'ready' }), false);
  assert.equal(isLoading({ phase: 'idle' }), false);
  assert.equal(isLoading({ phase: 'error' }), false);
});

test('restorePrompts rehydrates wire frames through normalizePromptFrame', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.api.chatPrompts = async () => ({
    prompts: [
      {
        id: 'w1',
        method: 'approval',
        params: {
          command: 'ls',
          description: 'List?',
          choices: ['once', 'deny'],
          request_id: 'r-w',
          session_id: 's-w',
        },
      },
      { id: 'w2', method: 'approval', params: { smart_denied: true } },
      { id: 'w3', method: 'approval', params: { command: 'cmd-only' } },
      {
        id: 'w4',
        method: 'clarify',
        params: {
          questions: [
            { question_id: 'qX', question: 'Sure?', choices: ['yes', 'no'] },
            { question: 'Second?' },
          ],
        },
      },
      {
        id: 'w5',
        method: 'clarify',
        params: { question: 'One?', choices: ['a'], multi_select: true },
      },
      null, // junk entries are skipped
    ],
  });
  ctx.state.prompts.note = 'stale note';
  ctx.state.prompts.key = 'chat:new'; // the guard compares the key after the fetch
  await chatView.restorePrompts('chat:new', 's-w');
  const items = ctx.state.prompts.items;
  assert.equal(items.length, 5);
  assert.deepEqual(items[0].choices, ['once', 'deny']);
  assert.equal(items[0].requestId, 'r-w');
  assert.equal(items[0].sessionId, 's-w');
  assert.deepEqual(items[1].choices, ['once', 'deny'], 'smart_denied defaults');
  assert.equal(items[2].description, 'cmd-only', 'the description falls back to the command');
  assert.deepEqual(items[2].choices, ['once', 'session', 'always', 'deny']);
  assert.equal(items[3].questions[0].qid, 'qX');
  assert.equal(items[3].questions[1].qid, 'q1', 'the index fallback names the second question');
  assert.equal(items[4].questions[0].multiSelect, true, 'multi_select rides the params');
  // The restore path pushes entries directly; the stale-note clearing lives in
  // addPromptCard (the stream path), so a restore leaves any note alone.
  assert.equal(ctx.state.prompts.note, 'stale note');
  // A second non-forced call is a no-op; a forced re-read never duplicates ids.
  await chatView.restorePrompts('chat:new', 's-w');
  assert.equal(items.length, 5);
  await chatView.restorePrompts('chat:new', 's-w', { force: true });
  assert.equal(items.length, 5, 'duplicates never stack');
  // A null sessionId never reads.
  await chatView.restorePrompts('chat:new', null);
  assert.equal(ctx.state.prompts.items.length, 5);
});

test('restorePrompts degrades on a dead gateway read', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.api.chatPrompts = async () => {
    throw { code: 'gateway_unavailable', message: 'Down.' };
  };
  await chatView.restorePrompts('chat:new', 's-w'); // never throws
  assert.deepEqual(ctx.state.prompts.items, []);
});

test('stream prompt frames open cards; cancels drop them (§4.4)', async () => {
  const ctx = fakeCtx();
  ctx.api.chatStream = async (body, opts = {}) => {
    ctx.calls.chatStream.push(body);
    const frame = { t: 'prompt', id: 'p-stream', method: 'approval', params: { command: 'x' } };
    opts.onFrame?.(frame);
    opts.onFrame?.(frame); // the same id twice: one card
    opts.onFrame?.({ t: 'prompt_cancel', id: 'p-stream' });
    opts.onFrame?.({
      t: 'prompt',
      id: 'p2',
      method: 'approval',
      params: { command: 'y' },
    });
    opts.onFrame?.({ t: 'approvals_cancelled', request_ids: ['p2'] });
    return { terminal: { t: 'done', reply: 'ok', sessionId: null }, dead: false };
  };
  attach(chatView, ctx);
  fakeWin.location.hash = '#/chat';
  const node = await chatView.render();
  byClass(node, 'composer-input')[0].value = 'hi';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.state.prompts.items.length, 0, 'the cards opened once, then were cancelled');
  assert.equal(ctx.state.prompts.note, 'The approval was cancelled (not refused).');
});

test('the clarify free-text input answers on Enter', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'clarify',
        id: 'c-text',
        questions: [{ qid: 'q0', question: 'Type it', choices: [], multiSelect: false }],
        answers: {},
        sel: {},
        busy: false,
        error: null,
      },
    ],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await chatView.render();
  const input = byClass(node, 'prompt-input')[0];
  assert.ok(input != null, 'a single-select question offers the free-text input');
  input.value = 'typed answer';
  input.dispatch('input');
  assert.equal(ctx.state.prompts.items[0].answers.q0, 'typed answer');
  input.dispatch('keydown', { key: 'Enter', isComposing: false });
  await flush();
  assert.deepEqual(ctx.calls.promptRespond, [
    { id: 'c-text', result: { answers: { q0: 'typed answer' }, outcome: 'submitted' } },
  ]);
});

test('a failed approval answer keeps the card and shows the typed error', async () => {
  const ctx = fakeCtx();
  ctx.api.promptRespond = async () => {
    throw { code: 'internal', message: 'Nope.' };
  };
  attach(chatView, ctx);
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'approval',
        id: 'p-err',
        command: 'x',
        description: '',
        choices: ['once', 'deny'],
        requestId: null,
        sessionId: null,
        busy: false,
        error: null,
      },
    ],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await chatView.render();
  buttonsWithText(node, 'once')[0].dispatch('click');
  await flush();
  const item = ctx.state.prompts.items[0];
  assert.equal(item.busy, false);
  assert.equal(item.error.message, 'Nope.');
  const fresh = await chatView.render();
  assert.equal(byClass(fresh, 'prompt-error')[0].textContent, 'Nope.');
});

test('send failures land on the inline note: agents error, aborted stream, stream error', async () => {
  // The one-shot agents route failing.
  const ctx1 = attach(chatView, fakeCtx());
  ctx1.state.activeProvider = 'codex';
  ctx1.api.agentChat = async () => {
    throw { code: 'hermes_failed', message: 'Run failed.' };
  };
  let node = await chatView.render();
  byClass(node, 'composer-input')[0].value = 'hi';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx1.state.chat.error.message, 'Run failed.');
  assert.equal(ctx1.state.chat.sending, false);

  // An aborted stream send settles silently (the route change already reset the state).
  const ctx2 = fakeCtx();
  ctx2.api.chatStream = async () => {
    throw { code: 'aborted', name: 'AbortError' };
  };
  attach(chatView, ctx2);
  node = await chatView.render();
  byClass(node, 'composer-input')[0].value = 'hi';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx2.state.chat.error, null);

  // Any other stream failure is the typed error.
  const ctx3 = fakeCtx();
  ctx3.api.chatStream = async () => {
    throw { code: 'network', message: 'down' };
  };
  attach(chatView, ctx3);
  node = await chatView.render();
  byClass(node, 'composer-input')[0].value = 'hi';
  buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx3.state.chat.error.code, 'network');
  assert.equal(ctx3.state.chat.sending, false);
});

test('the new-chat screen shows cached messages + the profile pick persists', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.state.sessionCache = {
    key: 'chat:new',
    phase: 'ready',
    body: {
      session: {},
      messages: [
        { role: 'user', text: 'hi' },
        { role: 'assistant', text: 'yo' },
      ],
    },
  };
  const node = await chatView.render();
  const bubbles = byClass(node, 'bubble');
  assert.equal(bubbles.length, 2);
  assert.equal(byClass(node, 'bubble-speak').length, 1, 'assistant bubbles read aloud');
  const select = byClass(node, 'chat-profile-select')[0];
  select.value = 'work';
  select.dispatch('change');
  assert.equal(ctx.state.newChatProfile, 'work');
  select.value = '';
  select.dispatch('change');
  assert.equal(ctx.state.newChatProfile, null, 'the CLI default rides the empty pick');
});

test('the All chip clears the profile pick', async () => {
  const ctx = attachBoth(fakeCtx());
  const node = await sessionsView.render(null);
  buttonsWithText(node, 'work')[0].dispatch('click');
  assert.equal(ctx.state.filters.profile, 'work');
  const filtered = await sessionsView.render(null);
  const all = buttonsWithText(filtered, 'All')[0];
  assert.equal(all.getAttribute('aria-pressed'), null, 'All is no longer the pressed chip');
  all.dispatch('click');
  assert.equal(ctx.state.filters.profile, null);
});

test('session detail: a generic read error retries by dropping the cache', async () => {
  const ctx = attachBoth(fakeCtx());
  ctx.api.session = async () => {
    throw { code: 'network', message: 'down' };
  };
  const node = await sessionsView.render('s1');
  assert.equal(byClass(node, 'state')[0].getAttribute('data-kind'), 'error');
  buttonsWithText(node, 'Try again')[0].dispatch('click');
  assert.equal(ctx.state.sessionCache, null);
  assert.ok(ctx.calls.render >= 1);
});

test('rename and delete failures keep the form open with the typed error', async () => {
  const ctx = attachBoth(fakeCtx());
  ctx.api.renameSession = async () => {
    throw { code: 'internal', message: 'Rename failed.' };
  };
  let node = await sessionsView.render('s1');
  buttonsWithText(node, 'Rename')[0].dispatch('click');
  node = await sessionsView.render('s1');
  const input = byClass(node, 'search-field')[0];
  input.value = 'New title';
  input.dispatch('input');
  buttonsWithText(node, 'Save')[0].dispatch('click');
  await flush();
  const failed = await sessionsView.render('s1');
  assert.equal(failed.textContent.includes('Rename failed.'), true);
  assert.equal(byClass(failed, 'chat-error').length >= 1, true);
  // Close the rename form, then fail the delete confirm the same way.
  buttonsWithText(failed, 'Cancel')[0].dispatch('click');
  ctx.api.deleteSession = async () => {
    throw { code: 'internal', message: 'Delete failed.' };
  };
  node = await sessionsView.render('s1');
  buttonsWithText(node, 'Delete')[0].dispatch('click');
  node = await sessionsView.render('s1');
  buttonsWithText(node, 'Delete')[0].dispatch('click');
  await flush();
  const delFailed = await sessionsView.render('s1');
  assert.equal(delFailed.textContent.includes('Delete failed.'), true);
});

test('a delete that lands after navigating away just refreshes the current view', async () => {
  const ctx = attachBoth(fakeCtx());
  sessionsView.resetSessionDetailMode(); // no leaked form state from earlier tests
  ctx.api.deleteSession = async (id, profile) => {
    ctx.calls.del.push([id, profile]);
  };
  fakeWin.location.hash = '#/home'; // the user moved on while the form was open
  const node = await sessionsView.render('s1');
  buttonsWithText(node, 'Delete')[0].dispatch('click');
  const armed = await sessionsView.render('s1');
  const rendersBefore = ctx.calls.render;
  buttonsWithText(armed, 'Delete')[0].dispatch('click');
  await flush();
  assert.deepEqual(ctx.calls.del, [['s1', 'edith']]);
  assert.equal(fakeWin.location.hash, '#/home', 'the hash is untouched');
  assert.ok(ctx.calls.render > rendersBefore, 'the current view refreshed instead');
});
test('a clarify question falls back to the params-level question text', async () => {
  const ctx = attach(chatView, fakeCtx());
  ctx.state.prompts.key = 'chat:new';
  ctx.api.chatPrompts = async () => ({
    prompts: [
      { id: 'w-fb', method: 'clarify', params: { questions: [{}], question: 'Fallback?' } },
    ],
  });
  await chatView.restorePrompts('chat:new', 's-w');
  assert.equal(ctx.state.prompts.items[0].questions[0].question, 'Fallback?');
});

test('the composer submits on Enter (and stays quiet while composing)', async () => {
  const ctx = fakeCtx();
  ctx.api.chatStream = async (body) => {
    ctx.calls.chatStream.push(body);
    return { terminal: { t: 'done', reply: 'ok', sessionId: null }, dead: false };
  };
  attach(chatView, ctx);
  fakeWin.location.hash = '#/chat';
  const node = await chatView.render();
  const input = byClass(node, 'composer-input')[0];
  input.value = 'typed via enter';
  input.dispatch('keydown', { key: 'Enter', isComposing: true });
  await flush();
  assert.equal(ctx.calls.chatStream.length, 0, 'IME composition never submits');
  input.dispatch('keydown', { key: 'Enter', isComposing: false });
  await flush();
  assert.equal(ctx.calls.chatStream.length, 1);
  assert.equal(ctx.calls.chatStream[0].text, 'typed via enter');
});

test('a reply landing in a hidden tab phones the notifier once', async () => {
  const ctx = fakeCtx();
  ctx.calls.notify = [];
  ctx.notifier = {
    notify: (title, text, opts) => {
      ctx.calls.notify.push([title, text, opts]);
      return true;
    },
  };
  ctx.api.chatStream = async () => ({
    terminal: { t: 'done', reply: 'pong', sessionId: null },
    dead: false,
  });
  attach(chatView, ctx);
  fakeWin.location.hash = '#/chat';
  fakeDoc.hidden = true;
  try {
    const node = await chatView.render();
    byClass(node, 'composer-input')[0].value = 'hi';
    buttonsWithText(node, 'Send')[0].dispatch('click');
    await flush();
    assert.deepEqual(ctx.calls.notify, [['Hermes', 'pong', { tag: 'hermes-reply' }]]);
  } finally {
    fakeDoc.hidden = false;
  }
});
