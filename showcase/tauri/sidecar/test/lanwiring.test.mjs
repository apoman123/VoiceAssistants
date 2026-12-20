// S1 wiring tests: the sidekick's lanConfig bridge behind the shipped mobile features — the
// wave-2 setSettings keys (size, speechVolume, notch, gameMode, login), the readSettings
// exposures the mobile views read (size+sizes, speechVolume, fishClonedVoice, voice.keys) and
// the Shortcuts/Speaking bridges (readShortcuts, setShortcuts, cloneVoice). Real HTTP on an
// ephemeral port through the REAL lan.mjs routes; offline, no hermes binary, no network.
//
// Two layers, because sidekick.mjs boots the whole app on import (the configsettings.test.mjs
// house pattern):
//  1. SOURCE-PINNED: the wiring slices are lifted from sidekick.mjs and inspected — every
//     branch and bridge method exists and mirrors its desktop precedent (the onMenu handlers,
//     panelState's exposures, cloneFishVoice's flow).
//  2. FUNCTIONAL: the routes are driven with a bridge that MIRRORS the sidekick's wiring over
//     an in-memory config — the same gates, clamps and conversions — proving a wired bridge
//     takes the routes to 200 and the wire shapes round-trip. The platform gates are recomputed
//     from platform.mjs exactly like the sidekick computes them, so the assertions follow the
//     gate's truth on whatever host runs the suite instead of hardcoding it:
//       POINTER_OK = seesPointer(platform, session) — the cursor size row (sidekick SIZES);
//       HOTKEYS_OK = hasHotkeys(platform, session) — shortcuts vs the Wayland bind rows;
//       HANDS_OK = hasHands(platform, VOICEASSISTANTS_HANDS) — gameMode (and the snap row).
// lanpages.test.mjs covers the routes' own ladder with CANNED bridges (501s, body validation,
// error mapping); this file covers the WIRING side and deliberately does not repeat it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  canSnap,
  hasHands,
  hasHotkeys,
  highlightChord,
  linuxSession,
  samePair,
  seesPointer,
  talkChords,
  writeChord,
  writeChords,
} from '../platform.mjs';
import { pickNotch } from '../notch.mjs';
import { startLanServer } from '../lan.mjs';

// ── the gates, recomputed like the sidekick computes them ─────────────────────────────────
const SESSION = process.platform === 'linux' ? linuxSession() : '';
const POINTER_OK = seesPointer(process.platform, SESSION); // sidekick's POINTER_OK (SIZES cursor)
const HOTKEYS_OK = hasHotkeys(process.platform, SESSION); // sidekick's HOTKEYS_OK
const HANDS_OK = hasHands(process.platform, process.env.VOICEASSISTANTS_HANDS); // gameMode, snap row
const SNAP_OK = canSnap(process.platform, process.env.VOICEASSISTANTS_HANDS);
const LINUX = process.platform === 'linux';
const MAC = process.platform === 'darwin';
const OS_ID = MAC ? 'mac' : process.platform === 'win32' ? 'win' : LINUX ? 'linux' : 'other';
// sidekick's SIZES (the cursor row rides the pointer gate) and MOD_ORDER/MOD_WORD mirrors.
const SIZES_MIRROR = [
  ['default', 'Default'],
  ['small', 'Small'],
  ...(POINTER_OK ? [['cursor', 'Cursor']] : []),
];
const MOD_ORDER = ['control', 'option', 'shift', 'command'];
const MOD_SYMBOL = { control: '⌃', option: '⌥', shift: '⇧', command: '⌘' };
const MOD_WORD = MAC
  ? { control: 'Control', option: 'Option', shift: 'Shift', command: 'Command' }
  : { control: 'Ctrl', option: 'Alt', shift: 'Shift', command: LINUX ? 'Super' : 'Win' };
// The default talk pair is control+option everywhere: its display is '⌃⌥' on a Mac and
// 'Ctrl+Alt' elsewhere (sidekick's talkSymbols/talkWords) — the voice.keys expectation.
const EXPECTED_TALK_KEYS = MAC ? '⌃⌥' : 'Ctrl+Alt';
// sidekick's DEFAULT_KEYS (the win32 branch vs the Control+Alt one Mac and Linux share).
const DEFAULT_KEYS_MIRROR = {
  talk: ['control', 'option'],
  summon: process.platform === 'win32' ? 'Control+Shift+KeyS' : 'Control+Alt+KeyS',
  snap: process.platform === 'win32' ? 'Control+Shift+KeyA' : 'Control+Alt+KeyA',
  list: process.platform === 'win32' ? 'Control+Shift+KeyL' : 'Control+Alt+KeyL',
  ...(MAC ? { highlight: ['control', 'command'] } : {}),
};
const BIND_MIRROR = Object.fromEntries(
  ['summon', 'talk', 'ask', 'list', 'panel'].map((k) => [
    k,
    `${process.env.VOICEASSISTANTS_LAUNCH || 'voiceassistants'} --${k}`,
  ]),
);
const sortMods = (m) => [...m].sort((a, b) => MOD_ORDER.indexOf(a) - MOD_ORDER.indexOf(b));
const pairWords = (pair) =>
  sortMods(pair)
    .map((m) => MOD_WORD[m])
    .join('+');
// sidekick's talkSymbols: the talk chord in symbols (Mac) or words joined with '+'.
const talkSymbols = (k) =>
  MAC
    ? sortMods(k.talk)
        .map((m) => MOD_SYMBOL[m])
        .join('')
    : sortMods(k.talk)
        .map((m) => MOD_WORD[m])
        .join('+');
// sidekick's keyWords: an accelerator as people on this computer say it.
const keyWords = (accel) =>
  accel
    .replace(/Key|Digit/g, '')
    .split('+')
    .map((p) =>
      MAC
        ? ({ Alt: 'Option' }[p] ?? p)
        : ({ Control: 'Ctrl', Command: LINUX ? 'Super' : 'Win' }[p] ?? p),
    )
    .join('+');
// The Shortcuts page's highlight row shape (value/words/note); the note is desktop copy, the
// structure is the contract, so the mirror carries a placeholder note.
const highlightRow = (k) => ({
  value: k.highlight ? sortMods(k.highlight).join('+') : null,
  words: k.highlight ? pairWords(k.highlight) : null,
  note: 'mirror',
});

/** sidekick's keys(): the defaults merged with the saved picks, write/highlight resolved. */
const keysNow = (saved) => {
  const k = { ...DEFAULT_KEYS_MIRROR, ...(saved ?? {}) };
  const write = writeChord(process.platform, k.talk, k.write);
  return { ...k, write, highlight: highlightChord(process.platform, k.talk, write, k.highlight) };
};

/**
 * The desktop's applyKeys rules over a plain config object (sidekick runs them over `config`),
 * with the same three error strings and the same saveKeys shape. Pure logic lives in
 * platform.mjs (talkChords/writeChords/samePair/writeChord), imported for real.
 */
function mirrorApplyKeys(cfg, m) {
  const now = keysNow(cfg.keys),
    next = { ...now };
  if (m.talk !== undefined) {
    if (!(
      Array.isArray(m.talk) &&
      m.talk.length === 2 &&
      new Set(m.talk).size === 2 &&
      m.talk.every((x) => MOD_ORDER.includes(x))
    ))
      return 'Pick two different modifier keys.';
    if (samePair(m.talk, now.write)) next.write = now.talk;
    next.talk = m.talk;
  }
  if (m.write !== undefined) {
    if (m.write !== 'off' && !writeChords(process.platform).some((c) => samePair(c, m.write)))
      return 'Pick one of the pairs shown.';
    if (m.write !== 'off' && samePair(m.write, next.talk)) {
      if (!now.write) return 'Those are your talk keys. Pick another pair.';
      next.talk = now.write;
    }
    next.write = m.write === 'off' ? null : m.write;
  }
  for (const which of ['summon', 'snap', 'list']) {
    if (m[which] === undefined) continue;
    if (!(
      typeof m[which] === 'string' &&
      /^((Control|Alt|Shift|Command)\+)+[A-Za-z0-9]+$/.test(m[which]) &&
      /(Control|Alt|Command)\+/.test(m[which])
    ))
      return 'Use at least one of Control, Option or Command, plus a key.';
    if (['summon', 'snap', 'list'].some((o) => o !== which && m[which] === next[o]))
      return 'That shortcut is already used for something else here.';
    next[which] = m[which];
  }
  // saveKeys: the tap saves as 'off', and highlight keeps the saved pick, not the fallback.
  cfg.keys = {
    ...next,
    write: next.write ?? 'off',
    highlight: cfg.keys?.highlight ?? DEFAULT_KEYS_MIRROR.highlight,
  };
  return '';
}

/**
 * A lanConfig bridge mirroring the sidekick's wiring over an in-memory config: the same
 * wave-2 branches (gates and clamps included), the same shortcuts read/write conversions and
 * the same clone outcome contract. `over` steers the mirror (notchScreen, loginSupported, a
 * canned cloneResult/cloneThrow); cfg/loginAsks/cloneCalls ride back for the assertions.
 */
function mirrorBridge(over = {}) {
  const notchScreen = over.notchScreen ?? false;
  const loginSupported = over.loginSupported ?? true;
  const login = { on: over.loginOn ?? false };
  const loginAsks = [];
  const cloneCalls = [];
  const settingsWrites = [];
  const shortcutWrites = [];
  const cfg = {
    size: over.size ?? 'default',
    speechVolume: over.speechVolume ?? 100,
    notch: over.notch ?? 'off',
    gameSidebar: undefined, // not a DEFAULT: game mode reads on unless saved false
    fishClonedVoice: null,
    keys: null, // the saved picks; keysNow() merges the defaults like sidekick's keys()
  };
  return {
    cfg,
    keysNow: () => keysNow(cfg.keys),
    loginAsks,
    cloneCalls,
    settingsWrites,
    shortcutWrites,
    lanConfig: {
      readSettings: () => ({
        // The wave-2 exposures, derived exactly like the sidekick's readSettings does.
        size: SIZES_MIRROR.some(([s]) => s === cfg.size) ? cfg.size : 'default', // sizeNow()
        sizes: SIZES_MIRROR,
        speechVolume: cfg.speechVolume ?? 100,
        fishClonedVoice: cfg.fishClonedVoice,
        notch: pickNotch({ notchScreen, pick: cfg.notch }), // notchMode()
        notchReal: notchScreen,
        gameMode: HANDS_OK ? cfg.gameSidebar !== false : null,
        login: loginSupported ? { on: login.on } : null,
        voice: { on: true, keys: HOTKEYS_OK ? talkSymbols(keysNow(cfg.keys)) : null },
      }),
      setSettings: (patch = {}) => {
        settingsWrites.push(patch);
        // The five wave-2 branches, mirroring sidekick's setSettings (minus the ui/menu calls).
        if (patch.notch != null && (patch.notch !== 'spread' || notchScreen))
          cfg.notch = patch.notch;
        if (HANDS_OK && patch.gameMode != null) cfg.gameSidebar = !!patch.gameMode;
        // setLogin() asks the shell, which reports the state back; the mirror applies at once.
        if (patch.login != null) {
          loginAsks.push(!!patch.login);
          login.on = !!patch.login;
        }
        if (patch.size != null && SIZES_MIRROR.some(([s]) => s === patch.size))
          cfg.size = patch.size;
        if (patch.speechVolume != null)
          cfg.speechVolume = Math.max(
            0,
            Math.min(100, Math.round(Number(patch.speechVolume) || 0)),
          );
      },
      readShortcuts: () => {
        const k = keysNow(cfg.keys);
        return {
          os: OS_ID,
          shortcuts: HOTKEYS_OK
            ? {
                talk: {
                  value: sortMods(k.talk).join('+'),
                  pairs: talkChords(process.platform).map((c) => [
                    sortMods(c).join('+'),
                    pairWords(c),
                  ]),
                },
                keys: ['summon', ...(SNAP_OK ? ['snap'] : []), 'list'].map((w) => ({
                  id: w,
                  words: keyWords(k[w]),
                })),
                highlight: MAC ? highlightRow(k) : null,
              }
            : null,
          writeKeys: HOTKEYS_OK
            ? {
                value: k.write ? sortMods(k.write).join('+') : 'off',
                pairs: writeChords(process.platform)
                  .filter((c) => !samePair(c, k.talk))
                  .map((c) => [sortMods(c).join('+'), pairWords(c)]),
              }
            : null,
          bind: HOTKEYS_OK ? null : BIND_MIRROR,
        };
      },
      setShortcuts: async (patch = {}) => {
        shortcutWrites.push(patch);
        if (!HOTKEYS_OK)
          return 'This desktop cannot hold global shortcuts — bind them in its keyboard settings.';
        // The onMenu conversion: pair-id strings split into modifier arrays, 'off' stays, and
        // summon/snap/list already arrive as wire accelerators.
        const m = {};
        if (patch.talk != null) m.talk = patch.talk.split('+');
        if (patch.write != null) m.write = patch.write === 'off' ? 'off' : patch.write.split('+');
        for (const which of ['summon', 'snap', 'list'])
          if (patch[which] != null) m[which] = patch[which];
        return mirrorApplyKeys(cfg, m);
      },
      cloneVoice: async (m) => {
        cloneCalls.push(m);
        if (over.cloneThrow) throw over.cloneThrow;
        if (over.cloneResult != null) return over.cloneResult;
        // The trained path: cloneFishVoice stores the id as the reply voice, then reports.
        cfg.fishClonedVoice = over.cloneId ?? 'v9';
        return { state: 'trained', id: over.cloneId ?? 'v9' };
      },
    },
  };
}

/** Starts a tokenless LAN server with the given lanConfig; runs fn(port); closes it. */
async function withServer(lanConfig, fn) {
  const lan = startLanServer({
    hermes: { env: {}, run: async () => '' },
    version: '9.9.9',
    lanConfig,
  });
  await lan.ready;
  const port = lan.address().port;
  try {
    await fn(port);
  } finally {
    await lan.close();
  }
}

const get = (port, path) => fetch(`http://127.0.0.1:${port}${path}`);
const postJson = (port, path, body) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const settingsOf = async (port) => await (await get(port, '/api/settings')).json();

// ── 1. the functional wiring: the routes reach 200 and the wire shapes round-trip ─────────

test('GET /api/settings carries the wave-2 exposures the mobile views read', async () => {
  const b = mirrorBridge();
  await withServer(b.lanConfig, async (port) => {
    const body = await settingsOf(port);
    assert.equal(body.size, 'default');
    // The sizes table is the platform-gated SIZES: the cursor row rides seesPointer — the
    // gate's truth on this host, computed above, not hardcoded.
    assert.deepEqual(body.sizes, SIZES_MIRROR);
    assert.equal(body.speechVolume, 100);
    assert.equal(body.fishClonedVoice, null);
    // voice.keys: the talk binding in symbols where global keys can be held (HOTKEYS_OK),
    // null on Wayland — the Listening page's "Hold … to talk" hint.
    assert.equal(body.voice.keys, HOTKEYS_OK ? EXPECTED_TALK_KEYS : null);
    // gameMode reads null where the hands helper is missing (HANDS_OK), else the sidebar state.
    assert.equal(body.gameMode, HANDS_OK ? true : null);
    assert.deepEqual(body.login, { on: false });
    assert.equal(body.notchReal, false);
  });
});

test('the wave-2 settings round-trip: setSettings writes, readSettings shows them', async () => {
  const b = mirrorBridge();
  await withServer(b.lanConfig, async (port) => {
    // speechVolume: whole percents inside 0-100 — the desktop's clamp, ladder edges included.
    for (const v of [40, 0, 100, 7]) {
      assert.equal((await postJson(port, '/api/settings', { speechVolume: v })).status, 200);
      assert.equal((await settingsOf(port)).speechVolume, v);
    }
    // size: the SIZES guard decides what the bridge stores; the route's SIZE_IDS uses the
    // same pointer gate, so 'cursor' is a 200 round-trip where the pointer is visible and a
    // 400 at the edge where it is not (Wayland).
    assert.equal((await postJson(port, '/api/settings', { size: 'small' })).status, 200);
    assert.equal((await settingsOf(port)).size, 'small');
    const cur = await postJson(port, '/api/settings', { size: 'cursor' });
    if (POINTER_OK) {
      assert.equal(cur.status, 200);
      assert.equal((await settingsOf(port)).size, 'cursor');
    } else {
      assert.equal(cur.status, 400);
      assert.equal((await settingsOf(port)).size, 'small');
    }
    // notch: 'spread' needs a physical notch (the desktop's notch_spread gate) — with none,
    // the write is accepted but not stored, like the desktop ignoring the menu id.
    assert.equal((await postJson(port, '/api/settings', { notch: 'drop' })).status, 200);
    assert.equal(b.cfg.notch, 'drop');
    assert.equal((await postJson(port, '/api/settings', { notch: 'spread' })).status, 200);
    assert.equal(b.cfg.notch, 'drop'); // ignored: this mirror has no notch
    // gameMode: HANDS_OK-gated like the desktop's gamemode item — the wanted state, not a toggle.
    assert.equal((await postJson(port, '/api/settings', { gameMode: true })).status, 200);
    if (HANDS_OK) {
      assert.equal((await settingsOf(port)).gameMode, true);
      assert.equal((await postJson(port, '/api/settings', { gameMode: false })).status, 200);
      assert.equal((await settingsOf(port)).gameMode, false);
      assert.equal(b.cfg.gameSidebar, false);
    } else {
      // No hands helper: the key reads as null and the write changes nothing.
      assert.equal((await settingsOf(port)).gameMode, null);
      assert.equal(b.cfg.gameSidebar, undefined);
    }
    // login: setLogin(!!v) — the mirror applies each ask at once (the shell echoes it back).
    assert.equal((await postJson(port, '/api/settings', { login: true })).status, 200);
    assert.deepEqual(b.loginAsks, [true]);
    assert.deepEqual((await settingsOf(port)).login, { on: true });
    assert.equal((await postJson(port, '/api/settings', { login: false })).status, 200);
    assert.deepEqual(b.loginAsks, [true, false]);
  });
});

test('notch: spread stores on a notched screen and resolves through pickNotch', async () => {
  const b = mirrorBridge({ notchScreen: true });
  await withServer(b.lanConfig, async (port) => {
    assert.equal((await postJson(port, '/api/settings', { notch: 'spread' })).status, 200);
    assert.equal(b.cfg.notch, 'spread');
    assert.equal((await settingsOf(port)).notch, 'spread'); // notchMode(): spread stays spread
    assert.equal((await postJson(port, '/api/settings', { notch: 'off' })).status, 200);
    assert.equal(b.cfg.notch, 'off');
    assert.equal((await settingsOf(port)).notch, 'off');
  });
});

test('an unsupported login host reads as null and the write still goes through', async () => {
  const b = mirrorBridge({ loginSupported: false });
  await withServer(b.lanConfig, async (port) => {
    assert.equal((await settingsOf(port)).login, null); // the mobile Settings page hides the row
    assert.equal((await postJson(port, '/api/settings', { login: true })).status, 200);
    assert.deepEqual(b.loginAsks, [true]); // setLogin still asks the shell, like the desktop
  });
});

test('GET /api/shortcuts answers the bridge body (wired: no longer 501)', async () => {
  const b = mirrorBridge();
  await withServer(b.lanConfig, async (port) => {
    const res = await get(port, '/api/shortcuts');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.os, OS_ID);
    if (!HOTKEYS_OK) {
      // Wayland: no app can hold global keys, so the page shows the commands to bind instead.
      assert.equal(body.shortcuts, null);
      assert.equal(body.writeKeys, null);
      assert.ok(body.bind != null && typeof body.bind.talk === 'string');
      return;
    }
    assert.equal(body.shortcuts.talk.value, 'control+option'); // the default pair, sorted
    assert.deepEqual(
      body.shortcuts.talk.pairs,
      talkChords(process.platform).map((c) => [sortMods(c).join('+'), pairWords(c)]),
    );
    // The Other-keys rows follow SNAP_OK like panelState does (the snap row needs the helper).
    assert.deepEqual(
      body.shortcuts.keys.map((k) => k.id),
      ['summon', ...(SNAP_OK ? ['snap'] : []), 'list'],
    );
    assert.ok(body.shortcuts.keys.every((k) => typeof k.words === 'string' && k.words !== ''));
    // The default tap: nothing saved, so writeChord resolves the first offered pair that the
    // talk keys are not using ('off' only once it was explicitly saved).
    const resolvedWrite = writeChord(process.platform, ['control', 'option'], undefined);
    assert.equal(body.writeKeys.value, resolvedWrite ? sortMods(resolvedWrite).join('+') : 'off');
    assert.deepEqual(
      body.writeKeys.pairs,
      writeChords(process.platform)
        .filter((c) => !samePair(c, ['control', 'option']))
        .map((c) => [sortMods(c).join('+'), pairWords(c)]),
    );
    assert.equal(body.bind, null);
    if (!MAC) assert.equal(body.shortcuts.highlight, null);
    else assert.ok(body.shortcuts.highlight != null);
  });
});

test('POST /api/shortcuts applies, saves and reports conflicts exactly like the desktop', async () => {
  const b = mirrorBridge();
  await withServer(b.lanConfig, async (port) => {
    const res = await postJson(port, '/api/shortcuts', { talk: 'control+shift' });
    if (!HOTKEYS_OK) {
      // The bridge refuses where no app can hold global keys: the route shows it as a 400.
      assert.equal(res.status, 400);
      assert.match((await res.json()).error.message, /global shortcuts/);
      assert.equal(b.shortcutWrites.length, 1);
      return;
    }
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.shortcuts.talk.value, 'control+shift');
    // Saved like the desktop's saveKeys: the pair as a modifier array. (The tap's resolved
    // default depends on the platform's offered chords, so only the talk pick is pinned here.)
    assert.deepEqual(b.cfg.keys.talk, ['control', 'shift']);
    // The tap turns off, then takes a pair the talk keys are not using.
    assert.equal((await postJson(port, '/api/shortcuts', { write: 'off' })).status, 200);
    assert.equal(b.cfg.keys.write, 'off');
    assert.equal((await postJson(port, '/api/shortcuts', { write: 'control+option' })).status, 200);
    assert.deepEqual(b.cfg.keys.write, ['control', 'option']);
    // Picking the pair the tap has swaps the two (applyKeys' rule, like the desktop's).
    assert.equal((await postJson(port, '/api/shortcuts', { talk: 'control+option' })).status, 200);
    assert.deepEqual(b.cfg.keys.talk, ['control', 'option']);
    assert.deepEqual(b.cfg.keys.write, ['control', 'shift']); // the old talk pair moved over
    body = await (await get(port, '/api/shortcuts')).json();
    const swapped = writeChord(process.platform, ['control', 'option'], ['control', 'shift']);
    assert.equal(body.writeKeys.value, swapped ? sortMods(swapped).join('+') : 'off');
    // A fresh accelerator write saves (the rebind form's wire form).
    assert.equal(
      (await postJson(port, '/api/shortcuts', { list: 'Control+Shift+KeyJ' })).status,
      200,
    );
    assert.equal(b.cfg.keys.list, 'Control+Shift+KeyJ');
    // The conflicts, each with the desktop's exact message — and nothing saved on a failure.
    // (summon collides with the untouched snap row's accelerator.)
    const dup = await postJson(port, '/api/shortcuts', {
      summon: process.platform === 'win32' ? 'Control+Shift+KeyA' : 'Control+Alt+KeyA',
    });
    assert.equal(dup.status, 400);
    assert.equal(
      (await dup.json()).error.message,
      'That shortcut is already used for something else here.',
    );
    const badPair = await postJson(port, '/api/shortcuts', { talk: 'shift+shift' });
    assert.equal(badPair.status, 400);
    assert.equal((await badPair.json()).error.message, 'Pick two different modifier keys.');
    // shift+command is on no platform's type-to-ask list: 'Pick one of the pairs shown.'
    const notOffered = await postJson(port, '/api/shortcuts', { write: 'shift+command' });
    assert.equal(notOffered.status, 400);
    assert.equal((await notOffered.json()).error.message, 'Pick one of the pairs shown.');
    const noMod = await postJson(port, '/api/shortcuts', { summon: 'Shift+KeyS' });
    assert.equal(noMod.status, 400);
    assert.equal(
      (await noMod.json()).error.message,
      'Use at least one of Control, Option or Command, plus a key.',
    );
    assert.equal(b.cfg.keys.summon, DEFAULT_KEYS_MIRROR.summon); // the failures saved nothing
    assert.deepEqual(b.cfg.keys.talk, ['control', 'option']);
  });
});

test('POST /api/voice/clone resolves trained and failed against the stubbed bridge', async () => {
  // Fixture bytes, never logged: a short RIFF-ish sample the stub "trains" on.
  const sample = Buffer.from('RIFF-fixture-sample').toString('base64');
  const b = mirrorBridge();
  await withServer(b.lanConfig, async (port) => {
    const res = await postJson(port, '/api/voice/clone', {
      files: [{ name: 'sample.wav', data: sample }],
      title: 'My voice',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { state: 'trained', id: 'v9' });
    assert.deepEqual(b.cloneCalls, [
      { files: [{ name: 'sample.wav', data: sample }], title: 'My voice' },
    ]);
    // The trained id becomes the reply voice: the Speaking page reads it back.
    assert.equal(b.cfg.fishClonedVoice, 'v9');
    assert.equal((await settingsOf(port)).fishClonedVoice, 'v9');
  });
  // A failed clone is a 200 result the row renders, and the reply voice only changes on trained.
  const f = mirrorBridge({
    cloneResult: { state: 'failed', detail: 'Fish Audio could not train that sample.' },
  });
  await withServer(f.lanConfig, async (port) => {
    const res = await postJson(port, '/api/voice/clone', {
      files: [{ name: 'a.wav', data: 'UklGRgAAAABJTHZRQYw=' }],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      state: 'failed',
      detail: 'Fish Audio could not train that sample.',
    });
    assert.equal(f.cfg.fishClonedVoice, null);
    assert.equal((await settingsOf(port)).fishClonedVoice, null);
  });
});

// ── 2. the source-pinned wiring (sidekick.mjs boots on import — the house pattern) ─────────

test('the sidekick wiring is pinned in source and mirrors its desktop precedents', () => {
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const flat = (s) => s.replace(/\s+/g, ' ');
  // The readSettings slice: the exposures the mobile views read.
  const rsAt = src.indexOf('readSettings: () => ({');
  assert.ok(rsAt >= 0, 'readSettings exists in sidekick.mjs');
  const readSettings = flat(
    src.slice(rsAt, src.indexOf('setSettings: async (patch = {}) => {', rsAt)),
  );
  for (const exposure of [
    'size: sizeNow(), sizes: SIZES,',
    'speechVolume: config.speechVolume ?? 100,',
    'fishClonedVoice: config.fishClonedVoice,',
    'keys: HOTKEYS_OK ? talkSymbols() : null,',
  ])
    assert.ok(readSettings.includes(exposure), `readSettings exposes ${exposure}`);
  // The setSettings slice through the bridges: the five wave-2 branches and the three methods.
  const setAt = src.indexOf('setSettings: async (patch = {}) => {');
  const bridges = flat(src.slice(setAt, src.indexOf('const lanCtl = lanControl({', setAt)));
  for (const fragment of [
    // notch: the desktop's notch_spread gate, then its notchUi()/voiceConfig() refresh.
    "patch.notch != null && (patch.notch !== 'spread' || notchScreen)",
    'config.notch = patch.notch; notchUi(); voiceConfig();',
    // gameMode: HANDS_OK-gated, the wanted state, and the overlay told right away.
    'HANDS_OK && patch.gameMode != null',
    'config.gameSidebar = !!patch.gameMode; gameModeTick().catch(() => {});',
    // login: the guide's set_login shape.
    'setLogin(!!patch.login)',
    // size: the desktop's SIZES guard and its overlay frame.
    'patch.size != null && SIZES.some(([s]) => s === patch.size)',
    "ui({ kind: 'size', size: config.size });",
    // speechVolume: the desktop's speechvolume: clamp, verbatim math.
    'Math.max(0, Math.min(100, Math.round(Number(patch.speechVolume) || 0)))',
    // readShortcuts: panelState's shortcuts block (os line, chords, Wayland bind).
    'readShortcuts: () => ({',
    "os: MAC ? 'mac' : process.platform === 'win32' ? 'win' : LINUX ? 'linux' : 'other',",
    'talkChords(process.platform).map',
    'writeChords(process.platform)',
    'highlight: MAC ? highlightKeys() : null,',
    'bind: HOTKEYS_OK ? null : BIND,',
    // setShortcuts: the onMenu conversion and applyKeys' answer.
    'setShortcuts: async (patch = {}) => {',
    'if (!HOTKEYS_OK)',
    "patch.talk.split('+')",
    "patch.write === 'off' ? 'off' : patch.write.split('+')",
    "for (const which of ['summon', 'snap', 'list'])",
    'return applyKeys(m);',
    // cloneVoice: the desktop's flow, resolved for the route.
    'cloneVoice: (m) => cloneFishVoice(m),',
    // git: the Workspace card rides the same instance the desktop console handlers use (S2).
    'git: gitWorkspace,',
  ])
    assert.ok(bridges.includes(fragment), `the wiring contains ${fragment}`);
  // The desktop precedents the bridge mirrors are untouched (drift guard).
  for (const precedent of [
    "id === 'write:off' ? 'off' : id.slice(6).split('+')", // onMenu write:
    "id.slice(5).split('+')", // onMenu talk:
    'Math.max(0, Math.min(100, Math.round(Number(id.slice(13)) || 0)))', // onMenu speechvolume:
    "id === 'gamemode' && HANDS_OK", // onMenu gamemode:
    'config.gameSidebar = config.gameSidebar === false;', // the desktop toggles; the phone sets
    'setLogin(!!m.on)', // onGuide set_login
    "id === 'notch_spread' && notchScreen", // onMenu notch gate
    "id.startsWith('size:') && SIZES.some(([s]) => s === id.slice(5))", // onMenu size guard
    "cloneFishVoice(m).catch((e) => console.error('voiceclone', e));", // the desktop handler
  ])
    assert.ok(flat(src).includes(precedent), `the desktop precedent survives: ${precedent}`);
  // cloneFishVoice: the report seam, the outcome helper and the ~30 s Fish poll stay.
  const cfAt = src.indexOf('async function cloneFishVoice(');
  assert.ok(cfAt >= 0, 'cloneFishVoice exists in sidekick.mjs');
  const clone = flat(src.slice(cfAt, src.indexOf('aimSpeaker(tts().id);', cfAt)));
  for (const fragment of [
    'async function cloneFishVoice(m, report = ui) {',
    'const outcome = (frame) => { report(frame); const { kind, ...result } = frame; return result; };',
    "report({ kind: 'voiceclone', state: 'cloning' });",
    "for (let i = 0; i < 20 && state !== 'trained' && state !== 'failed'; i++)",
    'setTimeout(r, 1500)', // 20 × 1500 ms ≈ the desktop's 30 s poll
    "return outcome({ kind: 'voiceclone', state: 'trained', id: made.id });",
    "detail: e?.message || 'The clone failed.',",
  ])
    assert.ok(clone.includes(fragment), `cloneFishVoice contains ${fragment}`);
});

test('the remote-access wiring is pinned: actions, the lazy tunnel import, the seam and the quit close', () => {
  const lan = fs.readFileSync(new URL('../lancontrol.mjs', import.meta.url), 'utf8');
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const flat = (s) => s.replace(/\s+/g, ' ');
  const flatLan = flat(lan);
  // The wire actions ride the same lan_control dispatch as the LAN toggle.
  assert.ok(
    flatLan.includes(
      "const LAN_ACTIONS = ['status', 'enable', 'disable', 'reset', 'remote-start', 'remote-stop'];",
    ),
    'the action allow-list carries remote-start / remote-stop',
  );
  assert.ok(
    flatLan.includes(
      "const LAN_METHODS = { 'remote-start': 'remoteStart', 'remote-stop': 'remoteStop' };",
    ),
    'the dashed actions map onto the camelCase methods',
  );
  // The tunnel module is lazy: imported inside the remote-start path behind the tunnelImpl seam,
  // never at the top level — a boot-time import would load tunnel.mjs (and with it the data-dir
  // migration) for every sidekick run and break the offline tests' injection seam.
  assert.ok(!/^import[^\n]*tunnel\.mjs/m.test(lan), 'tunnel.mjs is never a top-level import');
  assert.ok(
    flatLan.includes("const mod = tunnelImpl ?? (tunnelMod ??= await import('./tunnel.mjs'));"),
    'the module resolves lazily behind the tunnelImpl seam',
  );
  // status() mirrors the lifecycle but never the token; remoteUrl (token inside) only rides the
  // action results that already hand it out once.
  assert.ok(flatLan.includes('remote: remoteStatus()'), 'status() mirrors the tunnel lifecycle');
  assert.ok(flatLan.includes('/m/#token='), 'remoteUrl is <tunnel url>/m/#token=<token>');
  const stAt = lan.indexOf('const status = () => ({');
  assert.ok(stAt >= 0, 'status() exists in lancontrol.mjs');
  const stSlice = lan.slice(stAt, lan.indexOf('});', stAt));
  assert.ok(!stSlice.includes('remoteUrl'), 'status() never carries remoteUrl');
  assert.ok(
    flatLan.includes('remoteUrl: remoteUrlFor(token)'),
    'the pairing payloads carry remoteUrl',
  );
  // sidekick: the dispatch is untouched, and the quit path closes lan control (tunnel included),
  // so an app restart never orphans a cloudflared child.
  assert.ok(
    flat(src).includes('handleLanControl(m, lanCtl)'),
    'the lan_control dispatch is intact',
  );
  assert.ok(
    flat(src).includes('lanCtl.close().catch(() => {});'),
    'the quit handler closes lan control',
  );
});
