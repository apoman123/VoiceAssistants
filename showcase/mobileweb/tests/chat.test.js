// Tests for views/chat.js — the V8 desktop alignment (parity spec §4.11) on top of the
// parity-batch behavior. Two layers, both offline:
//   1. PURE unit tests of the voice-loop exports (isVoiceMode/setVoiceMode).
//   2. Integration tests through the REAL lib/api.js client (createApi + a fetch stub
//      serving NDJSON /api/hermes/chat/stream and the prompt routes), so the wire shapes
//      are the ones the desktop LAN server actually answers — plus the fake-DOM checks
//      of the aligned controls (the Voice toggle, the ◆ profile prefix, the verbatim
//      first-message note, the read-aloud cap, the voice loop and its failure paths).
// Same shim pattern as tests/shell.test.js; that file keeps the pre-alignment contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createApi, DESKTOP_URL_STORAGE_KEY, TOKEN_STORAGE_KEY } from '../lib/api.js';
import { initialViewState, reduceViews } from '../lib/state.js';
import * as chatView from '../views/chat.js';

// ── A minimal fake DOM (shell.test.js's shim: classList, remove, parentElement) ──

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

// ── The fake LAN server (real lib/api.js over a fetch stub) ─────────────

const PROFILES = {
  profiles: [
    { name: 'edith', current: true, model: 'claude-sonnet-4.5' },
    { name: 'work', current: false },
  ],
};

/** One NDJSON response body: the frames, then the end (or a hang-free early close). */
function streamRes(body) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/x-ndjson' : null),
    },
    body,
    text: async () => '',
  };
}

function ndjsonRes(frames) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(`${JSON.stringify(f)}\n`));
      controller.close();
    },
  });
  return streamRes(stream);
}

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});
const errorRes = (f) =>
  jsonResponse(f.status ?? 500, {
    error: { code: f.code ?? 'boom', message: f.message ?? 'Something went wrong.' },
  });

/**
 * The fake desktop server: the chat stream (frames the test scripts), the one-shot chat,
 * the profiles read and the prompt routes. `stream` is a function of the request body
 * returning the response (or a failure slot object); every call is recorded.
 */
function createServer(over = {}) {
  const state = {
    stream: over.stream ?? (() => ndjsonRes([{ t: 'done', reply: 'pong', sessionId: 'new-1' }])),
    chat: over.chat ?? (() => jsonResponse(200, { reply: 'pong', sessionId: 's-agent' })),
    profiles: over.profiles ?? PROFILES,
    promptsBody: over.promptsBody ?? [],
    promptRespond: over.promptRespond ?? (() => jsonResponse(200, { ok: true })),
    promptAck: over.promptAck ?? (() => jsonResponse(200, { ok: true })),
    failProfiles: over.failProfiles ?? null,
    failPrompts: over.failPrompts ?? null,
    gatePrompts: null,
    calls: [],
    headers: [],
  };
  return {
    state,
    fetch: async (url, init = {}) => {
      const { pathname } = new URL(url);
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(init.body) : null;
      state.calls.push({ method, path: pathname, body });
      state.headers.push(init.headers ?? {});
      if (method === 'POST' && pathname === '/api/hermes/chat/stream') return state.stream(body);
      if (method === 'POST' && pathname === '/api/hermes/chat') return state.chat(body);
      if (method === 'POST' && /^\/api\/agents\/[^/]+\/chat$/.test(pathname))
        return state.chat(body);
      if (method === 'POST' && pathname === '/api/hermes/chat/prompt')
        return state.promptRespond(body);
      if (method === 'POST' && pathname === '/api/hermes/chat/prompt/ack')
        return state.promptAck(body);
      if (method === 'GET' && pathname === '/api/hermes/chat/prompts') {
        if (state.gatePrompts) await state.gatePrompts;
        if (state.failPrompts) return errorRes(state.failPrompts);
        return jsonResponse(200, { prompts: state.promptsBody });
      }
      if (method === 'GET' && pathname === '/api/hermes/profiles') {
        if (state.failProfiles) return errorRes(state.failProfiles);
        return jsonResponse(200, state.profiles);
      }
      return jsonResponse(404, { error: { code: 'not_found' } });
    },
  };
}

// ── The shell context (app.js's shape, the real API client) ─────────────

function memStore(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function fakeCtx(server = createServer(), opts = {}) {
  const calls = { render: 0, setViewState: [], retryView: [], saveExecMode: [], savePermMode: [] };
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
    storage: memStore({
      [TOKEN_STORAGE_KEY]: 'test-pairing-token-9876',
      ...(opts.seed ?? {}),
    }),
  });
  // An explicit `dictation: null` means "no shell dictation session"; absent = the fake.
  const defaultDictation = {
    started: 0,
    stopped: 0,
    start() {
      this.started += 1;
      return true;
    },
    stop() {
      this.stopped += 1;
    },
  };
  const dict = 'dictation' in opts ? opts.dictation : defaultDictation;
  const ctx = {
    calls,
    state,
    api,
    server,
    dictation: dict,
    render: () => {
      calls.render += 1;
    },
    setViewState: (view, action) => {
      calls.setViewState.push([view, action]);
      state.views = reduceViews(state.views, view, action);
    },
    retryView: (view) => calls.retryView.push(view),
    notifier: { notify: () => true },
    saveExecMode: (mode) => calls.saveExecMode.push(mode),
    savePermMode: (mode) => calls.savePermMode.push(mode),
  };
  chatView.attachShell(ctx);
  return ctx;
}

/** Utterances the fake synth received (the voice loop's speaks). */
function installSynth() {
  const spoken = [];
  fakeWin.speechSynthesis = { speak: (u) => spoken.push(String(u?.text ?? '')) };
  return spoken;
}

/** Mount the new-chat view with a clean voice-loop state. */
async function mount(ctx) {
  chatView.setVoiceMode(false);
  fakeWin.location.hash = '#/chat';
  return chatView.render();
}

// ── 1. Pure voice-mode exports ─────────────────────────────────────────

test('isVoiceMode/setVoiceMode: the toggle state reads and resets', () => {
  chatView.setVoiceMode(false);
  assert.equal(chatView.isVoiceMode(), false);
  chatView.setVoiceMode(true);
  assert.equal(chatView.isVoiceMode(), true, 'Boolean coercion keeps the mode truthy');
  chatView.setVoiceMode(0);
  assert.equal(chatView.isVoiceMode(), false);
});

// ── 2. The aligned new-chat screen ─────────────────────────────────────

test('the new-chat head, the verbatim first-message note and the ◆ profile prefix', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  assert.equal(byClass(node, 'detail-title')[0].textContent, 'New chat — Hermes Agent');
  // The desktop's new-chat note verbatim (mainColumn :3374-3379), under the mobile
  // emptyBlock title the parity batch established.
  assert.ok(
    node.textContent.includes(
      'Your first message starts the session — it appears in the sidebar once the agent replies.',
    ),
  );
  // The desktop marks the current profile with '◆ ' (mainColumn :3360-3366).
  const options = byTag(byClass(node, 'chat-profile-select')[0], 'OPTION').map(
    (o) => o.textContent,
  );
  assert.deepEqual(options, ['CLI default', '◆ edith', 'work']);
});

test('the Voice toggle: desktop text/title/aria inside the Run-target group', async () => {
  const ctx = fakeCtx();
  const node = await mount(ctx);
  const group = findAll(node, (n) => n.attributes.get('role') === 'group')[0];
  assert.equal(group.attributes.get('aria-label'), 'Run target');
  const voice = buttonsWithText(node, '🔊 Voice')[0];
  assert.ok(voice, 'the desktop voiceToggle rides the composer');
  assert.ok(group.childNodes.includes(voice), 'inside the Run-target group like the desktop');
  assert.equal(voice.attributes.get('aria-pressed'), 'false');
  assert.equal(
    voice.attributes.get('title'),
    'Voice conversation: speak your message, hear the reply, and the mic re-arms',
  );
  assert.equal(voice.className.includes('active'), false);
  // The tap flips the mode and the label (desktop :1540-1555).
  await voice.dispatch('click');
  assert.equal(chatView.isVoiceMode(), true);
  assert.ok(ctx.calls.render >= 1, 'the pane repaints');
  const fresh = await chatView.render();
  const on = buttonsWithText(fresh, '🔊 Voice on')[0];
  assert.ok(on, 'the pressed label is the desktop’s');
  assert.equal(on.attributes.get('aria-pressed'), 'true');
  assert.equal(on.className.includes('active'), true);
  assert.equal(buttonsWithText(fresh, '🔊 Voice').length, 0);
});

// ── 3. The voice loop over the real API ────────────────────────────────

test('voice loop: the reply is spoken (SPEAK_LIMIT) and the mic re-arms', async () => {
  const spoken = installSynth();
  const longReply = 'x'.repeat(5000);
  const server = createServer({
    stream: () => ndjsonRes([{ t: 'done', reply: longReply, sessionId: null }]),
  });
  const ctx = fakeCtx(server);
  const node = await mount(ctx);
  chatView.setVoiceMode(true);
  byClass(node, 'composer-input')[0].value = 'talk to me';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(spoken.length, 1, 'one read-aloud per reply');
  assert.equal(spoken[0].length, chatView.SPEAK_LIMIT, 'capped at the desktop’s 4000');
  assert.equal(ctx.state.voice.listening, true, 'the mic re-armed for the next turn');
  assert.equal(ctx.dictation.started, 1);
  assert.equal(ctx.state.chat.error, null);
});

test('voice loop: an already-listening mic is not re-armed twice', async () => {
  installSynth();
  const ctx = fakeCtx();
  ctx.state.voice.listening = true;
  const node = await mount(ctx);
  chatView.setVoiceMode(true);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.dictation.started, 0, 'the open session keeps its mic');
  assert.equal(ctx.state.voice.listening, true);
});

test('voice loop: a mic that will not open reports dictation_unavailable', async () => {
  installSynth();
  const ctx = fakeCtx(createServer(), {
    dictation: { started: 0, stopped: 0, start: () => false, stop() {} },
  });
  const node = await mount(ctx);
  chatView.setVoiceMode(true);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.state.voice.error, 'dictation_unavailable');
  assert.equal(ctx.state.voice.listening, false);
});

test('voice loop: no shell dictation session simply skips the re-arm', async () => {
  installSynth();
  const ctx = fakeCtx(createServer(), { dictation: null });
  const node = await mount(ctx);
  chatView.setVoiceMode(true);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.state.voice.listening, false, 'nothing crashed without a dictation');
  assert.equal(ctx.state.chat.error, null);
});

test('voice loop: an unspeakable reply lands the honest note, cleared by the next send', async () => {
  fakeWin.speechSynthesis = undefined; // no synth: the reply cannot be spoken
  const server = createServer();
  const ctx = fakeCtx(server);
  let node = await mount(ctx);
  chatView.setVoiceMode(true);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  node = await chatView.render();
  const note = byClass(node, 'warn-note').find((n) =>
    n.textContent.includes('The reply could not be spoken.'),
  );
  assert.ok(note, 'the speak note rides the chat notes');
  assert.equal(chatView.chatSpeakNote().className, 'warn-note');
  // The next send clears it (and the stale exec note) and speaks when it can.
  const spoken = installSynth();
  ctx.state.execNote = { key: 'chat:new', text: 'stale note' };
  node = await chatView.render();
  byClass(node, 'composer-input')[0].value = 'again';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.state.execNote, null, 'a new send clears the exec note');
  assert.equal(spoken.length, 1);
  const after = await chatView.render();
  assert.equal(
    byClass(after, 'warn-note').some((n) => n.textContent.includes('could not be spoken')),
    false,
    'the speak note cleared with the successful speak',
  );
  assert.equal(chatView.chatSpeakNote(), null);
});

test('a failed turn ends the voice loop (desktop precedent)', async () => {
  // The terminal error frame.
  const ctx1 = fakeCtx(
    createServer({
      stream: () =>
        ndjsonRes([{ t: 'error', code: 'internal', message: 'The agent hit an error.' }]),
    }),
  );
  let node = await mount(ctx1);
  chatView.setVoiceMode(true);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(chatView.isVoiceMode(), false, 'the error frame ended the loop');
  assert.equal(ctx1.state.chat.error.message, 'The agent hit an error.');

  // A failed stream send.
  const ctx2 = fakeCtx(
    createServer({ stream: () => errorRes({ status: 503, code: 'gateway_down' }) }),
  );
  node = await mount(ctx2);
  chatView.setVoiceMode(true);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(chatView.isVoiceMode(), false);
  assert.equal(ctx2.state.chat.error.code, 'gateway_down');

  // A failed one-shot agents send.
  const ctx3 = fakeCtx(createServer({ chat: () => errorRes({ message: 'Run failed.' }) }));
  ctx3.state.activeProvider = 'codex';
  node = await mount(ctx3);
  chatView.setVoiceMode(true);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(chatView.isVoiceMode(), false);
  assert.equal(ctx3.state.chat.error.message, 'Run failed.');
});

// ── 4. The wire contract through the real lib/api.js ───────────────────

test('send rides the NDJSON stream route; deltas patch, the card answers, the ack rides', async () => {
  const clarify = {
    t: 'prompt',
    id: 'p-clarify',
    method: 'clarify',
    params: { questions: [{ qid: 'q0', question: 'Sure?', choices: ['yes', 'no'] }] },
  };
  const server = createServer({
    stream: (body) => {
      assert.equal(typeof body.text, 'string');
      return ndjsonRes([
        { t: 'start' },
        { t: 'delta', text: 'thi' },
        { t: 'delta', text: 'nk…' },
        clarify,
        { t: 'prompt_cancel', id: 'p-clarify' },
        { t: 'done', reply: 'done reply', sessionId: 's-wire' },
      ]);
    },
  });
  const ctx = fakeCtx(server);
  const node = await mount(ctx);
  // The live bubble's body node, captured like the shell does after each render.
  const bodyNode = new FakeEl('div');
  bodyNode.isConnected = true;
  chatView.setStreamBodyNode(bodyNode);
  const input = byClass(node, 'composer-input')[0];
  input.value = 'wire check';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  // The request the real api client built.
  const streamCall = server.state.calls.find((c) => c.path === '/api/hermes/chat/stream');
  assert.ok(streamCall, 'the send rode POST /api/hermes/chat/stream');
  assert.deepEqual(streamCall.body, {
    text: 'wire check',
    profile: null,
    sessionId: null,
    execMode: 'desktop',
  });
  // The pairing token rides the Bearer header, never the URL.
  assert.ok(server.state.headers.some((h) => h.Authorization === 'Bearer test-pairing-token-9876'));
  // The delta frames patched the captured body node in place (§3.3).
  assert.equal(bodyNode.textContent, 'think…');
  // The prompt card opened, then its cancel dropped it (§4.4).
  assert.equal(ctx.state.prompts.items.length, 0);
  // The done frame folded the exchange and the CLI's session id took over the route.
  assert.equal(fakeWin.location.hash, '#/sessions/s-wire');
  assert.equal(ctx.state.sessionCache.body.messages.length, 2);
});

test('a clarify card answers through POST /api/hermes/chat/prompt with the wire shape', async () => {
  const server = createServer();
  const ctx = fakeCtx(server);
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'clarify',
        id: 'c-wire',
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
  const node = await mount(ctx);
  await buttonsWithText(node, 'yes')[0].dispatch('click'); // a lone choice answers at once
  await flush();
  const call = server.state.calls.find((c) => c.path === '/api/hermes/chat/prompt');
  assert.ok(call, 'the answer rode the prompt route');
  assert.deepEqual(call.body, {
    id: 'c-wire',
    result: { answers: { q0: 'yes' }, outcome: 'submitted' },
  });
  assert.equal(ctx.state.prompts.items.length, 0, 'the settled card dropped');
});

test('an approval card acks once and answers with the choice', async () => {
  const server = createServer();
  const ctx = fakeCtx(server);
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'approval',
        id: 'a-wire',
        command: 'rm -rf build',
        description: 'Delete the build folder?',
        choices: ['once', 'deny'],
        requestId: 'r-wire',
        sessionId: 's-wire',
        busy: false,
        error: null,
      },
    ],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await mount(ctx);
  await flush(); // the render fires the courtesy ack
  const ack = server.state.calls.find((c) => c.path === '/api/hermes/chat/prompt/ack');
  assert.deepEqual(ack.body, { session_id: 's-wire', request_id: 'r-wire' });
  await buttonsWithText(node, 'once')[0].dispatch('click');
  await flush();
  const answer = server.state.calls.find((c) => c.path === '/api/hermes/chat/prompt');
  assert.deepEqual(answer.body, { id: 'a-wire', result: { choice: 'once' } });
});

test('a dead stream (no terminal frame) lands the honest connection-lost note', async () => {
  const server = createServer({
    stream: () => ndjsonRes([{ t: 'start' }, { t: 'delta', text: 'partial' }]),
  });
  const ctx = fakeCtx(server);
  const node = await mount(ctx);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.state.chat.sending, false);
  assert.equal(ctx.state.chat.error, null);
  assert.equal(ctx.state.chat.note.href, '#/sessions');
  const repainted = await chatView.render();
  assert.ok(
    byClass(repainted, 'chat-lost-note').some((n) => n.textContent.includes('Connection lost.')),
  );
});

test('the read-aloud button caps one read at SPEAK_LIMIT', async () => {
  const spoken = installSynth();
  const ctx = fakeCtx();
  ctx.state.sessionCache = {
    key: 'chat:new',
    phase: 'ready',
    body: { session: {}, messages: [{ role: 'assistant', text: 'y'.repeat(9000) }] },
  };
  const node = await mount(ctx);
  await byClass(node, 'bubble-speak')[0].dispatch('click');
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].length, chatView.SPEAK_LIMIT);
});

test('the profile read failing degrades to no picker (the CLI default rides the send)', async () => {
  const server = createServer({ failProfiles: { status: 500, message: 'no list' } });
  const ctx = fakeCtx(server);
  const node = await mount(ctx);
  assert.equal(byClass(node, 'chat-profile-select').length, 0);
  assert.equal(ctx.state.profilesCache.phase, 'error');
  // The send still goes out without a profile (the CLI's active one answers).
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  const streamCall = server.state.calls.find((c) => c.path === '/api/hermes/chat/stream');
  assert.equal(streamCall.body.profile, null);
  assert.equal(streamCall.body.text, 'hi');
});
// ── 5. Branch closure: stale frames, composer guards, degraded picks ────

test('late frames from a settled send are stale and ignored (§3.3 guard)', async () => {
  // A drip stream the test feeds frame by frame: the send goes out, the route moves on
  // (the shell resets state.chat), and only then do the late frames land — every one of
  // them must be ignored by the view's stale guard.
  const drip = {};
  const server = createServer({
    stream: () => {
      let ctrl;
      const body = new ReadableStream({
        start(c) {
          ctrl = c;
          c.enqueue(new TextEncoder().encode(`${JSON.stringify({ t: 'start' })}\n`));
          drip.push = (f) => ctrl.enqueue(new TextEncoder().encode(`${JSON.stringify(f)}\n`));
          drip.close = () => ctrl.close();
        },
      });
      return streamRes(body);
    },
  });
  const ctx = fakeCtx(server);
  const node = await mount(ctx);
  const bodyNode = new FakeEl('div');
  bodyNode.isConnected = true;
  chatView.setStreamBodyNode(bodyNode);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(ctx.state.chat.sending, true, 'the send is in flight');
  // The route moved on: the shell aborts + resets (app.js render does exactly this).
  ctx.state.chat = { key: null, sending: false, error: null, stream: null, note: null };
  drip.push({ t: 'delta', text: 'late' });
  drip.push({ t: 'prompt', id: 'late', method: 'approval', params: { command: 'x' } });
  drip.push(null); // a junk frame never crashes the reducer
  drip.push({ t: 'done', reply: 'late reply', sessionId: null });
  drip.close();
  await flush();
  await flush();
  assert.equal(bodyNode.textContent, '', 'the late delta never patched the bubble');
  assert.equal(ctx.state.prompts.items.length, 0, 'the late prompt opened no card');
  assert.equal(ctx.state.chat.error, null);
});

test('the composer guards: an empty field never sends; an in-flight send never re-fires', async () => {
  const drip = {};
  const server = createServer({
    stream: () => {
      let ctrl;
      const body = new ReadableStream({
        start(c) {
          ctrl = c;
          drip.push = (f) => ctrl.enqueue(new TextEncoder().encode(`${JSON.stringify(f)}\n`));
          drip.close = () => ctrl.close();
        },
      });
      return streamRes(body);
    },
  });
  const ctx = fakeCtx(server);
  const node = await mount(ctx);
  const input = byClass(node, 'composer-input')[0];
  // Blank text: neither the button nor Enter fires a send.
  input.value = '   ';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await input.dispatch('keydown', { key: 'Enter', isComposing: false });
  await flush();
  assert.equal(
    ctx.server.state.calls.filter((c) => c.path === '/api/hermes/chat/stream').length,
    0,
  );
  // A real send goes out; a second tap while it flies is a no-op.
  input.value = 'real';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(
    ctx.server.state.calls.filter((c) => c.path === '/api/hermes/chat/stream').length,
    1,
  );
  assert.equal(ctx.state.chat.sending, true);
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  assert.equal(
    ctx.server.state.calls.filter((c) => c.path === '/api/hermes/chat/stream').length,
    1,
    'the in-flight guard held',
  );
  drip.push({ t: 'done', reply: 'ok', sessionId: null });
  drip.close();
  await flush();
});

test('a single profile hides the picker (the desktop shows it only when >1)', async () => {
  const ctx = fakeCtx(createServer({ profiles: { profiles: [{ name: 'solo', current: true }] } }));
  const node = await mount(ctx);
  assert.equal(byClass(node, 'chat-profile-select').length, 0);
  assert.equal(ctx.state.profilesCache.phase, 'ready');
});

test('empty replies: nothing spoken, nothing notified, no speak note', async () => {
  const spoken = installSynth();
  const notices = [];
  const server = createServer({
    stream: () => ndjsonRes([{ t: 'done', reply: '', sessionId: null }]),
  });
  const ctx = fakeCtx(server);
  ctx.notifier = { notify: (...a) => notices.push(a) };
  const node = await mount(ctx);
  chatView.setVoiceMode(true);
  fakeDoc.hidden = true;
  try {
    byClass(node, 'composer-input')[0].value = 'hi';
    await buttonsWithText(node, 'Send')[0].dispatch('click');
    await flush();
  } finally {
    fakeDoc.hidden = false;
  }
  assert.equal(spoken.length, 0, 'a blank reply is never spoken');
  assert.equal(notices.length, 0, 'a blank reply never phones');
  assert.equal(chatView.chatSpeakNote(), null);
});

test('a ready transcript cache seeds the fold; an existing session id never jumps', async () => {
  const server = createServer({
    stream: () => ndjsonRes([{ t: 'done', reply: 'second', sessionId: 's1' }]),
  });
  const ctx = fakeCtx(server);
  ctx.state.sessionCache = {
    key: 'chat:new',
    phase: 'ready',
    body: {
      session: { id: 'x' },
      messages: [
        { role: 'user', text: 'first' },
        { role: 'assistant', text: 'first reply' },
      ],
    },
  };
  const node = await mount(ctx);
  byClass(node, 'composer-input')[0].value = 'again';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  const msgs = ctx.state.sessionCache.body.messages;
  assert.deepEqual(
    msgs.map((m) => m.text),
    ['first', 'first reply', 'again', 'second'],
    'the seeded exchange kept its place',
  );
  assert.equal(ctx.state.sessionCache.body.session.id, 'x', 'the cached session id survives');
  assert.equal(fakeWin.location.hash, '#/sessions/s1', 'the reply’s session takes over');
});

test('a prompt restore that lands after the surface changed is dropped', async () => {
  const ctx = fakeCtx();
  let release;
  ctx.server.state.gatePrompts = new Promise((r) => (release = r));
  ctx.server.state.promptsBody = [{ id: 'late', method: 'approval', params: { command: 'x' } }];
  const pending = chatView.restorePrompts('chat:new', 's-late');
  await flush();
  ctx.state.prompts.key = 'session:other'; // the surface changed mid-fetch
  release();
  await pending;
  assert.equal(ctx.state.prompts.items.length, 0, 'the late entries never landed');
});

test('a failing prompt ack is ignored (the courtesy clock-starter)', async () => {
  const server = createServer({
    promptAck: () => errorRes({ status: 500, code: 'internal', message: 'ack down' }),
  });
  const ctx = fakeCtx(server);
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'approval',
        id: 'a-ack-fail',
        command: 'ls',
        description: '',
        choices: ['once', 'deny'],
        requestId: 'r-ack',
        sessionId: 's-ack',
        busy: false,
        error: null,
      },
    ],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await mount(ctx);
  await flush(); // the ack rejects; the view must not crash
  assert.equal(ctx.state.prompts.items.length, 1, 'the card stays');
  const ack = server.state.calls.find((c) => c.path === '/api/hermes/chat/prompt/ack');
  assert.ok(ack, 'the ack still went out');
});

test('Allow all rides the first non-deny choice (all:true) and drops every approval', async () => {
  const server = createServer();
  const ctx = fakeCtx(server);
  const approval = (id) => ({
    kind: 'approval',
    id,
    command: `cmd ${id}`,
    description: '',
    choices: ['once', 'deny'], // no 'always'/'session': the fallback chain picks 'once'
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
  const node = await mount(ctx);
  await buttonsWithText(node, 'Allow all')[0].dispatch('click');
  await flush();
  const responds = server.state.calls.filter((c) => c.path === '/api/hermes/chat/prompt');
  assert.deepEqual(
    responds.map((c) => c.body),
    [{ id: 'p1', result: { choice: 'once', all: true } }],
  );
  assert.equal(ctx.state.prompts.items.length, 0);
  // An approval without a command renders no code block.
  const ctx2 = fakeCtx();
  ctx2.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'approval',
        id: 'a-nocmd',
        command: '',
        description: 'Proceed?',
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
  const node2 = await mount(ctx2);
  assert.equal(byClass(node2, 'approval-cmd').length, 0);
  assert.ok(node2.textContent.includes('Proceed?'));
});

test('a busy clarify card locks its controls (no answers, no send)', async () => {
  const server = createServer();
  const ctx = fakeCtx(server);
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'clarify',
        id: 'c-busy',
        questions: [
          { qid: 'q0', question: 'One?', choices: ['a', 'b'], multiSelect: false },
          { qid: 'q1', question: 'Two?', choices: ['c'], multiSelect: false },
        ],
        answers: { q1: 'pre' },
        sel: {},
        busy: true,
        error: null,
      },
    ],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  const node = await mount(ctx);
  const send = buttonsWithText(node, 'Sending…')[0];
  assert.ok(send, 'the busy send button says Sending…');
  assert.equal(send.getAttribute('disabled'), '');
  // Taps during the busy send change nothing.
  await buttonsWithText(node, 'a')[0].dispatch('click');
  await buttonsWithText(node, 'Send answers')[0]?.dispatch('click');
  await flush();
  assert.equal(ctx.state.prompts.items[0].answers.q0, undefined);
  assert.equal(server.state.calls.filter((c) => c.path === '/api/hermes/chat/prompt').length, 0);
});

test('a question without text hides its paragraph and labels the input Answer', async () => {
  const ctx = fakeCtx();
  ctx.state.prompts = {
    key: 'chat:new',
    items: [
      {
        kind: 'clarify',
        id: 'c-quiet',
        questions: [{ qid: 'q0', question: '', choices: ['a'], multiSelect: false }],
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
  const node = await mount(ctx);
  assert.equal(byClass(node, 'prompt-q-text').length, 0, 'no empty question paragraph');
  assert.equal(byClass(node, 'prompt-input')[0].attributes.get('aria-label'), 'Answer');
});

test('multi-select toggles off: the answer shrinks, then clears to empty', async () => {
  const ctx = fakeCtx();
  const item = {
    kind: 'clarify',
    id: 'c-multi',
    questions: [{ qid: 'q0', question: 'Pick', choices: ['a', 'b', 'c'], multiSelect: true }],
    answers: {},
    sel: {},
    busy: false,
    error: null,
  };
  ctx.state.prompts = {
    key: 'chat:new',
    items: [item],
    note: null,
    restoredFor: 'x',
    acked: new Set(),
  };
  let node = await mount(ctx);
  await buttonsWithText(node, 'a')[0].dispatch('click');
  await buttonsWithText(node, 'b')[0].dispatch('click');
  assert.equal(item.answers.q0, '["a","b"]');
  // Toggle 'a' off again.
  node = await chatView.render();
  await buttonsWithText(node, 'a')[0].dispatch('click');
  assert.equal(item.answers.q0, '["b"]');
  // Toggle 'b' off: nothing chosen -> the empty answer.
  node = await chatView.render();
  await buttonsWithText(node, 'b')[0].dispatch('click');
  assert.equal(item.answers.q0, '');
});

test('restorePrompts tolerates a non-array prompts body and id-less entries', async () => {
  const ctx = fakeCtx();
  ctx.api.chatPrompts = async () => ({ prompts: 'garbage' });
  await chatView.restorePrompts('chat:new', 's-junk');
  assert.deepEqual(ctx.state.prompts.items, []);
  ctx.api.chatPrompts = async () => ({
    prompts: [{ id: 42, method: 'approval', params: {} }, { method: 'approval', params: {} }, null],
  });
  await chatView.restorePrompts('chat:new', 's-junk2');
  assert.deepEqual(ctx.state.prompts.items, [], 'only string ids become cards');
});

test('an unknown permission mode falls back to an empty hint title', async () => {
  const ctx = fakeCtx();
  ctx.state.permMode = 'weird';
  const node = await mount(ctx);
  const perm = byClass(node, 'composer-perm')[0];
  assert.equal(perm.attributes.get('title'), '');
});

test('sendChat defensive branches: null final, dead-with-session, cache drop, terminal defaults', async () => {
  // A stream answer that is not an object: the dead-stream path still tells the truth.
  const ctx1 = fakeCtx();
  ctx1.api.chatStream = async () => null;
  ctx1.state.sessionCache = { key: 'chat:new', phase: 'ready', body: { session: {} } };
  await chatView.sendChat({ key: 'chat:new', sessionId: null, profile: null, text: 'hi' });
  assert.equal(ctx1.state.chat.note.href, '#/sessions');
  assert.equal(ctx1.state.sessionCache, null, 'the stale cache dropped for the refetch');

  // A dead stream on an existing session: the note links that session.
  const ctx2 = fakeCtx();
  ctx2.api.chatStream = async () => ({ terminal: null, dead: true, text: 'part' });
  await chatView.sendChat({ key: 'session:s1', sessionId: 's1', profile: null, text: 'hi' });
  assert.equal(ctx2.state.chat.note.href, '#/sessions/s1');

  // An error frame without code/message: the view's defaults ride.
  const ctx3 = fakeCtx();
  ctx3.api.chatStream = async () => ({ terminal: { t: 'error' }, dead: false });
  await chatView.sendChat({ key: 'chat:new', sessionId: null, profile: null, text: 'hi' });
  assert.equal(ctx3.state.chat.error.code, 'internal');
  assert.equal(ctx3.state.chat.error.message, 'The agent hit an error.');

  // A done frame without a reply string: the fold keeps just the user message.
  const ctx4 = fakeCtx();
  ctx4.api.chatStream = async () => ({ terminal: { t: 'done', sessionId: null }, dead: false });
  await chatView.sendChat({ key: 'chat:new', sessionId: null, profile: null, text: 'hi' });
  assert.equal(ctx4.state.chat.key, null);
  assert.deepEqual(
    ctx4.state.sessionCache.body.messages.map((m) => m.text),
    ['hi'],
  );
});

test('live junk frames are ignored; an approval cancelled by request_id says so', async () => {
  const drip = {};
  const server = createServer({
    stream: () => {
      let ctrl;
      const body = new ReadableStream({
        start(c) {
          ctrl = c;
          drip.push = (f) => ctrl.enqueue(new TextEncoder().encode(`${JSON.stringify(f)}\n`));
          drip.close = () => ctrl.close();
        },
      });
      return streamRes(body);
    },
  });
  const ctx = fakeCtx(server);
  const node = await mount(ctx);
  byClass(node, 'composer-input')[0].value = 'hi';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  // A delta whose text is not a string adds nothing; a cancel with a junk id drops nothing.
  drip.push({ t: 'delta', text: 42 });
  drip.push({ t: 'prompt_cancel', id: 42 });
  drip.push({ t: 'approvals_cancelled', request_ids: 'nope' });
  await flush();
  assert.equal(ctx.state.prompts.items.length, 0);
  assert.equal(ctx.state.prompts.note, null);
  // An approval card, then the gateway cancels it by its REQUEST id.
  drip.push({
    t: 'prompt',
    id: 'f-1',
    method: 'approval',
    params: { command: 'x', request_id: 'r-1', session_id: 's-1' },
  });
  await flush();
  assert.equal(ctx.state.prompts.items.length, 1);
  drip.push({ t: 'approvals_cancelled', request_ids: ['r-1'] });
  await flush();
  assert.equal(ctx.state.prompts.items.length, 0, 'the requestId match dropped the card');
  assert.equal(ctx.state.prompts.note, 'The approval was cancelled (not refused).');
  drip.push({ t: 'done', reply: 'ok', sessionId: null });
  drip.close();
  await flush();
});

test('a declined supervised run skips the snippet: no round 2, the note clears', async () => {
  const server = createServer({
    stream: () =>
      ndjsonRes([
        {
          t: 'done',
          reply: 'Sure:\n```phone-run\nconsole.log(1);\n```\nDone.',
          sessionId: 's-phone',
        },
      ]),
  });
  const ctx = fakeCtx(server);
  ctx.state.execMode = 'phone';
  ctx.state.permMode = 'supervised';
  const node = await mount(ctx);
  byClass(node, 'composer-input')[0].value = 'run it';
  await buttonsWithText(node, 'Send')[0].dispatch('click');
  await flush();
  // The overlay is up (supervised asks); Cancel declines the snippet.
  const overlay = byClass(fakeDoc.body, 'exec-approve-overlay')[0];
  assert.ok(overlay, 'the approval overlay is up');
  await buttonsWithText(overlay, 'Cancel')[0].dispatch('click');
  await flush();
  await flush();
  assert.equal(
    ctx.server.state.calls.filter((c) => c.path === '/api/hermes/chat/stream').length,
    1,
    'the declined snippet never rode back',
  );
  assert.equal(ctx.state.execNote, null, 'the running note cleared');
  assert.equal(fakeDoc.body.children.length, 0, 'the overlay came off');
});

test('loadChatProfiles: a concurrent call reads the loading cache; an empty body degrades', async () => {
  const ctx = fakeCtx();
  const first = chatView.loadChatProfiles();
  const second = await chatView.loadChatProfiles(); // loading: [] instead of a second fetch
  assert.deepEqual(second, []);
  assert.equal((await first).length, 2);
  // A profiles body without the field degrades to [].
  const ctx2 = fakeCtx();
  ctx2.api.profiles = async () => ({});
  ctx2.state.profilesCache = null;
  assert.deepEqual(await chatView.loadChatProfiles(), []);
  assert.equal(ctx2.state.profilesCache.phase, 'ready');
});

test('approveRun(null) still shows the dialog (an empty code block)', async () => {
  const ctx = fakeCtx();
  ctx.state.permMode = 'supervised';
  const pending = chatView.approveRun(null);
  await flush();
  const overlay = byClass(fakeDoc.body, 'exec-approve-overlay')[0];
  assert.ok(overlay);
  assert.equal(byClass(overlay, 'exec-approve-code')[0].textContent, '');
  await buttonsWithText(overlay, 'Run')[0].dispatch('click');
  assert.equal(await pending, true);
});

test('a role-less cached message reads as an assistant bubble', async () => {
  const ctx = fakeCtx();
  ctx.state.sessionCache = {
    key: 'chat:new',
    phase: 'ready',
    body: { session: {}, messages: [{ text: 'no role here' }] },
  };
  const node = await mount(ctx);
  const bubble = byClass(node, 'bubble')[0];
  assert.equal(bubble.attributes.get('data-role'), 'assistant');
  assert.equal(byClass(bubble, 'bubble-role')[0].textContent, 'message');
});
