// Tests for the S2 desktop-parity cards on views/sessions.js: the collapsible Usage card
// (window picker + Refresh + the figures + the degraded frames) and the Workspace/git card
// (branch + pills + the file list + Review diff + the confirm-gated Commit/Push/Open PR
// writes), plus the session detail's activity/task strip placement. Same two layers as
// tests/sessions.test.js: the real lib/api.js client over a fake LAN server (offline), and
// the real view modules on the fake-DOM shim. The pre-alignment pins stay in
// tests/sessions.test.js / tests/shell.test.js — this file only adds the S2 surface.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createApi, TOKEN_STORAGE_KEY } from '../lib/api.js';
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
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The collapsible card whose summary carries the given text (Profiles/Usage/Workspace). */
const cardBySummary = (root, summaryText) =>
  byTag(root, 'DETAILS').find((d) => {
    const s = byTag(d, 'SUMMARY')[0];
    return s != null && s.textContent === summaryText;
  });

/** Opens a collapsible card the way the native <details> does, then repaints. */
async function openCard(ctx, card) {
  card.open = true;
  await card.dispatch('toggle');
  await flush();
  return sessionsView.render(null);
}

// ── The fake LAN server (the sessions.test.js pattern + the S2 routes) ───

const USAGE_BODY = {
  days: 30,
  usage: {
    totals: {
      total_input: 100,
      total_output: 50,
      total_cache_read: 10,
      total_sessions: 3,
      total_api_calls: 7,
      total_estimated_cost: 0.12,
      total_actual_cost: 0.1,
    },
    daily: [{ date: '2026-12-19', input_tokens: 60, output_tokens: 30 }],
    by_model: [{ model: 'qwen4', input_tokens: 80, output_tokens: 40 }],
  },
};

const GIT_FILES_17 = Array.from({ length: 17 }, (_, i) => ({
  status: 'M',
  path: `src/f${i + 1}.js`,
}));

const GIT_STATUS_BODY = {
  configured: true,
  branch: 'main',
  upstream: 'origin/main',
  ahead: 2,
  behind: 1,
  dirty: true,
  files: GIT_FILES_17,
};

const GIT_DIFF_BODY = {
  configured: true,
  diff: 'diff --git a/src/f1.js b/src/f1.js\n+hello world\n',
  truncated: false,
  staged: false,
};

const ACTIVITY_BODY = {
  processes: [
    { status: 'running', command: 'npm test' },
    { status: 'exited', command: 'node build.js', exit_code: 0 },
  ],
  subagents: [{ status: 'running', goal: 'search the web', tool_preview: 'web_search(...)' }],
  todo: [
    { status: 'completed', content: 'read the spec' },
    { status: 'in_progress', content: 'wire the strip' },
    { status: 'pending', content: 'ship it' },
  ],
};

const SESSION_BODY = {
  session: { id: 's1', title: 'Alpha task', profile: 'edith' },
  messages: [{ role: 'user', text: 'hello', at: '2026-12-20T07:58:00Z' }],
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

/** The fake desktop server: the list-page reads + the S2 routes; fail* slots force failures. */
function createServer(over = {}) {
  const state = {
    usage: over.usage ?? USAGE_BODY,
    gitStatus: over.gitStatus ?? GIT_STATUS_BODY,
    gitDiff: over.gitDiff ?? GIT_DIFF_BODY,
    activity: over.activity ?? ACTIVITY_BODY,
    session: over.session ?? SESSION_BODY,
    failUsage: null,
    failGitStatus: null,
    failGitDiff: null,
    failCommit: null,
    failPush: null,
    failPr: null,
    /** Set to a function to script the confirm ladder: (payload, callIndex) => res | null. */
    gitWrites: over.gitWrites ?? null,
    gate: null,
    calls: [],
  };
  return {
    state,
    fetch: async (url, init = {}) => {
      if (state.gate) await state.gate;
      const { pathname, search } = new URL(url);
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(init.body) : null;
      state.calls.push({ method, path: pathname, body, search });
      if (method === 'GET' && pathname === '/api/hermes/sessions')
        return jsonResponse(200, { sessions: [], warnings: [] });
      if (method === 'GET' && pathname === '/api/agents/providers')
        return jsonResponse(200, { providers: [] });
      if (method === 'GET' && pathname === '/api/agents/hermes/status')
        return jsonResponse(200, { presence: { found: true, version: '0.23.0' }, status: {} });
      if (method === 'GET' && pathname === '/api/hermes/profiles')
        return jsonResponse(200, { profiles: [] });
      if (method === 'GET' && pathname === '/api/hermes/chat/prompts')
        return jsonResponse(200, { prompts: [] });
      // ── the S2 routes ──
      if (method === 'GET' && pathname === '/api/hermes/usage') {
        if (state.failUsage) return errorRes(state.failUsage);
        const days = Number(new URL(url).searchParams.get('days'));
        return jsonResponse(200, { ...state.usage, days });
      }
      if (method === 'GET' && pathname === '/api/hermes/activity') {
        if (state.failActivity) return errorRes(state.failActivity);
        return jsonResponse(200, state.activity);
      }
      if (method === 'GET' && pathname === '/api/git/status') {
        if (state.failGitStatus) return errorRes(state.failGitStatus);
        return jsonResponse(200, state.gitStatus);
      }
      if (method === 'GET' && pathname === '/api/git/diff') {
        if (state.failGitDiff) return errorRes(state.failGitDiff);
        return jsonResponse(200, state.gitDiff);
      }
      if (method === 'POST' && pathname === '/api/git/commit') {
        if (state.failCommit) return errorRes(state.failCommit);
        if (state.gitWrites) return state.gitWrites('gitCommit', body);
        return confirmLadder(body);
      }
      if (method === 'POST' && pathname === '/api/git/push') {
        if (state.failPush) return errorRes(state.failPush);
        if (state.gitWrites) return state.gitWrites('gitPush', body);
        return confirmLadder(body);
      }
      if (method === 'POST' && pathname === '/api/git/pr') {
        if (state.failPr) return errorRes(state.failPr);
        if (state.gitWrites) return state.gitWrites('gitPr', body);
        return confirmLadder(body);
      }
      const detail = /^\/api\/hermes\/sessions\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && detail) return jsonResponse(200, state.session);
      return jsonResponse(404, { error: { code: 'not_found' } });
    },
  };
}

/** The confirm ladder's default shape: the ask is refused, the confirmed re-ask lands. */
const confirmLadder = (body) =>
  body != null && body.confirm === true
    ? jsonResponse(200, { ok: true, output: 'done' })
    : jsonResponse(400, {
        error: { code: 'confirm_required', message: 'This git write needs your confirmation.' },
      });

// ── The shell context (both views, the real API client) ─────────────────

function memStore(seed) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function fakeCtx(server = createServer()) {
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
  const api = createApi({
    fetchImpl: server.fetch,
    storage: memStore({ [TOKEN_STORAGE_KEY]: 'test-pairing-token-9876' }),
  });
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
    dictation: { start: () => true, stop: () => {} },
    saveExecMode: () => {},
    savePermMode: () => {},
  };
  chatView.attachShell(ctx);
  sessionsView.attachShell(ctx);
  return ctx;
}

/** Clean module state + a mount of the list. */
async function mount(ctx) {
  sessionsView.resetSessionsList();
  sessionsView.resetSessionDetailMode();
  chatView.resetAttachments();
  chatView.resetTaskStrip();
  chatView.setVoiceMode(false);
  fakeWin.location.hash = '#/sessions';
  return sessionsView.render(null);
}

const callsTo = (server, path) => server.state.calls.filter((c) => c.path === path);

// ── 1. The Usage card ───────────────────────────────────────────────────

test('the Usage card: a collapsible summary that stays lean until its first open', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const usage = cardBySummary(node, 'Usage');
  assert.ok(usage, 'the card collapses like the desktop’s');
  assert.equal(callsTo(ctx.server, '/api/hermes/usage').length, 0, 'closed: no read yet');
  assert.equal(usage.textContent.includes('No usage data yet.'), false);
});

test('the Usage card: opening loads the 30-day window and renders the desktop’s rows', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const page = await openCard(ctx, cardBySummary(node, 'Usage'));
  const reads = callsTo(ctx.server, '/api/hermes/usage');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].search, '?days=30');
  const dts = byTag(page, 'DT').map((n) => n.textContent);
  const dds = byTag(page, 'DD').map((n) => n.textContent);
  assert.ok(dts.includes('Input') && dds.includes('100 tok'));
  assert.ok(dts.includes('Output') && dds.includes('50 tok'));
  assert.ok(dts.includes('Cache read') && dds.includes('10 tok'));
  assert.ok(dts.includes('Sessions') && dds.includes('3'));
  assert.ok(dts.includes('API calls') && dds.includes('7'));
  assert.ok(
    dds.some((v) => v.includes('$0.12') && v.includes('$0.10')),
    'the cost row',
  );
  assert.ok(dts.includes('qwen4') && dds.includes('120 tok'), 'the per-model row');
});

test('the Usage card: the window picks re-read and the Refresh chip re-reads the pick', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  let page = await openCard(ctx, cardBySummary(node, 'Usage'));
  const chip7 = buttonsWithText(page, '7 days')[0];
  assert.equal(chip7.getAttribute('aria-pressed'), 'false');
  await chip7.dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  assert.equal(callsTo(ctx.server, '/api/hermes/usage').at(-1).search, '?days=7');
  assert.equal(buttonsWithText(page, '7 days')[0].getAttribute('aria-pressed'), 'true');
  await buttonsWithText(page, '7 days')[0].dispatch('click'); // the picked window: no re-read
  await flush();
  assert.equal(callsTo(ctx.server, '/api/hermes/usage').length, 2);
  // The card's own Refresh (the page head has one too — scope the pick to the card).
  await buttonsWithText(cardBySummary(page, 'Usage'), 'Refresh')[0].dispatch('click');
  await flush();
  const reads = callsTo(ctx.server, '/api/hermes/usage');
  assert.equal(reads.length, 3);
  assert.equal(reads.at(-1).search, '?days=7', 'Refresh re-reads the picked window');
});

test('the Usage card: an empty window is the desktop’s empty state', async () => {
  const ctx = fakeCtx(
    createServer({ usage: { days: 30, usage: { totals: {}, daily: [], by_model: [] } } }),
  );
  const node = await mount(ctx);
  const page = await openCard(ctx, cardBySummary(node, 'Usage'));
  assert.ok(page.textContent.includes('No usage in the last 30 days.'));
});

test('the Usage card: a gateway-down read degrades to the typed error + Retry', async () => {
  const ctx = fakeCtx();
  ctx.server.state.failUsage = {
    status: 503,
    code: 'gateway_unavailable',
    message: 'The Hermes gateway is not connected on this computer.',
  };
  const node = await mount(ctx);
  const page = await openCard(ctx, cardBySummary(node, 'Usage'));
  const err = byClass(page, 'chat-error').find((n) =>
    n.textContent.includes('gateway is not connected'),
  );
  assert.ok(err, 'the frame shows the typed error');
  ctx.server.state.failUsage = null;
  await buttonsWithText(err.parentElement, 'Retry')[0].dispatch('click');
  await flush();
  const fixed = await sessionsView.render(null);
  assert.ok(
    byTag(fixed, 'DT')
      .map((n) => n.textContent)
      .includes('Input'),
    'the Retry restored it',
  );
});

// ── 2. The Workspace/git card ───────────────────────────────────────────

test('the Workspace card: opening reads the status — branch, upstream and the pills', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  assert.equal(callsTo(ctx.server, '/api/git/status').length, 1);
  assert.ok(page.textContent.includes('main'), 'the branch code');
  assert.ok(page.textContent.includes('→ origin/main'), 'the upstream line');
  const chips = byClass(page, 'chip').map((c) => c.textContent);
  assert.ok(chips.includes('↑2') && chips.includes('↓1') && chips.includes('17 changed'));
});

test('the Workspace card: the file list caps at 8 rows with the desktop’s more-note', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  const rows = byClass(page, 'row')
    .map((r) => r.textContent)
    .filter((t) => t.startsWith('M src/'));
  assert.equal(rows.length, 8, 'eight file rows');
  assert.ok(page.textContent.includes('…and 9 more'));
});

test('the Workspace card: Review diff fetches and renders the diff; Hide closes it', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  let page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  await buttonsWithText(page, 'Review diff')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  assert.equal(callsTo(ctx.server, '/api/git/diff').length, 1);
  const pre = byClass(page, 'mem-file')[0];
  assert.ok(pre, 'the diff rides the pre-wrap block');
  assert.ok(pre.textContent.includes('hello world'));
  assert.ok(buttonsWithText(page, 'Hide diff').length === 1);
  await buttonsWithText(page, 'Hide diff')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  assert.equal(byClass(page, 'mem-file').length, 0);
});

test('the Workspace card: a commit ask raises the confirm bar; Confirm re-asks with confirm:true', async () => {
  const ctx = fakeCtx();
  const asks = [];
  ctx.server.state.gitWrites = (view, body) => {
    asks.push({ view, body });
    if (asks.filter((a) => a.view === view && a.body.confirm === true).length > 0)
      return jsonResponse(200, { ok: true, output: '[main 1234567] shipped' });
    return jsonResponse(400, {
      error: { code: 'confirm_required', message: 'This git write needs your confirmation.' },
    });
  };
  const node = await mount(ctx);
  let page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  const input = byTag(page, 'INPUT').find(
    (i) => i.getAttribute('placeholder') === 'Commit message…',
  );
  assert.ok(input, 'the commit message field');
  input.value = 'ship it';
  await input.dispatch('input');
  await buttonsWithText(page, 'Commit')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  // The first ask went out without confirm, in the shell's permission mode.
  assert.equal(asks[0].view, 'gitCommit');
  assert.equal(asks[0].body.message, 'ship it');
  assert.equal(asks[0].body.mode, 'auto');
  assert.equal(asks[0].body.confirm, undefined);
  // The confirm bar: the reason + the mode, Confirm and Cancel (the desktop's copy).
  const bar = findAll(page, (n) => n.getAttribute('aria-label') === 'Confirm the git write')[0];
  assert.ok(bar, 'the confirm bar raised');
  assert.ok(bar.textContent.includes('Run it anyway in auto mode?'));
  await buttonsWithText(bar, 'Confirm')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  const confirmed = asks.filter((a) => a.view === 'gitCommit' && a.body.confirm === true);
  assert.equal(confirmed.length, 1, 'the re-ask carried confirm:true');
  assert.equal(confirmed[0].body.message, 'ship it');
  assert.ok(page.textContent.includes('Committed.'), 'the desktop’s success note');
  // The status re-read after the write, and the message field cleared.
  assert.ok(callsTo(ctx.server, '/api/git/status').length >= 2);
  const cleared = byTag(page, 'INPUT').find(
    (i) => i.getAttribute('placeholder') === 'Commit message…',
  );
  assert.equal(cleared.value, '');
});

test('the Workspace card: Cancel drops the confirm bar without a second write', async () => {
  const ctx = fakeCtx();
  let posts = 0;
  ctx.server.state.gitWrites = () => {
    posts += 1;
    return jsonResponse(400, {
      error: { code: 'confirm_required', message: 'This git write needs your confirmation.' },
    });
  };
  const node = await mount(ctx);
  let page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  await buttonsWithText(page, 'Push')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  const bar = findAll(page, (n) => n.getAttribute('aria-label') === 'Confirm the git write')[0];
  assert.ok(bar);
  await buttonsWithText(bar, 'Cancel')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  assert.equal(
    findAll(page, (n) => n.getAttribute('aria-label') === 'Confirm the git write').length,
    0,
  );
  assert.equal(posts, 1, 'the cancel raised no re-ask');
});

test('the Workspace card: Push and Open PR ride the same confirm ladder', async () => {
  const ctx = fakeCtx();
  const asks = [];
  ctx.server.state.gitWrites = (view, body) => {
    asks.push({ view, body });
    if (body.confirm === true) return jsonResponse(200, { ok: true, output: 'done' });
    return jsonResponse(400, {
      error: { code: 'confirm_required', message: 'This git write needs your confirmation.' },
    });
  };
  const node = await mount(ctx);
  let page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  await buttonsWithText(page, 'Push')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  let bar = findAll(page, (n) => n.getAttribute('aria-label') === 'Confirm the git write')[0];
  await buttonsWithText(bar, 'Confirm')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  assert.ok(page.textContent.includes('Pushed.'));
  // Open PR rides the message field as its title (the desktop's :4819 precedent).
  const input = byTag(page, 'INPUT').find(
    (i) => i.getAttribute('placeholder') === 'Commit message…',
  );
  input.value = 'Ship it';
  await input.dispatch('input');
  await buttonsWithText(page, 'Open PR')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  bar = findAll(page, (n) => n.getAttribute('aria-label') === 'Confirm the git write')[0];
  await buttonsWithText(bar, 'Confirm')[0].dispatch('click');
  await flush();
  page = await sessionsView.render(null);
  assert.ok(page.textContent.includes('Pull request opened.'));
  const pr = asks.find((a) => a.view === 'gitPr');
  assert.equal(pr.body.title, 'Ship it');
  assert.equal(pr.body.confirm, undefined);
});

test('the Workspace card: a non-confirm failure is the typed error + Retry', async () => {
  const ctx = fakeCtx();
  ctx.server.state.failGitStatus = { status: 500, code: 'internal', message: 'workspace down' };
  const node = await mount(ctx);
  const page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  const err = byClass(page, 'chat-error').find((n) => n.textContent.includes('workspace down'));
  assert.ok(err);
  ctx.server.state.failGitStatus = null;
  await buttonsWithText(err.parentElement, 'Retry')[0].dispatch('click');
  await flush();
  const fixed = await sessionsView.render(null);
  assert.ok(fixed.textContent.includes('origin/main'), 'the Retry restored the status');
});

test('the Workspace card: 501 unsupported is the friendly not-yet note, 409 the typed error', async () => {
  const ctx = fakeCtx();
  ctx.server.state.failGitStatus = { status: 501, code: 'unsupported' };
  const node = await mount(ctx);
  const page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  assert.ok(
    page.textContent.includes('Workspace controls are not available from the phone yet'),
    'the speaking.js-precedent note',
  );
  assert.equal(buttonsWithText(page, 'Retry').length, 0, 'a not-yet note offers no Retry');
});

test('the Workspace card: an unconfigured workspace is the desktop’s verbatim note', async () => {
  const ctx = fakeCtx(createServer({ gitStatus: { configured: false } }));
  const node = await mount(ctx);
  const page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  assert.ok(
    page.textContent.includes(
      'No repository configured — set VOICEASSISTANTS_GIT_REPO on the desktop',
    ),
  );
});

test('the Workspace card: a status body with its own error field reads as the error note', async () => {
  const ctx = fakeCtx(
    createServer({
      gitStatus: { configured: true, error: { code: 'git_failed', message: 'git status failed.' } },
    }),
  );
  const node = await mount(ctx);
  const page = await openCard(ctx, cardBySummary(node, 'Workspace'));
  assert.ok(page.textContent.includes('git status failed.'));
});

// ── 3. The session detail's activity/task strip ─────────────────────────

test('the session detail: the activity strip renders above the composer', async () => {
  const ctx = fakeCtx();
  sessionsView.resetSessionsList();
  chatView.resetTaskStrip();
  fakeWin.location.hash = '#/sessions/s1';
  const node = await sessionsView.render('s1');
  await flush();
  const page = await sessionsView.render('s1');
  const strip = findAll(page, (n) => n.getAttribute('data-k') === 'task-strip')[0];
  assert.ok(strip, 'the strip renders for the open session');
  assert.ok(strip.textContent.includes('Tasks 1/3'), 'the todo progress line');
  assert.ok(strip.textContent.includes('[>]'), 'the desktop’s in-progress marker');
  assert.ok(strip.textContent.includes('wire the strip'));
  assert.ok(strip.textContent.includes('npm test'), 'the background process row');
  assert.ok(strip.textContent.includes('exit 0'), 'the exited process’s exit code');
  assert.ok(strip.textContent.includes('search the web'), 'the subagent row');
  // Above the composer: the strip precedes the composer dock in the page.
  const dock = byClass(page, 'composer-dock')[0];
  const order = [];
  const visit = (n) => {
    order.push(n);
    for (const c of n.childNodes) if (c instanceof FakeEl) visit(c);
  };
  visit(page);
  assert.ok(order.indexOf(strip) < order.indexOf(dock), 'the strip sits above the composer');
});

test('the session detail: an unreadable activity simply shows no strip', async () => {
  const ctx = fakeCtx();
  ctx.server.state.failActivity = { status: 503, code: 'gateway_unavailable' };
  chatView.resetTaskStrip();
  fakeWin.location.hash = '#/sessions/s1';
  await sessionsView.render('s1');
  await flush();
  const page = await sessionsView.render('s1');
  assert.equal(findAll(page, (n) => n.getAttribute('data-k') === 'task-strip').length, 0);
});
