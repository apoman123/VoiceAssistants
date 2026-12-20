// Shortcuts (#/shortcuts): the phone mirror of the desktop panel's Shortcuts page
// (showcase/panel/panel.js, shortcutsPage()). Same sections and use cases — the Talk
// keys, the Type-to-me tap and the rebindable Other keys — but every write goes to the
// desktop's config over the LAN, so you can configure your desktop from your phone.
//
// PHONE ADAPTATION (explicit, per the port brief): the desktop records a new key with a
// global keydown listener ("Press Change, then the new keys. Esc cancels."). A phone has
// no global keyboard to capture, so Change opens an inline form instead: type the combo
// ('Ctrl+Alt+S') and Save writes it. parseAccelerator() normalizes typed text to the
// desktop's wire form ('Control+Alt+KeyS') with the same validation the recorder and
// applyKeys() enforce (at least one of Control/Alt/Command plus one key).
//
// THEME: the page rides the THEME.md house vocabulary (group / row / row-title /
// row-meta / filter-chip / view-heading); the only inline styles left are layout
// (the error slot's margin, the chips' margin, the rebind form's flex span), §4.1.
//
// API GAP (one marked adapter below; lib/api.js is NOT edited here — A1 owns it):
// lib/api.js has no shortcuts routes yet, so createShortcutsApi() falls back to the
// documented /api/shortcuts contract and prefers api.js's own helpers the moment they
// land (see pickApiSource).

import { createApi } from '../lib/api.js';
import { el, errorBlock, group, loadingBlock } from '../lib/ui.js';

/** Row labels for the rebindable keys — the desktop's SHORTCUT_LABELS. */
export const SHORTCUT_LABELS = {
  summon: 'Show or hide me',
  snap: 'Ask about an area',
  list: 'Your list',
};

/** The Wayland fallback rows (the desktop's BIND_ROWS): commands to bind in the desktop's key settings. */
export const BIND_ROWS = [
  ['talk', 'Talk to me'],
  ['summon', 'Show or hide me'],
  ['ask', 'Ask me'],
  ['list', 'Your list'],
  ['panel', 'This panel'],
];

// ── The LAN adapter ─────────────────────────────────────────────────────────
//
// INTENDED CONTRACT (mirrors the desktop state message in sidekick.mjs ~:5700 and the
// applyKeys() validation ~:1655; reported as a gap — lib/api.js has no routes for it yet):
//
//   GET /api/shortcuts -> 200 {
//     os: 'mac' | 'win' | 'linux' | 'other',
//     // null on Wayland (no app can hold global keys there); `bind` is set instead:
//     shortcuts: null | {
//       talk: null | { value: <pair id>, pairs: [[<pair id>, <words>], ...] },
//       keys: [{ id: 'summon' | 'snap' | 'list', words: <display accelerator> }],
//       highlight: null | { value, words, note },
//     },
//     writeKeys: null | { value: <pair id> | 'off', pairs: [[<pair id>, <words>], ...] },
//     bind: null | { talk, summon, ask, list, panel }, // Wayland: the commands to copy
//   }
//
//   POST /api/shortcuts   body { talk?, write?, summon?, snap?, list? }
//     talk/write carry a pair id from `pairs` ('off' for write); summon/snap/list carry
//     an accelerator in wire form ('Control+Alt+KeyS').
//     -> 200 the refreshed body (the same shape as GET)
//     -> 400 { error: { code, message } } with applyKeys()'s messages: 'Pick two
//        different modifier keys.', 'That shortcut is already used for something else
//        here.', 'Use at least one of Control, Option or Command, plus a key.'

/**
 * PURE: the api.js helpers when they exist, null otherwise. lib/api.js (A1-owned) does
 * not ship shortcuts routes yet; once it exposes `shortcuts()` / `setShortcuts(patch)`
 * with the contract above, this view uses them instead of the fallback adapter.
 */
export function pickApiSource(client) {
  if (
    client != null &&
    typeof client.shortcuts === 'function' &&
    typeof client.setShortcuts === 'function'
  ) {
    return {
      via: 'api.js',
      get: () => client.shortcuts(),
      set: (patch) => client.setShortcuts(patch),
    };
  }
  return null;
}

/** Resolve the API root the same way createApi does: pinned base > stored desktop URL > page origin. */
function resolveBase(client, opts) {
  if (opts.base != null) return String(opts.base).replace(/\/+$/, '');
  const stored = client.getDesktopUrl();
  if (stored != null) return `${stored.replace(/\/+$/, '')}/api`;
  const origin =
    opts.origin ??
    (typeof globalThis.location !== 'undefined' ? globalThis.location.origin : 'http://localhost');
  return `${String(origin).replace(/\/+$/, '')}/api`;
}

/**
 * Create the shortcuts API for the view: api.js's helpers when they exist (pickApiSource),
 * otherwise one fallback adapter around the documented /api/shortcuts routes below.
 * `fetchImpl`, `storage`, `base` and `origin` pass through to lib/api.js's createApi so
 * tests can inject a fake fetch and storage.
 */
export function createShortcutsApi(opts = {}) {
  const client = createApi(opts);
  return pickApiSource(client) ?? buildAdapterApi(client, opts);
}

/** The fallback adapter: the documented /api/shortcuts routes, normalized exactly like lib/api.js. */
function buildAdapterApi(client, opts) {
  const doFetch = opts.fetchImpl ?? ((...args) => globalThis.fetch(...args));

  async function request(path, { method = 'GET', payload = null } = {}) {
    const headers = { Accept: 'application/json' };
    const token = client.getToken();
    if (token != null) headers.Authorization = `Bearer ${token}`;
    const init = { method, headers };
    if (payload != null) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(payload);
    }
    let res;
    try {
      res = await doFetch(`${resolveBase(client, opts)}${path}`, init);
    } catch (err) {
      if (err != null && err.name === 'AbortError') {
        const e = new Error('Request aborted.');
        e.code = 'aborted';
        e.status = 0;
        e.name = 'AbortError';
        throw e;
      }
      const e = new Error('Could not reach the desktop server.');
      e.code = 'network';
      e.status = 0;
      throw e;
    }
    const text = await res.text().catch(() => '');
    let body = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (!res.ok) {
      const serverError =
        body != null && typeof body === 'object' && body.error != null ? body.error : null;
      const e = new Error(
        serverError != null && serverError.message != null
          ? String(serverError.message)
          : `Request failed (${res.status}).`,
      );
      e.code =
        serverError != null && serverError.code != null
          ? String(serverError.code)
          : `http_${res.status}`;
      e.status = res.status;
      throw e;
    }
    if (body == null) {
      const e = new Error('Server returned an unreadable response.');
      e.code = 'bad_response';
      e.status = res.status;
      throw e;
    }
    return body;
  }

  return {
    via: 'adapter',
    /** GET /api/shortcuts — the desktop's current bindings (shape documented above). */
    get: () => request('/shortcuts'),
    /** POST /api/shortcuts { talk?, write?, summon?, snap?, list? } — writes the desktop config. */
    set: (patch) => request('/shortcuts', { method: 'POST', payload: patch }),
  };
}

const api = createShortcutsApi();

// ── Pure helpers ────────────────────────────────────────────────────────────

/** The modifier aliases a phone keyboard can type, mapped to the desktop's wire names. */
const MOD_ALIASES = {
  ctrl: 'Control',
  control: 'Control',
  '⌃': 'Control',
  alt: 'Alt',
  option: 'Alt',
  '⌥': 'Alt',
  shift: 'Shift',
  '⇧': 'Shift',
  win: 'Command',
  windows: 'Command',
  cmd: 'Command',
  command: 'Command',
  super: 'Command',
  meta: 'Command',
  '⌘': 'Command',
};
/** The order the desktop joins modifiers in (its recorder builds this exact order). */
const MOD_ORDER = ['Control', 'Alt', 'Shift', 'Command'];
/** Named keys the desktop's recorder accepts as e.code values. */
const KEY_CODE_RE =
  /^(Key[A-Z]|Digit\d|F\d{1,2}|Space|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash)$/;

/**
 * PURE: normalize typed accelerator text to the desktop's wire form. Accepts what a
 * phone keyboard can type — 'Ctrl+Alt+S', 'ctrl + alt + s', '⌃⌥S' split on '+',
 * 'Control+Option+KeyS', 'Alt+1', 'Ctrl+F5', 'Ctrl+Space' — and enforces the same rules
 * as the desktop's recorder and applyKeys(): at least one of Control/Alt/Command plus
 * exactly one key. Returns { accel } on success ('Control+Alt+KeyS') or { error } with
 * a message to show inline. Never throws.
 */
export function parseAccelerator(text) {
  const raw = String(text ?? '').trim();
  if (raw === '') return { error: 'Type the new keys, for example Ctrl+Alt+S.' };
  const mods = [];
  const keyParts = [];
  for (const part of raw
    .split('+')
    .map((p) => p.trim())
    .filter((p) => p !== '')) {
    const canon = MOD_ALIASES[part.toLowerCase()];
    if (canon != null) {
      if (mods.includes(canon)) return { error: `${canon} is listed twice.` };
      mods.push(canon);
    } else {
      keyParts.push(part);
    }
  }
  if (keyParts.length !== 1) {
    return { error: 'End with one key, for example the S in Ctrl+Alt+S.' };
  }
  const k = keyParts[0];
  let code;
  if (KEY_CODE_RE.test(k)) code = k;
  else if (/^[a-z]$/i.test(k)) code = `Key${k.toUpperCase()}`;
  else if (/^\d$/.test(k)) code = `Digit${k}`;
  else return { error: `I don't know the key "${k}". Use a letter, a number, F1–F12 or Space.` };
  if (!mods.some((m) => m !== 'Shift')) {
    return { error: 'Use at least one of Control, Alt or Command, plus a key.' };
  }
  const ordered = MOD_ORDER.filter((m) => mods.includes(m));
  return { accel: [...ordered, code].join('+') };
}

/**
 * Best-effort copy for the Wayland commands: the async Clipboard API when the page has
 * it (secure contexts only — LAN http pages usually don't), false otherwise. The row
 * then reveals the command for a manual copy, mirroring the desktop's copy-failed
 * fallback ("a command shows only after copying it failed, so it can be copied by hand").
 * @param {string} text
 * @param {object} [nav] injectable navigator (tests); defaults to globalThis.navigator
 * @returns {Promise<boolean>} whether the copy went through
 */
export async function copyToClipboard(text, nav = globalThis.navigator) {
  try {
    if (nav?.clipboard?.writeText != null) {
      await nav.clipboard.writeText(String(text));
      return true;
    }
  } catch {
    /* denied or unavailable: the caller reveals the text instead */
  }
  return false;
}

// ── View state ──────────────────────────────────────────────────────────────

/** Which Other-keys row has its inline rebind form open (the desktop's ui.rec equivalent). */
let openRebind = null;
/** The last fetched body, so opening/closing the form re-renders in place without a refetch. */
let pageData = null;

// ── DOM builders ────────────────────────────────────────────────────────────

/** A section heading: the uppercase small label above a group. */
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

/** A group's descriptive note as its first row (the desktop's group() subtitle). */
function noteRow(text) {
  return el(
    'div',
    { class: 'row' },
    el('span', { class: 'row-main' }, el('span', { class: 'row-meta', text })),
  );
}

/**
 * One segmented-picker row (the desktop's picks()): the label above wrapping chips, one
 * per option, the current one pressed; a chip writes makePatch(value) and re-renders the
 * page from the server. The hint for the current choice shows below as row-meta.
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function pickRow(label, options, current, hints, makePatch, param, root) {
  const err = errorSlot();
  const chips = options.map(([value, text]) =>
    el('button', {
      class: 'filter-chip',
      type: 'button',
      'aria-pressed': String(String(value) === String(current)),
      'aria-label': `${label}: ${text}`,
      text,
      onclick: async (event) => {
        if (String(value) === String(current)) return; // already the pick: no write
        const button = event.currentTarget;
        button.disabled = true; // one write per tap; the re-render replaces the row anyway
        try {
          await api.set(makePatch(value));
          root.replaceWith(await render(param));
        } catch (e) {
          showRowError(err, e); // e.g. a pair the desktop refuses (400)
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
      el('span', { class: 'row-title', text: label }),
      el('span', { class: 'filter-chips', style: 'margin: 0.375rem 0 0' }, ...chips),
      hints?.[String(current)] != null
        ? el('span', { class: 'row-meta', text: hints[String(current)] })
        : null,
    ),
  );
  return [row, err];
}

/** The Talk section: hold-two-keys pairs, tap for hands-free (the desktop's talk picks). */
function talkSection(sc, param, root) {
  const t = sc.talk;
  if (t == null || !Array.isArray(t.pairs) || t.pairs.length === 0) return [];
  const hints = Object.fromEntries(
    t.pairs.map(([id, keys]) => [
      String(id),
      `Hold ${keys} to talk. If they're your typing keys, the two swap.`,
    ]),
  );
  return [
    heading('Talk'),
    group(
      noteRow('Hold two keys to talk. Tap them to talk hands-free.'),
      ...pickRow('Talk keys', t.pairs, t.value, hints, (value) => ({ talk: value }), param, root),
    ),
  ];
}

/** The Highlight section (macOS only, server-driven): read-only — the pair in use and why. */
function highlightSection(sc) {
  const h = sc.highlight;
  if (h == null) return [];
  return [
    heading('Highlight'),
    group(
      noteRow('Hold two keys and move the cursor round something to show me.'),
      el(
        'div',
        { class: 'row' },
        el(
          'span',
          { class: 'row-main' },
          el('span', { class: 'row-title', text: h.words ?? 'Off' }),
          h.note != null ? el('span', { class: 'row-meta', text: h.note }) : null,
        ),
      ),
    ),
  ];
}

/** The Type-to-me section: the tap-of-two-modifiers pair, or Off (the desktop's write picks). */
function typeToMeSection(w, param, root) {
  if (w == null) return [];
  const pairs = Array.isArray(w.pairs) ? w.pairs : [];
  const options = [...pairs, ['off', 'Off']];
  const hints = Object.fromEntries([
    ...pairs.map(([id, keys]) => [String(id), `Tap ${keys} together, anywhere, to type to me.`]),
    [
      'off',
      'No tap opens the text box, so the keys stay free for other apps. The Ask button on Home still opens it.',
    ],
  ]);
  return [
    heading('Type to me'),
    group(
      noteRow('Tap two keys together to open a text box by the cursor.'),
      ...pickRow(
        'Type-to-ask keys',
        options,
        w.value,
        hints,
        (value) => ({ write: value }),
        param,
        root,
      ),
    ),
  ];
}

/** One Other-keys row: the label, the current keys and the Change button that opens the form. */
function keyRow(id, label, words, param, root) {
  return el(
    'div',
    { class: 'row', 'data-shortcut': id },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: label }),
      el('span', { class: 'row-meta', 'data-words': id, text: words ?? '' }),
    ),
    el(
      'span',
      { class: 'row-side' },
      el('button', {
        class: 'filter-chip',
        type: 'button',
        text: 'Change',
        'aria-label': `Change the keys for ${label.toLowerCase()}`,
        onclick: () => {
          openRebind = id; // the phone adaptation: a typed form replaces press-to-capture
          root.replaceChildren(pageBody(pageData, param, root));
        },
      }),
    ),
  );
}

/** The inline rebind form: type the new keys (no global keypress to capture on a phone), then Save. */
function rebindForm(id, label, words, param, root) {
  const err = errorSlot();
  const input = el('input', {
    class: 'composer-input',
    type: 'text',
    autocomplete: 'off',
    'aria-label': `New keys for ${label.toLowerCase()}`,
    placeholder: 'Ctrl+Alt+S',
    value: String(words ?? ''),
  });
  const save = el('button', {
    class: 'composer-send',
    type: 'button',
    text: 'Save',
    onclick: async () => {
      const parsed = parseAccelerator(input.value);
      if (parsed.error != null) {
        showRowError(err, { message: parsed.error });
        return;
      }
      save.disabled = true;
      input.disabled = true;
      try {
        await api.set({ [id]: parsed.accel });
        openRebind = null;
        root.replaceWith(await render(param)); // the server's truth comes back with the refetch
      } catch (e) {
        showRowError(err, e); // e.g. 'That shortcut is already used for something else here.'
        save.disabled = false;
        input.disabled = false;
      }
    },
  });
  const cancel = el('button', {
    class: 'filter-chip',
    type: 'button',
    text: 'Cancel',
    'aria-label': `Stop changing the keys for ${label.toLowerCase()}`,
    onclick: () => {
      openRebind = null;
      root.replaceChildren(pageBody(pageData, param, root));
    },
  });
  return el(
    'div',
    { class: 'row', 'data-rebind': id },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: `New keys for ${label}` }),
      el('span', {
        class: 'row-meta',
        'aria-live': 'polite',
        text: 'Type the new keys with + between them — at least one of Ctrl, Alt or Win.',
      }),
      el(
        'span',
        { style: 'display: flex; gap: 0.5rem; margin-top: 0.375rem' },
        input,
        save,
        cancel,
      ),
      err,
    ),
  );
}

/** The Other keys section: one rebindable row per key the desktop offers (summon, snap, list). */
function otherKeysSection(sc, param, root) {
  const keys = (Array.isArray(sc.keys) ? sc.keys : []).filter((k) => k != null && k.id != null);
  if (keys.length === 0) return [];
  return [
    heading('Other keys'),
    group(
      noteRow(
        'Press Change, then type the new keys. A phone cannot record a global keypress, so you type them instead.',
      ),
      ...keys.map(({ id, words }) => {
        const label = SHORTCUT_LABELS[id] ?? id;
        return openRebind === id
          ? rebindForm(id, label, words, param, root)
          : keyRow(id, label, words, param, root);
      }),
    ),
  ];
}

/** One Wayland bind row: the command to copy into the desktop's key settings (Copy with a manual fallback). */
function bindRow(which, label, command) {
  const status = el('span', { class: 'row-meta', 'data-bind-status': which, hidden: true });
  const cmd = el('span', { class: 'row-meta', 'data-bind-cmd': which });
  cmd.textContent = command;
  cmd.hidden = true; // hidden until a copy fails
  const button = el('button', {
    class: 'filter-chip',
    type: 'button',
    text: 'Copy',
    'aria-label': `Copy the command for ${label.toLowerCase()}`,
    onclick: async () => {
      button.disabled = true;
      const ok = await copyToClipboard(command);
      status.textContent = ok
        ? 'Copied. Paste it into a new custom shortcut.'
        : 'Copy failed — select the command below.';
      status.hidden = false;
      cmd.hidden = ok; // it shows only after copying failed, so it can be copied by hand
    },
  });
  return el(
    'div',
    { class: 'row', 'data-bind': which },
    el('span', { class: 'row-main' }, el('span', { class: 'row-title', text: label }), status, cmd),
    el('span', { class: 'row-side' }, button),
  );
}

/** The Wayland page: the commands to bind in the desktop's keyboard settings (no app may hold its own). */
function waylandSection(bind) {
  return [
    heading('Shortcuts'),
    group(
      noteRow('Add these as custom shortcuts in your keyboard settings, with any keys you like.'),
      ...BIND_ROWS.filter(([k]) => bind[k] != null).map(([k, label]) =>
        bindRow(k, label, String(bind[k])),
      ),
    ),
  ];
}

/** The whole page for one /api/shortcuts body: Wayland commands, the no-shortcuts note, or the sections. */
function pageBody(data, param, root) {
  const d = data != null && typeof data === 'object' ? data : {}; // a non-object body reads as "no shortcuts"
  if (d.bind != null) return el('div', {}, ...waylandSection(d.bind));
  if (d.shortcuts == null) {
    return el(
      'div',
      {},
      heading('Shortcuts'),
      group(
        el(
          'div',
          { class: 'row' },
          el(
            'span',
            { class: 'row-main' },
            el('span', {
              class: 'row-title',
              text: 'This computer doesn’t allow shortcuts that work from anywhere.',
            }),
          ),
        ),
      ),
    );
  }
  return el(
    'div',
    {},
    ...talkSection(d.shortcuts, param, root),
    ...highlightSection(d.shortcuts),
    ...typeToMeSection(d.writeKeys, param, root),
    ...otherKeysSection(d.shortcuts, param, root),
  );
}

/**
 * Render the Shortcuts view: loadingBlock() while the fetch is in flight, the Talk /
 * Highlight / Type-to-me / Other-keys sections on success (or the Wayland command list
 * / the no-shortcuts note), errorBlock with retry on failure.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  openRebind = null; // a fresh visit always starts with every form closed
  const root = el('div', {}, loadingBlock());
  const fill = async () => {
    try {
      const data = await api.get();
      pageData = data;
      root.replaceChildren(pageBody(data, param, root));
    } catch (err) {
      pageData = null;
      // Retry re-runs render and swaps this root for the fresh one, so the error
      // panel's button works from inside the page.
      root.replaceChildren(errorBlock(err, async () => root.replaceWith(await render(param))));
    }
  };
  void fill();
  return root;
}
