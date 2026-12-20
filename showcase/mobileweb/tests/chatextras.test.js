// Tests for the S2 desktop-parity additions in views/chat.js: the + attach menu and the
// attachment tray (parity spec §5.13 — native file pick, clipboard paste, link; folder drops),
// the attachments array riding the send's chat body, and the activity/task strip above the
// composer (GET /api/hermes/activity: todo progress + processes + subagents). Same two layers
// as tests/sessions.test.js: the real lib/api.js client over a fake LAN server (offline) and
// the real view modules on the fake-DOM shim. The pre-existing chat pins stay in
// tests/chat.test.js / tests/shell.test.js — this file only adds the S2 surface.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createApi, TOKEN_STORAGE_KEY } from '../lib/api.js';
import { initialViewState } from '../lib/state.js';
import * as chatView from '../views/chat.js';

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
  click() {
    return this.dispatch('click');
  }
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
  location: { hash: '#/chat', pathname: '/', search: '', origin: 'http://localhost' },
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

// ── The fake LAN server ─────────────────────────────────────────────────

const ACTIVITY_BODY = {
  processes: [
    { status: 'running', command: 'npm test' },
    { status: 'exited', command: 'node build.js', exit_code: 0 },
  ],
  subagents: [{ status: 'running', goal: 'search the web', tool_preview: 'web_search("x")' }],
  todo: [
    { status: 'completed', content: 'read the spec' },
    { status: 'in_progress', content: 'wire the strip' },
    { status: 'pending', content: 'ship it' },
  ],
};

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});

/** One NDJSON stream response (the send route answers a settled turn). */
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

/** The fake desktop server: profiles, the stream send (records every body), activity, prompts. */
function createServer(over = {}) {
  const state = {
    activity: over.activity ?? ACTIVITY_BODY,
    failActivity: null,
    failSend: null,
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
      if (method === 'GET' && pathname === '/api/hermes/profiles')
        return jsonResponse(200, { profiles: [] });
      if (method === 'GET' && pathname === '/api/hermes/chat/prompts')
        return jsonResponse(200, { prompts: [] });
      if (method === 'POST' && pathname === '/api/hermes/chat/stream') {
        if (state.failSend) return jsonResponse(state.failSend.status ?? 400, state.failSend.body);
        return ndjsonRes(over.streamFrames ?? [{ t: 'done', reply: 'pong', sessionId: 's9' }]);
      }
      if (method === 'GET' && pathname === '/api/hermes/activity') {
        if (state.failActivity)
          return jsonResponse(state.failActivity.status ?? 503, {
            error: { code: state.failActivity.code ?? 'gateway_unavailable' },
          });
        return jsonResponse(200, state.activity);
      }
      return jsonResponse(404, { error: { code: 'not_found' } });
    },
  };
}

// ── The shell context (the real API client) ─────────────────────────────

function memStore(seed) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function fakeCtx(server = createServer()) {
  const calls = { render: 0 };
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
    setViewState: () => {},
    retryView: () => {},
    notifier: { notify: () => true },
    dictation: { start: () => true, stop: () => {} },
    saveExecMode: () => {},
    savePermMode: () => {},
  };
  chatView.attachShell(ctx);
  return ctx;
}

/** Clean module state + a mount of the new-chat screen. */
async function mountChat(ctx) {
  chatView.resetAttachments();
  chatView.resetTaskStrip();
  chatView.setVoiceMode(false);
  ctx.state.chat = { key: null, sending: false, error: null, stream: null, note: null };
  fakeWin.location.hash = '#/chat';
  return chatView.render();
}

const sends = (server) => server.state.calls.filter((c) => c.path === '/api/hermes/chat/stream');
const attachButton = (node) => byClass(node, 'composer-attach')[0];
const fileInput = (node) =>
  findAll(node, (n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'file')[0];
const tray = (node) => byClass(node, 'attach-tray')[0];
/** The open + menu (the group label; the + button carries the same aria-label). */
const attachMenu = (node) =>
  findAll(
    node,
    (n) => n.getAttribute('role') === 'group' && n.getAttribute('aria-label') === 'Attach',
  )[0];

// ── 1. The + attach menu ────────────────────────────────────────────────

test('the composer carries the + attach button and the menu opens with the desktop’s options', async () => {
  const ctx = fakeCtx();
  const node = await mountChat(ctx);
  const plus = attachButton(node);
  assert.ok(plus, 'the + button rides the composer row');
  assert.equal(plus.getAttribute('aria-label'), 'Attach');
  assert.equal(plus.textContent, '+');
  assert.equal(plus.getAttribute('aria-pressed'), 'false');
  await plus.dispatch('click');
  let page = await chatView.render();
  const menu = attachMenu(page);
  assert.ok(menu, 'the menu opened');
  const texts = byClass(menu, 'row').map((r) => r.textContent);
  assert.deepEqual(texts, ['Photo or file', 'Paste image', 'Link']);
  assert.equal(attachButton(page).getAttribute('aria-pressed'), 'true');
  // Tapping + again closes it.
  await attachButton(page).dispatch('click');
  page = await chatView.render();
  assert.equal(attachMenu(page) ?? null, null);
});

test('the menu stages a clipboard paste as a removable chip', async () => {
  const ctx = fakeCtx();
  let node = await mountChat(ctx);
  await attachButton(node).dispatch('click');
  node = await chatView.render();
  await buttonsWithText(node, 'Paste image')[0].dispatch('click');
  await flush();
  node = await chatView.render();
  const t = tray(node);
  assert.ok(t, 'the tray appeared');
  assert.equal(t.getAttribute('aria-label'), 'Attachments');
  assert.equal(t.textContent.includes('clipboard image'), true);
  assert.deepEqual(
    chatView.getStagedAttachments().map((a) => a.kind),
    ['paste'],
  );
  // The × removes it and the tray disappears.
  await findAll(t, (n) => n.getAttribute('aria-label') === 'Remove attachment')[0].dispatch(
    'click',
  );
  await flush();
  node = await chatView.render();
  assert.equal(tray(node) ?? null, null);
  assert.equal(chatView.getStagedAttachments().length, 0);
});

test('the menu’s link form validates and stages the URL chip', async () => {
  const ctx = fakeCtx();
  let node = await mountChat(ctx);
  await attachButton(node).dispatch('click');
  node = await chatView.render();
  await buttonsWithText(node, 'Link')[0].dispatch('click');
  node = await chatView.render();
  const input = findAll(node, (n) => n.getAttribute('placeholder') === 'https://')[0];
  assert.ok(input, 'the inline link field');
  input.value = 'ftp://example.com';
  await input.dispatch('input');
  await buttonsWithText(node, 'Add')[0].dispatch('click');
  await flush();
  node = await chatView.render();
  assert.ok(
    node.textContent.includes('Enter a link starting with http:// or https://.'),
    'the inline validation note',
  );
  assert.equal(chatView.getStagedAttachments().length, 0);
  // The valid link stages and closes the menu, like the desktop's addAttachment.
  const field = findAll(node, (n) => n.getAttribute('placeholder') === 'https://')[0];
  field.value = 'https://example.com/x';
  await field.dispatch('input');
  await buttonsWithText(node, 'Add')[0].dispatch('click');
  await flush();
  node = await chatView.render();
  assert.deepEqual(chatView.getStagedAttachments(), [
    { kind: 'url', url: 'https://example.com/x' },
  ]);
  assert.ok(tray(node).textContent.includes('https://example.com/x'));
  assert.equal(attachMenu(node) ?? null, null, 'the menu closed with the staged chip');
});

test('the native file picker stages image/file chips by extension, capped at 8', async () => {
  const ctx = fakeCtx();
  let node = await mountChat(ctx);
  const pick = fileInput(node);
  assert.ok(pick, 'the hidden native file input stays mounted');
  assert.equal(pick.getAttribute('aria-hidden'), 'true');
  pick.files = [{ name: 'photo.png' }, { name: 'notes.md' }, { name: 'weird.exe' }];
  await pick.dispatch('change');
  await flush();
  node = await chatView.render();
  assert.deepEqual(
    chatView.getStagedAttachments(),
    [
      { kind: 'image', name: 'photo.png' },
      { kind: 'file', name: 'notes.md' },
      { kind: 'file', name: 'weird.exe' },
    ],
    'the desktop’s IMAGE_EXT drives image vs file',
  );
  assert.ok(tray(node).textContent.includes('photo.png'));
  // The cap: the tray mirrors the edge's 8-per-message limit, and the menu stays open
  // with its note (a capped pick never closes the menu).
  chatView.resetAttachments();
  node = await chatView.render();
  await attachButton(node).dispatch('click');
  node = await chatView.render();
  const cappedInput = fileInput(node);
  cappedInput.files = Array.from({ length: 9 }, (_, i) => ({ name: `f${i}.txt` }));
  await cappedInput.dispatch('change');
  await flush();
  node = await chatView.render();
  assert.equal(chatView.getStagedAttachments().length, 8);
  assert.ok(attachMenu(node), 'the menu stayed open with the cap note');
  assert.ok(node.textContent.includes('At most 8 attachments per message.'));
});

// ── 2. The send rides the attachments; the tray clears ──────────────────

test('the send carries the staged attachments and clears the tray like the desktop', async () => {
  const ctx = fakeCtx();
  let node = await mountChat(ctx);
  const pick = fileInput(node);
  pick.files = [{ name: 'photo.png' }];
  await pick.dispatch('change');
  await flush();
  node = await chatView.render();
  const input = byClass(node, 'composer-input')[0];
  input.value = 'look at this';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  const posts = sends(ctx.server);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body.attachments, [{ kind: 'image', name: 'photo.png' }]);
  assert.equal(posts[0].body.text, 'look at this');
  // The tray cleared with the send (the desktop empties it on send too).
  node = await chatView.render();
  assert.equal(tray(node) ?? null, null);
  assert.equal(chatView.getStagedAttachments().length, 0);
  // The settled turn folded and jumped to the session the CLI created.
  assert.ok(
    node.textContent.includes('pong') || fakeWin.location.hash === '#/sessions/s9',
    'the reply landed',
  );
});

test('a send without staged attachments keeps the wire shape byte-identical', async () => {
  const ctx = fakeCtx();
  let node = await mountChat(ctx);
  const input = byClass(node, 'composer-input')[0];
  input.value = 'plain';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  const posts = sends(ctx.server);
  assert.equal(posts.length, 1);
  assert.equal('attachments' in posts[0].body, false, 'no empty attachments key rides');
});

test('a refused attachment send surfaces the edge’s honest copy', async () => {
  const ctx = fakeCtx();
  ctx.server.state.failSend = {
    status: 400,
    body: {
      error: {
        code: 'bad_request',
        message:
          'A photo or file attachment needs a path on the computer — the phone cannot hand over its files yet.',
      },
    },
  };
  let node = await mountChat(ctx);
  const pick = fileInput(node);
  pick.files = [{ name: 'photo.png' }];
  await pick.dispatch('change');
  await flush();
  node = await chatView.render();
  const input = byClass(node, 'composer-input')[0];
  input.value = 'look';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  node = await chatView.render();
  const err = byClass(node, 'chat-error')[0];
  assert.ok(err, 'the send’s error note');
  assert.ok(err.textContent.includes('needs a path on the computer'));
});

// ── 3. The activity/task strip ──────────────────────────────────────────

test('the strip renders the todo progress, the processes and the subagents', async () => {
  const ctx = fakeCtx();
  await mountChat(ctx);
  await chatView.refreshTaskStrip('chat:s1', 's1');
  const strip = chatView.taskStripNode('chat:s1');
  assert.ok(strip, 'the strip rendered');
  assert.equal(strip.getAttribute('aria-label'), 'Activity');
  assert.ok(strip.textContent.includes('Tasks 1/3'), 'the done/total line');
  assert.ok(strip.textContent.includes('[>]'), 'the in-progress marker');
  assert.ok(strip.textContent.includes('wire the strip'));
  assert.ok(strip.textContent.includes('Processes'));
  assert.ok(strip.textContent.includes('npm test'));
  assert.ok(strip.textContent.includes('exit 0'), 'the exited process’s code');
  assert.ok(strip.textContent.includes('Subagents'));
  assert.ok(strip.textContent.includes('search the web'));
  assert.ok(strip.textContent.includes('web_search("x")'), 'the tool preview');
});

test('the strip is null for another key, an empty session or a failed read', async () => {
  const ctx = fakeCtx();
  await mountChat(ctx);
  await chatView.refreshTaskStrip('chat:s1', 's1');
  assert.equal(chatView.taskStripNode('chat:other'), null, 'keyed like the prompt cards');
  // An empty session: no todos, no processes, no subagents → no strip.
  ctx.server.state.activity = { processes: [], subagents: [] };
  chatView.resetTaskStrip();
  await chatView.refreshTaskStrip('chat:s2', 's2', { force: true });
  assert.equal(chatView.taskStripNode('chat:s2'), null);
  // A failed read (gateway down) simply shows no strip.
  ctx.server.state.failActivity = { status: 503 };
  chatView.resetTaskStrip();
  await chatView.refreshTaskStrip('chat:s3', 's3', { force: true });
  assert.equal(chatView.taskStripNode('chat:s3'), null);
  // No session id: the refresh is a no-op.
  chatView.resetTaskStrip();
  await chatView.refreshTaskStrip('chat:s4', null);
  assert.equal(chatView.taskStripNode('chat:s4'), null);
});

test('the strip throttles its re-reads unless forced', async () => {
  const ctx = fakeCtx();
  await mountChat(ctx);
  await chatView.refreshTaskStrip('chat:s1', 's1');
  const reads = () =>
    ctx.server.state.calls.filter((c) => c.path === '/api/hermes/activity').length;
  assert.equal(reads(), 1);
  await chatView.refreshTaskStrip('chat:s1', 's1'); // inside the 4 s window: skipped
  assert.equal(reads(), 1);
  await chatView.refreshTaskStrip('chat:s1', 's1', { force: true });
  assert.equal(reads(), 2);
});
