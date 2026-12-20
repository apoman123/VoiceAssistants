// Tests for views/listening.js — the mobile Listening page (Talking/Hands-free tabs).
//
// Two layers, both offline:
//   1. PURE unit tests of the exported logic (parseTabParam, normalizeVoice,
//      voiceHint, needs, micOptions) — no DOM, no fetch.
//   2. Integration tests of render(): a minimal DOM shim stands in for the
//      document (the view builds everything through lib/ui.js el()), and a fake
//      /api/settings server (fetch stub) serves a mutable voice state — writes
//      apply like the LAN allowlist does, so refetch assertions are real data flow.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_TAB,
  TABS,
  micOptions,
  needs,
  normalizeVoice,
  parseTabParam,
  render,
  voiceHint,
} from '../views/listening.js';

// ── Minimal DOM shim ─────────────────────────────────────────────────────────
// Enough of the document/element surface for lib/ui.js el() and this view:
// createElement, textContent, className, setAttribute, listeners,
// append/replaceChildren, and a replaceWith hook the tests assert on. Property
// reflection mirrors the real DOM for the three properties the view sets.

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
/** The row-meta text inside a row node (or null). */
function metaOf(row) {
  return byClass(row, 'row-meta')[0]?.textContent ?? null;
}
/** Every visible inline error slot's text (the view reveals them on failure). */
function visibleErrors(root) {
  return byClass(root, 'chat-error')
    .filter((n) => n.hidden === false)
    .map((n) => n.textContent);
}

/** Let the promise-only chains (render's void fill(), handlers) drain. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// ── Fake /api/settings server ────────────────────────────────────────────────

/** The rich desktop voice state the fake serves (mirrors sidekick readSettings). */
const RICH_VOICE = {
  on: true,
  keys: 'Ctrl+Alt',
  mac: true,
  mute: true,
  wake: true,
  wakeWord: false,
  wakeName: 'Jarvis',
  autoListen: true,
  listenEvery: false,
  listenSecs: 8,
  listenChoices: [3, 5, 8, 10, 15],
  snoozeListen: false,
  mic: '',
  mics: [
    { id: 'default', name: 'Default' },
    { id: 'snowball', name: '麦克风 (Blue Snowball)' },
  ],
  micAuto: '麦克风 (Blue Snowball)',
  download: null,
};

/** Merge overrides over the rich voice state. */
const v = (over = {}) => ({ ...RICH_VOICE, ...over });

/** The LAN write allowlist (lan.mjs SETTINGS_VALIDATORS) as key names. */
const WRITABLE = new Set([
  'voice',
  'autoListen',
  'listenEvery',
  'listenSecs',
  'snoozeListen',
  'wakeWord',
  'wakeName',
  'mic',
]);

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});

/**
 * A fake fetch over a mutable GET/POST /api/settings pair: POSTs validate keys
 * against the allowlist (unknown key -> 400 like the real server), apply to the
 * state, and the next GET reflects them. failGets/failPosts force failures.
 */
function createServer(body) {
  const state = { body: body ?? { voice: v() } };
  const server = {
    state,
    calls: [],
    failGets: null,
    failPosts: null,
    fetch: async (url, init = {}) => {
      const method = init.method ?? 'GET';
      const u = new URL(url);
      if (!u.pathname.endsWith('/api/settings')) {
        return jsonResponse(404, { error: { code: 'not_found' } });
      }
      if (method === 'GET') {
        server.calls.push({ method, url: u.pathname });
        if (server.failGets === 'network') throw new Error('boom');
        if (server.failGets === 'badjson') {
          return { ok: true, status: 200, text: async () => 'not json' };
        }
        if (server.failGets != null) {
          return jsonResponse(server.failGets.status, {
            error: { code: server.failGets.code, message: server.failGets.message },
          });
        }
        return jsonResponse(200, state.body);
      }
      const patch = JSON.parse(init.body ?? '{}');
      server.calls.push({ method, url: u.pathname, patch });
      if (server.failPosts != null) {
        return jsonResponse(server.failPosts.status, {
          error: { code: server.failPosts.code, message: server.failPosts.message },
        });
      }
      const voice = state.body?.voice;
      if (voice != null && typeof voice === 'object') {
        for (const key of Object.keys(patch)) {
          if (!WRITABLE.has(key)) {
            return jsonResponse(400, {
              error: { code: 'bad_request', message: `Unknown setting "${key}".` },
            });
          }
        }
        if (patch.voice != null) voice.on = patch.voice;
        if (patch.autoListen != null) voice.autoListen = patch.autoListen;
        if (patch.listenEvery != null) voice.listenEvery = patch.listenEvery;
        if (patch.listenSecs != null) voice.listenSecs = patch.listenSecs;
        if (patch.snoozeListen != null) voice.snoozeListen = patch.snoozeListen;
        if (patch.wakeWord != null) voice.wakeWord = patch.wakeWord;
        if (patch.wakeName != null) voice.wakeName = patch.wakeName;
        if (patch.mic != null) voice.mic = patch.mic;
      }
      return jsonResponse(200, { ok: true });
    },
  };
  return server;
}

/**
 * Mount the view against a fresh fake server: stubs globalThis.fetch, calls
 * render(param), settles, and returns { root, server }.
 */
async function mount(body, { param = 'talking', failGets = null, failPosts = null } = {}) {
  const server = createServer(body);
  server.failGets = failGets;
  server.failPosts = failPosts;
  globalThis.fetch = server.fetch;
  const root = await render(param);
  await settle();
  return { root, server };
}

// ── 1. Pure logic ────────────────────────────────────────────────────────────

describe('pure logic', () => {
  test('TABS/DEFAULT_TAB mirror the desktop tabs', () => {
    assert.deepEqual(TABS, [
      ['talking', 'Talking'],
      ['handsfree', 'Hands-free'],
    ]);
    assert.equal(DEFAULT_TAB, 'talking');
  });

  test('parseTabParam accepts the two tab ids case-insensitively', () => {
    assert.equal(parseTabParam('talking'), 'talking');
    assert.equal(parseTabParam('handsfree'), 'handsfree');
    assert.equal(parseTabParam('HANDS-FREE'), null);
  });

  test('parseTabParam maps anything else to null', () => {
    assert.equal(parseTabParam(undefined), null);
    assert.equal(parseTabParam(null), null);
    assert.equal(parseTabParam(''), null);
    assert.equal(parseTabParam('bogus'), null);
  });

  test('normalizeVoice keeps null/non-object voice as null', () => {
    assert.equal(normalizeVoice(null), null);
    assert.equal(normalizeVoice(undefined), null);
    assert.equal(normalizeVoice('voice'), null);
    assert.equal(normalizeVoice([]), null);
    assert.equal(normalizeVoice(42), null);
  });

  test('normalizeVoice coerces the rich voice state field by field', () => {
    const n = normalizeVoice(v());
    assert.equal(n.on, true);
    assert.equal(n.keys, 'Ctrl+Alt');
    assert.equal(n.mac, true);
    assert.equal(n.mute, true);
    assert.equal(n.wake, true);
    assert.equal(n.wakeWord, false);
    assert.equal(n.wakeName, 'Jarvis');
    assert.equal(n.autoListen, true);
    assert.equal(n.listenSecs, 8);
    assert.deepEqual(n.listenChoices, [3, 5, 8, 10, 15]);
    assert.equal(n.snoozeListen, false);
    assert.equal(n.mic, '');
    assert.equal(n.micAuto, '麦克风 (Blue Snowball)');
    assert.deepEqual(n.mics, [
      { id: 'default', name: 'Default' },
      { id: 'snowball', name: '麦克风 (Blue Snowball)' },
    ]);
    assert.equal(n.download, null);
  });

  test('normalizeVoice defaults every missing field defensively', () => {
    const n = normalizeVoice({});
    assert.equal(n.on, false);
    assert.equal(n.keys, null); // '' is not a binding
    assert.equal(n.mac, false);
    assert.equal(n.mute, false);
    assert.equal(n.wake, false);
    assert.equal(n.wakeName, '');
    assert.equal(n.autoListen, false);
    assert.equal(n.listenEvery, false);
    assert.equal(n.listenSecs, null); // 8.5 is not a whole number
    assert.deepEqual(n.listenChoices, []);
    assert.equal(n.snoozeListen, false);
    assert.equal(n.mic, '');
    assert.deepEqual(n.mics, []);
    assert.equal(n.micAuto, '');
    assert.equal(n.download, null);
  });

  test('normalizeVoice drops junk from mics, listenChoices and download', () => {
    const n = normalizeVoice({
      mics: [
        'plain-string-mic',
        { id: 'no-name' },
        { id: 'real', name: 'Real mic' },
        null,
        42,
        { id: 7 },
      ],
      listenChoices: [3, '5', 8.5, 10, null],
      download: ['array', 'not', 'object'],
      keys: '',
    });
    assert.deepEqual(n.mics, [
      { id: 'plain-string-mic', name: 'plain-string-mic' },
      { id: 'no-name', name: 'no-name' },
      { id: 'real', name: 'Real mic' },
    ]);
    assert.deepEqual(n.listenChoices, [3, 10]);
    assert.equal(n.download, null);
    assert.equal(n.keys, null, 'an empty binding is no binding');
  });

  test('normalizeVoice falls back to the id for a mic without a string name', () => {
    const n = normalizeVoice({ mics: [{ id: 'num-name', name: 42 }] });
    assert.deepEqual(n.mics, [{ id: 'num-name', name: 'num-name' }]);
  });

  test('voiceHint follows the desktop chain: download, then keys, then fallback', () => {
    const base = { on: true, keys: 'Ctrl+Alt', download: null };
    assert.equal(voiceHint(base), 'Hold Ctrl+Alt to talk');
    assert.equal(voiceHint({ ...base, keys: null }), 'Press your talk shortcut to talk');
    assert.equal(
      voiceHint({ ...base, download: { status: 'downloading', pct: 42 } }),
      'Downloading the voice model… 42%',
    );
    assert.equal(
      voiceHint({ ...base, download: { status: 'downloading' } }),
      'Downloading the voice model… 0%',
    );
    assert.equal(voiceHint({ ...base, download: { status: 'error' } }), 'The download failed');
    assert.equal(
      voiceHint({ ...base, download: { status: 'pending', size: '1.2 GB' } }),
      'Needs a 1.2 GB download',
    );
    // A download without a usable size falls through to the keys chain.
    assert.equal(voiceHint({ ...base, download: { status: 'pending' } }), 'Hold Ctrl+Alt to talk');
    assert.equal(
      voiceHint({ ...base, download: { status: 'pending', size: '' } }),
      'Hold Ctrl+Alt to talk',
    );
  });

  test('needs() swaps in the off-master line', () => {
    assert.equal(needs({ on: true }, 'Mic opens.'), 'Mic opens.');
    assert.equal(needs({ on: false }, 'Mic opens.'), 'Needs Voice control on');
  });

  test('micOptions lists Automatic first, then the mics, with selection flags', () => {
    const opts = micOptions(normalizeVoice(v({ mic: 'snowball' })));
    assert.deepEqual(
      opts.map((o) => o.label),
      ['Automatic (麦克风 (Blue Snowball))', 'Default', '麦克风 (Blue Snowball)'],
    );
    assert.deepEqual(
      opts.map((o) => o.selected),
      [false, false, true],
    );
  });

  test('micOptions labels bare Automatic when the desktop names no mic', () => {
    const opts = micOptions(normalizeVoice(v({ micAuto: '', mic: '' })));
    assert.equal(opts[0].label, 'Automatic');
    assert.equal(opts[0].selected, true);
  });

  test('micOptions adds the unplugged-pick row for a mic no longer listed', () => {
    const opts = micOptions(normalizeVoice(v({ mic: 'gone' })));
    const last = opts[opts.length - 1];
    assert.deepEqual(last, {
      value: 'gone',
      label: 'Picked mic (unplugged, using automatic)',
      selected: true,
    });
  });
});

// ── 2. Integration: render() against the fake server ─────────────────────────

describe('render: loading and error states', () => {
  test('shows the loading block until the fetch settles', async () => {
    const server = createServer();
    globalThis.fetch = server.fetch;
    const root = await render('talking');
    const loading = byClass(root, 'state')[0];
    assert.equal(loading?.attributes['data-kind'], 'loading');
    await settle();
    assert.ok(byK(root, 'voice'), 'the ready page replaces the loading block');
  });

  test('a failed read shows the server message with a working retry', async () => {
    const { root, server } = await mount(null, {
      failGets: { status: 500, code: 'internal', message: 'Settings read failed.' },
    });
    const title = byClass(root, 'state-title')[0];
    assert.equal(title.textContent, 'Something went wrong');
    assert.equal(byClass(root, 'state-message')[0].textContent, 'Settings read failed.');
    // Retry clears the failure and swaps the root for the fresh page.
    server.failGets = null;
    const retry = byClass(root, 'state-action')[0];
    await fire(retry, 'click');
    await settle();
    assert.ok(root.replacedWith, 'retry replaced the root');
    assert.ok(byK(root.replacedWith, 'voice'), 'the fresh page is ready');
  });

  test('an unreachable desktop reads as the network message', async () => {
    const { root } = await mount(null, { failGets: 'network' });
    assert.equal(
      byClass(root, 'state-message')[0].textContent,
      'Could not reach the desktop server. Check that you are on the same network, then try again.',
    );
  });

  test('a 401 reads as pairing required', async () => {
    const { root } = await mount(null, {
      failGets: { status: 401, code: 'unauthorized', message: 'bad token' },
    });
    assert.equal(byClass(root, 'state-title')[0].textContent, 'Pairing required');
  });

  test('an unreadable 2xx body reads as bad_response', async () => {
    const { root } = await mount(null, { failGets: 'badjson' });
    assert.equal(
      byClass(root, 'state-message')[0].textContent,
      'Server returned an unreadable response.',
    );
  });
});

describe('render: the Talking tab', () => {
  test('renders heading, tabs, the voice row with the keys hint, mic select and note', async () => {
    const { root } = await mount();
    assert.equal(byClass(root, 'view-heading')[0].textContent, 'Listening');
    const tabs = all(root, (n) => n.attributes.role === 'tab');
    assert.deepEqual(
      tabs.map((t) => t.textContent),
      ['Talking', 'Hands-free'],
    );
    assert.equal(tabs[0].attributes['aria-selected'], 'true');
    assert.equal(tabs[1].attributes['aria-selected'], 'false');

    const row = byK(root, 'voice');
    assert.equal(row.attributes['aria-checked'], 'true');
    assert.equal(row.attributes.role, 'switch');
    assert.ok(row.className.split(/\s+/).includes('row'), 'the whole row is the tap target');
    assert.equal(metaOf(row), 'Hold Ctrl+Alt to talk');
    assert.ok(byClass(row, 'switch-toggle')[0].className.includes('on'));

    const note = byK(root, 'hotkey-note');
    assert.match(note.textContent, /hold Ctrl\+Alt to talk/);
    assert.match(note.textContent, /captured on the computer/i);
  });

  test('the mic select lists Automatic (named) plus every mic', async () => {
    const { root } = await mount();
    const select = byK(root, 'mic');
    const options = all(select, (n) => n.tagName === 'option');
    assert.deepEqual(
      options.map((o) => o.textContent),
      ['Automatic (麦克风 (Blue Snowball))', 'Default', '麦克风 (Blue Snowball)'],
    );
    assert.equal(options[0].attributes.selected, '', 'automatic is selected (mic "")');
    assert.equal(select.attributes['data-k'], 'mic');
  });

  test('changing the mic writes it and the refetch marks the new pick', async () => {
    const { root, server } = await mount();
    const select = byK(root, 'mic');
    select.value = 'default';
    await fire(select, 'change');
    await settle();
    assert.deepEqual(server.calls.find((c) => c.method === 'POST').patch, { mic: 'default' });
    const fresh = root.replacedWith;
    const options = all(byK(fresh, 'mic'), (n) => n.tagName === 'option');
    assert.equal(options[1].attributes.selected, '', 'Default is now selected');
    assert.equal(server.state.body.voice.mic, 'default');
  });

  test('a failed mic write shows the server message inline and re-enables', async () => {
    const { root } = await mount(null, {
      failPosts: { status: 400, code: 'bad_request', message: '"mic" must be a microphone id.' },
    });
    const select = byK(root, 'mic');
    select.value = 'default';
    await fire(select, 'change');
    await settle();
    assert.deepEqual(visibleErrors(root), ['"mic" must be a microphone id.']);
    assert.equal(select.disabled, false);
    assert.equal(root.replacedWith, undefined, 'no refetch on failure');
  });

  test('no mics means no select row', async () => {
    const { root } = await mount({ voice: v({ mics: [] }) });
    assert.equal(byK(root, 'mic'), null);
  });

  test('the Mac mute row shows read-only state on a Mac, never elsewhere', async () => {
    const on = await mount({ voice: v({ mac: true, mute: true }) });
    const row = byK(on.root, 'mutetalk');
    assert.ok(row);
    assert.match(metaOf(row), /Set on the computer — currently on\./);
    const off = await mount({ voice: v({ mac: true, mute: false }) });
    assert.match(metaOf(byK(off.root, 'mutetalk')), /currently off\./);
    const noMac = await mount({ voice: v({ mac: false }) });
    assert.equal(byK(noMac.root, 'mutetalk'), null);
  });

  test('the download row appears only with a reported download (status + chip)', async () => {
    const err = await mount({ voice: v({ download: { status: 'error' } }) });
    assert.equal(
      metaOf(byK(err.root, 'voicedl')),
      'The download failed — start it on the computer.',
    );
    let chip = byClass(byK(err.root, 'voicedl'), 'chip')[0];
    assert.equal(chip.textContent, 'Failed');
    assert.equal(chip.attributes['data-tone'], 'red');
    assert.equal(metaOf(byK(err.root, 'voice')), 'The download failed');

    const dl = await mount({ voice: v({ download: { status: 'downloading' } }) });
    chip = byClass(byK(dl.root, 'voicedl'), 'chip')[0];
    assert.equal(chip.textContent, '…', 'a pct-less download chips as …');
    assert.equal(metaOf(byK(dl.root, 'voice')), 'Downloading the voice model… 0%');

    const dl42 = await mount({ voice: v({ download: { status: 'downloading', pct: 42 } }) });
    chip = byClass(byK(dl42.root, 'voicedl'), 'chip')[0];
    assert.equal(chip.textContent, '42%');
    assert.equal(chip.attributes['data-tone'], 'accent');
    assert.equal(metaOf(byK(dl42.root, 'voice')), 'Downloading the voice model… 42%');

    const pend = await mount({ voice: v({ download: { status: 'pending' } }) });
    chip = byClass(byK(pend.root, 'voicedl'), 'chip')[0];
    assert.equal(chip.textContent, 'Needed', 'a size-less download chips as Needed');
    assert.equal(metaOf(byK(pend.root, 'voicedl')), 'Start the download on the computer.');

    const pendEmpty = await mount({ voice: v({ download: { status: 'pending', size: '' } }) });
    chip = byClass(byK(pendEmpty.root, 'voicedl'), 'chip')[0];
    assert.equal(chip.textContent, 'Needed', 'an empty size chips as Needed');

    const sized = await mount({ voice: v({ download: { status: 'pending', size: '1.2 GB' } }) });
    chip = byClass(byK(sized.root, 'voicedl'), 'chip')[0];
    assert.equal(chip.textContent, '1.2 GB');
    assert.equal(chip.attributes['data-tone'], 'yellow');

    const none = await mount();
    assert.equal(byK(none.root, 'voicedl'), null);
  });

  test('the Voice control toggle writes the flip and the refetch reflects it', async () => {
    const { root, server } = await mount();
    const row = byK(root, 'voice');
    await fire(row, 'click');
    await settle();
    assert.deepEqual(server.calls.find((c) => c.method === 'POST').patch, { voice: false });
    assert.equal(server.state.body.voice.on, false);
    const fresh = root.replacedWith;
    const freshRow = byK(fresh, 'voice');
    assert.equal(freshRow.attributes['aria-checked'], 'false');
    assert.ok(!byClass(freshRow, 'switch-toggle')[0].className.includes(' on'));
    // Tapping again turns it back on (each page's root replaces the previous one).
    await fire(freshRow, 'click');
    await settle();
    assert.deepEqual(
      server.calls.filter((c) => c.method === 'POST').map((c) => c.patch),
      [{ voice: false }, { voice: true }],
    );
    assert.equal(byK(fresh.replacedWith, 'voice').attributes['aria-checked'], 'true');
  });

  test('a failed toggle shows the error inline and re-enables the row', async () => {
    const { root } = await mount(null, {
      failPosts: { status: 400, code: 'bad_request', message: '"voice" must be a boolean.' },
    });
    const row = byK(root, 'voice');
    await fire(row, 'click');
    await settle();
    assert.deepEqual(visibleErrors(root), ['"voice" must be a boolean.']);
    assert.equal(row.disabled, false);
    assert.equal(root.replacedWith, undefined);
  });

  test('the adaptation note falls back when the desktop reports no keys', async () => {
    const { root } = await mount({ voice: v({ keys: null }) });
    assert.equal(metaOf(byK(root, 'voice')), 'Press your talk shortcut to talk');
    const note = byK(root, 'hotkey-note').textContent;
    assert.match(note, /cannot press them/);
    assert.match(note, /desktop panel/);
  });
});

describe('render: the Hands-free tab', () => {
  test('the param opens the tab directly and lists the toggles', async () => {
    const { root } = await mount(
      { voice: v({ snoozeListen: true }) },
      {
        param: 'handsfree',
      },
    );
    assert.equal(byK(root, 'autolisten').attributes['aria-checked'], 'true');
    assert.equal(metaOf(byK(root, 'autolisten')), 'Mic opens when I ask you something.');
    assert.equal(byK(root, 'listenevery').attributes['aria-checked'], 'false');
    assert.equal(metaOf(byK(root, 'listenevery')), 'Not just questions, so you can keep talking.');
    assert.equal(byK(root, 'snoozelisten').attributes['aria-checked'], 'true');
    assert.equal(
      metaOf(byK(root, 'snoozelisten')),
      'Mic opens after a reminder, so you can say “snooze 10 minutes”.',
    );
    assert.equal(byK(root, 'wakeword').attributes['aria-checked'], 'false');
    assert.equal(metaOf(byK(root, 'wakeword')), 'Say “Hey Jarvis” to talk. Mic stays on.');
    // The Talking tab's rows are gone.
    assert.equal(byK(root, 'voice'), null);
    assert.equal(byK(root, 'hotkey-note'), null);
  });

  test('clicking a tab switches the panel and the pick survives a refetch', async () => {
    const { root } = await mount();
    // (mount's default param is 'talking'; normalize lastTab via a chip click.)
    const handsfreeTab = all(root, (n) => n.attributes['data-tab'] === 'handsfree')[0];
    await fire(handsfreeTab, 'click');
    assert.ok(byK(root, 'autolisten'), 'the panel switched in place');
    assert.equal(byK(root, 'voice'), null);
    // A bare render() (no param) keeps the last picked tab.
    globalThis.fetch = createServer().fetch;
    const bare = await render();
    await settle();
    assert.ok(byK(bare, 'autolisten'), 'Hands-free survived as lastTab');
    const talkingTab = all(bare, (n) => n.attributes['data-tab'] === 'talking')[0];
    await fire(talkingTab, 'click');
    assert.ok(byK(bare, 'voice'), 'back to Talking');
  });

  test('auto-listen off hides the after-every-reply block', async () => {
    const { root } = await mount({ voice: v({ autoListen: false }) }, { param: 'handsfree' });
    assert.equal(byK(root, 'listenevery'), null);
    assert.equal(byK(root, 'listensecs-8'), null);
  });

  test('auto-listen on without choices hides the block too', async () => {
    const { root } = await mount({ voice: v({ listenChoices: [] }) }, { param: 'handsfree' });
    assert.equal(byK(root, 'listenevery'), null);
  });

  test('the listen-every hint follows the desktop wording', async () => {
    const { root } = await mount({ voice: v({ listenEvery: true }) }, { param: 'handsfree' });
    assert.equal(metaOf(byK(root, 'autolisten')), 'Mic opens after every spoken reply.');
  });

  test('every hands-free hint reads off when voice control is off', async () => {
    const { root } = await mount(
      { voice: v({ on: false, autoListen: true, snoozeListen: true, wakeWord: true }) },
      { param: 'handsfree' },
    );
    for (const k of ['autolisten', 'listenevery', 'snoozelisten', 'wakeword']) {
      assert.equal(metaOf(byK(root, k)), 'Needs Voice control on', k);
    }
  });

  test('tapping the current wait chip writes nothing; another writes listenSecs', async () => {
    const { root, server } = await mount(null, { param: 'handsfree' });
    const current = byK(root, 'listensecs-8');
    assert.equal(current.attributes['aria-pressed'], 'true');
    await fire(current, 'click');
    await settle();
    assert.equal(
      server.calls.filter((c) => c.method === 'POST').length,
      0,
      'no write for the pick',
    );
    const other = byK(root, 'listensecs-15');
    await fire(other, 'click');
    await settle();
    assert.deepEqual(server.calls.find((c) => c.method === 'POST').patch, { listenSecs: 15 });
    assert.equal(server.state.body.voice.listenSecs, 15);
    const fresh = root.replacedWith;
    assert.equal(byK(fresh, 'listensecs-15').attributes['aria-pressed'], 'true');
    assert.equal(byK(fresh, 'listensecs-8').attributes['aria-pressed'], 'false');
  });

  test('a failed listenSecs write shows the error inline', async () => {
    const { root } = await mount(null, {
      param: 'handsfree',
      failPosts: {
        status: 400,
        code: 'bad_request',
        message: '"listenSecs" must be one of 3, 5, 8, 10, 15.',
      },
    });
    await fire(byK(root, 'listensecs-3'), 'click');
    await settle();
    assert.deepEqual(visibleErrors(root), ['"listenSecs" must be one of 3, 5, 8, 10, 15.']);
    assert.equal(byK(root, 'listensecs-3').disabled, false);
  });

  test('the wake word toggle writes its flip', async () => {
    const { root, server } = await mount(null, { param: 'handsfree' });
    await fire(byK(root, 'wakeword'), 'click');
    await settle();
    assert.deepEqual(server.calls.find((c) => c.method === 'POST').patch, { wakeWord: true });
    assert.equal(byK(root.replacedWith, 'wakeword').attributes['aria-checked'], 'true');
  });

  test('no wake support means no wake rows', async () => {
    const { root } = await mount({ voice: v({ wake: false }) }, { param: 'handsfree' });
    assert.equal(byK(root, 'wakeword'), null);
    assert.equal(byK(root, 'wakename'), null);
  });

  test('an empty wake name still reads as Jarvis in the hints', async () => {
    const { root } = await mount({ voice: v({ wakeName: '' }) }, { param: 'handsfree' });
    assert.equal(metaOf(byK(root, 'wakeword')), 'Say “Hey Jarvis” to talk. Mic stays on.');
    assert.ok(
      byClass(root, 'row-meta').some((n) => /Say “Hey Jarvis” to talk\./.test(n.textContent)),
      'the name row hints the default too',
    );
    assert.equal(byK(root, 'wakename').value, '');
  });

  test('the wake-name row saves the trimmed name inline', async () => {
    const { root, server } = await mount(null, { param: 'handsfree' });
    const input = byK(root, 'wakename');
    assert.equal(input.value, 'Jarvis');
    assert.ok(
      byClass(root, 'row-meta').some((n) => /Say “Hey Jarvis” to talk\./.test(n.textContent)),
      'the row names the current wake word',
    );
    input.value = '  Friday  ';
    await fire(byK(root, 'wakename-save'), 'click');
    await settle();
    assert.deepEqual(server.calls.find((c) => c.method === 'POST').patch, { wakeName: 'Friday' });
    assert.equal(
      byClass(root.replacedWith, 'row-meta').some((n) => /Hey Friday/.test(n.textContent)),
      true,
    );
  });

  test('a rejected wake name shows the server message and re-enables', async () => {
    const { root } = await mount(null, {
      param: 'handsfree',
      failPosts: {
        status: 400,
        code: 'bad_request',
        message: '"wakeName" must be a wake name of 4-20 letters.',
      },
    });
    const input = byK(root, 'wakename');
    input.value = 'x';
    await fire(byK(root, 'wakename-save'), 'click');
    await settle();
    assert.deepEqual(visibleErrors(root), ['"wakeName" must be a wake name of 4-20 letters.']);
    assert.equal(byK(root, 'wakename-save').disabled, false);
    assert.equal(input.disabled, false);
  });

  test('the fake server enforces the allowlist and 404s other paths', async () => {
    const server = createServer();
    globalThis.fetch = server.fetch;
    const res = await server.fetch('http://localhost/api/settings', {
      method: 'POST',
      body: JSON.stringify({ nope: true }),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(await res.text()), {
      error: { code: 'bad_request', message: 'Unknown setting "nope".' },
    });
    const other = await server.fetch('http://localhost/api/nothing', {});
    assert.equal(other.status, 404);
  });
});

describe('render: unavailable voice', () => {
  test('a null voice collapses to the heading plus one note', async () => {
    const { root } = await mount({ voice: null });
    assert.equal(byClass(root, 'view-heading')[0].textContent, 'Listening');
    const note = byClass(root, 'warn-note')[0];
    assert.equal(note.textContent, 'Voice input isn’t available on this computer.');
    assert.deepEqual(
      all(root, (n) => n.attributes['data-tab']),
      [],
      'no tabs without voice',
    );
  });

  test('a settings body without a voice key reads the same', async () => {
    const { root } = await mount({});
    assert.equal(
      byClass(root, 'warn-note')[0].textContent,
      'Voice input isn’t available on this computer.',
    );
  });
});
