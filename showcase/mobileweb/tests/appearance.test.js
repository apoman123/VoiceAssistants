// Tests for views/appearance.js — the pure model helpers are unit-tested
// directly; the view's data flow runs against a fake fetch that mirrors the
// desktop LAN server's /api/settings contract, on a minimal fake DOM (the
// precedent is tests/qscan.test.js, which fakes document for the QR scanner).
// No network, no browser. Run: node --test tests/appearance.test.js
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { createApi } from '../lib/api.js';
import {
  appearanceModel,
  createAppearance,
  lookGlyph,
  lookTip,
  normalizeLooks,
  normalizeSizes,
  render,
  resolveTab,
  showErr,
  sizeLabel,
  sizeTip,
} from '../views/appearance.js';

// ── Fixtures ──────────────────────────────────────────────────────────

/** The six desktop looks (sidekick looks.mjs LOOKS), as /api/settings sends them. */
const LOOKS = [
  ['jarvis', 'JARVIS'],
  ['glayos', 'GlayOS'],
  ['ultren', 'Ultren'],
  ['sarah', 'Sarah'],
  ['adrian', 'Adrian'],
  ['rita', 'Rita X'],
];
const SETTINGS = { look: 'jarvis', looks: LOOKS };
const FALLBACK_SIZES = [
  ['default', 'Default'],
  ['small', 'Small'],
  ['cursor', 'Cursor'],
];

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
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

/**
 * A fake /api/settings that mirrors the desktop LAN contract today: GET returns
 * the settings body; POST { look } validates against the look list; POST { size }
 * is rejected as an unknown setting (the sidecar keeps overlay size desktop-bound)
 * unless opts.sizeWrites lets it through (the intended future shape).
 */
function fakeServer(settings, opts = {}) {
  const calls = [];
  const state = structuredClone(settings);
  let getFailures = opts.failGetTimes ?? 0;
  let postFailures = opts.failPostTimes ?? 0;
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (!new URL(url).pathname.endsWith('/settings')) {
      return fakeRes(404, { error: { code: 'not_found' } });
    }
    if (method === 'GET') {
      if (getFailures > 0) {
        getFailures -= 1;
        throw new Error('socket hang up');
      }
      return fakeRes(200, structuredClone(state));
    }
    if (method === 'POST') {
      if (postFailures > 0) {
        postFailures -= 1;
        throw new Error('socket hang up');
      }
      for (const [key, value] of Object.entries(body ?? {})) {
        if (key === 'look') {
          if (!state.looks?.some(([id]) => id === value)) {
            return fakeRes(400, {
              error: { code: 'bad_request', message: `"look" must be one of the looks.` },
            });
          }
          state.look = value;
        } else if (key === 'size') {
          if (!opts.sizeWrites) {
            return fakeRes(400, {
              error: { code: 'bad_request', message: `Unknown setting "size".` },
            });
          }
          state.size = value;
        } else {
          return fakeRes(400, {
            error: { code: 'bad_request', message: `Unknown setting "${key}".` },
          });
        }
      }
      return fakeRes(200, structuredClone(state));
    }
    return fakeRes(405, { error: { code: 'method_not_allowed' } });
  };
  return { fetchImpl, calls, state };
}

/** One Appearance view instance wired to the fake fetch. */
function harness(fetchImpl) {
  const api = createApi({ fetchImpl, storage: fakeStorage(), base: 'http://desktop.local/api' });
  return createAppearance({ api });
}

// ── Minimal fake DOM (el() from lib/ui.js is the only consumer) ───────

function makeNode(tag) {
  const node = {
    tagName: tag,
    nodeType: 1,
    children: [],
    attributes: {},
    handlers: {},
    className: '',
    _text: '',
    disabled: false,
    setAttribute(key, value) {
      node.attributes[key] = String(value);
    },
    getAttribute(key) {
      return key in node.attributes ? node.attributes[key] : null;
    },
    addEventListener(type, fn) {
      (node.handlers[type] ??= []).push(fn);
    },
    append(...kids) {
      node.children.push(...kids);
    },
    replaceChildren(...kids) {
      node.children = kids.slice();
      node._text = '';
    },
  };
  let hiddenProp = false;
  Object.defineProperty(node, 'hidden', {
    get: () => hiddenProp || node.attributes.hidden != null,
    set: (v) => {
      hiddenProp = !!v;
      if (v) node.attributes.hidden = '';
      else {
        hiddenProp = false;
        delete node.attributes.hidden;
      }
    },
  });
  Object.defineProperty(node, 'textContent', {
    get: () => node._text,
    set: (v) => {
      node._text = String(v);
      node.children = [];
    },
  });
  return node;
}

function installDom() {
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  };
}

let savedDocument;
beforeEach(() => {
  savedDocument = globalThis.document;
  installDom();
});
afterEach(() => {
  if (savedDocument === undefined) delete globalThis.document;
  else globalThis.document = savedDocument;
});

function* walk(node) {
  if (node == null || node.nodeType !== 1) return;
  yield node;
  for (const kid of node.children ?? []) yield* walk(kid);
}

function findAll(root, pred) {
  return [...walk(root)].filter(pred);
}

function byClass(root, cls) {
  return findAll(root, (n) => n.className.split(/\s+/).includes(cls));
}

function byAttr(root, name, value) {
  return findAll(root, (n) =>
    value === undefined ? n.getAttribute(name) != null : n.getAttribute(name) === value,
  );
}

function textOf(node) {
  if (node == null) return '';
  if (node.nodeType !== 1) return node.textContent ?? '';
  let out = node._text ?? '';
  for (const kid of node.children ?? []) out += textOf(kid);
  return out;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Tap a node: run its click handlers and let the view's async chain finish. */
async function tap(node) {
  const results = (node.handlers.click ?? []).map((fn) =>
    fn({ currentTarget: node, target: node }),
  );
  await Promise.all(results);
  await settle();
}

// ── Unit: the pure model helpers ──────────────────────────────────────

test('normalizeLooks keeps only well-formed [id, label] string pairs', () => {
  assert.deepEqual(
    normalizeLooks([['a', 'A'], null, 'x', ['b'], ['', 'B'], [1, 'C'], ['d', 2], ['e', 'E']]),
    [
      ['a', 'A'],
      ['e', 'E'],
    ],
  );
  assert.deepEqual(normalizeLooks(null), []);
  assert.deepEqual(normalizeLooks('nope'), []);
});

test('normalizeSizes passes a usable list through, else the desktop fallback', () => {
  assert.deepEqual(normalizeSizes([['big', 'Big']]), [['big', 'Big']]);
  assert.deepEqual(normalizeSizes([]), FALLBACK_SIZES);
  assert.deepEqual(normalizeSizes(null), FALLBACK_SIZES);
  assert.deepEqual(normalizeSizes([['only', 1]]), FALLBACK_SIZES);
});

test('appearanceModel derives the page state from one settings body', () => {
  const m = appearanceModel(SETTINGS);
  assert.deepEqual(m.looks, LOOKS);
  assert.equal(m.look, 'jarvis');
  assert.equal(m.lookName, 'JARVIS');
  assert.deepEqual(m.sizes, FALLBACK_SIZES);
  assert.equal(m.size, 'default');
  assert.equal(m.sizeName, 'Default');
  assert.equal(m.sizeTipText, 'My full size.');
});

test('appearanceModel tolerates a missing body, a missing look and gone sizes', () => {
  const empty = appearanceModel();
  assert.deepEqual(empty.looks, []);
  assert.equal(empty.look, '');
  assert.equal(empty.lookName, '');
  const ghost = appearanceModel({ look: 'ghost', looks: LOOKS });
  assert.equal(ghost.lookName, 'ghost', 'an unknown look id falls back to the id itself');
  const kept = appearanceModel({
    look: 'sarah',
    looks: LOOKS,
    size: 'big',
    sizes: [['big', 'Big']],
  });
  assert.equal(kept.size, 'big');
  assert.equal(kept.sizeName, 'Big');
  assert.equal(kept.sizeTipText, '', 'a size with no desktop tip carries none');
  const gone = appearanceModel({ look: 'jarvis', looks: LOOKS, size: 'huge' });
  assert.equal(gone.size, 'default', 'a saved size that is gone becomes default (sizeNow())');
});

test('sizeLabel and sizeTip mirror the desktop tables', () => {
  assert.equal(sizeLabel([['small', 'Small']], 'small'), 'Small');
  assert.equal(sizeLabel([['small', 'Small']], 'nope'), 'nope');
  assert.equal(sizeTip('cursor'), 'I become a little arrow pointer, like your cursor.');
  assert.equal(sizeTip('nope'), '');
});

test('resolveTab: an explicit param wins, else the kept tab, else Look', () => {
  assert.equal(resolveTab('size', 'look'), 'size');
  assert.equal(resolveTab('look', 'size'), 'look');
  assert.equal(resolveTab(undefined, 'size'), 'size');
  assert.equal(resolveTab('garbage', 'size'), 'size');
  assert.equal(resolveTab(undefined, 'look'), 'look');
  assert.equal(resolveTab(undefined, undefined), 'look');
});

test('lookGlyph: the static map, else the label first letter, else a dot', () => {
  assert.equal(lookGlyph('jarvis', 'JARVIS'), '🌐');
  assert.equal(lookGlyph('glayos', 'GlayOS'), '🤖');
  assert.equal(lookGlyph('ultren', 'Ultren'), '🦾');
  assert.equal(lookGlyph('sarah', 'Sarah'), '👩');
  assert.equal(lookGlyph('adrian', 'Adrian'), '👨');
  assert.equal(lookGlyph('rita', 'Rita X'), '👩‍💼');
  assert.equal(lookGlyph('ken', 'Ken'), 'K');
  assert.equal(lookGlyph('x', ''), '◉');
  assert.equal(lookGlyph('x', null), '◉');
  assert.equal(lookGlyph('x', undefined), '◉');
});

test('lookTip carries the desktop tile wording (name and voice)', () => {
  assert.equal(lookTip('Sarah', true), "I'm Sarah now.");
  assert.equal(lookTip('Sarah', false), "Switch me to Sarah, with Sarah's own voice.");
});

test('showErr reveals the slot with the server message or a fallback', () => {
  const slot = { hidden: true, textContent: '' };
  showErr(slot, new Error('Unknown setting "size".'));
  assert.equal(slot.hidden, false);
  assert.equal(slot.textContent, 'Unknown setting "size".');
  showErr(slot, null);
  assert.equal(slot.textContent, 'The change failed. Try again.');
  showErr(slot, {});
  assert.equal(slot.textContent, 'The change failed. Try again.');
});

// ── Integration: the view's data flow over the fake /api/settings ─────

test('render shows the look grid: every desktop look, the note, the status line', async () => {
  const srv = fakeServer(SETTINGS);
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  assert.equal(
    root.children[0].getAttribute('data-kind'),
    'loading',
    'a loading block shows while the read is in flight',
  );
  await settle();
  assert.equal(srv.calls.length, 1);
  assert.ok(srv.calls[0].url.endsWith('/settings'));
  const tiles = byAttr(root, 'data-look');
  assert.deepEqual(
    tiles.map((t) => t.getAttribute('data-look')),
    ['jarvis', 'glayos', 'ultren', 'sarah', 'adrian', 'rita'],
  );
  const all = textOf(root);
  assert.ok(all.includes('Each look has its own name and voice.'));
  for (const name of ['JARVIS', 'GlayOS', 'Ultren', 'Sarah', 'Adrian', 'Rita X']) {
    assert.ok(all.includes(name), `the tile shows the look name ${name}`);
  }
  assert.ok(all.includes("I'm JARVIS now."), 'the status line carries the selected tip');
  const jarvis = byAttr(root, 'data-look', 'jarvis')[0];
  assert.equal(jarvis.getAttribute('aria-pressed'), 'true');
  assert.equal(jarvis.getAttribute('aria-label'), "I'm JARVIS now.");
  const sarah = byAttr(root, 'data-look', 'sarah')[0];
  assert.equal(sarah.getAttribute('aria-pressed'), 'false');
  assert.equal(sarah.getAttribute('aria-label'), "Switch me to Sarah, with Sarah's own voice.");
  assert.ok(
    tiles.every((t) => (t.getAttribute('style') ?? '').includes('--touch-target')),
    'every tile keeps the 44px touch target',
  );
});

test('a look the desktop adds later renders with a first-letter glyph', async () => {
  const srv = fakeServer({ look: 'ken', looks: [...LOOKS, ['ken', 'Ken']] });
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  const ken = byAttr(root, 'data-look', 'ken')[0];
  assert.ok(ken, 'the extra look renders as a tile');
  assert.equal(ken.getAttribute('aria-pressed'), 'true');
  const glyph = findAll(ken, (n) => n.className.split(/\s+/).includes('tab-glyph'))[0];
  assert.equal(textOf(glyph), 'K');
  assert.ok(textOf(root).includes("I'm Ken now."));
});

test('no looks renders the empty block', async () => {
  const srv = fakeServer({ look: '', looks: [] });
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  const state = byClass(root, 'state')[0];
  assert.equal(state.getAttribute('data-kind'), 'empty');
  assert.ok(textOf(root).includes('No looks'));
});

test('a missing current look still renders the grid with the pick hint', async () => {
  const srv = fakeServer({ looks: LOOKS });
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  assert.equal(byAttr(root, 'data-look').length, 6);
  assert.ok(byAttr(root, 'data-look').every((t) => t.getAttribute('aria-pressed') === 'false'));
  assert.ok(textOf(root).includes('Pick a look.'));
});

test('the tab row switches Look/Size, keeps the picked tab and honours a param', async () => {
  const srv = fakeServer(SETTINGS);
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  assert.equal(byAttr(root, 'id', 'tab-look')[0].getAttribute('aria-selected'), 'true');
  assert.equal(byAttr(root, 'role', 'tabpanel')[0].getAttribute('aria-labelledby'), 'tab-look');
  assert.ok(
    (byAttr(root, 'id', 'tab-size')[0].getAttribute('style') ?? '').includes('--touch-target'),
  );
  await tap(byAttr(root, 'id', 'tab-size')[0]);
  const chips = byAttr(root, 'data-size');
  assert.deepEqual(
    chips.map((c) => c.getAttribute('data-size')),
    ['default', 'small', 'cursor'],
  );
  assert.equal(chips[0].getAttribute('aria-pressed'), 'true');
  assert.equal(chips[0].getAttribute('aria-label'), 'Default. My full size.');
  const all = textOf(root);
  assert.ok(all.includes('How big I am on your screen.'));
  assert.ok(all.includes('My full size.'));
  assert.equal(byAttr(root, 'id', 'tab-size')[0].getAttribute('aria-selected'), 'true');
  assert.equal(byAttr(root, 'role', 'tabpanel')[0].getAttribute('aria-labelledby'), 'tab-size');
  // The picked tab survives a re-render without a param.
  const root2 = await view.render();
  await settle();
  assert.equal(byAttr(root2, 'data-size').length, 3);
  // An explicit param wins over the kept tab.
  const root3 = await view.render('look');
  await settle();
  assert.equal(byAttr(root3, 'data-look').length, 6);
  assert.equal(
    srv.calls.filter((c) => c.method === 'GET').length,
    3,
    'tab switches never re-read; only renders do',
  );
});

test('picking a look writes { look } and re-reads the server truth', async () => {
  const srv = fakeServer(SETTINGS);
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  await tap(byAttr(root, 'data-look', 'sarah')[0]);
  const post = srv.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body, { look: 'sarah' });
  assert.equal(srv.state.look, 'sarah', 'the fake server persisted the pick');
  assert.equal(srv.calls.length, 3, 'write then one re-read');
  assert.equal(byAttr(root, 'data-look', 'sarah')[0].getAttribute('aria-pressed'), 'true');
  assert.equal(byAttr(root, 'data-look', 'jarvis')[0].getAttribute('aria-pressed'), 'false');
  assert.ok(textOf(root).includes("I'm Sarah now."));
});

test('tapping the selected look writes nothing', async () => {
  const srv = fakeServer(SETTINGS);
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  await tap(byAttr(root, 'data-look', 'jarvis')[0]);
  assert.equal(srv.calls.length, 1, 'only the initial read');
  assert.equal(byAttr(root, 'data-look', 'jarvis')[0].getAttribute('aria-pressed'), 'true');
});

test('a failed look write shows the server message inline and re-enables the tile', async () => {
  const srv = fakeServer(SETTINGS, { failPostTimes: 1 });
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  await tap(byAttr(root, 'data-look', 'sarah')[0]);
  const err = byClass(root, 'chat-error')[0];
  assert.equal(err.hidden, false);
  assert.ok(err.textContent.includes('Could not reach the desktop server.'));
  const sarah = byAttr(root, 'data-look', 'sarah')[0];
  assert.equal(sarah.disabled, false, 'the tile is usable again');
  assert.equal(byAttr(root, 'data-look', 'jarvis')[0].getAttribute('aria-pressed'), 'true');
  assert.equal(srv.state.look, 'jarvis', 'nothing changed server-side');
});

test('a size write the server rejects today surfaces the 400 inline', async () => {
  const srv = fakeServer(SETTINGS);
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  await tap(byAttr(root, 'id', 'tab-size')[0]);
  await tap(byAttr(root, 'data-size', 'small')[0]);
  const post = srv.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body, { size: 'small' });
  const err = byClass(root, 'chat-error')[0];
  assert.equal(err.hidden, false);
  assert.ok(err.textContent.includes('Unknown setting "size".'));
  assert.equal(byAttr(root, 'data-size', 'small')[0].disabled, false);
  assert.equal(byAttr(root, 'data-size', 'default')[0].getAttribute('aria-pressed'), 'true');
});

test('a size write the server accepts moves the pick (the intended future shape)', async () => {
  const srv = fakeServer(
    { ...SETTINGS, size: 'default', sizes: FALLBACK_SIZES },
    { sizeWrites: true },
  );
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  await tap(byAttr(root, 'id', 'tab-size')[0]);
  await tap(byAttr(root, 'data-size', 'small')[0]);
  assert.deepEqual(srv.calls.find((c) => c.method === 'POST').body, { size: 'small' });
  assert.equal(srv.state.size, 'small');
  assert.equal(byAttr(root, 'data-size', 'small')[0].getAttribute('aria-pressed'), 'true');
  assert.ok(textOf(root).includes('Half my size, so I take less of your screen.'));
  // Tapping the selected size writes nothing more.
  const before = srv.calls.length;
  await tap(byAttr(root, 'data-size', 'small')[0]);
  assert.equal(srv.calls.length, before);
});

test('a failed initial read shows the error block and its retry re-reads', async () => {
  const srv = fakeServer(SETTINGS, { failGetTimes: 1 });
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  const state = byClass(root, 'state')[0];
  assert.equal(state.getAttribute('data-kind'), 'error');
  assert.ok(textOf(root).includes('Could not reach the desktop server.'));
  await tap(byClass(root, 'state-action')[0]);
  assert.equal(byAttr(root, 'data-look').length, 6, 'the retry rendered the grid');
  assert.equal(srv.calls.filter((c) => c.method === 'GET').length, 2);
});

test('sizes without desktop tips fall back to the label in the status line', async () => {
  const srv = fakeServer({
    look: 'jarvis',
    looks: LOOKS,
    size: 'big',
    sizes: [
      ['big', 'Big'],
      ['huge', 'Huge'],
    ],
  });
  const view = harness(srv.fetchImpl);
  const root = await view.render();
  await settle();
  await tap(byAttr(root, 'id', 'tab-size')[0]);
  const big = byAttr(root, 'data-size', 'big')[0];
  assert.equal(big.getAttribute('aria-pressed'), 'true');
  assert.equal(big.getAttribute('aria-label'), 'Big', 'no tip means the bare label');
  assert.equal(byAttr(root, 'data-size', 'huge')[0].getAttribute('aria-label'), 'Huge');
  assert.ok(textOf(root).includes('Big'), 'the status line shows the size name');
});

test('the module render() singleton reads through global fetch', async () => {
  const srv = fakeServer(SETTINGS);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = srv.fetchImpl;
  try {
    const root = await render();
    await settle();
    assert.ok(srv.calls.some((c) => c.url.endsWith('/settings')));
    assert.equal(byAttr(root, 'data-look', 'jarvis')[0].getAttribute('aria-pressed'), 'true');
    assert.equal(byAttr(root, 'data-look').length, 6);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
