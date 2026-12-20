// Tests for views/abilities.js — the desktop-aligned Abilities page (V6).
//
// Two layers, both offline (same pattern as tests/home.test.js):
//   1. PURE unit tests of the exported helpers (rowKeyOf, normalizeSkillRow,
//      normalizeMcpRow, mcpToolsWord, connectorsSummary, routinesSummary) — no DOM,
//      no fetch.
//   2. Integration tests of render(): a minimal DOM shim stands in for the document
//      (with the parent-chain isConnected the repaint() guard checks) and a fake LAN
//      server (fetch stub) serves the Abilities reads and the parity-batch writes —
//      GET /api/backend, /api/agents/hermes/{skills,cron,mcps,connectors} and
//      POST /api/hermes/{skills/<n>/{enabled,locked}, mcp/<n>/{enabled,test,delete}}.
//      The POSTs mutate the served lists the way the real routes do (the refetch
//      after a write is the truth), so the toggle-and-persist assertions are real
//      data flow, not mocks of the view's logic.
//
// NOTE: the view holds its state module-level (`ui`) so toggles survive repaints —
// the lock memory in particular outlives a test. Tests that lock a skill therefore
// use skill names no other test touches.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  connectorsSummary,
  mcpToolsWord,
  normalizeMcpRow,
  normalizeSkillRow,
  render,
  rowKeyOf,
  routinesSummary,
} from '../views/abilities.js';

// ── Minimal DOM shim ─────────────────────────────────────────────────────────
// Enough of the document/element surface for lib/ui.js el() and this view, plus the
// parent-chain `isConnected` the view's repaint() guard checks (replaceWith moves
// the connection flag to the fresh node, like the real DOM's replacement does).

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
    this._parent = null;
    this._connected = false;
  }
  get isConnected() {
    let n = this;
    while (n._parent != null) n = n._parent;
    return n._connected === true;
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
    for (const n of nodes) if (n instanceof FakeEl) n._parent = this;
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    for (const c of this.children) if (c instanceof FakeEl) c._parent = null;
    this._text = undefined;
    this.children = [...nodes];
    for (const n of nodes) if (n instanceof FakeEl) n._parent = this;
  }
  replaceWith(node) {
    this.replacedWith = node;
    if (this._parent != null) {
      const i = this._parent.children.indexOf(this);
      if (i >= 0) this._parent.children[i] = node;
      node._parent = this._parent;
    }
    node._connected = this._connected;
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
const byState = (node, kind) => all(node, (n) => n.attributes['data-kind'] === kind)[0] ?? null;
const byText = (node, cls, text) => byClass(node, cls).find((n) => n.textContent === text) ?? null;
const byAria = (node, aria) => all(node, (n) => n.attributes['aria-label'] === aria)[0] ?? null;
const retryButton = (node) =>
  byClass(node, 'state-action').find((n) => n.textContent === 'Try again') ?? null;
/** Let promise-only chains (the void handlers, refetches) drain. */
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** One list row's meta text by its row-title (the row-main sibling of the title). */
function metaOf(root, title) {
  const t = all(
    root,
    (n) => n.tagName === 'span' && n.attributes.class === 'row-title' && n.textContent === title,
  )[0];
  return t?._parent ? (t._parent.children[1]?.textContent ?? null) : null;
}
/** The ability-row wrapper carrying one row-title. */
function rowOf(root, title) {
  return all(root, (n) => n.className.split(/\s+/).includes('ability-row')).find(
    (r) =>
      all(
        r,
        (c) =>
          c.tagName === 'span' && c.attributes.class === 'row-title' && c.textContent === title,
      ).length,
  );
}
/** One row's action button by its exact text. */
const buttonIn = (row, text) =>
  all(row, (n) => n.tagName === 'button' && n.textContent === text)[0] ?? null;
/** The enable switch of one row, found by its aria-label. */
const enableSwitch = (root, aria) => byAria(root, aria);

// ── Fake LAN server ──────────────────────────────────────────────────────────

const SKILLS = [
  {
    name: 'alpha-skill',
    category: 'productivity',
    source: 'builtin',
    trust: 'trusted',
    status: 'enabled',
  },
  { name: 'beta-skill', category: 'dev', source: 'local', trust: 'untrusted', status: 'disabled' },
];
const MCPS = [
  { name: 'files-mcp', transport: 'stdio', tools: 'all', status: '✓ enabled' },
  { name: 'web-mcp', transport: 'http', tools: '7', status: 'disabled' },
];
const CONNECTORS = [
  { name: 'Gmail', connected: true },
  { name: 'Calendar', connected: true },
  { name: 'Drive', connected: false },
];
const JOBS = [
  {
    id: 'j1',
    name: 'Morning brief',
    schedule: '0 7 * * *',
    state: 'active',
    nextRun: 'tomorrow 07:00',
  },
  { id: 'j2', name: 'Paused thing', schedule: '0 9 * * 1', state: 'paused', nextRun: null },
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
 * A fake LAN server over the Abilities routes. The writes mutate the served lists the
 * way the real routes do (a flip is what the next refetch reads back); fail* slots
 * force failures; `calls` records method/path/search/body for the wire assertions.
 */
function createServer(over = {}) {
  const state = {
    backend:
      over.backend !== undefined
        ? over.backend
        : { provider: 'hermes', profile: 'edith', model: null, auto: true },
    skills: over.skills !== undefined ? over.skills : SKILLS.map((s) => ({ ...s })),
    mcps: over.mcps !== undefined ? over.mcps : MCPS.map((m) => ({ ...m })),
    connectors: over.connectors !== undefined ? over.connectors : CONNECTORS.map((c) => ({ ...c })),
    jobs: over.jobs !== undefined ? over.jobs : JOBS.map((j) => ({ ...j })),
    probe: { ok: true, tools: ['read', 'write', 'list'], prompts: 1, resources: 2 },
    lockedWrites: [],
    failBackend: null,
    failSkills: null,
    failCron: null,
    failMcps: null,
    failConnectors: null,
    failSkillEnable: null,
    failLocked404: new Set(),
    failMcpEnable: new Set(),
    failTest: null,
    failRemove: null,
    remove404: new Set(),
    calls: [],
  };
  const find = (list, name) => list.find((x) => x.name === name);
  return {
    state,
    fetch: async (url, init = {}) => {
      const method = init.method ?? 'GET';
      const parsed = new URL(url);
      const pathname = parsed.pathname;
      const body = init.body ? JSON.parse(init.body) : null;
      state.calls.push({ method, path: pathname, search: parsed.search, body });
      if (method === 'GET' && pathname === '/api/backend') {
        if (state.failBackend) return errorRes(state.failBackend);
        return jsonResponse(200, state.backend);
      }
      if (method === 'GET' && pathname === '/api/agents/hermes/skills') {
        if (state.failSkills) return errorRes(state.failSkills);
        return jsonResponse(200, { skills: state.skills });
      }
      if (method === 'GET' && pathname === '/api/agents/hermes/cron') {
        if (state.failCron) return errorRes(state.failCron);
        return jsonResponse(200, { cron: { jobs: state.jobs } });
      }
      if (method === 'GET' && pathname === '/api/agents/hermes/mcps') {
        if (state.failMcps) return errorRes(state.failMcps);
        return jsonResponse(200, { mcps: state.mcps });
      }
      if (method === 'GET' && pathname === '/api/agents/hermes/connectors') {
        if (state.failConnectors) return errorRes(state.failConnectors);
        return jsonResponse(200, { connectors: state.connectors });
      }
      const skillMatch = /^\/api\/hermes\/skills\/([^/]+)\/(enabled|locked)$/.exec(pathname);
      if (method === 'POST' && skillMatch != null) {
        const name = decodeURIComponent(skillMatch[1]);
        const field = skillMatch[2];
        if (field === 'locked') {
          if (state.failLocked404.has(name)) {
            return errorRes({ status: 404, message: 'No such skill.' });
          }
          state.lockedWrites.push({ name, locked: body.locked });
          return jsonResponse(200, { ok: true });
        }
        if (state.failSkillEnable) return errorRes(state.failSkillEnable);
        const skill = find(state.skills, name);
        if (skill == null) return errorRes({ status: 404, message: 'No such skill.' });
        skill.status = body.enabled === true ? 'enabled' : 'disabled';
        return jsonResponse(200, { ok: true });
      }
      const mcpMatch = /^\/api\/hermes\/mcp\/([^/]+)\/(enabled|test|delete)$/.exec(pathname);
      if (method === 'POST' && mcpMatch != null) {
        const name = decodeURIComponent(mcpMatch[1]);
        const verb = mcpMatch[2];
        if (verb === 'enabled') {
          if (state.failMcpEnable.has(name)) {
            return errorRes({ status: 409, message: 'Plugin-provided servers cannot be toggled.' });
          }
          const mcp = find(state.mcps, name);
          if (mcp == null) return errorRes({ status: 404, message: 'No such server.' });
          mcp.status = body.enabled === true ? '✓ enabled' : 'disabled';
          return jsonResponse(200, { ok: true });
        }
        if (verb === 'test') {
          if (state.failTest) return errorRes(state.failTest);
          return jsonResponse(200, { probe: state.probe });
        }
        // delete — confirm-gated, like the real route.
        if (body?.confirm !== true) {
          return errorRes({ status: 400, message: 'confirm is required.' });
        }
        if (state.failRemove) return errorRes(state.failRemove);
        if (state.remove404.has(name) || find(state.mcps, name) == null) {
          return errorRes({ status: 404, message: 'No such server.' });
        }
        state.mcps = state.mcps.filter((m) => m.name !== name);
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(404, { error: { code: 'not_found' } });
    },
  };
}

/** Mount the view against a fresh fake server; the router's mount flips isConnected. */
async function mountView(server = createServer(), param) {
  globalThis.fetch = server.fetch;
  globalThis.window = { location: { hash: '' } };
  const root = await render(param);
  await settle();
  root._connected = true; // the router mounts it — repaint() checks isConnected
  await settle();
  return root;
}

const callsTo = (server, method, path) =>
  server.state.calls.filter((c) => c.method === method && c.path === path);

// ── 1. Pure helpers ──────────────────────────────────────────────────────────

describe('rowKeyOf', () => {
  test('the id when present, else the name, else empty', () => {
    assert.equal(rowKeyOf({ id: 'a', name: 'b' }), 'a');
    assert.equal(rowKeyOf({ name: 'b' }), 'b');
    assert.equal(rowKeyOf(null), '');
    assert.equal(rowKeyOf({}), '');
  });
});

describe('normalizeSkillRow (the CLI Status word → booleans)', () => {
  const locks = new Map([['locked-one', true]]);
  test("'disabled' reads off, 'enabled' and an empty status read on", () => {
    assert.equal(normalizeSkillRow({ name: 'a', status: 'disabled' }, locks).enabled, false);
    assert.equal(normalizeSkillRow({ name: 'a', status: 'enabled' }, locks).enabled, true);
    assert.equal(normalizeSkillRow({ name: 'a', status: '' }, locks).enabled, true);
    assert.equal(normalizeSkillRow({ name: 'a' }, locks).enabled, true);
  });
  test('an explicit enabled boolean survives; a non-object row is unnamed but on', () => {
    assert.equal(normalizeSkillRow({ name: 'a', enabled: false }, locks).enabled, false);
    const row = normalizeSkillRow(null, locks);
    assert.equal(row.name, '(unnamed)');
    assert.equal(row.enabled, true);
  });
  test('locked comes from the page memory of lock writes', () => {
    assert.equal(normalizeSkillRow({ name: 'locked-one' }, locks).locked, true);
    assert.equal(normalizeSkillRow({ name: 'other' }, locks).locked, false);
    assert.equal(normalizeSkillRow({ name: 'x', locked: true }, locks).locked, true);
  });
});

describe('normalizeMcpRow (the CLI status glyph → boolean)', () => {
  test("'✓ enabled' reads on; disabled and ✗ read off", () => {
    assert.equal(normalizeMcpRow({ name: 'a', status: '✓ enabled' }).enabled, true);
    assert.equal(normalizeMcpRow({ name: 'a', status: 'disabled' }).enabled, false);
    assert.equal(normalizeMcpRow({ name: 'a', status: '✗ failed' }).enabled, false);
    assert.equal(normalizeMcpRow({ name: 'a' }).enabled, true);
  });
  test('an explicit enabled boolean survives; a non-object row is unnamed and on', () => {
    assert.equal(normalizeMcpRow({ name: 'a', enabled: false }).enabled, false);
    const row = normalizeMcpRow(undefined);
    assert.equal(row.name, '(unnamed)');
    assert.equal(row.enabled, true);
  });
});

describe('mcpToolsWord (desktop words for both tools shapes)', () => {
  test('the desktop array shape: N tools, all tools when empty', () => {
    assert.equal(mcpToolsWord(['a', 'b']), '2 tools');
    assert.equal(mcpToolsWord([]), 'all tools');
  });
  test('the CLI cell shape: a count, all, or the cell as-is', () => {
    assert.equal(mcpToolsWord('7'), '7 tools');
    assert.equal(mcpToolsWord('all'), 'all tools');
    assert.equal(mcpToolsWord('read-only'), 'read-only');
  });
  test('nothing to say', () => {
    assert.equal(mcpToolsWord(null), null);
    assert.equal(mcpToolsWord(''), null);
  });
});

describe('connectorsSummary / routinesSummary (desktop wording)', () => {
  test("'Apps — X connected of Y'", () => {
    assert.equal(
      connectorsSummary([{ connected: true }, { connected: false }, { connected: true }]),
      'Apps — 2 connected of 3',
    );
    assert.equal(connectorsSummary([]), 'Apps — 0 connected of 0');
  });
  test("'N jobs · M active' with the desktop's exact active states and pluralization", () => {
    assert.equal(routinesSummary(JOBS), '2 jobs · 1 active');
    assert.equal(routinesSummary([{ state: 'running' }]), '1 job · 1 active');
    assert.equal(routinesSummary([{ state: 'active' }, { state: 'paused' }]), '2 jobs · 1 active');
    assert.equal(routinesSummary([]), '0 jobs · 0 active');
  });
});

// ── 2. render() integration ──────────────────────────────────────────────────

describe('render() integration', () => {
  test('the full page: profile note, three sections, rows and summaries', async () => {
    const root = await mountView();
    assert.equal(byClass(root, 'view-note')[0].textContent, 'Viewing the edith profile.');
    assert.deepEqual(
      byTag(root, 'h2').map((h) => h.textContent),
      ['Skills', 'Connections', 'Routines'],
    );
    assert.deepEqual(
      byClass(root, 'count-pill').map((c) => c.textContent),
      ['2', '5', '2'],
    );
    // The desktop wordings the V6 alignment added.
    const notes = byClass(root, 'view-note').map((n) => n.textContent);
    assert.ok(notes.includes('MCP servers — 2'));
    assert.ok(notes.includes('Apps — 2 connected of 3'));
    assert.ok(notes.includes('2 jobs · 1 active'));
    // Skill + MCP rows carry their meta.
    assert.equal(metaOf(root, 'alpha-skill'), 'productivity · builtin · trusted');
    assert.equal(metaOf(root, 'files-mcp'), 'stdio · all tools');
    assert.equal(metaOf(root, 'web-mcp'), 'http · 7 tools');
    // The switches reflect the served statuses.
    assert.equal(enableSwitch(root, 'Enable alpha-skill').attributes['aria-checked'], 'true');
    assert.equal(enableSwitch(root, 'Enable beta-skill').attributes['aria-checked'], 'false');
    assert.equal(enableSwitch(root, 'Enable files-mcp').attributes['aria-checked'], 'true');
    assert.equal(enableSwitch(root, 'Enable web-mcp').attributes['aria-checked'], 'false');
  });

  test('the mcps/connectors reads carry the backend profile pin', async () => {
    const server = createServer();
    await mountView(server);
    const mcps = callsTo(server, 'GET', '/api/agents/hermes/mcps')[0];
    const connectors = callsTo(server, 'GET', '/api/agents/hermes/connectors')[0];
    assert.equal(mcps.search, '?profile=edith');
    assert.equal(connectors.search, '?profile=edith');
  });

  test('a skill enable flip POSTs, refetches and persists through the server', async () => {
    const server = createServer();
    const root = await mountView(server);
    await fire(enableSwitch(root, 'Enable alpha-skill'), 'click');
    await settle();
    const post = callsTo(server, 'POST', '/api/hermes/skills/alpha-skill/enabled')[0];
    assert.deepEqual(post.body, { enabled: false }, 'the flipped value, no profile pin');
    assert.equal(server.state.skills[0].status, 'disabled', 'the server flipped too');
    // The refetch after the write is the truth: the switch stays off.
    assert.equal(enableSwitch(root, 'Enable alpha-skill').attributes['aria-checked'], 'false');
    assert.equal(
      enableSwitch(root, 'Enable alpha-skill').attributes.title,
      'Disabled — tap to enable',
    );
  });

  test('a failed skill write rolls the row back and offers a Dismiss', async () => {
    const server = createServer();
    server.state.failSkillEnable = { message: 'Skills write refused.' };
    const root = await mountView(server);
    await fire(enableSwitch(root, 'Enable alpha-skill'), 'click');
    await settle();
    assert.equal(
      enableSwitch(root, 'Enable alpha-skill').attributes['aria-checked'],
      'true',
      'rolled back',
    );
    const err = byClass(root, 'ability-error')[0];
    assert.ok(err != null);
    assert.equal(err.children[0].textContent, 'Skills write refused.');
    assert.equal(byText(root, 'ability-btn', 'Dismiss')?.textContent, 'Dismiss');
    await fire(byText(root, 'ability-btn', 'Dismiss'), 'click');
    await settle();
    assert.equal(byClass(root, 'ability-error').length, 0, 'dismissed');
    assert.equal(enableSwitch(root, 'Enable alpha-skill').attributes['aria-checked'], 'true');
  });

  test('a lock write persists through the refetch via the page memory', async () => {
    const server = createServer({
      skills: [
        ...SKILLS.map((s) => ({ ...s })),
        {
          name: 'lockme-skill',
          category: 'dev',
          source: 'local',
          trust: 'trusted',
          status: 'enabled',
        },
      ],
    });
    const root = await mountView(server);
    const lockBtn = buttonIn(rowOf(root, 'lockme-skill'), 'Lock');
    assert.ok(lockBtn != null);
    await fire(lockBtn, 'click');
    await settle();
    const post = callsTo(server, 'POST', '/api/hermes/skills/lockme-skill/locked')[0];
    assert.deepEqual(post.body, { locked: true }, 'no profile pin, matching the read');
    // The CLI table cannot report the lock — the page memory keeps it across the refetch.
    const unlock = all(root, (n) => n.textContent === 'Unlock' && n.tagName === 'button')[0];
    assert.ok(unlock != null, 'the row repainted locked after the refetch');
    assert.equal(
      byClass(root, 'ability-hint')[0].textContent,
      'Stops the agent from editing this skill — you still can.',
    );
  });

  test('a lock 404 means a stale row: refetch, no error line', async () => {
    const server = createServer({
      skills: [
        ...SKILLS.map((s) => ({ ...s })),
        {
          name: 'stale-skill',
          category: 'dev',
          source: 'local',
          trust: 'trusted',
          status: 'enabled',
        },
      ],
    });
    server.state.failLocked404.add('stale-skill');
    const root = await mountView(server);
    const lockBtn = buttonIn(rowOf(root, 'stale-skill'), 'Lock');
    assert.ok(lockBtn != null);
    await fire(lockBtn, 'click');
    await settle();
    assert.ok(callsTo(server, 'POST', '/api/hermes/skills/stale-skill/locked').length === 1);
    assert.ok(callsTo(server, 'GET', '/api/agents/hermes/skills').length >= 2, 'refetched');
    assert.equal(byClass(root, 'ability-error').length, 0, 'a 404 is not an error line');
    assert.equal(
      all(root, (n) => n.tagName === 'button' && n.textContent === 'Unlock').length,
      0,
      'the stale row did not stick',
    );
  });

  test('an MCP flip POSTs with the profile pin and persists', async () => {
    const server = createServer();
    const root = await mountView(server);
    await fire(enableSwitch(root, 'Enable files-mcp'), 'click');
    await settle();
    const post = callsTo(server, 'POST', '/api/hermes/mcp/files-mcp/enabled')[0];
    assert.deepEqual(post.body, { enabled: false, profile: 'edith' });
    assert.equal(server.state.mcps[0].status, 'disabled');
    assert.equal(enableSwitch(root, 'Enable files-mcp').attributes['aria-checked'], 'false');
  });

  test('a failed MCP write rolls back with the typed error', async () => {
    const server = createServer();
    server.state.failMcpEnable.add('files-mcp');
    const root = await mountView(server);
    await fire(enableSwitch(root, 'Enable files-mcp'), 'click');
    await settle();
    assert.equal(
      enableSwitch(root, 'Enable files-mcp').attributes['aria-checked'],
      'true',
      'rolled back',
    );
    assert.equal(
      byClass(root, 'ability-error')[0].children[0].textContent,
      'Plugin-provided servers cannot be toggled.',
    );
  });

  test('the MCP test probes: Testing… then the connected verdict', async () => {
    const server = createServer();
    const root = await mountView(server);
    const testBtn = all(root, (n) => n.textContent === 'Test' && n.tagName === 'button')[0];
    assert.ok(testBtn != null);
    const flight = fire(testBtn, 'click');
    // The repaint is synchronous ahead of the probe's fetch.
    assert.equal(
      all(root, (n) => n.textContent === 'Testing…' && n.tagName === 'button').length,
      1,
    );
    assert.equal(byClass(root, 'probe-line')[0].textContent, 'Testing the connection…');
    await flight;
    await settle();
    const ok = byClass(root, 'probe-ok')[0];
    assert.ok(ok != null);
    assert.equal(ok.textContent, 'Connected — 3 tools · 1 prompts · 2 resources');
    assert.deepEqual(callsTo(server, 'POST', '/api/hermes/mcp/files-mcp/test')[0].body, {
      profile: 'edith',
    });
  });

  test('a failed probe is a 200 RESULT: the verdict line, not an error', async () => {
    const server = createServer();
    server.state.probe = { ok: false, error: 'Handshake failed.' };
    const root = await mountView(server);
    const testBtn = all(root, (n) => n.textContent === 'Test' && n.tagName === 'button')[0];
    await fire(testBtn, 'click');
    await settle();
    const bad = byClass(root, 'probe-bad')[0];
    assert.ok(bad != null);
    assert.equal(bad.textContent, 'Handshake failed.');
    assert.equal(byClass(root, 'ability-error').length, 0);
  });

  test('a thrown probe surfaces its normalized message', async () => {
    const server = createServer();
    server.state.failTest = { message: 'Probe route failed.' };
    const root = await mountView(server);
    const testBtn = all(root, (n) => n.textContent === 'Test' && n.tagName === 'button')[0];
    await fire(testBtn, 'click');
    await settle();
    assert.equal(byClass(root, 'probe-bad')[0].textContent, 'Probe route failed.');
  });

  test('the two-step remove: confirm card, cancel leaves everything alone', async () => {
    const server = createServer();
    const root = await mountView(server);
    await fire(byText(root, 'ability-btn', 'Remove'), 'click');
    await settle();
    const card = all(root, (n) => n.attributes.role === 'alert')[0];
    assert.ok(card != null);
    assert.equal(
      card.children[0].textContent,
      'Remove "files-mcp"? This deletes the server\'s configuration on the desktop.',
    );
    await fire(byText(card, 'ability-btn', 'Cancel'), 'click');
    await settle();
    assert.equal(all(root, (n) => n.attributes.role === 'alert').length, 0);
    assert.equal(callsTo(server, 'POST', '/api/hermes/mcp/files-mcp/delete').length, 0);
    assert.equal(server.state.mcps.length, 2, 'the server list untouched');
  });

  test('the confirmed remove POSTs confirm:true with the pin, notes and refetches', async () => {
    const server = createServer();
    const root = await mountView(server);
    const removeBtn = all(root, (n) => n.textContent === 'Remove' && n.tagName === 'button')[0];
    await fire(removeBtn, 'click');
    await settle();
    const card = all(root, (n) => n.attributes.role === 'alert')[0];
    await fire(byText(card, 'ability-btn', 'Remove'), 'click');
    await settle();
    const post = callsTo(server, 'POST', '/api/hermes/mcp/files-mcp/delete')[0];
    assert.deepEqual(post.body, { confirm: true, profile: 'edith' });
    const note = byClass(root, 'ability-note')[0];
    assert.ok(note != null);
    assert.equal(note.textContent, 'Removed "files-mcp".');
    assert.equal(note.attributes['data-tone'], 'ok');
    assert.equal(all(root, (n) => n.textContent === 'files-mcp').length, 0, 'refetched gone');
  });

  test('a remove 404 reads as already gone and refetches', async () => {
    const server = createServer();
    server.state.remove404.add('files-mcp');
    const root = await mountView(server);
    const removeBtn = all(root, (n) => n.textContent === 'Remove' && n.tagName === 'button')[0];
    await fire(removeBtn, 'click');
    await settle();
    const card = all(root, (n) => n.attributes.role === 'alert')[0];
    await fire(byText(card, 'ability-btn', 'Remove'), 'click');
    await settle();
    const note = byClass(root, 'ability-note')[0];
    assert.equal(note.textContent, '"files-mcp" is already gone — the list refreshed.');
    assert.equal(note.attributes['data-tone'], 'warn');
    assert.ok(callsTo(server, 'GET', '/api/agents/hermes/mcps').length >= 2, 'refetched');
  });

  test('any other remove failure keeps the card away and notes the error', async () => {
    const server = createServer();
    server.state.failRemove = { message: 'Disk on fire.' };
    const root = await mountView(server);
    const removeBtn = all(root, (n) => n.textContent === 'Remove' && n.tagName === 'button')[0];
    await fire(removeBtn, 'click');
    await settle();
    const card = all(root, (n) => n.attributes.role === 'alert')[0];
    await fire(byText(card, 'ability-btn', 'Remove'), 'click');
    await settle();
    const note = byClass(root, 'ability-note')[0];
    assert.equal(note.textContent, 'Disk on fire.');
    assert.equal(note.attributes['data-tone'], 'error');
    assert.equal(all(root, (n) => n.attributes.role === 'alert').length, 0);
  });

  test('a refetch failure after a skill write keeps the flipped rows', async () => {
    const server = createServer();
    const root = await mountView(server);
    server.state.failSkills = { message: 'table gone' }; // the write lands; the refetch fails
    await fire(enableSwitch(root, 'Enable alpha-skill'), 'click');
    await settle();
    assert.equal(callsTo(server, 'POST', '/api/hermes/skills/alpha-skill/enabled').length, 1);
    assert.equal(byClass(root, 'ability-error').length, 0, 'the write itself succeeded');
    assert.equal(enableSwitch(root, 'Enable alpha-skill').attributes['aria-checked'], 'false');
  });

  test('a refetch failure after an MCP write keeps the flipped rows', async () => {
    const server = createServer();
    const root = await mountView(server);
    server.state.failMcps = { message: 'table gone' };
    await fire(enableSwitch(root, 'Enable files-mcp'), 'click');
    await settle();
    assert.equal(callsTo(server, 'POST', '/api/hermes/mcp/files-mcp/enabled').length, 1);
    assert.equal(byClass(root, 'ability-error').length, 0);
    assert.equal(enableSwitch(root, 'Enable files-mcp').attributes['aria-checked'], 'false');
  });

  test('a failed backend read degrades: CLI note, no pin on reads or writes', async () => {
    const server = createServer();
    server.state.failBackend = { message: 'boom' };
    const root = await mountView(server);
    assert.equal(byClass(root, 'view-note')[0].textContent, "Showing the CLI's active profile.");
    const mcps = callsTo(server, 'GET', '/api/agents/hermes/mcps')[0];
    assert.equal(mcps.search, '');
    await fire(enableSwitch(root, 'Enable files-mcp'), 'click');
    await settle();
    assert.deepEqual(
      callsTo(server, 'POST', '/api/hermes/mcp/files-mcp/enabled')[0].body,
      {
        enabled: false,
      },
      'no profile key at all',
    );
  });

  test('a failed list read sinks the page with a working retry', async () => {
    const server = createServer();
    server.state.failSkills = { message: 'Skills table unreadable.' };
    const root = await mountView(server);
    const panel = byState(root, 'error');
    assert.ok(panel != null);
    server.state.failSkills = null;
    const retry = retryButton(root);
    await fire(retry, 'click');
    await settle();
    const fresh = root.replacedWith;
    assert.ok(fresh != null, 'the retry swapped in a fresh root');
    assert.equal(byState(fresh, 'error'), null);
    assert.ok(all(fresh, (n) => n.textContent === 'alpha-skill').length > 0);
    assert.equal(fresh._connected, true, 'the connection flag moved with the node');
  });

  test('every list empty: the four empty states and zero counts', async () => {
    const root = await mountView(createServer({ skills: [], mcps: [], connectors: [], jobs: [] }));
    assert.deepEqual(
      byClass(root, 'count-pill').map((c) => c.textContent),
      ['0', '0', '0'],
    );
    const titles = byClass(root, 'state-title').map((n) => n.textContent);
    assert.deepEqual(titles, ['No skills', 'No MCP servers', 'No connectors', 'No routines']);
    assert.ok(
      !byClass(root, 'view-note').some((n) => n.textContent.includes('active')),
      'no routines summary when empty',
    );
  });

  test('a double tap on one switch posts exactly once', async () => {
    const server = createServer();
    const root = await mountView(server);
    const sw = enableSwitch(root, 'Enable alpha-skill');
    fire(sw, 'click'); // the in-flight guard takes the first; the second is refused
    await fire(sw, 'click');
    await settle();
    assert.equal(callsTo(server, 'POST', '/api/hermes/skills/alpha-skill/enabled').length, 1);
  });

  test('a disconnected root survives a toggle (the repaint guard no-ops)', async () => {
    const server = createServer();
    const root = await mountView(server);
    root._connected = false;
    await fire(enableSwitch(root, 'Enable alpha-skill'), 'click');
    await settle();
    assert.equal(
      callsTo(server, 'POST', '/api/hermes/skills/alpha-skill/enabled').length,
      1,
      'the write still rode',
    );
    root._connected = true;
  });

  test('the router param is ignored — the page has no sub-routes', async () => {
    const root = await mountView(createServer(), 'anything');
    assert.ok(enableSwitch(root, 'Enable alpha-skill') != null);
  });

  test('job rows: the state chip and the schedule/state/next-run meta', async () => {
    const root = await mountView();
    assert.equal(metaOf(root, 'Morning brief'), '0 7 * * * · active · tomorrow 07:00');
    const chips = byClass(root, 'chip');
    assert.equal(chips.length, 2);
    assert.equal(chips[0].textContent, 'active');
    assert.equal(chips[0].attributes['data-tone'], 'green');
    assert.equal(chips[1].textContent, 'paused');
    assert.equal(chips[1].attributes['data-tone'], undefined);
  });
});
