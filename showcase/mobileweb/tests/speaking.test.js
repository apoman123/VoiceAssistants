// Tests for views/speaking.js — the mobile Speaking page.
//  · Pure-logic units: the model derivation, picker/clone helpers and the two
//    documented LAN-gap adapters, with injected fakes (house style: the lib tests).
//  · DOM integration: a minimal document shim stands in for the browser so the
//    real render() pipeline runs under node:test against a fake-fetch desktop
//    fixture — chips, select, volume, the clone flow and the error/retry path.
//  · Real-browser rendering is covered by the Playwright system harness.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildClonePayload,
  canPreview,
  clampVolume,
  cloneActionLabel,
  cloneStateText,
  currentVoiceValue,
  dataUrlToBase64,
  readSampleFile,
  render,
  renderWith,
  repliesHint,
  requestVoiceClone,
  resetSpeakingState,
  sampleError,
  setSpeechVolume,
  speakPreview,
  speakingModel,
  voiceModeHint,
  voiceOptionGroups,
  voicePickKeyNote,
  voicePickPatch,
} from '../views/speaking.js';
import { TOKEN_STORAGE_KEY, createApi } from '../lib/api.js';

const PREVIEW_PHRASE = 'This is roughly how your replies will sound.';
const CLONE_UNAVAILABLE =
  'Voice cloning is not available from the phone yet — clone from the desktop computer.';

// ── Minimal DOM shim ──────────────────────────────────────────────────
// Just enough of document/Element for lib/ui.js's el() and the view's handlers:
// attributes, listeners (fire() dispatches and awaits async handlers), parent
// tracking for replaceWith/replaceChildren, and textContent aggregation.
class FakeText {
  constructor(text) {
    this.textContent = String(text);
    this.parent = null;
    this.children = [];
  }
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.className = '';
    this._text = '';
    this.parent = null;
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.files = null;
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent ?? '').join('');
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'hidden') this.hidden = true;
    if (k === 'disabled') this.disabled = true;
    if (k === 'value') this.value = String(v);
    if (k === 'selected') this.selected = true;
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  append(...kids) {
    for (const k of kids) {
      k.parent = this;
      this.children.push(k);
    }
  }
  replaceChildren(...kids) {
    this.children = [];
    this.append(...kids);
  }
  replaceWith(other) {
    const p = this.parent;
    if (p == null) return;
    const i = p.children.indexOf(this);
    if (i >= 0) {
      p.children[i] = other;
      other.parent = p;
      this.parent = null;
    }
  }
  findAll(pred) {
    const out = [];
    const walk = (n) => {
      if (pred(n)) out.push(n);
      for (const c of n.children ?? []) walk(c);
    };
    walk(this);
    return out;
  }
  async fire(type, extra = {}) {
    const ev = { type, target: this, currentTarget: this, ...extra };
    await Promise.all((this.listeners[type] ?? []).map((fn) => fn(ev)));
  }
}

globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => new FakeText(text),
};

const flush = () => new Promise((r) => setImmediate(r));
const byClass = (root, cls) =>
  root.findAll((n) => typeof n.className === 'string' && n.className.split(/\s+/).includes(cls));
const byTag = (root, tag) => root.findAll((n) => n.tag === tag);
const byText = (root, text) => root.findAll((n) => n._text === text);
const chipByText = (root, label) => byClass(root, 'filter-chip').find((n) => n._text === label);
const fileInput = (root) => byTag(root, 'input').find((n) => n.attrs.type === 'file');
const rangeInput = (root) => byTag(root, 'input').find((n) => n.attrs.type === 'range');
const voiceSelect = (root) => byTag(root, 'select')[0];

// ── Fake desktop (house style: tests/apiwrites.test.js fixtures) ──────
function fakeRes(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

const FISH = {
  voiceMode: 'classic',
  replies: 'text',
  tts: 'fish',
  hasFishKey: true,
  hasGeminiKey: false,
  geminiShared: false,
  fishModel: 's1-pro',
  fishModels: [
    { id: 's1-pro', name: 'S1 Pro' },
    { id: 's1-free', name: 'S1 Free' },
  ],
  geminiVoice: 'Kore',
  geminiVoices: [
    { id: 'Kore', style: 'Bright' },
    { id: 'Puck', style: 'Upbeat' },
  ],
  geminiModel: 'gemini-2.5-flash-preview-tts',
  geminiModels: [{ id: 'gemini-2.5-flash-preview-tts', name: 'Flash TTS' }],
  studioSpeak: 'short',
  studio: { ok: true, voice: null, voices: [{ id: 'v1', name: 'Studio One' }] },
  speechVolume: 75,
  fishClonedVoice: null,
};

/**
 * A fake LAN server over one mutable settings object: GET /api/settings echoes
 * it, POST merges the patch (speechVolume only when `acceptsVolume`, mirroring
 * today's allowlist gap), and every call is recorded. `failFirstSettings` makes
 * the first GET a network failure for the error/retry test.
 */
function desktopFixture(initial = FISH, opts = {}) {
  const state = { ...initial };
  const calls = [];
  let firstDone = false;
  const fn = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url: String(url), method, init });
    if (!String(url).endsWith('/api/settings'))
      return fakeRes(404, { error: { code: 'not_found' } });
    if (method === 'GET') {
      if (opts.failFirstSettings && !firstDone) {
        firstDone = true;
        throw new TypeError('fetch failed');
      }
      return fakeRes(200, state);
    }
    const patch = JSON.parse(init.body);
    if (patch.speechVolume != null && opts.acceptsVolume !== true)
      return fakeRes(400, {
        error: { code: 'bad_request', message: 'Unknown setting "speechVolume".' },
      });
    Object.assign(state, patch);
    return fakeRes(200, { ok: true });
  };
  return { fn, calls, state, opts };
}

function makeApi(fx, token = 'tok-1') {
  return createApi({
    fetchImpl: fx.fn,
    storage: fakeStorage(token != null ? { [TOKEN_STORAGE_KEY]: token } : {}),
    base: 'http://desktop.local/api',
  });
}

async function mountPage(api) {
  const root = await renderWith(null, api);
  const host = new FakeNode('div');
  host.append(root);
  return host;
}

// ── Global snapshots: every test may stub fetch/FileReader/synth/location ──
const snapshot = {};
beforeEach(() => {
  resetSpeakingState();
  snapshot.fetch = globalThis.fetch;
  snapshot.FileReader = globalThis.FileReader;
  snapshot.speechSynthesis = globalThis.speechSynthesis;
  snapshot.location = globalThis.location;
});
afterEach(() => {
  globalThis.fetch = snapshot.fetch;
  globalThis.FileReader = snapshot.FileReader;
  globalThis.speechSynthesis = snapshot.speechSynthesis;
  globalThis.location = snapshot.location;
});

// ── Pure logic: the model ─────────────────────────────────────────────

test('clampVolume mirrors the sidecar clamp', () => {
  assert.equal(clampVolume(42), 42);
  assert.equal(clampVolume('40'), 40);
  assert.equal(clampVolume(150), 100);
  assert.equal(clampVolume(-5), 0);
  assert.equal(clampVolume('abc'), 0);
  assert.equal(clampVolume(42.6), 43);
});

test('speakingModel derives defaults and key presence from one settings body', () => {
  const m = speakingModel({});
  assert.equal(m.tts, 'fish');
  assert.equal(m.T, 'Fish Audio');
  assert.equal(m.voiceMode, 'classic');
  assert.equal(m.replies, 'text');
  assert.equal(m.volume, 100);
  assert.equal(m.studioSpeak, 'short');
  assert.equal(m.hasKey, false, 'fish without a key cannot speak');
  assert.equal(m.local, false);

  assert.equal(speakingModel({ tts: 'neutts' }).tts, 'fish', 'unknown provider falls back');
  assert.equal(speakingModel(null).tts, 'fish');
  assert.equal(speakingModel().tts, 'fish', 'the no-argument default is an empty body');
  assert.equal(speakingModel('garbage').replies, 'text');
  assert.equal(speakingModel(42).volume, 100);

  const live = speakingModel({ voiceMode: 'live', replies: 'voice', speechVolume: '30' });
  assert.equal(live.voiceMode, 'live');
  assert.equal(live.replies, 'voice');
  assert.equal(live.volume, 30);
  assert.equal(speakingModel({ studioSpeak: 'loud' }).studioSpeak, 'short');

  const g = speakingModel({ tts: 'gemini', hasGeminiKey: true });
  assert.equal(g.hasKey, true);
  const shared = speakingModel({ tts: 'gemini', geminiShared: true });
  assert.equal(shared.hasKey, true, 'the shared AI key can speak');
  const local = speakingModel({ tts: 'voicestudio' });
  assert.equal(local.local, true);
  assert.equal(local.hasKey, true, 'VoiceStudio needs no key');

  assert.deepEqual(speakingModel({ geminiVoices: 'nope' }).geminiVoices, []);
  assert.deepEqual(speakingModel({ studio: 'nope' }).studio, {});
  assert.equal(speakingModel({ fishClonedVoice: 'v9' }).fishClonedVoice, 'v9');
});

test('voiceOptionGroups mirrors the desktop unified picker', () => {
  const m = speakingModel(FISH);
  const groups = voiceOptionGroups(m);
  assert.deepEqual(
    groups.map(([label]) => label),
    ['Fish Audio', 'Gemini', 'VoiceStudio'],
  );
  assert.deepEqual(groups[0][1], [['fish', "The look's voice"]]);
  assert.deepEqual(groups[1][1][0], ['gemini:Kore', 'Kore · Bright']);
  assert.deepEqual(groups[2][1][0], ['voicestudio:default', 'Engine default']);
  assert.deepEqual(groups[2][1][1], ['voicestudio:v1', 'Studio One']);

  const cloned = voiceOptionGroups(speakingModel({ ...FISH, fishClonedVoice: 'v9' }));
  assert.deepEqual(cloned[0][1], [['fish', 'Your cloned voice']]);

  const bare = voiceOptionGroups(speakingModel({ studio: { voices: 'nope' } }));
  assert.deepEqual(bare.at(-1)[1], [['voicestudio:default', 'Engine default']]);
  const unnamed = voiceOptionGroups(speakingModel({ studio: { voices: [{ id: 'v2' }] } }));
  assert.deepEqual(unnamed.at(-1)[1][1], ['voicestudio:v2', 'v2']);

  const noGemini = voiceOptionGroups(speakingModel({ geminiVoices: [] }));
  assert.deepEqual(
    noGemini.map(([label]) => label),
    ['Fish Audio', 'VoiceStudio'],
    'an empty Gemini list adds no group',
  );
});

test('currentVoiceValue opens on the configured provider voice', () => {
  assert.equal(currentVoiceValue(speakingModel({})), 'fish');
  assert.equal(
    currentVoiceValue(speakingModel({ tts: 'gemini', geminiVoice: 'Puck' })),
    'gemini:Puck',
  );
  assert.equal(currentVoiceValue(speakingModel({ tts: 'voicestudio' })), 'voicestudio:default');
  assert.equal(
    currentVoiceValue(speakingModel({ tts: 'voicestudio', studio: { voice: 'v1' } })),
    'voicestudio:v1',
  );
});

test('voicePickPatch translates picker values into settings writes', () => {
  assert.deepEqual(voicePickPatch('fish'), { tts: 'fish' });
  assert.deepEqual(voicePickPatch('gemini:Kore'), { tts: 'gemini', geminiVoice: 'Kore' });
  assert.deepEqual(voicePickPatch('voicestudio:v1'), { tts: 'voicestudio', studioVoice: 'v1' });
  assert.deepEqual(voicePickPatch('voicestudio'), { tts: 'voicestudio', studioVoice: 'default' });
  assert.equal(voicePickPatch('gemini'), null, 'a gemini pick without a voice id is inert');
  assert.equal(voicePickPatch('nonsense'), null);
  assert.equal(voicePickPatch(''), null);
  assert.equal(voicePickPatch(null), null);
});

test('voicePickKeyNote advisories match the desktop key guard', () => {
  const noFish = speakingModel({ hasFishKey: false });
  assert.match(voicePickKeyNote('fish', noFish), /Add a Fish Audio key on the computer/);
  assert.equal(voicePickKeyNote('fish', speakingModel(FISH)), null);
  const noGem = speakingModel({ tts: 'gemini', hasGeminiKey: false });
  assert.match(voicePickKeyNote('gemini:Kore', noGem), /Add a Gemini key on the computer/);
  assert.equal(
    voicePickKeyNote('gemini:Kore', speakingModel({ tts: 'gemini', geminiShared: true })),
    null,
    'the shared key needs no advisory',
  );
  assert.equal(voicePickKeyNote('voicestudio:v1', speakingModel({})), null);
  assert.equal(voicePickKeyNote('nonsense', noFish), null);
  assert.equal(voicePickKeyNote(null, noFish), null, 'a null value carries no provider');
});

test('the chip hints mirror the desktop wording', () => {
  assert.match(voiceModeHint('classic'), /listen, think, then speak/);
  assert.match(voiceModeHint('live'), /hands-free Gemini Live call/);
  assert.equal(repliesHint(speakingModel({})), 'I answer in writing only.');
  assert.equal(
    repliesHint(speakingModel({ replies: 'voice', hasFishKey: true })),
    'I say my answers out loud too, in the voice below.',
  );
  assert.match(
    repliesHint(speakingModel({ replies: 'voice', hasFishKey: false })),
    /Needs a Fish Audio key/,
  );
});

// ── Pure logic: the clone helpers ─────────────────────────────────────

test('sampleError enforces the desktop 25 MB cap', () => {
  assert.equal(sampleError(null), null);
  assert.equal(sampleError({ size: 2048 }), null);
  assert.match(sampleError({ size: 25 * 1024 * 1024 + 1 }), /under 25 MB/);
});

test('dataUrlToBase64 strips the header and buildClonePayload shapes the message', () => {
  assert.equal(dataUrlToBase64('data:audio/wav;base64,QUJD'), 'QUJD');
  assert.equal(dataUrlToBase64('QUJD'), 'QUJD', 'no comma: kept as-is');
  assert.equal(dataUrlToBase64(null), '');
  assert.deepEqual(buildClonePayload('sample.wav', 'data:audio/wav;base64,QUJD'), {
    files: [{ name: 'sample.wav', data: 'QUJD' }],
    title: 'Jarvis voice',
  });
  assert.equal(buildClonePayload(undefined, '').files[0].name, '');
});

test('readSampleFile resolves every outcome without throwing', async () => {
  class OkReader {
    readAsDataURL() {
      this.result = 'data:audio/wav;base64,QUJD';
      this.onload();
    }
  }
  assert.deepEqual(await readSampleFile({ name: 's.wav' }, { FileReaderCtor: OkReader }), {
    ok: true,
    dataUrl: 'data:audio/wav;base64,QUJD',
  });

  class ErrorReader {
    readAsDataURL() {
      this.onerror();
    }
  }
  const failed = await readSampleFile({}, { FileReaderCtor: ErrorReader });
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /could not be read/);

  class ThrowingReader {
    readAsDataURL() {
      throw new Error('boom');
    }
  }
  assert.equal((await readSampleFile({}, { FileReaderCtor: ThrowingReader })).ok, false);

  const saved = globalThis.FileReader;
  globalThis.FileReader = undefined;
  try {
    assert.equal((await readSampleFile({})).ok, false, 'a missing FileReader degrades');
  } finally {
    globalThis.FileReader = saved;
  }
});

test('cloneStateText / cloneActionLabel cover every state', () => {
  assert.equal(cloneStateText(null), null);
  assert.equal(cloneStateText({ state: 'cloning' }), 'Cloning your voice from the sample…');
  assert.match(cloneStateText({ state: 'trained' }), /Cloned — I'll speak my replies/);
  assert.equal(cloneStateText({ state: 'failed', detail: 'no key' }), 'no key');
  assert.equal(cloneStateText({ state: 'failed' }), 'The clone failed.');
  assert.equal(cloneActionLabel(null), null);
  assert.equal(cloneActionLabel({ state: 'cloning' }), null);
  assert.equal(cloneActionLabel({ state: 'trained' }), 'Clone another voice');
  assert.equal(cloneActionLabel({ state: 'failed' }), 'Try again');
});

// ── The two documented LAN-gap adapters ───────────────────────────────

test('setSpeechVolume writes the clamped percent through setSettings', async () => {
  const patches = [];
  const api = { setSettings: async (p) => patches.push(p) };
  await setSpeechVolume(api, '150');
  await setSpeechVolume(api, 'abc');
  await setSpeechVolume(api, 42);
  assert.deepEqual(patches, [{ speechVolume: 100 }, { speechVolume: 0 }, { speechVolume: 42 }]);
});

test('requestVoiceClone normalizes every outcome of the intended route', async () => {
  const api = { getToken: () => 'tok-9', getDesktopUrl: () => 'http://desk.local:8742' };
  const seen = [];
  const run = async (res, extra = {}) => {
    seen.length = 0;
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      if (res instanceof Error) throw res;
      return res;
    };
    return requestVoiceClone({
      api,
      payload: buildClonePayload('s.wav', 'data:audio/wav;base64,QUJD'),
      fetchImpl,
      ...extra,
    });
  };

  assert.deepEqual(await run(fakeRes(200, { state: 'trained', id: 'v9' })), {
    state: 'trained',
    id: 'v9',
  });
  assert.deepEqual(await run(fakeRes(200, { state: 'trained' })), { state: 'trained' });
  assert.deepEqual(await run(fakeRes(200, { state: 'failed', detail: 'no key' })), {
    state: 'failed',
    detail: 'no key',
  });
  assert.deepEqual(await run(fakeRes(200, { state: 'failed' })), {
    state: 'failed',
    detail: 'The clone failed.',
  });
  assert.deepEqual(await run(fakeRes(200, { state: 'weird' })), {
    state: 'failed',
    detail: 'The clone failed.',
  });
  assert.deepEqual(await run(fakeRes(200, 'not json')), {
    state: 'failed',
    detail: 'The clone failed.',
  });
  assert.deepEqual(
    await run(fakeRes(404, { error: { code: 'not_found' } })),
    {
      state: 'failed',
      detail: CLONE_UNAVAILABLE,
    },
    'the missing route is reported, not swallowed',
  );
  assert.deepEqual(await run(fakeRes(500, { error: { message: 'fish is down' } })), {
    state: 'failed',
    detail: 'fish is down',
  });
  assert.deepEqual(await run(fakeRes(502, 'bad gateway')), {
    state: 'failed',
    detail: 'The clone failed (502).',
  });
  assert.deepEqual(
    await run(fakeRes(500, { foo: 1 })),
    {
      state: 'failed',
      detail: 'The clone failed (500).',
    },
    'a body without error.message falls back to the status line',
  );
  assert.deepEqual(await run(new TypeError('offline')), {
    state: 'failed',
    detail: 'Could not reach the desktop server.',
  });

  // The request shape: intended endpoint, Bearer token, JSON body.
  await run(fakeRes(200, { state: 'trained' }));
  assert.equal(seen[0].url, 'http://desk.local:8742/api/voice/clone');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer tok-9');
  assert.equal(
    seen[0].init.body,
    JSON.stringify({ files: [{ name: 's.wav', data: 'QUJD' }], title: 'Jarvis voice' }),
  );

  // Token/base fallbacks: an explicit token wins, '' means no header, an api
  // without getToken/getDesktopUrl falls back to the page origin.
  await run(fakeRes(200, { state: 'trained' }), { token: '' });
  assert.equal(seen[0].init.headers.Authorization, undefined);
  await run(fakeRes(200, { state: 'trained' }), { token: 'tok-x' });
  assert.equal(seen[0].init.headers.Authorization, 'Bearer tok-x');
  await run(fakeRes(200, { state: 'trained' }), {
    api: {},
    baseUrl: 'http://other.local/api/',
  });
  assert.equal(seen[0].url, 'http://other.local/api/voice/clone', 'trailing slash stripped');

  const savedLocation = globalThis.location;
  globalThis.location = { origin: 'http://fake-origin' };
  try {
    await run(fakeRes(200, { state: 'trained' }), { api: {} });
    assert.equal(seen[0].url, 'http://fake-origin/api/voice/clone');
  } finally {
    globalThis.location = savedLocation;
  }
  await run(fakeRes(200, { state: 'trained' }), { api: {} });
  assert.equal(seen[0].url, 'http://localhost/api/voice/clone', 'node default origin');
});

test('requestVoiceClone falls back to globalThis.fetch', async () => {
  const saved = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => {
    called += 1;
    return fakeRes(200, { state: 'trained' });
  };
  try {
    const out = await requestVoiceClone({
      api: { getToken: () => null, getDesktopUrl: () => null },
      payload: { files: [] },
      baseUrl: 'http://x/api',
    });
    assert.deepEqual(out, { state: 'trained' });
    assert.equal(called, 1);
  } finally {
    globalThis.fetch = saved;
  }
});

// ── Voice preview (lib/voice.js reuse) ────────────────────────────────

test('canPreview / speakPreview wrap the phone speechSynthesis', () => {
  assert.equal(canPreview({ speechSynthesis: { speak() {} } }), true);
  assert.equal(canPreview({}), false);
  assert.equal(canPreview(null), false);

  const spoken = [];
  const synth = { speak: (u) => spoken.push(u) };
  assert.equal(speakPreview({ synth }), true);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, PREVIEW_PHRASE);
  assert.equal(spoken[0].lang, 'en-US');
  assert.equal(speakPreview({ synth, lang: 'ja-JP' }), true);
  assert.equal(spoken[1].lang, 'ja-JP');

  const saved = globalThis.speechSynthesis;
  globalThis.speechSynthesis = synth;
  try {
    assert.equal(speakPreview(), true, 'the default synth is the page singleton');
    assert.equal(spoken.length, 3);
  } finally {
    globalThis.speechSynthesis = saved;
  }
  globalThis.speechSynthesis = undefined;
  assert.equal(speakPreview(), false, 'no synth: degrades to false');
});

// ── DOM integration: the whole page ───────────────────────────────────

test('the fish page renders every desktop section with the right state', async () => {
  const fx = desktopFixture();
  const host = await mountPage(makeApi(fx));

  const heads = byTag(host, 'h2').map((n) => n.textContent);
  assert.deepEqual(heads, ['Voice mode', 'Spoken replies']);
  assert.match(host.textContent, /How I talk with you\./);
  assert.match(host.textContent, /Hear me as well as read me\./);

  assert.equal(chipByText(host, 'Classic').attrs['aria-pressed'], 'true');
  assert.equal(chipByText(host, 'Live').attrs['aria-pressed'], 'false');
  assert.equal(chipByText(host, 'Text only').attrs['aria-pressed'], 'true');
  assert.match(host.textContent, /I answer in writing only\./);
  assert.equal(byText(host, 'Voice model').length, 0, 'fish+text hides the model row');

  const select = voiceSelect(host);
  assert.equal(select.attrs['aria-label'], 'Choose a voice');
  const optgroups = byTag(select, 'optgroup').map((n) => n.attrs.label);
  assert.deepEqual(optgroups, ['Fish Audio', 'Gemini', 'VoiceStudio']);
  const fishOption = byTag(select, 'option').find((n) => n.attrs.value === 'fish');
  assert.equal(fishOption.textContent, "The look's voice");
  assert.equal(fishOption.selected, true);
  assert.match(host.textContent, /Spoken with Fish Audio/);

  const range = rangeInput(host);
  assert.equal(range.attrs['aria-label'], 'Reply volume');
  assert.equal(range.value, '75');
  assert.equal(range.attrs.min, '0');
  assert.equal(range.attrs.max, '100');
  assert.equal(range.attrs.step, '5');
  assert.match(host.textContent, /Volume — 75%/);

  assert.match(host.textContent, /Upload a clear 10–60 second sample/);
  assert.equal(fileInput(host).attrs.accept, 'audio/*,.wav,.mp3,.m4a,.opus');
  assert.match(host.textContent, /Fish Audio key/);
  assert.match(host.textContent, /Saved on the computer/);
  assert.equal(byText(host, 'Preview').length, 0, 'no synth in node: no preview button');
  assert.deepEqual(
    fx.calls.map((c) => `${c.method} ${c.url}`),
    ['GET http://desktop.local/api/settings'],
  );
});

test('a cloned fish voice with voice replies shows the cloned label and model row', async () => {
  const host = await mountPage(
    makeApi(desktopFixture({ ...FISH, replies: 'voice', fishClonedVoice: 'v9' })),
  );
  const fishOption = byTag(voiceSelect(host), 'option').find((n) => n.attrs.value === 'fish');
  assert.equal(fishOption.textContent, 'Your cloned voice');
  assert.match(host.textContent, /I say my answers out loud too, in the voice below\./);
  const modelRow = byText(host, 'Voice model')[0];
  assert.ok(modelRow, 'fish+voice shows the model row');
  assert.equal(chipByText(host, 'S1 Pro').attrs['aria-pressed'], 'true');
  assert.equal(chipByText(host, 'S1 Free').attrs['aria-pressed'], 'false');
});

test('a chip writes its value, re-renders, and refuses a repeat tap', async () => {
  const fx = desktopFixture();
  const host = await mountPage(makeApi(fx));
  await chipByText(host, 'Live').fire('click');
  assert.deepEqual(fx.state.voiceMode, 'live');
  const posts = fx.calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, 'http://desktop.local/api/settings');
  assert.deepEqual(JSON.parse(posts[0].init.body), { voiceMode: 'live' });
  assert.equal(chipByText(host, 'Live').attrs['aria-pressed'], 'true', 're-rendered pressed');

  const before = fx.calls.length;
  await chipByText(host, 'Live').fire('click');
  assert.equal(fx.calls.length, before, 'an already-selected chip writes nothing');
});

test('a failed chip write shows the server message inline and re-enables', async () => {
  const fx = desktopFixture();
  const api = {
    ...makeApi(fx),
    setSettings: async () => {
      throw Object.assign(new Error('nope'), { code: 'bad_request', status: 400 });
    },
  };
  const host = await mountPage(api);
  const chip = chipByText(host, 'Live');
  await chip.fire('click');
  const err = byClass(host, 'chat-error').find((n) => n.hidden === false);
  assert.ok(err, 'the error slot is revealed');
  assert.equal(err.textContent, 'nope');
  assert.equal(chip.disabled, false, 'the chip is usable again');
  assert.equal(chipByText(host, 'Classic').attrs['aria-pressed'], 'true', 'state unchanged');

  // An error object without a message falls back to the generic line.
  const api2 = {
    settings: async () => FISH,
    setSettings: async () => {
      throw { code: 'x' };
    },
  };
  const host2 = await mountPage(api2);
  await chipByText(host2, 'Live').fire('click');
  const err2 = byClass(host2, 'chat-error').find((n) => n.hidden === false);
  assert.equal(err2.textContent, 'The change failed. Try again.');
});

test('the replies chip is guarded without a key and writes with one', async () => {
  const noKey = desktopFixture({ ...FISH, hasFishKey: false });
  const host = await mountPage(makeApi(noKey));
  assert.match(host.textContent, /Needed for spoken replies/);
  assert.match(host.textContent, /Add a Fish Audio key on the computer first\./);
  await chipByText(host, 'Voice and text').fire('click');
  const note = byClass(host, 'warn-note').find((n) => n.hidden === false);
  assert.ok(note);
  assert.equal(note.textContent, 'Add a Fish Audio key on the computer to hear me talk.');
  assert.equal(
    noKey.calls.filter((c) => c.method === 'POST').length,
    0,
    'the guard blocks the write',
  );

  const withKey = desktopFixture();
  const host2 = await mountPage(makeApi(withKey));
  await chipByText(host2, 'Voice and text').fire('click');
  assert.deepEqual(JSON.parse(withKey.calls.find((c) => c.method === 'POST').init.body), {
    replies: 'voice',
  });
  assert.match(host2.textContent, /I say my answers out loud too/);
});

test('the voice select writes tts+voice patches, advises missing keys, ignores garbage', async () => {
  const fx = desktopFixture();
  const host = await mountPage(makeApi(fx));

  const select = voiceSelect(host);
  await select.fire('change', { target: { value: 'gemini:Kore' } });
  let post = fx.calls.find((c) => c.method === 'POST');
  assert.deepEqual(JSON.parse(post.init.body), { tts: 'gemini', geminiVoice: 'Kore' });
  const note = byClass(host, 'warn-note').find((n) => n.hidden === false);
  assert.equal(note.textContent, 'Add a Gemini key on the computer to use that voice.');

  await voiceSelect(host).fire('change', { target: { value: 'voicestudio:default' } });
  post = fx.calls.filter((c) => c.method === 'POST').at(-1);
  assert.deepEqual(JSON.parse(post.init.body), { tts: 'voicestudio', studioVoice: 'default' });

  const before = fx.calls.length;
  await voiceSelect(host).fire('change', { target: { value: 'nonsense' } });
  assert.equal(fx.calls.length, before, 'a value no option carries writes nothing');
});

test('a failed voice-select write shows inline and re-enables the select', async () => {
  const api = {
    settings: async () => FISH,
    setSettings: async () => {
      throw Object.assign(new Error('tts rejected'), { code: 'bad_request' });
    },
  };
  const host = await mountPage(api);
  const select = voiceSelect(host);
  await select.fire('change', { target: { value: 'gemini:Kore' } });
  const err = byClass(host, 'chat-error').find((n) => n.hidden === false);
  assert.equal(err.textContent, 'tts rejected');
  assert.equal(select.disabled, false);
});

test('the volume slider tracks the thumb live and commits on release', async () => {
  const fx = desktopFixture(FISH, { acceptsVolume: true });
  const host = await mountPage(makeApi(fx));
  const range = rangeInput(host);

  range.value = '40';
  await range.fire('input', { target: { value: '40' } });
  assert.match(host.textContent, /Volume — 40%/, 'the label tracks the drag');

  await range.fire('change', { target: { value: '40' } });
  const post = fx.calls.find((c) => c.method === 'POST');
  assert.deepEqual(JSON.parse(post.init.body), { speechVolume: 40 });
  assert.equal(fx.state.speechVolume, 40);
  assert.equal(rangeInput(host).value, '40', 're-rendered from the echoed settings');
});

test("a rejected volume write (today's LAN gap) shows the server message inline", async () => {
  const fx = desktopFixture(FISH); // acceptsVolume not set → 400, like the real allowlist
  const host = await mountPage(makeApi(fx));
  const range = rangeInput(host);
  await range.fire('change', { target: { value: '40' } });
  const err = byClass(host, 'chat-error').find((n) => n.hidden === false);
  assert.equal(err.textContent, 'Unknown setting "speechVolume".');
  assert.equal(rangeInput(host).disabled, false, 'the slider stays usable');
});

test('the clone flow: oversize, no file, unreadable, in-flight, 404, trained', async () => {
  class OkReader {
    readAsDataURL() {
      this.result = 'data:audio/wav;base64,QUJD';
      this.onload();
    }
  }
  class ErrorReader {
    readAsDataURL() {
      this.onerror();
    }
  }

  // Oversize is refused before anything is read.
  const fx1 = desktopFixture();
  const host1 = await mountPage(makeApi(fx1));
  globalThis.FileReader = OkReader;
  fileInput(host1).files = [{ name: 'big.wav', size: 25 * 1024 * 1024 + 1 }];
  await fileInput(host1).fire('change');
  assert.match(
    byClass(host1, 'chat-error').find((n) => n.hidden === false).textContent,
    /under 25 MB/,
  );
  assert.ok(fileInput(host1), 'the picker stays');

  // No file selected: nothing happens.
  fileInput(host1).files = null;
  const before = fx1.calls.length;
  await fileInput(host1).fire('change');
  assert.equal(fx1.calls.length, before);

  // An unreadable sample reports the desktop's note.
  globalThis.FileReader = ErrorReader;
  fileInput(host1).files = [{ name: 'bad.wav', size: 10 }];
  await fileInput(host1).fire('change');
  assert.match(
    byClass(host1, 'chat-error').find((n) => n.hidden === false).textContent,
    /could not be read/,
  );

  // The full flow against a 404 (today's LAN reality): cloning shows while the
  // request is in flight, then the unavailable note with a Try again button.
  const fx2 = desktopFixture();
  const host2 = await mountPage(makeApi(fx2));
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const savedFetch = globalThis.fetch;
  const cloneCalls = [];
  globalThis.fetch = async (url, init) => {
    cloneCalls.push({ url, init });
    await gate;
    return fakeRes(404, { error: { code: 'not_found' } });
  };
  globalThis.FileReader = OkReader;
  try {
    fileInput(host2).files = [{ name: 's.wav', size: 2048 }];
    const pending = fileInput(host2).fire('change'); // not awaited yet
    await flush();
    assert.match(host2.textContent, /Cloning your voice from the sample…/);
    assert.equal(chipByText(host2, 'Try again'), undefined, 'no action button while cloning');
    assert.equal(chipByText(host2, 'Clone another voice'), undefined);
    release();
    await pending;
    assert.equal(cloneCalls.length, 1);
    assert.equal(cloneCalls[0].url, 'http://localhost/api/voice/clone');
    assert.equal(cloneCalls[0].init.headers.Authorization, 'Bearer tok-1');
    assert.equal(
      cloneCalls[0].init.body,
      JSON.stringify({ files: [{ name: 's.wav', data: 'QUJD' }], title: 'Jarvis voice' }),
    );
    assert.match(host2.textContent, /not available from the phone yet/);
    const retry = chipByText(host2, 'Try again');
    assert.ok(retry);
    await retry.fire('click');
    await flush();
    assert.ok(fileInput(host2), 'Try again brings the picker back');
  } finally {
    globalThis.fetch = savedFetch;
  }

  // A trained clone reports the outcome and offers Clone another voice.
  const fx3 = desktopFixture();
  const host3 = await mountPage(makeApi(fx3));
  const savedFetch3 = globalThis.fetch;
  globalThis.fetch = async () => fakeRes(200, { state: 'trained', id: 'v9' });
  globalThis.FileReader = OkReader;
  try {
    fileInput(host3).files = [{ name: 's.wav', size: 2048 }];
    await fileInput(host3).fire('change');
    assert.match(host3.textContent, /Cloned — I'll speak my replies in that voice/);
    const again = chipByText(host3, 'Clone another voice');
    assert.ok(again);
    await again.fire('click');
    await flush();
    assert.ok(fileInput(host3), 'the picker comes back');
  } finally {
    globalThis.fetch = savedFetch3;
  }
});

test('the studio scenario shows How much it speaks and hides the key row', async () => {
  const fx = desktopFixture({
    ...FISH,
    tts: 'voicestudio',
    studioSpeak: 'medium',
    studio: { ok: true, voice: null, voices: [{ id: 'v1', name: 'Studio One' }, { id: 'v2' }] },
  });
  const host = await mountPage(makeApi(fx));
  assert.match(host.textContent, /How much it speaks/);
  assert.match(host.textContent, /VoiceStudio is slow\. The full answer always shows as text\./);
  assert.equal(chipByText(host, 'Medium').attrs['aria-pressed'], 'true');
  assert.equal(byText(host, 'VoiceStudio key').length, 0, 'a local provider needs no key row');
  const options = byTag(voiceSelect(host), 'option');
  assert.equal(options.find((n) => n.attrs.value === 'voicestudio:default').selected, true);
  assert.equal(options.find((n) => n.attrs.value === 'voicestudio:v2').textContent, 'v2');

  await chipByText(host, 'Everything').fire('click');
  assert.deepEqual(JSON.parse(fx.calls.find((c) => c.method === 'POST').init.body), {
    studioSpeak: 'full',
  });
});

test('the gemini scenario shows the voice model row and key presence', async () => {
  const fx = desktopFixture({ ...FISH, tts: 'gemini', hasGeminiKey: true });
  const host = await mountPage(makeApi(fx));
  assert.match(host.textContent, /Voice model/);
  assert.equal(chipByText(host, 'Flash TTS').attrs['aria-pressed'], 'true');
  assert.match(host.textContent, /Gemini key/);
  assert.match(host.textContent, /Saved on the computer/);
  const geminiOption = byTag(voiceSelect(host), 'option').find(
    (n) => n.attrs.value === 'gemini:Kore',
  );
  assert.equal(geminiOption.selected, true);

  const shared = await mountPage(
    makeApi(desktopFixture({ ...FISH, tts: 'gemini', geminiShared: true })),
  );
  assert.match(shared.textContent, /Shared with the Model page/);
});

test('provider rows hide when their condition is not met', async () => {
  // gemini WITHOUT a key: no voice-model row, and the key row says so.
  const noKey = await mountPage(
    makeApi(desktopFixture({ ...FISH, tts: 'gemini', hasGeminiKey: false })),
  );
  assert.equal(byText(noKey, 'Voice model').length, 0);
  assert.match(noKey.textContent, /Needed for spoken replies/);

  // fish with voice replies but an empty model list: no model row either.
  const noModels = await mountPage(
    makeApi(desktopFixture({ ...FISH, replies: 'voice', fishModels: [] })),
  );
  assert.equal(byText(noModels, 'Voice model').length, 0);

  // gemini WITH a key but an empty model list: still no model row.
  const noGeminiModels = await mountPage(
    makeApi(desktopFixture({ ...FISH, tts: 'gemini', hasGeminiKey: true, geminiModels: [] })),
  );
  assert.equal(byText(noGeminiModels, 'Voice model').length, 0);
});

test('readSampleFile degrades when the reader yields no result', async () => {
  class EmptyReader {
    readAsDataURL() {
      this.result = undefined;
      this.onload();
    }
  }
  assert.deepEqual(await readSampleFile({}, { FileReaderCtor: EmptyReader }), {
    ok: true,
    dataUrl: '',
  });
});

test('a null settings body degrades to the desktop defaults', async () => {
  const api = {
    settings: async () => null,
    setSettings: async () => ({}),
  };
  const host = await mountPage(api);
  assert.match(host.textContent, /Volume — 100%/);
  assert.equal(chipByText(host, 'Classic').attrs['aria-pressed'], 'true');
  assert.equal(chipByText(host, 'Text only').attrs['aria-pressed'], 'true');
});

test('the preview button appears with a synth and reads the phrase', async () => {
  const spoken = [];
  globalThis.speechSynthesis = { speak: (u) => spoken.push(u) };
  const host = await mountPage(makeApi(desktopFixture()));
  assert.match(host.textContent, /Preview uses this phone/);
  const button = chipByText(host, 'Preview');
  assert.ok(button);
  await button.fire('click');
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, PREVIEW_PHRASE);
});

// ── The render() entry point and the error path ───────────────────────

test('render() uses the default api client against the page origin', async () => {
  const saved = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return fakeRes(200, FISH);
  };
  try {
    const root = await render();
    const host = new FakeNode('div');
    host.append(root);
    assert.deepEqual(urls, ['http://localhost/api/settings']);
    assert.deepEqual(
      byTag(host, 'h2').map((n) => n.textContent),
      ['Voice mode', 'Spoken replies'],
    );
  } finally {
    globalThis.fetch = saved;
  }
});

test('a failed settings read shows the error panel and retry recovers', async () => {
  const fx = desktopFixture(FISH, { failFirstSettings: true });
  const root = await renderWith(null, makeApi(fx));
  const host = new FakeNode('div');
  host.append(root);
  const state = byClass(host, 'state')[0];
  assert.equal(state.attrs['data-kind'], 'error');
  assert.equal(state.textContent.includes('Could not reach the desktop server.'), true);
  const retry = byClass(host, 'state-action')[0];
  assert.ok(retry);
  assert.equal(retry.textContent, 'Try again');
  await retry.fire('click');
  await flush();
  assert.deepEqual(
    byTag(host, 'h2').map((n) => n.textContent),
    ['Voice mode', 'Spoken replies'],
    'the retry renders the page',
  );
});

test('an error without a message falls back in showRowError via a bare rejection', async () => {
  const api = {
    settings: async () => FISH,
    setSettings: async () => {
      throw { code: 'x' };
    },
  };
  const host = await mountPage(api);
  await chipByText(host, 'Live').fire('click');
  const err = byClass(host, 'chat-error').find((n) => n.hidden === false);
  assert.equal(err.textContent, 'The change failed. Try again.');
});
