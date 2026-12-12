// Hermes mobile web — app entry.
// Hash routing (#/sessions #/profiles #/cron #/status) renders the four console views over the
// desktop LAN API; the pairing token travels in the URL fragment and is absorbed on load.

import { createApi, extractTokenFromHash } from './lib/api.js';
import { relativeTime, formatSchedule, truncate } from './lib/format.js';
import {
  buildHash,
  DEFAULT_VIEW,
  VIEWS,
  filterSessions,
  initialViewState,
  parseHash,
  reduceViews,
  sessionProfiles,
  sortSessionsByUpdated,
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
  // Sessions list filters (pure logic lives in lib/state.js).
  filters: { query: '', profile: null },
  // Profiles the desktop could not read while merging the sessions list.
  sessionsWarnings: [],
  // Status polling timer id (only while the status view is visible).
  statusTimer: null,
  // Session-detail cache + render sequencing.
  sessionCache: null,
};

/** Monotonic render counter: a render commits only while its sequence is still the newest. */
let renderSeq = 0;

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
      emptyBlock('No sessions yet', 'Start a conversation in Hermes and it will show up here.'),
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
      el('h2', { text: 'Recent' }),
      el('span', { class: 'count-pill', text: `${visible.length}` }),
    ),
    rows.length > 0
      ? group(...rows)
      : emptyBlock('No matches', 'No sessions match the current search or filter.'),
  );
}

/** Session transcript view: the cached export of one session's messages. */
async function renderSessionDetail(id) {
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

  if (!Array.isArray(messages) || messages.length === 0) {
    return el('div', {}, head, emptyBlock('No messages', 'This session has no recorded messages.'));
  }

  const bubbles = messages.map((m) =>
    el(
      'div',
      { class: 'bubble', 'data-role': m.role ?? 'assistant' },
      el('span', { class: 'bubble-role', text: m.role ?? 'message' }),
      el('div', { class: 'bubble-body', text: m.text ?? '' }),
      m.at ? el('span', { class: 'bubble-time', text: relativeTime(m.at) }) : null,
    ),
  );

  return el('div', {}, head, el('div', { class: 'thread' }, ...bubbles));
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
};

/** Renders the current hash route: title, tab highlight, then the view node (sequence-guarded). */
async function render() {
  const seq = ++renderSeq;
  const { view, param } = parseHash(window.location.hash);
  state.route = { view, param };

  // Stop status polling when leaving the status view.
  if (view !== 'status' && state.statusTimer != null) {
    window.clearInterval(state.statusTimer);
    state.statusTimer = null;
  }

  $title.textContent = VIEW_TITLES[view] ?? 'Hermes';
  for (const tab of document.querySelectorAll('.tab')) {
    if (tab.dataset.view === view) tab.setAttribute('aria-current', 'page');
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

render();
