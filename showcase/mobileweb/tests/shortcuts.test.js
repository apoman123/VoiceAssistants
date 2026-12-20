// Tests for views/shortcuts.js — unit (pure helpers, adapter with a fake fetch) and
// integration (the full render with a minimal fake DOM + a fake global fetch), following
// the node --test patterns of the other tests/*.test.js files. No network, no repo deps.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DESKTOP_URL_STORAGE_KEY, TOKEN_STORAGE_KEY } from '../lib/api.js';
import {
  BIND_ROWS,
  copyToClipboard,
  createShortcutsApi,
  parseAccelerator,
  pickApiSource,
  render,
  SHORTCUT_LABELS,
} from '../views/shortcuts.js';

// ── Minimal fake DOM ────────────────────────────────────────────────────────
// Just enough of the DOM for lib/ui.js's el() and the view's handlers: the view is
// exercised for real (branches, handlers, writes); Playwright covers the real browser.

class FakeText {
  constructor(text) {
    this.textContent = String(text);
    this.parent = null;
  }
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = Object.create(null);
    this.listeners = Object.create(null);
    this._text = '';
    this.parent = null;
    this.value = '';
    this.disabled = false;
  }
  get className() {
    return this.attrs.class ?? '';
  }
  set className(v) {
    this.attrs.class = String(v);
  }
  get hidden() {
    return 'hidden' in this.attrs;
  }
  set hidden(v) {
    if (v) this.attrs.hidden = '';
    else delete this.attrs.hidden;
  }
  get textContent() {
    const kids = this.children
      .map((c) => (c.textContent != null ? String(c.textContent) : ''))
      .join('');
    return this._text + kids;
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v);
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    // An input's value attribute seeds its value, like the real DOM's defaultValue.
    if (k === 'value' && this.tagName === 'INPUT') this.value = String(v);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  _adopt(kid) {
    if (kid == null || kid === false) return;
    this.children.push(kid);
    kid.parent = this;
  }
  append(...kids) {
    for (const k of kids) this._adopt(k);
  }
  replaceChildren(...kids) {
    this.children = [];
    this._text = '';
    for (const k of kids.flat()) this._adopt(k);
  }
  replaceWith(other) {
    const p = this.parent;
    if (p == null) return;
    const i = p.children.indexOf(this);
    if (i >= 0) p.children[i] = other;
    other.parent = p;
    this.parent = null;
  }
}

globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => new FakeText(text),
};

/** Fire one event on a node and settle every handler (they are async). */
async function fire(node, type = 'click') {
  const event = { target: node, currentTarget: node, preventDefault() {}, stopPropagation() {} };
  const fns = node.listeners[type] ?? [];
  await Promise.all(fns.map((fn) => fn(event)));
  await settle();
  await settle();
}

/** Let pending microtasks + the view's `void fill()` chains run to completion. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function* walk(node) {
  yield node;
  for (const c of node.children ?? []) {
    if (c instanceof FakeNode) yield* walk(c);
  }
}
function all(root, pred) {
  return [...walk(root)].filter(pred);
}
function byClass(root, cls) {
  return all(root, (n) => n.className.split(/\s+/).includes(cls));
}
function headings(root) {
  return all(root, (n) => n.tagName === 'H2').map((n) => n.textContent);
}
function button(root, text) {
  const matches = all(root, (n) => n.tagName === 'BUTTON' && n.textContent === text);
  assert.ok(matches.length >= 1, `no button with text "${text}"`);
  return matches[0];
}
function buttons(root, text) {
  return all(root, (n) => n.tagName === 'BUTTON' && n.textContent === text);
}
function chip(root, text) {
  const matches = byClass(root, 'filter-chip').filter((n) => n.textContent === text);
  assert.ok(matches.length >= 1, `no filter-chip with text "${text}"`);
  return matches[0];
}
function rowBy(root, attr, value) {
  const matches = all(root, (n) => n.attrs[attr] === value);
  assert.ok(matches.length >= 1, `no [${attr}="${value}"] row`);
  return matches[0];
}
function metaOf(row) {
  return byClass(row, 'row-meta').map((n) => n.textContent);
}

/** Mount a rendered root in a host so replaceWith() (retry, re-render) has a parent. */
async function mountedRender(param = undefined) {
  const host = new FakeNode('div');
  const root = await render(param);
  host.append(root);
  await settle();
  await settle();
  return host;
}

// ── Fake fetch + fixtures ───────────────────────────────────────────────────

function jsonResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

/** Swap globalThis.fetch for the duration of one test; records every call. */
function useGlobalFetch(handler) {
  const calls = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return handler(new URL(url), init ?? {});
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = saved;
    },
  };
}

/** A Windows-style desktop body, like the panel's state message (sidekick.mjs ~:5700). */
function desktopBody(overrides = {}) {
  return {
    os: 'win',
    shortcuts: {
      talk: {
        value: 'control+option',
        pairs: [
          ['control+option', 'Ctrl+Alt'],
          ['control+shift', 'Ctrl+Shift'],
        ],
      },
      keys: [
        { id: 'summon', words: 'Ctrl+Alt+S' },
        { id: 'snap', words: 'Ctrl+Alt+A' },
        { id: 'list', words: 'Ctrl+Alt+L' },
      ],
      highlight: null,
    },
    writeKeys: {
      value: 'control+shift',
      pairs: [
        ['control+shift', 'Ctrl+Shift'],
        ['control+option', 'Ctrl+Alt'],
      ],
    },
    bind: null,
    ...overrides,
  };
}

// ── Unit: parseAccelerator ──────────────────────────────────────────────────

test('parseAccelerator: normalizes the common typed forms to the wire format', () => {
  assert.deepEqual(parseAccelerator('Ctrl+Alt+S'), { accel: 'Control+Alt+KeyS' });
  assert.deepEqual(parseAccelerator('ctrl+alt+s'), { accel: 'Control+Alt+KeyS' });
  assert.deepEqual(parseAccelerator(' Control + Alt + S '), { accel: 'Control+Alt+KeyS' });
  assert.deepEqual(parseAccelerator('Control+Option+KeyS'), { accel: 'Control+Alt+KeyS' });
  assert.deepEqual(parseAccelerator('Shift+Ctrl+A'), { accel: 'Control+Shift+KeyA' });
  assert.deepEqual(parseAccelerator('Win+K'), { accel: 'Command+KeyK' });
});

test('parseAccelerator: accepts symbols, digits, function and named keys', () => {
  assert.deepEqual(parseAccelerator('⌃+⌥+S'), { accel: 'Control+Alt+KeyS' });
  assert.deepEqual(parseAccelerator('⌘+⇧+K'), { accel: 'Shift+Command+KeyK' });
  assert.deepEqual(parseAccelerator('Alt+1'), { accel: 'Alt+Digit1' });
  assert.deepEqual(parseAccelerator('Ctrl+F5'), { accel: 'Control+F5' });
  assert.deepEqual(parseAccelerator('Ctrl+Space'), { accel: 'Control+Space' });
  assert.deepEqual(parseAccelerator('Ctrl+Minus'), { accel: 'Control+Minus' });
  assert.deepEqual(parseAccelerator('Ctrl+BracketLeft'), { accel: 'Control+BracketLeft' });
});

test('parseAccelerator: the desktop display words round-trip', () => {
  // keyWords() renders 'Control+Alt+KeyS' as 'Ctrl+Alt+S' on Windows — typing that back
  // must produce the same wire accelerator.
  for (const [display, wire] of [
    ['Ctrl+Alt+S', 'Control+Alt+KeyS'],
    ['Ctrl+Alt+A', 'Control+Alt+KeyA'],
    ['Ctrl+Shift+L', 'Control+Shift+KeyL'],
  ]) {
    assert.deepEqual(parseAccelerator(display), { accel: wire });
  }
});

test('parseAccelerator: errors mirror the desktop recorder rules', () => {
  assert.deepEqual(parseAccelerator(''), { error: 'Type the new keys, for example Ctrl+Alt+S.' });
  assert.deepEqual(parseAccelerator(null), { error: 'Type the new keys, for example Ctrl+Alt+S.' });
  assert.deepEqual(parseAccelerator(undefined), {
    error: 'Type the new keys, for example Ctrl+Alt+S.',
  });
  assert.deepEqual(parseAccelerator('Ctrl+Alt'), {
    error: 'End with one key, for example the S in Ctrl+Alt+S.',
  });
  assert.deepEqual(parseAccelerator('Ctrl+A+B'), {
    error: 'End with one key, for example the S in Ctrl+Alt+S.',
  });
  assert.deepEqual(parseAccelerator('Shift+S'), {
    error: 'Use at least one of Control, Alt or Command, plus a key.',
  });
  assert.deepEqual(parseAccelerator('Ctrl+Ctrl+A'), { error: 'Control is listed twice.' });
  assert.match(parseAccelerator('Ctrl+Foo').error, /I don't know the key "Foo"/);
});

// ── Unit: constants, pickApiSource, copyToClipboard ────────────────────────

test('SHORTCUT_LABELS and BIND_ROWS mirror the desktop page', () => {
  assert.deepEqual(SHORTCUT_LABELS, {
    summon: 'Show or hide me',
    snap: 'Ask about an area',
    list: 'Your list',
  });
  assert.deepEqual(BIND_ROWS, [
    ['talk', 'Talk to me'],
    ['summon', 'Show or hide me'],
    ['ask', 'Ask me'],
    ['list', 'Your list'],
    ['panel', 'This panel'],
  ]);
});

test('pickApiSource: uses the api.js helpers when they exist, null otherwise', () => {
  const seen = [];
  const fakeClient = {
    shortcuts: () => seen.push('get'),
    setShortcuts: (patch) => seen.push(patch),
  };
  const native = pickApiSource(fakeClient);
  assert.equal(native.via, 'api.js');
  native.get();
  native.set({ talk: 'control+shift' });
  assert.deepEqual(seen, ['get', { talk: 'control+shift' }]);
  assert.equal(pickApiSource(null), null);
  assert.equal(pickApiSource({}), null);
  assert.equal(pickApiSource({ shortcuts: () => {} }), null, 'both helpers are required');
});

test('copyToClipboard: true on success, false when unavailable or denied', async () => {
  let copied = null;
  assert.equal(
    await copyToClipboard('voiceassistants --talk', {
      clipboard: { writeText: async (t) => void (copied = t) },
    }),
    true,
  );
  assert.equal(copied, 'voiceassistants --talk');
  assert.equal(
    await copyToClipboard('x', {
      clipboard: { writeText: async () => Promise.reject(new Error('nope')) },
    }),
    false,
  );
  assert.equal(await copyToClipboard('x', {}), false, 'no clipboard API');
  assert.equal(await copyToClipboard('x', null), false);
  // The node default navigator has no clipboard: the honest false.
  assert.equal(await copyToClipboard('x'), false);
});

// ── Integration: the adapter's data flow (fake fetch, no DOM) ───────────────

test('adapter: GET /api/shortcuts with the bearer token and a pinned base', async () => {
  const body = desktopBody();
  const calls = [];
  const api = createShortcutsApi({
    base: 'http://desktop.local:8742/api/',
    storage: {
      getItem: (k) => (k === TOKEN_STORAGE_KEY ? 'tok123' : null),
      setItem: () => {},
      removeItem: () => {},
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(body);
    },
  });
  assert.equal(api.via, 'adapter');
  assert.deepEqual(await api.get(), body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://desktop.local:8742/api/shortcuts');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok123');
  assert.equal(calls[0].init.headers.Accept, 'application/json');
});

test('adapter: base resolves from the stored desktop URL, then the page origin', async () => {
  const calls = [];
  const stored = createShortcutsApi({
    storage: {
      getItem: (k) => (k === DESKTOP_URL_STORAGE_KEY ? 'http://192.168.1.50:8742' : null),
      setItem: () => {},
      removeItem: () => {},
    },
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse(desktopBody());
    },
  });
  await stored.get();
  assert.equal(calls[0], 'http://192.168.1.50:8742/api/shortcuts');
  // No base, no stored URL: node has no location, so the http://localhost fallback applies.
  const plain = createShortcutsApi({
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse(desktopBody());
    },
  });
  await plain.get();
  assert.equal(calls[1], 'http://localhost/api/shortcuts');
});

test('adapter: POST sends the patch as JSON; no token means no Authorization header', async () => {
  const calls = [];
  const api = createShortcutsApi({
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(desktopBody());
    },
  });
  await api.set({ summon: 'Control+Alt+KeyK' });
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].init.body, JSON.stringify({ summon: 'Control+Alt+KeyK' }));
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

test('adapter: failures normalize to { code, message, status } like lib/api.js', async () => {
  const store = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const conflict = createShortcutsApi({
    storage: store,
    fetchImpl: async () =>
      jsonResponse(
        {
          error: {
            code: 'conflict',
            message: 'That shortcut is already used for something else here.',
          },
        },
        { status: 400 },
      ),
  });
  await assert.rejects(
    () => conflict.set({ summon: 'Control+Alt+KeyS' }),
    (e) => {
      assert.equal(e.code, 'conflict');
      assert.equal(e.status, 400);
      assert.equal(e.message, 'That shortcut is already used for something else here.');
      return true;
    },
  );
  const bare = createShortcutsApi({
    storage: store,
    fetchImpl: async () => jsonResponse({ oops: true }, { status: 503 }),
  });
  await assert.rejects(
    () => bare.get(),
    (e) => e.code === 'http_503' && e.status === 503,
  );
  const net = createShortcutsApi({
    storage: store,
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await assert.rejects(
    () => net.get(),
    (e) => e.code === 'network' && e.status === 0 && /Could not reach/.test(e.message),
  );
  const aborted = createShortcutsApi({
    storage: store,
    fetchImpl: async () => {
      const e = new Error('Request aborted.');
      e.name = 'AbortError';
      throw e;
    },
  });
  await assert.rejects(
    () => aborted.get(),
    (e) => e.code === 'aborted',
  );
  const unreadable = createShortcutsApi({
    storage: store,
    fetchImpl: async () => jsonResponse('<html>'),
  });
  await assert.rejects(
    () => unreadable.get(),
    (e) => e.code === 'bad_response',
  );
  const empty = createShortcutsApi({
    storage: store,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '' }),
  });
  await assert.rejects(
    () => empty.get(),
    (e) => e.code === 'bad_response',
  );
  // A response whose body cannot even be read normalizes to the same bad_response.
  const textFails = createShortcutsApi({
    storage: store,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => Promise.reject(new Error('boom')),
    }),
  });
  await assert.rejects(
    () => textFails.get(),
    (e) => e.code === 'bad_response',
  );
});

test('adapter: the page origin supplies the base when neither base nor stored URL exist', async () => {
  const calls = [];
  const savedLocation = globalThis.location;
  globalThis.location = { origin: 'http://phone.example' };
  try {
    const viaLocation = createShortcutsApi({
      storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      fetchImpl: async (url) => {
        calls.push(url);
        return jsonResponse(desktopBody());
      },
    });
    await viaLocation.get();
    assert.equal(calls[0], 'http://phone.example/api/shortcuts');
    // An explicit origin wins over the page's own location.
    const viaOpts = createShortcutsApi({
      origin: 'http://desktop.example:9000',
      storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      fetchImpl: async (url) => {
        calls.push(url);
        return jsonResponse(desktopBody());
      },
    });
    await viaOpts.get();
    assert.equal(calls[1], 'http://desktop.example:9000/api/shortcuts');
  } finally {
    if (savedLocation === undefined) delete globalThis.location;
    else globalThis.location = savedLocation;
  }
});

// ── Integration: the rendered page (fake DOM + fake global fetch) ───────────

test('render: loading first, then Talk / Type to me / Other keys with current bindings', async () => {
  const fx = useGlobalFetch(async () => jsonResponse(desktopBody()));
  try {
    const root = await render();
    assert.equal(byClass(root, 'spinner').length, 1, 'a loading spinner while fetching');
    await settle();
    await settle();
    assert.deepEqual(headings(root), ['Talk', 'Type to me', 'Other keys']);
    // Talk: the current pair is pressed and its hint shows.
    assert.equal(chip(root, 'Ctrl+Alt').attrs['aria-pressed'], 'true');
    assert.equal(chip(root, 'Ctrl+Shift').attrs['aria-pressed'], 'false');
    const hints = byClass(root, 'row-meta').map((n) => n.textContent);
    assert.ok(hints.some((t) => t.includes('Hold Ctrl+Alt to talk')));
    // Type to me: the tap pair is pressed and Off is offered.
    assert.equal(chip(root, 'Off').textContent, 'Off');
    // Other keys: one row per key with its label and current words.
    assert.equal(button(root, 'Change').textContent, 'Change');
    assert.equal(buttons(root, 'Change').length, 3);
    const summonRow = rowBy(root, 'data-shortcut', 'summon');
    assert.equal(summonRow.textContent.includes('Show or hide me'), true);
    assert.ok(metaOf(summonRow).includes('Ctrl+Alt+S'));
    assert.ok(rowBy(root, 'data-shortcut', 'snap').textContent.includes('Ask about an area'));
    assert.ok(rowBy(root, 'data-shortcut', 'list').textContent.includes('Your list'));
    // The adapted note explains the typed rebind.
    assert.ok(root.textContent.includes('A phone cannot record a global keypress'));
  } finally {
    fx.restore();
  }
});

test('render: the type-to-me hint and the talk hint follow the current pick', async () => {
  const fx = useGlobalFetch(async () => jsonResponse(desktopBody()));
  try {
    const root = await mountedRender();
    const writePressed = all(
      root,
      (n) => n.tagName === 'BUTTON' && n.attrs['aria-pressed'] === 'true',
    );
    const hints = byClass(root, 'row-meta').map((n) => n.textContent);
    assert.ok(hints.some((t) => t.includes('Tap Ctrl+Shift together, anywhere, to type to me.')));
    assert.ok(hints.some((t) => t.includes('Hold Ctrl+Alt to talk')));
    assert.equal(writePressed.length, 2, 'talk pair + write pair are pressed');
  } finally {
    fx.restore();
  }
});

test('render: fetch failure shows errorBlock and its retry re-renders', async () => {
  let fail = true;
  const fx = useGlobalFetch(async () => {
    if (fail) {
      const e = new Error('Could not reach the desktop server.');
      e.code = 'network';
      e.status = 0;
      throw e;
    }
    return jsonResponse(desktopBody());
  });
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    assert.equal(byClass(host, 'state')[0].attrs['data-kind'], 'error');
    assert.ok(host.textContent.includes('Could not reach the desktop server'));
    fail = false;
    await fire(button(host, 'Try again'));
    assert.deepEqual(headings(host), ['Talk', 'Type to me', 'Other keys']);
  } finally {
    fx.restore();
  }
});

test('render: a 401 reads as pairing required', async () => {
  const fx = useGlobalFetch(async () =>
    jsonResponse({ error: { code: 'unauthorized', message: 'bad token' } }, { status: 401 }),
  );
  try {
    const root = await mountedRender();
    assert.ok(root.textContent.includes('Pairing required'));
  } finally {
    fx.restore();
  }
});

test('render: picking a talk pair writes { talk: id } and re-renders from the server', async () => {
  const body = desktopBody();
  const fx = useGlobalFetch(async (url, init) => {
    if (init.method === 'POST') {
      const patch = JSON.parse(init.body);
      assert.deepEqual(patch, { talk: 'control+shift' });
      body.shortcuts.talk.value = 'control+shift';
      return jsonResponse(body);
    }
    return jsonResponse(body);
  });
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    await fire(chip(host, 'Ctrl+Shift'));
    assert.equal(fx.calls.filter((c) => c.init.method === 'POST').length, 1);
    const talkChips = buttons(host, 'Ctrl+Shift');
    assert.equal(talkChips[0].attrs['aria-pressed'], 'true', 'the new pick is pressed');
    assert.ok(host.textContent.includes('Hold Ctrl+Shift to talk'));
  } finally {
    fx.restore();
  }
});

test('render: tapping the current pick writes nothing', async () => {
  const fx = useGlobalFetch(async () => jsonResponse(desktopBody()));
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    const before = fx.calls.length;
    await fire(chip(host, 'Ctrl+Alt')); // the current talk pair
    assert.equal(fx.calls.length, before, 'no write for the current pick');
  } finally {
    fx.restore();
  }
});

test('render: a refused chip write shows the server message inline and re-enables', async () => {
  const fx = useGlobalFetch(async (url, init) => {
    if (init.method === 'POST') {
      return jsonResponse(
        { error: { code: 'invalid', message: 'Pick two different modifier keys.' } },
        { status: 400 },
      );
    }
    return jsonResponse(desktopBody());
  });
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    const c = chip(host, 'Ctrl+Shift');
    await fire(c);
    const errs = byClass(host, 'chat-error').filter((n) => !n.hidden);
    assert.equal(errs.length, 1);
    assert.equal(errs[0].textContent, 'Pick two different modifier keys.');
    assert.equal(c.disabled, false, 'the chip is usable again');
  } finally {
    fx.restore();
  }
});

test('render: picking Off for the tap writes { write: "off" } and shows the off hint', async () => {
  const body = desktopBody();
  const fx = useGlobalFetch(async (url, init) => {
    if (init.method === 'POST') {
      assert.deepEqual(JSON.parse(init.body), { write: 'off' });
      body.writeKeys.value = 'off';
      return jsonResponse(body);
    }
    return jsonResponse(body);
  });
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    await fire(chip(host, 'Off'));
    assert.ok(host.textContent.includes('No tap opens the text box'));
  } finally {
    fx.restore();
  }
});

test('render: the Highlight section shows only when the desktop offers it', async () => {
  const fx = useGlobalFetch(async () =>
    jsonResponse(
      desktopBody({
        writeKeys: null,
        shortcuts: {
          talk: null,
          keys: [],
          highlight: {
            value: 'control+command',
            words: 'Ctrl+Win',
            note: 'Hold Ctrl+Win and circle part of the screen.',
          },
        },
      }),
    ),
  );
  try {
    const root = await mountedRender();
    assert.deepEqual(headings(root), ['Highlight']);
    assert.ok(root.textContent.includes('Ctrl+Win'));
    assert.ok(root.textContent.includes('Hold Ctrl+Win and circle part of the screen.'));
  } finally {
    fx.restore();
  }
});

test('render: highlight off shows "Off" and no note', async () => {
  const fx = useGlobalFetch(async () =>
    jsonResponse(
      desktopBody({
        shortcuts: { talk: null, keys: [], highlight: { value: null, words: null, note: null } },
      }),
    ),
  );
  try {
    const root = await mountedRender();
    assert.ok(root.textContent.includes('Off'));
    assert.equal(
      byClass(root, 'row-meta').filter((n) => n.textContent.includes('taken')).length,
      0,
    );
  } finally {
    fx.restore();
  }
});

test('render: missing sections are skipped (no voice, no tap list, no keys)', async () => {
  const fx = useGlobalFetch(async () =>
    jsonResponse(desktopBody({ shortcuts: { talk: null, keys: [] }, writeKeys: null })),
  );
  try {
    const root = await mountedRender();
    assert.deepEqual(headings(root), [], 'an empty shortcuts object renders no sections');
    assert.ok(!root.textContent.includes('Talk'));
  } finally {
    fx.restore();
  }
});

test('render: a body without shortcuts (and without bind) is the no-shortcuts note', async () => {
  const fx = useGlobalFetch(async () =>
    jsonResponse({ os: 'win', shortcuts: null, writeKeys: null, bind: null }),
  );
  try {
    const root = await mountedRender();
    assert.deepEqual(headings(root), ['Shortcuts']);
    assert.ok(
      root.textContent.includes('This computer doesn’t allow shortcuts that work from anywhere.'),
    );
  } finally {
    fx.restore();
  }
});

test('render: a non-object body reads as the no-shortcuts note', async () => {
  const fx = useGlobalFetch(async () => jsonResponse('"garbage"'));
  try {
    const root = await mountedRender();
    assert.ok(root.textContent.includes('This computer doesn’t allow shortcuts'));
  } finally {
    fx.restore();
  }
});

test('render: unknown key ids fall back to the id; missing words render empty', async () => {
  const fx = useGlobalFetch(async () =>
    jsonResponse(
      desktopBody({
        shortcuts: {
          talk: null,
          highlight: null,
          keys: [{ id: 'panel', words: 'Ctrl+Alt+P' }, { id: 'list' }],
        },
      }),
    ),
  );
  try {
    const root = await mountedRender();
    assert.equal(rowBy(root, 'data-shortcut', 'panel').textContent.includes('panel'), true);
    assert.equal(byClass(rowBy(root, 'data-shortcut', 'list'), 'row-meta')[0].textContent, '');
  } finally {
    fx.restore();
  }
});

test('render: a talk value outside the pairs shows no hint; a key without words prefills empty', async () => {
  const fx = useGlobalFetch(async () =>
    jsonResponse(
      desktopBody({
        writeKeys: null,
        shortcuts: {
          talk: { value: 'option+command', pairs: [['control+option', 'Ctrl+Alt']] },
          keys: [{ id: 'summon' }],
        },
      }),
    ),
  );
  try {
    const root = await mountedRender();
    const hints = byClass(root, 'row-meta').map((n) => n.textContent);
    assert.ok(
      !hints.some((t) => t.includes('Hold Ctrl+Alt to talk')),
      'no per-pick hint for a value the pairs do not list',
    );
    await fire(button(root, 'Change'));
    const input = all(rowBy(root, 'data-rebind', 'summon'), (n) => n.tagName === 'INPUT')[0];
    assert.equal(input.value, '', 'missing words prefill the input empty');
  } finally {
    fx.restore();
  }
});

// ── Integration: the Wayland branch ─────────────────────────────────────────

test('render: Wayland lists the commands to copy, filtered to what the desktop has', async () => {
  const fx = useGlobalFetch(async () =>
    jsonResponse({
      os: 'linux',
      shortcuts: null,
      writeKeys: null,
      bind: { summon: 'voiceassistants --summon', talk: 'voiceassistants --talk' },
    }),
  );
  try {
    const root = await mountedRender();
    assert.deepEqual(headings(root), ['Shortcuts']);
    assert.ok(root.textContent.includes('Add these as custom shortcuts in your keyboard settings'));
    assert.equal(
      all(root, (n) => n.attrs['data-bind'] !== undefined).length,
      2,
      'ask/list/panel are absent',
    );
    assert.ok(root.textContent.includes('voiceassistants --summon'));
    // The command stays hidden until copying fails (desktop precedent).
    assert.equal(rowBy(root, 'data-bind-cmd', 'summon').hidden, true);
  } finally {
    fx.restore();
  }
});

test('render: Wayland copy success announces it; failure reveals the command', async () => {
  const wayland = {
    os: 'linux',
    shortcuts: null,
    writeKeys: null,
    bind: Object.fromEntries(BIND_ROWS.map(([k]) => [k, `voiceassistants --${k}`])),
  };
  // Success: the page has the async clipboard API.
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const fx = useGlobalFetch(async () => jsonResponse(wayland));
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: async () => {} } },
      configurable: true,
    });
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    await fire(button(host, 'Copy'));
    const status = rowBy(host, 'data-bind-status', 'talk');
    assert.ok(status.textContent.includes('Copied. Paste it into a new custom shortcut.'));
    assert.equal(rowBy(host, 'data-bind-cmd', 'talk').hidden, true);
  } finally {
    Object.defineProperty(globalThis, 'navigator', savedNav);
    fx.restore();
  }
  // Failure: node's navigator has no clipboard, so the command shows for a manual copy.
  const fx2 = useGlobalFetch(async () => jsonResponse(wayland));
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    await fire(button(host, 'Copy'));
    assert.ok(host.textContent.includes('Copy failed — select the command below.'));
    assert.equal(rowBy(host, 'data-bind-cmd', 'talk').hidden, false);
    assert.equal(rowBy(host, 'data-bind-cmd', 'talk').textContent, 'voiceassistants --talk');
  } finally {
    fx2.restore();
  }
});

// ── Integration: the rebind (Change) flow ───────────────────────────────────

test('render: Change opens the typed form prefilled with the current keys; Cancel closes it', async () => {
  const fx = useGlobalFetch(async () => jsonResponse(desktopBody()));
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    await fire(button(host, 'Change')); // the summon row's Change (first row order)
    const form = rowBy(host, 'data-rebind', 'summon');
    const input = all(form, (n) => n.tagName === 'INPUT')[0];
    assert.equal(input.value, 'Ctrl+Alt+S', 'prefilled with the current keys');
    assert.ok(host.textContent.includes('Type the new keys with + between them'));
    const before = fx.calls.length;
    await fire(button(host, 'Cancel'));
    assert.equal(all(host, (n) => n.attrs['data-rebind'] !== undefined).length, 0);
    assert.equal(buttons(host, 'Change').length, 3, 'the rows are back');
    assert.equal(fx.calls.length, before, 'cancel is purely local');
  } finally {
    fx.restore();
  }
});

test('render: saving a bad combo shows the parse error inline without writing', async () => {
  const fx = useGlobalFetch(async () => jsonResponse(desktopBody()));
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    await fire(button(host, 'Change'));
    const form = rowBy(host, 'data-rebind', 'summon');
    all(form, (n) => n.tagName === 'INPUT')[0].value = 'Shift+S';
    const before = fx.calls.length;
    await fire(button(host, 'Save'));
    const errs = byClass(form, 'chat-error').filter((n) => !n.hidden);
    assert.equal(errs.length, 1);
    assert.equal(errs[0].textContent, 'Use at least one of Control, Alt or Command, plus a key.');
    assert.equal(fx.calls.length, before, 'nothing was written');
    assert.equal(
      all(host, (n) => n.attrs['data-rebind'] !== undefined).length,
      1,
      'the form stays open',
    );
  } finally {
    fx.restore();
  }
});

test('render: saving a good combo writes the wire accelerator and re-renders the row', async () => {
  const body = desktopBody();
  const fx = useGlobalFetch(async (url, init) => {
    if (init.method === 'POST') {
      assert.deepEqual(JSON.parse(init.body), { summon: 'Control+Alt+KeyK' });
      body.shortcuts.keys[0].words = 'Ctrl+Alt+K';
      return jsonResponse(body);
    }
    return jsonResponse(body);
  });
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    await fire(button(host, 'Change'));
    const form = rowBy(host, 'data-rebind', 'summon');
    all(form, (n) => n.tagName === 'INPUT')[0].value = 'ctrl+alt+k';
    await fire(button(host, 'Save'));
    assert.equal(
      all(host, (n) => n.attrs['data-rebind'] !== undefined).length,
      0,
      'the form closed',
    );
    assert.ok(metaOf(rowBy(host, 'data-shortcut', 'summon')).includes('Ctrl+Alt+K'));
  } finally {
    fx.restore();
  }
});

test('render: a refused save (400) shows the server message and keeps the form', async () => {
  const fx = useGlobalFetch(async (url, init) => {
    if (init.method === 'POST') {
      return jsonResponse(
        {
          error: {
            code: 'conflict',
            message: 'That shortcut is already used for something else here.',
          },
        },
        { status: 400 },
      );
    }
    return jsonResponse(desktopBody());
  });
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    await fire(button(host, 'Change'));
    const form = rowBy(host, 'data-rebind', 'summon');
    const input = all(form, (n) => n.tagName === 'INPUT')[0];
    input.value = 'Ctrl+Alt+S'; // already the summon key... the server says conflict anyway
    await fire(button(host, 'Save'));
    const errs = byClass(form, 'chat-error').filter((n) => !n.hidden);
    assert.equal(errs[0].textContent, 'That shortcut is already used for something else here.');
    assert.equal(input.disabled, false, 'the form is usable again');
    assert.equal(all(host, (n) => n.attrs['data-rebind'] !== undefined).length, 1);
  } finally {
    fx.restore();
  }
});

test('render: a fresh render always starts with every form closed', async () => {
  const fx = useGlobalFetch(async () => jsonResponse(desktopBody()));
  try {
    const host = new FakeNode('div');
    host.append(await render());
    await settle();
    await settle();
    await fire(button(host, 'Change'));
    assert.equal(all(host, (n) => n.attrs['data-rebind'] !== undefined).length, 1);
    const host2 = new FakeNode('div');
    host2.append(await render());
    await settle();
    await settle();
    assert.equal(all(host2, (n) => n.attrs['data-rebind'] !== undefined).length, 0);
  } finally {
    fx.restore();
  }
});
