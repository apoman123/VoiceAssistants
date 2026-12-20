// Tests for views/model.js — the desktop-aligned Model page (V6).
//
// Two layers, both offline (same pattern as tests/home.test.js):
//   1. PURE unit tests of the exported helpers (headSummary, whyLine, profileOptionText,
//      modelOptionText, toRosterRow, profileWords) — no DOM, no fetch.
//   2. Integration tests of render(): a minimal DOM shim stands in for the document and a
//      fake LAN server (fetch stub) serves the Model page's routes — GET /api/status,
//      /api/backend, /api/model/catalog, /api/hermes/profiles and one
//      /api/hermes/profiles/<name> detail per profile, POST /api/backend/profile and
//      /api/backend/model. The POSTs mutate the served backend the way the real routes
//      do (the pick changes what the next render reads), so the pick-and-refresh
//      assertions are real data flow, not mocks of the view's logic.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  headSummary,
  modelOptionText,
  profileOptionText,
  profileWords,
  render,
  toRosterRow,
  whyLine,
} from '../views/model.js';

// ── Minimal DOM shim ─────────────────────────────────────────────────────────
// Enough of the document/element surface for lib/ui.js el() and this view:
// createElement, textContent, className, setAttribute (value/disabled reflected),
// listeners, append/replaceChildren. Property reflection mirrors the real DOM for
// the properties the view sets (select.disabled, the error slot's hidden).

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
    this.hidden = undefined;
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
const byAria = (node, aria) => all(node, (n) => n.attributes['aria-label'] === aria);
const retryButton = (node) =>
  byClass(node, 'state-action').find((n) => n.textContent === 'Try again') ?? null;
const isSelected = (option) => option.attributes.selected !== undefined;
/** Let promise-only chains (render's void refresh(), handlers) drain. */
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Fake LAN server ──────────────────────────────────────────────────────────
// Fixtures mirror the real shapes: the CLI `profile list` table rows the sidecar's
// parseProfileList produces (the model column is truncated to 26 chars by the CLI),
// the `profile show` detail bodies parseProfileShow produces (the Model value keeps
// the CLI's ' (provider)' marker), and the LAN route bodies around them.

const STATUS = { ok: true, version: '9.9.9', hermes: { found: true, version: '0.23.0' } };
const BACKEND = { provider: 'hermes', model: 'claude-sonnet-4.5', profile: 'edith', auto: true };
const CATALOG = {
  models: [
    { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' },
    { id: 'gpt-5.2', name: 'GPT-5.2' },
  ],
  status: 'ready',
  note: null,
};
const PROFILES = [
  {
    name: 'default',
    current: false,
    model: 'orcarouter/Qwen3.8-Unc',
    gateway: 'running',
    alias: null,
    distribution: null,
  },
  {
    name: 'edith',
    current: true,
    model: 'Qwen4-35B-A3B',
    gateway: 'running',
    alias: 'edith',
    distribution: null,
  },
  {
    name: 'karen',
    current: false,
    model: null,
    gateway: 'stopped',
    alias: null,
    distribution: 'beta@1.0',
  },
  {
    name: 'work',
    current: false,
    model: 'gpt-5.2',
    gateway: 'running',
    alias: null,
    distribution: null,
  },
];
const DETAILS = {
  default: {
    name: 'default',
    path: 'C:\\Users\\tester\\.hermes',
    model: 'orcarouter/Qwen3.8-27B-Uncensored-FP8',
    gateway: 'running',
    skills: 12,
    dotEnv: true,
    soulMd: false,
    alias: null,
    aliasRaw: '',
  },
  edith: {
    name: 'edith',
    path: 'C:\\Users\\tester\\.hermes\\profiles\\edith',
    model: 'Qwen4-35B-A3B (custom)',
    gateway: 'running',
    skills: 3,
    dotEnv: true,
    soulMd: true,
    alias: 'edith',
    aliasRaw: 'edith → hermes -p edith',
  },
  karen: {
    name: 'karen',
    path: 'C:\\Users\\tester\\.hermes\\profiles\\karen',
    model: null,
    gateway: 'stopped',
    skills: 0,
    dotEnv: false,
    soulMd: false,
    alias: null,
    aliasRaw: '',
  },
  work: {
    name: 'work',
    path: 'C:\\Users\\tester\\.hermes\\profiles\\work',
    model: 'gpt-5.2',
    gateway: 'running',
    skills: 1,
    dotEnv: false,
    soulMd: false,
    alias: null,
    aliasRaw: '',
  },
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

/**
 * A fake LAN server over the Model page's routes. The POSTs mutate the served backend
 * (like the real routes storing the pick); fail* slots force failures (failDetail is a
 * Set of profile names whose detail read fails); `gate` holds every answer until
 * released (for the loading-state test).
 */
function createServer(over = {}) {
  const state = {
    status: over.status !== undefined ? over.status : STATUS,
    backend: over.backend !== undefined ? over.backend : BACKEND,
    catalog: over.catalog !== undefined ? over.catalog : CATALOG,
    profiles: over.profiles !== undefined ? over.profiles : PROFILES,
    details: over.details !== undefined ? over.details : DETAILS,
    failStatus: null,
    failBackend: null,
    failCatalog: null,
    failProfiles: null,
    failPostProfile: null,
    failPostModel: null,
    failDetail: new Set(),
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
      if (method === 'GET' && pathname === '/api/status') {
        if (state.failStatus) return errorRes(state.failStatus);
        return jsonResponse(200, state.status);
      }
      if (method === 'GET' && pathname === '/api/backend') {
        if (state.failBackend) return errorRes(state.failBackend);
        return jsonResponse(200, state.backend);
      }
      if (method === 'GET' && pathname === '/api/model/catalog') {
        if (state.failCatalog) return errorRes(state.failCatalog);
        return jsonResponse(200, state.catalog);
      }
      if (method === 'GET' && pathname === '/api/hermes/profiles') {
        if (state.failProfiles) return errorRes(state.failProfiles);
        return jsonResponse(200, { profiles: state.profiles });
      }
      if (method === 'GET' && pathname.startsWith('/api/hermes/profiles/')) {
        const name = decodeURIComponent(pathname.slice('/api/hermes/profiles/'.length));
        if (state.failDetail.has(name)) return errorRes({ status: 502, message: 'CLI failed.' });
        const detail = state.details[name];
        if (detail == null) return errorRes({ status: 404, message: 'No such profile.' });
        return jsonResponse(200, { profile: detail });
      }
      if (method === 'POST' && pathname === '/api/backend/profile') {
        if (state.failPostProfile) return errorRes(state.failPostProfile);
        const body = JSON.parse(init.body ?? '{}');
        // The real route stores the pick; null clears it back to the CLI's active one.
        state.backend = { ...state.backend, profile: body.profile ?? null };
        return jsonResponse(200, state.backend);
      }
      if (method === 'POST' && pathname === '/api/backend/model') {
        if (state.failPostModel) return errorRes(state.failPostModel);
        const body = JSON.parse(init.body ?? '{}');
        state.backend = { ...state.backend, model: body.model ?? null };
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

/** The profile row button for one name. */
const profileRow = (root, name) => byK(root, `model-profile-${name}`);
/** The row-meta texts of every profile row, keyed by profile name. */
function rowMetaTexts(root) {
  const out = {};
  for (const row of all(root, (n) => n.attributes['data-k']?.startsWith?.('model-profile-'))) {
    const meta = byClass(row, 'row-meta')[0];
    out[row.attributes['data-k'].slice('model-profile-'.length)] = meta?.textContent ?? null;
  }
  return out;
}
/** The chips on one profile row (their text). */
const rowChips = (row) => byClass(row, 'chip').map((c) => c.textContent);

// ── 1. Pure helpers ──────────────────────────────────────────────────────────

describe('headSummary (the desktop head line)', () => {
  test('ready catalog: v<version> · <N> models, verbatim desktop shape', () => {
    assert.equal(headSummary(STATUS, CATALOG), 'v0.23.0 · 2 models');
  });
  test('not found: the desktop hint line', () => {
    assert.equal(
      headSummary({ hermes: { found: false, version: null } }, CATALOG),
      'Not installed on this computer.',
    );
    assert.equal(headSummary(null, CATALOG), 'Not installed on this computer.');
  });
  test('found but catalog not ready: the note, else the desktop fallback', () => {
    const status = { hermes: { found: true, version: '0.23.0' } };
    assert.equal(
      headSummary(status, { models: [], status: 'none', note: 'Run hermes model once.' }),
      'Run hermes model once.',
    );
    assert.equal(headSummary(status, { models: [], status: 'none' }), 'No models reported.');
    assert.equal(headSummary(status, null), 'No models reported.');
  });
  test('a missing version drops the v-part, not the count', () => {
    assert.equal(headSummary({ hermes: { found: true, version: null } }, CATALOG), '2 models');
  });
});

describe('whyLine (the desktop status line, verbatim)', () => {
  test('full backend: model + profile + the auto tail', () => {
    assert.equal(
      whyLine({ provider: 'hermes', model: 'claude-sonnet-4.5', profile: 'edith', auto: true }),
      "The chat runs through Hermes on claude-sonnet-4.5 as the edith profile now — the default: this app is that agent's interface.",
    );
  });
  test('no auto tail when auto is false; missing model/profile drop their parts', () => {
    assert.equal(
      whyLine({ provider: 'hermes', model: 'gpt-5.2', profile: null, auto: false }),
      'The chat runs through Hermes on gpt-5.2 now.',
    );
    assert.equal(
      whyLine({ provider: 'hermes', model: null, profile: 'work', auto: false }),
      'The chat runs through Hermes as the work profile now.',
    );
  });
  test('no backend: nothing to say', () => {
    assert.equal(whyLine(null), null);
  });
});

describe('profileOptionText / modelOptionText (the select options)', () => {
  test('the CLI current pick is marked (current)', () => {
    assert.equal(profileOptionText({ name: 'edith', current: true }), 'edith (current)');
    assert.equal(profileOptionText({ name: 'karen', current: false }), 'karen');
    assert.equal(profileOptionText(null), '');
  });
  test('the model option prefers the name, falls back to the id', () => {
    assert.equal(modelOptionText({ id: 'gpt-5.2', name: 'GPT-5.2' }), 'GPT-5.2');
    assert.equal(modelOptionText({ id: 'raw-model' }), 'raw-model');
    assert.equal(modelOptionText(null), '');
  });
});

describe('toRosterRow (the one clearly-marked LAN adapter)', () => {
  test("splits the CLI's ' (provider)' marker off the detail model; 'custom' is the flag", () => {
    const row = toRosterRow({ name: 'edith', model: 'Qwen4-35B-A3B' }, { model: 'X (custom)' });
    assert.equal(row.model, 'X');
    assert.equal(row.marker, 'custom');
    assert.equal(row.custom, true);
    const provider = toRosterRow({ name: 'p' }, { model: 'M (orcarouter)' });
    assert.equal(provider.model, 'M');
    assert.equal(provider.marker, 'orcarouter');
    assert.equal(provider.custom, false);
  });
  test('a parenthesis not preceded by whitespace is part of the model, not a marker', () => {
    const row = toRosterRow({ name: 'p' }, { model: 'foo(bar)' });
    assert.equal(row.model, 'foo(bar)');
    assert.equal(row.marker, null);
  });
  test('the detail model wins over the truncated list model; empties normalize to null', () => {
    const row = toRosterRow({ name: 'default', model: 'orcarouter/Qwen3.8-Unc' }, { model: '' });
    assert.equal(row.model, null);
    const kept = toRosterRow({ name: 'work', model: 'gpt-5.2' }, { model: null });
    assert.equal(kept.model, 'gpt-5.2');
  });
  test('isDefault: the explicit flag wins; else the built-in name stands in', () => {
    assert.equal(toRosterRow({ name: 'default' }, null).isDefault, true);
    assert.equal(toRosterRow({ name: 'edith' }, null).isDefault, false);
    assert.equal(toRosterRow({ name: 'karen', is_default: true }, null).isDefault, true);
    assert.equal(toRosterRow({ name: 'default', is_default: false }, null).isDefault, false);
  });
  test('gateway running: the detail wins over the list; anything else reads stopped', () => {
    assert.equal(
      toRosterRow({ name: 'p', gateway: 'stopped' }, { gateway: 'running' }).gatewayRunning,
      true,
    );
    assert.equal(toRosterRow({ name: 'p', gateway: 'running' }, null).gatewayRunning, true);
    assert.equal(toRosterRow({ name: 'p', gateway: 'stopped' }, null).gatewayRunning, false);
    assert.equal(toRosterRow({ name: 'p', gateway: null }, null).gatewayRunning, false);
  });
  test('hasEnv comes from the detail .env; skillCount keeps 0 and drops null', () => {
    assert.equal(toRosterRow({ name: 'p' }, { dotEnv: true }).hasEnv, true);
    assert.equal(toRosterRow({ name: 'p' }, null).hasEnv, false);
    assert.equal(toRosterRow({ name: 'p' }, { skills: 0 }).skillCount, 0);
    assert.equal(toRosterRow({ name: 'p' }, { skills: null }).skillCount, null);
    assert.equal(toRosterRow({ name: 'p' }, null).skillCount, null);
  });
  test('null-safe end to end', () => {
    const row = toRosterRow(null, null);
    assert.equal(row.name, '');
    assert.equal(row.isDefault, false);
    assert.equal(row.model, null);
    assert.deepEqual(profileWords(row), []);
  });
});

describe('profileWords (the desktop profCard word order)', () => {
  test('every LAN-carried word, desktop order, dot-joined by the caller', () => {
    const row = toRosterRow(
      { name: 'edith', gateway: 'running', alias: 'edith', distribution: 'beta@2.0' },
      { model: 'M (custom)', dotEnv: true, skills: 3 },
    );
    assert.deepEqual(profileWords(row), [
      'gateway running',
      '.env',
      'alias',
      'M',
      'custom',
      '3 skills',
      'beta@2.0',
    ]);
  });
  test('the skills count pluralizes like the desktop', () => {
    assert.deepEqual(profileWords(toRosterRow({ name: 'p' }, { skills: 1 })), ['1 skill']);
    assert.deepEqual(profileWords(toRosterRow({ name: 'p' }, { skills: 2 })), ['2 skills']);
    assert.deepEqual(profileWords(toRosterRow({ name: 'p' }, { skills: 0 })), ['0 skills']);
  });
  test('missing pieces drop out', () => {
    assert.deepEqual(profileWords(toRosterRow({ name: 'p' }, null)), []);
    assert.deepEqual(profileWords(toRosterRow({ name: 'p', gateway: 'running' }, null)), [
      'gateway running',
    ]);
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
    const root = await mount(server);
    assert.ok(byState(root, 'loading') != null, 'loading panel while gated');
    release();
    await settle();
    assert.equal(byState(root, 'loading'), null);
    assert.ok(all(root, (n) => n.tagName === 'h2').length >= 2);
  });

  test('the head line: Hermes Agent + version · model count + the In use marker', async () => {
    const root = await mount();
    const head = byClass(root, 'row')[0];
    assert.equal(byClass(head, 'row-title')[0].textContent, 'Hermes Agent');
    assert.equal(byClass(head, 'row-meta')[0].textContent, 'v0.23.0 · 2 models');
    const inUse = byAria(root, 'In use');
    assert.equal(inUse.length, 1);
    assert.equal(inUse[0].textContent, 'In use');
    assert.equal(byClass(inUse[0], 'status-dot')[0]?.attributes['data-state'], 'ok');
  });

  test('the Profile select: desktop options, wording and selection', async () => {
    const root = await mount();
    const select = byK(root, 'model-hermesprofile');
    assert.ok(select != null);
    assert.equal(select.attributes['aria-label'], 'Hermes profile');
    const options = byTag(select, 'option');
    assert.deepEqual(
      options.map((o) => o.textContent),
      ["The CLI's active profile", 'default', 'edith (current)', 'karen', 'work'],
    );
    assert.deepEqual(
      options.map(isSelected),
      [false, false, true, false, false],
      'the backend pick is selected',
    );
  });

  test('the Model select: the profile default + catalog models, selected by the backend', async () => {
    const root = await mount();
    const select = byK(root, 'model-hermesmodel');
    assert.equal(select.attributes['aria-label'], 'Hermes model');
    const options = byTag(select, 'option');
    assert.deepEqual(
      options.map((o) => o.textContent),
      ["The profile's default", 'Claude Sonnet 4.5', 'GPT-5.2'],
    );
    assert.deepEqual(options.map(isSelected), [false, true, false]);
  });

  test('the why line states the desktop sentence verbatim', async () => {
    const root = await mount();
    const why = all(root, (n) => n.attributes.role === 'status')[0];
    assert.ok(why != null);
    assert.equal(
      why.textContent,
      "The chat runs through Hermes on claude-sonnet-4.5 as the edith profile now — the default: this app is that agent's interface.",
    );
  });

  test('the Profiles list: heading + count pill + one tappable row per profile', async () => {
    const root = await mount();
    const headings = byTag(root, 'h2').map((h) => h.textContent);
    assert.deepEqual(headings, ['Hermes agent', 'Profiles']);
    assert.equal(byClass(root, 'count-pill')[0]?.textContent, '4');
    for (const name of ['default', 'edith', 'karen', 'work']) {
      assert.ok(profileRow(root, name) != null, `row for ${name}`);
    }
  });

  test('profile rows carry the desktop badges-as-chips and the adapter words', async () => {
    const root = await mount();
    // default: the built-in name stands in for is_default; the detail model is the full id.
    assert.deepEqual(rowChips(profileRow(root, 'default')), ['default']);
    assert.equal(
      rowMetaTexts(root).default,
      'gateway running · .env · orcarouter/Qwen3.8-27B-Uncensored-FP8 · 12 skills',
    );
    // edith: the backend pick answers the chat; the CLI marker is the custom flag.
    assert.deepEqual(rowChips(profileRow(root, 'edith')), ['current']);
    assert.equal(
      rowMetaTexts(root).edith,
      'gateway running · .env · alias · Qwen4-35B-A3B · custom · 3 skills',
    );
    assert.deepEqual(rowChips(profileRow(root, 'karen')), []);
    assert.equal(rowMetaTexts(root).karen, '0 skills · beta@1.0');
    assert.equal(rowMetaTexts(root).work, 'gateway running · gpt-5.2 · 1 skill');
  });

  test('a failed detail read only drops that row .env/skills words', async () => {
    const server = createServer();
    server.state.failDetail.add('karen');
    const root = await mount(server);
    assert.equal(rowMetaTexts(root).karen, 'beta@1.0');
    assert.deepEqual(rowChips(profileRow(root, 'default')), ['default'], 'other rows intact');
  });

  test('the Profile select write POSTs the pick, re-renders and moves the chips', async () => {
    const server = createServer();
    const root = await mount(server);
    const select = byK(root, 'model-hermesprofile');
    select.value = 'karen';
    await fire(select, 'change');
    await settle();
    const post = server.state.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/backend/profile',
    );
    assert.deepEqual(post.body, { profile: 'karen' });
    assert.equal(
      byClass(root, 'view-note').find((n) => n.attributes.role === 'status')?.textContent,
      "The chat runs through Hermes on claude-sonnet-4.5 as the karen profile now — the default: this app is that agent's interface.",
    );
    assert.deepEqual(rowChips(profileRow(root, 'karen')), ['current']);
    assert.deepEqual(rowChips(profileRow(root, 'edith')), []);
    const options = byTag(byK(root, 'model-hermesprofile'), 'option');
    assert.deepEqual(options.map(isSelected), [false, false, false, true, false]);
  });

  test("picking '' posts null and the answering chip falls back to the CLI's current", async () => {
    const server = createServer();
    const root = await mount(server);
    const select = byK(root, 'model-hermesprofile');
    select.value = '';
    await fire(select, 'change');
    await settle();
    const post = server.state.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/backend/profile',
    );
    assert.deepEqual(post.body, { profile: null });
    assert.equal(
      all(root, (n) => n.attributes.role === 'status')[0].textContent,
      "The chat runs through Hermes on claude-sonnet-4.5 now — the default: this app is that agent's interface.",
    );
    assert.deepEqual(rowChips(profileRow(root, 'edith')), ['current'], 'CLI current answers');
  });

  test('a failed select write shows the inline error and re-enables the control', async () => {
    const server = createServer();
    server.state.failPostProfile = { message: 'Gateway refused.' };
    const root = await mount(server);
    const select = byK(root, 'model-hermesprofile');
    select.value = 'karen';
    await fire(select, 'change');
    await settle();
    const slot = byClass(root, 'chat-error').filter((s) => s.hidden === false)[0];
    assert.ok(slot != null, 'the profile row slot is the revealed one');
    assert.equal(slot.textContent, 'Gateway refused.');
    assert.equal(select.disabled, false, 're-enabled for another try');
    assert.ok(profileRow(root, 'work') != null, 'the page stays alive');
    // A second try with the failure cleared succeeds.
    server.state.failPostProfile = null;
    select.value = 'work';
    await fire(select, 'change');
    await settle();
    assert.deepEqual(rowChips(profileRow(root, 'work')), ['current']);
  });

  test('the Model select write POSTs the model and re-renders the why line', async () => {
    const server = createServer();
    const root = await mount(server);
    const select = byK(root, 'model-hermesmodel');
    select.value = 'gpt-5.2';
    await fire(select, 'change');
    await settle();
    const post = server.state.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/backend/model',
    );
    assert.deepEqual(post.body, { model: 'gpt-5.2' });
    assert.match(
      all(root, (n) => n.attributes.role === 'status')[0].textContent,
      /^The chat runs through Hermes on gpt-5\.2 as the edith profile now/,
    );
    assert.deepEqual(byTag(byK(root, 'model-hermesmodel'), 'option').map(isSelected), [
      false,
      false,
      true,
    ]);
  });

  test("the model '' posts null and the why line drops its model part", async () => {
    const server = createServer();
    const root = await mount(server);
    const select = byK(root, 'model-hermesmodel');
    select.value = '';
    await fire(select, 'change');
    await settle();
    const post = server.state.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/backend/model',
    );
    assert.deepEqual(post.body, { model: null });
    assert.equal(
      all(root, (n) => n.attributes.role === 'status')[0].textContent,
      "The chat runs through Hermes as the edith profile now — the default: this app is that agent's interface.",
    );
  });

  test('a failed model write shows the inline error too', async () => {
    const server = createServer();
    server.state.failPostModel = { message: 'Catalog closed.' };
    const root = await mount(server);
    const select = byK(root, 'model-hermesmodel');
    select.value = 'gpt-5.2';
    await fire(select, 'change');
    await settle();
    // Both selects carry a slot; the model row's is the one the failed write revealed.
    const visible = byClass(root, 'chat-error').filter((s) => s.hidden === false);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].textContent, 'Catalog closed.');
    assert.equal(select.disabled, false);
  });

  test('a profile-row tap is the same pick; failure swaps in the retry panel', async () => {
    const server = createServer();
    const root = await mount(server);
    await fire(profileRow(root, 'karen'), 'click');
    await settle();
    assert.deepEqual(
      server.state.calls.find((c) => c.method === 'POST' && c.path === '/api/backend/profile')
        ?.body,
      { profile: 'karen' },
    );
    assert.deepEqual(rowChips(profileRow(root, 'karen')), ['current']);
    // Now the failing variant: the page is replaced by the retry panel, and the retry
    // re-renders it.
    server.state.failPostProfile = { message: 'No route.' };
    await fire(profileRow(root, 'work'), 'click');
    await settle();
    const retry = retryButton(root);
    assert.ok(retry != null, 'error panel with retry');
    server.state.failPostProfile = null;
    await fire(retry, 'click');
    await settle();
    assert.ok(profileRow(root, 'edith') != null, 'rows back after retry');
  });

  test('an unreachable desktop (status canary) sinks the page with the network wording', async () => {
    const server = createServer();
    server.state.failStatus = { code: 'network' };
    const root = await mount(server);
    const panel = byState(root, 'error');
    assert.ok(panel != null);
    assert.equal(
      byClass(panel, 'state-message')[0]?.textContent,
      'Could not reach the desktop server. Check that you are on the same network, then try again.',
    );
    server.state.failStatus = null;
    await fire(retryButton(root), 'click');
    await settle();
    assert.ok(profileRow(root, 'edith') != null);
  });

  test('hermes absent: the hint head, no selects, the profiles empty state (not an error)', async () => {
    const server = createServer({
      status: { ok: true, version: '9.9.9', hermes: { found: false, version: null } },
      backend: null,
    });
    server.state.failProfiles = { status: 502, message: 'hermes CLI not found.' };
    const root = await mount(server);
    assert.equal(
      byClass(byClass(root, 'row')[0], 'row-meta')[0].textContent,
      'Not installed on this computer.',
    );
    assert.equal(byK(root, 'model-hermesprofile'), null);
    assert.equal(byK(root, 'model-hermesmodel'), null);
    assert.equal(byState(root, 'error'), null, 'the expected absence is an empty state');
    assert.ok(
      all(root, (n) => n.className.split(/\s+/).includes('state-title')).some(
        (n) => n.textContent === 'No profiles',
      ),
    );
    assert.equal(all(root, (n) => n.attributes.role === 'status').length, 0, 'no why line');
  });

  test('catalog not ready: the head carries the note and the Model select is hidden', async () => {
    const server = createServer({
      catalog: { models: [], status: 'none', note: 'Run hermes model once on the desktop.' },
    });
    const root = await mount(server);
    assert.equal(
      byClass(byClass(root, 'row')[0], 'row-meta')[0].textContent,
      'Run hermes model once on the desktop.',
    );
    assert.equal(byK(root, 'model-hermesmodel'), null);
    assert.ok(byK(root, 'model-hermesprofile') != null, 'the profile pick stays');
  });

  test('a degraded catalog read reads as the desktop fallback line', async () => {
    const server = createServer();
    server.state.failCatalog = { message: 'boom' };
    const root = await mount(server);
    assert.equal(
      byClass(byClass(root, 'row')[0], 'row-meta')[0].textContent,
      'No models reported.',
    );
    assert.equal(byK(root, 'model-hermesmodel'), null);
  });

  test('a degraded backend read: no In use, no why line, defaults selected, CLI chip kept', async () => {
    const server = createServer();
    server.state.failBackend = { message: 'boom' };
    const root = await mount(server);
    assert.equal(byAria(root, 'In use').length, 0);
    assert.equal(all(root, (n) => n.attributes.role === 'status').length, 0);
    assert.deepEqual(byTag(byK(root, 'model-hermesprofile'), 'option').map(isSelected), [
      true,
      false,
      false,
      false,
      false,
    ]);
    assert.deepEqual(rowChips(profileRow(root, 'edith')), ['current'], 'CLI current still answers');
  });

  test('a failed profiles read (hermes found) errors inside its section, head intact', async () => {
    const server = createServer();
    server.state.failProfiles = { status: 502, message: 'CLI table unreadable.' };
    const root = await mount(server);
    const panel = byState(root, 'error');
    assert.ok(panel != null);
    assert.ok(
      byClass(root, 'row-title').some((n) => n.textContent === 'Hermes Agent'),
      'head alive',
    );
    server.state.failProfiles = null;
    await fire(retryButton(panel), 'click');
    await settle();
    assert.ok(profileRow(root, 'edith') != null);
    assert.equal(byState(root, 'error'), null);
  });

  test('an empty roster is the empty state, count 0', async () => {
    const server = createServer({ profiles: [] });
    const root = await mount(server);
    assert.equal(byClass(root, 'count-pill')[0]?.textContent, '0');
    assert.ok(
      all(root, (n) => n.className.split(/\s+/).includes('state-title')).some(
        (n) => n.textContent === 'No profiles',
      ),
    );
  });

  test('a backend model outside the catalog marks no option (desktop behavior)', async () => {
    const server = createServer({
      backend: { ...BACKEND, model: 'gpt-9.9-custom' },
    });
    const root = await mount(server);
    const options = byTag(byK(root, 'model-hermesmodel'), 'option');
    assert.ok(options.length === 3);
    assert.deepEqual(options.map(isSelected), [false, false, false]);
  });

  test('the router param is ignored — the page has no sub-routes', async () => {
    const root = await mount(createServer(), 'anything');
    assert.ok(byK(root, 'model-hermesprofile') != null);
  });
});
