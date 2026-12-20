// Tests for views/settings.js — the phone Settings page (General + gateway settings).
//
// Two layers, both offline:
//   1. PURE unit tests of the exported logic (notchOptions, notchHint,
//      syncStatusText, normalizeGatewayFields, gatewayValueText, customizedCount,
//      validateGatewayDraft, pickGatewayApiSource, createGatewayConfigApi,
//      createSyncApi) — no DOM, no fetch.
//   2. Integration tests of render(): a minimal DOM shim stands in for the
//      document (the view builds everything through lib/ui.js el()), and a fake
//      LAN server (fetch stub) serves a mutable /api/settings state, the
//      documented /api/gateway/config contract and the documented /api/sync
//      route — writes apply like the real edge does (unknown setting keys 400,
//      config refusals with the sidecar's messages), so refetch assertions are
//      real data flow.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createGatewayConfigApi,
  createSyncApi,
  customizedCount,
  gatewayValueText,
  notchHint,
  notchOptions,
  normalizeGatewayFields,
  pickGatewayApiSource,
  render,
  syncStatusText,
  validateGatewayDraft,
} from '../views/settings.js';

// ── Minimal DOM shim ─────────────────────────────────────────────────────────
// Enough of the document/element surface for lib/ui.js el() and this view:
// createElement, textContent, className, setAttribute, listeners,
// append/replaceChildren, and a replaceWith hook the tests assert on. Property
// reflection mirrors the real DOM for the properties the view sets.

class FakeEl {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.replacedWith = undefined;
    this._text = undefined;
    this.hidden = undefined;
    this.disabled = undefined;
    this.value = undefined;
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
    if (k === 'hidden') this.hidden = true;
    if (k === 'disabled') this.disabled = true;
    if (k === 'value') this.value = String(v);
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
const byK = (node, k) => all(node, (n) => n.attributes['data-k'] === k)[0] ?? null;
const byTag = (node, tag) => all(node, (n) => n.tagName === tag);
const titles = (node) => byClass(node, 'row-title').map((n) => n.textContent);
const metas = (row) => byClass(row, 'row-meta').map((n) => n.textContent);
const headings = (node) => byTag(node, 'h2').map((n) => n.textContent);
/** The page after any write-triggered re-render (writes replace the root; follow the chain). */
const live = (root) => {
  let node = root;
  while (node.replacedWith) node = node.replacedWith;
  return node;
};
/** Let the promise-only chains (render's void fill(), handlers) drain. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// ── Fake LAN server ──────────────────────────────────────────────────────────

/** The rich desktop settings state the fake serves (mirrors sidekick readSettings). */
const RICH_SETTINGS = {
  sound: true,
  allowActions: true,
  skipAllow: false,
  learnSkills: true,
  lite: false,
  notch: 'off',
  notchReal: true,
  gameMode: true,
  login: { on: false },
  sync: { dir: '', at: null, error: null, paused: false },
  // The old bundled page rendered these here; they live on their own pages now
  // (#/appearance, #/speaking, #/listening). The fixture carries them to prove
  // this page no longer renders them.
  look: 'jarvis',
  looks: [['jarvis', 'Jarvis']],
  voiceMode: 'classic',
  replies: 'text',
  tts: 'fish',
  voice: null,
};

/** The real LAN allowlist (lan.mjs SETTINGS_VALIDATORS) as key names. */
const LAN_KEYS = new Set([
  'sound',
  'allowActions',
  'skipAllow',
  'learnSkills',
  'lite',
  'look',
  'voiceMode',
  'replies',
  'tts',
  'fishModel',
  'geminiModel',
  'geminiVoice',
  'studioVoice',
  'studioSpeak',
  'voice',
  'autoListen',
  'listenEvery',
  'snoozeListen',
  'wakeWord',
  'listenSecs',
  'mic',
  'wakeName',
]);
/** Plus the desktop-bound keys the page writes today; the fake accepts them in
 *  non-strict mode, mirroring the allowlist extension the view's header reports
 *  as intended (the strict mode proves the 400 degradation). */
const EXTENDED_KEYS = new Set([...LAN_KEYS, 'notch', 'gameMode', 'login']);

/** The five curated gateway fields (hermes-gateway.mjs CONFIG_FIELDS) and their defaults. */
const GW_DEFAULTS = {
  timezone: '',
  'display.language': 'en',
  'logging.level': 'INFO',
  'agent.gateway_timeout': 300,
  max_live_sessions: null,
};
const GW_FIELD_DEFS = [
  {
    key: 'timezone',
    label: 'Timezone',
    type: 'string',
    maxLength: 64,
    hint: 'IANA name like Asia/Taipei — empty uses the system timezone.',
  },
  {
    key: 'display.language',
    label: 'Language',
    type: 'string',
    maxLength: 32,
    hint: 'en, zh, ja, de, es, fr, tr, uk — an unknown code falls back to en.',
  },
  {
    key: 'logging.level',
    label: 'Log level',
    type: 'select',
    options: ['DEBUG', 'INFO', 'WARNING', 'ERROR'],
    hint: 'Verbosity of the gateway logs.',
  },
  {
    key: 'agent.gateway_timeout',
    label: 'Idle timeout',
    type: 'number',
    hint: 'Seconds before the gateway drops a completely idle agent — 0 disables.',
  },
  {
    key: 'max_live_sessions',
    label: 'Live sessions',
    type: 'number',
    hint: 'Most gateway sessions kept warm in memory — 0 disables the cap.',
  },
];

/** The field rows the fake's GET /api/gateway/config answers with. */
function gatewayFields(values) {
  return GW_FIELD_DEFS.map((f) => {
    const value = values[f.key];
    const row = { key: f.key, label: f.label, type: f.type, hint: f.hint };
    if (f.options) row.options = f.options;
    row.value = value;
    row.customized = value !== null && value !== GW_DEFAULTS[f.key];
    return row;
  });
}

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});

/**
 * A fake fetch over the three route families the page touches:
 *   GET/POST /api/settings      — the LAN settings pair (allowlist-gated POSTs)
 *   GET/POST /api/gateway/config — the documented config contract (the sidecar's
 *                                  local refusals, mirrored verbatim)
 *   POST     /api/sync           — the documented sync route (404 until enabled)
 * Failure knobs: failSettingsGets/failSettingsPosts/failGatewayGets/
 * failGatewayPosts ({status, code, message} or 'network'), failGatewayNextGet
 * (one-shot 500), gatewayGate/gatewayPostGate (promises the route awaits).
 */
function createServer(opts = {}) {
  const server = {
    calls: [],
    state: {
      body:
        opts.rawSettings != null
          ? opts.rawSettings
          : { ...RICH_SETTINGS, ...(opts.settings ?? {}) },
      gwValues: { ...GW_DEFAULTS, ...(opts.gwValues ?? {}) },
      strict: opts.strict ?? false,
      syncRoute: opts.syncRoute ?? false,
      gatewayFieldsOverride: opts.gatewayFieldsOverride ?? null,
      failSettingsGets: opts.failSettingsGets ?? null,
      failSettingsPosts: opts.failSettingsPosts ?? null,
      failGatewayGets: opts.failGatewayGets ?? null,
      failGatewayPosts: opts.failGatewayPosts ?? null,
      failGatewayNextGet: false,
      gatewayGate: opts.gatewayGate ?? null,
      gatewayPostGate: opts.gatewayPostGate ?? null,
    },
    fetch: async (url, init = {}) => {
      const method = init.method ?? 'GET';
      const u = new URL(url);
      const p = u.pathname;
      const record = { method, path: p, body: init.body != null ? JSON.parse(init.body) : null };
      server.calls.push(record);
      if (p === '/api/settings') {
        if (method === 'GET') {
          const fail = server.state.failSettingsGets;
          if (fail === 'network') throw new Error('boom');
          if (fail != null)
            return jsonResponse(fail.status, {
              error: { code: fail.code, message: fail.message },
            });
          return jsonResponse(200, server.state.body);
        }
        const patch = JSON.parse(init.body ?? '{}');
        const fail = server.state.failSettingsPosts;
        if (fail != null)
          return jsonResponse(fail.status, { error: { code: fail.code, message: fail.message } });
        const allow = server.state.strict ? LAN_KEYS : EXTENDED_KEYS;
        for (const key of Object.keys(patch)) {
          if (!allow.has(key))
            return jsonResponse(400, {
              error: { code: 'bad_request', message: `Unknown setting "${key}".` },
            });
        }
        for (const [key, value] of Object.entries(patch)) {
          if (key === 'login') server.state.body.login = { on: value === true };
          else server.state.body[key] = value;
        }
        return jsonResponse(200, { ok: true });
      }
      if (p === '/api/gateway/config') {
        if (method === 'GET') {
          if (server.state.gatewayGate) await server.state.gatewayGate;
          if (server.state.failGatewayNextGet) {
            server.state.failGatewayNextGet = false;
            return jsonResponse(500, {
              error: { code: 'rest_unreachable', message: 'The gateway did not answer.' },
            });
          }
          const fail = server.state.failGatewayGets;
          if (fail === 'network') throw new Error('boom');
          if (fail != null)
            return jsonResponse(fail.status, { error: { code: fail.code, message: fail.message } });
          const fields = server.state.gatewayFieldsOverride ?? gatewayFields(server.state.gwValues);
          return jsonResponse(200, { fields });
        }
        if (server.state.gatewayPostGate) await server.state.gatewayPostGate;
        const { key, value } = JSON.parse(init.body ?? '{}');
        const fail = server.state.failGatewayPosts;
        if (fail != null)
          return jsonResponse(fail.status, { error: { code: fail.code, message: fail.message } });
        const def = GW_FIELD_DEFS.find((f) => f.key === key);
        if (!def)
          return jsonResponse(400, {
            error: { code: 'bad_request', message: 'that setting is not editable here' },
          });
        if (def.type === 'string') {
          if (typeof value !== 'string')
            return jsonResponse(400, {
              error: { code: 'bad_request', message: 'that value must be text' },
            });
          if (def.maxLength != null && value.trim().length > def.maxLength)
            return jsonResponse(400, {
              error: {
                code: 'bad_request',
                message: `that value is too long (max ${def.maxLength} characters)`,
              },
            });
          server.state.gwValues[key] = value.trim();
        } else if (def.type === 'select') {
          if (!def.options.includes(value))
            return jsonResponse(400, {
              error: {
                code: 'bad_request',
                message: `that value must be one of: ${def.options.join(', ')}`,
              },
            });
          server.state.gwValues[key] = value;
        } else {
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
            return jsonResponse(400, {
              error: {
                code: 'bad_request',
                message: 'that value must be a whole number of 0 or more',
              },
            });
          server.state.gwValues[key] = value;
        }
        return jsonResponse(200, { key, value: server.state.gwValues[key] });
      }
      if (p === '/api/sync' && method === 'POST') {
        if (!server.state.syncRoute) return jsonResponse(404, { error: { code: 'not_found' } });
        const { action } = JSON.parse(init.body ?? '{}');
        if (action === 'setup')
          server.state.body.sync = {
            dir: 'C:\\Users\\me\\JarvisSync',
            at: null,
            error: null,
            paused: false,
          };
        if (action === 'stop')
          server.state.body.sync = { dir: '', at: null, error: null, paused: false };
        if (action === 'sync')
          server.state.body.sync = { ...server.state.body.sync, paused: false };
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(404, { error: { code: 'not_found' } });
    },
  };
  return server;
}

/** Mount the view against a fresh fake server: stubs globalThis.fetch, calls render(), settles. */
async function mount(opts = {}) {
  const server = createServer(opts);
  globalThis.fetch = server.fetch;
  const root = await render(opts.param);
  await settle();
  await settle();
  return { root, server };
}

const callsTo = (server, path, method) =>
  server.calls.filter((c) => c.path === path && (method == null || c.method === method));

// ── 1. Pure logic ────────────────────────────────────────────────────────────

describe('pure logic', () => {
  test('notchOptions mirrors the desktop picks (the notch only on a notched screen)', () => {
    assert.deepEqual(notchOptions(true), [
      ['off', 'Beside the cursor'],
      ['drop', 'Capsule'],
      ['spread', 'Notch'],
    ]);
    assert.deepEqual(notchOptions(false), [
      ['off', 'Beside the cursor'],
      ['drop', 'Capsule'],
    ]);
  });

  test('notchHint carries the desktop tips verbatim', () => {
    assert.equal(notchHint('off', true), 'Everything beside your cursor, as usual.');
    assert.equal(notchHint('off', false), 'Everything beside your cursor, as usual.');
    assert.equal(notchHint('spread', true), 'Everything in the notch, widening sideways.');
    assert.equal(notchHint('drop', true), 'Everything in a capsule that drops from the notch.');
    assert.equal(notchHint('drop', false), 'Everything in a capsule at the top of the screen.');
  });

  test('syncStatusText follows the desktop chain: share, failure, then via+time', () => {
    assert.equal(syncStatusText(null), null);
    assert.equal(syncStatusText(undefined), null);
    assert.equal(syncStatusText({}), 'Share reminders and memory with your other computer');
    assert.equal(
      syncStatusText({ dir: '', error: 'boom' }),
      'Share reminders and memory with your other computer',
      'no folder wins over an error',
    );
    assert.equal(syncStatusText({ dir: 'x', error: 'boom' }), 'Not syncing: boom');
    assert.equal(syncStatusText({ dir: 'C:\\Users\\me\\JarvisSync' }), 'Via JarvisSync');
    assert.equal(syncStatusText({ dir: '/home/me/sync' }), 'Via sync');
    const at = Date.parse('2026-12-20T09:05:00');
    const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    assert.equal(syncStatusText({ dir: 'C:\\Sync', at }), `Via Sync · ${time}`);
  });

  test('gatewayValueText is the editor prefill and the dirty baseline', () => {
    assert.equal(gatewayValueText(null), '');
    assert.equal(gatewayValueText(undefined), '');
    assert.equal(gatewayValueText({}), '');
    assert.equal(gatewayValueText({ value: null }), '');
    assert.equal(gatewayValueText({ value: 0 }), '0');
    assert.equal(gatewayValueText({ value: 300 }), '300');
    assert.equal(gatewayValueText({ value: 'Asia/Taipei' }), 'Asia/Taipei');
  });

  test('normalizeGatewayFields drops rows without a usable string key', () => {
    assert.deepEqual(normalizeGatewayFields(undefined), []);
    assert.deepEqual(normalizeGatewayFields(null), []);
    assert.deepEqual(normalizeGatewayFields({ fields: 'nope' }), []);
    assert.deepEqual(normalizeGatewayFields({ fields: [] }), []);
    assert.deepEqual(
      normalizeGatewayFields({ fields: [null, 42, { key: '' }, { key: 5 }, { label: 'orphan' }] }),
      [],
    );
    assert.deepEqual(normalizeGatewayFields({ fields: [{ key: 'timezone' }] }), [
      { key: 'timezone' },
    ]);
  });

  test('customizedCount counts the customized chips', () => {
    assert.equal(customizedCount([]), 0);
    assert.equal(customizedCount([{ customized: true }, {}, { customized: true }]), 2);
  });

  test('validateGatewayDraft refuses bad numbers locally with zero sends', () => {
    const row = { type: 'number' };
    assert.deepEqual(validateGatewayDraft(row, '42'), { ok: true, value: 42 });
    assert.deepEqual(validateGatewayDraft(row, ' 7 '), { ok: true, value: 7 });
    assert.deepEqual(validateGatewayDraft(row, '0'), { ok: true, value: 0 });
    const hint = 'A whole number of 0 or more is required.';
    assert.deepEqual(validateGatewayDraft(row, ''), { ok: false, hint });
    assert.deepEqual(validateGatewayDraft(row, '-1'), { ok: false, hint });
    assert.deepEqual(validateGatewayDraft(row, '1.5'), { ok: false, hint });
    assert.deepEqual(validateGatewayDraft(row, 'abc'), { ok: false, hint });
  });

  test('validateGatewayDraft refuses selects outside their case-exact options', () => {
    const row = { type: 'select', options: ['DEBUG', 'INFO'] };
    assert.deepEqual(validateGatewayDraft(row, 'INFO'), { ok: true, value: 'INFO' });
    assert.deepEqual(validateGatewayDraft(row, 'info'), {
      ok: false,
      hint: 'Pick one of: DEBUG, INFO.',
    });
    // A select the server listed without options reads as an empty option set.
    assert.ok(
      validateGatewayDraft({ type: 'select', options: null }, 'x').hint.startsWith('Pick one of:'),
    );
  });

  test('validateGatewayDraft trims text and accepts the empty revert', () => {
    assert.deepEqual(validateGatewayDraft({ type: 'string' }, '  tz  '), { ok: true, value: 'tz' });
    assert.deepEqual(validateGatewayDraft({ type: 'string' }, ''), { ok: true, value: '' });
    assert.deepEqual(validateGatewayDraft({}, null), { ok: true, value: '' });
    assert.deepEqual(validateGatewayDraft({ type: 'string' }, 'x'), { ok: true, value: 'x' });
  });

  test('pickGatewayApiSource prefers api.js helpers and delegates to them', async () => {
    assert.equal(pickGatewayApiSource(null), null);
    assert.equal(pickGatewayApiSource({}), null);
    assert.equal(pickGatewayApiSource({ gatewayConfig() {} }), null, 'both helpers must exist');
    let seenKey = null;
    const source = pickGatewayApiSource({
      gatewayConfig: () => ({ fields: [] }),
      setGatewayConfigField: (key, value) => {
        seenKey = [key, value];
        return { key, value };
      },
    });
    assert.equal(source.via, 'api.js');
    assert.deepEqual(source.gatewayConfig(), { fields: [] });
    source.setGatewayConfigField('timezone', 'UTC');
    assert.deepEqual(seenKey, ['timezone', 'UTC']);
  });
});

// ── 2. The marked adapters ───────────────────────────────────────────────────

describe('adapters', () => {
  const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

  test('the gateway adapter rides the documented /api/gateway/config routes', async () => {
    const seen = [];
    const api = createGatewayConfigApi({
      base: 'http://fake/api',
      fetchImpl: async (url, init) => {
        seen.push({ url, method: init.method ?? 'GET', body: init.body ?? null });
        return ok({ fields: [{ key: 'timezone' }] });
      },
    });
    assert.equal(api.via, 'adapter');
    await api.gatewayConfig();
    await api.setGatewayConfigField('timezone', 'UTC');
    assert.equal(seen[0].url, 'http://fake/api/gateway/config');
    assert.equal(seen[0].method, 'GET');
    assert.equal(seen[1].url, 'http://fake/api/gateway/config');
    assert.equal(seen[1].method, 'POST');
    assert.deepEqual(JSON.parse(seen[1].body), { key: 'timezone', value: 'UTC' });
  });

  test('the gateway adapter resolves the base like createApi and carries the token', async () => {
    const seen = [];
    const api = createGatewayConfigApi({
      storage: {
        getItem: (k) =>
          k === 'hermes.mobile.desktopUrl'
            ? 'http://stored:9'
            : k === 'hermes.mobile.token'
              ? 'tok123'
              : null,
        setItem() {},
        removeItem() {},
      },
      fetchImpl: async (url, init) => {
        seen.push({ url, auth: init.headers.Authorization ?? null });
        return ok({});
      },
    });
    await api.gatewayConfig();
    assert.equal(seen[0].url, 'http://stored:9/api/gateway/config', 'the stored desktop URL wins');
    assert.equal(seen[0].auth, 'Bearer tok123', 'the pairing token rides as a Bearer header');
    // With nothing stored, the origin option pins the fallback.
    const seen2 = [];
    const api2 = createGatewayConfigApi({
      origin: 'http://origin:1',
      fetchImpl: async (url) => {
        seen2.push(url);
        return ok({});
      },
    });
    await api2.gatewayConfig();
    assert.equal(seen2[0], 'http://origin:1/api/gateway/config');
  });

  test('the gateway adapter normalizes errors exactly like lib/api.js', async () => {
    const serving = (res) =>
      createGatewayConfigApi({ base: 'http://fake/api', fetchImpl: async () => res });
    // A server error with its JSON envelope: the code and message ride through.
    await assert.rejects(
      serving({
        ok: false,
        status: 500,
        text: async () =>
          JSON.stringify({
            error: { code: 'rest_unreachable', message: 'The gateway did not answer.' },
          }),
      }).gatewayConfig(),
      (e) =>
        e.code === 'rest_unreachable' &&
        e.status === 500 &&
        e.message === 'The gateway did not answer.',
    );
    // A server error without usable JSON: http_<status>.
    await assert.rejects(
      serving({ ok: false, status: 502, text: async () => 'bad gateway' }).gatewayConfig(),
      (e) => e.code === 'http_502' && e.message === 'Request failed (502).',
    );
    // A 2xx with an unparseable body: bad_response.
    await assert.rejects(
      serving({ ok: true, status: 200, text: async () => 'not json' }).gatewayConfig(),
      (e) => e.code === 'bad_response',
    );
    // A body that cannot even be read falls back to the same verdict.
    await assert.rejects(
      serving({
        ok: true,
        status: 200,
        text: async () => {
          throw new Error('x');
        },
      }).gatewayConfig(),
      (e) => e.code === 'bad_response',
    );
  });

  test('the gateway adapter maps network failures and aborts', async () => {
    await assert.rejects(
      createGatewayConfigApi({
        base: 'http://fake/api',
        fetchImpl: async () => {
          throw new Error('down');
        },
      }).gatewayConfig(),
      (e) => e.code === 'network' && e.message === 'Could not reach the desktop server.',
    );
    await assert.rejects(
      createGatewayConfigApi({
        base: 'http://fake/api',
        fetchImpl: async () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          throw e;
        },
      }).gatewayConfig(),
      (e) => e.code === 'aborted' && e.name === 'AbortError',
    );
  });

  test('the sync adapter posts the documented action and translates the missing route', async () => {
    const seen = [];
    const api = createSyncApi({
      base: 'http://fake/api',
      fetchImpl: async (url, init) => {
        seen.push({ url, body: init.body ?? null });
        return jsonResponse(404, { error: { code: 'not_found' } });
      },
    });
    assert.equal(api.via, 'adapter');
    await assert.rejects(
      api.action('setup'),
      (e) =>
        e.code === 'sync_unavailable' &&
        e.message ===
          'Memory sync is set up and stopped on the computer — its folder and passphrase are entered there. This row mirrors its status.',
    );
    assert.equal(seen[0].url, 'http://fake/api/sync');
    assert.deepEqual(JSON.parse(seen[0].body), { action: 'setup' });
    // A real server failure rides through untouched.
    const real = createSyncApi({
      base: 'http://fake/api',
      fetchImpl: async () => jsonResponse(500, { error: { code: 'internal', message: 'boom' } }),
    });
    await assert.rejects(real.action('stop'), (e) => e.code === 'internal' && e.message === 'boom');
    // A JSON-less 404 also translates.
    const bare = createSyncApi({
      base: 'http://fake/api',
      fetchImpl: async () => ({ ok: false, status: 404, text: async () => '' }),
    });
    await assert.rejects(bare.action('stop'), (e) => e.code === 'sync_unavailable');
  });
});

// ── 3. Integration: the page against the fake server ────────────────────────

describe('render: the page', () => {
  test('shows the loading block until the fetch settles', async () => {
    const server = createServer();
    globalThis.fetch = server.fetch;
    const root = await render();
    const loading = byClass(root, 'state')[0];
    assert.equal(loading?.attributes['data-kind'], 'loading');
    await settle();
    assert.ok(byK(root, 'sound'), 'the ready page replaces the loading block');
  });

  test('renders the desktop General rows with their labels, hints and states', async () => {
    const { root } = await mount();
    assert.deepEqual(headings(root), ['General', 'Gateway settings']);
    const texts = byClass(root, 'row-meta').map((n) => n.textContent);
    assert.ok(texts.includes('What I may do, and when I start.'));
    assert.deepEqual(titles(root).slice(0, 9), [
      'Sound effects',
      'Where I appear',
      'Game mode',
      'Allow file edits and commands',
      'Skip Allow prompts',
      'Learn skills',
      'Lite mode',
      'Open at login',
      'Sync memory',
    ]);
    // The desktop hints ride verbatim.
    const meta = (k) => metas(byK(root, k));
    assert.ok(
      meta('sound').every((t) => t === ''),
      'a hint-less row carries no meta text',
    );
    assert.equal(
      meta('gamemode')[0],
      'In a fullscreen game, I move to a panel at the edge of the screen.',
    );
    assert.deepEqual(meta('actions'), ['Change files and run commands']);
    assert.deepEqual(meta('skipallow'), [
      'Go ahead without asking first. Blocked steps stay blocked.',
    ]);
    assert.deepEqual(meta('learnskills'), [
      'After a long task that worked, I keep the how-to for next time.',
    ]);
    // Switch states mirror the fixture.
    assert.equal(byK(root, 'sound').attributes['aria-checked'], 'true');
    assert.equal(byK(root, 'gamemode').attributes['aria-checked'], 'true');
    assert.equal(byK(root, 'actions').attributes['aria-checked'], 'true');
    assert.equal(byK(root, 'skipallow').attributes['aria-checked'], 'false');
    assert.equal(byK(root, 'learnskills').attributes['aria-checked'], 'true');
    assert.equal(byK(root, 'lite').attributes['aria-checked'], 'false');
    assert.equal(byK(root, 'login').attributes['aria-checked'], 'false');
    assert.ok(byClass(byK(root, 'sound'), 'switch-toggle')[0].className.includes('on'));
    assert.equal(byK(root, 'sound').attributes.role, 'switch');
  });

  test('renders the Where I appear picker with the desktop chips, tip and cursor note', async () => {
    const { root } = await mount();
    const row = byK(root, 'notch');
    assert.equal(byClass(row, 'row-title')[0].textContent, 'Where I appear');
    const chips = byClass(row, 'filter-chip');
    assert.deepEqual(
      chips.map((c) => c.textContent),
      ['Beside the cursor', 'Capsule', 'Notch'],
    );
    assert.deepEqual(
      chips.map((c) => c.attributes['aria-pressed']),
      ['true', 'false', 'false'],
    );
    const m = metas(row);
    assert.ok(m.includes('Everything beside your cursor, as usual.'));
    assert.ok(
      m.some((t) => t.includes('Cursor-following happens on the computer')),
      'the row notes that cursor-following is desktop behavior',
    );
  });

  test('the picker offers two chips without a real notch, with the flat-screen capsule tip', async () => {
    const { root } = await mount({ settings: { notch: 'drop', notchReal: false } });
    const chips = byClass(byK(root, 'notch'), 'filter-chip');
    assert.deepEqual(
      chips.map((c) => c.textContent),
      ['Beside the cursor', 'Capsule'],
    );
    assert.deepEqual(
      chips.map((c) => c.attributes['aria-pressed']),
      ['false', 'true'],
    );
    assert.ok(
      metas(byK(root, 'notch')).includes('Everything in a capsule at the top of the screen.'),
    );
  });

  test('hides every state-gated row the desktop would hide', async () => {
    const { root } = await mount({
      settings: { notch: null, gameMode: null, login: null, learnSkills: null, sync: null },
    });
    for (const k of ['notch', 'gamemode', 'login', 'learnskills', 'sync'])
      assert.equal(byK(root, k), null, `${k} must be hidden when the desktop reports none`);
  });

  test('hides Skip Allow prompts while file edits are off', async () => {
    const { root } = await mount({ settings: { allowActions: false } });
    assert.equal(byK(root, 'skipallow'), null);
  });

  test('an empty settings body still renders the unconditional rows', async () => {
    const { root } = await mount({ rawSettings: {} });
    assert.ok(byK(root, 'actions'));
    assert.ok(byK(root, 'lite'));
    assert.equal(byK(root, 'notch'), null);
    assert.equal(byK(root, 'sync'), null);
  });

  test('no longer renders the Appearance/Speaking/Listening sections (their own pages now)', async () => {
    const { root } = await mount();
    assert.deepEqual(
      headings(root).filter((h) => ['Appearance', 'Speaking', 'Listening'].includes(h)),
      [],
    );
    const t = titles(root);
    for (const gone of [
      'Voice mode',
      'Replies',
      'Voice provider',
      'Microphone',
      'Voice control',
      'Wake word name',
    ])
      assert.ok(!t.includes(gone), `${gone} belongs to its own page now`);
  });

  test('a failed read shows the server message with a working retry', async () => {
    const { root, server } = await mount({
      failSettingsGets: { status: 500, code: 'internal', message: 'Settings read failed.' },
    });
    assert.equal(byClass(root, 'state-title')[0].textContent, 'Something went wrong');
    assert.equal(byClass(root, 'state-message')[0].textContent, 'Settings read failed.');
    server.state.failSettingsGets = null;
    await fire(byClass(root, 'state-action')[0], 'click');
    await settle();
    await settle();
    assert.ok(root.replacedWith, 'retry replaced the root');
    assert.ok(byK(root.replacedWith, 'sound'), 'the fresh page is ready');
  });

  test('an unreachable desktop reads as the network message', async () => {
    const { root } = await mount({ failSettingsGets: 'network' });
    assert.equal(
      byClass(root, 'state-message')[0].textContent,
      'Could not reach the desktop server. Check that you are on the same network, then try again.',
    );
  });
});

describe('render: General writes', () => {
  test('tapping Sound effects flips it through the API and the page persists', async () => {
    const { root, server } = await mount();
    await fire(byK(root, 'sound'), 'click');
    await settle();
    await settle();
    assert.deepEqual(callsTo(server, '/api/settings', 'POST')[0].body, { sound: false });
    assert.equal(server.state.body.sound, false, 'the fake state persisted the write');
    const page = live(root);
    assert.equal(byK(page, 'sound').attributes['aria-checked'], 'false');
    assert.ok(!byClass(byK(page, 'sound'), 'switch-toggle')[0].className.includes('on'));
  });

  test('every toggle writes its flipped value', async () => {
    const { root, server } = await mount();
    const taps = [
      ['gamemode', { gameMode: false }],
      ['skipallow', { skipAllow: true }],
      ['learnskills', { learnSkills: false }],
      ['lite', { lite: true }],
      ['login', { login: true }],
      ['actions', { allowActions: false }],
    ];
    for (const [k, patch] of taps) {
      const page = live(root);
      const row = byK(page, k);
      assert.ok(row, `${k} is on the page`);
      await fire(row, 'click');
      await settle();
      await settle();
      const post = callsTo(server, '/api/settings', 'POST').at(-1);
      assert.deepEqual(post.body, patch, `${k} wrote ${JSON.stringify(patch)}`);
    }
    assert.equal(server.state.body.login.on, true);
  });

  test('turning file edits off removes the Skip Allow prompts row on the refetch', async () => {
    const { root } = await mount();
    await fire(byK(live(root), 'actions'), 'click');
    await settle();
    await settle();
    assert.equal(byK(live(root), 'skipallow'), null);
  });

  test('a notch chip writes the pick; the pressed chip and tip follow the server', async () => {
    const { root, server } = await mount();
    const row = byK(root, 'notch');
    const capsule = byClass(row, 'filter-chip').find((c) => c.textContent === 'Capsule');
    await fire(capsule, 'click');
    await settle();
    await settle();
    assert.deepEqual(callsTo(server, '/api/settings', 'POST')[0].body, { notch: 'drop' });
    const chips = byClass(byK(live(root), 'notch'), 'filter-chip');
    assert.deepEqual(
      chips.map((c) => c.attributes['aria-pressed']),
      ['false', 'true', 'false'],
    );
    assert.ok(
      metas(byK(live(root), 'notch')).includes(
        'Everything in a capsule that drops from the notch.',
      ),
    );
    // Tapping the already-pressed chip is a no-op: zero new writes.
    const before = callsTo(server, '/api/settings', 'POST').length;
    await fire(byClass(byK(live(root), 'notch'), 'filter-chip')[1], 'click');
    await settle();
    assert.equal(callsTo(server, '/api/settings', 'POST').length, before);
  });

  test('a failed write shows the server message inline and re-enables the row', async () => {
    const { root } = await mount({
      failSettingsPosts: { status: 400, code: 'bad_request', message: 'Nope.' },
    });
    const row = byK(root, 'sound');
    await fire(row, 'click');
    await settle();
    const errors = byClass(row.parentElement ?? root, 'chat-error').filter(
      (n) => n.hidden === false,
    );
    assert.ok(
      errors.some((n) => n.textContent === 'Nope.'),
      'the server message shows inline',
    );
    assert.ok(!row.disabled, 'the row is usable again');
  });

  test('the strict LAN allowlist answers the desktop-bound keys with its 400, inline', async () => {
    const { root } = await mount({ strict: true });
    const capsule = byClass(byK(root, 'notch'), 'filter-chip').find(
      (c) => c.textContent === 'Capsule',
    );
    await fire(capsule, 'click');
    await settle();
    let page = live(root);
    assert.ok(
      byClass(page, 'chat-error')
        .filter((n) => n.hidden === false)
        .some((n) => n.textContent === 'Unknown setting "notch".'),
    );
    await fire(byK(live(root), 'gamemode'), 'click');
    await settle();
    page = live(root);
    assert.ok(
      byClass(page, 'chat-error')
        .filter((n) => n.hidden === false)
        .some((n) => n.textContent === 'Unknown setting "gameMode".'),
    );
    await fire(byK(live(root), 'login'), 'click');
    await settle();
    page = live(root);
    assert.ok(
      byClass(page, 'chat-error')
        .filter((n) => n.hidden === false)
        .some((n) => n.textContent === 'Unknown setting "login".'),
    );
    // An allowlisted key still writes fine on the strict edge.
    await fire(byK(live(root), 'sound'), 'click');
    await settle();
    page = live(root);
    assert.equal(byK(page, 'sound').attributes['aria-checked'], 'false');
  });
});

describe('render: the Sync memory row', () => {
  test('without a folder it offers Set up and the sharing status', async () => {
    const { root } = await mount();
    const row = byK(root, 'sync');
    assert.equal(byClass(row, 'row-title')[0].textContent, 'Sync memory');
    assert.deepEqual(metas(row), ['Share reminders and memory with your other computer']);
    const setup = byK(row, 'syncsetup');
    assert.equal(setup.textContent, 'Set up');
    assert.equal(setup.attributes['aria-label'], 'Set up memory sync');
    assert.equal(byK(row, 'syncstop'), null);
  });

  test('with a folder it offers Stop, and Sync anyway (danger) while paused', async () => {
    const { root } = await mount({
      settings: {
        sync: { dir: 'C:\\Users\\me\\JarvisSync', at: null, error: null, paused: false },
      },
    });
    let row = byK(root, 'sync');
    assert.equal(byK(row, 'syncstop').textContent, 'Stop');
    assert.equal(byK(row, 'syncallow'), null);
    assert.ok(metas(row)[0].startsWith('Via JarvisSync'));

    const paused = await mount({
      settings: { sync: { dir: '/home/me/sync', at: null, error: null, paused: true } },
    });
    row = byK(paused.root, 'sync');
    const anyway = byK(row, 'syncallow');
    assert.equal(anyway.textContent, 'Sync anyway');
    assert.ok(
      anyway.className.split(/\s+/).includes('ability-btn-danger'),
      'the danger styling rides along',
    );
    assert.equal(
      anyway.attributes['aria-label'],
      'Sync anyway, removing those items on every computer',
    );
    assert.equal(byK(row, 'syncstop').textContent, 'Stop');
  });

  test('the status line shows the failure when the last sync errored', async () => {
    const { root } = await mount({
      settings: { sync: { dir: 'x', at: null, error: 'the folder vanished', paused: false } },
    });
    assert.deepEqual(metas(byK(root, 'sync')), ['Not syncing: the folder vanished']);
  });

  test('a missing /api/sync route answers with the pointer to the computer', async () => {
    const { root } = await mount();
    const setup = byK(root, 'syncsetup');
    await fire(setup, 'click');
    await settle();
    const errors = byClass(live(root), 'chat-error').filter((n) => n.hidden === false);
    assert.ok(
      errors.some((n) =>
        n.textContent.startsWith('Memory sync is set up and stopped on the computer'),
      ),
      'the friendly pointer shows inline instead of a raw 404',
    );
    assert.ok(!byK(live(root), 'syncsetup').disabled, 'the link is usable again');
  });

  test('with the route present, setup and stop round-trip through the fake', async () => {
    const { root, server } = await mount({ syncRoute: true });
    await fire(byK(root, 'syncsetup'), 'click');
    await settle();
    await settle();
    assert.deepEqual(callsTo(server, '/api/sync', 'POST')[0].body, { action: 'setup' });
    let row = byK(live(root), 'sync');
    assert.ok(metas(row)[0].startsWith('Via JarvisSync'));
    assert.equal(byK(row, 'syncstop').textContent, 'Stop');
    await fire(byK(live(root), 'syncstop'), 'click');
    await settle();
    await settle();
    assert.deepEqual(callsTo(server, '/api/sync', 'POST')[1].body, { action: 'stop' });
    row = byK(live(root), 'sync');
    assert.ok(byK(row, 'syncsetup'), 'back to Set up with no folder');
  });
});

describe('render: the Gateway settings section', () => {
  test('renders the five curated fields with values, chips, hints and the count', async () => {
    const { root } = await mount({ gwValues: { timezone: 'Asia/Taipei' } });
    assert.deepEqual(headings(root), ['General', 'Gateway settings']);
    const pill = byClass(root, 'count-pill')[0];
    assert.equal(pill.textContent, '1', 'one customized field (the timezone)');
    const notes = byClass(root, 'row-meta').map((n) => n.textContent);
    assert.ok(
      notes.some((t) => t.startsWith('What the gateway itself is configured with')),
      'the desktop description rides as the group note',
    );
    assert.deepEqual(
      [
        'cfg-timezone',
        'cfg-display.language',
        'cfg-logging.level',
        'cfg-agent.gateway_timeout',
        'cfg-max_live_sessions',
      ].map((k) => byK(root, k) != null),
      [true, true, true, true, true],
    );
    const valueOf = (k) => byClass(byK(root, k), 'row-side')[0].children[0].textContent;
    assert.equal(valueOf('cfg-timezone'), 'Asia/Taipei');
    assert.equal(valueOf('cfg-display.language'), 'en');
    assert.equal(valueOf('cfg-logging.level'), 'INFO');
    assert.equal(valueOf('cfg-agent.gateway_timeout'), '300');
    assert.equal(valueOf('cfg-max_live_sessions'), '—', 'a null value reads as —');
    assert.ok(
      byClass(byK(root, 'cfg-timezone'), 'chip').some((c) => c.textContent === 'customized'),
    );
    assert.equal(byClass(byK(root, 'cfg-display.language'), 'chip').length, 0);
    const hints = byClass(byK(root, 'cfg-timezone'), 'row-meta').map((n) => n.textContent);
    assert.deepEqual(hints, ['IANA name like Asia/Taipei — empty uses the system timezone.']);
    assert.ok(
      byClass(root, 'refresh-note').some((n) =>
        n.textContent.startsWith('Timezone, language and log level apply fully'),
      ),
      'the restart note rides at the foot',
    );
  });

  test('shows the reading line while the first fetch is in flight', async () => {
    const server = createServer();
    let release;
    server.state.gatewayGate = new Promise((resolve) => {
      release = resolve;
    });
    globalThis.fetch = server.fetch;
    const root = await render();
    await settle();
    assert.ok(
      byClass(root, 'refresh-note').some((n) => n.textContent === 'Reading the gateway settings…'),
    );
    release();
    await settle();
    await settle();
    assert.ok(byK(root, 'cfg-timezone'), 'the fields land once the read answers');
  });

  test('a failed first read shows the error line with a working Retry', async () => {
    const { root, server } = await mount({
      failGatewayGets: {
        status: 500,
        code: 'rest_unreachable',
        message: 'The gateway did not answer.',
      },
    });
    const err = byClass(root, 'chat-error').find((n) =>
      n.textContent.includes('The gateway did not answer.'),
    );
    assert.ok(err, 'the typed error shows');
    const retry = byK(root, 'cfg-retry');
    assert.equal(retry.textContent, 'Retry');
    server.state.failGatewayGets = null;
    await fire(retry, 'click');
    await settle();
    await settle();
    assert.ok(byK(root, 'cfg-timezone'), 'the retry re-reads and the fields land');
  });

  test('a failed re-read keeps the held fields with the error line above them', async () => {
    const { root, server } = await mount({ gwValues: { timezone: 'Asia/Taipei' } });
    server.state.failGatewayNextGet = true;
    // Trigger a re-read through a successful save.
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    const input = byK(root, 'cfg-input-timezone');
    input.value = 'Europe/Berlin';
    await fire(input, 'input');
    await fire(byK(root, 'cfg-save-timezone'), 'click');
    await settle();
    await settle();
    assert.ok(byK(root, 'cfg-timezone'), 'the held list survives the failed re-read');
    assert.ok(
      byClass(root, 'chat-error').some((n) =>
        n.textContent.includes('The gateway did not answer.'),
      ),
      'the error line shows above it',
    );
    // Retry clears it.
    await fire(byK(root, 'cfg-retry'), 'click');
    await settle();
    await settle();
    assert.ok(
      !byClass(root, 'chat-error').some((n) =>
        n.textContent.includes('The gateway did not answer.'),
      ),
    );
  });

  test('an empty field list reads as the desktop empty state', async () => {
    const { root } = await mount({ gatewayFieldsOverride: [] });
    assert.ok(
      byClass(root, 'refresh-note').some((n) => n.textContent === 'No editable gateway settings.'),
    );
    assert.equal(byK(root, 'cfg-timezone'), null);
  });

  test('drops junk field rows defensively', async () => {
    const { root } = await mount({
      gatewayFieldsOverride: [
        null,
        { key: '' },
        { key: 5 },
        { label: 'orphan' },
        { key: 'timezone', label: 'Timezone', type: 'string', value: 'UTC', customized: false },
      ],
    });
    assert.ok(byK(root, 'cfg-timezone'));
    assert.equal(byClass(root, 'chip').filter((c) => c.textContent === 'customized').length, 0);
  });

  test('fields without label, type or options fall back defensively', async () => {
    const { root } = await mount({
      gatewayFieldsOverride: [
        { key: 'q', type: 'string', value: 'v', customized: false }, // no label
        { key: 't', value: 'v', customized: false }, // no type
        { key: 's', type: 'select', value: 'x', customized: false }, // no options
      ],
    });
    assert.equal(
      byClass(byK(root, 'cfg-q'), 'row-title')[0].textContent,
      'q',
      'the label falls back to the key',
    );
    await fire(byK(root, 'cfg-edit-q'), 'click');
    assert.equal(byK(root, 'cfg-input-q').attributes['aria-label'], 'New q');
    await fire(byK(root, 'cfg-edit-s'), 'click');
    assert.equal(
      byK(root, 'cfg-input-s').children.length,
      0,
      'a select without options renders empty',
    );
    await fire(byK(root, 'cfg-edit-t'), 'click');
    assert.equal(byK(root, 'cfg-input-t').attributes.type, 'text', 'the type falls back to text');
  });
});

describe('render: the gateway field editor', () => {
  test('opens prefilled with the clean Save gate, saves a dirty draft, and re-reads', async () => {
    const { root, server } = await mount({ gwValues: { timezone: 'Asia/Taipei' } });
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    const editor = byK(root, 'cfg-editor-timezone');
    assert.ok(editor, 'the editor opens under its row');
    const input = byK(root, 'cfg-input-timezone');
    assert.equal(input.value, 'Asia/Taipei', 'prefilled with the current value');
    const save = byK(root, 'cfg-save-timezone');
    assert.equal(save.disabled, true, 'a clean draft holds the Save gate');
    input.value = 'Europe/Berlin';
    await fire(input, 'input');
    assert.ok(!save.disabled, 'typing enables Save');
    await fire(save, 'click');
    await settle();
    await settle();
    assert.deepEqual(callsTo(server, '/api/gateway/config', 'POST')[0].body, {
      key: 'timezone',
      value: 'Europe/Berlin',
    });
    assert.equal(byK(live(root), 'cfg-editor-timezone'), null, 'the editor closes on success');
    const note = byClass(live(root), 'cron-note')[0];
    assert.equal(note.textContent, 'Settings saved — the gateway reads them from disk.');
    assert.equal(note.attributes['data-tone'], 'ok');
    assert.equal(
      byClass(byK(live(root), 'cfg-timezone'), 'row-side')[0].children[0].textContent,
      'Europe/Berlin',
      'the re-read is the truth',
    );
    assert.ok(byClass(byK(live(root), 'cfg-timezone'), 'chip').length === 1, 'still customized');
  });

  test('a clean Save sends nothing', async () => {
    const { root, server } = await mount();
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    await fire(byK(root, 'cfg-save-timezone'), 'click');
    await settle();
    assert.equal(callsTo(server, '/api/gateway/config', 'POST').length, 0);
  });

  test('refuses a bad number locally with the hint and zero sends', async () => {
    const { root, server } = await mount();
    await fire(byK(root, 'cfg-edit-agent.gateway_timeout'), 'click');
    const input = byK(root, 'cfg-input-agent.gateway_timeout');
    assert.equal(input.value, '300');
    assert.equal(input.attributes.type, 'number');
    input.value = '-5';
    await fire(input, 'input');
    await fire(byK(root, 'cfg-save-agent.gateway_timeout'), 'click');
    await settle();
    assert.equal(callsTo(server, '/api/gateway/config', 'POST').length, 0, 'zero sends');
    assert.ok(
      byClass(live(root), 'chat-error').some(
        (n) => n.textContent === 'A whole number of 0 or more is required.',
      ),
      'the local hint shows',
    );
    // A legal number then goes out (0 is legal — it disables the cap).
    input.value = '0';
    await fire(input, 'input');
    await fire(byK(live(root), 'cfg-save-agent.gateway_timeout'), 'click');
    await settle();
    await settle();
    assert.deepEqual(callsTo(server, '/api/gateway/config', 'POST')[0].body, {
      key: 'agent.gateway_timeout',
      value: 0,
    });
  });

  test('a text draft longer than the field cap shows the server refusal', async () => {
    const { root, server } = await mount();
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    const input = byK(root, 'cfg-input-timezone');
    input.value = 'x'.repeat(70);
    await fire(input, 'input');
    await fire(byK(root, 'cfg-save-timezone'), 'click');
    await settle();
    const editor = byK(live(root), 'cfg-editor-timezone');
    assert.ok(editor, 'the editor keeps the typed text on failure');
    assert.equal(byK(live(root), 'cfg-input-timezone').value, 'x'.repeat(70));
    assert.ok(
      byClass(live(root), 'chat-error').some(
        (n) => n.textContent === 'that value is too long (max 64 characters)',
      ),
    );
    // Retry after clearing the failure lands the save (re-resolve the nodes:
    // the failed save repainted the editor with the typed text still in it).
    const retry = byK(live(root), 'cfg-save-retry');
    assert.ok(retry);
    const input2 = byK(live(root), 'cfg-input-timezone');
    input2.value = 'UTC';
    await fire(input2, 'input');
    await fire(byK(live(root), 'cfg-save-retry'), 'click');
    await settle();
    await settle();
    assert.deepEqual(callsTo(server, '/api/gateway/config', 'POST').at(-1).body, {
      key: 'timezone',
      value: 'UTC',
    });
    assert.equal(byK(live(root), 'cfg-editor-timezone'), null);
  });

  test('a stale pick (404) re-reads the list the same way the desktop does', async () => {
    const { root, server } = await mount({
      failGatewayPosts: { status: 404, code: 'not_found', message: 'that profile is gone' },
    });
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    const input = byK(root, 'cfg-input-timezone');
    input.value = 'UTC';
    await fire(input, 'input');
    await fire(byK(root, 'cfg-save-timezone'), 'click');
    await settle();
    await settle();
    assert.ok(byK(live(root), 'cfg-editor-timezone'), 'the editor stays open with its error');
    assert.ok(
      byClass(live(root), 'chat-error').some((n) => n.textContent === 'that profile is gone'),
    );
    const gets = callsTo(server, '/api/gateway/config', 'GET').length;
    assert.ok(gets >= 2, `the stale write forced a re-read (GETs: ${gets})`);
  });

  test('the select field edits through its options', async () => {
    const { root, server } = await mount();
    await fire(byK(root, 'cfg-edit-logging.level'), 'click');
    const select = byK(root, 'cfg-input-logging.level');
    assert.equal(select.tagName, 'select');
    assert.deepEqual(
      select.children.map((o) => o.attributes.value),
      ['DEBUG', 'INFO', 'WARNING', 'ERROR'],
    );
    assert.equal(select.children[1].attributes.selected, '', 'INFO is the current value');
    select.value = 'WARNING';
    await fire(select, 'change');
    await fire(byK(root, 'cfg-save-logging.level'), 'click');
    await settle();
    await settle();
    assert.deepEqual(callsTo(server, '/api/gateway/config', 'POST')[0].body, {
      key: 'logging.level',
      value: 'WARNING',
    });
    assert.equal(
      byClass(byK(live(root), 'cfg-logging.level'), 'row-side')[0].children[0].textContent,
      'WARNING',
    );
  });

  test('Cancel discards the draft; Edit again closes; one editor at a time', async () => {
    const { root, server } = await mount();
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    assert.ok(byK(root, 'cfg-editor-timezone'));
    await fire(byK(root, 'cfg-cancel-timezone'), 'click');
    assert.equal(byK(live(root), 'cfg-editor-timezone'), null);
    assert.equal(callsTo(server, '/api/gateway/config', 'POST').length, 0);
    // Reopening and toggling the same Edit closes it again.
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    assert.equal(byK(live(root), 'cfg-editor-timezone'), null);
    // Opening a second field replaces the first: one editor at a time.
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    await fire(byK(root, 'cfg-edit-display.language'), 'click');
    assert.equal(byK(live(root), 'cfg-editor-timezone'), null);
    assert.ok(byK(live(root), 'cfg-editor-display.language'));
    assert.equal(byK(live(root), 'cfg-editor-display.language') != null, true);
  });

  test('Enter saves and Escape cancels from the text field', async () => {
    const { root, server } = await mount();
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    const input = byK(root, 'cfg-input-timezone');
    input.value = 'Europe/Paris';
    await fire(input, 'input');
    await fire(input, 'keydown', { key: 'Enter', preventDefault: () => {} });
    await settle();
    await settle();
    assert.deepEqual(callsTo(server, '/api/gateway/config', 'POST')[0].body, {
      key: 'timezone',
      value: 'Europe/Paris',
    });
    await fire(byK(live(root), 'cfg-edit-timezone'), 'click');
    await fire(byK(live(root), 'cfg-input-timezone'), 'keydown', { key: 'Escape' });
    assert.equal(byK(live(root), 'cfg-editor-timezone'), null);
  });

  test('a save in flight holds the section: Edit and Cancel are no-ops', async () => {
    const { root, server } = await mount();
    let release;
    server.state.gatewayPostGate = new Promise((resolve) => {
      release = resolve;
    });
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    const input = byK(root, 'cfg-input-timezone');
    input.value = 'UTC';
    await fire(input, 'input');
    await fire(byK(root, 'cfg-save-timezone'), 'click');
    await settle();
    const saving = byK(live(root), 'cfg-save-timezone');
    assert.equal(saving.textContent, 'Saving…');
    assert.equal(saving.disabled, true);
    // Both guards hold while the write is in flight.
    await fire(byK(live(root), 'cfg-edit-logging.level'), 'click');
    assert.ok(byK(live(root), 'cfg-editor-timezone'), 'the in-flight write holds the editor');
    assert.equal(byK(live(root), 'cfg-editor-logging.level'), null);
    await fire(byK(live(root), 'cfg-cancel-timezone'), 'click');
    assert.ok(byK(live(root), 'cfg-editor-timezone'), 'Cancel is held too');
    release();
    await settle();
    await settle();
    assert.equal(
      byK(live(root), 'cfg-editor-timezone'),
      null,
      'the save lands after the gate opens',
    );
    assert.ok(byClass(live(root), 'cron-note').length === 1);
  });

  test('opening a new editor retires the saved note', async () => {
    const { root } = await mount({ gwValues: { timezone: 'Asia/Taipei' } });
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    const input = byK(root, 'cfg-input-timezone');
    input.value = 'UTC';
    await fire(input, 'input');
    await fire(byK(root, 'cfg-save-timezone'), 'click');
    await settle();
    await settle();
    assert.equal(byClass(live(root), 'cron-note').length, 1);
    await fire(byK(live(root), 'cfg-edit-timezone'), 'click');
    assert.equal(byClass(live(root), 'cron-note').length, 0, 'a new interaction retires the note');
  });

  test('typing in a replaced editor is ignored (the stale-editor guard)', async () => {
    const { root, server } = await mount();
    await fire(byK(root, 'cfg-edit-timezone'), 'click');
    const staleInput = byK(root, 'cfg-input-timezone');
    await fire(byK(root, 'cfg-edit-display.language'), 'click'); // replaces the editor
    staleInput.value = 'ignored';
    await fire(staleInput, 'input'); // the guard drops it: no crash, no state change
    assert.ok(byK(live(root), 'cfg-editor-display.language'));
    // A clean draft on the new field sends nothing.
    await fire(byK(live(root), 'cfg-save-display.language'), 'click');
    await settle();
    assert.equal(callsTo(server, '/api/gateway/config', 'POST').length, 0);
  });
});
