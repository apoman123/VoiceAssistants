// Tests for views/home.js — the desktop-aligned Home dashboard (V5).
//
// Two layers, both offline (same pattern as tests/listening.test.js):
//   1. PURE unit tests of the exported wording helpers (statusLine, answersLine,
//      recentMeta) — no DOM, no fetch.
//   2. Integration tests of render(): a minimal DOM shim stands in for the document and a
//      fake LAN server (fetch stub) serves GET /api/hermes/home, /api/backend and
//      /api/hermes/profiles; POST /api/backend/profile mutates the served backend the way
//      the real route does (the pick changes what the next render reads), so the
//      pick-and-refresh assertions are real data flow, not mocks of the view's logic.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { answersLine, recentMeta, render, statusLine } from '../views/home.js';

// ── Minimal DOM shim ─────────────────────────────────────────────────────────
// Enough of the document/element surface for lib/ui.js el() and this view:
// createElement, textContent, className, setAttribute (value/disabled reflected),
// listeners, append/replaceChildren. Property reflection mirrors the real DOM for
// the properties the view sets.

class FakeEl {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.replacedWith = undefined;
    this._text = undefined;
    this.value = undefined;
    this.disabled = undefined;
  }
  get className() {
    return this.attributes.class ?? '';
  }
  set className(v) {
    this.attributes.class = String(v);
  }
  get textContent() {
    const kidText = this.children.map((c) => c.textContent ?? '').join('');
    return this._text != null ? this._text + kidText : kidText;
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === 'value') this.value = String(v);
    if (k === 'disabled') this.disabled = true;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this._text = undefined;
    this.children = [...nodes];
  }
  replaceWith(node) {
    this.replacedWith = node;
  }
}

globalThis.document = {
  createElement: (tag) => new FakeEl(tag),
  createTextNode: (text) => ({ textContent: String(text) }),
};

/** Fire one event on a node; resolves once every handler's promise settles. */
function fire(node, type, extra = {}) {
  const event = { type, target: node, currentTarget: node, ...extra };
  return Promise.all((node.listeners[type] ?? []).map((fn) => fn(event)));
}

/** Depth-first search over element children. */
function all(node, pred, out = []) {
  for (const c of node.children) {
    if (c instanceof FakeEl) {
      if (pred(c)) out.push(c);
      all(c, pred, out);
    }
  }
  return out;
}

const byClass = (node, cls) => all(node, (n) => n.className.split(/\s+/).includes(cls));
const byTag = (node, tag) => all(node, (n) => n.tagName === tag);
const byK = (node, k) => all(node, (n) => n.attributes['data-k'] === k)[0] ?? null;
const byState = (node, kind) => all(node, (n) => n.attributes['data-kind'] === kind)[0] ?? null;
const byRole = (node, role) => all(node, (n) => n.attributes.role === role)[0] ?? null;
const retryButton = (node) =>
  byClass(node, 'state-action').find((n) => n.textContent === 'Try again') ?? null;
const isSelected = (option) => option.attributes.selected !== undefined;
/** Let promise-only chains (render's void refresh(), handlers) drain. */
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Fake LAN server ──────────────────────────────────────────────────────────

const HOME = (over = {}) => ({
  found: true,
  version: '0.23.0',
  gateway: { running: true, pid: 4242, heartbeat: '3s ago' },
  recent: [
    { id: 's1', title: 'Ship the mobile port', profile: 'edith', lastActive: '2m ago' },
    { id: 's2', title: 'Plan wave 2', profile: 'work', lastActive: '1h ago' },
    { id: null, title: 'Row without an id', profile: null, lastActive: '2m ago' },
  ],
  ...over,
});
const BACKEND = (over = {}) => ({
  provider: 'hermes',
  model: 'claude-sonnet-4.5',
  profile: 'edith',
  auto: false,
  ...over,
});
const PROFILES = [
  { name: 'edith', current: true, model: 'claude-sonnet-4.5' },
  { name: 'work', current: false, model: null },
];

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
 * A fake LAN server over the four routes the Home view reads: GET /api/hermes/home,
 * /api/backend and /api/hermes/profiles plus POST /api/backend/profile. The POST mutates
 * the served backend (like the real route storing the pick), fail* slots force failures,
 * and `gate` holds every answer until released (for the loading-state test).
 */
function createServer(over = {}) {
  const state = {
    home: over.home !== undefined ? over.home : HOME(),
    backend: over.backend !== undefined ? over.backend : BACKEND(),
    profiles: over.profiles !== undefined ? over.profiles : PROFILES,
    failHome: null,
    failBackend: null,
    failProfiles: null,
    failPost: null,
    gate: null,
    calls: [],
  };
  return {
    state,
    fetch: async (url, init = {}) => {
      if (state.gate) await state.gate;
      const method = init.method ?? 'GET';
      const { pathname } = new URL(url);
      state.calls.push({ method, path: pathname, body: init.body ? JSON.parse(init.body) : null });
      if (method === 'GET' && pathname === '/api/hermes/home') {
        if (state.failHome === 'network') throw new Error('Could not reach the desktop server.');
        if (state.failHome === 'null-body') return jsonResponse(200, null);
        if (state.failHome) return errorRes(state.failHome);
        return jsonResponse(200, state.home);
      }
      if (method === 'GET' && pathname === '/api/backend') {
        if (state.failBackend) return errorRes(state.failBackend);
        return jsonResponse(200, state.backend);
      }
      if (method === 'GET' && pathname === '/api/hermes/profiles') {
        if (state.failProfiles) return errorRes(state.failProfiles);
        return jsonResponse(200, { profiles: state.profiles });
      }
      if (method === 'POST' && pathname === '/api/backend/profile') {
        if (state.failPost) return errorRes(state.failPost);
        const body = JSON.parse(init.body ?? '{}');
        // The real route stores the pick (config.hermesProfile); null clears it.
        state.backend = { ...state.backend, profile: body.profile ?? null };
        return jsonResponse(200, state.backend);
      }
      return jsonResponse(404, { error: { code: 'not_found' } });
    },
  };
}

/** Mount the view against a fresh fake server. */
async function mount(server = createServer(), param) {
  globalThis.fetch = server.fetch;
  globalThis.window = { location: { hash: '' } };
  const root = await render(param);
  await settle();
  return root;
}

// ── 1. Pure wording helpers ──────────────────────────────────────────────────

describe('statusLine (desktop Home card wording)', () => {
  test('running gateway: version · Gateway running (pid N) · heartbeat', () => {
    assert.equal(
      statusLine({
        version: '0.23.0',
        gateway: { running: true, pid: 4242, heartbeat: '3s ago' },
      }),
      'v0.23.0 · Gateway running (pid 4242) · 3s ago',
    );
  });

  test('running without version, pid or heartbeat degrades to the plain line', () => {
    assert.equal(
      statusLine({ version: null, gateway: { running: true, pid: null, heartbeat: null } }),
      'Gateway running',
    );
  });

  test('running without a pid keeps the version and heartbeat', () => {
    assert.equal(
      statusLine({ version: '1.2.3', gateway: { running: true, pid: 0, heartbeat: '9s ago' } }),
      'v1.2.3 · Gateway running · 9s ago',
    );
  });

  test('stopped and unavailable match the desktop lines', () => {
    assert.equal(
      statusLine({ gateway: { running: false, pid: null, heartbeat: null } }),
      'Gateway stopped — turns still work; scheduled jobs wait for it.',
    );
    assert.equal(statusLine({ gateway: null }), 'Gateway status unavailable — turns still work.');
  });
});

describe('answersLine (the desktop "why" line)', () => {
  test('hermes backend with profile and model', () => {
    assert.equal(
      answersLine({ provider: 'hermes', profile: 'edith', model: 'claude-sonnet-4.5' }),
      'The chat answers as edith on claude-sonnet-4.5.',
    );
  });

  test('hermes without a profile falls back to the CLI wording', () => {
    assert.equal(
      answersLine({ provider: 'hermes', profile: null, model: null }),
      "The chat answers as the CLI's active profile.",
    );
  });

  test('no backend (or an unreadable one) shows nothing', () => {
    assert.equal(answersLine(null), null);
    assert.equal(answersLine({ provider: 'codex', profile: 'x', model: null }), null);
  });

  test('the legacy app provider keeps the desktop line', () => {
    assert.equal(answersLine({ provider: 'app' }), "The chat runs on the app's own models.");
  });
});

describe('recentMeta (profile · last-active meta line)', () => {
  test('CLI-ready last-active text passes through with the profile', () => {
    assert.equal(recentMeta({ profile: 'edith', lastActive: '2m ago' }), 'edith · 2m ago');
  });

  test('an ISO timestamp is parsed into relative form', () => {
    const iso = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    assert.equal(recentMeta({ lastActive: iso }), '3m ago');
  });

  test('missing pieces drop out; nothing left is an empty string', () => {
    assert.equal(recentMeta({ profile: 'work' }), 'work');
    assert.equal(recentMeta({}), '');
  });
});

// ── 2. render() integration ──────────────────────────────────────────────────

describe('render() integration', () => {
  test('the loading panel shows until the reads land', async () => {
    const server = createServer();
    let release;
    server.state.gate = new Promise((r) => {
      release = r;
    });
    globalThis.fetch = server.fetch;
    globalThis.window = { location: { hash: '' } };
    const root = await render();
    assert.ok(byState(root, 'loading'), 'the loading panel is up while the reads are in flight');
    release();
    await settle(5);
    assert.ok(byK(root, 'home-status'), 'the body replaces the panel once the reads land');
  });

  test('the desktop-aligned body: actions, status line, picker, answers-as, recents, quick links', async () => {
    const root = await mount();
    // Headings mirror the desktop Home (panel.js home()/hermesHomeGroup()).
    const headings = byTag(root, 'h2').map((n) => n.textContent);
    assert.deepEqual(headings, ['Hermes agent', 'Recent sessions', 'Quick links']);
    // The status line reads exactly like the desktop's.
    assert.equal(
      byK(root, 'home-status').textContent,
      'v0.23.0 · Gateway running (pid 4242) · 3s ago',
    );
    // The action grid: the desktop's two-column .actions, touch-adapted; the desktop-only
    // 'Ask about an area' (mouse screen-area pick) and 'Show <profile>' (overlay summon)
    // are not rendered on the phone.
    const buttons = byTag(root, 'button').map((n) => n.textContent);
    assert.deepEqual(buttons, ['Ask', 'Show list', 'New chat']);
    assert.ok(byClass(byK(root, 'ask'), 'cron-primary'), 'Ask keeps the desktop emphasis');
    const group = all(root, (n) => n.attributes.role === 'group')[0];
    assert.equal(group.attributes['aria-label'], 'Actions');
    // The answers-as line carries role=status like the desktop's .why line.
    assert.equal(
      byRole(root, 'status').textContent,
      'The chat answers as edith on claude-sonnet-4.5.',
    );
    // Recent rows: id → a link to the transcript; no id → a plain row. Meta keeps the
    // server's ready-made last-active text.
    const rows = byClass(root, 'row').filter((n) => n.tagName === 'a' || n.tagName === 'div');
    const sessionRows = rows.filter((n) =>
      ['Ship the mobile port', 'Plan wave 2', 'Row without an id'].includes(
        byClass(n, 'row-title')[0]?.textContent,
      ),
    );
    assert.equal(sessionRows.length, 3);
    assert.equal(sessionRows[0].tagName, 'a');
    assert.equal(sessionRows[0].attributes.href, '#/sessions/s1');
    assert.equal(byClass(sessionRows[0], 'row-meta')[0].textContent, 'edith · 2m ago');
    assert.equal(sessionRows[1].attributes.href, '#/sessions/s2');
    assert.equal(sessionRows[2].tagName, 'div', 'a session without an id is not a link');
    assert.equal(byClass(sessionRows[2], 'row-meta')[0].textContent, '2m ago');
    // The mobile-only quick-links hub is kept.
    const quick = byClass(root, 'row').filter((n) =>
      ['#/memory', '#/model', '#/abilities', '#/settings', '#/whatsnew'].includes(
        n.attributes.href,
      ),
    );
    assert.equal(quick.length, 5);
  });

  test('the picker lists the profiles with the current one marked (current)', async () => {
    const root = await mount();
    const select = byK(root, 'home-hermesprofile');
    assert.equal(select.tagName, 'select');
    assert.equal(select.attributes['aria-label'], 'Hermes profile');
    const options = byTag(select, 'option');
    assert.equal(options.length, 3);
    assert.equal(options[0].textContent, "The CLI's active profile");
    assert.ok(!isSelected(options[0]), 'the backend names edith, so the default is not selected');
    assert.equal(options[1].textContent, 'edith (current)');
    assert.ok(isSelected(options[1]));
    assert.equal(options[2].textContent, 'work');
    assert.ok(!isSelected(options[2]));
  });

  test('the action buttons navigate the hash router', async () => {
    const root = await mount();
    await fire(byK(root, 'ask'), 'click');
    assert.equal(globalThis.window.location.hash, '#/chat');
    await fire(byK(root, 'list'), 'click');
    assert.equal(globalThis.window.location.hash, '#/sessions');
    await fire(byK(root, 'new'), 'click');
    assert.equal(globalThis.window.location.hash, '#/chat');
  });

  test('picking a profile writes the desktop backend and refreshes in place', async () => {
    const server = createServer();
    const root = await mount(server);
    const select = byK(root, 'home-hermesprofile');
    select.value = 'work';
    await fire(select, 'change');
    await settle();
    assert.deepEqual(
      server.state.calls.filter((c) => c.method === 'POST'),
      [{ method: 'POST', path: '/api/backend/profile', body: { profile: 'work' } }],
    );
    // The re-rendered page follows the new backend.
    assert.equal(
      byRole(root, 'status').textContent,
      'The chat answers as work on claude-sonnet-4.5.',
    );
    const options = byTag(byK(root, 'home-hermesprofile'), 'option');
    assert.ok(isSelected(options[2]), 'work is now the picked profile');
    assert.ok(!isSelected(options[1]), 'edith stays marked (current) but is no longer picked');
    // Clearing the pick posts null and restores the CLI wording.
    byK(root, 'home-hermesprofile').value = '';
    await fire(byK(root, 'home-hermesprofile'), 'change');
    await settle();
    assert.deepEqual(server.state.calls.filter((c) => c.method === 'POST').at(-1), {
      method: 'POST',
      path: '/api/backend/profile',
      body: { profile: null },
    });
    assert.equal(
      byRole(root, 'status').textContent,
      "The chat answers as the CLI's active profile on claude-sonnet-4.5.",
    );
  });

  test('a failed pick shows the error; Retry re-renders without re-posting', async () => {
    const server = createServer();
    server.state.failPost = {
      status: 503,
      code: 'gateway_down',
      message: 'The gateway is not running.',
    };
    const root = await mount(server);
    const select = byK(root, 'home-hermesprofile');
    select.value = 'work';
    await fire(select, 'change');
    await settle();
    const err = byState(root, 'error');
    assert.ok(err, 'the failed write surfaces as the error panel');
    assert.ok(err.textContent.includes('The gateway is not running.'));
    server.state.failPost = null;
    await fire(retryButton(root), 'click');
    await settle();
    assert.ok(byK(root, 'home-hermesprofile'), 'the retry restores the body in place');
    assert.equal(
      server.state.calls.filter((c) => c.method === 'POST').length,
      1,
      'the retry refreshes with reads only — it never re-posts the pick',
    );
  });

  test('a failed home read shows the error panel; Retry recovers', async () => {
    const server = createServer();
    server.state.failHome = {
      status: 503,
      code: 'hermes_failed',
      message: 'The hermes CLI did not answer.',
    };
    const root = await mount(server);
    const err = byState(root, 'error');
    assert.ok(err.textContent.includes('The hermes CLI did not answer.'));
    server.state.failHome = null;
    await fire(retryButton(root), 'click');
    await settle();
    assert.ok(byK(root, 'home-status'), 'the retry renders the body');
  });

  test('an unreadable home body (null JSON) reads as an error, not a crash', async () => {
    const server = createServer();
    server.state.failHome = 'null-body';
    const root = await mount(server);
    const err = byState(root, 'error');
    assert.ok(err, 'the api layer turns an unreadable body into a typed error');
    assert.ok(err.textContent.includes('Server returned an unreadable response.'));
  });

  test('a missing found flag reads as "Hermes not detected" with the actions kept', async () => {
    const server = createServer({ home: { version: null, gateway: null, recent: [] } });
    const root = await mount(server);
    const empty = byState(root, 'empty');
    assert.ok(empty.textContent.includes('Hermes not detected'));
    assert.equal(byTag(root, 'button').length, 3, 'the action grid still renders');
    assert.equal(byK(root, 'home-status'), null, 'no status card without a detected agent');
  });

  test('no recent sessions shows the desktop empty line', async () => {
    const server = createServer({ home: HOME({ recent: [] }) });
    const root = await mount(server);
    const empties = byClass(root, 'state').filter((n) => n.attributes['data-kind'] === 'empty');
    assert.equal(empties.length, 1);
    assert.ok(empties[0].textContent.includes('No sessions yet'));
    assert.ok(empties[0].textContent.includes('Ask it something.'));
  });

  test('a malformed recent list renders as empty, and a bare row drops its meta line', async () => {
    // recent is not an array → treated as empty (the server contract can drift).
    const server = createServer({ home: HOME({ recent: 'garbage' }) });
    const root = await mount(server);
    const empties = byClass(root, 'state').filter((n) => n.attributes['data-kind'] === 'empty');
    assert.equal(empties.length, 1);
    assert.ok(empties[0].textContent.includes('No sessions yet'));
    // A row with neither a title nor profile nor last-active: the title falls back to
    // '(untitled)' and there is no row-meta node at all.
    const bare = createServer({ home: HOME({ recent: [{ id: 's9' }] }) });
    const root2 = await mount(bare);
    const row = byTag(root2, 'a').find((n) => n.attributes.href === '#/sessions/s9');
    assert.ok(row, 'the id-only row is still a link');
    assert.equal(byClass(row, 'row-meta').length, 0, 'no empty meta node');
    assert.equal(byClass(row, 'row-title')[0].textContent, '(untitled)');
  });

  test('a failed backend read hides the answers-as line and defaults the picker', async () => {
    const server = createServer();
    server.state.failBackend = {
      status: 501,
      code: 'unsupported',
      message: 'Backend control is unavailable.',
    };
    const root = await mount(server);
    assert.equal(byRole(root, 'status'), null, 'no answers-as line without a backend');
    const options = byTag(byK(root, 'home-hermesprofile'), 'option');
    assert.ok(isSelected(options[0]), "the CLI's active profile is the default pick");
    assert.ok(byK(root, 'home-status'), 'the rest of the card still renders');
  });

  test('a failed or non-array profiles read hides the picker only', async () => {
    const failing = createServer();
    failing.state.failProfiles = { status: 500, code: 'hermes_failed', message: 'no list' };
    const root = await mount(failing);
    assert.equal(byK(root, 'home-hermesprofile'), null);
    assert.ok(byK(root, 'home-status'), 'the status card still renders');

    const garbage = createServer({ profiles: 'nope' });
    const root2 = await mount(garbage);
    assert.equal(byK(root2, 'home-hermesprofile'), null, 'a non-array list hides the picker');
  });

  test('the router param is accepted without changing the output', async () => {
    const root = await mount(createServer(), 'ignored');
    assert.ok(byK(root, 'home-status'));
    assert.ok(byK(root, 'home-hermesprofile'));
  });
});
