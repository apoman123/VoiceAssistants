// Listening (#/listening): the phone's Listening page — the desktop panel's Talking
// and Hands-free tabs (showcase/panel/panel.js listeningPage()) over the LAN settings
// API. The use case is configuring the DESKTOP from the phone: every toggle and the
// microphone pick edit the desktop's voice settings through /api/settings.
//
// Phone adaptations (deliberate, vs. the desktop panel):
//   - No global-hotkey capture: talk keys are held on the computer's keyboard, so the
//     page shows the current binding (when the desktop reports it) and points at the
//     desktop panel instead of offering a capture UI.
//   - The wake-word name is typed inline (the desktop opens a dialog for it).
//   - Mute-while-talking is read-only on a Mac and the Speak-in picker is skipped:
//     the LAN write allowlist omits both on purpose (lan.mjs: desktop-bound controls).
//   - The voice-model download trigger stays on the desktop (sidekick.mjs setSettings:
//     enabling voice must not pull gigabytes over the LAN unasked); the page only
//     shows download status when the desktop reports it.
//
// THEME: built on the THEME.md §3 vocabulary (view-heading/filter-chips/row/group/
// switch-toggle/chat-profile-select/warn-note/chat-error); the whole toggle ROW is
// the role="switch" tap target (≥44px) with the .switch-toggle knob as decoration —
// a deliberate touch-target deviation from §4.4's literal reading, reported.

import { createApi } from '../lib/api.js';
import { el, errorBlock, group, loadingBlock } from '../lib/ui.js';

const api = createApi();

// ── API notes (lib/api.js is read-only here; report gaps, do not patch it) ──────
// Every read and write this page needs already exists:
//   api.settings()    GET  /api/settings → { voice: {…} | null, … }
//   api.setSettings() POST /api/settings → a patch of the phone-writable keys
// The LAN allowlist (lan.mjs SETTINGS_VALIDATORS) mirrors the sidekick menu ids:
//   voice←'voice', autoListen←'autolisten', listenEvery←'listenevery',
//   listenSecs←'listensecs:<n>', snoozeListen←'snoozelisten', wakeWord←'wakeword',
//   wakeName←'wakename', mic←'mic:<id>'.
//
// GAP (reported; the page degrades gracefully until the desktop exposes it):
//   GET /api/settings → voice.keys — the current talk-key binding as symbols
//   (sidekick talkSymbols(), e.g. "Ctrl+Alt"; null when hotkeys are unavailable),
//   which the desktop turns into its "Hold Ctrl+Alt to talk" hint. readSettings()
//   omits the field today, so normalizeVoice() keeps it when it appears and the
//   Talking tab falls back to "Press your talk shortcut to talk" + the adaptation
//   note below the group. Intended shape: voice.keys: string | null.

/** The two tabs of the desktop Listening page, in display order: [id, label]. */
export const TABS = [
  ['talking', 'Talking'],
  ['handsfree', 'Hands-free'],
];

/** The default tab (the desktop's first tab). */
export const DEFAULT_TAB = 'talking';

// The tab last picked on this page: it survives navigation (the router swaps nodes,
// the module lives on) so a write-triggered refetch lands back on the same tab.
let lastTab = DEFAULT_TAB;

/**
 * PURE: the tab id a route param names, or null when it names none.
 * @param {string|undefined|null} param
 * @returns {'talking'|'handsfree'|null}
 */
export function parseTabParam(param) {
  const id = String(param ?? '').toLowerCase();
  return TABS.some(([t]) => t === id) ? id : null;
}

/**
 * PURE: shape the desktop's voice object into the fields this page renders.
 * A null/non-object voice (the desktop has no voice input) stays null. Everything
 * else is coerced defensively — a field the server does not send reads as off/empty,
 * never as a crash. `keys` is the documented gap above: kept when present.
 * @param {object|null} v the raw voice object from GET /api/settings
 */
export function normalizeVoice(v) {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return null;
  const mics = (Array.isArray(v.mics) ? v.mics : [])
    .map((m) =>
      typeof m === 'string'
        ? { id: m, name: m }
        : m != null && typeof m === 'object' && typeof m.id === 'string'
          ? { id: m.id, name: typeof m.name === 'string' ? m.name : m.id }
          : null,
    )
    .filter(Boolean);
  return {
    on: v.on === true,
    keys: typeof v.keys === 'string' && v.keys !== '' ? v.keys : null,
    mac: v.mac === true,
    mute: v.mute === true,
    wake: v.wake === true,
    wakeWord: v.wakeWord === true,
    wakeName: typeof v.wakeName === 'string' ? v.wakeName : '',
    autoListen: v.autoListen === true,
    listenEvery: v.listenEvery === true,
    listenSecs: Number.isInteger(v.listenSecs) ? v.listenSecs : null,
    listenChoices: (Array.isArray(v.listenChoices) ? v.listenChoices : []).filter((n) =>
      Number.isInteger(n),
    ),
    snoozeListen: v.snoozeListen === true,
    mic: typeof v.mic === 'string' ? v.mic : '',
    mics,
    micAuto: typeof v.micAuto === 'string' ? v.micAuto : '',
    download:
      v.download != null && typeof v.download === 'object' && !Array.isArray(v.download)
        ? v.download
        : null,
  };
}

/**
 * PURE: the Voice control toggle's hint — the desktop's chain (panel.js
 * listeningPage()): the model download when one is pending, else the talk keys,
 * else the generic shortcut line.
 * @param {object} v a normalizeVoice() result
 */
export function voiceHint(v) {
  if (v.download != null) {
    if (v.download.status === 'downloading') {
      const pct = Number.isInteger(v.download.pct) ? v.download.pct : 0;
      return `Downloading the voice model… ${pct}%`;
    }
    if (v.download.status === 'error') return 'The download failed';
    if (typeof v.download.size === 'string' && v.download.size !== '') {
      return `Needs a ${v.download.size} download`;
    }
  }
  return v.keys != null ? `Hold ${v.keys} to talk` : 'Press your talk shortcut to talk';
}

/**
 * PURE: the desktop's `needs()` — a hands-free hint reads as off when the Voice
 * control master is off.
 * @param {object} v a normalizeVoice() result
 * @param {string} hint the hint to show when voice control is on
 */
export function needs(v, hint) {
  return v.on ? hint : 'Needs Voice control on';
}

/**
 * PURE: the microphone select's options — Automatic (naming what it uses now, the
 * desktop's `Automatic (…)` label), one per mic, and the desktop's unplugged-pick
 * row when the stored mic is no longer listed. Each: { value, label, selected }.
 * @param {object} v a normalizeVoice() result
 */
export function micOptions(v) {
  const opts = [
    {
      value: '',
      label: v.micAuto !== '' ? `Automatic (${v.micAuto})` : 'Automatic',
      selected: v.mic === '',
    },
  ];
  for (const m of v.mics) {
    opts.push({ value: m.id, label: m.name, selected: m.id === v.mic });
  }
  if (v.mic !== '' && !v.mics.some((m) => m.id === v.mic)) {
    opts.push({ value: v.mic, label: 'Picked mic (unplugged, using automatic)', selected: true });
  }
  return opts;
}

/** A section heading: the small label above a group (the settings.js convention). */
function heading(text) {
  return el('div', { class: 'view-heading' }, el('h2', { text }));
}

/** A hidden inline error slot; a failed write puts the server's message in it. */
function errorSlot() {
  return el('div', { class: 'chat-error', style: 'margin: 0.5rem 0.875rem', hidden: true });
}

/** Reveal a row's error slot with the server's message from a failed write. */
function showRowError(slot, err) {
  slot.hidden = false;
  slot.textContent = err?.message ?? 'The change failed. Try again.';
}

/**
 * One settings row with a switch — the page's workhorse. The WHOLE row is the tap
 * target (.row is ≥44px); the switch-toggle span is decoration mirroring the
 * desktop's switch. The write follows the settings.js pattern: disable, POST the
 * flipped value through api.setSettings, refetch + replace this page on success, or
 * surface the server's message inline and re-enable on failure.
 * @param {object} spec { label, hint, on, patch, param, root, k }
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function toggleRow({ label, hint, on, patch, param, root, k }) {
  const err = errorSlot();
  const row = el(
    'button',
    {
      class: 'row',
      type: 'button',
      role: 'switch',
      'aria-checked': String(on),
      'aria-label': label,
      'data-k': k,
      onclick: async () => {
        row.disabled = true; // one write per tap; the refetch replaces the row anyway
        try {
          await api.setSettings(patch);
          root.replaceWith(await render(param));
        } catch (e) {
          showRowError(err, e);
          row.disabled = false;
        }
      },
    },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: label }),
      // el() skips a null text prop, so a hint-less row simply has no meta line.
      el('span', { class: 'row-meta', text: hint }),
    ),
    el(
      'span',
      { class: 'row-side' },
      el('span', { class: `switch-toggle${on ? ' on' : ''}`, 'aria-hidden': 'true' }),
    ),
  );
  return [row, err];
}

/**
 * The Microphone row: a select of micOptions(); changing it writes { mic: value }
 * ('' is automatic). The desktop keeps a pick while its mic is unplugged.
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function micRow(v, param, root) {
  const err = errorSlot();
  const select = el(
    'select',
    {
      class: 'chat-profile-select',
      style: 'width: 100%; margin-top: 0.375rem',
      'aria-label': 'Microphone',
      'data-k': 'mic',
      onchange: async (event) => {
        select.disabled = true;
        try {
          await api.setSettings({ mic: event.target.value });
          root.replaceWith(await render(param));
        } catch (e) {
          showRowError(err, e);
          select.disabled = false;
        }
      },
    },
    ...micOptions(v).map((o) =>
      el('option', { value: o.value, text: o.label, selected: o.selected }),
    ),
  );
  const row = el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Microphone' }),
      select,
    ),
  );
  return [row, err];
}

/**
 * The read-only voice-model download row — shown only when the desktop reports a
 * pending download. Starting the download stays on the computer (see header).
 * @param {object} v a normalizeVoice() result
 */
function downloadRow(v) {
  const d = v.download;
  const [tone, chip] =
    d.status === 'downloading'
      ? ['accent', Number.isInteger(d.pct) ? `${d.pct}%` : '…']
      : d.status === 'error'
        ? ['red', 'Failed']
        : ['yellow', typeof d.size === 'string' && d.size !== '' ? d.size : 'Needed'];
  const meta =
    d.status === 'downloading'
      ? 'Downloading the voice model on the computer.'
      : d.status === 'error'
        ? 'The download failed — start it on the computer.'
        : 'Start the download on the computer.';
  return el(
    'div',
    { class: 'row', 'data-k': 'voicedl' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Voice model' }),
      el('span', { class: 'row-meta', text: meta }),
    ),
    el('span', { class: 'row-side' }, el('span', { class: 'chip', 'data-tone': tone, text: chip })),
  );
}

/**
 * The read-only mute row on a Mac: the desktop can write it, the phone cannot (the
 * LAN allowlist omits mute-while-talking on purpose), so the state shows with a
 * pointer to the computer. The meta stays short — .row-meta ellipses at 400px.
 * @param {object} v a normalizeVoice() result
 */
function muteRow(v) {
  return el(
    'div',
    { class: 'row', 'data-k': 'mutetalk' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Mute Mac while talking' }),
      el('span', {
        class: 'row-meta',
        text: `Set on the computer — currently ${v.mute ? 'on' : 'off'}.`,
      }),
    ),
  );
}

/**
 * The "Mic waits for you" chips: one per listenChoices value, the current one
 * pressed; a chip writes { listenSecs: n } (the LAN edge validates the whole
 * number, so the chips carry it raw).
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function listenSecsRow(v, param, root) {
  const err = errorSlot();
  const chips = v.listenChoices.map((secs) =>
    el('button', {
      class: 'filter-chip',
      type: 'button',
      'aria-pressed': String(String(secs) === String(v.listenSecs)),
      'aria-label': `Mic waits for you: ${secs} s`,
      'data-k': `listensecs-${secs}`,
      text: `${secs} s`,
      onclick: async (event) => {
        if (String(secs) === String(v.listenSecs)) return; // already selected: no write
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await api.setSettings({ listenSecs: secs });
          root.replaceWith(await render(param));
        } catch (e) {
          showRowError(err, e);
          button.disabled = false;
        }
      },
    }),
  );
  const row = el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Mic waits for you' }),
      el('span', { class: 'filter-chips', style: 'margin: 0.375rem 0 0' }, ...chips),
    ),
  );
  return [row, err];
}

/**
 * The wake-word name row: a text field plus Save writing { wakeName: value } — the
 * phone's inline stand-in for the desktop's dialog. The server validates the name,
 * so a 400 shows its message inline instead of refetching.
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function wakeNameRow(v, param, root) {
  const err = errorSlot();
  const input = el('input', {
    class: 'composer-input',
    type: 'text',
    'aria-label': 'Wake word name',
    'data-k': 'wakename',
    value: String(v.wakeName ?? ''),
    placeholder: 'Jarvis',
    autocomplete: 'off',
  });
  const save = el('button', {
    class: 'composer-send',
    type: 'button',
    'data-k': 'wakename-save',
    text: 'Save',
    onclick: async () => {
      save.disabled = true;
      input.disabled = true;
      try {
        await api.setSettings({ wakeName: input.value.trim() });
        root.replaceWith(await render(param));
      } catch (e) {
        showRowError(err, e);
        save.disabled = false;
        input.disabled = false;
      }
    },
  });
  const row = el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Wake word name' }),
      el('span', { class: 'row-meta', text: `Say “Hey ${v.wakeName || 'Jarvis'}” to talk.` }),
      el('span', { style: 'display: flex; gap: 0.5rem; margin-top: 0.375rem' }, input, save),
    ),
  );
  return [row, err];
}

/**
 * The Talking tab's rows: the Voice control master (with the download/talk-key
 * hint), the pending-download status when reported, the mic picker when the
 * desktop lists mics, and the read-only mute row on a Mac.
 * Mirrors panel.js listeningPage()'s talking branch, minus the desktop-bound
 * Speak-in picker.
 */
function talkingRows(v, param, root) {
  const rows = [
    ...toggleRow({
      label: 'Voice control',
      hint: voiceHint(v),
      on: v.on,
      patch: { voice: !v.on },
      param,
      root,
      k: 'voice',
    }),
  ];
  if (v.download != null) rows.push(downloadRow(v));
  if (v.mics.length > 0) rows.push(...micRow(v, param, root));
  if (v.mac) rows.push(muteRow(v));
  return rows;
}

/**
 * The Hands-free tab's rows: Auto-listen, the after-every-reply + mic-waits block
 * (only while auto-listen is on and the desktop offers choices), listen-after-
 * reminders, and the wake word (toggle + inline name) when the desktop supports it.
 * Mirrors panel.js listeningPage()'s hands-free branch.
 */
function handsfreeRows(v, param, root) {
  const rows = [
    ...toggleRow({
      label: 'Auto-listen',
      hint: needs(
        v,
        v.listenEvery
          ? 'Mic opens after every spoken reply.'
          : 'Mic opens when I ask you something.',
      ),
      on: v.autoListen,
      patch: { autoListen: !v.autoListen },
      param,
      root,
      k: 'autolisten',
    }),
  ];
  if (v.autoListen && v.listenChoices.length > 0) {
    rows.push(
      ...toggleRow({
        label: 'After every reply',
        hint: needs(v, 'Not just questions, so you can keep talking.'),
        on: v.listenEvery,
        patch: { listenEvery: !v.listenEvery },
        param,
        root,
        k: 'listenevery',
      }),
    );
    rows.push(...listenSecsRow(v, param, root));
  }
  rows.push(
    ...toggleRow({
      label: 'Listen after reminders',
      hint: needs(v, 'Mic opens after a reminder, so you can say “snooze 10 minutes”.'),
      on: v.snoozeListen,
      patch: { snoozeListen: !v.snoozeListen },
      param,
      root,
      k: 'snoozelisten',
    }),
  );
  if (v.wake) {
    rows.push(
      ...toggleRow({
        label: 'Wake word',
        hint: needs(v, `Say “Hey ${v.wakeName || 'Jarvis'}” to talk. Mic stays on.`),
        on: v.wakeWord,
        patch: { wakeWord: !v.wakeWord },
        param,
        root,
        k: 'wakeword',
      }),
    );
    rows.push(...wakeNameRow(v, param, root));
  }
  return rows;
}

/**
 * The tab strip: one filter chip per tab (the 44px tap target comes from the chip's
 * pseudo-element), the current one pressed. Picking re-renders the page from the
 * loaded state — no refetch, mirroring the desktop's in-panel tab switch.
 */
function tabStrip(tab, v, param, root) {
  return el(
    'div',
    { class: 'filter-chips', role: 'tablist', 'aria-label': 'Listening tabs' },
    ...TABS.map(([id, label]) =>
      el('button', {
        class: 'filter-chip',
        type: 'button',
        role: 'tab',
        'aria-selected': String(id === tab),
        'aria-pressed': String(id === tab),
        'data-tab': id,
        text: label,
        onclick: () => {
          lastTab = id;
          root.replaceChildren(pageNode(v, id, param, root));
        },
      }),
    ),
  );
}

/** The adaptation note under the Talking tab: keys live on the computer. */
function hotkeyNote(v) {
  return el('p', {
    class: 'warn-note',
    'data-k': 'hotkey-note',
    text:
      v.keys != null
        ? `Talk keys are captured on the computer — hold ${v.keys} to talk. Change them in the desktop panel's Shortcuts page.`
        : 'Talk keys are captured on the computer; this page cannot press them. The desktop reports the current binding here once it exposes it — change keys in the desktop panel.',
  });
}

/**
 * The whole page for one normalized voice state: heading, tab strip, the tab's
 * rows in a group, then the Talking tab's adaptation note. A null voice (no voice
 * input on the desktop) collapses to the heading + one note, like the desktop's
 * unavailable branch.
 */
function pageNode(v, tab, param, root) {
  const kids = [heading('Listening')];
  if (v == null) {
    kids.push(
      el('p', {
        class: 'warn-note',
        text: 'Voice input isn’t available on this computer.',
      }),
    );
    return el('div', {}, ...kids);
  }
  kids.push(tabStrip(tab, v, param, root));
  const rows = tab === 'handsfree' ? handsfreeRows(v, param, root) : talkingRows(v, param, root);
  kids.push(el('div', { role: 'tabpanel', 'aria-label': tab }, group(...rows)));
  if (tab !== 'handsfree') kids.push(hotkeyNote(v));
  return el('div', {}, ...kids);
}

/**
 * Render the Listening view: loadingBlock() while the fetch is in flight, the
 * Talking/Hands-free page on success, errorBlock with retry on failure. `param` may
 * name the tab ('talking'/'handsfree'); otherwise the last picked tab is kept.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  const fill = async () => {
    try {
      const body = await api.settings();
      const v = normalizeVoice(body.voice);
      const tab = parseTabParam(param) ?? lastTab;
      root.replaceChildren(pageNode(v, tab, param, root));
    } catch (err) {
      // Retry re-runs render and swaps this root for the fresh one, so the error
      // panel's button works from inside the page.
      root.replaceChildren(errorBlock(err, async () => root.replaceWith(await render(param))));
    }
  };
  void fill();
  return root;
}
