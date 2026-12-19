// Fetch wrapper for the desktop LAN server API.
// - base: same origin + /api (overridable for tests / alternate mounts)
// - Bearer token from an injected storage (sessionStorage in the browser LAN
//   shell; localStorage inside the Tauri app so pairing survives restarts)
// - JSON error normalization: every failure becomes { code, message, status }
// - extractTokenFromHash is PURE (no DOM) so it can be unit-tested in node.

export const TOKEN_STORAGE_KEY = 'hermes.mobile.token';
export const DESKTOP_URL_STORAGE_KEY = 'hermes.mobile.desktopUrl';

/** Read the stored desktop URL (null when unset or blank). Pure given a store; never throws. */
export function readDesktopUrl(store) {
  try {
    const v = store.getItem(DESKTOP_URL_STORAGE_KEY);
    return v == null || String(v).trim() === '' ? null : String(v).trim();
  } catch {
    return null;
  }
}

/**
 * PURE: pull a pairing token out of a location hash and return what remains.
 * Accepts a fragment containing a token parameter (with or without a leading
 * route segment), a bare parameter string, or a full URL.
 * Returns { token, hash } where hash is the input with the token fragment
 * removed (and '#' preserved when the rest is empty). Never throws.
 */
export function extractTokenFromHash(input) {
  const raw = String(input ?? '');
  if (!raw) return { token: null, hash: '' };
  // Tolerate full URLs: keep only the fragment part.
  const hashPart = raw.includes('#')
    ? raw.slice(raw.indexOf('#') + 1)
    : raw.startsWith('?')
      ? ''
      : raw;
  const segments = hashPart.split('#');
  let token = null;
  const kept = [];
  for (const seg of segments) {
    const m = /(^|&)token=[^&]*/.exec(seg);
    if (m) {
      if (token == null) {
        const val = m[0].slice(m[1].length + 'token='.length);
        if (val !== '') {
          try {
            token = decodeURIComponent(val);
          } catch {
            token = val;
          }
        }
      }
      // Drop this token=... occurrence, keep any sibling params in the segment.
      const cleaned = seg.slice(0, m.index).replace(/&$/, '');
      const after = seg.slice(m.index + m[0].length).replace(/^&/, '');
      const rebuilt = [cleaned, after].filter(Boolean).join('&');
      if (rebuilt) kept.push(rebuilt);
    } else if (seg) {
      kept.push(seg);
    }
  }
  const hash = kept.length > 0 ? `#${kept.join('#')}` : '';
  return { token: token && token !== '' ? token : null, hash };
}

/**
 * True when this page runs inside the Tauri shell (the native mobile/desktop
 * app) rather than a plain browser tab. `window.__TAURI__` alone is NOT a
 * reliable signal (withGlobalTauri is false in the generated config), so the
 * internals bridge and the served origin/protocol are checked instead. Pure
 * given `win`; never throws.
 */
export function isTauriShell(win) {
  try {
    if (win == null) return false;
    if (win.__TAURI_INTERNALS__ != null) return true;
    const loc = win.location;
    if (loc == null) return false;
    if (loc.protocol === 'tauri:') return true;
    return /^https?:\/\/tauri\.localhost$/.test(String(loc.origin ?? ''));
  } catch {
    return false;
  }
}

/**
 * Default storage for the pairing token + desktop URL, chosen by shell:
 * - Tauri shell → localStorage: it survives app restarts (WebView DOM
 *   storage), so the pairing persists and the Connect screen only appears on
 *   first run.
 * - Browser LAN shell → sessionStorage: closing the tab on a shared computer
 *   should clear the pairing (deliberate, see the token-handoff note in
 *   app.js).
 * Degrades to an in-memory map when probing the chosen store throws (DOM
 * storage disabled or blocked) — the failure mode is then "pairing does not
 * persist", never a crash. `win` is injectable for tests.
 */
export function defaultStorage(win = globalThis.window) {
  try {
    const store = isTauriShell(win) ? win?.localStorage : win?.sessionStorage;
    const probe = '__hermes_probe__';
    store.setItem(probe, '1');
    store.removeItem(probe);
    return store;
  } catch {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };
  }
}

/**
 * Create the API client.
 * @param {object} opts
 * @param {function} [opts.fetchImpl] injectable fetch (defaults to global fetch)
 * @param {object} [opts.storage]    injectable { getItem, setItem, removeItem }
 * @param {string} [opts.base]       API base (defaults to '<origin>/api')
 * @param {string} [opts.origin]     origin for default base (defaults to location.origin)
 */
export function createApi({ fetchImpl = null, storage = null, base = null, origin = null } = {}) {
  const doFetch = fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const store = storage ?? defaultStorage();
  // An explicit `base` (tests, alternate mounts) pins the API root. Otherwise the base is
  // resolved per request from the stored desktop URL — the native app's Connect screen sets
  // it — falling back to the page origin (the LAN web app is served same-origin by desktop).
  const pinnedBase = base != null ? String(base).replace(/\/+$/, '') : null;
  const fallbackOrigin =
    origin ?? (typeof location !== 'undefined' ? location.origin : 'http://localhost');
  const resolveBase = () => {
    if (pinnedBase != null) return pinnedBase;
    const stored = readDesktopUrl(store);
    if (stored != null) return `${stored.replace(/\/+$/, '')}/api`;
    return `${fallbackOrigin.replace(/\/+$/, '')}/api`;
  };

  function getToken() {
    try {
      const t = store.getItem(TOKEN_STORAGE_KEY);
      return t == null || t === '' ? null : t;
    } catch {
      return null;
    }
  }

  function setToken(token) {
    try {
      if (token == null || token === '') store.removeItem(TOKEN_STORAGE_KEY);
      else store.setItem(TOKEN_STORAGE_KEY, String(token));
    } catch {
      /* storage unavailable: token simply won't persist */
    }
  }

  /** The stored desktop URL the API targets (null = same-origin / not connected yet). */
  function getDesktopUrl() {
    return readDesktopUrl(store);
  }

  /** Persist (or clear with null/'') the desktop URL; subsequent requests target it. */
  function setDesktopUrl(url) {
    try {
      const v = url == null ? '' : String(url).trim();
      if (v === '') store.removeItem(DESKTOP_URL_STORAGE_KEY);
      else store.setItem(DESKTOP_URL_STORAGE_KEY, v);
    } catch {
      /* storage unavailable: the URL simply won't persist */
    }
  }

  /**
   * Request json (GET by default; the chat route POSTs a JSON body). Resolves with the parsed
   * body on 2xx.
   * Rejects with Error carrying { code, message, status } on any failure:
   *   - HTTP error with JSON { error: { code, message } } -> that code/message
   *   - HTTP error without usable JSON                  -> http_<status>
   *   - network/abort/timeout                           -> 'network'
   *   - 2xx with unparseable body                       -> 'bad_response'
   */
  async function request(path, { method = 'GET', payload = null, signal } = {}) {
    const url = `${resolveBase()}${path.startsWith('/') ? path : `/${path}`}`;
    const headers = { Accept: 'application/json' };
    const token = getToken();
    if (token != null) headers.Authorization = `Bearer ${token}`;
    const init = { method, headers, signal };
    if (payload != null) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(payload);
    }

    let res;
    try {
      res = await doFetch(url, init);
    } catch (err) {
      if (err != null && err.name === 'AbortError') throw abortError();
      const e = new Error('Could not reach the desktop server.');
      e.code = 'network';
      e.status = 0;
      throw e;
    }

    let body = null;
    const text = await res.text().catch(() => '');
    if (text) {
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

  function abortError() {
    const e = new Error('Request aborted.');
    e.code = 'aborted';
    e.status = 0;
    e.name = 'AbortError';
    return e;
  }

  // Endpoint helpers — each mirrors one route of the LAN server contract.
  const enc = (s) => encodeURIComponent(String(s));
  return {
    getToken,
    setToken,
    getDesktopUrl,
    setDesktopUrl,
    status: () => request('/status'),
    /** The Home page's Hermes card: presence, gateway state and recent sessions. */
    home: () => request('/hermes/home'),
    /** The app's learned facts and open commitments (the desktop Memory page). */
    memoryFacts: () => request('/memory/facts'),
    memoryCommitments: () => request('/memory/commitments'),
    /** One profile's MEMORY.md text (the desktop Memory page's Agent memory tab). */
    hermesMemory: (profile) =>
      request(`/hermes/memory?profile=${encodeURIComponent(String(profile))}`),
    /** The desktop chat's effective backend (provider/profile/model) — the Model page's read. */
    backend: () => request('/backend'),
    /** Point the desktop chat at a Hermes profile (null/'' = the CLI's active profile). */
    setBackendProfile: (profile) =>
      request('/backend/profile', { method: 'POST', payload: { profile } }),
    /** Set the desktop chat's Hermes model (null = the profile's default). */
    setBackendModel: (model) => request('/backend/model', { method: 'POST', payload: { model } }),
    /** The Model page's catalog: the models Hermes's cache offers ({ models, status, note }). */
    modelCatalog: () => request('/model/catalog'),
    /** The What's new change log ({ updates: [{ version, date, items }] }). */
    whatsnew: () => request('/whatsnew'),
    /** The General (Settings) page: the desktop's current settings. */
    settings: () => request('/settings'),
    /** Write the phone-writable settings subset (sound/allowActions/skipAllow/learnSkills/lite). */
    setSettings: (patch) => request('/settings', { method: 'POST', payload: patch }),
    profiles: () => request('/hermes/profiles'),
    profile: (name) => request(`/hermes/profiles/${encodeURIComponent(String(name))}`),
    sessions: ({ limit, source, profile } = {}) => {
      const params = new URLSearchParams();
      if (limit != null) params.set('limit', String(limit));
      if (source != null && source !== '') params.set('source', String(source));
      if (profile != null && profile !== '') params.set('profile', String(profile));
      const qs = params.toString();
      return request(`/hermes/sessions${qs ? `?${qs}` : ''}`);
    },
    session: (id) => request(`/hermes/sessions/${encodeURIComponent(String(id))}`),
    /** Delete one session (the Sessions page's delete); profile pins the store when given. */
    deleteSession: (id, profile) =>
      request(`/hermes/sessions/${encodeURIComponent(String(id))}/delete`, {
        method: 'POST',
        payload: profile ? { profile } : {},
      }),
    /** Rename one session: title must be a non-empty string; profile pins the store when given. */
    renameSession: (id, title, profile) =>
      request(`/hermes/sessions/${encodeURIComponent(String(id))}/rename`, {
        method: 'POST',
        payload: { title, ...(profile ? { profile } : {}) },
      }),
    cron: () => request('/hermes/cron?all=1'),
    cronJob: (id) => request(`/hermes/cron/${encodeURIComponent(String(id))}`),
    /**
     * One chat round-trip: POST { text, profile?, sessionId?, execMode? } and resolve with
     * { reply, sessionId } — undefined fields are dropped by JSON.stringify. execMode 'phone'
     * tells the agent it may hand code to the phone (see lib/phoneexec.js).
     */
    chat: ({ text, profile, sessionId, execMode } = {}) =>
      request('/hermes/chat', {
        method: 'POST',
        payload: { text, profile, sessionId, execMode },
      }),
    /**
     * Phone-exec relay: enqueue agent-authored code (with optional conversation context so the
     * executing phone can route results back), claim pending jobs as the phone, report a result,
     * and poll one job's state.
     */
    execEnqueue: ({ code, lang, source, sessionId, profile } = {}) =>
      request('/hermes/exec-jobs', {
        method: 'POST',
        payload: { code, lang, source, sessionId, profile },
      }),
    execClaim: () => request('/hermes/exec-jobs/claim', { method: 'POST', payload: {} }),
    execResult: (jobId, { ok, stdout, error, durationMs } = {}) =>
      request(`/hermes/exec-jobs/${encodeURIComponent(String(jobId))}/result`, {
        method: 'POST',
        payload: { ok, stdout, error, durationMs },
      }),
    execStatus: (jobId) => request(`/hermes/exec-jobs/${encodeURIComponent(String(jobId))}`),
    // ── The provider-scoped agent API (/api/agents/*): every provider the desktop detected,
    // its views, and its chat write. `provider` is the registry id (hermes, codex, claude, agy).
    providers: () => request('/agents/providers'),
    agentSessions: (provider, { limit, profile } = {}) => {
      const params = new URLSearchParams();
      if (limit != null) params.set('limit', String(limit));
      if (profile != null && profile !== '') params.set('profile', String(profile));
      const qs = params.toString();
      return request(`/agents/${enc(provider)}/sessions${qs ? `?${qs}` : ''}`);
    },
    agentSession: (provider, id) => request(`/agents/${enc(provider)}/sessions/${enc(id)}`),
    agentCron: (provider) => request(`/agents/${enc(provider)}/cron`),
    agentSkills: (provider) => request(`/agents/${enc(provider)}/skills`),
    agentArtifacts: (provider) => request(`/agents/${enc(provider)}/artifacts`),
    agentStatus: (provider) => request(`/agents/${enc(provider)}/status`),
    /** The Abilities page: the profile's MCP server connections and hosted app connectors. */
    agentMcps: (provider, { profile } = {}) => {
      const qs = profile ? `?profile=${encodeURIComponent(String(profile))}` : '';
      return request(`/agents/${enc(provider)}/mcps${qs}`);
    },
    agentConnectors: (provider, { profile } = {}) => {
      const qs = profile ? `?profile=${encodeURIComponent(String(profile))}` : '';
      return request(`/agents/${enc(provider)}/connectors${qs}`);
    },
    /**
     * One chat round-trip with one provider: POST /api/agents/<id>/chat with
     * { text, sessionId?, execMode?, profile? } — the same serialized queue as the hermes chat.
     */
    agentChat: ({ provider, text, sessionId, execMode, profile } = {}) =>
      request(`/agents/${enc(provider)}/chat`, {
        method: 'POST',
        payload: { text, sessionId, execMode, profile },
      }),
  };
}

/**
 * Validate a candidate desktop address + pairing token without persisting them: a throwaway
 * client pinned to the candidate fetches /api/status. Rejects with a typed { code, message }
 * on a blank address (bad_url), an unreachable host (network), a rejected token (the server's
 * own code, e.g. unauthorized), or a reply that is not the desktop server (bad_shape). Resolves
 * with the status body on success. `fetchImpl` is injectable for tests.
 */
export async function validateConnection({ url, token, fetchImpl = null } = {}) {
  const clean = String(url ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (clean === '') {
    const e = new Error('Enter the desktop address, for example http://192.168.1.50:8742.');
    e.code = 'bad_url';
    throw e;
  }
  const tempStore = {
    getItem: (k) => (k === TOKEN_STORAGE_KEY && token ? String(token) : null),
    setItem: () => {},
    removeItem: () => {},
  };
  const body = await createApi({ base: `${clean}/api`, storage: tempStore, fetchImpl }).status();
  if (body == null || typeof body !== 'object') {
    const e = new Error('That address did not answer like the Hermes desktop server.');
    e.code = 'bad_shape';
    throw e;
  }
  return body;
}
