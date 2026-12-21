// Sessions view (#/sessions): the merged recent list with search + profile filters, the
// transcript detail (bubbles, read-aloud, the Hermes-style composer) and the inline
// Rename/Delete forms. Extracted verbatim from app.js (F1, wave 1) — a mechanical move:
// the shell hands this module its references through attachShell() and every DOM build
// goes through lib/ui.js, so behavior is unchanged.
//
// V8 alignment (parity spec §4.10/§6.4, agents-console.js page()/sidebar()): the list
// page gains the desktop's head ('Sessions' + 'Pick a thread to open it in the Chat
// tab.' + Refresh), the Hermes-agent rail, the sidebar's verbatim strings ('+ New chat',
// 'Search threads…', 'Not read: …', 'No threads match the search.'), per-row delete with
// the desktop's inline 'Delete this session?' confirm, and — stacked BELOW the thread list
// at ≤760px per §6.4 — the detail cards: Status, Phone connection (inverted for a phone:
// pairing status + a reconnect path, never a QR to scan — §5.16) and Profiles. The
// desktop's order continues here (S2 desktop-parity pass): the Usage card (collapsible,
// the 7/30/90-day window picker + Refresh, GET /api/hermes/usage) and the Workspace/git
// card (branch + pills + the file list + Review diff + the confirm-gated Commit/Push/Open
// PR writes, GET /api/git/*). The page's pins keep Profiles the first collapsible card,
// so per parity spec §6.4's sanctioned phone reordering the two S2 cards stack below it.
// The Logs card stays desktop-bound; the attach menu and the activity/task strip live in
// views/chat.js.
//
// View contract (views/_template.js): export `async function render(param)` and return a
// DOM node; the router appends it. `param` is the session id when a detail is open.

import { formatTokens, relativeTime, truncate } from '../lib/format.js';
import {
  buildHash,
  filterSessions,
  normalizeError,
  parseHash,
  sessionProfiles,
  sortSessionsByUpdated,
} from '../lib/state.js';
import { speakText } from '../lib/voice.js';
import {
  backButton,
  el,
  emptyBlock,
  errorBlock,
  group,
  isUnauthorized,
  kvRow,
  loadingBlock,
} from '../lib/ui.js';
// The transcript detail rides the chat machinery (composer, prompt cards, send) —
// one-way import: views/chat.js knows nothing about this module.
import {
  SPEAK_LIMIT,
  chatBar,
  chatErrorNote,
  chatSpeakNote,
  chatPendingBubble,
  chatStreamNote,
  execNote,
  promptCards,
  refreshTaskStrip,
  restorePrompts,
  sendChat,
  taskStripNode,
} from './chat.js';

// ── Shell bindings ─────────────────────────────────────────────────────
// Assigned by the attachShell() call in app.js before boot(); the moved code below
// keeps its original identifiers (the shell's render() is bound as shellRender()).

/** Mutable app state (app.js): route, view state machines, filters, caches. */
let state = null;
/** The token-aware LAN API client (app.js). */
let api = null;
/** The shell's render(): re-renders the current route (app.js). */
let shellRender = null;
/** Applies one reducer action to a view's state machine (app.js). */
let setViewState = null;
/** Resets a view's phase and re-renders (app.js). */
let retryView = null;

/**
 * Receive the shell references. app.js calls this once at startup, before boot().
 * @param {object} ctx { state, api, render, setViewState, retryView }
 */
export function attachShell(ctx) {
  state = ctx.state;
  api = ctx.api;
  shellRender = ctx.render;
  setViewState = ctx.setViewState;
  retryView = ctx.retryView;
}

/**
 * Clears the transient rename/delete UI. The shell render() calls this whenever the
 * route leaves the sessions detail, so a half-open form never leaks into another view.
 */
export function resetSessionDetailMode() {
  sessionDetailMode = null;
}

/**
 * Clears the list's transient UI (the armed row-delete confirm) and the detail cards'
 * cache. The head's Refresh calls it; tests call it between mounts so one context's
 * cards never leak into another's.
 */
export function resetSessionsList() {
  listDeleteUI = null;
  cardsCache = null;
  usageUI = null;
  gitUI = null;
}

// ── Detail cards + the list's transient UI (V8 alignment) ──────────────

/**
 * The per-row delete confirm: `{ id, busy, error }` for the thread row whose '×' was
 * tapped, or null when no confirm is open. The desktop's inline pattern (§7): the row
 * becomes 'Delete this session?' + Delete + Cancel. Scoped to one session id.
 */
let listDeleteUI = null;

/**
 * The detail cards' reads (the desktop's per-key cache): `{ rail, status, profiles }`,
 * each a readCard() entry or null while a re-read is in flight. Filled once per visit
 * and cleared by the head's Refresh — a search keystroke re-renders without re-fetching.
 */
let cardsCache = null;

/**
 * The Usage card's transient UI: `{ open, days, entry }` — the desktop's collapsible card
 * (usageCard :2537) loads when opened, on a day pick or on Refresh. `entry` is a readCard()
 * slot; `days` is the window pick (the desktop's 7/30/90).
 */
let usageUI = null;

/**
 * The Workspace card's transient UI (desktop gitCard :3646): `{ open, status, diffOpen,
 * diff, message, confirm, note, error, busy }`. `status`/`diff` are readCard() slots;
 * `confirm` is the needs_confirm bar's state (`{ view, reason, message }` — the desktop's
 * gitConfirmBar :3611 re-asks with confirm:true, never a bypass); `busy` is the write
 * in flight ('gitCommit' | 'gitPush' | 'gitPr').
 */
let gitUI = null;

/** One card's read as an entry: { phase: 'ready'|'error', data, error } — never throws. */
async function readCard(read) {
  try {
    return { phase: 'ready', data: await read() };
  } catch (err) {
    return { phase: 'error', error: normalizeError(err) };
  }
}

/** The rail's read: the hermes entry of the providers list (desktop hermesStatus :530). */
async function readRail() {
  const body = await api.providers();
  const list = Array.isArray(body?.providers) ? body.providers : [];
  return list.find((p) => p != null && p.id === 'hermes') ?? null;
}

/** The Status card's read: presence + gateway status (the desktop's status view). */
async function readStatus() {
  return await api.agentStatus('hermes');
}

/** The Profiles card's read: every profile the CLI knows (desktop profilesCard :3746). */
async function readProfiles() {
  const body = await api.profiles();
  return Array.isArray(body?.profiles) ? body.profiles : [];
}

/** The card Retry button — the desktop frame's verbatim label (:507-512). */
function retryButton(onClick) {
  return el('button', {
    class: 'state-action',
    style: 'margin-top: 0; justify-self: start',
    type: 'button',
    text: 'Retry',
    onclick: onClick,
  });
}

/** A card's typed-error frame: the message + Retry (the desktop hz-frame-error pattern). */
function cardErrorFrame(err, retry) {
  return el(
    'div',
    { style: 'display: grid; gap: 0.5rem' },
    el('div', { class: 'chat-error', text: err.message }),
    retryButton(retry),
  );
}

/** Re-read one card slot in place and repaint (a card's Retry). */
function reloadCard(slot, read) {
  return async () => {
    if (cardsCache == null) cardsCache = { rail: null, status: null, profiles: null };
    cardsCache[slot] = null; // 'Loading…' while the re-read is in flight
    shellRender();
    cardsCache[slot] = await readCard(read);
    shellRender();
  };
}

/** A status line: label + pill parts on one wrapping flex row (desktop hz-status-item). */
const statusItem = (...parts) =>
  el(
    'div',
    { style: 'display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap' },
    ...parts,
  );

/** A status pill: the desktop's pill() with the mobile chip tones (ok→green, bad→red). */
const chip = (text, tone) => el('span', { class: 'chip', 'data-tone': tone, text });

/**
 * The masked pairing-token display (lib/api.js conventions: the token lives in storage
 * and rides requests as Bearer — the DOM only ever sees dots plus the last four
 * characters). Pure; '' stays ''.
 */
export function maskToken(token) {
  const t = typeof token === 'string' ? token : '';
  if (t === '') return '';
  if (t.length <= 4) return '••••';
  return `•••• ${t.slice(-4)}`;
}
// ── Sessions view ─────────────────────────────────────────────────────

/**
 * The Sessions page: the desktop's head ('Sessions' + sub + Refresh), the Hermes-agent
 * rail, the thread panel (the sidebar's controls and rows) and — stacked below per the
 * ≤760px rule (§6.4) — the detail cards. A param opens the transcript detail.
 */
export async function render(param) {
  if (param != null) return renderSessionDetail(param);

  const view = state.views.sessions;
  if (view.phase === 'loading' || view.phase === 'idle') {
    setViewState('sessions', { type: 'load' });
    try {
      // No profile filter: the desktop merges every profile's sessions, newest first.
      const body = await api.sessions({ limit: 100 });
      state.sessionsWarnings = body.warnings ?? [];
      setViewState('sessions', { type: 'ready', data: body.sessions ?? [] });
    } catch (err) {
      setViewState('sessions', { type: 'error', error: err });
    }
  }
  // The cards read once and cache until Refresh (the desktop's cache + Refresh button).
  if (cardsCache == null) {
    const [rail, status, profiles] = await Promise.all([
      readCard(readRail),
      readCard(readStatus),
      readCard(readProfiles),
    ]);
    cardsCache = { rail, status, profiles };
  }
  const st = state.views.sessions;

  const all = st.data ?? [];
  const profilesFound = sessionProfiles(all);
  const visible = sortSessionsByUpdated(
    filterSessions(all, { query: state.filters.query, profile: state.filters.profile }),
  );

  const search = el('input', {
    class: 'search-field',
    type: 'search',
    placeholder: 'Search threads…',
    value: state.filters.query,
    'aria-label': 'Search threads',
    'data-k': 'sessions-search', // the shell restores focus + caret across the rebuild
    oninput: (e) => {
      state.filters.query = e.target.value;
      shellRender();
    },
  });

  const chips = profilesFound.length
    ? el(
        'div',
        { class: 'filter-chips' },
        el('button', {
          class: 'filter-chip',
          type: 'button',
          'aria-pressed': state.filters.profile == null,
          onclick: () => {
            state.filters.profile = null;
            shellRender();
          },
          text: 'All',
        }),
        ...profilesFound.map((p) =>
          el('button', {
            class: 'filter-chip',
            type: 'button',
            'aria-pressed': state.filters.profile === p,
            onclick: () => {
              state.filters.profile = state.filters.profile === p ? null : p;
              // The desktop's picker also makes the pick the new-chat profile (:574).
              if (state.filters.profile === p) state.newChatProfile = p;
              shellRender();
            },
            text: p,
          }),
        ),
      )
    : null;

  // The list's own warnings: the desktop's verbatim 'Not read: <profile>' lines (:725).
  const warnings = (state.sessionsWarnings ?? []).map((w) =>
    el('div', { class: 'warn-note', text: `Not read: ${w}` }),
  );

  let listBody;
  if (st.phase === 'error') listBody = errorBlock(st.error, () => retryView('sessions'));
  else if (st.phase !== 'ready') listBody = loadingBlock();
  else if (all.length === 0)
    listBody = emptyBlock('No sessions yet', 'Send your first message below.');
  else if (visible.length === 0)
    listBody = el('p', {
      class: 'view-note',
      text:
        state.filters.query != null && String(state.filters.query).trim() !== ''
          ? 'No threads match the search.'
          : 'Send your first message below.',
    });
  else listBody = group(...visible.map((s, i) => threadRow(s, i === visible.length - 1)));

  return el(
    'div',
    {},
    el(
      'div',
      { class: 'view-heading' },
      el(
        'span',
        { class: 'view-heading-left' },
        el('h2', { text: 'Sessions' }),
        el('span', { class: 'count-pill', text: `${visible.length}` }),
      ),
      el('button', {
        class: 'state-action',
        style: 'margin-top: 0',
        type: 'button',
        text: 'Refresh',
        'aria-label': 'Refresh the sessions list',
        onclick: () => {
          resetSessionsList();
          setViewState('sessions', { type: 'reset' });
          shellRender();
        },
      }),
    ),
    el('p', { class: 'view-note', text: 'Pick a thread to open it in the Chat tab.' }),
    railNode(),
    el('a', {
      class: 'new-chat-btn',
      href: buildHash('chat'),
      style: 'margin-bottom: 0.75rem',
      text: '+ New chat',
    }),
    chips,
    ...warnings,
    search,
    listBody,
    statusCardNode(),
    phoneCardNode(),
    profilesCardNode(),
    // The two S2 cards sit below Profiles: the page's pins keep Profiles the first
    // collapsible card, and spec §6.4 sanctions the phone's card reordering. Desktop's
    // column order (Usage after Status, Workspace before Profiles) needs no data change —
    // only this stacking does.
    usageCardNode(),
    gitCardNode(),
  );
}

/**
 * The Hermes-agent rail (desktop hermesStatus :530): the presence dot, the label and the
 * version — 'Detecting agents…' while the read is in flight or the entry is missing.
 */
function railNode() {
  const entry = cardsCache?.rail;
  if (entry == null) return el('p', { class: 'view-note', text: 'Detecting agents…' });
  if (entry.phase === 'error')
    return el(
      'div',
      {
        class: 'warn-note',
        style:
          'display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.75rem',
      },
      el('span', { text: entry.error.message }),
      retryButton(reloadCard('rail', readRail)),
    );
  const p = entry.data;
  if (p == null) return el('p', { class: 'view-note', text: 'Detecting agents…' });
  return el(
    'div',
    {
      class: 'group',
      role: 'group',
      'aria-label': 'Hermes agent',
      style:
        'display: flex; align-items: center; gap: 0.5rem; padding: 0.5rem 0.875rem; flex-wrap: wrap; margin-bottom: 0.75rem',
    },
    el('span', { class: 'status-dot', 'data-state': p.found ? 'ok' : 'error' }),
    el('span', { text: p.label ?? 'Hermes Agent', style: 'font-weight: 600' }),
    p.found && p.version != null && p.version !== ''
      ? el('span', { class: 'chip', text: String(p.version) })
      : null,
    p.found
      ? null
      : el('span', { text: p.hint ?? '', style: 'color: var(--ink-3); font-size: 0.75rem' }),
  );
}

/** One thread row: the link + the delete '×' (desktop threadRow :610), or the confirm. */
function threadRow(s, isLast) {
  const ui = listDeleteUI;
  // Waiting on the confirm: the row becomes 'Delete this session?' [Delete] [Cancel].
  if (ui != null && ui.id === s.id) {
    return el(
      'div',
      {
        style:
          'display: flex; align-items: center; gap: 0.5rem; padding: 0.5rem 0.875rem; flex-wrap: wrap',
      },
      el('span', { text: 'Delete this session?' }),
      el('button', {
        class: 'ability-btn ability-btn-danger',
        type: 'button',
        text: ui.busy ? 'Deleting…' : 'Delete',
        disabled: ui.busy || undefined,
        onclick: () => void deleteListSession(s),
      }),
      el('button', {
        class: 'ability-btn',
        type: 'button',
        text: 'Cancel',
        disabled: ui.busy || undefined,
        onclick: () => {
          listDeleteUI = null;
          shellRender();
        },
      }),
      ui.error != null
        ? el('div', { class: 'chat-error', style: 'width: 100%', text: ui.error.message })
        : null,
    );
  }
  const title = s.title ?? truncate(s.id ?? '(untitled)', 40);
  return el(
    'div',
    { style: 'display: flex; align-items: center; gap: 0.5rem; padding-right: 0.875rem' },
    el(
      'a',
      {
        class: 'row',
        // The desktop opens a picked thread in the Chat tab; the chat view delegates the
        // transcript surface back to this module (renderSessionDetail). An id-less row
        // (degraded data) keeps the old no-op link to the list itself.
        href: s.id != null && s.id !== '' ? buildHash('chat', s.id) : buildHash('sessions'),
        style: `flex: 1; min-width: 0${isLast ? '; border-bottom: 0' : ''}`,
      },
      el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'row-title', text: title }),
        // The CLI's own fields: which profile holds the session and when it last ran
        // (the desktop's thread-meta line, :648-651).
        el('span', {
          class: 'row-meta',
          text: [s.profile, s.lastActive].filter(Boolean).join(' · '),
        }),
      ),
      s.tokens != null && s.tokens > 0
        ? el('span', { class: 'chip', text: `${formatTokens(s.tokens)} tok` })
        : null,
    ),
    el('button', {
      class: 'ability-btn ability-btn-danger',
      type: 'button',
      'aria-label': `Delete ${s.title || 'session'}`,
      text: '×',
      onclick: () => {
        listDeleteUI = { id: s.id, busy: false, error: null };
        shellRender();
      },
    }),
  );
}

/**
 * Deletes one thread from the list: the row's own profile pins the store when the merged
 * list tagged it, otherwise the active filter (the desktop's deleteThread :593). Success
 * resets the list (the re-fetch is the truth); a failure keeps the confirm open with the
 * typed error.
 */
async function deleteListSession(s) {
  const armed = listDeleteUI;
  if (armed == null || armed.id !== s.id || armed.busy) return;
  const busy = { id: s.id, busy: true, error: null };
  listDeleteUI = busy;
  shellRender();
  try {
    await api.deleteSession(s.id, s.profile || state.filters.profile || null);
    if (listDeleteUI !== busy) return; // the user moved on meanwhile
    listDeleteUI = null;
    setViewState('sessions', { type: 'reset' });
    shellRender();
  } catch (err) {
    if (listDeleteUI !== busy) return;
    listDeleteUI = { id: s.id, busy: false, error: normalizeError(err) };
    shellRender();
  }
}

/** The Status card (desktop statusCard :3446): presence + gateway items, desktop wording. */
function statusCardNode() {
  const entry = cardsCache?.status;
  let body;
  if (entry == null) body = el('p', { class: 'view-note', text: 'Loading…' });
  else if (entry.phase === 'error')
    body = cardErrorFrame(entry.error, reloadCard('status', readStatus));
  else body = statusItems(entry.data);
  return el(
    'section',
    { style: 'margin-top: 1rem' },
    el('div', { class: 'view-heading' }, el('h2', { text: 'Status' })),
    body,
  );
}

/** The Status card's items — every line the desktop's statusCard renders, in order. */
function statusItems(m) {
  const p = m?.presence ?? {};
  const s = m?.status ?? {};
  const items = [];
  if (p.found)
    items.push(statusItem('Installed: ', chip(p.version ? `v${p.version}` : 'yes', 'green')));
  else {
    // The desktop reads the hint off the status body (m.hint); the mobile status view
    // nests it under presence — both shapes are accepted.
    const hint = m?.hint ?? m?.presence?.hint;
    items.push(
      statusItem(
        'Installed: ',
        chip('not found', 'red'),
        hint != null && hint !== ''
          ? el('span', { text: String(hint), style: 'color: var(--ink-3); font-size: 0.75rem' })
          : null,
      ),
    );
  }
  if (s.gatewayRunning !== undefined)
    items.push(
      statusItem(
        'Gateway: ',
        chip(s.gatewayRunning ? 'running' : 'stopped', s.gatewayRunning ? 'green' : 'red'),
      ),
    );
  if (s.pid) items.push(statusItem(`PID ${s.pid}`));
  if (s.heartbeat) items.push(statusItem(String(s.heartbeat)));
  if (s.sessionsOnDisk !== undefined)
    items.push(statusItem(`${s.sessionsOnDisk} sessions on disk`));
  if (s.sessionFiles !== undefined) items.push(statusItem(`${s.sessionFiles} session files`));
  if (s.skills !== undefined) items.push(statusItem(`${s.skills} skills`));
  return el(
    'div',
    { class: 'group', style: 'padding: 0.875rem; display: grid; gap: 0.5rem' },
    ...items,
  );
}

/**
 * The Phone connection card — INVERTED for the phone (parity spec §5.16 item 16): the
 * desktop shows the enable/disable button, the one-time token, the QR to scan and the
 * reset; here the phone IS the paired device, so the card reports the pairing/connection
 * status and the reconnect path instead. No QR ever renders, and the token stays masked
 * (lib/api.js keeps it in storage; the DOM only sees maskToken()'s dots).
 */
function phoneCardNode() {
  const token = typeof api.getToken === 'function' ? api.getToken() : null;
  const url = typeof api.getDesktopUrl === 'function' ? api.getDesktopUrl() : null;
  const paired = token != null && token !== '';
  const body = paired
    ? el(
        'div',
        { class: 'group', style: 'padding: 0.875rem; display: grid; gap: 0.5rem' },
        el(
          'p',
          { class: 'view-note', style: 'margin: 0' },
          ...(url != null && url !== ''
            ? [
                'Paired with the desktop at ',
                el('code', { text: url, style: 'overflow-wrap: anywhere' }),
                '.',
              ]
            : ['Paired with this server.']),
        ),
        el(
          'p',
          { class: 'view-note', style: 'margin: 0' },
          'Pairing token: ',
          el('code', { text: maskToken(token), style: 'overflow-wrap: anywhere' }),
          ' — masked; the full token stays on this device.',
        ),
        el('button', {
          class: 'state-action',
          style: 'margin-top: 0; justify-self: start',
          type: 'button',
          text: 'Forget pairing',
          'aria-label': 'Forget the pairing and connect again',
          onclick: () => {
            api.setToken(null);
            window.location.hash = buildHash('connect'); // the reconnect path
          },
        }),
      )
    : el(
        'div',
        { class: 'group', style: 'padding: 0.875rem; display: grid; gap: 0.5rem' },
        el('p', {
          class: 'view-note',
          style: 'margin: 0',
          text: 'Not paired — a pairing token from the desktop unlocks it.',
        }),
        // The reconnect path: the Connect view (home.js's hash-button house pattern).
        el('button', {
          class: 'state-action',
          style: 'margin-top: 0; justify-self: start',
          type: 'button',
          text: 'Open Connect',
          onclick: () => {
            window.location.hash = buildHash('connect');
          },
        }),
      );
  return el(
    'section',
    { style: 'margin-top: 1rem' },
    el('div', { class: 'view-heading' }, el('h2', { text: 'Phone connection' })),
    body,
  );
}

/** The Profiles card (desktop profilesCard :3746): a collapsible 'Profiles' section. */
function profilesCardNode() {
  const entry = cardsCache?.profiles;
  let body;
  if (entry == null)
    body = el('p', { class: 'view-note', style: 'padding: 0 0.875rem 0.875rem', text: 'Loading…' });
  else if (entry.phase === 'error')
    body = el(
      'div',
      { style: 'padding: 0 0.875rem 0.875rem' },
      cardErrorFrame(entry.error, reloadCard('profiles', readProfiles)),
    );
  else if (entry.data.length === 0)
    body = el('p', {
      class: 'view-note',
      style: 'padding: 0 0.875rem 0.875rem',
      text: 'No profiles found.',
    });
  else {
    const pairs = entry.data
      .filter((p) => p != null && typeof p === 'object')
      .map((p) =>
        kvRow(
          `${p.current ? '◆ ' : ''}${p.name ?? ''}`,
          [p.model, p.alias].filter(Boolean).join(' · ') || '—',
        ),
      )
      .flat()
      .filter(Boolean);
    body = el('dl', { class: 'kv', style: 'padding: 0 0.875rem 0.875rem' }, ...pairs);
  }
  return el(
    'details',
    { class: 'group', style: 'margin-top: 1rem' },
    el('summary', { text: 'Profiles', style: 'padding: 0.875rem; cursor: pointer' }),
    body,
  );
}

// ── Usage card + Workspace card (S2 parity, agents-console usageCard :2537 / gitCard :3646) ──

/** The Usage window picks — the desktop's picker offers exactly 7/30/90 days. */
const USAGE_DAYS = [7, 30, 90];

/** A token figure or the desktop's em-dash. */
const usageTok = (v) =>
  typeof v === 'number' && Number.isFinite(v) ? `${formatTokens(v)} tok` : '—';

/** A cost figure or the em-dash ($x.xx — the desktop usageCardBody's money() shape). */
const usageMoney = (v) => (typeof v === 'number' && Number.isFinite(v) ? `$${v.toFixed(2)}` : '—');

/** Loads one usage window into the card (the desktop's refreshUsageOverview). */
async function loadUsage(days) {
  if (usageUI == null) usageUI = { open: true, days: 30, entry: null };
  usageUI.days = days ?? usageUI.days;
  usageUI.entry = null; // the desktop's frame shows its empty text until the load lands
  shellRender();
  usageUI.entry = await readCard(() => api.getUsage(usageUI.days));
  shellRender();
}

/** The card's toggle: `open` tracks the native <details>; the first open loads the read.
 * The repaint keeps the freshly-created content in the open card (the DOM was summary-only).
 * The state-equality guard breaks the echo loop: the rebuild that materializes the content
 * re-sets the open attribute, and a browser toggle event for that echo must not re-render. */
function usageToggle(ev) {
  if (usageUI == null) usageUI = { open: false, days: 30, entry: null };
  const open = ev?.target?.open === true;
  if (usageUI.open === open) return;
  usageUI.open = open;
  shellRender();
  if (open && usageUI.entry == null) void loadUsage();
}

/** The overview's figures: the totals rows + the per-model rows (desktop usageCardBody :2583).
 * The daily sparkline stays desktop-only for now — mobileweb has no bar class to render it
 * with (reported per THEME.md §3, not improvised). */
function usageFigures(d) {
  const usage = d?.usage ?? {};
  const totals = usage.totals ?? {};
  const daily = Array.isArray(usage.daily) ? usage.daily : [];
  const byModel = Array.isArray(usage.by_model) ? usage.by_model : [];
  const days = Number(d?.days) || 30;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const empty =
    daily.length === 0 &&
    byModel.length === 0 &&
    !num(totals.total_input) &&
    !num(totals.total_output) &&
    !num(totals.total_cache_read) &&
    !num(totals.total_sessions) &&
    !num(totals.total_api_calls);
  if (empty)
    return el('p', {
      class: 'view-note',
      style: 'margin: 0 0.875rem 0.875rem',
      text: `No usage in the last ${days} days.`,
    });
  const pairs = [
    kvRow('Input', usageTok(totals.total_input)),
    kvRow('Output', usageTok(totals.total_output)),
    kvRow('Cache read', usageTok(totals.total_cache_read)),
    kvRow(
      'Cost',
      `${usageMoney(totals.total_estimated_cost)} est / ${usageMoney(totals.total_actual_cost)} act`,
    ),
    kvRow(
      'Sessions',
      num(totals.total_sessions) != null ? String(num(totals.total_sessions)) : '—',
    ),
    kvRow(
      'API calls',
      num(totals.total_api_calls) != null ? String(num(totals.total_api_calls)) : '—',
    ),
  ]
    .flat()
    .filter(Boolean);
  const modelRows = byModel
    .filter((m) => m != null && typeof m === 'object')
    .map((m) => ({
      name: String(m.model ?? 'model'),
      value: (num(m.input_tokens) ?? 0) + (num(m.output_tokens) ?? 0),
    }))
    .filter((m) => m.value > 0)
    .map((m) => kvRow(m.name, `${formatTokens(m.value)} tok`))
    .flat()
    .filter(Boolean);
  return el('dl', { class: 'kv', style: 'padding: 0 0.875rem 0.875rem' }, ...pairs, ...modelRows);
}

/** The Usage card: the window picker + Refresh over the figures (desktop usageCard :2537). */
function usageCardNode() {
  const ui = usageUI;
  const picker = el(
    'div',
    {
      class: 'filter-chips',
      style: 'margin: 0 0.875rem 0.5rem',
      role: 'group',
      'aria-label': 'Usage window',
    },
    ...USAGE_DAYS.map((d) =>
      el('button', {
        class: 'filter-chip',
        type: 'button',
        'aria-pressed': String((ui?.days ?? 30) === d),
        text: `${d} days`,
        onclick: () => {
          if ((ui?.days ?? 30) !== d) void loadUsage(d);
        },
      }),
    ),
    el('button', {
      class: 'filter-chip',
      type: 'button',
      text: 'Refresh',
      'aria-label': 'Refresh usage',
      onclick: () => void loadUsage(),
    }),
  );
  const entry = ui?.entry ?? null;
  let body;
  if (entry == null)
    body = el('p', {
      class: 'view-note',
      style: 'margin: 0 0.875rem 0.875rem',
      text: 'No usage data yet.',
    });
  else if (entry.phase === 'error')
    body = el(
      'div',
      { style: 'padding: 0 0.875rem 0.875rem' },
      cardErrorFrame(entry.error, () => void loadUsage()),
    );
  else body = usageFigures(entry.data);
  // The card stays summary-only until its first open: the desktop's frame shows its empty
  // text, and the phone's page pins keep the closed list DOM lean (one summary, no content).
  return el(
    'details',
    {
      class: 'group',
      style: 'margin-top: 1rem',
      open: ui?.open === true || undefined,
      ontoggle: usageToggle,
    },
    el('summary', { text: 'Usage', style: 'padding: 0.875rem; cursor: pointer' }),
    ui == null ? null : picker,
    ui == null ? null : body,
  );
}

/** The git write's mode: the shell's permission pick (the desktop rides permMode too). */
const gitMode = () => state.permMode ?? 'supervised';

/** Loads the workspace status into the card (also the write's re-read and the Retry). */
async function gitLoadStatus() {
  if (gitUI == null)
    gitUI = {
      open: true,
      status: null,
      diffOpen: false,
      diff: null,
      message: '',
      confirm: null,
      note: '',
      error: null,
      busy: null,
    };
  gitUI.status = null; // 'Loading…' while the re-read is in flight
  shellRender();
  gitUI.status = await readCard(() => api.getGitStatus());
  shellRender();
}

/** The card's toggle: `open` tracks the native <details>; the first open loads the status.
 * The repaint keeps the freshly-created content in the open card (the DOM was summary-only).
 * The state-equality guard breaks the echo loop (usageToggle's note applies here too). */
function gitToggle(ev) {
  if (gitUI == null)
    gitUI = {
      open: false,
      status: null,
      diffOpen: false,
      diff: null,
      message: '',
      confirm: null,
      note: '',
      error: null,
      busy: null,
    };
  const open = ev?.target?.open === true;
  if (gitUI.open === open) return;
  gitUI.open = open;
  shellRender();
  if (open && gitUI.status == null) void gitLoadStatus();
}

/** The status read's error frame: 501 is the friendly not-yet note (the speaking.js
 * precedent), anything else is the typed error + Retry (the desktop frame pattern). */
function gitErrorFrame(err) {
  if (err?.code === 'unsupported')
    return el('p', {
      class: 'view-note',
      style: 'margin: 0',
      text: 'Workspace controls are not available from the phone yet — the desktop app has to connect its git workspace first.',
    });
  return cardErrorFrame(err, () => void gitLoadStatus());
}

/** One git write (desktop sendGitWrite :3585): the confirm bar re-asks with confirm:true. */
async function sendGitWrite(view, confirm = false, messageOverride) {
  if (gitUI == null || gitUI.busy != null) return;
  const message = String(messageOverride ?? gitUI.message ?? '');
  gitUI.busy = view;
  gitUI.confirm = null;
  gitUI.note = '';
  gitUI.error = null;
  shellRender();
  try {
    if (view === 'gitCommit') await api.gitCommit({ message, mode: gitMode(), confirm });
    else if (view === 'gitPush') await api.gitPush({ mode: gitMode(), confirm });
    else await api.gitOpenPr({ title: message, body: '', mode: gitMode(), confirm });
    gitUI.busy = null;
    gitUI.note =
      view === 'gitCommit' ? 'Committed.' : view === 'gitPush' ? 'Pushed.' : 'Pull request opened.';
    if (view === 'gitCommit') gitUI.message = '';
    // The write landed: re-read the status (the desktop re-asks gitStatus after every write).
    await gitLoadStatus();
  } catch (err) {
    if (gitUI == null) return; // the route left the card meanwhile
    gitUI.busy = null;
    const norm = normalizeError(err);
    if (norm.code === 'confirm_required') {
      // The needs_confirm state (desktop :4812): the bar raises the reason and re-asks —
      // the confirm is the user's, never a bypass.
      gitUI.confirm = { view, reason: norm.message ?? '', message };
    } else {
      gitUI.error = norm;
    }
    shellRender();
  }
}

/** The confirmation bar a confirm_required answer raises (desktop gitConfirmBar :3611). */
function gitConfirmBar() {
  const confirm = gitUI?.confirm ?? null;
  if (confirm == null) return null;
  const mode = gitMode();
  const label = confirm.view.replace('git', '').toLowerCase();
  return el(
    'div',
    {
      class: 'warn-note',
      style: 'margin: 0',
      role: 'group',
      'aria-label': 'Confirm the git write',
    },
    el('p', {
      style: 'margin: 0 0 0.5rem',
      text:
        confirm.reason !== ''
          ? `${confirm.reason} Run it anyway in ${mode} mode?`
          : `Run this ${label} in ${mode} mode?`,
    }),
    el(
      'div',
      { style: 'display: flex; gap: 0.5rem' },
      el('button', {
        class: 'ability-btn',
        type: 'button',
        text: 'Confirm',
        onclick: () => {
          const { view, message } = confirm;
          gitUI.confirm = null;
          void sendGitWrite(view, true, message);
        },
      }),
      el('button', {
        class: 'ability-btn',
        type: 'button',
        text: 'Cancel',
        onclick: () => {
          gitUI.confirm = null;
          shellRender();
        },
      }),
    ),
  );
}

/** Loads the review diff into the card (desktop gitDiff :3700). */
async function gitLoadDiff() {
  gitUI.diff = null;
  gitUI.diff = await readCard(() => api.getGitDiff(false));
  shellRender();
}

/** The review diff's body: the pre-wrap diff, its truncated note, or its typed error. */
function gitDiffNode() {
  const entry = gitUI?.diff ?? null;
  if (entry == null) return el('p', { class: 'view-note', style: 'margin: 0', text: 'Loading…' });
  if (entry.phase === 'error')
    return el('p', { class: 'chat-error', style: 'margin: 0', text: entry.error.message });
  const d = entry.data ?? {};
  if (d.configured === false)
    return el('p', {
      class: 'view-note',
      style: 'margin: 0',
      text: 'No repository configured.',
    });
  if (d.error)
    return el('p', {
      class: 'chat-error',
      style: 'margin: 0',
      text: d.error.message ?? 'The diff could not be read.',
    });
  return el(
    'pre',
    { class: 'mem-file', style: 'margin: 0' },
    d.diff || '(no changes against HEAD)',
    d.truncated ? ' — truncated' : '',
  );
}

/** The configured workspace's body: the branch row, the file list, the diff and the writes. */
function gitStatusBody(m) {
  const ui = gitUI;
  const files = Array.isArray(m.files) ? m.files : [];
  const busy = ui.busy != null;
  return el(
    'div',
    { style: 'display: grid; gap: 0.5rem' },
    statusItem(
      el('code', { text: m.branch ?? '(detached)', style: 'overflow-wrap: anywhere' }),
      m.upstream ? el('span', { class: 'row-meta', text: `→ ${m.upstream}` }) : null,
      m.ahead ? chip(`↑${m.ahead}`, 'green') : null,
      m.behind ? chip(`↓${m.behind}`, 'yellow') : null,
      m.dirty ? chip(`${files.length} changed`, 'yellow') : chip('clean', 'green'),
    ),
    files.length > 0
      ? el(
          'div',
          { class: 'group', style: 'max-height: 12rem; overflow: auto' },
          ...files.slice(0, 8).map((f) =>
            el(
              'div',
              { class: 'row', style: 'min-height: 0' },
              el(
                'span',
                { class: 'row-main', style: 'min-width: 0' },
                el('span', {
                  class: 'row-meta',
                  style: 'white-space: normal; overflow-wrap: anywhere',
                  text: `${f.status} ${f.path}`,
                }),
              ),
            ),
          ),
          files.length > 8
            ? el(
                'div',
                { class: 'row', style: 'min-height: 0' },
                el('span', { class: 'row-meta', text: `…and ${files.length - 8} more` }),
              )
            : null,
        )
      : null,
    el(
      'div',
      { style: 'display: flex; gap: 0.5rem; flex-wrap: wrap' },
      el('button', {
        class: 'ability-btn',
        type: 'button',
        'aria-pressed': String(ui.diffOpen === true),
        text: ui.diffOpen ? 'Hide diff' : 'Review diff',
        onclick: () => {
          ui.diffOpen = !ui.diffOpen;
          if (ui.diffOpen && ui.diff == null) void gitLoadDiff();
          shellRender();
        },
      }),
    ),
    ui.diffOpen ? gitDiffNode() : null,
    el(
      'div',
      { style: 'display: flex; gap: 0.5rem; flex-wrap: wrap' },
      el('input', {
        class: 'search-field',
        type: 'text',
        placeholder: 'Commit message…',
        'aria-label': 'Commit message',
        value: ui.message ?? '',
        style: 'flex: 1; min-width: 0',
        disabled: busy || undefined,
        oninput: (e) => {
          ui.message = e.target.value;
        },
        onkeydown: (e) => {
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            void sendGitWrite('gitCommit');
          }
        },
      }),
      el('button', {
        class: 'ability-btn',
        type: 'button',
        text: 'Commit',
        disabled: busy || undefined,
        onclick: () => void sendGitWrite('gitCommit'),
      }),
      el('button', {
        class: 'ability-btn',
        type: 'button',
        text: 'Push',
        disabled: busy || undefined,
        onclick: () => void sendGitWrite('gitPush'),
      }),
      el('button', {
        class: 'ability-btn',
        type: 'button',
        text: 'Open PR',
        disabled: busy || undefined,
        onclick: () => void sendGitWrite('gitPr'),
      }),
    ),
    gitConfirmBar(),
    ui.note != null && ui.note !== ''
      ? el('p', { class: 'view-note', style: 'margin: 0', text: ui.note })
      : null,
    ui.error != null
      ? el('div', { class: 'chat-error', style: 'margin: 0', text: ui.error.message })
      : null,
  );
}

/** The Workspace card (desktop gitCard :3646): branch state, the review diff, the writes.
 * Summary-only until its first open, like the Usage card (the closed list DOM stays lean). */
function gitCardNode() {
  const ui = gitUI;
  const entry = ui?.status ?? null;
  let body;
  if (ui == null) body = null;
  else if (entry == null)
    body = el('p', {
      class: 'view-note',
      style: 'margin: 0; padding: 0 0.875rem 0.875rem',
      text: 'Loading…',
    });
  else if (entry.phase === 'error')
    body = el('div', { style: 'padding: 0 0.875rem 0.875rem' }, gitErrorFrame(entry.error));
  else if (entry.data?.configured === false)
    body = el('p', {
      class: 'view-note',
      style: 'margin: 0; padding: 0 0.875rem 0.875rem',
      text: 'No repository configured — set VOICEASSISTANTS_GIT_REPO on the desktop to point the workspace at one.',
    });
  else if (entry.data?.error)
    body = el('p', {
      class: 'chat-error',
      style: 'margin: 0; padding: 0 0.875rem 0.875rem',
      text: entry.data.error.message ?? 'The workspace could not be read.',
    });
  else body = el('div', { style: 'padding: 0 0.875rem 0.875rem' }, gitStatusBody(entry.data));
  return el(
    'details',
    {
      class: 'group',
      style: 'margin-top: 1rem',
      open: ui?.open === true || undefined,
      ontoggle: gitToggle,
    },
    el('summary', { text: 'Workspace', style: 'padding: 0.875rem; cursor: pointer' }),
    body,
  );
}

/**
 * Transient UI state for the session detail's Rename/Delete actions:
 * `{ id, mode: 'rename' | 'delete', draft, note, busy }`, or null when neither form is open.
 * Scoped to one session id — reset when another session renders or the route leaves the detail —
 * and WebView-safe: the forms render inline instead of using window.prompt / window.confirm.
 */
let sessionDetailMode = null;

/**
 * Session transcript view: the cached export of one session's messages. Exported because
 * two routes show it — the sessions detail (#/sessions/<id>) and the chat tab's thread
 * (#/chat/<id>, the desktop's "open it in the Chat tab") — and the router delegates.
 */
export async function renderSessionDetail(id) {
  // The rename/delete UI is transient and belongs to one open session: drop it when another renders.
  if (sessionDetailMode != null && sessionDetailMode.id !== id) sessionDetailMode = null;
  const key = `session:${id}`;
  if (state.sessionCache?.key !== key || state.sessionCache?.phase !== 'ready') {
    state.sessionCache = { key, phase: 'loading' };
    try {
      const body = await api.session(id);
      state.sessionCache = { key, phase: 'ready', body };
    } catch (err) {
      state.sessionCache = { key, phase: 'error', err };
    }
  }
  const cache = state.sessionCache;
  if (cache.key !== key) return loadingBlock();
  if (cache.phase === 'loading') return loadingBlock('Loading transcript…');
  if (cache.phase === 'error') {
    if (isUnauthorized(cache.err)) return errorBlock(cache.err, null);
    if (cache.err?.code === 'http_404' || cache.err?.status === 404) {
      return el(
        'div',
        {},
        el(
          'div',
          { class: 'detail-head' },
          backButton('#/sessions'),
          el('h2', { class: 'detail-title', text: 'Session not found' }),
        ),
        emptyBlock('This session is gone', 'It may have been deleted or expired.'),
      );
    }
    return errorBlock(cache.err, () => {
      state.sessionCache = null;
      shellRender();
    });
  }

  const { session, messages } = cache.body;
  // D1 (§11): rehydrate this session's open prompts once per mount; sendChat forces a
  // re-read after every done frame. The read is best effort and repaints on arrival.
  const promptSid = session?.id ?? id;
  if (state.prompts.restoredFor !== promptSid) void restorePrompts(key, promptSid);
  // S2 parity: the open session's activity strip re-reads on mount (the desktop polls it
  // every 5 s; the phone refreshes on mount/send/settle — views/chat.js refreshTaskStrip).
  void refreshTaskStrip(key, promptSid);
  const head = el(
    'div',
    { class: 'detail-head' },
    backButton('#/sessions'),
    el('h2', {
      class: 'detail-title',
      text: session?.title ?? truncate(session?.id ?? 'Session', 48),
    }),
  );

  const bubbles = (Array.isArray(messages) ? messages : []).map((m) =>
    el(
      'div',
      { class: 'bubble', 'data-role': m.role ?? 'assistant' },
      el('span', { class: 'bubble-role', text: m.role ?? 'message' }),
      el('div', { class: 'bubble-body', text: m.text ?? '' }),
      m.role !== 'user' && String(m.text ?? '').trim() !== ''
        ? el('button', {
            class: 'bubble-speak',
            type: 'button',
            'aria-label': 'Read aloud',
            title: 'Read aloud',
            text: '🔊',
            onclick: () =>
              // The desktop caps one read-aloud at SPEAK_LIMIT (agents-console.js bubble()).
              speakText(String(m.text ?? '').slice(0, SPEAK_LIMIT), {
                synth: window.speechSynthesis,
              }),
          })
        : null,
      m.at ? el('span', { class: 'bubble-time', text: relativeTime(m.at) }) : null,
    ),
  );

  // The Hermes-style composer: keep talking in this session (the CLI resumes it by id).
  const bar = chatBar({
    key,
    placeholder: 'Message the agent…',
    onSend: (text) =>
      sendChat({ key, sessionId: session?.id ?? id, profile: session?.profile ?? null, text }),
  });
  return el(
    'div',
    { class: 'chat-page' },
    head,
    sessionActionsRow(id, session),
    el(
      'div',
      { class: 'thread' },
      ...bubbles,
      messages.length === 0
        ? emptyBlock('No messages', 'This session has no recorded messages — say hello below.')
        : null,
      chatPendingBubble(key),
    ),
    promptCards(key, promptSid),
    chatStreamNote(key),
    chatErrorNote(key),
    execNote(),
    chatSpeakNote(),
    taskStripNode(key),
    bar,
  );
}

// ── Session detail: rename & delete ───────────────────────────────────

/**
 * The compact action row under the session header: Rename and Delete at rest, or the inline
 * form the user opened. Everything renders through el() — WKWebView has no window.prompt and
 * no window.confirm worth trusting, so both flows happen inline.
 */
function sessionActionsRow(id, session) {
  const mode = sessionDetailMode;
  if (mode != null && mode.id === id) {
    if (mode.mode === 'rename') return sessionRenameForm(id, session, mode);
    if (mode.mode === 'delete') return sessionDeletePrompt(id, session, mode);
  }
  return el(
    'div',
    { style: 'display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap' },
    el('button', {
      class: 'state-action',
      type: 'button',
      style: 'margin-top: 0',
      text: 'Rename',
      'aria-label': 'Rename session',
      onclick: () => openSessionRename(id, session),
    }),
    el('button', {
      class: 'state-action',
      type: 'button',
      style: 'margin-top: 0; color: var(--ui-red)',
      text: 'Delete',
      'aria-label': 'Delete session',
      onclick: () => openSessionDelete(id),
    }),
    // The desktop chat head's '+ New chat' (chatHead :4091-4106): the phone's way to
    // start over from an open transcript.
    el('a', { class: 'new-chat-btn', href: buildHash('chat'), text: '+ New chat' }),
  );
}

/** Opens the inline rename form, pre-filled with the session's current title. */
function openSessionRename(id, session) {
  sessionDetailMode = { id, mode: 'rename', draft: session?.title ?? '', note: null, busy: false };
  shellRender();
}

/** Opens the inline delete confirmation for this session. */
function openSessionDelete(id) {
  sessionDetailMode = { id, mode: 'delete', draft: '', note: null, busy: false };
  shellRender();
}

/** Hides whichever inline form is open. */
function closeSessionDetailMode() {
  sessionDetailMode = null;
  shellRender();
}

/** The inline note inside the forms: a soft warning (empty title) or a red API error. */
function sessionModeNote(mode) {
  if (mode.note == null) return null;
  return el('div', {
    class: mode.note.tone === 'error' ? 'chat-error' : 'warn-note',
    style: 'margin: 0',
    text: mode.note.text,
  });
}

/** The inline rename form: a pre-filled title field with Save and Cancel. */
function sessionRenameForm(id, session, mode) {
  return el(
    'div',
    { class: 'group', style: 'padding: 0.875rem; display: grid; gap: 0.75rem' },
    el(
      'label',
      { style: 'display: grid; gap: 0.25rem' },
      el('span', { text: 'Rename session' }),
      el('input', {
        class: 'search-field',
        type: 'text',
        value: mode.draft ?? '',
        placeholder: 'Session title',
        'aria-label': 'Session title',
        autocomplete: 'off',
        oninput: (e) => {
          mode.draft = e.target.value;
        },
        onkeydown: (e) => {
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            saveSessionRename(id, session);
          }
        },
      }),
    ),
    sessionModeNote(mode),
    el(
      'div',
      { style: 'display: flex; gap: 0.5rem' },
      el('button', {
        class: 'state-action',
        type: 'button',
        style: 'margin-top: 0',
        text: mode.busy ? 'Saving…' : 'Save',
        disabled: mode.busy || undefined,
        onclick: () => saveSessionRename(id, session),
      }),
      el('button', {
        class: 'state-action',
        type: 'button',
        style: 'margin-top: 0',
        text: 'Cancel',
        disabled: mode.busy || undefined,
        onclick: closeSessionDetailMode,
      }),
    ),
  );
}

/** The inline delete confirmation: the question with Delete and Cancel. */
function sessionDeletePrompt(id, session, mode) {
  return el(
    'div',
    { class: 'group', style: 'padding: 0.875rem; display: grid; gap: 0.75rem' },
    el('div', { text: 'Delete this session?' }),
    sessionModeNote(mode),
    el(
      'div',
      { style: 'display: flex; gap: 0.5rem' },
      el('button', {
        class: 'state-action',
        type: 'button',
        style: 'margin-top: 0; color: var(--ui-red)',
        text: mode.busy ? 'Deleting…' : 'Delete',
        disabled: mode.busy || undefined,
        onclick: () => deleteSessionNow(id, session),
      }),
      el('button', {
        class: 'state-action',
        type: 'button',
        style: 'margin-top: 0',
        text: 'Cancel',
        disabled: mode.busy || undefined,
        onclick: closeSessionDetailMode,
      }),
    ),
  );
}

/**
 * Saves the inline rename: trims the draft, posts it through the API, then drops the transcript
 * cache and the sessions list cache so both re-fetch (the detail shows the new title, and the
 * list shows it too when the user goes back).
 */
async function saveSessionRename(id, session) {
  const mode = sessionDetailMode;
  if (mode == null || mode.id !== id || mode.mode !== 'rename' || mode.busy) return;
  const title = String(mode.draft ?? '').trim();
  if (title === '') {
    mode.note = { text: 'Enter a title first.', tone: 'warn' };
    shellRender();
    return;
  }
  mode.busy = true;
  mode.note = null;
  shellRender();
  try {
    await api.renameSession(id, title, session?.profile ?? null);
    // Drop this session's transcript (and the list cache) so both re-fetch with the new title —
    // but only while they still hold this session, in case the user navigated elsewhere meanwhile.
    if (state.sessionCache?.key === `session:${id}`) state.sessionCache = null;
    setViewState('sessions', { type: 'reset' });
    if (sessionDetailMode === mode) sessionDetailMode = null;
    shellRender();
  } catch (err) {
    if (sessionDetailMode !== mode) return; // the user left this form while the save was in flight
    mode.busy = false;
    mode.note = { text: normalizeError(err).message, tone: 'error' };
    shellRender();
  }
}

/**
 * Deletes the confirmed session, then returns to the sessions list — but only while the user is
 * still on this session's detail, so a slow delete never yanks them off another view.
 */
async function deleteSessionNow(id, session) {
  const mode = sessionDetailMode;
  if (mode == null || mode.id !== id || mode.mode !== 'delete' || mode.busy) return;
  mode.busy = true;
  mode.note = null;
  shellRender();
  try {
    await api.deleteSession(id, session?.profile ?? null);
    if (state.sessionCache?.key === `session:${id}`) state.sessionCache = null;
    setViewState('sessions', { type: 'reset' });
    if (sessionDetailMode === mode) sessionDetailMode = null;
    const route = parseHash(window.location.hash);
    if (route.view === 'sessions' && route.param === id) {
      window.location.hash = buildHash('sessions'); // the hashchange listener renders the list
    } else {
      shellRender(); // the user moved on meanwhile: refresh whatever view they are on now
    }
  } catch (err) {
    if (sessionDetailMode !== mode) return; // the user left this form while the delete was in flight
    mode.busy = false;
    mode.note = { text: normalizeError(err).message, tone: 'error' };
    shellRender();
  }
}
