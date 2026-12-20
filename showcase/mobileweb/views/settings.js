// Settings (#/settings): the phone mirror of the desktop panel's Settings page —
// the General group ("What I may do, and when I start.") plus the gateway's own
// settings (showcase/panel/panel.js generalPage() :5663 and gatewaySettingsGroup()
// :4471 — the curated config group that moved onto the Settings page in commit
// 6a24423, placed between General and Help here). Same rows, hints, labels and
// states as the desktop; every write goes to the desktop's config over the LAN,
// so you can configure your desktop from your phone.
//
// PHONE ADAPTATIONS (deliberate, vs. the desktop panel):
//   - Appearance/Speaking/Listening/Shortcuts are their own pages now
//     (#/appearance etc.), exactly like the desktop's own pages — this page
//     carries General + gateway settings only.
//   - "Where I appear" stays editable from the phone (the parity spec's
//     mouse-dependency registry suggested dropping the overlay rows; the port
//     brief overrides that). Cursor-following itself happens on the computer —
//     the pick moves where the overlay appears THERE, and the row says so.
//   - Whole toggle rows are the role="switch" tap target (the Listening page
//     reported this THEME.md §4.4 deviation first); small row actions ride
//     .ability-btn like the Memory page's Done/Drop.
//   - Lite mode is a phone-side addition to the General group: the desktop
//     reaches it from its menu, the LAN allowlist writes it, and this page
//     shipped it before the port — dropping it would be a regression, so it
//     stays (reported).
//   - The desktop's Help group (setup guide, logs, diagnostics, copy last
//     error) is desktop-bound file operations with no LAN route and is not
//     part of this page's brief (reported).
//
// API GAPS (clearly-marked adapters below; lib/api.js is NOT edited here —
// A1 owns it; both are reported):
//   1. Gateway settings. The desktop reads and writes the curated config
//      fields over the sidecar's WS composites 'config.get' / 'config.setField'
//      (panel.js :4204/:4341 → hermes-gateway.mjs configGetRest/
//      configSetFieldRest → the gateway's own /api/config). lan.mjs imports
//      both composites but has no LAN route for them yet, and lib/api.js has
//      no helper — so createGatewayConfigApi() falls back to the documented
//      /api/gateway/config contract below and prefers api.js's own helpers the
//      moment they land (pickGatewayApiSource).
//   2. Desktop-bound General rows. The LAN write allowlist (lan.mjs
//      SETTINGS_VALIDATORS) does not accept the notch/gameMode/login keys yet —
//      exactly like the Speaking page's reply volume (speaking.js
//      setSpeechVolume). The controls stay editable (the port brief keeps them
//      editable from the phone) and the writes go out through
//      api.setSettings(); today the server answers 400 "Unknown setting", which
//      the row shows inline. Intended fix, server side: accept `notch`
//      ('off'|'drop'|'spread'), `gameMode` (bool) and `login` (bool) in
//      POST /api/settings, mirroring the sidekick menu handlers (notch_*,
//      'gamemode', 'login'); the view needs no changes once they land. Sync
//      actions have no settings key at all and go through the marked sync
//      adapter (POST /api/sync {action}).
//
// THEME: built on the THEME.md §3 vocabulary (view-heading/count-pill/group/row/
// row-title/row-meta/row-side/switch-toggle/filter-chips/filter-chip/chip/
// composer-input/composer-send/ability-btn/chat-error/cron-note/refresh-note).

import { createApi } from '../lib/api.js';
import { el, errorBlock, group, loadingBlock } from '../lib/ui.js';

const api = createApi();

// ── The marked adapters: gateway settings + sync actions ─────────────────────
//
// INTENDED CONTRACT (mirrors the sidecar composites' shapes — documented here,
// reported as gaps; see the API GAPS header):
//
//   GET  /api/gateway/config -> 200 { fields: [{ key, label, type, hint,
//          options?, value, customized }] }   (the five CONFIG_FIELDS rows)
//   POST /api/gateway/config { key, value }   -> 200 { key, value }
//          400 { error: { code: 'bad_request', message } } — 'that setting is
//          not editable here', 'that value must be text', 'that value is too
//          long (max N characters)', 'that value must be one of: …',
//          'that value must be a whole number of 0 or more'
//
//   POST /api/sync { action: 'setup' | 'stop' | 'sync' }   (the sidekick menu
//     ids 'syncsetup'/'syncstop'/'syncallow') -> 200; the next GET
//     /api/settings reflects the new sync status.
//
// The desktop scopes the config composites by the picked profile; the phone
// omits the profile so the gateway's own active profile answers (the
// restProfile fallback in hermes-gateway.mjs).

const SYNC_UNAVAILABLE =
  'Memory sync is set up and stopped on the computer — its folder and passphrase are entered there. This row mirrors its status.';

/**
 * PURE: the api.js helpers when they exist, null otherwise (the shortcuts.js
 * pickApiSource pattern). lib/api.js (A1-owned) does not ship gateway-config
 * routes yet; once it exposes `gatewayConfig()` / `setGatewayConfigField(key,
 * value)` with the contract above, this view uses them instead of the fallback.
 */
export function pickGatewayApiSource(client) {
  if (
    client != null &&
    typeof client.gatewayConfig === 'function' &&
    typeof client.setGatewayConfigField === 'function'
  ) {
    return {
      via: 'api.js',
      gatewayConfig: () => client.gatewayConfig(),
      setGatewayConfigField: (key, value) => client.setGatewayConfigField(key, value),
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

/** The shared request core, normalized exactly like lib/api.js (the shortcuts.js adapter pattern). */
function adapterRequest(client, opts) {
  const doFetch = opts.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  return async function request(path, { method = 'GET', payload = null } = {}) {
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
  };
}

/**
 * Create the gateway-settings API: api.js's helpers when they exist
 * (pickGatewayApiSource), otherwise the documented /api/gateway/config routes.
 * `fetchImpl`, `storage`, `base` and `origin` pass through to lib/api.js's
 * createApi so tests can inject a fake fetch and storage.
 */
export function createGatewayConfigApi(opts = {}) {
  const client = createApi(opts);
  return pickGatewayApiSource(client) ?? buildGatewayAdapter(client, opts);
}

/** The fallback adapter: the documented /api/gateway/config routes. */
function buildGatewayAdapter(client, opts) {
  const request = adapterRequest(client, opts);
  return {
    via: 'adapter',
    /** GET /api/gateway/config — the curated fields (shape documented above). */
    gatewayConfig: () => request('/gateway/config'),
    /** POST /api/gateway/config { key, value } — one leaf per save. */
    setGatewayConfigField: (key, value) =>
      request('/gateway/config', { method: 'POST', payload: { key, value } }),
  };
}

/**
 * Create the sync-actions API: the documented POST /api/sync route. While the
 * route is missing the request 404s and this answers with a pointer to the
 * computer instead of a raw server error — the folder and the passphrase stay
 * on the computer either way.
 */
export function createSyncApi(opts = {}) {
  const client = createApi(opts);
  const request = adapterRequest(client, opts);
  return {
    via: 'adapter',
    /** POST /api/sync { action } — 'setup' | 'stop' | 'sync' (the sidekick menu ids). */
    action: async (action) => {
      try {
        return await request('/sync', { method: 'POST', payload: { action } });
      } catch (e) {
        if (e?.code === 'not_found' || e?.code === 'http_404') {
          const friendly = new Error(SYNC_UNAVAILABLE);
          friendly.code = 'sync_unavailable';
          throw friendly;
        }
        throw e;
      }
    },
  };
}

const gatewayApi = createGatewayConfigApi();
const syncApi = createSyncApi();

// ── Pure helpers (exported for the tests) ────────────────────────────────────

/**
 * PURE: the desktop's "Where I appear" picks (panel.js :5676): beside the
 * cursor, a capsule, and the notch itself only on a notched screen.
 * @param {boolean} notchReal the desktop reports a physical notch (readSettings notchReal)
 * @returns {Array<Array<string>>} [value, label] pairs in display order
 */
export function notchOptions(notchReal) {
  return [
    ['off', 'Beside the cursor'],
    ['drop', 'Capsule'],
    ...(notchReal ? [['spread', 'Notch']] : []),
  ];
}

/**
 * PURE: the desktop's per-option tip for a notch value (panel.js :5687-5691).
 * @param {string} value 'off' | 'drop' | 'spread'
 * @param {boolean} notchReal
 * @returns {string} the tip text
 */
export function notchHint(value, notchReal) {
  if (value === 'spread') return 'Everything in the notch, widening sideways.';
  if (value === 'drop')
    return notchReal
      ? 'Everything in a capsule that drops from the notch.'
      : 'Everything in a capsule at the top of the screen.';
  return 'Everything beside your cursor, as usual.';
}

/**
 * PURE: the Sync memory row's status line (panel.js :5741-5748): what sharing
 * is for while there is no folder, the failure when the last sync errored, else
 * the folder's last name and the last sync's time.
 * @param {{dir?: string, at?: number|string|null, error?: string|null}|null|undefined} sync
 * @returns {string|null}
 */
export function syncStatusText(sync) {
  if (sync == null) return null;
  if (!sync.dir) return 'Share reminders and memory with your other computer';
  if (sync.error) return `Not syncing: ${sync.error}`;
  const name = String(sync.dir).split(/[\\/]/).filter(Boolean).pop();
  const at = sync.at
    ? ` · ${new Date(sync.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
    : '';
  return `Via ${name}${at}`;
}

/**
 * PURE: the field rows a config.get answer carries, defensively filtered —
 * a row without a usable string key is dropped (the desktop's gatewaySettingsGroup
 * filter, panel.js :4473).
 * @param {{fields?: unknown}} body
 * @returns {Array<object>}
 */
export function normalizeGatewayFields(body) {
  return (Array.isArray(body?.fields) ? body.fields : []).filter(
    (f) => f != null && typeof f === 'object' && typeof f.key === 'string' && f.key !== '',
  );
}

/**
 * PURE: a field's current value as text — the editor's prefill and the dirty
 * gate's baseline (the desktop's cfgValueText, panel.js :4282).
 * @param {{value?: unknown}|null|undefined} row
 * @returns {string}
 */
export function gatewayValueText(row) {
  return row?.value == null ? '' : String(row.value);
}

/**
 * PURE: how many fields carry the customized chip — the heading's count pill.
 * @param {Array<object>} fields
 * @returns {number}
 */
export function customizedCount(fields) {
  return fields.filter((f) => f.customized).length;
}

/**
 * PURE: validate one editor draft by the field's type before it goes out — the
 * desktop's cfgSaveAsk() rules (panel.js :4310): a number that is not a whole
 * number ≥ 0, or a select value outside its options, is refused locally with
 * ZERO sends. An empty string is legal for text fields — it reverts the field
 * to its default.
 * @param {{type?: string, options?: unknown}} row
 * @param {string} draft
 * @returns {{ok: true, value: string|number}|{ok: false, hint: string}}
 */
export function validateGatewayDraft(row, draft) {
  const type = String(row?.type ?? 'string');
  const text = String(draft ?? '');
  if (type === 'number') {
    const t = text.trim();
    const n = t === '' ? Number.NaN : Number(t);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0)
      return { ok: false, hint: 'A whole number of 0 or more is required.' };
    return { ok: true, value: n };
  }
  if (type === 'select') {
    const options = (Array.isArray(row?.options) ? row.options : []).map(String);
    if (!options.includes(text)) return { ok: false, hint: `Pick one of: ${options.join(', ')}.` };
    return { ok: true, value: text };
  }
  return { ok: true, value: text.trim() }; // '' is legal — it reverts the field to its default
}

// ── Shared row furniture ─────────────────────────────────────────────────────

const WRAP_STYLE = 'white-space: normal; overflow: visible; text-overflow: clip;';

/**
 * The desktop wraps a hint over 52 characters (panel.js toggle()); the phone
 * mirrors that threshold with the same inline style the Memory page uses.
 * @param {string|null|undefined} hint
 * @returns {string|undefined}
 */
function hintStyle(hint) {
  return typeof hint === 'string' && hint.length > 52 ? WRAP_STYLE : undefined;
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
    el('span', { class: 'row-main' }, el('span', { class: 'row-meta', text, style: WRAP_STYLE })),
  );
}

/** A section heading with an optional count pill (the abilities.js sectionTitle). */
function heading(text, count) {
  return el(
    'div',
    { class: 'view-heading' },
    el(
      'span',
      { class: 'view-heading-left' },
      el('h2', { text }),
      count != null ? el('span', { class: 'count-pill', text: String(count) }) : null,
    ),
  );
}

/** A typed error as words: its message, else its code, else a plain refusal (the desktop's cronErrText). */
const errText = (e) => e?.message || e?.code || 'The gateway refused.';

/**
 * The desktop's cronErrLine(): a typed error with the Retry that re-sends the
 * ask it came from, as one row (message + Retry button).
 */
function errorLine(error, retry, k) {
  return el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', {
        class: 'chat-error',
        role: 'alert',
        text: errText(error),
        style: 'display: block;',
      }),
      el('button', {
        class: 'ability-btn',
        type: 'button',
        text: 'Retry',
        'data-k': k,
        style: 'margin-top: 0.375rem;',
        onclick: retry,
      }),
    ),
  );
}

// ── The General rows ─────────────────────────────────────────────────────────

/**
 * One toggle row (the Listening page's pattern): the WHOLE row is the tap
 * target (role="switch", ≥44px); the switch-toggle knob is decoration. The
 * write goes out through api.setSettings(); success refetches and replaces the
 * page, failure shows the server's message inline (today that includes the 400
 * for the not-yet-allowlisted desktop-bound keys — see the API GAPS header).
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
      el('span', { class: 'row-meta', text: hint, style: hintStyle(hint) }),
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
 * The "Where I appear" picker (the desktop's picks(), panel.js :5676): one chip
 * per option, the current one pressed; a chip writes { notch: value } — the
 * desktop-bound key noted in the header. The current option's desktop tip shows
 * below, plus the note that cursor-following happens on the computer.
 * @param {object} s one /api/settings body
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function notchRow(s, param, root) {
  const err = errorSlot();
  const options = notchOptions(s.notchReal === true);
  const chips = options.map(([value, text]) =>
    el('button', {
      class: 'filter-chip',
      type: 'button',
      'aria-pressed': String(value === s.notch),
      'aria-label': `Where I appear: ${text}`,
      text,
      onclick: async (event) => {
        if (value === s.notch) return; // already the pick: no write
        const button = event.currentTarget;
        button.disabled = true; // one write per tap; the re-render replaces the row anyway
        try {
          await api.setSettings({ notch: value });
          root.replaceWith(await render(param));
        } catch (e) {
          showRowError(err, e); // e.g. the not-yet-allowlisted `notch` key (400)
          button.disabled = false;
        }
      },
    }),
  );
  const hint = notchHint(s.notch, s.notchReal === true);
  const row = el(
    'div',
    { class: 'row', 'data-k': 'notch' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Where I appear' }),
      el('span', { class: 'filter-chips', style: 'margin: 0.375rem 0 0' }, ...chips),
      el('span', { class: 'row-meta', text: hint, style: hintStyle(hint) }),
      el('span', {
        class: 'row-meta',
        style: WRAP_STYLE,
        text: 'Cursor-following happens on the computer — this pick sets where the overlay appears there.',
      }),
    ),
  );
  return [row, err];
}

/**
 * The Sync memory row (panel.js :5733-5768): the status line plus the desktop's
 * links — Set up while there is no folder; Stop (and the danger Sync anyway
 * while paused) once there is. The actions have no LAN route yet (header gap
 * 2): they go through the marked sync adapter, and a missing route answers with
 * the pointer to the computer instead of a raw 404.
 * @param {object} s one /api/settings body
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function syncRow(s, param, root) {
  const sync = s.sync;
  const err = errorSlot();
  const run = async (action, button) => {
    button.disabled = true; // one write per tap; the refetch replaces the row anyway
    try {
      await syncApi.action(action);
      root.replaceWith(await render(param));
    } catch (e) {
      showRowError(err, e); // e.g. SYNC_UNAVAILABLE while the route is missing
      button.disabled = false;
    }
  };
  const link = (text, action, { danger = false, aria, k }) =>
    el('button', {
      class: danger ? 'ability-btn ability-btn-danger' : 'ability-btn',
      type: 'button',
      text,
      'aria-label': aria,
      'data-k': k,
      onclick: (event) => run(action, event.currentTarget),
    });
  const links = sync.dir
    ? [
        sync.paused
          ? link('Sync anyway', 'sync', {
              danger: true,
              aria: 'Sync anyway, removing those items on every computer',
              k: 'syncallow',
            })
          : null,
        link('Stop', 'stop', { aria: 'Stop syncing memory', k: 'syncstop' }),
      ]
    : [link('Set up', 'setup', { aria: 'Set up memory sync', k: 'syncsetup' })];
  const row = el(
    'div',
    { class: 'row', 'data-k': 'sync' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Sync memory' }),
      el('span', {
        class: 'row-meta',
        text: syncStatusText(sync),
        style: WRAP_STYLE,
        title: sync.dir || undefined,
      }),
    ),
    el('span', { class: 'row-side' }, ...links),
  );
  return [row, err];
}

// ── The Gateway settings section (the desktop's gatewaySettingsGroup) ────────

const GATEWAY_DESC =
  "What the gateway itself is configured with, from its config file on the gateway computer. The profile and model picks on the Model page are this app's overrides.";
const GATEWAY_FOOT = 'Timezone, language and log level apply fully after the gateway restarts.';
const SAVED_NOTE = 'Settings saved — the gateway reads them from disk.';

/**
 * The open editor under its field row: the per-type control (text / select /
 * number) prefilled with the current value — config values are not secrets, so
 * the never-pre-fill rule does not apply here — Save (held while the draft is
 * clean) and Cancel, the local refusal and the typed error with its Retry.
 * Typing keeps the caret: the draft updates in place and only the Save gate
 * moves (the desktop's syncSave), never a rebuild under the pointer.
 */
function gatewayEditor(st, ops, row) {
  const key = String(row.key);
  const S = st.edit;
  const type = String(row.type ?? 'string');
  const label = String(row.label ?? key);
  const aria = `New ${label.toLowerCase()}`;
  const syncSave = () => {
    save.disabled = S.fetching || String(S.draft ?? '') === gatewayValueText(row);
  };
  const typed = (e) => {
    if (st.edit !== S) return; // a newer editor replaced this one
    S.draft = String(e.target?.value ?? '');
    S.hint = null;
    syncSave();
  };
  const control =
    type === 'select'
      ? el(
          'select',
          {
            class: 'chat-profile-select',
            style: 'flex: 1; min-width: 0;',
            'aria-label': aria,
            'data-k': `cfg-input-${key}`,
            disabled: S.fetching || undefined,
            onchange: typed,
          },
          ...(Array.isArray(row.options) ? row.options : []).map((o) =>
            el('option', {
              value: String(o),
              text: String(o),
              selected: String(o) === String(S.draft ?? ''),
            }),
          ),
        )
      : el('input', {
          class: 'composer-input',
          type: type === 'number' ? 'number' : 'text',
          ...(type === 'number' ? { min: '0', step: '1' } : {}),
          ...(type === 'string' ? { dir: 'auto' } : {}),
          value: String(S.draft ?? ''),
          'aria-label': aria,
          'data-k': `cfg-input-${key}`,
          autocomplete: 'off',
          spellcheck: false,
          disabled: S.fetching || undefined,
          oninput: typed,
          onkeydown: (e) => {
            if (e.key === 'Enter') {
              e.preventDefault?.();
              ops.saveEdit(row);
            } else if (e.key === 'Escape') {
              ops.cancelEdit();
            }
          },
        });
  const save = el('button', {
    class: 'composer-send',
    type: 'button',
    text: S.fetching ? 'Saving…' : 'Save',
    'data-k': `cfg-save-${key}`,
    disabled: S.fetching || String(S.draft ?? '') === gatewayValueText(row) || undefined,
    onclick: () => ops.saveEdit(row),
  });
  const cancel = el('button', {
    class: 'ability-btn',
    type: 'button',
    text: 'Cancel',
    'data-k': `cfg-cancel-${key}`,
    disabled: S.fetching || undefined,
    onclick: () => ops.cancelEdit(),
  });
  return el(
    'div',
    { 'data-k': `cfg-editor-${key}` },
    el(
      'div',
      { style: 'display: flex; align-items: center; gap: 0.5rem; padding: 0.5rem 0.875rem;' },
      control,
      save,
      cancel,
    ),
    S.hint
      ? el('p', {
          class: 'chat-error',
          role: 'alert',
          text: S.hint,
          style: 'margin: 0 0.875rem 0.5rem;',
        })
      : null,
    S.error ? errorLine(S.error, () => ops.saveEdit(row), 'cfg-save-retry') : null,
  );
}

/** One field row: the label, the hint, the value (or —), the customized chip and the Edit. */
function gatewayFieldRow(st, ops, row) {
  const key = String(row.key);
  const S = st.edit;
  const busy = !!(S?.fetching && S.key === key);
  const label = String(row.label ?? key);
  const out = [
    el(
      'div',
      { class: 'row', 'data-k': `cfg-${key}` },
      el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'row-title', text: label }),
        row.hint != null
          ? el('span', {
              class: 'row-meta',
              text: String(row.hint),
              style: hintStyle(row.hint),
            })
          : null,
      ),
      el(
        'span',
        { class: 'row-side' },
        el('span', { text: row.value == null ? '—' : String(row.value), dir: 'auto' }),
        row.customized ? el('span', { class: 'chip', text: 'customized' }) : null,
        el('button', {
          class: 'ability-btn',
          type: 'button',
          text: 'Edit',
          'aria-label': `Edit ${label}`,
          'data-k': `cfg-edit-${key}`,
          disabled: busy || undefined,
          onclick: () => ops.toggleEdit(row),
        }),
      ),
    ),
  ];
  if (S?.key === key) out.push(gatewayEditor(st, ops, row));
  return out;
}

/** The section's body: heading + count, description, then the held states. */
function gatewayBody(st, ops) {
  const fields = st.fields;
  const customized = st.fetched && !st.error ? customizedCount(fields) || null : null;
  const retryList = () => ops.load();
  const kids = [];
  if (st.note) kids.push(el('p', { class: 'cron-note', 'data-tone': 'ok', text: st.note }));
  if (st.fetching && !fields.length)
    kids.push(el('p', { class: 'refresh-note', text: 'Reading the gateway settings…' }));
  else if (st.error && !fields.length) kids.push(errorLine(st.error, retryList, 'cfg-retry'));
  else {
    // A read that failed over a held list still shows the list, error line first.
    if (st.error && fields.length) kids.push(errorLine(st.error, retryList, 'cfg-retry'));
    if (fields.length) kids.push(...fields.flatMap((row) => gatewayFieldRow(st, ops, row)));
    else kids.push(el('p', { class: 'refresh-note', text: 'No editable gateway settings.' }));
  }
  kids.push(el('p', { class: 'refresh-note', text: GATEWAY_FOOT }));
  return el(
    'div',
    {},
    heading('Gateway settings', customized),
    noteRow(GATEWAY_DESC),
    group(...kids),
  );
}

/**
 * The Gateway settings section: the heading (with the customized count), the
 * desktop's description, then one row per field with its one-at-a-time inline
 * editor — the desktop's cfgUI state machine (panel.js :4176-4507) in miniature.
 * The re-read after a write is the truth (there is no gateway event for config
 * saves); a failed save keeps the typed text and offers its Retry, and a stale
 * pick (404) re-reads the list the same way the desktop does.
 * @returns {HTMLElement} the section container (it repaints itself in place)
 */
function gatewaySection() {
  const st = {
    fields: [], // the held rows (the config.get projection, defensively filtered)
    fetched: false,
    fetching: false,
    error: null,
    edit: null, // { key, draft, hint, error, fetching } — the one open editor
    note: null, // the saved line (the desktop's note() toast, kept as a row)
  };
  const box = el('div', {});
  const fieldOf = (key) => st.fields.find((f) => f.key === key) ?? null;
  const ops = {
    repaint: () => box.replaceChildren(gatewayBody(st, ops)),
    /** The field-list ask; every call re-reads (the re-read is the truth). */
    load: () => {
      if (st.fetching) return;
      st.fetching = true;
      st.error = null;
      ops.repaint();
      gatewayApi
        .gatewayConfig()
        .then((body) => {
          st.fields = normalizeGatewayFields(body);
          st.fetched = true;
          st.fetching = false;
          st.error = null;
          ops.repaint();
        })
        .catch((e) => {
          st.fetching = false;
          st.error = e;
          ops.repaint();
        });
    },
    /** Opens (or closes) the inline editor for one field; one editor at a time. */
    toggleEdit: (row) => {
      if (st.edit?.fetching) return; // the write in flight holds the section
      const key = String(row?.key ?? '');
      if (!key) return;
      if (st.edit?.key === key) {
        st.edit = null; // the same field's Edit closes it again
      } else {
        st.note = null; // a new interaction retires the saved note
        st.edit = {
          key,
          draft: gatewayValueText(fieldOf(key)),
          hint: null,
          error: null,
          fetching: false,
        };
      }
      ops.repaint();
    },
    /** The editor's Cancel: discards the draft and closes. Nothing here is destructive. */
    cancelEdit: () => {
      if (st.edit?.fetching) return;
      st.edit = null;
      ops.repaint();
    },
    /**
     * Saves one field's typed draft — a single leaf per save. The draft is
     * validated by type first (validateGatewayDraft): a local refusal shows its
     * hint with ZERO sends; a clean draft is held by the Save gate.
     */
    saveEdit: (row) => {
      const S = st.edit;
      const key = String(row?.key ?? '');
      if (!S || S.key !== key || S.fetching) return; // one write at a time
      const draft = String(S.draft ?? '');
      if (draft === gatewayValueText(row)) return; // clean: nothing to send
      const check = validateGatewayDraft(row, draft);
      if (!check.ok) {
        S.hint = check.hint;
        S.error = null;
        ops.repaint();
        return;
      }
      S.hint = null;
      S.error = null; // a re-send retires the previous refusal (the desktop's cfgSend)
      S.fetching = true;
      ops.repaint();
      gatewayApi
        .setGatewayConfigField(key, check.value)
        .then(() => {
          // No gateway event exists for config saves, so the re-read after the
          // write is the truth — the value and the chip update from the server,
          // never an optimistic flip.
          st.edit = null;
          st.note = SAVED_NOTE;
          ops.load();
        })
        .catch((e) => {
          S.fetching = false;
          S.error = e; // the editor keeps the typed text
          // A pick the gateway no longer knows (404): the re-read is the way back.
          if (e?.code === 'not_found' || e?.code === 'rest_not_found') ops.load();
          ops.repaint();
        });
    },
  };
  ops.load(); // the loading state covers the opening draw
  return box;
}

// ── The page ─────────────────────────────────────────────────────────────────

/**
 * The whole page for one /api/settings body: the General group (the desktop's
 * rows in the desktop's order), then the Gateway settings section.
 */
function settingsBody(s, param, root) {
  const general = [
    noteRow('What I may do, and when I start.'),
    ...toggleRow({
      label: 'Sound effects',
      hint: null,
      on: s.sound === true,
      patch: { sound: s.sound !== true },
      param,
      root,
      k: 'sound',
    }),
  ];
  if (s.notch != null) general.push(...notchRow(s, param, root));
  if (s.gameMode != null)
    general.push(
      ...toggleRow({
        label: 'Game mode',
        hint: 'In a fullscreen game, I move to a panel at the edge of the screen.',
        on: s.gameMode === true,
        patch: { gameMode: s.gameMode !== true },
        param,
        root,
        k: 'gamemode',
      }),
    );
  general.push(
    ...toggleRow({
      label: 'Allow file edits and commands',
      hint: 'Change files and run commands',
      on: s.allowActions === true,
      patch: { allowActions: s.allowActions !== true },
      param,
      root,
      k: 'actions',
    }),
  );
  if (s.allowActions === true)
    general.push(
      ...toggleRow({
        label: 'Skip Allow prompts',
        hint: 'Go ahead without asking first. Blocked steps stay blocked.',
        on: s.skipAllow === true,
        patch: { skipAllow: s.skipAllow !== true },
        param,
        root,
        k: 'skipallow',
      }),
    );
  if (s.learnSkills != null)
    general.push(
      ...toggleRow({
        label: 'Learn skills',
        hint: 'After a long task that worked, I keep the how-to for next time.',
        on: s.learnSkills === true,
        patch: { learnSkills: s.learnSkills !== true },
        param,
        root,
        k: 'learnskills',
      }),
    );
  general.push(
    ...toggleRow({
      label: 'Lite mode',
      hint: null,
      on: s.lite === true,
      patch: { lite: s.lite !== true },
      param,
      root,
      k: 'lite',
    }),
  );
  if (s.login != null)
    general.push(
      ...toggleRow({
        label: 'Open at login',
        hint: null,
        on: s.login.on === true,
        patch: { login: s.login.on !== true },
        param,
        root,
        k: 'login',
      }),
    );
  if (s.sync != null) general.push(...syncRow(s, param, root));

  return el('div', {}, heading('General'), group(...general), gatewaySection());
}

/**
 * Render the Settings view: loadingBlock() while the fetch is in flight, the
 * General group plus the Gateway settings section on success, errorBlock with
 * retry on failure.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  const fill = async () => {
    try {
      const s = (await api.settings()) ?? {};
      root.replaceChildren(settingsBody(s, param, root));
    } catch (err) {
      // Retry re-runs render and swaps this root for the fresh one, so the error
      // panel's button works from inside the page.
      root.replaceChildren(errorBlock(err, async () => root.replaceWith(await render(param))));
    }
  };
  void fill();
  return root;
}
