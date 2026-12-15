// Hermes mobile web — app entry.
// Hash routing (#/sessions #/profiles #/cron #/status) renders the four console views over the
// desktop LAN API; the pairing token travels in the URL fragment and is absorbed on load.

import { createApi, extractTokenFromHash, validateConnection } from './lib/api.js';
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
    providers: initialViewState(),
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
  chat: { key: null, sending: false, error: null },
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

/** The "thinking" bubble shown while a chat message is in flight for this view's key. */
function chatPendingBubble(key) {
  if (state.chat.key !== key || !state.chat.sending) return null;
  return el(
    'div',
    { class: 'bubble pending', 'data-role': 'assistant' },
    el('span', { class: 'bubble-role', text: 'assistant' }),
    el('div', { class: 'bubble-body', text: 'Thinking…' }),
  );
}

/** The inline error note for a failed chat send, tied to the view's key. */
function chatErrorNote(key) {
  if (state.chat.key !== key || state.chat.error == null) return null;
  return el('div', { class: 'chat-error', text: state.chat.error.message });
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
 * A new chat (no sessionId yet) jumps to the session the CLI created once the reply arrives.
 * In phone mode the agent's phone-run snippets are executed on this phone first (see
 * handlePhoneRunBlocks); the feedback round counts against MAX_EXEC_ROUNDS. `provider` picks the
 * backend: 'hermes' rides the legacy chat route (profiles, resume), any other provider the
 * agents API's chat route (single-shot in v1 — the exchange stays in the pane).
 */
async function sendChat({ key, sessionId, profile, text, provider = 'hermes', round = 0 }) {
  const execMode = state.execMode;
  state.chat = { key, sending: true, error: null };
  render();
  let body;
  try {
    body =
      provider !== 'hermes'
        ? await api.agentChat({ provider, text, sessionId, execMode })
        : await api.chat({ text, sessionId, profile, execMode });
  } catch (err) {
    state.chat = { key, sending: false, error: normalizeError(err) };
    render();
    return;
  }
  const seeded =
    state.sessionCache?.key === key && state.sessionCache?.phase === 'ready'
      ? state.sessionCache.body
      : { session: {} };
  state.sessionCache = {
    key,
    phase: 'ready',
    body: applyChatReply(seeded, { userText: text, reply: body.reply, sessionId: body.sessionId }),
  };
  state.chat = { key: null, sending: false, error: null };
  // A reply that lands while the tab is hidden deserves a phone notification (when enabled).
  if (document.hidden) notifyReply(body.reply);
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
 * The supervised-mode gate: in Supervised the user approves each snippet before it runs on this
 * phone; every other mode runs it straight. confirm() is the browser's own dialog.
 */
async function approveRun(code) {
  if (!execNeedsApproval(state.permMode)) return true;
  try {
    return window.confirm(`Run this code on your phone?\n\n${truncate(String(code ?? ''), 400)}`);
  } catch {
    return false;
  }
}

/**
 * The phone side of a phone-mode reply: run each phone-run snippet in the on-device sandbox,
 * show a progress note while running, then send the results back to the agent as one follow-up
 * message (the round counter bounds the automatic follow-ups).
 */
async function handlePhoneRunBlocks({ key, sessionId, profile, reply, round, provider = 'hermes' }) {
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

/** Cron view: scheduled jobs with state and next run; a param opens the detail view. */
async function renderCron(param) {
  if (param != null) return renderCronDetail(param);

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
    return emptyBlock('No cron jobs', 'Scheduled jobs created in Hermes will appear here.');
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
      el('h2', { text: 'Jobs' }),
      el('span', { class: 'count-pill', text: `${jobs.length}` }),
    ),
    group(...rows),
  );
}

/** One cron job's facts and recent runs; 404s read as "no such job". */
async function renderCronDetail(id) {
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
    return el('div', {}, head, facts, runsSection);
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

// ── Agents (providers) view ───────────────────────────────────────────

/** The per-provider detail cache: { id, phase, body?, error? } — one parallel load per provider. */
let providerDetail = { id: null, phase: 'idle', body: null, error: null };

/**
 * Loads the provider detection list once and caches it in the providers view state; every
 * consumers (the Agents view, the chat picker) share the one answer.
 */
async function loadProviders() {
  const view = state.views.providers;
  if (view.phase === 'loading' || view.phase === 'idle') {
    setViewState('providers', { type: 'load' });
    try {
      const body = await api.providers();
      setViewState('providers', { type: 'ready', data: body.providers ?? [] });
    } catch (err) {
      setViewState('providers', { type: 'error', error: normalizeError(err) });
    }
  }
  return state.views.providers;
}

/** The capability words a provider's chips row shows, in rail order. */
const CAP_CHIPS = ['chat', 'sessions', 'cron', 'skills', 'artifacts'];

/**
 * The Agents view (#/providers): the desktop's agent rail — one row per provider with its presence
 * and what it can do; a param opens that provider's detail (sessions, cron, skills, artifacts).
 */
async function renderProviders(param) {
  if (param != null) return renderProviderDetail(param);
  const view = await loadProviders();
  if (view.phase === 'loading') return loadingBlock('Detecting agents…');
  if (view.phase === 'error')
    return errorBlock(view.error, () => {
      setViewState('providers', { type: 'reset' });
      render();
    });
  const list = view.data ?? [];
  if (list.length === 0)
    return emptyBlock(
      'No agents detected',
      'Install Hermes on the desktop (hermes-agent.nousresearch.com/docs), then refresh.',
    );
  return el(
    'div',
    {},
    el('p', {
      class: 'view-note',
      text: 'The agent behind this app. Open it to see its sessions, cron, skills and artifacts — or chat with it.',
    }),
    group(
      ...list.map((p) =>
        el(
          'a',
          { class: 'row', href: buildHash('providers', p.id) },
          el(
            'span',
            { class: 'row-main' },
            el('span', { class: 'row-title', text: p.label }),
            el('span', {
              class: 'row-meta',
              text: p.found
                ? [p.version ?? 'installed', ...CAP_CHIPS.filter((c) => p.capabilities?.[c])]
                    .filter(Boolean)
                    .join(' · ')
                : p.hint ?? 'Not installed',
            }),
          ),
          el('span', {
            class: 'status-dot',
            'data-state': p.found ? 'ok' : 'error',
            'aria-label': p.found ? 'installed' : 'not installed',
          }),
        ),
      ),
    ),
  );
}

/**
 * One provider's detail: its sessions, cron, skills and artifacts (each section only when the
 * provider declares it — anything else is an honest "does not report" line), plus the chat entry
 * that makes this provider the composer's target.
 */
async function renderProviderDetail(id) {
  const detection = await loadProviders();
  const desc = (detection.data ?? []).find((p) => p.id === id) ?? null;
  const head = el(
    'div',
    { class: 'detail-head' },
    backButton('#/providers'),
    el('h2', { class: 'detail-title', text: desc?.label ?? id }),
  );
  if (detection.phase === 'error') return el('div', {}, head, errorBlock(detection.error, () => render()));
  if (!desc)
    return el(
      'div',
      {},
      head,
      errorBlock(normalizeError({ code: 'bad_request', message: `Unknown agent "${id}".` }), null),
    );
  if (providerDetail.id !== id || providerDetail.phase === 'idle' || providerDetail.phase === 'error') {
    providerDetail = { id, phase: 'loading' };
    render();
    const caps = desc.capabilities ?? {};
    /** One capability-gated section: null when the provider does not declare it or the call fails. */
    const section = (cap, fn) =>
      caps[cap] ? fn().catch(() => null) : Promise.resolve(null);
    try {
      const [sess, cron, skills, artifacts] = await Promise.all([
        section('sessions', () => api.agentSessions(id, { limit: 10 })),
        section('cron', () => api.agentCron(id)),
        section('skills', () => api.agentSkills(id)),
        section('artifacts', () => api.agentArtifacts(id)),
      ]);
      providerDetail = { id, phase: 'ready', body: { sess, cron, skills, artifacts }, error: null };
    } catch (err) {
      providerDetail = { id, phase: 'error', body: null, error: normalizeError(err) };
    }
  }
  if (providerDetail.phase === 'loading') return el('div', {}, head, loadingBlock('Reading the agent…'));
  if (providerDetail.phase === 'error')
    return el('div', {}, head, errorBlock(providerDetail.error, () => render()));
  const { sess, cron, skills, artifacts } = providerDetail.body ?? {};
  const rows = [];
  if (desc.capabilities?.chat)
    rows.push(
      el('a', {
        class: 'new-chat-btn',
        href: '#/chat',
        text: `Chat with ${desc.label}`,
        onclick: () => {
          state.activeProvider = id;
        },
      }),
    );
  if (sess?.sessions?.length)
    rows.push(
      group(
        ...sess.sessions.map((s) =>
          el(
            'div',
            { class: 'row' },
            el(
              'span',
              { class: 'row-main' },
              el('span', { class: 'row-title', text: s.title ?? truncate(s.id ?? '(untitled)', 40) }),
              el('span', {
                class: 'row-meta',
                text: [s.workspace, s.lastActive].filter(Boolean).join(' · '),
              }),
            ),
          ),
        ),
      ),
    );
  else if (desc.capabilities?.sessions)
    rows.push(emptyBlock('No sessions yet', 'Chat with this agent and the sessions show up here.'));
  if (cron?.cron?.jobs?.length)
    rows.push(
      group(
        ...cron.cron.jobs.map((j) =>
          el(
            'div',
            { class: 'row' },
            el(
              'span',
              { class: 'row-main' },
              el('span', { class: 'row-title', text: j.name ?? j.id }),
              el('span', { class: 'row-meta', text: [j.state, j.schedule].filter(Boolean).join(' · ') }),
            ),
          ),
        ),
      ),
    );
  if (skills?.skills?.length)
    rows.push(
      group(
        ...skills.skills.map((s) =>
          el(
            'div',
            { class: 'row' },
            el(
              'span',
              { class: 'row-main' },
              el('span', { class: 'row-title', text: s.name }),
              el('span', {
                class: 'row-meta',
                text: s.description ?? [s.category, s.status].filter(Boolean).join(' · '),
              }),
            ),
          ),
        ),
      ),
    );
  if (artifacts?.artifacts?.length)
    rows.push(
      group(
        ...artifacts.artifacts.map((a) =>
          el(
            'div',
            { class: 'row' },
            el(
              'span',
              { class: 'row-main' },
              el('span', { class: 'row-title', text: truncate(a.path ?? '', 48) }),
              el('span', { class: 'row-meta', text: `${a.sessions ?? 0} session(s)` }),
            ),
          ),
        ),
      ),
    );
  const missing = CAP_CHIPS.filter((c) => !desc.capabilities?.[c]);
  if (missing.length)
    rows.push(
      el('p', {
        class: 'view-note',
        text: `${desc.label} does not report: ${missing.join(', ')}.`,
      }),
    );
  if (rows.length === 0)
    rows.push(
      emptyBlock(
        'Nothing to show yet',
        desc.found
          ? 'This agent is installed but reports no sessions, cron, skills or artifacts.'
          : desc.hint ?? 'Not installed on the desktop.',
      ),
    );
  return el('div', {}, head, ...rows);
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
const HUB_VIEWS = new Set(['home', 'memory', 'model', 'abilities', 'settings', 'whatsnew', 'more']);

/** Renders the current hash route: title, tab highlight, then the view node (sequence-guarded). */
async function render() {
  const seq = ++renderSeq;
  const { view, param } = parseHash(window.location.hash);
  state.route = { view, param };

  // The session-detail rename/delete UI only lives while that session's detail is open.
  if (view !== 'sessions' || param == null) sessionDetailMode = null;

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

  // Keep the search field focused across re-renders (typing filters the list).
  const wasSearching =
    view === 'sessions' &&
    document.activeElement != null &&
    document.activeElement.classList?.contains('search-field');

  const renderer = RENDERERS[view] ?? RENDERERS[DEFAULT_VIEW];
  const node = await renderer(param);
  if (seq !== renderSeq) return; // a newer navigation won
  $main.replaceChildren(node);
  if (wasSearching) {
    const search = $main.querySelector('.search-field');
    if (search) {
      search.focus();
      const end = search.value.length;
      search.setSelectionRange(end, end);
    }
  }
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
