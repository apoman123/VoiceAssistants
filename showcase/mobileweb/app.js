// Hermes mobile web — app entry: the shell (header, nav drawer, tab bar, hash router,
// token absorb, voice + notify wiring, exec claim loop). The views render over the
// desktop LAN API; the pairing token travels in the URL fragment and is absorbed on load.

import { createApi, desktopOrigin, extractTokenFromHash, validateConnection } from './lib/api.js';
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
import { formatExecFeedback, runPhoneSandbox } from './lib/phoneexec.js';
import { createNotifier } from './lib/notify.js';
import { DEFAULT_PERMISSION_MODE, normalizeMode } from './lib/perm.js';
import { attachScrollPill } from './lib/scrollpill.js';
import { createDictation } from './lib/voice.js';
import { render as renderHome } from './views/home.js';
import { render as renderMemory } from './views/memory.js';
import { render as renderModel } from './views/model.js';
import { render as renderAbilities } from './views/abilities.js';
import { render as renderSettings } from './views/settings.js';
import { render as renderWhatsnew } from './views/whatsnew.js';
import { render as renderMore } from './views/more.js';
import {
  attachShell as attachChatShell,
  approveRun,
  getComposerInput,
  loadChatProfiles,
  render as renderChatView,
  setStreamBodyNode,
} from './views/chat.js';
import {
  attachShell as attachSessionsShell,
  render as renderSessionsView,
  renderSessionDetail,
  resetSessionDetailMode,
} from './views/sessions.js';
import {
  buildHash,
  DEFAULT_VIEW,
  initialViewState,
  normalizeError,
  parseHash,
  reduceViews,
  routeChatKey,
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
  // Connect view (native pairing): the form's in-progress values + validation phase,
  // plus the QR scanner's transient state (qr.phase: 'idle' | 'scanning' | 'error').
  connect: {
    url: '',
    token: '',
    phase: 'idle',
    error: null,
    qr: { phase: 'idle', error: null, note: null },
  },
};

/** Monotonic render counter: a render commits only while its sequence is still the newest. */
let renderSeq = 0;
/** The jump-to-bottom pill handle of the currently rendered chat surface (null otherwise). */
let scrollPill = null;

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

/** The one dictation session; its transcript lands in the composer draft (views/chat.js
 *  mounts the field; the shell reads it back through getComposerInput()). */
const dictation = createDictation({
  Recognition: window.SpeechRecognition ?? window.webkitSpeechRecognition,
  lang: window.navigator?.language || 'en-US',
  onResult: (text) => {
    state.voice.listening = false;
    const input = getComposerInput();
    if (input) {
      input.value = input.value ? `${input.value} ${text}` : text;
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

// ── Nav drawer (the desktop sidebar's phone mirror) ────────────────────
// The desktop panel keeps a 148px sidebar of page links at every window size (measured
// at 400×600 — see THEME.md); a phone mirrors that list as an overlay drawer behind the
// header's ☰ button. The backdrop, a destination tap and Escape all close it.

/** The ☰ header button, the drawer and its backdrop (null when the page predates them). */
const $menu = document.getElementById('nav-menu');
const $drawer = document.getElementById('nav-drawer');
const $backdrop = document.getElementById('nav-backdrop');

/** Whether the drawer is open right now. */
function drawerOpen() {
  return document.body.classList.contains('nav-open');
}

/** Opens or closes the drawer; the menu button's aria-expanded follows. */
function setDrawer(open) {
  document.body.classList.toggle('nav-open', open);
  $menu?.setAttribute('aria-expanded', String(open));
}

$menu?.addEventListener('click', () => setDrawer(!drawerOpen()));
$backdrop?.addEventListener('click', () => setDrawer(false));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && drawerOpen()) setDrawer(false);
});
// Tapping a destination navigates (the drawer links are hash links) — close behind it.
$drawer?.addEventListener('click', (event) => {
  if (event.target instanceof Element && event.target.closest('a')) setDrawer(false);
});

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
  appearance: 'Appearance',
  speaking: 'Speaking',
  listening: 'Listening',
  shortcuts: 'Shortcuts',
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
      ? 'This page needs a pairing token from the desktop app. The Hermes pane on your desktop shows it: turn on Remote access, then copy the token from there.'
      : code === 'network'
        ? 'Could not reach the desktop server. Check that the desktop app is running, then try again.'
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
    placeholder: 'Desktop address from the QR',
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
      el(
        'div',
        { class: 'connect-buttons' },
        el('button', {
          class: 'state-action',
          type: 'button',
          style: 'margin-top: 0',
          text: 'Connect',
          onclick: () => doConnect(urlInput, tokenInput),
        }),
        el('button', {
          class: 'state-action',
          type: 'button',
          style: 'margin-top: 0',
          text: 'Scan QR',
          'aria-label': 'Scan the desktop pairing QR code',
          title: 'Scan the pairing QR the desktop shows',
          onclick: () => startQrScan(urlInput, tokenInput),
        }),
      ),
      c.qr.phase === 'scanning' && qrVideo != null
        ? el(
            'div',
            { class: 'qr-scan', role: 'group', 'aria-label': 'QR scanner' },
            qrVideo,
            el(
              'div',
              { class: 'qr-scan-actions' },
              el('button', {
                class: 'state-action',
                type: 'button',
                style: 'margin-top: 0',
                text: 'Stop scanning',
                onclick: () => {
                  stopQrScan();
                  render();
                },
              }),
            ),
          )
        : null,
      c.qr.note != null ? el('div', { class: 'warn-note', text: c.qr.note }) : null,
      c.qr.phase === 'error' && c.qr.error != null
        ? el('div', { class: 'chat-error', text: c.qr.error })
        : null,
    ),
    c.phase === 'error' && c.error != null
      ? errorBlock(c.error, () => doConnect(urlInput, tokenInput))
      : null,
    el('div', {
      class: 'refresh-note',
      text: 'On the desktop, open Sessions → Phone connection and turn on Remote access — the QR and token are shown there.',
    }),
  );
}

// ── Connect view: QR scan (lib/qscan.js — the Q1 contract) ────────────

/** The scanner's transient handles: the video node + the live scanner, or null at rest. */
let qrVideo = null;
let qrScanner = null;

/** Stops the scanner (best effort) and resets the Connect view's qr state to idle. */
function stopQrScan() {
  try {
    qrScanner?.stop();
  } catch {
    // The scanner may have already settled; nothing to stop.
  }
  qrScanner = null;
  qrVideo = null;
  state.connect.qr.phase = 'idle';
}

/**
 * Parse a scanned pair-URL and fold it into the manual form: the address from the URL
 * (fragment stripped) and the token from its fragment — lib/api.js's extractTokenFromHash
 * convention, the same shape the desktop's pairing link carries. A decode that is not a
 * pairing URL leaves the form untouched and says so. On a hit, validation + persistence
 * ride the existing doConnect path (manual entry stays the fallback either way).
 */
function handleQrResult(text, urlInput, tokenInput) {
  const c = state.connect;
  try {
    qrScanner?.stop();
  } catch {
    // Already settled.
  }
  qrScanner = null;
  qrVideo = null;
  const raw = String(text ?? '').trim();
  const { token } = extractTokenFromHash(raw);
  const hashAt = raw.indexOf('#');
  // The /m/ web-app path is not the API base: fold the scanned link to its origin so the
  // field, the validation and the stored desktop URL all agree.
  const base = desktopOrigin(hashAt >= 0 ? raw.slice(0, hashAt) : raw);
  if (token == null || base === '' || !/^https?:\/\//i.test(base)) {
    c.qr.phase = 'idle';
    c.qr.note = 'That QR code is not a pairing code — enter the address and token below.';
    render();
    return;
  }
  urlInput.value = base;
  tokenInput.value = token;
  c.qr.phase = 'idle';
  void doConnect(urlInput, tokenInput);
}

/**
 * The Scan QR button: dynamically import the scanner module (lib/qscan.js) and open the
 * camera. The module is optional — a missing one (or a camera that fails to start) lands
 * on a graceful note; the manual URL + token entry always stays available.
 */
async function startQrScan(urlInput, tokenInput) {
  const c = state.connect;
  if (qrScanner != null) return; // already scanning
  c.qr.note = null;
  c.qr.error = null;
  let createQrScanner;
  try {
    ({ createQrScanner } = await import('./lib/qscan.js'));
  } catch {
    c.qr.phase = 'idle';
    c.qr.note = 'Scanner unavailable — enter the desktop address and token below.';
    render();
    return;
  }
  qrVideo = el('video', {
    class: 'qr-video',
    playsinline: '',
    muted: '',
    'aria-label': 'Camera preview',
  });
  c.qr.phase = 'scanning';
  render();
  try {
    qrScanner = createQrScanner({
      video: qrVideo,
      onResult: (text) => handleQrResult(text, urlInput, tokenInput),
      onError: (message) => {
        try {
          qrScanner?.stop();
        } catch {
          // Already settled.
        }
        qrScanner = null;
        qrVideo = null;
        c.qr.phase = 'error';
        c.qr.error =
          message != null && String(message).trim() !== ''
            ? String(message).trim()
            : 'The camera could not start — enter the address and token below.';
        render();
      },
    });
    qrScanner.start();
  } catch {
    qrScanner = null;
    qrVideo = null;
    c.qr.phase = 'error';
    c.qr.error = 'The camera could not start — enter the address and token below.';
    render();
  }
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

/**
 * Render one of the wave-2 settings pages (Appearance / Speaking / Listening /
 * Shortcuts). Their view modules are being ported in parallel and may not exist
 * yet, so the import is dynamic: a miss renders a "coming soon" error panel whose
 * retry re-attempts the import.
 */
async function renderWave2(name, title) {
  try {
    const mod = await import(`./views/${name}.js`);
    if (typeof mod.render !== 'function') throw new Error(`${name}.js exports no render()`);
    return await mod.render();
  } catch {
    return el(
      'div',
      {},
      errorBlock(
        {
          code: 'coming_soon',
          message: `The ${title} page is still being ported from the desktop panel.`,
        },
        () => render(),
      ),
    );
  }
}

/** View name → async renderer. */
const RENDERERS = {
  sessions: renderSessionsView,
  profiles: renderProfiles,
  cron: renderCron,
  status: renderStatus,
  // Desktop behaviour: the thread list opens a picked session in the Chat tab. The transcript
  // surface lives with the sessions view (one-way dependency: sessions imports the chat
  // machinery, never the reverse) — the router delegates to it directly.
  chat: async (param) => {
    if (param != null && param !== '') return renderSessionDetail(param);
    return renderChatView(param);
  },
  connect: renderConnect,
  home: renderHome,
  memory: renderMemory,
  model: renderModel,
  abilities: renderAbilities,
  settings: renderSettings,
  whatsnew: renderWhatsnew,
  more: renderMore,
  // The four settings pages the wave-2 agents are porting (resolved dynamically above).
  appearance: () => renderWave2('appearance', 'Appearance'),
  speaking: () => renderWave2('speaking', 'Speaking'),
  listening: () => renderWave2('listening', 'Listening'),
  shortcuts: () => renderWave2('shortcuts', 'Shortcuts'),
};

/** Views reached through the More hub (or the drawer's phone group); their More tab lights. */
const HUB_VIEWS = new Set([
  'memory',
  'model',
  'abilities',
  'settings',
  'whatsnew',
  'cron',
  'status',
  'more',
  'profiles',
  'appearance',
  'speaking',
  'listening',
  'shortcuts',
]);

/** Renders the current hash route: title, tab highlight, then the view node (sequence-guarded). */
async function render() {
  const seq = ++renderSeq;
  const { view, param } = parseHash(window.location.hash);
  state.route = { view, param };

  // The session-detail rename/delete UI only lives while that session's detail is open — on
  // either route that shows it: the sessions detail and the chat tab's thread. The transient
  // state belongs to views/sessions.js now.
  const detailRoute = view === 'sessions' || (view === 'chat' && param != null && param !== '');
  if (!detailRoute) resetSessionDetailMode();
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
  // The drawer mirrors the desktop sidebar: it lights the exact page, not the tab.
  for (const link of document.querySelectorAll('.drawer-link')) {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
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
  // The node lives in views/chat.js; the shell only hands it over.
  setStreamBodyNode($main.querySelector('.bubble.pending .bubble-body'));

  // The jump-to-bottom pill (hermes desktop parity) rides every chat surface that has a
  // thread and a composer dock; the replaced node takes the previous handle down with it.
  if (scrollPill != null) {
    scrollPill.destroy();
    scrollPill = null;
  }
  const threadNode = $main.querySelector('.thread');
  const dockNode = $main.querySelector('.composer-dock');
  if (threadNode != null && dockNode != null) scrollPill = attachScrollPill(threadNode, dockNode);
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

// ── View shell wiring ─────────────────────────────────────────────────
// The extracted views (views/chat.js, views/sessions.js) receive the shell's
// references here — once, before the first render.
attachSessionsShell({ state, api, render, setViewState, retryView });
attachChatShell({ state, api, render, notifier, dictation, saveExecMode, savePermMode });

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
