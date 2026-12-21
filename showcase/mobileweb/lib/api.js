// Fetch wrapper for the desktop LAN server API.
// - base: same origin + /api (overridable for tests / alternate mounts)
// - Bearer token from an injected storage (sessionStorage in the browser LAN
//   shell; localStorage inside the Tauri app so pairing survives restarts)
// - JSON error normalization: every failure becomes { code, message, status }
// - extractTokenFromHash is PURE (no DOM) so it can be unit-tested in node.

import {
  createStreamState,
  DEAD_STREAM_MS,
  markStreamDead,
  parseNdjsonChunk,
  reduceStreamEvent,
} from './stream.js';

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
 * The API base origin from any desktop address. The pairing link carries the /m/ web-app
 * path (`https://h:8742/m/#token`), but every API route lives at the origin — the scanned
 * address, manual entry and the stored desktop URL are all reduced to it, so each of them
 * resolves to the same desktop instead of dialing /m/api/* (which 404s).
 *
 * @param {string} url — any desktop address: origin, /m/ path, fragment and all
 * @returns {string} the origin, or the trimmed input when it is not a parseable URL
 */
export function desktopOrigin(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw.replace(/\/+$/, '');
    return `${u.protocol}//${u.host}`;
  } catch {
    return raw.replace(/\/+$/, '');
  }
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
    if (stored != null) return `${desktopOrigin(stored)}/api`;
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

  /** Standard request headers: Accept (+ optional content-type) and the Bearer token when paired. */
  function buildHeaders({ contentType = null, accept = 'application/json' } = {}) {
    const headers = { Accept: accept };
    const token = getToken();
    if (token != null) headers.Authorization = `Bearer ${token}`;
    if (contentType != null) headers['Content-Type'] = contentType;
    return headers;
  }

  function networkError() {
    const e = new Error('Could not reach the desktop server.');
    e.code = 'network';
    e.status = 0;
    return e;
  }

  /** Parse a response body text as JSON; null when empty or unparseable. */
  function parseBodyText(text) {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  /**
   * The shared { code, message, status } normalization for a failed reply:
   * the server's { error: { code, message } } when usable, else http_<status>.
   */
  function httpError(res, body) {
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
    return e;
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
    const headers = buildHeaders(payload != null ? { contentType: 'application/json' } : {});
    const init = { method, headers, signal };
    if (payload != null) init.body = JSON.stringify(payload);

    let res;
    try {
      res = await doFetch(url, init);
    } catch (err) {
      if (err != null && err.name === 'AbortError') throw abortError();
      throw networkError();
    }

    const body = parseBodyText(await res.text().catch(() => ''));
    if (!res.ok) throw httpError(res, body);
    if (body == null) {
      const e = new Error('Server returned an unreadable response.');
      e.code = 'bad_response';
      e.status = res.status;
      throw e;
    }
    return body;
  }

  /**
   * Streaming chat round-trip (§2.1, §3.5): POST /hermes/chat/stream and read
   * the NDJSON body frame by frame, handing every parsed frame to `onFrame` in
   * arrival order. Resolves with the final lib/stream.js state —
   * { text, prompts, terminal, dead, ... }: `terminal` is the done/error frame,
   * and `dead: true` means the stream ended WITHOUT one (the 45 s liveness
   * budget ran out, §3.4, or the connection dropped) — the reply may still land
   * server-side, so the view shows its connection-lost note instead of an error.
   *
   * Degrade (§3.4): a webview without response-body streaming gets the one-shot
   * /hermes/chat route instead, with start + done frames synthesized locally so
   * the view keeps a single path. Non-200 answers are plain JSON errors and
   * normalize through the same { code, message, status } contract as request().
   *
   * @param {object} chatBody  { text, profile?, sessionId?, execMode?, attachments? } — the
   *                           one-shot chat body; `attachments` (S2 parity: [{kind, path?,
   *                           url?, name?}]) rides only when non-empty, so the wire shape of
   *                           every existing call is byte-identical
   * @param {object} [opts]    { onFrame?, signal?, deadMs? }; deadMs defaults to
   *                           the frozen 45 s budget — a non-positive or
   *                           non-finite value disables the liveness check
   */
  async function chatStream(
    { text, profile, sessionId, execMode, attachments = null } = {},
    { onFrame = null, signal = null, deadMs = DEAD_STREAM_MS } = {},
  ) {
    const bodyPayload = {
      text,
      profile,
      sessionId,
      execMode,
      ...(attachments != null && attachments.length > 0 ? { attachments } : {}),
    };
    if (signal != null && signal.aborted === true) throw abortError();
    let res;
    try {
      res = await doFetch(`${resolveBase()}/hermes/chat/stream`, {
        method: 'POST',
        headers: buildHeaders({ contentType: 'application/json', accept: 'application/x-ndjson' }),
        body: JSON.stringify(bodyPayload),
        signal,
      });
    } catch (err) {
      if (err != null && err.name === 'AbortError') throw abortError();
      throw networkError();
    }

    // §2.1: non-200 answers are plain JSON in the { error: { code, message } } shape.
    if (!res.ok) throw httpError(res, parseBodyText(await res.text().catch(() => '')));

    // §2.1: content-type is checked before parsing NDJSON — a 200 that is not
    // the stream contract is off-contract (proxy interposition), never frames.
    const resHeaders = typeof res.headers?.get === 'function' ? res.headers : null;
    const contentType =
      resHeaders != null ? String(resHeaders.get('content-type') ?? '').toLowerCase() : '';
    if (contentType !== '' && !contentType.includes('x-ndjson')) {
      const parsed = parseBodyText(await res.text().catch(() => ''));
      if (parsed != null && typeof parsed === 'object' && parsed.error != null) {
        throw httpError(res, parsed);
      }
      const e = new Error('Server returned an unreadable response.');
      e.code = 'bad_response';
      e.status = res.status;
      throw e;
    }

    // §3.4 degrade: no response-body reader in this webview — the one-shot
    // route answers, and start + done frames are synthesized so the view
    // keeps a single path.
    if (res.body == null || typeof res.body.getReader !== 'function') {
      const one = await request('/hermes/chat', {
        method: 'POST',
        payload: bodyPayload,
        signal,
      });
      const start = { t: 'start' };
      const done = {
        t: 'done',
        reply: one != null && typeof one.reply === 'string' ? one.reply : '',
        sessionId: one != null && one.sessionId != null ? one.sessionId : null,
      };
      if (onFrame != null) {
        onFrame(start);
        onFrame(done);
      }
      return reduceStreamEvent(reduceStreamEvent(createStreamState(Date.now()), start), done);
    }

    // Stream path: buffered NDJSON parsing + the frame reducer (lib/stream.js).
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let state = createStreamState(Date.now());
    let buffer = '';
    let deadTimer = null;
    const armDeadTimer = () => {
      if (deadTimer != null) clearTimeout(deadTimer);
      deadTimer = null;
      if (!Number.isFinite(deadMs) || deadMs <= 0) return; // liveness check off
      // §3.4: any bytes reset the budget. When it runs out, cancel the body so
      // a stalled read() unblocks and the loop exits with the dead verdict.
      deadTimer = setTimeout(() => {
        try {
          Promise.resolve(reader.cancel()).catch(() => {});
        } catch {
          /* stream already closed */
        }
      }, deadMs);
    };
    try {
      armDeadTimer();
      for (;;) {
        let chunk;
        try {
          const read = await reader.read();
          if (read.done === true) break;
          chunk = read.value;
        } catch (err) {
          if (err != null && err.name === 'AbortError') throw abortError();
          // Mid-stream transport failure without a terminal frame: the same honest
          // outcome as a dead stream — the view shows the connection-lost note.
          if (state.terminal == null) return markStreamDead(state);
          throw err;
        }
        armDeadTimer();
        buffer += decoder.decode(chunk, { stream: true });
        const { frames, rest } = parseNdjsonChunk(buffer);
        buffer = rest;
        for (const frame of frames) {
          state = reduceStreamEvent(state, frame, Date.now());
          if (onFrame != null) onFrame(frame);
          if (state.terminal != null) break; // §2.1: one terminal frame, then the end
        }
        if (state.terminal != null) break;
      }
    } finally {
      if (deadTimer != null) clearTimeout(deadTimer);
      try {
        Promise.resolve(reader.cancel()).catch(() => {});
      } catch {
        /* stream already closed */
      }
    }
    // Ended — naturally or via the liveness budget — without a terminal frame.
    if (state.terminal == null) return markStreamDead(state);
    return state;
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
     * One chat round-trip: POST { text, profile?, sessionId?, execMode?, attachments? } and
     * resolve with { reply, sessionId } — undefined fields are dropped by JSON.stringify.
     * execMode 'phone' tells the agent it may hand code to the phone (see lib/phoneexec.js);
     * `attachments` (S2 parity) rides only when non-empty, like chatStream's.
     */
    chat: ({ text, profile, sessionId, execMode, attachments = null } = {}) =>
      request('/hermes/chat', {
        method: 'POST',
        payload: {
          text,
          profile,
          sessionId,
          execMode,
          ...(attachments != null && attachments.length > 0 ? { attachments } : {}),
        },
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
    // ── LAN streaming chat + gateway prompts (spec §2.1-§2.2, §3.5) ─────────
    // chatStream is the async function above; the rest mirror one route each.
    chatStream,
    /**
     * Answer one delivered clarify/approval prompt (§2.2): the frame id ONLY —
     * fence keys never ride RPC params (the gateway schema is extra=forbid).
     * Approval shape: { id, result: { choice, all? } }; clarify shape:
     * { id, locks?: [{ question_id, answer }], result: { answers, outcome } }.
     */
    promptRespond: ({ id, locks, result } = {}) =>
      request('/hermes/chat/prompt', {
        method: 'POST',
        payload: {
          id,
          ...(locks != null ? { locks } : {}),
          ...(result != null ? { result } : {}),
        },
      }),
    /**
     * Courtesy ack so the gateway's approval timeout clock starts (§2.2). The
     * wire keys are snake_case; failures are the view's to ignore (a reaped
     * session answering not_found is fine — desktop precedent).
     */
    promptAck: (sessionId, requestId) =>
      request('/hermes/chat/prompt/ack', {
        method: 'POST',
        payload: { session_id: sessionId, request_id: requestId },
      }),
    /** D1 (§11): the session's open prompts, re-delivered in stream frame shape. */
    chatPrompts: (sessionId) =>
      request(`/hermes/chat/prompts?sessionId=${encodeURIComponent(String(sessionId ?? ''))}`),
    // ── Cron writes (spec §2.3, §5) — gateway-backed; 503 when the gateway is down
    /** Create (no job.id) or update (job.id present) one scheduled job. */
    cronSave: ({ job, profile } = {}) =>
      request('/hermes/cron', {
        method: 'POST',
        payload: { job, ...(profile != null && profile !== '' ? { profile } : {}) },
      }),
    /** Dry-run preview: normalization + caps only, zero gateway side effects. */
    cronValidate: (job) => request('/hermes/cron/validate', { method: 'POST', payload: { job } }),
    /**
     * One lifecycle verb (pause/resume/trigger/cancel/delete). Delete is the
     * irreversibly destructive one: pass confirm: true ONLY after the inline
     * two-step confirm — the server answers 400 confirm_required otherwise.
     */
    cronAction: (id, verb, { confirm = false, profile } = {}) =>
      request(`/hermes/cron/${enc(id)}/action`, {
        method: 'POST',
        payload: {
          verb,
          ...(confirm === true ? { confirm: true } : {}),
          ...(profile != null && profile !== '' ? { profile } : {}),
        },
      }),
    /** Run one job now (the gateway's synchronous trigger, 120 s budget). */
    cronFire: (id, { profile } = {}) =>
      request(`/hermes/cron/${enc(id)}/fire`, {
        method: 'POST',
        payload: profile != null && profile !== '' ? { profile } : {},
      }),
    // ── D2 (§11): blueprint gallery, delivery targets, instantiate — frozen signatures
    /** The built-in + plugin blueprint catalog ({ blueprints }). */
    cronBlueprints: () => request('/hermes/cron/blueprints'),
    /** Delivery targets for the deliver dropdown ({ targets }); empty -> free text. */
    cronTargets: () => request('/hermes/cron/targets'),
    /** Instantiate one blueprint: body { key, ...fieldValues } (key required, capped like ids). */
    cronInstantiate: (key, values) =>
      request('/hermes/cron/instantiate', {
        method: 'POST',
        payload: { key, ...(values != null && typeof values === 'object' ? values : {}) },
      }),
    // ── Abilities writes (spec §2.4, §6) — gateway-backed; toggles are reversible,
    // MCP delete is not (confirm: true only after the inline two-step).
    /** Enable/disable one MCP server; 409 = plugin-provided (not user-toggleable). */
    mcpSetEnabled: (name, enabled, { profile } = {}) =>
      request(`/hermes/mcp/${enc(name)}/enabled`, {
        method: 'POST',
        payload: { enabled, ...(profile != null && profile !== '' ? { profile } : {}) },
      }),
    /** Probe one MCP server (a failed probe is a 200 RESULT, never an error). */
    mcpTest: (name, { profile, timeoutMs } = {}) =>
      request(`/hermes/mcp/${enc(name)}/test`, {
        method: 'POST',
        payload: {
          ...(profile != null && profile !== '' ? { profile } : {}),
          ...(Number.isFinite(timeoutMs) ? { timeout_ms: timeoutMs } : {}),
        },
      }),
    /** Remove one MCP server — the family's destructive verb; confirm-gated. */
    mcpRemove: (name, { confirm = false, profile } = {}) =>
      request(`/hermes/mcp/${enc(name)}/delete`, {
        method: 'POST',
        payload: {
          ...(confirm === true ? { confirm: true } : {}),
          ...(profile != null && profile !== '' ? { profile } : {}),
        },
      }),
    /** Enable/disable one skill (the echo is the request — refetch the list after). */
    skillSetEnabled: (name, enabled, { profile } = {}) =>
      request(`/hermes/skills/${enc(name)}/enabled`, {
        method: 'POST',
        payload: { enabled, ...(profile != null && profile !== '' ? { profile } : {}) },
      }),
    /** Lock/unlock one skill (404 = stale row — treat it as removed, refetch). */
    skillSetLocked: (name, locked, { profile } = {}) =>
      request(`/hermes/skills/${enc(name)}/locked`, {
        method: 'POST',
        payload: { locked, ...(profile != null && profile !== '' ? { profile } : {}) },
      }),
    // ── Wave-2 settings pages (A1): Shortcuts, clone-a-voice, gateway config, memory writes.
    // Named get<Thing>/save<Thing> per the port brief — the views' adapters are rewired to
    // these names in one pass. Each helper mirrors exactly one route of the LAN contract.
    /** The Shortcuts page: the desktop's key bindings ({ os, shortcuts, writeKeys, bind }). */
    getShortcuts: () => request('/shortcuts'),
    /**
     * Rebind shortcuts: { talk?, write?, summon?, snap?, list? } — talk/write are lowercase
     * 'mod+mod' pair ids ('off' for write), the rest accelerators in wire form. Resolves with
     * the refreshed body; a refused pick rejects with the desktop's own copy (400).
     */
    saveShortcuts: (patch = {}) => request('/shortcuts', { method: 'POST', payload: patch }),
    /**
     * Clone a reply voice from uploaded samples: { files: [{ name, data(base64) }], title? } →
     * { state: 'trained', id } | { state: 'failed', detail }. The computer trains through Fish
     * Audio (up to ~30 s) before answering; a failed clone RESOLVES with its detail — it is a
     * result, not an error — and only a malformed request or an unreachable desktop rejects.
     */
    cloneVoice: ({ files, title } = {}) =>
      request('/voice/clone', {
        method: 'POST',
        payload: { files, ...(title != null && title !== '' ? { title } : {}) },
      }),
    /** The Settings page's gateway group: the curated config fields ({ fields }). */
    getGatewayConfig: () => request('/gateway/config'),
    /** Save one gateway config field; the gateway type-checks per field and an uneditable key
     * rejects with its own copy (400). Resolves with the echoed { key, value }. */
    saveGatewayConfigField: (key, value) =>
      request('/gateway/config', { method: 'POST', payload: { key, value } }),
    // ── Memory writes: the desktop's Forget / Forget everything / Done / Drop rows ──────────
    /** Forget one learned fact; 404 when the row is stale (refetch the list after). */
    forgetFact: (id) => request(`/memory/facts/${enc(id)}/forget`, { method: 'POST' }),
    /** Forget every fact; resolves with how many were removed ({ ok, removed }). */
    forgetAllFacts: () => request('/memory/forget-all', { method: 'POST' }),
    /** Mark one commitment done — a repeating series moves on to its next time. */
    completeCommitment: (id) => request(`/memory/commitments/${enc(id)}/done`, { method: 'POST' }),
    /** Drop one commitment (ends its series if it repeats). */
    dropCommitment: (id) => request(`/memory/commitments/${enc(id)}/drop`, { method: 'POST' }),
    // ── S2 desktop-parity routes: the Usage card, the activity strip, the chat attachments
    // (they ride chat()/chatStream above) and the Workspace/git card family. Each helper mirrors
    // exactly one route of the LAN contract; the git writes are safety-gated desktop-side —
    // a 400 confirm_required rejection is the confirm bar's state, resolved by asking again
    // with confirm: true (never a bypass).
    /**
     * The Sessions page's Usage card: { days, usage: { totals, daily, by_model } } over the
     * desktop's analytics window (7, 30 or 90 days — default 30). 503 gateway_unavailable
     * without the gateway; 501-style 'unsupported' never happens here (the route is gateway-
     * backed, not bridge-backed).
     */
    getUsage: (days = 30) => request(`/hermes/usage?days=${encodeURIComponent(String(days))}`),
    /**
     * The chat activity/task strip for one open session: { processes, subagents, todo? } —
     * its background processes, running subagents and todo progress (todo rides only when the
     * resume reported a list, or null when it could not resume).
     */
    getActivity: (sessionId) =>
      request(`/hermes/activity?sessionId=${encodeURIComponent(String(sessionId ?? ''))}`),
    /**
     * The Workspace card's git status: { configured: false } | { configured: true, branch,
     * upstream, ahead, behind, dirty, files: [{ status, path }], error? } — 501 'unsupported'
     * until the desktop wires its git workspace through.
     */
    getGitStatus: () => request('/git/status'),
    /** The card's review diff: { configured, diff, truncated, staged } (staged diffs the index). */
    getGitDiff: (staged = false) => request(`/git/diff${staged ? '?staged=1' : ''}`),
    /**
     * Commit the current index: { message } + the permission `mode`; a needs_confirm answer
     * rejects with 400 confirm_required — re-ask with confirm: true after the inline bar.
     * Resolves with { ok: true, output }.
     */
    gitCommit: ({ message, mode, confirm = false } = {}) =>
      request('/git/commit', {
        method: 'POST',
        payload: { message, mode, ...(confirm === true ? { confirm: true } : {}) },
      }),
    /** Push to the configured upstream — every mode confirms first; confirm: true is the re-ask. */
    gitPush: ({ mode, confirm = false } = {}) =>
      request('/git/push', {
        method: 'POST',
        payload: { mode, ...(confirm === true ? { confirm: true } : {}) },
      }),
    /**
     * Open a pull request with the GitHub CLI: { title, body? } + the mode; same confirm
     * ladder as push (gh pr create is never automatic).
     */
    gitOpenPr: ({ title, body = '', mode, confirm = false } = {}) =>
      request('/git/pr', {
        method: 'POST',
        payload: { title, body, mode, ...(confirm === true ? { confirm: true } : {}) },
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
export async function validateConnection({
  url,
  token,
  fetchImpl = null,
  timeoutMs = 10_000,
} = {}) {
  // The pairing link carries the /m/ web-app path; every API route lives at the origin.
  const clean = desktopOrigin(url);
  if (clean === '') {
    const e = new Error('Enter the desktop address from the pairing QR, or type it here.');
    e.code = 'bad_url';
    throw e;
  }
  const tempStore = {
    getItem: (k) => (k === TOKEN_STORAGE_KEY && token ? String(token) : null),
    setItem: () => {},
    removeItem: () => {},
  };
  // An unreachable desktop black-holes the SYN (a virtual-adapter IP, another subnet, a
  // sleeping machine): without a deadline the Connect view spins on "Connecting…" forever.
  // The race also covers injected fakes that never settle; the signal lets the real fetch
  // cancel its socket. Older WKWebViews lack AbortSignal.timeout, so the timer is manual.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const timed = (input, opts = {}) =>
    (fetchImpl ?? ((u, o) => globalThis.fetch(u, o)))(input, {
      ...opts,
      signal: controller.signal,
    });
  const onTimeout = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => {
      const e = new Error(
        `Couldn't reach the desktop at ${clean}. Check that the desktop app is running and Phone connection is on, then try again.`,
      );
      e.code = 'timeout';
      reject(e);
    });
  });
  try {
    const body = await Promise.race([
      createApi({ base: `${clean}/api`, storage: tempStore, fetchImpl: timed }).status(),
      onTimeout,
    ]);
    if (body == null || typeof body !== 'object') {
      const e = new Error('That address did not answer like the Hermes desktop server.');
      e.code = 'bad_shape';
      throw e;
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}
