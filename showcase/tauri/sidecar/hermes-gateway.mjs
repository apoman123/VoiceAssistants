// Hermes WS gateway client — speaks the JSON-RPC 2.0 "TUI gateway" that `hermes serve`
// exposes (the same protocol the Hermes desktop app and hermes-mobile use). Loopback flow:
// read the session token the dashboard embeds in its SPA HTML, dial ws://host/api/ws?token=***
// then exchange JSON-RPC. Events arrive as {jsonrpc, method:"event", params:{type, payload}};
// the gateway can also send server->client requests (clarify, approval, sudo, ...) that must be
// answered with a same-id result frame via respond(). Modeled on hermes-mobile's HermesWsClient
// (a reference, reimplemented here for our sidecar), not a copy of its code.

import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { hermesBin, runHermes } from './hermes.mjs';

const TOKEN_RE = /__HERMES_SESSION_TOKEN__\s*=\s*"([^"]+)"/;

/**
 * One connection to a Hermes backend gateway. Emits 'ready' (once, with the gateway.ready
 * payload), 'event' (type, payload, sessionId) plus a per-type event named after `type`, and
 * 'serverRequest' (method, params, id) for clarify/approval/etc. Send RPCs with send(); answer
 * server requests with respond(id, result). Reconnect/health is the caller's job for now.
 */
export class HermesGateway extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} [o.baseUrl] dashboard origin (hermes serve), e.g. http://127.0.0.1:9120
   * @param {function} [o.fetchImpl] fetch implementation (injectable for tests)
   * @param {function} [o.WebSocketImpl] WebSocket constructor (injectable for tests)
   * @param {function} [o.log] (kind, data) logger
   * @param {string|null} [o.profile] Hermes profile to inject into every RPC's params
   */
  constructor({
    baseUrl = 'http://127.0.0.1:9120',
    fetchImpl = fetch,
    WebSocketImpl = globalThis.WebSocket,
    log = () => {},
    profile = null,
  } = {}) {
    super();
    Object.assign(this, {
      baseUrl: String(baseUrl).replace(/\/$/, ''),
      fetchImpl,
      WebSocketImpl,
      log,
      profile,
    });
    this.ws = null;
    this.token = null; // session token read at connect(); reused for the REST logs endpoint
    this.seq = 0;
    this.pending = new Map(); // request id -> { resolve, reject }
    this._readyResolve = null;
    this._readyReject = null;
    this.readyPromise = null;
  }

  /** Reads the loopback session token the dashboard embeds in its SPA HTML. */
  async fetchToken() {
    const res = await this.fetchImpl(this.baseUrl + '/');
    const html = await res.text();
    const m = html.match(TOKEN_RE);
    if (!m)
      throw new Error(
        'dashboard HTML has no __HERMES_SESSION_TOKEN__ (is `hermes serve` running on ' +
          this.baseUrl +
          '?)',
      );
    return m[1];
  }

  /**
   * Connects and waits for the gateway.ready handshake.
   *
   * Args:
   *   readyTimeout — ms to wait for gateway.ready before rejecting (default 20000).
   *
   * Returns:
   *   The gateway.ready payload.
   */
  async connect({ readyTimeout = 20000 } = {}) {
    const token = await this.fetchToken();
    this.token = token; // cached: the REST logs endpoint reuses it (it rotates on server restart)
    const url = this.baseUrl.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(token);
    this.readyPromise = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
    });
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;
    ws.onopen = () => this.log('gateway_ws_open', { base: this.baseUrl });
    ws.onmessage = (e) => this._onMessage(e.data);
    ws.onerror = (e) => this.log('gateway_ws_error', { message: e?.message || String(e) });
    ws.onclose = (e) => this._onClose(e);
    const timer = setTimeout(
      () => this._readyReject?.(new Error('gateway.ready timed out')),
      readyTimeout,
    );
    timer.unref?.();
    try {
      return await this.readyPromise;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Parses one frame: an event notification, a server->client request, or a result/error. */
  _onMessage(raw) {
    let m;
    try {
      m = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return; // not JSON: ignore
    }
    if (m.method === 'event') {
      const params = m.params || {};
      const { type, payload, session_id: sid } = params;
      if (type === 'gateway.ready') {
        this._readyResolve?.(payload || {});
        this.emit('ready', payload);
        return;
      }
      this.emit('event', type, payload, sid);
      if (type) this.emit(type, payload, sid); // convenience: emit by event type too
      return;
    }
    if (m.id != null && m.method) {
      // Gateway-initiated request (clarify, approval, sudo, secret, vault.*): the caller
      // renders it and answers with respond(id, result).
      this.emit('serverRequest', m.method, m.params, m.id);
      return;
    }
    if (m.id != null) {
      // Result (or error) for one of our send() calls.
      const p = this.pending.get(m.id);
      if (p) {
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message || 'rpc error'));
        else p.resolve(m.result);
      }
    }
  }

  /**
   * Sends a JSON-RPC request and resolves with its result. The configured profile (if any) is
   * injected into params, the way hermes-mobile scopes calls to one Hermes profile.
   */
  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== 1)
      return Promise.reject(new Error('gateway is not connected'));
    const id = 'req' + ++this.seq;
    const finalParams = this.profile ? { profile: this.profile, ...params } : params;
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: finalParams }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }

  /** Answers a server->client request (clarify/approval/...) with its result frame. */
  respond(id, result) {
    if (this.ws && this.ws.readyState === 1)
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  /** Settles the ready promise + rejects in-flight calls when the socket closes. */
  _onClose(e) {
    const err = new Error('gateway closed: ' + ((e && (e.reason || e.code)) || 'unknown'));
    this._readyReject?.(err);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.emit('close', e);
  }

  /** Closes the socket (the caller decides whether to reconnect). */
  close() {
    try {
      this.ws?.close();
    } catch {
      /* already gone */
    }
  }
}

// ── Dedicated server lifecycle ───────────────────────────────────────────────────────────────
// The sidecar owns a `hermes serve` the way it owns the NeuTTS server: spawn one if nothing is
// listening, wait for /api/status, hand back the base URL. It is a lightweight frontend that
// routes to the machine's shared Hermes gateway (multiplex mode), not a second agent backend.

/** Default port for the app's dedicated serve — 9119 is left for a user-run dashboard. */
export const HERMES_SERVE_DEFAULT_PORT = 9121;

/** The port the app's `hermes serve` runs on (VOICEASSISTANTS_HERMES_SERVE_PORT, else 9121). */
export function hermesServePort(env = process.env) {
  const raw = Number(env.VOICEASSISTANTS_HERMES_SERVE_PORT);
  return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : HERMES_SERVE_DEFAULT_PORT;
}

/** The base URL of a serve listening on `port`. */
export const hermesServeUrl = (port) => `http://127.0.0.1:${port}`;

/** The dedicated serve process we spawned, if any (module-level so we never double-spawn). */
let serverProc = null;

/** True when something already answers /api/status on `base`. */
async function serveAlive(base, fetchImpl) {
  try {
    const res = await fetchImpl(base + '/api/status', { signal: AbortSignal.timeout(2500) });
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parse the port of a running hermes serve/dashboard out of `hermes serve --status` output.
 *
 * The listing prints one line per process, e.g.
 *   "    PID 57064 [serve]: C:\...\main.py serve --port 9120 --host 127.0.0.1 ..."
 *
 * Returns:
 *   The first --port found, or null when nothing is running (or no port is spelled out, in
 *   which case the server's own default applies).
 */
export function parseServeStatus(stdout) {
  const m = String(stdout || '').match(/--port\s+(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * Makes sure a `hermes serve` backend is reachable: attach to the machine-level server already
 * running (whatever port it owns), or start one when nothing is. `hermes serve` is
 * single-instance per host — a fixed-port spawn is refused while another server owns the host —
 * so discovery via `--status` comes first.
 *
 * Args:
 *   env — environment for the port + hermes binary resolution.
 *   log — (kind, data) logger.
 *   spawnImpl / fetchImpl / runImpl — injectable for tests; runImpl runs the hermes CLI.
 *   port — port to spawn on when starting a server (default hermesServePort(env)).
 *   timeoutMs / pollMs — readiness budget for the spawn path.
 *
 * Returns:
 *   The base URL of a live server.
 *
 * Raises:
 *   Error — when no server could be attached to or started within timeoutMs.
 */
export async function ensureHermesServer({
  env = process.env,
  log = () => {},
  spawnImpl = spawn,
  fetchImpl = fetch,
  runImpl = runHermes,
  port = hermesServePort(env),
  timeoutMs = 90_000,
  pollMs = 500,
} = {}) {
  // 1. Attach to the machine-level server already running, on whatever port it owns.
  try {
    const discovered = parseServeStatus(await runImpl(['serve', '--status'], { env }));
    if (discovered && (await serveAlive(hermesServeUrl(discovered), fetchImpl))) {
      log('hermes_serve_attach', { port: discovered });
      return hermesServeUrl(discovered);
    }
  } catch (e) {
    log('hermes_serve_status_failed', { message: e && e.message });
  }

  // 2. Nothing is running: start the machine-level server on the preferred port.
  const base = hermesServeUrl(port);
  if (!serverProc) {
    const exe = hermesBin(env);
    const child = spawnImpl(
      exe,
      ['serve', '--port', String(port), '--host', '127.0.0.1', '--skip-build'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...env } },
    );
    serverProc = child;
    child.on('error', (e) => log('hermes_serve_error', { message: e && e.message }));
    log('hermes_serve_spawn', { port, exe });
  } else {
    log('hermes_serve_awaiting', { port });
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await serveAlive(base, fetchImpl)) {
      log('hermes_serve_ready', { port });
      return base;
    }
    await sleep(pollMs);
  }
  throw new Error(`hermes serve did not become ready on ${base} within ${timeoutMs}ms`);
}

/** Stops the dedicated serve we spawned (a no-op when we did not spawn one). */
export function stopHermesServer() {
  if (serverProc) {
    try {
      serverProc.kill();
    } catch {
      /* already gone */
    }
    serverProc = null;
  }
}

// ── Chat turn ────────────────────────────────────────────────────────────────────────────────
// One conversation turn over the gateway, verified against a live `hermes serve`:
// session.create -> prompt.submit (returns {status:'streaming'} immediately) -> the reply
// streams as message.delta{text} events -> message.complete{text} ends the turn. thinking.delta
// and the session.*/title pushes are ignored here (the panel renders those separately).

/**
 * Stages a turn's attachments before the prompt is submitted, on the legacy `hermes serve` route
 * (whose prompt.submit forbids an attachments key). Images and clipboard pastes are queued through
 * their attach RPCs — the gateway binds queued images to the very next prompt.submit on the
 * session — while a file is staged through file.attach and contributes its @file: reference line;
 * a folder or URL contributes an @folder: / @url: line. The reference lines are prepended to the
 * user's text; the queued images ride alongside it. Every RPC needs the session's runtime id, so
 * this runs after the resume.
 *
 * Args:
 *   gateway: a connected HermesGateway.
 *   sid: the session's runtime id (after resume/create).
 *   attachments: [{kind:'image'|'file'|'folder'|'url'|'paste', path?, url?, name?}], or null.
 *
 * Returns: Promise<string[]> — the @reference lines to prepend (possibly empty).
 *
 * Raises:
 *   Error — when an image attach is refused; an empty clipboard is not an error.
 */
async function stageAttachments(gateway, sid, attachments) {
  const refLines = [];
  for (const a of attachments ?? []) {
    if (!a || typeof a !== 'object') continue;
    if (a.kind === 'paste') {
      await gateway.send('clipboard.paste', { session_id: sid }).catch(() => null);
    } else if (a.kind === 'image' && a.path) {
      const r = await gateway.send('image.attach', { session_id: sid, path: a.path });
      if (r && r.attached === false)
        throw new Error(r.message || 'Could not attach the image ' + (a.name || a.path) + '.');
    } else if (a.kind === 'file' && a.path) {
      const r = await gateway.send('file.attach', {
        session_id: sid,
        path: a.path,
        name: a.name || undefined,
      });
      if (r && r.ref_text) refLines.push(r.ref_text);
    } else if (a.kind === 'folder' && a.path) {
      refLines.push('@folder:' + a.path);
    } else if (a.kind === 'url' && a.url) {
      refLines.push('@url:' + a.url);
    }
  }
  return refLines;
}

/**
 * Runs one chat turn: ensures a session, submits the prompt, relays each streamed chunk to
 * `onDelta`, and resolves with the final text when the turn completes.
 *
 * Args:
 *   gateway — a connected HermesGateway.
 *   text — the user's message.
 *   sessionId — resume an existing session; omit to create a fresh one.
 *   onDelta — (chunkText) called per streamed piece, for live rendering.
 *   attachments — [{kind, path?, url?, name?}] staged with the message: images/paste queue through
 *   their attach RPCs, files/folders/urls become @reference lines (see stageAttachments).
 *
 * Returns:
 *   { sessionId, reply } — the session the turn ran in and its full final text.
 *
 * Raises:
 *   Error — when the gateway reports an `error` event, the submit fails, or the turn goes silent for
 *   idleTimeoutMs (a stuck model surfaces as an error instead of hanging the chat forever).
 */
export async function gatewayChatTurn(
  gateway,
  { text, sessionId = null, onDelta = null, attachments = null, idleTimeoutMs = 120_000 } = {},
) {
  // sid is the runtime id prompt.submit targets and events carry; persistent is the listed/stored
  // id handed back so the caller's thread stays resumable — runtime ids are ephemeral (they change
  // on every resume) and session.resume only accepts the listed id.
  let sid = sessionId;
  let persistent = sessionId;
  if (!sid) {
    const created = await gateway.send('session.create', { source: 'gui' });
    sid = created.session_id || created.stored_session_id;
    persistent = created.stored_session_id || created.session_id;
  } else {
    // The chat tab holds a listed/stored session id; resume it to the runtime id the gateway
    // streams events for (verified: session.resume(listed id) -> {session_id: <runtime>}).
    const resumed = await gateway.send('session.resume', { session_id: sid, omit_messages: true });
    sid = resumed.session_id || sid;
    persistent = resumed.resumed || sessionId;
  }
  // Stage attachments now that the runtime id exists: images/paste queue through their attach RPCs,
  // files contribute an @file: ref, folders/urls an @folder:/@url: line, all prepended to the text.
  const refLines = await stageAttachments(gateway, sid, attachments);
  const finalText = refLines.length ? refLines.join('\n') + '\n\n' + text : text;
  return new Promise((resolve, reject) => {
    let full = '';
    let settled = false;
    let idle = null;
    const done = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      gateway.off('event', onEvent);
      if (err) reject(err);
      else resolve(result);
    };
    // A turn that goes quiet for idleTimeoutMs — no text, no thinking, no tool activity — is treated
    // as stuck: a reasoning model hanging mid-thought or a dead provider would otherwise leave the
    // chat waiting forever. Any sign of life re-arms the timer, so a slow-but-streaming turn is safe.
    const keepsTurnAlive = new Set([
      'message.start',
      'message.delta',
      'message.token',
      'thinking.delta',
      'thinking.token',
      'tool.start',
      'tool.started',
      'tool.complete',
      'tool.completed',
      'tool.progress',
    ]);
    const armIdle = () => {
      clearTimeout(idle);
      if (!idleTimeoutMs) return;
      idle = setTimeout(() => {
        done(
          new Error(
            'The agent went silent for ' +
              Math.round(idleTimeoutMs / 1000) +
              's, so the turn was cancelled. The model may be stuck — send the message again.',
          ),
        );
      }, idleTimeoutMs);
    };
    const onEvent = (type, payload, evSid) => {
      if (evSid && sid && evSid !== sid) return; // another session's stream
      if (keepsTurnAlive.has(type)) armIdle();
      if (type === 'message.delta' || type === 'message.token') {
        const chunk = payload?.text || '';
        if (chunk) {
          full += chunk;
          onDelta?.(chunk);
        }
      } else if (type === 'message.complete') {
        done(null, { sessionId: persistent, reply: payload?.text != null ? payload.text : full });
      } else if (type === 'error') {
        done(new Error(payload?.message || payload?.error || 'agent error'));
      }
    };
    gateway.on('event', onEvent);
    armIdle();
    gateway.send('prompt.submit', { session_id: sid, text: finalText }).catch(done);
  });
}

/**
 * Live activity for one session: its background processes and subagents.
 *
 * process.list / subagent.list only accept a session's runtime id, while callers hold the listed
 * (stored) id from the sidebar — so resume first to translate, then query. A session that cannot be
 * resumed (expired, or never ran) simply has no live activity, reported as empty rather than an
 * error.
 *
 * Args:
 *   gateway: a connected HermesGateway.
 *   sessionId: the listed/stored session id to inspect.
 *
 * Returns: Promise<{processes: object[], subagents: object[]}>.
 */
export async function gatewaySessionActivity(gateway, sessionId) {
  if (!sessionId) return { processes: [], subagents: [] };
  let runtimeId = sessionId;
  try {
    const resumed = await gateway.send('session.resume', {
      session_id: sessionId,
      omit_messages: true,
    });
    runtimeId = resumed?.session_id || sessionId;
  } catch {
    // Not resumable — keep the id we have; the queries below just come back empty.
  }
  const [procs, subs] = await Promise.all([
    gateway.send('process.list', { session_id: runtimeId }).catch(() => null),
    gateway.send('subagent.list', { session_id: runtimeId }).catch(() => null),
  ]);
  return {
    processes: (procs && procs.processes) || [],
    subagents: (subs && subs.subagents) || [],
  };
}

// ── Log viewer (REST) ────────────────────────────────────────────────────────────────────────
// `hermes serve` also exposes the dashboard's log files over plain REST: GET /api/logs on the
// same origin as the WS gateway. It is not public — every call carries the session token read
// from the dashboard HTML — and older Hermes versions answer 404 there.

/** Log files the backend accepts; anything else is a local bad_request, never sent. */
const LOG_FILES = new Set([
  'agent',
  'errors',
  'gateway',
  'gui',
  'desktop',
  'update',
  'handoff',
  'mcp',
]);
/** Log components the backend accepts; anything else is a local bad_request, never sent. */
const LOG_COMPONENTS = new Set(['gateway', 'agent', 'tools', 'cli', 'cron', 'gui']);

/** Pulls a human-readable detail out of an error response: JSON error/detail/message, else raw text. */
async function logErrorDetail(res) {
  let text = '';
  try {
    text = await res.text();
  } catch {
    return '';
  }
  try {
    const j = JSON.parse(text);
    const d = j && typeof j === 'object' ? (j.error ?? j.detail ?? j.message) : j;
    if (typeof d === 'string' && d.trim()) return d.trim();
    if (d != null) return JSON.stringify(d);
  } catch {
    /* not JSON: the raw body is the detail */
  }
  return text.trim();
}

/**
 * Reads a page of Hermes logs over the backend's REST endpoint (GET /api/logs, same origin as
 * the WS gateway — never a hardcoded port). Never throws: every outcome, including an older
 * backend without the route, comes back as a typed result the panel can render.
 *
 * Args:
 *   gateway — a HermesGateway (or anything exposing baseUrl, fetchToken and optionally
 *   token/profile); baseUrl anchors the request, the token authenticates it.
 *   file — which log to read (default 'agent'); must be one of LOG_FILES.
 *   lines — tail size, clamped to an integer 1-500 (the server's cap; default 100).
 *   level/component/search — optional filters; null/'ALL'/'all' are left out of the query.
 *   fetchImpl — injectable fetch for the request itself (default: the gateway's, else global).
 *
 * Returns:
 *   {ok:true, file, lines} — or {ok:false, error:{code, message}} with code one of
 *   bad_request (400 detail or a local whitelist rejection), logs_unauthorized (401 that
 *   survives one fresh-token retry), logs_unavailable (404: no logs API) or logs_unreachable
 *   (network failure, timeout or abort).
 */
export async function gatewayLogs(
  gateway,
  { file = 'agent', lines = 100, level = null, component = null, search = null } = {},
  { fetchImpl } = {},
) {
  const fail = (code, message) => ({ ok: false, error: { code, message } });
  const f = file == null ? 'agent' : String(file);
  if (!LOG_FILES.has(f))
    return fail('bad_request', `unknown log file "${f}" (valid: ${[...LOG_FILES].join(', ')})`);
  const keep = (v) => v != null && v !== '' && v !== 'ALL' && v !== 'all';
  if (keep(component) && !LOG_COMPONENTS.has(String(component)))
    return fail(
      'bad_request',
      `unknown log component "${component}" (valid: ${[...LOG_COMPONENTS].join(', ')})`,
    );
  let n = lines == null ? 100 : Math.trunc(Number(lines));
  if (!Number.isFinite(n)) n = 100;
  const params = new URLSearchParams();
  params.set('file', f);
  params.set('lines', String(Math.min(500, Math.max(1, n))));
  if (keep(level)) params.set('level', String(level));
  if (keep(component)) params.set('component', String(component));
  if (keep(search)) params.set('search', String(search));
  if (gateway.profile) params.set('profile', gateway.profile);
  const url = gateway.baseUrl.replace(/\/+$/, '') + '/api/logs?' + params.toString();
  const doFetch = fetchImpl || gateway.fetchImpl || fetch;
  const call = (token) =>
    doFetch(url, {
      headers: { 'X-Hermes-Session-Token': token },
      signal: AbortSignal.timeout(5000),
    });
  try {
    const token = gateway.token ?? (await gateway.fetchToken());
    let res = await call(token);
    if (res.status === 401) {
      // The token rotates when the gateway restarts: re-read it once, retry, then give up.
      const fresh = await gateway.fetchToken();
      gateway.token = fresh;
      res = await call(fresh);
      if (res.status === 401)
        return fail(
          'logs_unauthorized',
          'the Hermes session token was rejected twice — is the dashboard from another server run?',
        );
    }
    if (res.status === 404)
      return fail('logs_unavailable', "This Hermes version doesn't expose the logs API.");
    if (res.status === 400) {
      const detail = await logErrorDetail(res);
      return fail('bad_request', detail || 'the Hermes backend rejected the logs request');
    }
    if (!res.ok) return fail('logs_unreachable', `the logs endpoint answered HTTP ${res.status}`);
    const data = await res.json();
    return {
      ok: true,
      file: data?.file ?? f,
      lines: Array.isArray(data?.lines) ? data.lines : [],
    };
  } catch (e) {
    return fail('logs_unreachable', e?.message || String(e));
  }
}
