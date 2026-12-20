// Hermes mobile web — app entry.
// Hash routing (#/sessions #/profiles #/cron #/status) renders the four console views over the
// desktop LAN API; the pairing token travels in the URL fragment and is absorbed on load.

import { createApi, extractTokenFromHash, validateConnection } from './lib/api.js';
import {
  confirmReducer,
  createConfirmState,
  createCronForm,
  CRON_FIELD_CAPS,
  cronFormBody,
  cronFormCanSave,
  cronFormReducer,
  cronNeedsConfirm,
} from './lib/cronform.js';
import { relativeTime, formatSchedule, truncate } from './lib/format.js';
import { extractPhoneRunBlocks, formatExecFeedback, runPhoneSandbox } from './lib/phoneexec.js';
import { createNotifier } from './lib/notify.js';
import {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODE_OPTIONS,
  execNeedsApproval,
  normalizeMode,
} from './lib/perm.js';
import { createDictation, hasDictation, speakText } from './lib/voice.js';
import { render as renderHome } from './views/home.js';
import { render as renderMemory } from './views/memory.js';
import { render as renderModel } from './views/model.js';
import { render as renderAbilities } from './views/abilities.js';
import { render as renderSettings } from './views/settings.js';
import { render as renderWhatsnew } from './views/whatsnew.js';
import { render as renderMore } from './views/more.js';
import {
  applyChatReply,
  buildHash,
  DEFAULT_VIEW,
  filterSessions,
  initialViewState,
  normalizeError,
  parseHash,
  reduceViews,
  sessionProfiles,
  sortSessionsByUpdated,
  VIEWS,
} from './lib/state.js';

/** The <main> container every view renders into. */
const $main = document.getElementById('app-main');
/** The header title, set per view. */
const $title = document.getElementById('app-title');
/** The header status pill (connected / pairing required / offline). */
const $status = document.getElementById('app-status');

// ── Token handoff ─────────────────────────────────────────────────────
// The app URL may carry the pairing token as a URL fragment (a query-style
// parameter inside the hash). Move it into sessionStorage IMMEDIATELY and
// strip it from the location hash so it never lingers in the URL, referrer,
// or history. See absorbTokenFromUrl() at the bottom of this file.

/** The token-aware LAN API client (lib/api.js). */
const api = createApi();

// ── App state ─────────────────────────────────────────────────────────

/** sessionStorage key for the run-target choice. */
const EXEC_MODE_KEY = 'hermes.exec.mode';

/** Reads the persisted run target ('desktop' when absent or storage is unavailable). */
function loadExecMode() {
  try {
    return window.sessionStorage.getItem(EXEC_MODE_KEY) === 'phone' ? 'phone' : 'desktop';
  } catch {
    return 'desktop';
  }
}

/** Persists the run-target choice; best effort when storage is unavailable. */
function saveExecMode(mode) {
  try {
    window.sessionStorage.setItem(EXEC_MODE_KEY, mode);
  } catch {
    // Storage unavailable: the choice simply won't persist.
  }
}

/** sessionStorage key for the permission-mode pick. */
const PERM_MODE_KEY = 'hermes.perm.mode';

/** Reads the persisted permission mode (auto when absent or storage is unavailable). */
function loadPermMode() {
  try {
    return normalizeMode(window.sessionStorage.getItem(PERM_MODE_KEY));
  } catch {
    return DEFAULT_PERMISSION_MODE;
  }
}

/** Persists the permission-mode pick; best effort when storage is unavailable. */
function savePermMode(mode) {
  try {
    window.sessionStorage.setItem(PERM_MODE_KEY, mode);
  } catch {
    // Storage unavailable: the choice simply won't persist.
  }
}

/** Mutable app state: current route, per-view state machines, filters and caches. */
const state = {
  route: parseHash(window.location.hash),
  // Per-view state machines: { [view]: { phase, data, error } }
  views: {
    sessions: initialViewState(),
    profiles: initialViewState(),
    cron: initialViewState(),
    status: initialViewState(),
  },
  // The provider the chat composer talks to — 'hermes', the app's one agent.
  activeProvider: 'hermes',
  // Sessions list filters (pure logic lives in lib/state.js).
  filters: { query: '', profile: null },
  // Profiles the desktop could not read while merging the sessions list.
  sessionsWarnings: [],
  // Status polling timer id (only while the status view is visible).
  statusTimer: null,
  // Session-detail cache + render sequencing.
  sessionCache: null,
  // In-flight chat send, tied to a view key so a stale flag never leaks into another view.
  // `stream` carries the live NDJSON send ({ text, controller }); `note` is the dead-stream
  // note ({ href }) shown when the connection dropped without a terminal frame (§3.4).
  chat: { key: null, sending: false, error: null, stream: null, note: null },
  // Gateway clarify/approval cards for the chat surface currently open, keyed the same way
  // as state.chat so cards never leak into another view. `acked` tracks the approval
  // request_ids already acknowledged with approval.received — once per id (§4.5).
  prompts: { key: null, items: [], note: null, restoredFor: null, acked: new Set() },
  // Profile picked for a new chat (null = the CLI's active profile).
  newChatProfile: null,
  // One-shot cache of the profile list for the chat picker.
  profilesCache: null,
  // Run target chosen in the composer ('desktop' | 'phone'), persisted per tab.
  execMode: loadExecMode(),
  // Permission mode picked in the composer ('supervised' | 'auto' | 'full'), persisted per tab.
  permMode: loadPermMode(),
  // Dictation state of the composer's mic ({ listening, error }).
  voice: { listening: false, error: null },
  // Transient note while the phone runs the agent's snippets ({ key, text } | null).
  execNote: null,
  // Connect view (native pairing): the form's in-progress values + validation phase.
  connect: { url: '', token: '', phase: 'idle', error: null },
};

/** Monotonic render counter: a render commits only while its sequence is still the newest. */
let renderSeq = 0;

/**
 * The live streaming bubble's body node, captured at render-commit time so delta frames
 * can update it in place (§3.3) — a full pane rebuild per chunk is what made desktop
 * streaming jank. Null whenever the committed view holds no pending bubble.
 */
let streamBodyNode = null;

/**
 * Transient UI for one open cron detail: { id, confirm, note, busy }. The two-step
 * confirm state is lib/cronform.js's reducer; `note` is the inline outcome line
 * (success / 409 conflict / typed error); `busy` is the verb in flight (one action
 * at a time — a late answer can't hit the next). Scoped to one job id.
 */
let cronDetailUI = null;

/**
 * Transient UI for the cron new/edit form view, keyed by form key ('new' /
 * `edit:<id>`) so navigating between forms rebuilds it: the lib/cronform.js state
 * machine plus the D2 gallery state (mode, blueprint, slot values), the delivery
 * targets pick and the in-flight instantiate flag.
 */
let cronFormUI = null;

// ── Voice & notifications (lib/voice.js, lib/notify.js) ───────────────

/** The header's notification toggle (null when the page predates it). */
const $notify = document.getElementById('notify-toggle');

/** The phone notifier: enabled flag persisted in sessionStorage, permission asked on demand. */
const notifier = createNotifier({
  Notification: window.Notification,
  storage: window.sessionStorage,
});

/** The composer input currently on screen, so dictation can append its transcript. */
let composerInput = null;

/** The one dictation session; its transcript lands in the composer draft. */
const dictation = createDictation({
  Recognition: window.SpeechRecognition ?? window.webkitSpeechRecognition,
  lang: window.navigator?.language || 'en-US',
  onResult: (text) => {
    state.voice.listening = false;
    if (composerInput) {
      composerInput.value = composerInput.value ? `${composerInput.value} ${text}` : text;
    }
    render();
  },
  onError: (reason) => {
    state.voice.listening = false;
    state.voice.error = reason;
    render();
  },
  onEnd: () => {
    state.voice.listening = false;
    render();
  },
});

/** Refreshes the header toggle's glyph and aria state from the notifier. */
function refreshNotifyToggle() {
  if (!$notify) return;
  const on = notifier.enabled();
  $notify.textContent = on ? '🔔' : '🔕';
  $notify.setAttribute('aria-pressed', String(on));
  $notify.classList.toggle('on', on);
}

/** The toggle click: turn off when on, otherwise ask permission once and turn on when granted. */
$notify?.addEventListener('click', async () => {
  if (notifier.enabled()) {
    notifier.setEnabled(false);
    refreshNotifyToggle();
    return;
  }
  const perm = await notifier.requestPermission();
  if (perm === 'granted') notifier.setEnabled(true);
  refreshNotifyToggle();
});
refreshNotifyToggle();

/** Reset a view's phase and re-render so its fetch runs again. */
function retryView(view) {
  setViewState(view, { type: 'reset' });
  render();
}

/** Header title per view. */
const VIEW_TITLES = {
  sessions: 'Sessions',
  profiles: 'Profiles',
  cron: 'Cron',
  status: 'Status',
  chat: 'Chat',
  connect: 'Connect',
  home: 'Home',
  memory: 'Memory',
  model: 'Model',
  abilities: 'Abilities',
  settings: 'Settings',
  whatsnew: "What's new",
  more: 'More',
};

/** Applies one reducer action to a view's state machine (lib/state.js). */
function setViewState(view, action) {
  state.views = reduceViews(state.views, view, action);
}

/** Sets the header status pill's text and tone (data-state drives the colour). */
function setHeaderStatus(text, stateName) {
  $status.textContent = text ?? '';
  if (stateName) $status.dataset.state = stateName;
  else delete $status.dataset.state;
}

// ── DOM helpers ───────────────────────────────────────────────────────

/** Builds an element from a tag, props (class, text, click handlers, attributes) and children. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(
      typeof child === 'string' || typeof child === 'number'
        ? document.createTextNode(String(child))
        : child,
    );
  }
  return node;
}

/** The shared state panel (loading/error/empty) with an optional action button. */
function stateBlock(kind, title, message, actionLabel = null, onAction = null) {
  return el(
    'div',
    { class: 'state', 'data-kind': kind },
    kind === 'loading' ? el('div', { class: 'spinner', 'aria-hidden': 'true' }) : null,
    el('div', { class: 'state-title', text: title }),
    message ? el('div', { class: 'state-message', text: message }) : null,
    actionLabel && onAction
      ? el('button', {
          class: 'state-action',
          type: 'button',
          onclick: onAction,
          text: actionLabel,
        })
      : null,
  );
}

/** Error panel for a failed fetch; 401s read as "pairing required". */
function errorBlock(err, retry) {
  const code = err?.code ?? 'unknown';
  const pairing = code === 'unauthorized' || err?.status === 401;
  return stateBlock(
    'error',
    pairing ? 'Pairing required' : 'Something went wrong',
    pairing
      ? 'This page needs a pairing token from the desktop app. The Hermes pane on your desktop shows it: turn on Allow phone connection, then copy the token from there.'
      : code === 'network'
        ? 'Could not reach the desktop server. Check that you are on the same network, then try again.'
        : (err?.message ?? 'Unknown error.'),
    retry ? 'Try again' : null,
    retry ?? undefined,
  );
}

/** Empty-state panel. */
function emptyBlock(title, message) {
  return stateBlock('empty', title, message);
}

/** Loading panel with a spinner. */
function loadingBlock(label = 'Loading…') {
  return stateBlock('loading', label);
}

/** A grouped list container (the rounded card rows sit in). */
function group(...rows) {
  return el('div', { class: 'group' }, ...rows);
}

/** A dt/dd pair for key-value lists; null when the value is empty. */
function kvRow(label, value) {
  if (value == null || value === '') return null;
  return [el('dt', { text: label }), el('dd', { text: String(value) })];
}

// ── Pairing hint helper for 401s anywhere ─────────────────────────────

/** Whether an error means the pairing token is missing or was rejected. */
function isUnauthorized(err) {
  return err != null && (err.code === 'unauthorized' || err.status === 401);
}

// ── Connect view (native app pairing) ─────────────────────────────────

/** The Connect button: validate, persist the desktop URL + token, then leave the Connect view. */
async function doConnect(urlInput, tokenInput) {
  state.connect.url = urlInput.value;
  state.connect.token = tokenInput.value;
  state.connect.phase = 'connecting';
  state.connect.error = null;
  render();
  try {
    await validateConnection({ url: state.connect.url, token: state.connect.token });
    api.setDesktopUrl(state.connect.url);
    if (String(state.connect.token).trim() !== '') api.setToken(state.connect.token);
    state.connect.phase = 'idle';
    window.location.hash = buildHash(DEFAULT_VIEW); // the hashchange listener renders the app
  } catch (err) {
    state.connect.phase = 'error';
    state.connect.error = normalizeError(err);
    render();
  }
}

/**
 * The Connect view (#/connect): the native app's pairing screen. Enter the desktop's LAN address
 * and pairing token, validate them, and persist them so every later request targets that desktop.
 * The LAN web app is served same-origin and never needs this screen, but the route stays
 * reachable for re-pointing the app at a different desktop.
 */
async function renderConnect() {
  const c = state.connect;
  if (c.phase === 'connecting') return loadingBlock('Connecting…');
  const urlInput = el('input', {
    class: 'search-field',
    type: 'url',
    value: c.url || api.getDesktopUrl() || '',
    placeholder: 'http://192.168.1.50:8742',
    'aria-label': 'Desktop address',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    oninput: (e) => {
      c.url = e.target.value;
    },
  });
  const tokenInput = el('input', {
    class: 'search-field',
    type: 'text',
    value: c.token || api.getToken() || '',
    placeholder: 'pairing token (empty on the desktop itself)',
    'aria-label': 'Pairing token',
    autocomplete: 'off',
    oninput: (e) => {
      c.token = e.target.value;
    },
  });
  return el(
    'div',
    {},
    el('div', { class: 'view-heading' }, el('h2', { text: 'Connect to your desktop' })),
    el(
      'div',
      { class: 'group', style: 'padding: 0.875rem; display: grid; gap: 0.75rem' },
      el(
        'label',
        { style: 'display: grid; gap: 0.25rem' },
        el('span', { text: 'Desktop address' }),
        urlInput,
      ),
      el(
        'label',
        { style: 'display: grid; gap: 0.25rem' },
        el('span', { text: 'Pairing token' }),
        tokenInput,
      ),
      el('button', {
        class: 'state-action',
        type: 'button',
        text: 'Connect',
        onclick: () => doConnect(urlInput, tokenInput),
      }),
    ),
    c.phase === 'error' && c.error != null
      ? errorBlock(c.error, () => doConnect(urlInput, tokenInput))
      : null,
    el('div', {
      class: 'refresh-note',
      text: 'On the desktop, Settings → General → "Allow phone connection" shows this address and token.',
    }),
  );
}

// ── Sessions view ─────────────────────────────────────────────────────

/** Sessions view: search, profile filters and the merged recent list; a param opens the detail view. */
async function renderSessions(param) {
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
  const st = state.views.sessions;
  if (st.phase === 'error') return errorBlock(st.error, () => retryView('sessions'));
  if (st.phase !== 'ready') return loadingBlock();

  const all = st.data ?? [];
  const profiles = sessionProfiles(all);
  const visible = sortSessionsByUpdated(
    filterSessions(all, { query: state.filters.query, profile: state.filters.profile }),
  );

  const search = el('input', {
    class: 'search-field',
    type: 'search',
    placeholder: 'Search sessions…',
    value: state.filters.query,
    'aria-label': 'Search sessions',
    oninput: (e) => {
      state.filters.query = e.target.value;
      render();
    },
  });

  const chips = profiles.length
    ? el(
        'div',
        { class: 'filter-chips' },
        el('button', {
          class: 'filter-chip',
          type: 'button',
          'aria-pressed': state.filters.profile == null,
          onclick: () => {
            state.filters.profile = null;
            render();
          },
          text: 'All',
        }),
        ...profiles.map((p) =>
          el('button', {
            class: 'filter-chip',
            type: 'button',
            'aria-pressed': state.filters.profile === p,
            onclick: () => {
              state.filters.profile = state.filters.profile === p ? null : p;
              render();
            },
            text: p,
          }),
        ),
      )
    : null;

  const warnings = state.sessionsWarnings?.length
    ? el('div', {
        class: 'warn-note',
        text: `Some profiles could not be read: ${state.sessionsWarnings.join(', ')}`,
      })
    : null;

  if (all.length === 0) {
    return el(
      'div',
      {},
      search,
      warnings,
      emptyBlock('No sessions yet', 'Send your first message and the conversation shows up here.'),
      el('a', { class: 'new-chat-btn', href: '#/chat', text: 'New chat' }),
    );
  }

  const rows = visible.map((s) =>
    el(
      'a',
      { class: 'row', href: buildHash('sessions', s.id) },
      el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'row-title', text: s.title ?? truncate(s.id ?? '(untitled)', 40) }),
        el('span', {
          class: 'row-meta',
          // The CLI's own fields: which profile holds the session, its source and last activity.
          text: [s.profile, s.source, s.lastActive].filter(Boolean).join(' · '),
        }),
      ),
    ),
  );

  return el(
    'div',
    {},
    search,
    chips,
    warnings,
    el(
      'div',
      { class: 'view-heading' },
      el(
        'span',
        { class: 'view-heading-left' },
        el('h2', { text: 'Recent' }),
        el('span', { class: 'count-pill', text: `${visible.length}` }),
      ),
      el('a', { class: 'new-chat-btn', href: '#/chat', text: 'New chat' }),
    ),
    rows.length > 0
      ? group(...rows)
      : emptyBlock('No matches', 'No sessions match the current search or filter.'),
  );
}

/**
 * Transient UI state for the session detail's Rename/Delete actions:
 * `{ id, mode: 'rename' | 'delete', draft, note, busy }`, or null when neither form is open.
 * Scoped to one session id — reset when another session renders or the route leaves the detail —
 * and WebView-safe: the forms render inline instead of using window.prompt / window.confirm.
 */
let sessionDetailMode = null;

/** Session transcript view: the cached export of one session's messages. */
async function renderSessionDetail(id) {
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
      render();
    });
  }

  const { session, messages } = cache.body;
  // D1 (§11): rehydrate this session's open prompts once per mount; sendChat forces a
  // re-read after every done frame. The read is best effort and repaints on arrival.
  const promptSid = session?.id ?? id;
  if (state.prompts.restoredFor !== promptSid) void restorePrompts(key, promptSid);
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
            onclick: () => speakText(m.text, { synth: window.speechSynthesis }),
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
    { style: 'display: flex; gap: 0.5rem' },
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
  );
}

/** Opens the inline rename form, pre-filled with the session's current title. */
function openSessionRename(id, session) {
  sessionDetailMode = { id, mode: 'rename', draft: session?.title ?? '', note: null, busy: false };
  render();
}

/** Opens the inline delete confirmation for this session. */
function openSessionDelete(id) {
  sessionDetailMode = { id, mode: 'delete', draft: '', note: null, busy: false };
  render();
}

/** Hides whichever inline form is open. */
function closeSessionDetailMode() {
  sessionDetailMode = null;
  render();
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
    render();
    return;
  }
  mode.busy = true;
  mode.note = null;
  render();
  try {
    await api.renameSession(id, title, session?.profile ?? null);
    // Drop this session's transcript (and the list cache) so both re-fetch with the new title —
    // but only while they still hold this session, in case the user navigated elsewhere meanwhile.
    if (state.sessionCache?.key === `session:${id}`) state.sessionCache = null;
    setViewState('sessions', { type: 'reset' });
    if (sessionDetailMode === mode) sessionDetailMode = null;
    render();
  } catch (err) {
    if (sessionDetailMode !== mode) return; // the user left this form while the save was in flight
    mode.busy = false;
    mode.note = { text: normalizeError(err).message, tone: 'error' };
    render();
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
  render();
  try {
    await api.deleteSession(id, session?.profile ?? null);
    if (state.sessionCache?.key === `session:${id}`) state.sessionCache = null;
    setViewState('sessions', { type: 'reset' });
    if (sessionDetailMode === mode) sessionDetailMode = null;
    const route = parseHash(window.location.hash);
    if (route.view === 'sessions' && route.param === id) {
      window.location.hash = buildHash('sessions'); // the hashchange listener renders the list
    } else {
      render(); // the user moved on meanwhile: refresh whatever view they are on now
    }
  } catch (err) {
    if (sessionDetailMode !== mode) return; // the user left this form while the delete was in flight
    mode.busy = false;
    mode.note = { text: normalizeError(err).message, tone: 'error' };
    render();
  }
}

// ── Chat (text input) ─────────────────────────────────────────────────

/**
 * The "thinking" bubble shown while a chat message is in flight for this view's key.
 * Once deltas land it becomes the live streaming bubble (§3.3): its body carries the
 * accumulated text and render() captures that node so delta frames can patch it in
 * place — a full pane rebuild per chunk is what made desktop streaming jank.
 */
function chatPendingBubble(key) {
  if (state.chat.key !== key || !state.chat.sending) return null;
  const stream = state.chat.stream;
  const live =
    stream != null && typeof stream.text === 'string' && stream.text !== '' ? stream.text : null;
  return el(
    'div',
    {
      class: `bubble pending${live != null ? ' streaming' : ''}`,
      'data-role': 'assistant',
    },
    el('span', { class: 'bubble-role', text: 'assistant' }),
    el('div', { class: 'bubble-body', text: live ?? 'Thinking…' }),
  );
}

/** The inline error note for a failed chat send, tied to the view's key. */
function chatErrorNote(key) {
  if (state.chat.key !== key || state.chat.error == null) return null;
  return el('div', { class: 'chat-error', text: state.chat.error.message });
}

/**
 * The dead-stream note (§3.4): the connection dropped without a terminal frame, so the
 * reply may still land server-side. An honest note with a link to the session — never
 * an automatic retry (the turn may already be recorded there).
 */
function chatStreamNote(key) {
  if (state.chat.key !== key || state.chat.note == null) return null;
  return el(
    'div',
    { class: 'chat-lost-note' },
    'Connection lost. The reply may still arrive — ',
    el('a', { href: state.chat.note.href ?? '#/sessions', text: 'open the session.' }),
  );
}

// ── Gateway clarify/approval cards (§4) ───────────────────────────────

/**
 * Normalize one delivered prompt frame ({t:'prompt', id, method, params}) into the card
 * item the view renders. Stream-delivered and D1-restored entries share this shape, so
 * both rehydrate through the same inline cards (§11 D1). The canonical fence keys never
 * ride the wire (§4.3) — nothing here looks for them.
 */
function normalizePromptFrame(frame) {
  const src = frame != null && typeof frame === 'object' ? frame : {};
  const params = src.params != null && typeof src.params === 'object' ? src.params : {};
  const id = typeof src.id === 'string' ? src.id : '';
  if (src.method === 'approval') {
    const choices =
      Array.isArray(params.choices) && params.choices.length > 0
        ? params.choices.map(String)
        : params.smart_denied === true
          ? ['once', 'deny']
          : ['once', 'session', 'always', 'deny'];
    return {
      kind: 'approval',
      id,
      command: params.command != null ? String(params.command) : '',
      description:
        params.description != null
          ? String(params.description)
          : params.command != null
            ? String(params.command)
            : '',
      choices,
      requestId: params.request_id != null ? String(params.request_id) : null,
      sessionId: params.session_id != null ? String(params.session_id) : null,
      busy: false,
      error: null,
    };
  }
  // clarify: a questions list, or a single question riding the frame's own params.
  const list = Array.isArray(params.questions)
    ? params.questions
    : params.question != null
      ? [params]
      : [];
  const questions = list.map((q, index) => ({
    qid: String(q?.qid ?? q?.question_id ?? `q${index}`),
    question:
      q?.question != null
        ? String(q.question)
        : params.question != null
          ? String(params.question)
          : '',
    choices: Array.isArray(q?.choices)
      ? q.choices.map(String)
      : Array.isArray(params.choices)
        ? params.choices.map(String)
        : [],
    multiSelect: Boolean(q?.multi_select ?? params.multi_select),
  }));
  return { kind: 'clarify', id, questions, answers: {}, sel: {}, busy: false, error: null };
}

/** Add one delivered prompt frame as a card (false when the id is already on screen). */
function addPromptCard(frame) {
  const src = frame != null && typeof frame === 'object' ? frame : {};
  const id = typeof src.id === 'string' ? src.id : '';
  if (id === '' || state.prompts.items.some((p) => p.id === id)) return false;
  state.prompts.items.push(normalizePromptFrame(frame));
  state.prompts.note = null; // a new card supersedes a stale cancelled-approval note
  return true;
}

/** Drop one settled/cancelled card by its frame id. */
function dropPromptItem(id) {
  state.prompts.items = state.prompts.items.filter((p) => p.id !== id);
}

/**
 * The stack of prompt cards for a chat surface (§4.5), rendered above the composer.
 * Null when no cards are open for this key — they never leak into another view.
 */
function promptCards(key, fallbackSessionId) {
  if (state.prompts.key !== key || state.prompts.items.length === 0) return null;
  return el(
    'div',
    { class: 'prompt-stack' },
    ...state.prompts.items.map((item) =>
      item.kind === 'approval' ? approvalCard(item, fallbackSessionId) : clarifyCard(item),
    ),
    state.prompts.note != null
      ? el('div', { class: 'prompt-note', text: state.prompts.note })
      : null,
  );
}

/**
 * One clarify card (§4.5): choice buttons per question — a lone single-select answers at
 * once, multi-select buttons toggle and their answer is the JSON-array-string of the
 * chosen labels — plus a free-text input beside the choices, and, for batches, a
 * Send answers button submitting locks + the frame result in one POST.
 */
function clarifyCard(item) {
  const single = item.questions.length === 1;
  const multiReady = item.questions.every(
    (q) => !q.multiSelect || (item.sel[q.qid] ?? []).length >= 2,
  );
  const showSend = item.questions.length > 1 || item.questions[0]?.multiSelect === true;
  return el(
    'div',
    { class: 'prompt-card', 'data-kind': 'clarify' },
    el('p', {
      class: 'prompt-card-title',
      text:
        item.questions.length > 1
          ? `The agent has ${item.questions.length} questions`
          : 'The agent is asking',
    }),
    ...item.questions.map((q) => clarifyQuestionRow(item, q, single)),
    showSend
      ? el('button', {
          class: 'prompt-send',
          type: 'button',
          text: item.busy ? 'Sending…' : 'Send answers',
          disabled: item.busy || !multiReady || undefined,
          onclick: () => {
            if (item.busy || !multiReady) return;
            void respondClarify(item);
          },
        })
      : null,
    item.error != null ? el('p', { class: 'prompt-error', text: item.error.message }) : null,
  );
}

/** One question's row: choice buttons (toggles when multi-select) + a free-text input. */
function clarifyQuestionRow(item, q, single) {
  const multi = q.multiSelect;
  const chosen = multi ? (item.sel[q.qid] ?? (item.sel[q.qid] = [])) : null;
  return el(
    'div',
    { class: 'prompt-q' },
    q.question !== '' ? el('p', { class: 'prompt-q-text', text: q.question }) : null,
    el(
      'div',
      { class: 'prompt-choices' },
      ...q.choices.map((c) => {
        const on =
          multi && chosen != null ? chosen.includes(c) : !multi && item.answers[q.qid] === c;
        return el('button', {
          class: `prompt-choice${on ? ' on' : ''}`,
          'aria-pressed': multi && chosen != null ? String(chosen.includes(c)) : undefined,
          type: 'button',
          text: c,
          disabled: item.busy || undefined,
          onclick: () => {
            if (item.busy) return;
            if (multi && chosen != null) {
              // Toggle: the answer is the JSON array string of the chosen labels (§4.3).
              const at = chosen.indexOf(c);
              if (at >= 0) chosen.splice(at, 1);
              else chosen.push(c);
              item.answers[q.qid] = chosen.length > 0 ? JSON.stringify(chosen) : '';
              render();
              return;
            }
            item.answers[q.qid] = c;
            if (single)
              void respondClarify(item); // a lone choice answers at once
            else render();
          },
        });
      }),
      multi
        ? null
        : el('input', {
            class: 'prompt-input',
            type: 'text',
            placeholder: 'or type an answer…',
            'aria-label': q.question !== '' ? q.question : 'Answer',
            value: item.answers[q.qid] ?? '',
            disabled: item.busy || undefined,
            oninput: (e) => {
              item.answers[q.qid] = e.target.value;
            },
            onkeydown: (e) => {
              if (e.key === 'Enter' && !e.isComposing && e.target.value.trim() !== '') {
                e.preventDefault();
                item.answers[q.qid] = e.target.value.trim();
                void respondClarify(item);
              }
            },
          }),
    ),
  );
}

/**
 * One approval card (§4.5): the command in a monospace block, one button per choice,
 * and — only when multiple approvals are queued — Deny all / Allow all riding all:true.
 * Renders the courtesy ack once per request_id (§4.3); failures there are the view's to
 * ignore (desktop precedent).
 */
function approvalCard(item, fallbackSessionId) {
  const sid = item.sessionId ?? fallbackSessionId ?? null;
  if (item.requestId != null && sid != null && !state.prompts.acked.has(item.requestId)) {
    state.prompts.acked.add(item.requestId);
    api.promptAck(sid, item.requestId).catch(() => {});
  }
  const batch = state.prompts.items.filter((p) => p.kind === 'approval').length > 1;
  const allowChoice = batch
    ? (item.choices.find((c) => c === 'always') ??
      item.choices.find((c) => c === 'session') ??
      item.choices.find((c) => c !== 'deny') ??
      null)
    : null;
  return el(
    'div',
    { class: 'prompt-card', 'data-kind': 'approval' },
    el('p', { class: 'prompt-card-title', text: 'Approval required' }),
    item.description !== '' ? el('p', { class: 'prompt-desc', text: item.description }) : null,
    item.command !== '' ? el('pre', { class: 'approval-cmd', text: item.command }) : null,
    el(
      'div',
      { class: 'prompt-choices' },
      ...item.choices.map((c) =>
        el('button', {
          class: 'prompt-choice',
          type: 'button',
          text: c,
          disabled: item.busy || undefined,
          onclick: () => void respondApproval(item, c, false),
        }),
      ),
      batch
        ? el('button', {
            class: 'prompt-choice',
            type: 'button',
            text: 'Deny all',
            disabled: item.busy || undefined,
            onclick: () => void respondApproval(item, 'deny', true),
          })
        : null,
      allowChoice != null
        ? el('button', {
            class: 'prompt-choice prompt-choice-allow',
            type: 'button',
            text: 'Allow all',
            disabled: item.busy || undefined,
            onclick: () => void respondApproval(item, allowChoice, true),
          })
        : null,
    ),
    item.error != null ? el('p', { class: 'prompt-error', text: item.error.message }) : null,
  );
}

/**
 * Submit one clarify card's answers (§4.3): locks ride per question for batches, and
 * the frame result settles the whole card in ONE POST. An empty result is the gateway's
 * cancel-all — the desktop sends it the same way. A failed respond keeps the card and
 * shows the typed error (a restored id that 404s lands here, §11 D1).
 */
async function respondClarify(item) {
  if (item.busy) return;
  const out = {};
  for (const [qid, value] of Object.entries(item.answers)) {
    if (value != null && value !== '') out[qid] = value;
  }
  const locks =
    item.questions.length > 1
      ? item.questions
          .filter((q) => out[q.qid] != null)
          .map((q) => ({ question_id: q.qid, answer: out[q.qid] }))
      : [];
  item.busy = true;
  item.error = null;
  render();
  try {
    await api.promptRespond({
      id: item.id,
      ...(locks.length > 0 ? { locks } : {}),
      result: { answers: out, outcome: 'submitted' },
    });
    dropPromptItem(item.id);
    render();
  } catch (err) {
    item.busy = false;
    item.error = normalizeError(err);
    render();
  }
}

/** Submit one approval card's choice; `all` rides all:true for the Deny/Allow-all buttons. */
async function respondApproval(item, choice, all) {
  if (item.busy) return;
  item.busy = true;
  item.error = null;
  render();
  try {
    await api.promptRespond({
      id: item.id,
      result: all ? { choice, all: true } : { choice },
    });
    if (all) state.prompts.items = state.prompts.items.filter((p) => p.kind !== 'approval');
    else dropPromptItem(item.id);
    render();
  } catch (err) {
    item.busy = false;
    item.error = normalizeError(err);
    render();
  }
}

/**
 * D1 (§11): re-read the session's open prompts — once per mount, and (forced) after
 * every done frame. Entries rehydrate through the same inline cards the stream uses;
 * the read is best effort (a 503 gateway or a dead session simply shows no cards —
 * the live stream still delivers new prompts).
 */
async function restorePrompts(key, sessionId, { force = false } = {}) {
  if (sessionId == null || sessionId === '') return;
  if (!force && state.prompts.restoredFor === sessionId && state.prompts.key === key) return;
  state.prompts.restoredFor = sessionId;
  try {
    const body = await api.chatPrompts(sessionId);
    const entries = Array.isArray(body?.prompts) ? body.prompts : [];
    if (state.prompts.key !== key) return; // navigated away mid-fetch
    let added = false;
    for (const entry of entries) {
      if (entry == null || typeof entry !== 'object') continue;
      const id = typeof entry.id === 'string' ? entry.id : '';
      if (id === '' || state.prompts.items.some((p) => p.id === id)) continue;
      state.prompts.items.push(normalizePromptFrame(entry));
      added = true;
    }
    if (added) render();
  } catch {
    // Restore is best effort: the stream still delivers new prompts either way.
  }
}

/**
 * The composer dock (t3code shape): the mode row (permission picker + run-target toggle) over the
 * input row (field, mic, send). Enter sends; while a message is in flight the controls disable.
 */
function chatBar({ key, placeholder, onSend }) {
  const sending = state.chat.key === key && state.chat.sending;
  const input = el('input', {
    class: 'composer-input',
    type: 'text',
    placeholder,
    'aria-label': 'Message',
    disabled: sending || undefined,
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    },
  });
  composerInput = input;
  const button = el('button', {
    class: 'composer-send',
    type: 'button',
    disabled: sending || undefined,
    text: sending ? '…' : 'Send',
    onclick: () => submit(),
  });
  /** Send the field's text (if any) unless a message is already in flight. */
  function submit() {
    const text = input.value.trim();
    if (text === '' || (state.chat.key === key && state.chat.sending)) return;
    onSend(text);
  }
  const mic = el('button', {
    class: `composer-mic${state.voice.listening ? ' listening' : ''}`,
    type: 'button',
    disabled: sending || !hasDictation(window) || undefined,
    'aria-label': state.voice.listening ? 'Listening — tap to stop' : 'Dictate into the message',
    title: hasDictation(window) ? 'Dictate into the message' : 'This browser cannot dictate',
    text: state.voice.listening ? '🎙' : '🎤',
    onclick: () => {
      if (state.voice.listening) {
        dictation.stop();
        state.voice.listening = false;
        render();
        return;
      }
      state.voice.error = null;
      if (!dictation.start()) {
        state.voice.error = 'dictation_unavailable';
        render();
        return;
      }
      state.voice.listening = true;
      render();
    },
  });
  const perm = el(
    'label',
    {
      class: 'composer-perm',
      title: PERMISSION_MODE_OPTIONS.find((p) => p.value === state.permMode)?.hint ?? '',
    },
    el('span', { class: 'composer-perm-label', text: 'Mode' }),
    el(
      'select',
      {
        class: 'composer-perm-select',
        'aria-label': 'Permission mode',
        onchange: (e) => {
          state.permMode = normalizeMode(e.target.value);
          savePermMode(state.permMode);
        },
      },
      ...PERMISSION_MODE_OPTIONS.map((p) =>
        el('option', { value: p.value, text: p.label, selected: p.value === state.permMode }),
      ),
    ),
  );
  const modes = el(
    'div',
    { class: 'composer-mode-row' },
    perm,
    el(
      'div',
      { class: 'composer-modes', role: 'group', 'aria-label': 'Run target' },
      modeButton('desktop', '🖥 Desktop'),
      modeButton('phone', '📱 Phone'),
    ),
  );
  return el(
    'div',
    { class: 'composer-dock' },
    modes,
    el('div', { class: 'composer' }, input, mic, button),
    state.voice.error
      ? el('div', { class: 'chat-error', text: voiceErrorText(state.voice.error) })
      : null,
  );
}

/** Human text for a dictation failure reason. */
function voiceErrorText(reason) {
  switch (reason) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone access was denied — allow it in the browser settings.';
    case 'no-speech':
      return 'No speech heard — try again.';
    case 'audio-capture':
      return 'No microphone found on this device.';
    case 'dictation_unavailable':
      return 'This browser cannot dictate — type the message instead.';
    case 'dictation_start_failed':
      return 'Dictation could not start — try again.';
    default:
      return 'Dictation failed — try again.';
  }
}

/** One run-target toggle button; switching updates state in place (a re-render would drop a half-typed message). */
function modeButton(mode, label) {
  const btn = el('button', {
    class: `mode-btn${state.execMode === mode ? ' active' : ''}`,
    type: 'button',
    'aria-pressed': String(state.execMode === mode),
    text: label,
    onclick: () => {
      if (state.execMode === mode) return;
      state.execMode = mode;
      saveExecMode(mode);
      for (const sibling of btn.parentElement.children) {
        const active = sibling === btn;
        sibling.classList.toggle('active', active);
        sibling.setAttribute('aria-pressed', String(active));
      }
    },
  });
  return btn;
}

/**
 * Send one chat message through the desktop and fold the exchange into the transcript cache.
 * Hermes rides the streaming route (§3.3): NDJSON frames update the pending bubble in
 * place, delivered clarify/approval frames open the inline cards, and a dead stream shows
 * the connection-lost note (§3.4) instead of an error. Any other provider keeps the
 * one-shot agents route (no stream route in v1). A new chat (no sessionId yet) jumps to
 * the session the CLI created once the reply arrives. In phone mode the agent's phone-run
 * snippets are executed on this phone first (see handlePhoneRunBlocks); the feedback
 * round counts against MAX_EXEC_ROUNDS.
 */
async function sendChat({ key, sessionId, profile, text, provider = 'hermes', round = 0 }) {
  const execMode = state.execMode;
  if (provider !== 'hermes') {
    // One-shot path: the agents API answers a single reply, no frames.
    state.chat = { key, sending: true, error: null, stream: null, note: null };
    render();
    let body;
    try {
      body = await api.agentChat({ provider, text, sessionId, execMode });
    } catch (err) {
      state.chat = { key, sending: false, error: normalizeError(err), stream: null, note: null };
      render();
      return;
    }
    await foldChatReply({ key, sessionId, profile, text, body, execMode, round, provider });
    return;
  }
  // Streaming path (§3.3): the send carries an AbortController so a route change can
  // cancel it; delta frames patch the live bubble's body node in place.
  const controller = new AbortController();
  const stream = { text: '', controller };
  state.chat = { key, sending: true, error: null, stream, note: null };
  render();
  let final;
  try {
    final = await api.chatStream(
      { text, profile, sessionId, execMode },
      { signal: controller.signal, onFrame: (frame) => onStreamFrame(frame, key, stream) },
    );
  } catch (err) {
    // A route change aborted the send: render() already reset the state.
    if (err != null && err.code === 'aborted') return;
    state.chat = { key, sending: false, error: normalizeError(err), stream: null, note: null };
    render();
    return;
  }
  const terminal = final != null && typeof final === 'object' ? final.terminal : null;
  if (terminal == null) {
    // Dead stream (§3.4): no terminal frame — an honest note, never an automatic retry.
    const sid = sessionId != null && sessionId !== '' ? sessionId : null;
    // Drop this surface's transcript cache: the reply may still land server-side, so
    // the refetch this render triggers shows whatever has been recorded so far.
    if (state.sessionCache?.key === key) state.sessionCache = null;
    state.chat = {
      key,
      sending: false,
      error: null,
      stream: null,
      note: { href: sid != null ? buildHash('sessions', sid) : buildHash('sessions') },
    };
    render();
    return;
  }
  if (terminal.t === 'error') {
    state.chat = {
      key,
      sending: false,
      error: {
        code: String(terminal.code ?? 'internal'),
        message: String(terminal.message ?? 'The agent hit an error.'),
      },
      stream: null,
      note: null,
    };
    render();
    return;
  }
  const body = {
    reply: typeof terminal.reply === 'string' ? terminal.reply : '',
    sessionId: terminal.sessionId ?? null,
  };
  await foldChatReply({ key, sessionId, profile, text, body, execMode, round, provider });
}

/** Fold one settled reply into the transcript cache, then run the phone rounds / jump. */
async function foldChatReply({ key, sessionId, profile, text, body, execMode, round, provider }) {
  const seeded =
    state.sessionCache?.key === key && state.sessionCache?.phase === 'ready'
      ? state.sessionCache.body
      : { session: {} };
  state.sessionCache = {
    key,
    phase: 'ready',
    body: applyChatReply(seeded, {
      userText: text,
      reply: body.reply,
      sessionId: body.sessionId,
    }),
  };
  state.chat = { key: null, sending: false, error: null, stream: null, note: null };
  // A reply that lands while the tab is hidden deserves a phone notification (when enabled).
  if (document.hidden) notifyReply(body.reply);
  // D1 (§11): after every done frame on an existing session, re-read its open prompts.
  // (A new chat's jump lands on the session detail, whose mount restores instead.)
  if (sessionId != null && sessionId !== '') void restorePrompts(key, sessionId, { force: true });
  // Phone mode: run the agent's snippets here and send the results back to the agent.
  if (execMode === 'phone' && round < MAX_EXEC_ROUNDS) {
    await handlePhoneRunBlocks({
      key,
      sessionId: body.sessionId || sessionId || null,
      profile,
      reply: body.reply,
      round,
      provider,
    });
  }
  if (sessionId == null && body.sessionId != null && body.sessionId !== '') {
    // The CLI stored the new conversation: open it so the server-side transcript takes over.
    window.location.hash = buildHash('sessions', body.sessionId);
    return; // the hashchange listener renders the session detail
  }
  render();
}

/**
 * One frame of a live stream (§3.3): deltas patch the pending bubble in place; prompt
 * frames open the inline cards; cancels drop them (§4.4). Terminal frames are handled by
 * sendChat when chatStream resolves — this only relays the live ones. A stale send (a
 * route change already reset state.chat) ignores everything.
 */
function onStreamFrame(frame, key, stream) {
  if (state.chat.stream !== stream || state.chat.key !== key) return;
  const t = frame != null && typeof frame === 'object' ? frame.t : '';
  if (t === 'delta') {
    stream.text += typeof frame.text === 'string' ? frame.text : '';
    if (streamBodyNode != null && streamBodyNode.isConnected === true) {
      streamBodyNode.textContent = stream.text;
    }
    return;
  }
  if (t === 'prompt') {
    if (addPromptCard(frame)) render();
    return;
  }
  if (t === 'prompt_cancel') {
    // §4.4: the gateway cancelled one prompt — drop exactly that card.
    const id = typeof frame.id === 'string' ? frame.id : '';
    const before = state.prompts.items.length;
    state.prompts.items = state.prompts.items.filter((p) => p.id !== id);
    if (state.prompts.items.length !== before) render();
    return;
  }
  if (t === 'approvals_cancelled') {
    // §4.4: queued approvals were cancelled — drop their cards and say so honestly
    // (cancelled, not refused). The ids may be frame ids or approval request ids.
    const ids = new Set(
      (Array.isArray(frame.request_ids) ? frame.request_ids : []).map((x) => String(x)),
    );
    const before = state.prompts.items.length;
    state.prompts.items = state.prompts.items.filter(
      (p) =>
        !(
          p.kind === 'approval' &&
          (ids.has(p.id) || (p.requestId != null && ids.has(p.requestId)))
        ),
    );
    if (state.prompts.items.length !== before) {
      state.prompts.note = 'The approval was cancelled (not refused).';
      render();
    }
  }
}

/** The most automatic execution rounds per user message — a loop guard for a chatty agent. */
const MAX_EXEC_ROUNDS = 2;

/**
 * Phones a short excerpt of the agent's reply (only when the tab is hidden and the toggle is on).
 */
function notifyReply(reply) {
  const text = typeof reply === 'string' ? reply.trim() : '';
  if (text === '') return;
  notifier.notify('Hermes', truncate(text, 160), { tag: 'hermes-reply' });
}

/**
 * Supervised-mode gate: in Supervised the user approves each snippet before it runs on this
 * phone; every other mode runs it straight. The approval is an inline modal overlay, not
 * window.confirm — WKWebView does not reliably show native dialogs — and it resolves true on
 * "Run", false on Cancel, a backdrop click, or Escape.
 */
function approveRun(code) {
  if (!execNeedsApproval(state.permMode)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let overlay;
    const finish = (ok) => {
      overlay?.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(ok);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    };
    overlay = el(
      'div',
      { class: 'exec-approve-overlay' },
      el(
        'div',
        {
          class: 'exec-approve-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': 'Run this code on your phone?',
        },
        el('h2', { text: 'Run this code on your phone?' }),
        el('pre', { class: 'exec-approve-code', text: truncate(String(code ?? ''), 600) }),
        el(
          'div',
          { class: 'exec-approve-actions' },
          el('button', {
            class: 'filter-chip',
            type: 'button',
            text: 'Cancel',
            onclick: () => finish(false),
          }),
          el('button', {
            class: 'filter-chip exec-approve-run',
            type: 'button',
            text: 'Run',
            onclick: () => finish(true),
          }),
        ),
      ),
    );
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) finish(false);
    });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
  });
}

/**
 * The phone side of a phone-mode reply: run each phone-run snippet in the on-device sandbox,
 * show a progress note while running, then send the results back to the agent as one follow-up
 * message (the round counter bounds the automatic follow-ups).
 */
async function handlePhoneRunBlocks({
  key,
  sessionId,
  profile,
  reply,
  round,
  provider = 'hermes',
}) {
  const blocks = extractPhoneRunBlocks(reply);
  if (blocks.length === 0) return;
  state.execNote = {
    key,
    text: `Running ${blocks.length} snippet${blocks.length === 1 ? '' : 's'} on this phone…`,
  };
  render();
  const results = [];
  for (const block of blocks) {
    if (!(await approveRun(block.code))) continue; // declined: the snippet simply does not run
    results.push({ ...(await runPhoneSandbox(block.code)), code: block.code });
  }
  state.execNote = null;
  const feedback = formatExecFeedback(results);
  if (feedback === '') return;
  await sendChat({ key, sessionId, profile, text: feedback, round: round + 1, provider });
}

/** The transient note shown while the phone runs the agent's snippets. */
function execNote() {
  if (state.execNote == null) return null;
  return el('div', { class: 'chat-exec-note', text: state.execNote.text });
}

/** Load the profile list once for the chat picker; failures degrade to "no picker" (CLI default). */
async function loadChatProfiles() {
  if (state.profilesCache?.phase === 'ready') return state.profilesCache.data;
  if (state.profilesCache?.phase === 'loading') return [];
  state.profilesCache = { phase: 'loading' };
  try {
    const body = await api.profiles();
    state.profilesCache = { phase: 'ready', data: body.profiles ?? [] };
  } catch {
    state.profilesCache = { phase: 'error' };
  }
  return state.profilesCache.phase === 'ready' ? state.profilesCache.data : [];
}

/**
 * The new-chat screen (#/chat): pick the profile to talk to, type the first message. Until the
 * CLI replies with a session id the exchange lives only in the local cache.
 */
async function renderChat() {
  const key = 'chat:new';
  // The app is the Hermes agent's interface, so the composer targets Hermes directly — no
  // provider detection gates the chat (a slow /api/agents/providers call must not hang it).
  const activeLabel = 'Hermes Agent';
  const profiles = await loadChatProfiles();
  const cache =
    state.sessionCache?.key === key && state.sessionCache?.phase === 'ready'
      ? state.sessionCache.body
      : null;
  const messages = Array.isArray(cache?.messages) ? cache.messages : [];
  const head = el(
    'div',
    { class: 'detail-head' },
    backButton('#/sessions'),
    el('h2', { class: 'detail-title', text: `New chat — ${activeLabel}` }),
  );
  const picker =
    profiles.length > 1
      ? el(
          'div',
          { class: 'chat-profile-picker' },
          el('label', { class: 'chat-profile-label', text: 'Profile' }),
          el(
            'select',
            {
              class: 'chat-profile-select',
              'aria-label': 'Profile',
              onchange: (e) => {
                state.newChatProfile = e.target.value || null;
              },
            },
            el('option', {
              value: '',
              text: 'CLI default',
              selected: state.newChatProfile == null,
            }),
            ...profiles.map((p) =>
              el('option', {
                value: p.name,
                text: p.name,
                selected: p.name === state.newChatProfile,
              }),
            ),
          ),
        )
      : null;
  const bubbles = messages.map((m) =>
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
            onclick: () => speakText(m.text, { synth: window.speechSynthesis }),
          })
        : null,
    ),
  );
  return el(
    'div',
    { class: 'chat-page' },
    head,
    picker,
    el(
      'div',
      { class: 'thread' },
      ...bubbles,
      chatPendingBubble(key),
      messages.length === 0
        ? emptyBlock('Say hello', 'Your first message starts the session.')
        : null,
    ),
    promptCards(key, null),
    chatStreamNote(key),
    chatErrorNote(key),
    execNote(),
    chatBar({
      key,
      placeholder: 'Message the agent…',
      onSend: (text) =>
        sendChat({
          key,
          sessionId: null,
          profile: state.newChatProfile,
          text,
          provider: state.activeProvider,
        }),
    }),
  );
}

// ── Profiles view ─────────────────────────────────────────────────────

/** Profiles view: the desktop's profile list; a param opens the detail view. */
async function renderProfiles(param) {
  if (param != null) return renderProfileDetail(param);

  const view = state.views.profiles;
  if (view.phase === 'loading' || view.phase === 'idle') {
    setViewState('profiles', { type: 'load' });
    try {
      const body = await api.profiles();
      setViewState('profiles', { type: 'ready', data: body.profiles ?? [] });
    } catch (err) {
      setViewState('profiles', { type: 'error', error: err });
    }
  }
  const st = state.views.profiles;
  if (st.phase === 'error') return errorBlock(st.error, () => retryView('profiles'));
  if (st.phase !== 'ready') return loadingBlock();

  const profiles = st.data ?? [];
  if (profiles.length === 0) {
    return emptyBlock('No profiles', 'Hermes profiles created on the desktop will appear here.');
  }

  const rows = profiles.map((p) =>
    el(
      'a',
      { class: 'row', href: buildHash('profiles', p.name) },
      el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'row-title', text: p.alias ?? p.name }),
        el('span', {
          class: 'row-meta',
          text: [p.description, p.model, p.provider].filter(Boolean).join(' · '),
        }),
      ),
      el(
        'span',
        { class: 'row-side' },
        p.sticky ? el('span', { class: 'chip', 'data-tone': 'accent', text: 'sticky' }) : null,
      ),
    ),
  );

  return el(
    'div',
    {},
    el(
      'div',
      { class: 'view-heading' },
      el('h2', { text: 'Profiles' }),
      el('span', { class: 'count-pill', text: `${profiles.length}` }),
    ),
    group(...rows),
  );
}

/** One profile's facts; 404s read as "no such profile". */
async function renderProfileDetail(name) {
  try {
    const body = await api.profile(name);
    const p = body.profile ?? {};
    return el(
      'div',
      {},
      el(
        'div',
        { class: 'detail-head' },
        backButton('#/profiles'),
        el('h2', { class: 'detail-title', text: p.alias ?? p.name ?? name }),
      ),
      el(
        'div',
        { class: 'group', style: 'padding: 0.875rem' },
        el(
          'dl',
          { class: 'kv' },
          ...[
            kvRow('Name', p.name),
            kvRow('Alias', p.alias),
            kvRow('Description', p.description),
            kvRow('Model', p.model),
            kvRow('Provider', p.provider),
            kvRow('Sticky', p.sticky ? 'yes' : p.sticky === false ? 'no' : null),
          ].flat(),
        ),
      ),
    );
  } catch (err) {
    if (err?.code === 'http_404' || err?.status === 404) {
      return el(
        'div',
        {},
        el(
          'div',
          { class: 'detail-head' },
          backButton('#/profiles'),
          el('h2', { class: 'detail-title', text: 'Profile not found' }),
        ),
        emptyBlock('No such profile', `"${truncate(name, 48)}" does not exist on this desktop.`),
      );
    }
    return errorBlock(err, () => render());
  }
}

// ── Cron view ─────────────────────────────────────────────────────────

/** Cron state → chip tone mapping for the list and run rows. */
const CRON_STATE_TONES = {
  active: 'green',
  running: 'accent',
  ok: 'green',
  success: 'green',
  error: 'red',
  failed: 'red',
  paused: 'yellow',
  disabled: 'yellow',
};

/** Cron view: scheduled jobs with state and next run; a param opens the detail view,
 *  'new' opens the create form and '<id>/edit' the edit form (§5.3). */
async function renderCron(param) {
  if (param != null) {
    if (param === 'new') return renderCronForm(null);
    if (param.endsWith('/edit')) {
      const jobId = param.slice(0, -'/edit'.length);
      if (jobId !== '') return renderCronForm(jobId);
    }
    return renderCronDetail(param);
  }

  const view = state.views.cron;
  if (view.phase === 'loading' || view.phase === 'idle') {
    setViewState('cron', { type: 'load' });
    try {
      const body = await api.cron();
      setViewState('cron', { type: 'ready', data: body.jobs ?? [] });
    } catch (err) {
      setViewState('cron', { type: 'error', error: err });
    }
  }
  const st = state.views.cron;
  if (st.phase === 'error') return errorBlock(st.error, () => retryView('cron'));
  if (st.phase !== 'ready') return loadingBlock();

  const jobs = st.data ?? [];
  if (jobs.length === 0) {
    return el(
      'div',
      {},
      emptyBlock('No cron jobs', 'Scheduled jobs created in Hermes will appear here.'),
      el('a', { class: 'new-chat-btn', href: buildHash('cron', 'new'), text: 'New job' }),
    );
  }

  const rows = jobs.map((j) =>
    el(
      'a',
      { class: 'row', href: buildHash('cron', j.id) },
      el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'row-title', text: j.name ?? truncate(j.id ?? '(job)', 40) }),
        el('span', { class: 'row-meta', text: formatSchedule(j.schedule) }),
      ),
      el(
        'span',
        { class: 'row-side' },
        j.state
          ? el('span', {
              class: 'chip',
              'data-tone': CRON_STATE_TONES[j.state] ?? null,
              text: j.state,
            })
          : null,
        j.nextRun ? el('span', { text: relativeTime(j.nextRun) }) : null,
      ),
    ),
  );

  return el(
    'div',
    {},
    el(
      'div',
      { class: 'view-heading' },
      el(
        'span',
        { class: 'view-heading-left' },
        el('h2', { text: 'Jobs' }),
        el('span', { class: 'count-pill', text: `${jobs.length}` }),
      ),
      el('a', { class: 'new-chat-btn', href: buildHash('cron', 'new'), text: 'New job' }),
    ),
    group(...rows),
  );
}

/** One cron job's facts and recent runs; 404s read as "no such job". */
async function renderCronDetail(id) {
  // The action row's transient UI is scoped to one job id (§5.3).
  if (cronDetailUI == null || cronDetailUI.id !== id) {
    cronDetailUI = { id, confirm: createConfirmState(), note: null, busy: null };
  }
  try {
    const body = await api.cronJob(id);
    const job = body.job ?? {};
    const runs = Array.isArray(body.runs) ? body.runs : [];
    const head = el(
      'div',
      { class: 'detail-head' },
      backButton('#/cron'),
      el('h2', { class: 'detail-title', text: job.name ?? truncate(job.id ?? 'Job', 48) }),
    );
    const facts = el(
      'div',
      { class: 'group', style: 'padding: 0.875rem' },
      el(
        'dl',
        { class: 'kv' },
        ...[
          kvRow(
            'Schedule',
            job.schedule ? `${formatSchedule(job.schedule)} (${job.schedule})` : null,
          ),
          kvRow('State', job.state),
          kvRow('Next run', job.nextRun),
          kvRow('Last run', job.lastRun),
          kvRow('Last status', job.lastStatus),
        ].flat(),
      ),
    );
    const runsSection = runs.length
      ? el(
          'div',
          {},
          el('div', { class: 'view-heading' }, el('h2', { text: 'Recent runs' })),
          el(
            'div',
            { class: 'group' },
            ...runs.map((r) =>
              el(
                'div',
                { class: 'run-row' },
                el('span', { class: 'run-at', text: r.at ?? '' }),
                el('span', {
                  class: 'chip',
                  'data-tone': CRON_STATE_TONES[r.status] ?? null,
                  text: r.status ?? '',
                }),
                r.detail
                  ? el('span', { class: 'run-detail', text: truncate(r.detail, 120) })
                  : null,
              ),
            ),
          ),
        )
      : emptyBlock('No runs yet', 'This job has not run yet.');
    return el('div', {}, head, facts, cronActionsBlock(id, job), runsSection);
  } catch (err) {
    if (err?.code === 'http_404' || err?.status === 404) {
      return el(
        'div',
        {},
        el(
          'div',
          { class: 'detail-head' },
          backButton('#/cron'),
          el('h2', { class: 'detail-title', text: 'Job not found' }),
        ),
        emptyBlock('No such job', `"${truncate(id, 48)}" does not exist on this desktop.`),
      );
    }
    return errorBlock(err, () => render());
  }
}

/** The outcome notes per lifecycle verb (§5.2): what the user should expect next. */
const CRON_ACTION_NOTES = {
  pause: 'Job paused.',
  resume: 'Job resumed.',
  fire: 'Job triggered — its history has the outcome.',
};

/**
 * The detail's action row (§5.3): Pause/Resume by state, Run now and Delete behind the
 * inline two-step confirm — the ask names the job — plus Edit into the form view. One verb
 * in flight at a time; the inline note carries the outcome — success, the 409 conflict
 * copy, or the typed error.
 */
function cronActionsBlock(id, job) {
  const ui = cronDetailUI;
  if (ui == null || ui.id !== id) return null;
  const busy = ui.busy != null;
  const asking = ui.confirm.mode === 'asking' ? ui.confirm.asking : null;
  if (asking != null) return cronConfirmBlock(ui, asking);
  const stateText = String(job.state ?? '').toLowerCase();
  const paused = stateText.includes('paus') || stateText.includes('disabled');
  return el(
    'div',
    {},
    el(
      'div',
      { class: 'cron-actions' },
      el('button', {
        class: 'state-action',
        type: 'button',
        text:
          ui.busy === 'pause'
            ? 'Pausing…'
            : ui.busy === 'resume'
              ? 'Resuming…'
              : paused
                ? 'Resume'
                : 'Pause',
        disabled: busy || undefined,
        onclick: () => cronActionClick(paused ? 'resume' : 'pause', job),
      }),
      el('button', {
        class: 'state-action',
        type: 'button',
        text: ui.busy === 'fire' ? 'Running…' : 'Run now',
        disabled: busy || undefined,
        onclick: () => cronActionClick('fire', job),
      }),
      el('button', {
        class: 'state-action',
        type: 'button',
        text: 'Edit',
        disabled: busy || undefined,
        onclick: () => gotoHash(buildHash('cron', `${id}/edit`)),
      }),
      el('button', {
        class: 'state-action cron-danger',
        type: 'button',
        text: ui.busy === 'delete' ? 'Deleting…' : 'Delete',
        disabled: busy || undefined,
        onclick: () => cronActionClick('delete', job),
      }),
    ),
    ui.note != null
      ? el('div', {
          class: 'cron-note',
          'data-tone': ui.note.tone ?? 'info',
          text: ui.note.text,
        })
      : null,
  );
}

/** One action-row tap: verbs whose §5.2 confirm is needed ask first; the rest run. */
function cronActionClick(verb, job) {
  const ui = cronDetailUI;
  if (ui == null || ui.busy != null) return;
  ui.note = null;
  if (cronNeedsConfirm(verb)) {
    const name = job?.name != null && String(job.name) !== '' ? String(job.name) : ui.id;
    ui.confirm = confirmReducer(ui.confirm, { type: 'ask', kind: verb, id: ui.id, label: name });
    render();
    return;
  }
  render();
  void cronRunAction(verb);
}

/** The inline two-step confirm: names the job; Run now also says where the run happens. */
function cronConfirmBlock(ui, asking) {
  const fire = asking.kind === 'fire';
  const label = asking.label !== '' ? asking.label : asking.id;
  return el(
    'div',
    { class: 'cron-confirm', role: 'alert' },
    el('p', {
      class: 'cron-confirm-text',
      text: fire
        ? `Run "${label}" now? It keeps running on your computer even if you close this page.`
        : `Delete "${label}"? This cannot be undone.`,
    }),
    el(
      'div',
      { class: 'cron-confirm-buttons' },
      el('button', {
        class: `state-action${fire ? '' : ' cron-danger'}`,
        type: 'button',
        text:
          ui.busy === asking.kind ? (fire ? 'Running…' : 'Deleting…') : fire ? 'Run now' : 'Delete',
        disabled: ui.busy != null || undefined,
        onclick: () => void cronConfirmAction(),
      }),
      el('button', {
        class: 'state-action',
        type: 'button',
        text: 'Cancel',
        disabled: ui.busy != null || undefined,
        onclick: () => {
          const cur = cronDetailUI;
          if (cur == null) return;
          cur.confirm = confirmReducer(cur.confirm, { type: 'cancel' });
          render();
        },
      }),
    ),
  );
}

/** The confirm's second tap: fire the verb the inline confirm named. */
async function cronConfirmAction() {
  const ui = cronDetailUI;
  if (ui == null || ui.confirm.mode !== 'asking' || ui.busy != null) return;
  const verb = ui.confirm.asking.kind;
  ui.confirm = confirmReducer(ui.confirm, { type: 'confirm' });
  await cronRunAction(verb);
}

/**
 * One lifecycle verb (§5.3): fire rides the dedicated route, the rest the action route
 * (delete behind the server-side confirm flag). One verb in flight; after every write
 * the refetch is the truth — a 409 means the job is busy on the desktop, a 404 means it
 * was removed and the detail's own "no such job" rendering says so on the refetch.
 */
async function cronRunAction(verb) {
  const ui = cronDetailUI;
  if (ui == null || ui.busy != null) return;
  ui.busy = verb;
  ui.note = null;
  render();
  try {
    if (verb === 'fire') await api.cronFire(ui.id);
    else await api.cronAction(ui.id, verb, { confirm: verb === 'delete' });
    if (cronDetailUI !== ui) return; // the user navigated away while the write ran
    ui.busy = null;
    ui.confirm = confirmReducer(ui.confirm, { type: 'settle' });
    setViewState('cron', { type: 'reset' }); // the list refetches when the user goes back
    if (verb === 'delete') {
      // The job is gone: the list (refetched) is the honest place to land.
      cronDetailUI = null;
      gotoHash(buildHash('cron'));
      return;
    }
    ui.note = { text: CRON_ACTION_NOTES[verb] ?? 'Done.', tone: 'ok' };
    render(); // the detail refetches — the refetch after a write is the truth
  } catch (err) {
    if (cronDetailUI !== ui) return; // navigated away: nothing left to update
    ui.busy = null;
    ui.confirm = confirmReducer(ui.confirm, { type: 'settle' });
    const status = err != null && typeof err === 'object' ? err.status : undefined;
    const code = err != null && typeof err === 'object' ? String(err.code ?? '') : '';
    if (status === 404 || code === 'http_404' || code.includes('not_found')) {
      // The job was removed on the desktop (§5.3): let the detail's own 404 rendering
      // state that on the refetch.
      setViewState('cron', { type: 'reset' });
      cronDetailUI = null;
      render();
      return;
    }
    ui.note =
      status === 409 || code === 'rest_conflict'
        ? {
            text: 'This job is already running or claimed on the desktop — it was not disturbed.',
            tone: 'warn',
          }
        : { text: normalizeError(err).message, tone: 'error' };
    render();
  }
}

// ── Cron new/edit form (§5.3, §11 D2) ─────────────────────────────────

/** Navigate, rendering in place when the target hash equals the current one. */
function gotoHash(hash) {
  if (window.location.hash === hash) render();
  else window.location.hash = hash; // the hashchange listener renders
}

/**
 * The cron new/edit form view (§5.3): the lib/cronform.js draft → preview → save machine
 * over the core fields, the D2 blueprint gallery (create mode only — edit keeps the plain
 * form) and the deliver dropdown with its free-text fallback. One action at a time; the
 * refetch after a save is the truth.
 */
async function renderCronForm(jobId) {
  const key = jobId == null ? 'new' : `edit:${jobId}`;
  if (cronFormUI == null || cronFormUI.key !== key) {
    // First render for this form key: kick the fetches (their own repaint lands when
    // they settle) and show the loading state meanwhile.
    void initCronFormUI(jobId);
    return loadingBlock(jobId == null ? 'Loading form…' : 'Loading job…');
  }
  const ui = cronFormUI;
  if (ui.job.phase === 'loading') return loadingBlock('Loading job…');
  if (ui.job.phase === 'error') {
    const err = ui.job.err;
    const status = err != null && typeof err === 'object' ? err.status : undefined;
    const code = err != null && typeof err === 'object' ? String(err.code ?? '') : '';
    if (status === 404 || code === 'http_404' || code.includes('not_found')) {
      return el(
        'div',
        {},
        el(
          'div',
          { class: 'detail-head' },
          backButton('#/cron'),
          el('h2', { class: 'detail-title', text: 'Job not found' }),
        ),
        emptyBlock(
          'No such job',
          `"${truncate(ui.jobId ?? '', 48)}" does not exist on this desktop.`,
        ),
      );
    }
    return errorBlock(err, () => {
      cronFormUI = null;
      render();
    });
  }
  const head = el(
    'div',
    { class: 'detail-head' },
    backButton(ui.jobId != null ? buildHash('cron', ui.jobId) : '#/cron'),
    el('h2', { class: 'detail-title', text: ui.jobId != null ? 'Edit job' : 'New job' }),
  );
  if (ui.mode === 'blueprint' && ui.bp != null) {
    return el('div', {}, head, cronBlueprintForm(ui));
  }
  const profiles = await loadChatProfiles();
  return el('div', {}, head, cronJobForm(ui, profiles));
}

/**
 * Build (or rebuild) the form UI for one form key: the cronform state machine, the job
 * record (edit), the delivery targets and — create mode only — the blueprint catalog.
 * Every fetch degrades on its own: a dead targets list falls back to free text (§11 D2 —
 * a dead picker is never the UI), a dead catalog just hides the gallery.
 */
async function initCronFormUI(jobId) {
  const ui = {
    key: jobId == null ? 'new' : `edit:${jobId}`,
    jobId: jobId ?? null,
    // Create mode defaults deliver to 'local' (the desktop form's default); edit mode
    // prefills from the job record via the 'load' action when it lands.
    form: createCronForm(jobId == null ? { deliver: 'local' } : null),
    mode: 'job',
    bp: null,
    values: {},
    busy: null,
    error: null,
    job: { phase: jobId == null ? 'ready' : 'loading', err: null },
    targets: { phase: 'loading', list: [] },
    blueprints: { phase: jobId == null ? 'loading' : 'off', list: [] },
  };
  cronFormUI = ui;
  const asks = [
    api.cronTargets().then(
      (body) => {
        if (cronFormUI !== ui) return;
        ui.targets = { phase: 'ready', list: Array.isArray(body?.targets) ? body.targets : [] };
      },
      () => {
        if (cronFormUI !== ui) return;
        ui.targets = { phase: 'error', list: [] }; // free-text fallback (§11 D2)
      },
    ),
  ];
  if (jobId != null) {
    asks.push(
      api.cronJob(jobId).then(
        (body) => {
          if (cronFormUI !== ui) return;
          ui.form = cronFormReducer(ui.form, { type: 'load', job: body?.job ?? null });
          ui.job = { phase: 'ready', err: null };
        },
        (err) => {
          if (cronFormUI !== ui) return;
          ui.job = { phase: 'error', err };
        },
      ),
    );
  } else {
    asks.push(
      api.cronBlueprints().then(
        (body) => {
          if (cronFormUI !== ui) return;
          ui.blueprints = {
            phase: 'ready',
            list: Array.isArray(body?.blueprints) ? body.blueprints : [],
          };
        },
        () => {
          if (cronFormUI !== ui) return;
          ui.blueprints = { phase: 'error', list: [] };
        },
      ),
    );
  }
  await Promise.all(asks);
  if (cronFormUI === ui) render(); // repaint with whatever arrived (or degraded)
}

/** The deliver dropdown's options: the desktop's targets, keeping the current pick visible. */
function cronTargetOptions(ui, current) {
  const opts = (ui.targets.list ?? []).map((t) =>
    typeof t === 'string'
      ? { id: t, name: t }
      : {
          id: String(t?.id ?? t?.name ?? ''),
          name: String(t?.name ?? t?.id ?? ''),
        },
  );
  if (current !== '' && !opts.some((o) => o.id === current)) {
    opts.push({ id: current, name: current });
  }
  return opts;
}

/** The plain job form: the §5.3 core fields, the D2 gallery (create), Preview → Save. */
function cronJobForm(ui, profiles) {
  const form = ui.form;
  const busy = form.busy === true;
  const field = (label, control) =>
    el(
      'label',
      { class: 'cron-field' },
      el('span', { class: 'cron-field-label', text: label }),
      control,
    );
  const text = (name, label, placeholder) =>
    el('input', {
      class: 'search-field cron-input',
      type: 'text',
      value: form.draft[name] ?? '',
      placeholder: placeholder ?? '',
      'aria-label': label,
      autocomplete: 'off',
      'data-k': `cron-f-${name}`,
      maxLength: CRON_FIELD_CAPS[name] ?? undefined,
      disabled: busy || undefined,
      oninput: (e) => cronSetField(name, e.target.value),
    });
  const deliverValue = String(form.draft.deliver ?? '').trim() || 'local';
  const deliverControl =
    ui.targets.phase === 'ready' && ui.targets.list.length > 0
      ? el(
          'select',
          {
            class: 'search-field cron-input',
            'data-k': 'cron-f-deliver',
            'aria-label': 'Deliver to',
            disabled: busy || undefined,
            onchange: (e) => cronSetField('deliver', e.target.value),
          },
          ...cronTargetOptions(ui, deliverValue).map((o) =>
            el('option', { value: o.id, text: o.name, selected: o.id === deliverValue }),
          ),
        )
      : // Free-text fallback (§11 D2): a dead picker is never the UI.
        text('deliver', 'Deliver to', 'local');
  const profileControl =
    profiles.length > 1
      ? el(
          'select',
          {
            class: 'search-field cron-input',
            'data-k': 'cron-f-profile',
            'aria-label': 'Profile',
            disabled: busy || undefined,
            onchange: (e) => cronSetField('profile', e.target.value),
          },
          el('option', {
            value: '',
            text: 'CLI default',
            selected: String(form.draft.profile ?? '') === '',
          }),
          ...profiles.map((p) =>
            el('option', {
              value: p.name,
              text: p.name,
              selected: p.name === form.draft.profile,
            }),
          ),
        )
      : null;
  const preview = form.phase === 'preview' ? form.preview : null;
  const previewErrors = preview != null && Array.isArray(preview.errors) ? preview.errors : [];
  return el(
    'div',
    { class: 'cron-form' },
    ui.jobId == null ? cronBlueprintGallery(ui) : null,
    field('Name', text('name', 'Name', 'Morning brief')),
    field(
      'Prompt',
      el(
        'textarea',
        {
          class: 'search-field cron-input cron-textarea',
          rows: 5,
          placeholder: 'What should the agent do on schedule?',
          'aria-label': 'Prompt',
          'data-k': 'cron-f-prompt',
          maxLength: CRON_FIELD_CAPS.prompt,
          disabled: busy || undefined,
          oninput: (e) => cronSetField('prompt', e.target.value),
        },
        form.draft.prompt ?? '',
      ),
    ),
    field('Schedule', text('schedule', 'Schedule', '0 9 * * * — or "every morning"')),
    field('Deliver to', deliverControl),
    field('Model', text('model', 'Model', 'profile default')),
    profileControl == null ? null : field('Profile', profileControl),
    preview != null
      ? el(
          'div',
          { class: 'cron-preview' },
          el('p', {
            class: 'cron-preview-title',
            text: 'Preview — the normalized job (nothing is saved yet)',
          }),
          el(
            'dl',
            { class: 'kv' },
            ...[
              kvRow('Name', preview.job?.name),
              kvRow('Schedule', preview.job?.schedule),
              kvRow('Prompt', preview.job?.prompt ? truncate(preview.job.prompt, 160) : null),
              kvRow('Deliver to', preview.job?.deliver),
              kvRow('Model', preview.job?.model),
              kvRow('Id', preview.job?.id),
            ].flat(),
          ),
          previewErrors.length > 0
            ? el(
                'ul',
                { class: 'cron-errors' },
                ...previewErrors.map((e) =>
                  el('li', { text: `${e.field ?? 'job'}: ${e.message ?? ''}` }),
                ),
              )
            : null,
        )
      : null,
    form.phase === 'error' && form.error != null
      ? el('div', { class: 'chat-error', text: form.error.message })
      : null,
    el(
      'div',
      { class: 'cron-form-buttons' },
      el('button', {
        class: 'state-action',
        type: 'button',
        text: form.phase === 'previewing' ? 'Checking…' : 'Preview',
        disabled: busy || undefined,
        onclick: () => void cronPreviewForm(),
      }),
      el('button', {
        class: 'state-action cron-primary',
        type: 'button',
        text:
          form.phase === 'saving' ? 'Saving…' : ui.jobId != null ? 'Save changes' : 'Create job',
        disabled: !cronFormCanSave(form) || undefined,
        onclick: () => void cronSaveForm(),
      }),
      el('button', {
        class: 'state-action',
        type: 'button',
        text: 'Cancel',
        disabled: busy || undefined,
        onclick: () => cronCancelForm(ui),
      }),
    ),
  );
}

/** The D2 blueprint gallery (create mode): picking one prefills the slot fields. */
function cronBlueprintGallery(ui) {
  const bps = ui.blueprints;
  const lead =
    bps.phase === 'loading'
      ? 'Reading the blueprints…'
      : bps.phase === 'error'
        ? 'The blueprint gallery could not be read — the plain form works on its own.'
        : bps.list.length === 0
          ? 'This desktop offers no blueprint routines.'
          : 'Start from a blueprint, or fill the plain form below.';
  return el(
    'div',
    { class: 'cron-gallery' },
    el('p', { class: 'view-note', text: lead }),
    bps.phase === 'ready' && bps.list.length > 0
      ? group(
          ...bps.list.map((bp) =>
            el(
              'div',
              { class: 'row bp-row' },
              el(
                'span',
                { class: 'row-main' },
                el('span', {
                  class: 'row-title',
                  text:
                    bp.title != null && String(bp.title) !== ''
                      ? String(bp.title)
                      : String(bp.key ?? 'Blueprint'),
                }),
                el('span', {
                  class: 'row-meta',
                  text: [bp.category, bp.description]
                    .filter((x) => x != null && String(x) !== '')
                    .join(' — '),
                }),
              ),
              el(
                'span',
                { class: 'row-side' },
                el('button', {
                  class: 'state-action',
                  type: 'button',
                  text: 'Use',
                  onclick: () => cronUseBlueprint(bp),
                }),
              ),
            ),
          ),
        )
      : null,
  );
}

/** Switch the create form into blueprint mode: the slot inputs prefilled with defaults. */
function cronUseBlueprint(bp) {
  const ui = cronFormUI;
  if (ui == null || ui.busy != null) return;
  ui.mode = 'blueprint';
  ui.bp = bp;
  ui.values = Object.fromEntries(
    (Array.isArray(bp?.fields) ? bp.fields : []).map((f) => [
      String(f?.name ?? ''),
      String(f?.default ?? ''),
    ]),
  );
  ui.error = null;
  render();
}

/** The blueprint slot form: one input per catalog field, created through instantiate. */
function cronBlueprintForm(ui) {
  const bp = ui.bp ?? {};
  const fields = Array.isArray(bp.fields) ? bp.fields : [];
  const busy = ui.busy != null;
  return el(
    'div',
    { class: 'cron-form' },
    bp.description != null && String(bp.description) !== ''
      ? el('p', { class: 'view-note', text: String(bp.description) })
      : null,
    ...fields.map((f, index) => cronBlueprintField(ui, f, index)),
    fields.length === 0
      ? el('p', {
          class: 'refresh-note',
          text: 'This blueprint takes no settings — create it as it is.',
        })
      : null,
    ui.error != null ? el('div', { class: 'chat-error', text: ui.error.message }) : null,
    el(
      'div',
      { class: 'cron-form-buttons' },
      el('button', {
        class: 'state-action cron-primary',
        type: 'button',
        text: busy === 'instantiate' ? 'Creating…' : 'Create job',
        disabled: busy || undefined,
        onclick: () => void cronInstantiateSubmit(),
      }),
      el('button', {
        class: 'state-action',
        type: 'button',
        text: 'Back',
        disabled: busy || undefined,
        onclick: () => {
          const cur = cronFormUI;
          if (cur == null) return;
          cur.mode = 'job';
          cur.bp = null;
          cur.values = {};
          cur.error = null;
          render();
        },
      }),
    ),
  );
}

/** One blueprint slot: a select when the catalog lists options, a capped text input else. */
function cronBlueprintField(ui, f, index) {
  const name = String(f?.name ?? `value${index}`);
  const label = f?.label != null && String(f.label) !== '' ? String(f.label) : name;
  const value = ui.values[name] ?? '';
  const opts = Array.isArray(f?.options) ? f.options.map(String) : [];
  const control =
    opts.length > 0
      ? el(
          'select',
          {
            class: 'search-field cron-input',
            'data-k': `cron-bp-${name}`,
            'aria-label': label,
            disabled: ui.busy != null || undefined,
            onchange: (e) => {
              if (cronFormUI != null) cronFormUI.values[name] = e.target.value;
            },
          },
          ...opts.map((o) => el('option', { value: o, text: o, selected: o === String(value) })),
        )
      : el('input', {
          class: 'search-field cron-input',
          type: 'text',
          value: String(value ?? ''),
          'data-k': `cron-bp-${name}`,
          'aria-label': label,
          autocomplete: 'off',
          maxLength: CRON_FIELD_CAPS[name] ?? 500,
          disabled: ui.busy != null || undefined,
          oninput: (e) => {
            if (cronFormUI != null) cronFormUI.values[name] = e.target.value;
          },
        });
  return el(
    'label',
    { class: 'cron-field' },
    el('span', { class: 'cron-field-label', text: label }),
    control,
  );
}

/** One draft edit: the reducer drops edits while a preview/save is in flight (§5.2). */
function cronSetField(name, value) {
  const ui = cronFormUI;
  if (ui == null) return;
  ui.form = cronFormReducer(ui.form, { type: 'setField', field: name, value });
  render();
}

/** Preview (§5.3): the dry-run validate route answers with the normalized record + errors. */
async function cronPreviewForm() {
  const ui = cronFormUI;
  if (ui == null) return;
  const next = cronFormReducer(ui.form, { type: 'previewStart' });
  if (next === ui.form) return; // busy: one action at a time (§5.2)
  ui.form = next;
  render();
  const { job } = cronFormBody(ui.form);
  try {
    const body = await api.cronValidate(job);
    if (cronFormUI !== ui) return; // navigated away mid-preview
    ui.form = cronFormReducer(ui.form, { type: 'previewDone', body });
  } catch (err) {
    if (cronFormUI !== ui) return;
    ui.form = cronFormReducer(ui.form, { type: 'previewFail', error: err });
  }
  render();
}

/**
 * Save (§5.3): only from a clean preview. After the write the list refetches and the
 * view lands on the stored job — the refetch is the truth. A 404 mid-edit means the job
 * was removed on the desktop: back to the list.
 */
async function cronSaveForm() {
  const ui = cronFormUI;
  if (ui == null) return;
  const next = cronFormReducer(ui.form, { type: 'saveStart' });
  if (next === ui.form) return; // no save without a clean preview, or busy
  ui.form = next;
  render();
  const { job, profile } = cronFormBody(ui.form);
  try {
    const body = await api.cronSave({ job, profile });
    if (cronFormUI !== ui) return;
    ui.form = cronFormReducer(ui.form, { type: 'saveDone', body });
    setViewState('cron', { type: 'reset' }); // the list refetches — the refetch is the truth
    const savedId = ui.form.saved?.id != null ? String(ui.form.saved.id) : '';
    cronFormUI = null;
    gotoHash(savedId !== '' ? buildHash('cron', savedId) : buildHash('cron'));
  } catch (err) {
    if (cronFormUI !== ui) return;
    ui.form = cronFormReducer(ui.form, { type: 'saveFail', error: err });
    const status = err != null && typeof err === 'object' ? err.status : undefined;
    const code = err != null && typeof err === 'object' ? String(err.code ?? '') : '';
    if (status === 404 || code === 'http_404' || code.includes('not_found')) {
      // The job was removed on the desktop while editing (§5.3): back to the list.
      cronFormUI = null;
      gotoHash(buildHash('cron'));
      return;
    }
    render(); // the typed error stays inline on the form
  }
}

/** Leave the form without saving: back to the job's detail (edit) or the list (create). */
function cronCancelForm(ui) {
  cronFormUI = null;
  gotoHash(ui.jobId != null ? buildHash('cron', ui.jobId) : buildHash('cron'));
}

/** Create from the blueprint gallery (§11 D2): the slot values go through instantiate. */
async function cronInstantiateSubmit() {
  const ui = cronFormUI;
  if (ui == null || ui.mode !== 'blueprint' || ui.bp == null || ui.busy != null) return;
  const key = ui.bp?.key != null ? String(ui.bp.key) : '';
  if (key === '') {
    ui.error = { code: 'bad_request', message: 'This blueprint has no key to instantiate.' };
    render();
    return;
  }
  ui.busy = 'instantiate';
  ui.error = null;
  render();
  try {
    const body = await api.cronInstantiate(key, { ...ui.values });
    if (cronFormUI !== ui) return;
    const savedId = body?.job?.id != null ? String(body.job.id) : '';
    setViewState('cron', { type: 'reset' });
    cronFormUI = null;
    gotoHash(savedId !== '' ? buildHash('cron', savedId) : buildHash('cron'));
  } catch (err) {
    if (cronFormUI !== ui) return;
    ui.busy = null;
    ui.error = normalizeError(err);
    render();
  }
}

// ── Status view ───────────────────────────────────────────────────────

/** Polls /api/status, updating the status view and the header pill; null on failure. */
async function fetchStatus() {
  try {
    const body = await api.status();
    setViewState('status', { type: 'ready', data: body });
    setHeaderStatus('connected', 'ok');
    return body;
  } catch (err) {
    setViewState('status', { type: 'error', error: err });
    setHeaderStatus(isUnauthorized(err) ? 'pairing required' : 'offline', 'error');
    return null;
  }
}

/** Status view: desktop server and Hermes presence; re-polls every 5s while open. */
async function renderStatus() {
  // Re-poll while the view is open (desktop-side health can change).
  if (state.statusTimer == null) {
    state.statusTimer = window.setInterval(() => {
      if (parseHash(window.location.hash).view === 'status') fetchStatus().then(() => render());
    }, 5000);
  }
  if (state.views.status.phase === 'idle') await fetchStatus();
  const st = state.views.status;
  if (st.phase === 'error') {
    return el(
      'div',
      {},
      errorBlock(st.error, () => retryView('status')),
      el('div', { class: 'refresh-note', text: 'auto-retrying every 5s' }),
    );
  }
  if (st.phase !== 'ready') return loadingBlock('Checking connection…');

  const d = st.data ?? {};
  const hermes = d.hermes ?? {};
  return el(
    'div',
    {},
    el('div', { class: 'view-heading' }, el('h2', { text: 'Connection' })),
    el(
      'div',
      { class: 'group', style: 'padding: 0.875rem' },
      el(
        'dl',
        { class: 'kv' },
        ...[
          el('dt', {}, el('span', { class: 'status-dot', 'data-state': 'ok' }), 'Desktop server'),
          el('dd', { text: `v${d.version ?? '?'} · ${d.ok ? 'healthy' : 'degraded'}` }),
          el(
            'dt',
            {},
            el('span', { class: 'status-dot', 'data-state': hermes.found ? 'ok' : 'error' }),
            'Hermes',
          ),
          el('dd', {
            text: hermes.found ? `found · v${hermes.version ?? '?'}` : 'not found on this machine',
          }),
        ].flat(),
      ),
    ),
    el('div', { class: 'refresh-note', text: 'refreshes every 5s' }),
  );
}

/** The ‹ back link every detail view shows. */
function backButton(href) {
  return el('a', { class: 'back-btn', href, 'aria-label': 'Back', text: '‹' });
}

// ── Router ────────────────────────────────────────────────────────────

/** View name → async renderer. */
const RENDERERS = {
  sessions: renderSessions,
  profiles: renderProfiles,
  cron: renderCron,
  status: renderStatus,
  chat: renderChat,
  connect: renderConnect,
  home: renderHome,
  memory: renderMemory,
  model: renderModel,
  abilities: renderAbilities,
  settings: renderSettings,
  whatsnew: renderWhatsnew,
  more: renderMore,
};

/** Views reached through the More hub; while one is open the More tab stays lit. */
const HUB_VIEWS = new Set([
  'memory',
  'model',
  'abilities',
  'settings',
  'whatsnew',
  'cron',
  'status',
  'more',
]);

/**
 * The chat-surface key a route maps to: 'chat:new' for the new-chat screen and
 * `session:<id>` for a session transcript. Null for every other route — used to tell
 * whether an in-flight stream still belongs to the view being rendered (§3.4).
 */
function routeChatKey(view, param) {
  if (view === 'chat') return 'chat:new';
  if (view === 'sessions' && param != null) return `session:${param}`;
  return null;
}

/** Renders the current hash route: title, tab highlight, then the view node (sequence-guarded). */
async function render() {
  const seq = ++renderSeq;
  const { view, param } = parseHash(window.location.hash);
  state.route = { view, param };

  // The session-detail rename/delete UI only lives while that session's detail is open.
  if (view !== 'sessions' || param == null) sessionDetailMode = null;
  // The cron detail's transient UI lives only while that job's detail is open; the
  // new/edit form view keys itself separately (cronFormUI.key).
  if (view !== 'cron') {
    cronDetailUI = null;
    cronFormUI = null;
  }

  // Leaving a chat surface aborts the send (§3.4) and drops its transient state. The
  // turn may still land server-side (the session transcript carries it); this view
  // simply stops showing it.
  const chatKey = routeChatKey(view, param);
  if (state.chat.key != null && chatKey !== state.chat.key) {
    if (state.chat.stream != null) {
      try {
        state.chat.stream.controller.abort();
      } catch {
        /* the controller may already be settled — nothing to abort */
      }
    }
    state.chat = { key: null, sending: false, error: null, stream: null, note: null };
  }
  // Prompt cards are scoped to one chat surface: a key change drops them (the
  // session's own D1 restore re-fetches when its detail mounts again).
  if (state.prompts.key !== chatKey) {
    state.prompts = {
      key: chatKey,
      items: [],
      note: null,
      restoredFor: null,
      acked: state.prompts.acked,
    };
  }

  // Stop status polling when leaving the status view.
  if (view !== 'status' && state.statusTimer != null) {
    window.clearInterval(state.statusTimer);
    state.statusTimer = null;
  }

  $title.textContent = VIEW_TITLES[view] ?? 'Hermes';
  const tabView = HUB_VIEWS.has(view) ? 'more' : view;
  for (const tab of document.querySelectorAll('.tab')) {
    if (tab.dataset.view === tabView) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }

  // Preserve focus + caret across re-renders for any field carrying a data-k key
  // (the sessions search box, the cron form's fields) — a rebuild per keystroke would
  // otherwise drop the caret to the end and break typing.
  const active = document.activeElement;
  const focusK = active != null && active.dataset != null ? (active.dataset.k ?? null) : null;
  const selStart =
    active != null && typeof active.selectionStart === 'number' ? active.selectionStart : null;
  const selEnd =
    active != null && typeof active.selectionEnd === 'number' ? active.selectionEnd : null;

  const renderer = RENDERERS[view] ?? RENDERERS[DEFAULT_VIEW];
  const node = await renderer(param);
  if (seq !== renderSeq) return; // a newer navigation won
  $main.replaceChildren(node);

  if (focusK != null) {
    const again = $main.querySelector(`[data-k="${focusK}"]`);
    if (again != null) {
      again.focus();
      if (selStart != null && typeof again.setSelectionRange === 'function') {
        try {
          again.setSelectionRange(selStart, selEnd ?? selStart);
        } catch {
          /* some input types (number/email) reject an explicit selection */
        }
      }
    }
  }

  // Capture the live streaming bubble's body node so delta frames can update its text in
  // place (§3.3) — a full pane rebuild per chunk is what made desktop streaming jank.
  streamBodyNode = $main.querySelector('.bubble.pending .bubble-body');
}

// Token handoff — also re-run on fragment-only changes (no reload), so a
// fresh pairing link pasted into an open page still works.
/** Moves a token from the URL fragment into storage, strips it from the hash and resets views. */
function absorbTokenFromUrl() {
  const { token, hash } = extractTokenFromHash(window.location.hash);
  let absorbed = false;
  if (token != null) {
    api.setToken(token);
    absorbed = true;
    // A fresh token may unblock views that previously failed with 401.
    for (const v of VIEWS) state.views = reduceViews(state.views, v, { type: 'reset' });
  }
  if (hash !== window.location.hash) {
    const url = `${window.location.pathname}${window.location.search}${hash}`;
    window.history.replaceState(null, '', url || window.location.pathname);
  }
  return absorbed;
}
absorbTokenFromUrl();

window.addEventListener('hashchange', () => {
  absorbTokenFromUrl();
  render();
});

/**
 * Land on the Connect view when the app cannot tell that it is connected: no desktop URL is
 * stored and the same-origin server (the LAN web app's case) does not answer. The native app's
 * first run hits this and pairs; the LAN web app passes the probe and renders straight away.
 */
async function boot() {
  if (parseHash(window.location.hash).view !== 'connect' && api.getDesktopUrl() == null) {
    let reachable = false;
    try {
      await api.status();
      reachable = true;
    } catch {
      reachable = false;
    }
    if (!reachable) {
      window.location.hash = buildHash('connect');
      return; // the hashchange listener renders Connect
    }
  }
  render();
}
boot();

// ── Phone-exec claim loop ─────────────────────────────────────────────

/** How often the phone checks for jobs the desktop pane queued. */
const EXEC_POLL_MS = 4000;
/** The claim-loop timer id (null until started). */
let execPollTimer = null;
/** Overlap guard: a slow claim pass skips the next tick. */
let execPollBusy = false;

/**
 * Start the claim loop: every few seconds take any pending exec job the desktop pane queued,
 * run it in the on-device sandbox, report the result, and send the output back to the
 * conversation it came from. No-ops without a pairing token; best effort — a failed pass is
 * simply retried on the next tick.
 */
function startExecPolling() {
  if (execPollTimer != null) return;
  execPollTimer = window.setInterval(pollExecJobs, EXEC_POLL_MS);
}

/** One claim pass: take pending jobs, run each, report it, and route feedback to its session. */
async function pollExecJobs() {
  if (execPollBusy || api.getToken() == null) return;
  execPollBusy = true;
  try {
    const body = await api.execClaim();
    const jobs = Array.isArray(body?.jobs) ? body.jobs : [];
    for (const job of jobs) {
      if (!(await approveRun(job?.code ?? ''))) {
        // Declined in Supervised mode: report the job as cancelled so the queue moves on.
        try {
          await api.execResult(job.jobId, {
            ok: false,
            stdout: '',
            stderr: '',
            error: 'Cancelled by the user (supervised mode).',
            durationMs: 0,
          });
        } catch {
          // The job may have expired while deciding; the queue owns the outcome.
        }
        continue;
      }
      const result = await runPhoneSandbox(job?.code ?? '');
      try {
        await api.execResult(job.jobId, result);
      } catch {
        // The job may have expired while running; the queue owns the outcome.
      }
      const feedback = formatExecFeedback([{ ...result, code: job?.code ?? '' }]);
      if (feedback !== '' && typeof job?.sessionId === 'string' && job.sessionId !== '') {
        await api
          .chat({
            text: feedback,
            sessionId: job.sessionId,
            profile: job.profile ?? undefined,
            execMode: 'phone',
          })
          .catch(() => {});
      }
    }
  } catch {
    // Polling is best effort: the next tick retries.
  } finally {
    execPollBusy = false;
  }
}

startExecPolling();
