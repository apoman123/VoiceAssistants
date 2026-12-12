// Pure state logic: routing, per-view load state, session filtering/sorting.
// No DOM, no fetch — every function is deterministic and unit-testable.

export const VIEWS = ['profiles', 'sessions', 'cron', 'status'];
export const DEFAULT_VIEW = 'sessions';

/**
 * Parse a location hash into { view, param }.
 * Accepts '#/sessions', '#/sessions/abc', 'sessions', '', garbage — always
 * returns a valid view (defaulting) and a decoded param or null.
 */
export function parseHash(hash) {
  const raw = String(hash ?? '')
    .replace(/^#/, '')
    .replace(/^\//, '');
  const [head, ...rest] = raw.split('/');
  const view = VIEWS.includes(head) ? head : DEFAULT_VIEW;
  const param = rest.length > 0 && rest[0] !== '' ? safeDecode(rest.join('/')) : null;
  return { view, param };
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Build a hash string for a view (+ optional detail param). */
export function buildHash(view, param = null) {
  const base = `#/${VIEWS.includes(view) ? view : DEFAULT_VIEW}`;
  return param == null || param === '' ? base : `${base}/${encodeURIComponent(String(param))}`;
}

/**
 * Per-view load state machine. Phases:
 *   idle -> loading -> ready | error
 * A new load while loading/ready/error resets to loading. Errors carry a
 * normalized { code, message } object.
 */
export const initialViewState = () => ({ phase: 'idle', data: null, error: null });

export function viewReducer(state, action) {
  switch (action.type) {
    case 'load':
      return { phase: 'loading', data: state.data, error: null };
    case 'ready':
      return { phase: 'ready', data: action.data ?? null, error: null };
    case 'error':
      return {
        phase: 'error',
        data: null,
        error: normalizeError(action.error),
      };
    case 'reset':
      return initialViewState();
    default:
      return state;
  }
}

/** Normalize anything throw-able into { code, message }. */
export function normalizeError(err) {
  if (err == null) return { code: 'unknown', message: 'Unknown error.' };
  if (typeof err === 'object' && 'code' in err) {
    return {
      code: String(err.code ?? 'unknown'),
      message: String(err.message ?? err.code ?? 'Unknown error.'),
    };
  }
  const message = err.message ?? String(err);
  const status = typeof err === 'object' && err != null ? err.status : undefined;
  return {
    code: status != null ? `http_${status}` : 'unknown',
    message: String(message || 'Unknown error.'),
  };
}

export function isLoading(state) {
  return state.phase === 'loading';
}

/**
 * Filter a sessions list. `query` matches title (or id when title is null),
 * case-insensitively; `platform`/`source` are exact matches when non-null.
 * Null/undefined list -> []. Items that are not objects are dropped.
 */
export function filterSessions(sessions, { query = null, platform = null, source = null } = {}) {
  if (!Array.isArray(sessions)) return [];
  const q =
    query != null && String(query).trim() !== '' ? String(query).trim().toLowerCase() : null;
  return sessions.filter((s) => {
    if (s == null || typeof s !== 'object') return false;
    if (platform != null && s.platform !== platform) return false;
    if (source != null && s.source !== source) return false;
    if (q != null) {
      const hay = (
        s.title != null ? String(s.title) : s.id != null ? String(s.id) : ''
      ).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** Sort newest-first by updatedAt; null/invalid timestamps sink to the end. */
export function sortSessionsByUpdated(sessions) {
  if (!Array.isArray(sessions)) return [];
  return [...sessions].sort((a, b) => {
    const ta = a && a.updatedAt != null ? Date.parse(a.updatedAt) : NaN;
    const tb = b && b.updatedAt != null ? Date.parse(b.updatedAt) : NaN;
    if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
    if (Number.isNaN(ta)) return 1;
    if (Number.isNaN(tb)) return -1;
    return tb - ta;
  });
}

/** Distinct non-null platform values, sorted — for filter chips. */
export function sessionPlatforms(sessions) {
  if (!Array.isArray(sessions)) return [];
  const set = new Set();
  for (const s of sessions) {
    if (s != null && typeof s.platform === 'string' && s.platform !== '') set.add(s.platform);
  }
  return [...set].sort();
}

/** Group a flat view-state map for the shell: { [view]: ViewState }. */
export function initialViews() {
  return Object.fromEntries(VIEWS.map((v) => [v, initialViewState()]));
}

export function reduceViews(views, view, action) {
  if (!VIEWS.includes(view)) return views;
  return { ...views, [view]: viewReducer(views[view] ?? initialViewState(), action) };
}
