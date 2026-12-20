// Hermes WS gateway client — speaks the JSON-RPC 2.0 "TUI gateway" that `hermes serve`
// exposes (the same protocol the Hermes desktop app and hermes-mobile use). Loopback flow:
// read the session token the dashboard embeds in its SPA HTML, dial ws://host/api/ws?token=***
// then exchange JSON-RPC. Events arrive as {jsonrpc, method:"event", params:{type, payload}};
// the gateway can also send server->client requests (clarify, approval, sudo, ...) that must be
// answered with a same-id result frame via respond(). Modeled on hermes-mobile's HermesWsClient
// (a reference, reimplemented here for our sidecar), not a copy of its code.

import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { hermesBin, hermesPresence, runHermes, exportSessionAnywhere } from './hermes.mjs';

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
    // Latched from the gateway.ready payload: session_authority is true only when the backend
    // attached the authority surface (gateway/session_controls), which is where session.stats
    // lives. A standalone serve leaves it undefined — the legacy session.usage path then applies.
    this.sessionAuthority = false;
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
    if (!m) {
      // Typed: the sidecar maps this to "that port isn't a Hermes server" copy without matching strings.
      const err = new Error(
        'dashboard HTML has no __HERMES_SESSION_TOKEN__ (is `hermes serve` running on ' +
          this.baseUrl +
          '?)',
      );
      err.code = 'token_missing';
      err.baseUrl = this.baseUrl;
      throw err;
    }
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
    const timer = setTimeout(() => {
      // Typed: the sidecar maps this to "the gateway didn't finish connecting" copy.
      const err = new Error('gateway.ready timed out');
      err.code = 'ready_timeout';
      err.baseUrl = this.baseUrl;
      this._readyReject?.(err);
    }, readyTimeout);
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
        this.sessionAuthority = Boolean(payload && payload.session_authority);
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
 *   spawnImpl / fetchImpl / runImpl / presenceImpl — injectable for tests; runImpl runs the
 *     hermes CLI, presenceImpl is the pre-spawn presence probe (default: hermesPresence).
 *   port — port to spawn on when starting a server (default hermesServePort(env)).
 *   timeoutMs / pollMs — readiness budget for the spawn path.
 *
 * Returns:
 *   The base URL of a live server.
 *
 * Raises (all tagged with `code`, so the caller maps copy without string-matching):
 *   hermes_missing — the presence probe says the CLI is absent: nothing is spawned and no
 *     readiness poll runs (a machine without Hermes can never serve, so the 90 s spawn loop
 *     would be pointless).
 *   serve_not_ready — nothing answered /api/status within timeoutMs; carries port + timeoutMs.
 */
export async function ensureHermesServer({
  env = process.env,
  log = () => {},
  spawnImpl = spawn,
  fetchImpl = fetch,
  runImpl = runHermes,
  // The default presence probe routes through runImpl, so a test that injects a fake CLI never
  // touches the real binary (hermesPresence takes the runner as `run`).
  presenceImpl = async ({ env: probeEnv }) => hermesPresence({ env: probeEnv, run: runImpl }),
  port = hermesServePort(env),
  timeoutMs = 90_000,
  pollMs = 500,
} = {}) {
  // 0. Presence pre-check: no binary, no server, ever — fail fast instead of spawning into a
  //    90 s poll that can only end in serve_not_ready.
  const presence = await presenceImpl({ env }).catch(() => null);
  if (presence && presence.found === false) {
    const err = new Error(
      'hermes is not installed on this computer; install it from hermes-agent.nousresearch.com/docs',
    );
    err.code = 'hermes_missing';
    throw err;
  }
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
  let spawnError = null;
  if (!serverProc) {
    const exe = hermesBin(env);
    const child = spawnImpl(
      exe,
      ['serve', '--port', String(port), '--host', '127.0.0.1', '--skip-build'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...env } },
    );
    serverProc = child;
    // A spawn error (ENOENT: the binary vanished between probe and spawn) cuts the poll short —
    // the same verdict as the presence pre-check, typed hermes_missing.
    child.on('error', (e) => {
      spawnError = e;
      log('hermes_serve_error', { message: e && e.message });
    });
    log('hermes_serve_spawn', { port, exe });
  } else {
    log('hermes_serve_awaiting', { port });
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      const err = new Error(`hermes serve could not start: ${spawnError.message}`);
      err.code = 'hermes_missing';
      throw err;
    }
    if (await serveAlive(base, fetchImpl)) {
      log('hermes_serve_ready', { port });
      return base;
    }
    await sleep(pollMs);
  }
  // Typed: the caller names the port and the budget in its copy without parsing the message.
  const err = new Error(`hermes serve did not become ready on ${base} within ${timeoutMs}ms`);
  err.code = 'serve_not_ready';
  err.port = port;
  err.timeoutMs = timeoutMs;
  throw err;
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
 *   onRuntimeSession — (runtimeSid) called as soon as the session exists (create or resume),
 *   before attachments stage: the sidekick stamps this turn's forwarded gateway frames with the
 *   runtime id while the turn runs (chat:true on serverRequest/gatewayEvent pushes).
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
  {
    text,
    sessionId = null,
    onDelta = null,
    attachments = null,
    idleTimeoutMs = 120_000,
    onRuntimeSession = null,
  } = {},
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
  // The runtime id is known the moment the session exists: hand it to the caller before anything
  // else runs, so frames can be attributed to this turn while it is in flight.
  onRuntimeSession?.(sid);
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
 * Live activity for one session: its background processes, subagents, and todo list.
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
 * Returns: Promise<{processes: object[], subagents: object[], todo?: object|null}> — `todo` is the
 * resume's todo_state (G5 seed for the panel's task strip): present when the resume reported a
 * list, null when the resume failed (clear the strip, do not seed), and absent when a healthy
 * resume simply has no todo list.
 */
export async function gatewaySessionActivity(gateway, sessionId) {
  if (!sessionId) return { processes: [], subagents: [] };
  let runtimeId = sessionId;
  let todo; // undefined until the resume answers; null once it fails
  let resumeFailed = false;
  try {
    const resumed = await gateway.send('session.resume', {
      session_id: sessionId,
      omit_messages: true,
    });
    runtimeId = resumed?.session_id || sessionId;
    todo = resumed?.todo_state ?? null;
  } catch {
    // Not resumable — keep the id we have; the queries below just come back empty.
    resumeFailed = true;
    todo = null;
  }
  const [procs, subs] = await Promise.all([
    gateway.send('process.list', { session_id: runtimeId }).catch(() => null),
    gateway.send('subagent.list', { session_id: runtimeId }).catch(() => null),
  ]);
  const activity = {
    processes: (procs && procs.processes) || [],
    subagents: (subs && subs.subagents) || [],
  };
  // G5/B2: the todo key rides along when the resume answered with a list, or when the resume
  // failed — todo:null tells the panel to clear its strip instead of seeding. A healthy resume
  // without a todo list leaves the key off, so the {processes, subagents} shape existing
  // consumers deep-compare stays byte-identical.
  if (resumeFailed || todo != null) activity.todo = todo;
  return activity;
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

// ── Sessions & usage (REST-first) ─────────────────────────────────────────────────────────────
// `hermes serve` also serves the dashboard's session store and analytics over plain REST on the
// same origin as the WS gateway. Those routers answer on BOTH gateway surfaces (authority and
// legacy), which makes REST the surface-independent read path for browsing, transcripts and
// usage — no resume side effects, works for dead sessions. Every call carries the session token
// (X-Hermes-Session-Token, with the same rotate-once retry the logs endpoint uses), is time-boxed,
// and never throws: outcomes are typed results the panel can render, mirroring gatewayLogs above.

/** Request budget (ms) for the session REST family — same spirit as the logs endpoint. */
const REST_TIMEOUT_MS = 5000;
/** Session-list `order` values the backend accepts; anything else is a local bad_request. */
const SESSION_ORDERS = new Set(['created', 'recent']);
/** Session-list `archived` values the backend accepts; anything else is a local bad_request. */
const SESSION_ARCHIVED = new Set(['exclude', 'only', 'include']);
/** Transcript `order` values the backend accepts; anything else is a local bad_request. */
const MESSAGE_ORDERS = new Set(['oldest', 'latest']);

/**
 * Pulls the backend's error detail out of a failed REST response. FastAPI wraps HTTPException
 * details under `detail`: a plain string ("Session not found") or a structured object
 * ({error: 'state_db_corrupt', message: ...} for the corrupt-store 503s).
 */
async function restErrorDetail(res) {
  let text = '';
  try {
    text = await res.text();
  } catch {
    return { message: '', corrupt: false };
  }
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    return { message: text.trim(), corrupt: false };
  }
  const d = json && typeof json === 'object' ? (json.detail ?? json.error ?? json.message) : json;
  if (d && typeof d === 'object') {
    const error = typeof d.error === 'string' ? d.error : '';
    return {
      message: typeof d.message === 'string' && d.message.trim() ? d.message.trim() : error,
      corrupt: error.startsWith('state_db_'),
    };
  }
  if (typeof d === 'string' && d.trim()) return { message: d.trim(), corrupt: false };
  return { message: text.trim(), corrupt: false };
}

/**
 * One authenticated request against the `hermes serve` REST API (same origin as the WS gateway —
 * never a hardcoded port). Never throws: every outcome, including a backend that does not serve
 * the route, comes back as a typed result.
 *
 * Args:
 *   gateway — a HermesGateway (or anything exposing baseUrl, fetchToken and optionally token/
 *     profile/fetchImpl); baseUrl anchors the request, the token authenticates it.
 *   path — REST path under the origin, e.g. '/api/sessions'.
 *   method — HTTP verb; anything other than GET rides a JSON `body`.
 *   body — JSON-serializable request body (writes only); null sends no body.
 *   query — plain object of query params; null/undefined/'' values are left out.
 *   fetchImpl / timeoutMs — injectable for tests.
 *
 * Returns:
 *   {ok:true, status, data} — the parsed JSON body (null when it is not JSON), or
 *   {ok:false, error:{code, message, status}} with code one of bad_request (400/422 detail),
 *   rest_unauthorized (401 surviving one fresh-token retry), rest_not_found (404),
 *   rest_conflict (409 — the cron trigger's "already running or claimed"),
 *   rest_corrupt (503 with a state_db_* detail), rest_unavailable (other 503, store busy) or
 *   rest_unreachable (network failure, timeout, or any other status).
 */
export async function gatewayRest(
  gateway,
  path,
  { method = 'GET', body = null, query = null, fetchImpl, timeoutMs = REST_TIMEOUT_MS } = {},
) {
  const fail = (code, message, status) => ({ ok: false, error: { code, message, status } });
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v != null && v !== '') params.set(k, String(v));
  }
  const qs = params.toString();
  const url = gateway.baseUrl.replace(/\/+$/, '') + path + (qs ? `?${qs}` : '');
  const doFetch = fetchImpl || gateway.fetchImpl || fetch;
  const verb = String(method || 'GET').toUpperCase();
  const call = (token) => {
    const init = {
      headers: { 'X-Hermes-Session-Token': token },
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (verb !== 'GET') init.method = verb;
    if (body !== null) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return doFetch(url, init);
  };
  try {
    const token = gateway.token ?? (await gateway.fetchToken());
    let res = await call(token);
    if (res.status === 401) {
      // The token rotates when the gateway restarts: re-read it once, retry, then give up. The
      // first attempt was rejected at the auth seam, so a write never half-ran — retry is safe.
      const fresh = await gateway.fetchToken();
      gateway.token = fresh;
      res = await call(fresh);
      if (res.status === 401)
        return fail(
          'rest_unauthorized',
          'the Hermes session token was rejected twice — is the dashboard from another server run?',
          401,
        );
    }
    if (!res.ok) {
      const { message, corrupt } = await restErrorDetail(res);
      if (res.status === 404) return fail('rest_not_found', message || 'not found', 404);
      if (res.status === 400 || res.status === 422)
        return fail(
          'bad_request',
          message || 'the Hermes backend rejected the request',
          res.status,
        );
      if (res.status === 409)
        return fail(
          'rest_conflict',
          message || 'the backend reports a conflict — retry later',
          409,
        );
      if (res.status === 503)
        return corrupt
          ? fail(
              'rest_corrupt',
              message || 'the Hermes session store is unreadable — run `hermes doctor`',
              503,
            )
          : fail('rest_unavailable', message || 'the Hermes session store is busy — retry', 503);
      return fail(
        'rest_unreachable',
        message || `the endpoint answered HTTP ${res.status}`,
        res.status,
      );
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null; // 2xx with a non-JSON body reads as no data, not a failure
    }
    return { ok: true, status: res.status, data };
  } catch (e) {
    return fail('rest_unreachable', e?.message || String(e));
  }
}

/** The profile a REST call is scoped to: the caller's pick wins, else the gateway's. */
function restProfile(gateway, profile) {
  const p = typeof profile === 'string' ? profile.trim() : '';
  if (p) return p;
  return typeof gateway.profile === 'string' && gateway.profile ? gateway.profile : null;
}

/** An integer clamped into [min,max]; junk (or null) falls back to def. */
function clampInt(v, min, max, def) {
  let n = v == null ? def : Math.trunc(Number(v));
  if (!Number.isFinite(n)) n = def;
  return Math.min(max, Math.max(min, n));
}

/** Session-scoped 404s are the panel's stale-row signal; the WS convention calls it not_found. */
function sessionScoped(r) {
  return !r.ok && r.error?.code === 'rest_not_found'
    ? { ok: false, error: { ...r.error, code: 'not_found' } }
    : r;
}

/**
 * Browse the session store: GET /api/sessions. Rich rows carry preview, last_active, the
 * token/cost totals and the profile tag — everything the sidebar needs, on both surfaces.
 *
 * Args:
 *   gateway — a connected (or token-having) HermesGateway.
 *   limit/offset/order/archived/profile — list options; unknown order/archived values are
 *     rejected locally without a round-trip.
 *   fetchImpl — injectable for tests.
 *
 * Returns: {ok:true, data:{sessions, total, limit, offset, storage}} or the typed failure.
 */
export async function listSessionsRest(
  gateway,
  { limit, offset, order, archived, profile } = {},
  { fetchImpl } = {},
) {
  const ord = order == null || order === '' ? 'created' : String(order);
  if (!SESSION_ORDERS.has(ord))
    return {
      ok: false,
      error: {
        code: 'bad_request',
        message: `unknown order "${order}" (valid: ${[...SESSION_ORDERS].join(', ')})`,
      },
    };
  const arch = archived == null || archived === '' ? 'exclude' : String(archived);
  if (!SESSION_ARCHIVED.has(arch))
    return {
      ok: false,
      error: {
        code: 'bad_request',
        message: `unknown archived "${archived}" (valid: ${[...SESSION_ARCHIVED].join(', ')})`,
      },
    };
  const prof = restProfile(gateway, profile);
  const r = await gatewayRest(gateway, '/api/sessions', {
    query: {
      limit: clampInt(limit, 0, 100, 20),
      offset: clampInt(offset, 0, Number.MAX_SAFE_INTEGER, 0),
      order: ord,
      archived: arch,
      profile: prof,
    },
    fetchImpl,
  });
  if (!r.ok) return r;
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return {
    ok: true,
    data: {
      sessions: Array.isArray(data.sessions) ? data.sessions : [],
      total: Number(data.total) || 0,
      limit: Number(data.limit) || 0,
      offset: Number(data.offset) || 0,
      storage: data.storage && typeof data.storage === 'object' ? data.storage : {},
    },
  };
}

/**
 * Full-text session search: GET /api/sessions/search (FTS5 + title + id lanes, deduped by
 * compression lineage — the returned session_id is the lineage tip and is safe to open).
 * An empty query short-circuits to no hits without touching the network.
 *
 * Returns: {ok:true, data:{results}} or the typed failure.
 */
export async function searchSessionsRest(gateway, { q, limit, profile } = {}, { fetchImpl } = {}) {
  const query = q == null ? '' : String(q);
  if (!query.trim()) return { ok: true, data: { results: [] } };
  const prof = restProfile(gateway, profile);
  const r = await gatewayRest(gateway, '/api/sessions/search', {
    query: { q: query, limit: clampInt(limit, 1, 100, 20), profile: prof },
    fetchImpl,
  });
  if (!r.ok) return r;
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return { ok: true, data: { results: Array.isArray(data.results) ? data.results : [] } };
}

/**
 * One transcript page: GET /api/sessions/{id}/messages (ancestor-inclusive, display-projected).
 * Omitted limit = the backend's latest page of 500; order must be oldest|latest when given.
 *
 * Returns: {ok:true, data:{session_id, profile, messages, pagination}} or the typed failure.
 */
export async function sessionMessagesRest(
  gateway,
  sessionId,
  { limit, offset, order, profile } = {},
  { fetchImpl } = {},
) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid)
    return { ok: false, error: { code: 'bad_request', message: 'a session id is required' } };
  const ord = order == null || order === '' ? null : String(order);
  if (ord && !MESSAGE_ORDERS.has(ord))
    return {
      ok: false,
      error: {
        code: 'bad_request',
        message: `unknown order "${order}" (valid: ${[...MESSAGE_ORDERS].join(', ')})`,
      },
    };
  const lim =
    limit == null || !Number.isFinite(Number(limit)) ? null : clampInt(limit, 0, 500, 500);
  const prof = restProfile(gateway, profile);
  const r = await gatewayRest(gateway, `/api/sessions/${encodeURIComponent(sid)}/messages`, {
    query: {
      limit: lim,
      offset: offset == null ? null : clampInt(offset, 0, Number.MAX_SAFE_INTEGER, 0),
      order: ord,
      profile: prof,
    },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return {
    ok: true,
    data: {
      session_id: data.session_id ?? sid,
      profile: data.profile ?? prof,
      messages: Array.isArray(data.messages) ? data.messages : [],
      pagination: data.pagination && typeof data.pagination === 'object' ? data.pagination : null,
    },
  };
}

/**
 * The prompt-metadata jump list: GET /api/sessions/{id}/timeline (cursor-paged entries).
 *
 * Returns: {ok:true, data:{session_id, profile, entries, pagination}} or the typed failure.
 */
export async function sessionTimelineRest(
  gateway,
  sessionId,
  { limit, afterRowId, profile } = {},
  { fetchImpl } = {},
) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid)
    return { ok: false, error: { code: 'bad_request', message: 'a session id is required' } };
  const prof = restProfile(gateway, profile);
  const r = await gatewayRest(gateway, `/api/sessions/${encodeURIComponent(sid)}/timeline`, {
    query: {
      limit: clampInt(limit, 1, 500, 500),
      after_row_id: clampInt(afterRowId, 0, Number.MAX_SAFE_INTEGER, 0),
      profile: prof,
    },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return {
    ok: true,
    data: {
      session_id: data.session_id ?? sid,
      profile: data.profile ?? prof,
      entries: Array.isArray(data.entries) ? data.entries : [],
      pagination: data.pagination && typeof data.pagination === 'object' ? data.pagination : null,
    },
  };
}

/**
 * The one stored session row: GET /api/sessions/{id} — the detail/meta source for session.open
 * and the cold-session counter fallback for sessionUsage.
 *
 * Returns: {ok:true, data:<row object or null>} or the typed failure.
 */
export async function sessionDetailRest(gateway, sessionId, { profile } = {}, { fetchImpl } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid)
    return { ok: false, error: { code: 'bad_request', message: 'a session id is required' } };
  const r = await gatewayRest(gateway, `/api/sessions/${encodeURIComponent(sid)}`, {
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  return { ok: true, data: r.data && typeof r.data === 'object' ? r.data : null };
}

/**
 * Store-wide counters: GET /api/sessions/stats.
 *
 * Returns: {ok:true, data:{total, active_store, archived, messages, by_source}} or the failure.
 */
export async function sessionStatsRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/sessions/stats', {
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return r;
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return {
    ok: true,
    data: {
      total: Number(data.total) || 0,
      active_store: Number(data.active_store) || 0,
      archived: Number(data.archived) || 0,
      messages: Number(data.messages) || 0,
      by_source: data.by_source && typeof data.by_source === 'object' ? data.by_source : {},
    },
  };
}

/**
 * Usage analytics over a window: GET /api/analytics/usage (daily / by_model / by_task / totals).
 * `days` clamps into the backend's 1..365 window (default 30).
 */
export async function analyticsUsageRest(gateway, { days, profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/analytics/usage', {
    query: { days: clampInt(days, 1, 365, 30), profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  return r.ok ? { ok: true, data: r.data && typeof r.data === 'object' ? r.data : {} } : r;
}

/**
 * Per-model analytics over a window: GET /api/analytics/models (cards + totals.distinct_models).
 */
export async function analyticsModelsRest(gateway, { days, profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/analytics/models', {
    query: { days: clampInt(days, 1, 365, 30), profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  return r.ok ? { ok: true, data: r.data && typeof r.data === 'object' ? r.data : {} } : r;
}

// ── Usage normalization ───────────────────────────────────────────────────────────────────────
// Three dialects describe the same counters: the session.stats dict (long names, authority
// surface), the Usage contract (short names, legacy RPC + usage events) and a REST session row
// (stored cumulative counters + costs, for cold/agentless sessions). normalizeUsage folds all
// three into the panel's single shape so it never has to know which surface answered:
//   {tokens:{input,output,cacheRead?,total,calls}, context:{used?,max?,percent?,source?},
//    cost?:{estimated?,actual?}, latency?:{avgS?,tps?}, planGauge?}
// Absent figures are omitted, never fabricated as zeros (the Usage contract's own rule).

const numOr = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Extracts the raw figures from one dialect into a common field set. */
function usageFigures(src, kind) {
  const s = src && typeof src === 'object' ? src : {};
  const f = {};
  if (kind === 'stats') {
    // session.stats long names (gateway/session_usage.py::usage_stats).
    f.input = numOr(s.input_tokens) || numOr(s.prompt_tokens) || 0;
    f.output = numOr(s.output_tokens) || numOr(s.completion_tokens) || 0;
    f.cacheRead = numOr(s.cache_read_tokens);
    f.total = numOr(s.total_tokens) || 0;
    f.calls = numOr(s.api_calls) || 0;
    const used = numOr(s.last_prompt_tokens) || 0;
    const max = numOr(s.context_length) || 0;
    if (used > 0 && max > 0) {
      // Mirror tui_usage: clamped occupancy, computed percent, source defaulting.
      f.used = Math.min(used, max);
      f.max = max;
      f.percent = Math.max(0, Math.min(100, Math.round((f.used / f.max) * 100)));
      f.source = (typeof s.context_source === 'string' && s.context_source) || 'provider_usage';
    }
    f.avgS = numOr(s.avg_latency_s);
    f.tps = numOr(s.tokens_per_s);
    f.estimated = numOr(s.cost_usd);
    f.actual = null;
  } else if (kind === 'row') {
    // A REST session row: stored counters; total derived when the row lacks it.
    f.input = numOr(s.input_tokens);
    f.output = numOr(s.output_tokens);
    f.cacheRead = numOr(s.cache_read_tokens);
    f.total = numOr(s.total_tokens);
    if (f.total == null && f.input != null && f.output != null) f.total = f.input + f.output;
    f.calls = numOr(s.api_call_count);
    f.used = f.max = f.percent = null;
    f.source = null;
    f.avgS = numOr(s.avg_latency_s);
    f.tps = numOr(s.avg_tps);
    f.estimated = numOr(s.estimated_cost_usd);
    f.actual = numOr(s.actual_cost_usd);
  } else {
    // Usage contract short names (legacy session.usage + session.usage/message.complete events).
    f.input = numOr(s.input) || numOr(s.prompt) || 0;
    f.output = numOr(s.output) || numOr(s.completion) || 0;
    f.cacheRead = numOr(s.cache_read);
    f.total = numOr(s.total) || 0;
    f.calls = numOr(s.calls) || 0;
    f.used = numOr(s.context_used);
    f.max = numOr(s.context_max);
    f.percent = numOr(s.context_percent);
    f.source = typeof s.context_source === 'string' && s.context_source ? s.context_source : null;
    f.avgS = numOr(s.avg_latency_s);
    f.tps = numOr(s.avg_tps);
    f.estimated = numOr(s.cost_usd);
    f.actual = null;
  }
  return f;
}

/** Folds one dialect's figures into the panel's normalized usage object. */
function normalizeUsage(src, kind) {
  const f = usageFigures(src, kind);
  const tokens = {
    input: f.input ?? 0,
    output: f.output ?? 0,
    total: f.total ?? 0,
    calls: f.calls ?? 0,
  };
  if (f.cacheRead != null) tokens.cacheRead = f.cacheRead;
  const context = {};
  if (f.used != null) context.used = f.used;
  if (f.max != null) context.max = f.max;
  if (f.percent != null) context.percent = f.percent;
  if (f.source) context.source = f.source;
  const out = { tokens, context };
  const cost = {};
  if (f.estimated != null) cost.estimated = f.estimated;
  if (f.actual != null) cost.actual = f.actual;
  if (Object.keys(cost).length) out.cost = cost;
  const latency = {};
  if (f.avgS != null) latency.avgS = f.avgS;
  if (f.tps != null) latency.tps = f.tps;
  if (Object.keys(latency).length) out.latency = latency;
  const gauge =
    src && typeof src === 'object' && src.plan_gauge && typeof src.plan_gauge === 'object'
      ? src.plan_gauge
      : null;
  if (gauge) out.planGauge = gauge;
  return out;
}

/** True when a live read answered with nothing but zeros — the session never ran a turn here. */
function isColdUsage(src, kind) {
  const f = usageFigures(src, kind);
  return !(f.input || f.output || f.cacheRead || f.total || f.calls);
}

/**
 * One session's usage, normalized — surface-aware, with a stored-row fallback.
 *
 * Authority connections read session.stats (which resolves the listed id itself); legacy ones
 * resume (omit_messages) and read session.usage with the runtime id. A cold/agentless session
 * (zeros) — or a surface that refuses the RPC, e.g. -32601 — falls back to the REST detail
 * row's cumulative counters and costs. Never throws.
 *
 * Args:
 *   gateway — a connected HermesGateway.
 *   sessionId — the listed/stored session id.
 *   profile/fetchImpl — injectables.
 *
 * Returns: {ok:true, usage:<normalized>} or {ok:false, error:{code,message}} (not_found when
 * the session is gone everywhere).
 */
export async function sessionUsage(gateway, sessionId, { profile } = {}, { fetchImpl } = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid)
    return { ok: false, error: { code: 'bad_request', message: 'a session id is required' } };
  const prof = restProfile(gateway, profile);
  const rpcProfile = prof ? { profile: prof } : {};
  let primary = null; // {src, kind} when a live read answered
  if (gateway.sessionAuthority) {
    const stats = await gateway
      .send('session.stats', { session_id: sid, ...rpcProfile })
      .catch(() => null);
    if (stats && typeof stats === 'object') primary = { src: stats, kind: 'stats' };
  } else {
    let runtimeId = sid;
    try {
      const resumed = await gateway.send('session.resume', {
        session_id: sid,
        omit_messages: true,
        ...rpcProfile,
      });
      runtimeId = resumed?.session_id || sid;
    } catch {
      runtimeId = null; // stale/deleted or refused — fall through to the stored row
    }
    if (runtimeId) {
      const usage = await gateway
        .send('session.usage', { session_id: runtimeId, ...rpcProfile })
        .catch(() => null);
      if (usage && typeof usage === 'object') primary = { src: usage, kind: 'usage' };
    }
  }
  if (primary && !isColdUsage(primary.src, primary.kind))
    return { ok: true, usage: normalizeUsage(primary.src, primary.kind) };
  // Cold/agentless or refused: the stored row carries the cumulative counters.
  const row = await sessionDetailRest(gateway, sid, { profile: prof }, { fetchImpl });
  if (row.ok) {
    const data = row.data && typeof row.data === 'object' ? row.data : null;
    if (data) return { ok: true, usage: normalizeUsage(data, 'row') };
    return {
      ok: true,
      usage: primary ? normalizeUsage(primary.src, primary.kind) : normalizeUsage(null, 'row'),
    };
  }
  // The row could not be read: a live answer still stands, else surface the typed row error.
  if (primary) return { ok: true, usage: normalizeUsage(primary.src, primary.kind) };
  return sessionScoped(row);
}

/**
 * Normalizes a resume snapshot's open_requests (the gateway replays unanswered server requests
 * on resume/reconnect, "as if they had just arrived") into the panel's frame shape:
 * [{id, method, params}]. Entries that are not objects carrying an id and a method are dropped —
 * the replay is best-effort and a malformed entry must not poison the restore.
 */
function normalizeOpenRequests(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const e of entries) {
    if (!e || typeof e !== 'object' || e.id == null || typeof e.method !== 'string') continue;
    out.push({
      id: e.id,
      method: e.method,
      params: e.params && typeof e.params === 'object' ? e.params : {},
    });
  }
  return out;
}

/**
 * Best-effort live status for an opened thread: resume (which also reports running/todo_state),
 * then session.stats on the authority surface and the process/subagent lists the separate
 * session.activity call used to fetch. Any resume failure degrades the whole block to null —
 * the thread still opens from REST; there is just no live status.
 *
 * The resume snapshot's pending prompts ride through too (G5/B1, additive keys): `openRequests`
 * are re-delivered by the panel as server-request frames, `pendingApproval` renders an approval
 * card (answered through approval.respond), and `status` seeds the connection strip.
 */
async function sessionLive(gateway, sessionId, { profile } = {}) {
  const prof = typeof profile === 'string' && profile ? profile : null;
  const rpcProfile = prof ? { profile: prof } : {};
  let reply;
  try {
    reply = await gateway.send('session.resume', {
      session_id: sessionId,
      omit_messages: true,
      ...rpcProfile,
    });
  } catch {
    return null;
  }
  const runtimeId = reply?.session_id || sessionId;
  const live = {
    running: Boolean(reply?.running),
    todoState: reply?.todo_state ?? null,
    openRequests: normalizeOpenRequests(reply?.open_requests),
    pendingApproval: reply?.pending_approval ?? null,
    status: reply?.status ?? null,
  };
  if (gateway.sessionAuthority) {
    const stats = await gateway
      .send('session.stats', { session_id: runtimeId, ...rpcProfile })
      .catch(() => null);
    if (stats && typeof stats === 'object') live.usage = normalizeUsage(stats, 'stats');
  }
  const [procs, subs] = await Promise.all([
    gateway.send('process.list', { session_id: runtimeId, ...rpcProfile }).catch(() => null),
    gateway.send('subagent.list', { session_id: runtimeId, ...rpcProfile }).catch(() => null),
  ]);
  live.processes = (procs && procs.processes) || [];
  live.subagents = (subs && subs.subagents) || [];
  return live;
}

/**
 * Open a stored thread in one round-trip: the REST detail row (meta), the latest transcript
 * page, and best-effort live status. Replaces the old open-thread CLI export plus a separate
 * session.activity call. A 404 on the row is the stale-session signal (not_found).
 *
 * Returns: {ok:true, data:{sessionId, meta, messages, pagination, live}} or the typed failure.
 */
export async function gatewaySessionOpen(
  gateway,
  { sessionId, profile, limit } = {},
  { fetchImpl } = {},
) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid)
    return { ok: false, error: { code: 'bad_request', message: 'a session id is required' } };
  const prof = restProfile(gateway, profile);
  const [meta, msgs] = await Promise.all([
    sessionDetailRest(gateway, sid, { profile: prof }, { fetchImpl }),
    sessionMessagesRest(gateway, sid, { limit, order: 'latest', profile: prof }, { fetchImpl }),
  ]);
  if (!meta.ok) return sessionScoped(meta);
  if (!msgs.ok) return sessionScoped(msgs);
  const live = await sessionLive(gateway, sid, { profile: prof });
  return {
    ok: true,
    data: {
      sessionId: sid,
      meta: meta.data,
      messages: msgs.data.messages,
      pagination: msgs.data.pagination,
      live,
    },
  };
}

/**
 * A transcript page over REST (no resume needed — works for dead sessions), plus an optional
 * timeline jump-list page. Order defaults to 'latest' (the canonical open-transcript call);
 * a failed timeline degrades to no jump list rather than failing the transcript.
 *
 * Returns: {ok:true, data:{sessionId, profile, messages, pagination, timeline?}} or the failure.
 */
export async function gatewaySessionTranscript(
  gateway,
  { sessionId, limit, offset, order, profile, timeline, timelineLimit, afterRowId } = {},
  { fetchImpl } = {},
) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid)
    return { ok: false, error: { code: 'bad_request', message: 'a session id is required' } };
  const prof = restProfile(gateway, profile);
  const msgs = await sessionMessagesRest(
    gateway,
    sid,
    { limit, offset, order: order ?? 'latest', profile: prof },
    { fetchImpl },
  );
  if (!msgs.ok) return sessionScoped(msgs);
  const data = {
    sessionId: sid,
    profile: msgs.data.profile ?? prof,
    messages: msgs.data.messages,
    pagination: msgs.data.pagination,
  };
  if (timeline) {
    const tl = await sessionTimelineRest(
      gateway,
      sid,
      { limit: timelineLimit, afterRowId, profile: prof },
      { fetchImpl },
    );
    if (tl.ok) data.timeline = { entries: tl.data.entries, pagination: tl.data.pagination };
  }
  return { ok: true, data };
}

/** A message's content as text: a plain string, or an array of parts whose .text is shown. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).join('');
  return '';
}

/**
 * Export one session. REST first (GET /api/sessions/{id}/export streams {…row, messages}); when
 * the served store cannot answer (404), the token is refused, or the server is unreachable, the
 * CLI's exportSessionAnywhere takes over — it scans every profile store, covering an id that
 * lives in another profile. Both paths normalize to the CLI's parseExport shape
 * ({session, messages:[{role,text,at}]}) so the panel renders one contract.
 *
 * Returns: {ok:true, data:{session, messages}} or the typed failure.
 */
export async function gatewaySessionExport(
  gateway,
  { sessionId, profile } = {},
  { fetchImpl, env, runImpl } = {},
) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid)
    return { ok: false, error: { code: 'bad_request', message: 'a session id is required' } };
  const prof = restProfile(gateway, profile);
  const r = await gatewayRest(gateway, `/api/sessions/${encodeURIComponent(sid)}/export`, {
    query: { profile: prof },
    fetchImpl,
  });
  if (r.ok && r.data && typeof r.data === 'object') {
    const row = r.data;
    const messages = Array.isArray(row.messages) ? row.messages : [];
    return {
      ok: true,
      data: {
        session: {
          id: row.id ?? null,
          title: row.title ?? null,
          model: row.model ?? null,
          source: row.source ?? null,
          profile: row.profile ?? row.profile_name ?? prof,
          startedAt: row.started_at ?? null,
          lastActiveAt: row.last_activity_at ?? null,
          messageCount: row.message_count ?? null,
          toolCallCount: row.tool_call_count ?? null,
          inputTokens: row.input_tokens ?? null,
          outputTokens: row.output_tokens ?? null,
          estimatedCostUsd: row.estimated_cost_usd ?? null,
        },
        messages: messages.map((msg) => ({
          role: msg?.role ?? null,
          text: contentText(msg?.content),
          at: msg?.timestamp ?? null,
        })),
      },
    };
  }
  const restFailed = !r.ok
    ? r.error
    : { code: 'rest_unreachable', message: 'the export endpoint answered an unexpected body' };
  // A corrupt/busy store is a typed state worth surfacing as-is; anything else falls back to CLI.
  if (restFailed.code === 'rest_corrupt' || restFailed.code === 'rest_unavailable') return r;
  try {
    const cli = await exportSessionAnywhere(sid, {
      profile: prof ?? undefined,
      env,
      run: runImpl,
    });
    return { ok: true, data: { session: cli.session ?? null, messages: cli.messages ?? [] } };
  } catch (e) {
    return {
      ok: false,
      error: { code: e?.code || 'hermes_failed', message: e?.message || String(e) },
    };
  }
}

/**
 * The usage card's data: REST /api/analytics/usage + /api/analytics/models in one shot.
 * Either body failing fails the whole composite with its typed error.
 *
 * Returns: {ok:true, data:{usage, models, days}} or the typed failure.
 */
export async function gatewayUsageOverview(gateway, { days, profile } = {}, { fetchImpl } = {}) {
  const prof = restProfile(gateway, profile);
  const d = clampInt(days, 1, 365, 30);
  const [usage, models] = await Promise.all([
    analyticsUsageRest(gateway, { days: d, profile: prof }, { fetchImpl }),
    analyticsModelsRest(gateway, { days: d, profile: prof }, { fetchImpl }),
  ]);
  if (!usage.ok) return usage;
  if (!models.ok) return models;
  return { ok: true, data: { usage: usage.data, models: models.data, days: d } };
}

// ── Cron jobs (REST-first) ─────────────────────────────────────────────────────────────────────
// `hermes serve` also serves the cron dashboard's REST family on the same origin as the WS
// gateway (hermes_cli/web_routers/cron.py): the job list — a RAW array of job records — per-job
// run history, create/update, the pause/resume/trigger/cancel verbs plus DELETE, the blueprint
// catalog and its instantiate route, and delivery targets. Every wrapper rides gatewayRest (same
// token header, rotate-once retry, time-box, typed errors, never throws) and normalizes to the
// panel's contract shapes. Writes ride the same core with a method + JSON body.
//
// The gateway broadcasts cron.changed (tui_gateway/change_watcher.py) whenever cron/jobs.json
// moves; _onMessage forwards every event type untouched, so the panel refetches through
// cron.list on its own — no sidecar plumbing needed for the event itself.

/** Cron action verbs cron.action accepts; anything else is a local bad_request, never sent. */
const CRON_ACTIONS = new Set(['pause', 'resume', 'trigger', 'cancel', 'delete']);
/**
 * Fields the create body accepts — exactly web_models.py's CronJobCreate. The panel's job
 * records carry derived/runtime keys (state, enabled, next_run_at, last_run_at, profile, ...);
 * they are dropped here so a save can never smuggle server-owned state back in.
 * Exported for the LAN edge (lan.mjs), which normalizes mobile writes through the same whitelist.
 */
export const CRON_CREATE_FIELDS = [
  'prompt',
  'schedule',
  'name',
  'deliver',
  'repeat',
  'skills',
  'model',
  'provider',
  'base_url',
  'script',
  'context_from',
  'enabled_toolsets',
  'workdir',
  'no_agent',
  'timezone',
  'grace_minutes',
  'catch_up',
  'paused',
  'paused_reason',
];
/**
 * Fields the update body's `updates` dict accepts — the dashboard's own update surface
 * (CronJobUpdate + _normalize_dashboard_cron_updates). Lifecycle keys (paused/enabled/state)
 * go through the pause/resume verbs, `id` is immutable (cron/jobs.py _IMMUTABLE_JOB_FIELDS),
 * and derived/runtime keys are dropped like on create. Exported for the LAN edge (lan.mjs).
 */
export const CRON_UPDATE_FIELDS = [
  'name',
  'prompt',
  'schedule',
  'deliver',
  'failure_deliver',
  'repeat',
  'skills',
  'model',
  'provider',
  'base_url',
  'script',
  'context_from',
  'enabled_toolsets',
  'workdir',
  'no_agent',
  'monitor_script',
  'monitor_url',
  'interpreter',
  'reasoning_effort',
  'timezone',
  'grace_minutes',
  'catch_up',
];

/**
 * trigger/fire run the job SYNCHRONOUSLY server-side (the dashboard's trigger route fires the
 * job in a threadpool and answers when the run ends), so they get the chat turn's budget
 * instead of the 5s read default. An abort stops the WAIT, not the run — cron.changed and the
 * runs list remain the source of truth for what happened.
 */
const CRON_FIRE_TIMEOUT_MS = 120_000;

/** The stored job record from a write response, or null when the body is not an object. */
function cronJobRecord(data) {
  return data && typeof data === 'object' ? data : null;
}

/** Keeps only the whitelisted fields a job object actually carries (undefined drops out).
 * Exported for the LAN edge (lan.mjs), which gives mobile writes the same normalization. */
export function pickCronFields(job, fields) {
  const out = {};
  for (const k of fields) if (job[k] !== undefined) out[k] = job[k];
  return out;
}

/**
 * List the cron jobs: GET /api/cron/jobs — a RAW array of job records (the route's default
 * profile=all aggregates every profile, deduped by id). The panel's contract wraps it.
 *
 * Returns: {ok:true, data:{jobs}} or the typed failure.
 */
export async function listCronJobsRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/cron/jobs', {
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return r;
  // The live route answers a bare array; tolerate an object-wrapped body too.
  const jobs = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.jobs) ? r.data.jobs : [];
  return { ok: true, data: { jobs } };
}

/**
 * One job's run history: GET /api/cron/jobs/{id}/runs — agent sessions plus script-only fires,
 * newest first. The server clamps limit into 1..100 (default 20); the same clamp rides here.
 *
 * Returns: {ok:true, data:{runs}} or the typed failure (not_found for a stale job id).
 */
export async function cronJobRunsRest(gateway, jobId, { limit, profile } = {}, { fetchImpl } = {}) {
  const jid = typeof jobId === 'string' ? jobId.trim() : '';
  if (!jid) return { ok: false, error: { code: 'bad_request', message: 'a job id is required' } };
  const r = await gatewayRest(gateway, `/api/cron/jobs/${encodeURIComponent(jid)}/runs`, {
    query: { limit: clampInt(limit, 1, 100, 20), profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return { ok: true, data: { runs: Array.isArray(data.runs) ? data.runs : [] } };
}

/**
 * Create or update a cron job: POST /api/cron/jobs when the job carries no id, PUT
 * /api/cron/jobs/{id} with an `updates` dict when it does. Only whitelisted fields ride —
 * derived/runtime keys on the panel's record are dropped, and an update with nothing
 * editable is a local bad_request instead of a no-op write.
 *
 * Returns: {ok:true, data:{job}} — the stored record the backend answered — or the typed
 * failure (not_found when an update names a deleted job).
 */
export async function saveCronJobRest(gateway, { job, profile } = {}, { fetchImpl } = {}) {
  if (!job || typeof job !== 'object' || Array.isArray(job))
    return { ok: false, error: { code: 'bad_request', message: 'a job object is required' } };
  const prof = restProfile(gateway, profile);
  const jid = typeof job.id === 'string' ? job.id.trim() : '';
  if (jid) {
    const updates = pickCronFields(job, CRON_UPDATE_FIELDS);
    if (!Object.keys(updates).length)
      return {
        ok: false,
        error: { code: 'bad_request', message: 'the job carries no editable field to update' },
      };
    const r = await gatewayRest(gateway, `/api/cron/jobs/${encodeURIComponent(jid)}`, {
      method: 'PUT',
      body: { updates },
      query: { profile: prof },
      fetchImpl,
    });
    if (!r.ok) return sessionScoped(r);
    return { ok: true, data: { job: cronJobRecord(r.data) } };
  }
  const r = await gatewayRest(gateway, '/api/cron/jobs', {
    method: 'POST',
    body: pickCronFields(job, CRON_CREATE_FIELDS),
    query: { profile: prof },
    fetchImpl,
  });
  if (!r.ok) return r;
  return { ok: true, data: { job: cronJobRecord(r.data) } };
}

/**
 * Run one lifecycle verb on a job: pause/resume/trigger/cancel are POSTs on the job's route,
 * delete is the DELETE on the job itself. trigger doubles as the panel's fire (the dashboard's
 * only session-token run-now surface; POST /api/cron/fire is the NAS JWT webhook, and the
 * gateway api_server's /api/jobs/{id}/run lives on another origin behind API_SERVER_KEY).
 *
 * Returns: {ok:true, data:{ok:true}} on any verb — the panel refetches through cron.list (the
 * gateway broadcasts cron.changed) — or the typed failure (rest_conflict when a trigger finds
 * the job already running or claimed by another scheduler).
 */
export async function cronJobActionRest(
  gateway,
  jobId,
  verb,
  { profile } = {},
  { fetchImpl } = {},
) {
  const jid = typeof jobId === 'string' ? jobId.trim() : '';
  if (!jid) return { ok: false, error: { code: 'bad_request', message: 'a job id is required' } };
  const v = verb == null ? '' : String(verb);
  if (!CRON_ACTIONS.has(v))
    return {
      ok: false,
      error: {
        code: 'bad_request',
        message: `unknown cron action "${verb}" (valid: ${[...CRON_ACTIONS].join(', ')})`,
      },
    };
  const base = `/api/cron/jobs/${encodeURIComponent(jid)}`;
  const opts = { query: { profile: restProfile(gateway, profile) }, fetchImpl };
  let r;
  if (v === 'delete') r = await gatewayRest(gateway, base, { method: 'DELETE', ...opts });
  else {
    if (v === 'trigger') opts.timeoutMs = CRON_FIRE_TIMEOUT_MS;
    r = await gatewayRest(gateway, `${base}/${v}`, { method: 'POST', ...opts });
  }
  if (!r.ok) return sessionScoped(r);
  return { ok: true, data: { ok: true } };
}

/**
 * Fire a job now: the dashboard's trigger route (POST /api/cron/jobs/{id}/trigger), the same
 * surface cron.action's trigger verb uses, with the synchronous-run timeout budget.
 *
 * Returns: {ok:true, data:{ok:true}} or the typed failure (rest_conflict on a lost claim).
 */
export async function cronFireRest(gateway, jobId, { profile } = {}, { fetchImpl } = {}) {
  const jid = typeof jobId === 'string' ? jobId.trim() : '';
  if (!jid) return { ok: false, error: { code: 'bad_request', message: 'a job id is required' } };
  const r = await gatewayRest(gateway, `/api/cron/jobs/${encodeURIComponent(jid)}/trigger`, {
    method: 'POST',
    query: { profile: restProfile(gateway, profile) },
    timeoutMs: CRON_FIRE_TIMEOUT_MS,
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  return { ok: true, data: { ok: true } };
}

/**
 * The blueprint catalog: GET /api/cron/blueprints — form schemas (key, title, description,
 * category, tags, fields, ...) for built-in and plugin automations.
 *
 * Returns: {ok:true, data:{blueprints}} or the typed failure.
 */
export async function listCronBlueprintsRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/cron/blueprints', {
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return r;
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return {
    ok: true,
    data: { blueprints: Array.isArray(data.blueprints) ? data.blueprints : [] },
  };
}

/**
 * Fill a blueprint's slots and create its job: POST /api/cron/blueprints/instantiate with
 * {blueprint: key, values: {...overrides}} (web_models.py AutomationBlueprintInstantiate).
 * `key` names the blueprint and `profile` picks the scope; every other param is a slot value.
 *
 * Returns: {ok:true, data:{job}} — the created record — or the typed failure (bad_request on
 * a fill error, not_found on an unknown key).
 */
export async function instantiateCronBlueprintRest(gateway, params, { fetchImpl } = {}) {
  const { key, profile, ...values } = params ?? {};
  const bp = typeof key === 'string' ? key.trim() : '';
  if (!bp)
    return {
      ok: false,
      error: { code: 'bad_request', message: 'a blueprint key is required' },
    };
  const r = await gatewayRest(gateway, '/api/cron/blueprints/instantiate', {
    method: 'POST',
    body: { blueprint: bp, values },
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return r;
  return { ok: true, data: { job: cronJobRecord(r.data) } };
}

/**
 * Delivery targets for the cron dropdown: GET /api/cron/delivery-targets — the implicit
 * `local` target plus the configured gateway platforms (home_target_set says whether the
 * platform has a cron home channel).
 *
 * Returns: {ok:true, data:{targets}} or the typed failure.
 */
export async function cronDeliveryTargetsRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/cron/delivery-targets', {
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return r;
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return { ok: true, data: { targets: Array.isArray(data.targets) ? data.targets : [] } };
}

// ── MCP servers (REST-first) ─────────────────────────────────────────────────────────────────────
// `hermes serve` also serves the MCP dashboard's REST family on the same origin as the WS gateway
// (hermes_cli/web_routers/mcp.py): the server list (rich summaries), the enable toggle, the
// connection test (probe) and delete. Every wrapper rides gatewayRest (same token header,
// rotate-once retry, time-box, typed errors, never throws) and normalizes to the panel's contract
// shapes. Writes ride the same core with a method + JSON body.
//
// Unlike cron there is NO gateway broadcast event for MCP changes — the panel refetches through
// mcp.list after a successful write, so no sidecar plumbing is needed for the event itself.

/**
 * Request budget for mcp.test: the server-side probe connects with a 30 s timeout
 * (hermes_cli/mcp_config.py), so the 5 s REST default would kill healthy-but-slow probes. Same
 * precedent as cron.fire's synchronous budget — an abort stops the WAIT, not the probe.
 */
const MCP_TEST_TIMEOUT_MS = 60_000;

/** The server name a write path targets: trimmed string, or '' when absent (local bad_request). */
function mcpServerName(name) {
  return typeof name === 'string' ? name.trim() : '';
}

/**
 * Normalizes one list summary (web_server_mcp.py _mcp_server_summary): the name is kept as-is
 * (nameless rows are dropped), `enabled` is coerced to Boolean, `tools` stays array|null (null =
 * all tools), and every other key passes through. Env values arrive redacted server-side — never
 * re-fetch raw env.
 */
function mcpServerRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const name = typeof row.name === 'string' ? row.name : '';
  if (!name.trim()) return null;
  return {
    ...row,
    enabled: Boolean(row.enabled),
    tools: Array.isArray(row.tools) ? row.tools : null,
  };
}

/**
 * List the MCP servers: GET /api/mcp/servers — rich summaries (transport, url, command, args,
 * redacted env, auth, enabled, tool selection, config/plugin source) sorted by name.
 *
 * Returns: {ok:true, data:{servers}} or the typed failure.
 */
export async function mcpServersRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/mcp/servers', {
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return r;
  // The live route answers {servers:[...]}; tolerate a bare-array body too.
  const rows = Array.isArray(r.data)
    ? r.data
    : Array.isArray(r.data?.servers)
      ? r.data.servers
      : [];
  return { ok: true, data: { servers: rows.map(mcpServerRow).filter(Boolean) } };
}

/**
 * Enable/disable one server: PUT /api/mcp/servers/{name}/enabled with the {enabled} body
 * (web_models.py MCPEnabledToggle; the profile rides the query — the route reads
 * `body.profile or profile`). The write lands in config.yaml and takes effect on the next
 * session/gateway.
 *
 * Returns: {ok:true, data:{name, enabled}} — the route's own echo — or the typed failure
 * (not_found for a stale name so the panel can treat it as a removed row, rest_conflict for a
 * plugin-provided server, carrying the route's detail text).
 */
export async function mcpSetEnabledRest(
  gateway,
  name,
  enabled,
  { profile } = {},
  { fetchImpl } = {},
) {
  const nm = mcpServerName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a server name is required' } };
  const r = await gatewayRest(gateway, `/api/mcp/servers/${encodeURIComponent(nm)}/enabled`, {
    method: 'PUT',
    body: { enabled: Boolean(enabled) },
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return {
    ok: true,
    data: { name: data.name ?? nm, enabled: Boolean(data.enabled ?? enabled) },
  };
}

/**
 * Test one server's connection: POST /api/mcp/servers/{name}/test — connect, list tools,
 * disconnect. An HTTP-200 {ok:false, error, tools:[]} body is a probe RESULT, not a transport
 * failure, and rides through as data: the panel renders the server's error text itself.
 *
 * Returns: {ok:true, data:{probe:{ok, error?, tools, prompts?, resources?}}} or the typed
 * failure (not_found for a stale name — plugin-provided servers 404 here too, they are not in
 * the config map the probe reads).
 */
export async function mcpTestRest(gateway, name, { profile, timeoutMs } = {}, { fetchImpl } = {}) {
  const nm = mcpServerName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a server name is required' } };
  const r = await gatewayRest(gateway, `/api/mcp/servers/${encodeURIComponent(nm)}/test`, {
    method: 'POST',
    query: { profile: restProfile(gateway, profile) },
    timeoutMs: clampInt(timeoutMs, 1, 600_000, MCP_TEST_TIMEOUT_MS),
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  const probe = { ok: Boolean(data.ok) };
  if (!probe.ok) {
    const err = typeof data.error === 'string' ? data.error.trim() : '';
    if (err) probe.error = err;
  }
  probe.tools = Array.isArray(data.tools) ? data.tools : [];
  if (typeof data.prompts === 'number') probe.prompts = data.prompts;
  if (typeof data.resources === 'number') probe.resources = data.resources;
  return { ok: true, data: { probe } };
}

/**
 * Delete one server: DELETE /api/mcp/servers/{name} — removes the config entry.
 *
 * Returns: {ok:true, data:{name}} or the typed failure (not_found for a stale name, rest_conflict
 * for a plugin-provided server, carrying the route's detail text).
 */
export async function mcpRemoveRest(gateway, name, { profile } = {}, { fetchImpl } = {}) {
  const nm = mcpServerName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a server name is required' } };
  const r = await gatewayRest(gateway, `/api/mcp/servers/${encodeURIComponent(nm)}`, {
    method: 'DELETE',
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  return { ok: true, data: { name: nm } };
}

// ── Skills management (REST-first) ─────────────────────────────────────────────────────────────
// `hermes serve` also serves the skills REST family on the same origin as the WS gateway
// (hermes_cli/web_routers/skills.py): the rich list (GET /api/skills answers a BARE array of
// rows, not {skills:[…]} like the MCP family), the enable/disable toggle and the lock write.
// Every wrapper rides gatewayRest (same token header, rotate-once retry, time-box, typed
// errors, never throws) and normalizes to the panel's contract shapes. Unlike MCP the skill
// name rides the BODY on writes (SkillToggle/SkillLock, web_models.py:501-509) — the route
// paths carry no name at all. All three ride the default REST_TIMEOUT_MS: the list is ~70 ms
// live and both writes are local file writes, so there is no probe-style extended tier.
//
// Unlike cron there is NO gateway broadcast event for skill changes — the panel refetches
// through skills.list after a successful write, so no sidecar plumbing is needed for the
// event itself.

/** The skill name a write path targets: trimmed string, or '' when absent (local bad_request). */
function skillName(name) {
  return typeof name === 'string' ? name.trim() : '';
}

/**
 * Normalizes one list row (skills.py:343-378 shape): nameless rows are dropped, `enabled` and
 * `locked` are coerced to Boolean, `usage` becomes a finite int >= 0 (junk → 0) and
 * category/description/provenance pass through — every other key spreads through.
 */
function skillRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const name = typeof row.name === 'string' ? row.name : '';
  if (!name.trim()) return null;
  let usage = Number(row.usage);
  if (!Number.isFinite(usage)) usage = 0;
  return {
    ...row,
    enabled: Boolean(row.enabled),
    locked: Boolean(row.locked),
    usage: Math.max(0, Math.trunc(usage)),
  };
}

/**
 * List the skills: GET /api/skills — rich rows (name, description, category|null, enabled,
 * locked, usage, provenance). The route answers a BARE array (skills.py:376) and does NOT
 * sort (sort_skills exists but get_skills never calls it), so this wrapper sorts by
 * (category||'', name) for a stable display order. A bare-array body is the live shape; an
 * object-wrapped {skills:[…]} body is tolerated for forward-compat. Rows without a name are
 * dropped.
 *
 * Returns: {ok:true, data:{skills}} or the typed failure (not_found for an unknown profile).
 */
export async function skillsListRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/skills', {
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const rows = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.skills) ? r.data.skills : [];
  const skills = rows.map(skillRow).filter(Boolean);
  skills.sort((a, b) => {
    const ac = a.category || '';
    const bc = b.category || '';
    if (ac !== bc) return ac < bc ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return { ok: true, data: { skills } };
}

/**
 * Enable/disable one skill: PUT /api/skills/toggle with the {name, enabled} body
 * (web_models.py SkillToggle — the name rides the BODY, unlike MCP's path param; the profile
 * rides the query — the route reads `body.profile or profile`). The write lands in config.yaml
 * `skills.disabled` and takes effect on the next session.
 *
 * Returns: {ok:true, data:{name, enabled}} — the route's own echo (:431). NOTE: the route does
 * NOT 404 an unknown skill (it writes the disabled-set regardless, :422-430), and essential
 * skills (hermes-agent) are silently dropped from the persisted set (skills_config.py:43-52) —
 * the echo is the request, the refetch is the truth; no special casing here. 404 (unknown
 * profile) → not_found via sessionScoped. 422 → bad_request passthrough. 500 on a config-write
 * failure → rest_unreachable.
 */
export async function skillsSetEnabledRest(
  gateway,
  name,
  enabled,
  { profile } = {},
  { fetchImpl } = {},
) {
  const nm = skillName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a skill name is required' } };
  const r = await gatewayRest(gateway, '/api/skills/toggle', {
    method: 'PUT',
    body: { name: nm, enabled: Boolean(enabled) },
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return {
    ok: true,
    data: { name: data.name ?? nm, enabled: Boolean(data.enabled ?? enabled) },
  };
}

/**
 * Lock/unlock one skill against AGENT edits: PUT /api/skills/lock with the {name, locked}
 * body (web_models.py SkillLock; same profile handling). Lock stops the autonomous passes
 * (background review, curator) from changing the skill's content — the user's own edits stay
 * allowed. The user may still edit.
 *
 * Returns: {ok:true, data:{name, locked}} from the route's echo (:413), or the typed failure:
 * unlike toggle this route DOES 404 an unknown skill (Skill '<name>' not found., :404-406) →
 * not_found via sessionScoped so the panel treats it as a stale row; 500 when .usage.json is
 * unwritable (:408-412) → rest_unreachable carrying the route's detail.
 */
export async function skillsSetLockedRest(
  gateway,
  name,
  locked,
  { profile } = {},
  { fetchImpl } = {},
) {
  const nm = skillName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a skill name is required' } };
  const r = await gatewayRest(gateway, '/api/skills/lock', {
    method: 'PUT',
    body: { name: nm, locked: Boolean(locked) },
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return {
    ok: true,
    data: { name: data.name ?? nm, locked: Boolean(data.locked ?? locked) },
  };
}

// ── Provider API keys (REST-first) ─────────────────────────────────────────────────────────────
// `hermes serve` also serves the provider-credential family on the same origin as the WS
// gateway (hermes_cli/web_routers/config_env.py): GET /api/env answers an OBJECT MAP keyed by
// env-var name (rows carry no name — the wrapper attaches it from the key), PUT /api/env saves
// ONE key (single-key merge into .env plus mirror reconciliation — web_models.py EnvVarUpdate),
// DELETE /api/env removes a key and every mirror of it, and POST /api/providers/validate
// live-probes a candidate key before it is saved. Every wrapper rides gatewayRest (same token
// header, rotate-once retry, time-box, typed errors, never throws) and normalizes to the
// panel's contract shapes. Unlike cron/skills/mcp there is NO gateway broadcast event for key
// changes — the panel refetches through env.list after a successful write. Saves are IMMEDIATE
// (the credential pool re-loads inside the gateway on save, credential_lifecycle.py:166-181),
// so the "takes effect on the next session" caveat does NOT apply to this family.
//
// SECURITY is the design crux of this family:
// - Full values never leave the gateway process: the server redacts before the value can ride
//   a list (the «redacted:head4...tail4» sentinel or null, _common.py:154-159), and envRow
//   runs redacted_value through a FAIL-CLOSED allowlist — anything that is not one of the
//   server's own redaction shapes becomes null, so a full value can never reach the panel DOM.
// - Display-mask placeholders are refused LOCALLY with zero fetches on both write paths
//   (isRedactedPreview mirrors is_redacted_credential_preview, _common.py:168-176): a masked
//   preview must never overwrite a real key, and the refusal must not touch the wire.
// - No key material rides logs or error objects: the sidekick env.* branches never log
//   m.params, 422 detail is NEVER surfaced by the write composites (a pydantic
//   RequestValidationError can echo the submitted input), and env.validateKey surfaces NO
//   server detail at all because its request body carries the value.
// - POST /api/env/reveal is deliberately NOT wired anywhere: it returns the FULL value
//   (config_env.py:1098-1122), and full values never exist outside the gateway process here.

/**
 * Request budget for env.validateKey: the server-side probe spends up to ~16 s (a 10 s key
 * probe, config_env.py:1067, plus two 8 s base-url candidates, :946-949), so the 5 s REST
 * default would kill healthy-but-slow verifications. Same one-extended-tier precedent as
 * MCP_TEST_TIMEOUT_MS — half of MCP's, because this probe is half of MCP's budget. An abort
 * stops the WAIT, not the server-side probe.
 */
const ENV_VALIDATE_TIMEOUT_MS = 20_000;

/** The server's display-sentinel prefix: «redacted:head4...tail4» (_common.py:154-159). */
const REDACTED_PREVIEW_PREFIX = '\u00abredacted';

/**
 * Legacy bare-mask shape (pre-sentinel pages, older Desktop builds): head4 + '...' + tail4
 * (_common.py:165). Anchored, so it is a fullmatch like the server's re.fullmatch.
 */
const LEGACY_MASK_RE = /^.{4}\.\.\..{4}$/;

/**
 * True when `value` looks like a display mask rather than a real secret — a line-for-line
 * mirror of is_redacted_credential_preview (_common.py:168-176): the «redacted…» sentinel
 * prefix, the '***' floor placeholder, or the legacy bare mask. Write paths refuse these
 * LOCALLY before any fetch: a masked preview must never gain write authority over a real key
 * (the server 400s the same shape, config_env.py:340-341 — this is defense in depth, and the
 * local refusal must not even touch the wire).
 */
function isRedactedPreview(value) {
  const v = typeof value === 'string' ? value : String(value ?? '');
  if (v.startsWith(REDACTED_PREVIEW_PREFIX)) return true;
  return v === '***' || LEGACY_MASK_RE.test(v);
}

/** The env var name a write path targets: trimmed string, or '' when absent (local bad_request). */
function envKeyName(name) {
  return typeof name === 'string' ? name.trim() : '';
}

/**
 * Fail-closed preview allowlist for a server redacted_value: null passes (unset row), and so
 * do the server's own redaction shapes — «redacted… sentinels, '***', the legacy bare mask.
 * ANY other string is replaced with null: if the server ever leaks a full value, it dies
 * HERE, before the panel DOM, instead of being re-masked (no code path ever handles a full
 * value outside this check). is_set is untouched, so a dropped preview still reads "set".
 */
function previewAllowed(rv) {
  if (rv == null) return null;
  if (typeof rv !== 'string') return null;
  if (rv.startsWith(REDACTED_PREVIEW_PREFIX)) return rv;
  if (rv === '***') return rv;
  if (LEGACY_MASK_RE.test(rv)) return rv;
  return null;
}

/**
 * Normalizes one list row. The route answers an object map keyed by var name and the rows
 * carry NO name field (config_env.py:312-330), so the caller attaches `name` from the key;
 * nameless keys are dropped. Booleans are coerced, tools/provider_profiles become arrays,
 * redacted_value goes through the fail-closed previewAllowed allowlist, and description/url/
 * category/provider/provider_label plus every other key pass through.
 */
function envRow(name, row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const nm = typeof name === 'string' ? name.trim() : '';
  if (!nm) return null;
  return {
    ...row,
    name: nm,
    is_set: Boolean(row.is_set),
    channel_managed: Boolean(row.channel_managed),
    custom: Boolean(row.custom),
    is_password: Boolean(row.is_password),
    advanced: Boolean(row.advanced),
    provider_primary: Boolean(row.provider_primary),
    tools: Array.isArray(row.tools) ? row.tools : [],
    provider_profiles: Array.isArray(row.provider_profiles) ? row.provider_profiles : [],
    redacted_value: previewAllowed(row.redacted_value),
  };
}

/**
 * List the provider env vars: GET /api/env. The route answers an OBJECT MAP keyed by var
 * name (config_env.py:312-330) — the wrapper attaches `name` from the key (rows carry none),
 * drops nameless keys, and sorts by (provider_label || provider || category, name) for a
 * stable display order because the route does not sort (skills precedent). channel_managed
 * rows are KEPT in the data — the panel filters; dropping server rows here would hide future
 * uses. Values arrive redacted server-side and pass the fail-closed previewAllowed allowlist;
 * a full value can never reach the panel.
 *
 * Two profile-error shapes, not one (skills only ever 404s): an invalid-format name 400s with
 * the naming rule (key-shaped, safe to show → bad_request) and a valid-format but nonexistent
 * profile 404s → not_found via sessionScoped (the stale-pick signal).
 *
 * Returns: {ok:true, data:{vars:[row,…]}} or the typed failure.
 */
export async function envListRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/env', {
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  // The live body is the object map; a non-object body (null/array/string) reads as no rows.
  const map = r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : {};
  const vars = [];
  for (const [key, row] of Object.entries(map)) {
    const nr = envRow(key, row);
    if (nr) vars.push(nr);
  }
  vars.sort((a, b) => {
    const ag = a.provider_label || a.provider || a.category || '';
    const bg = b.provider_label || b.provider || b.category || '';
    if (ag !== bg) return ag < bg ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return { ok: true, data: { vars } };
}

/**
 * Save one provider key: PUT /api/env with the {key, value} body (web_models.py EnvVarUpdate;
 * the profile rides the query — the route reads `body.profile or profile`, config_env.py:343).
 * This is a SINGLE-KEY merge, not a map replace: the write replaces only the .env line defining
 * that key (or appends it) and reconciles every mirror (credential_lifecycle.py
 * save_provider_env_credential), and it is IMMEDIATE — the credential pool re-loads inside the
 * gateway on save, so a rotation stops 401-ing at once. `providerSetup` rides
 * provider_setup:true for the desktop's shared-metrics forms (web_models.py:22-24).
 *
 * Local refusals with ZERO fetches: empty name; non-string or empty/whitespace value; and any
 * display-mask placeholder (isRedactedPreview) — a masked preview must never overwrite a real
 * key and the refusal must not touch the wire. Server 400 detail passes through (the writer's
 * ValueErrors cite the KEY or the denylist, never the value — config.py:147, :152-157); 422
 * detail is NEVER surfaced (a pydantic RequestValidationError can echo the submitted input,
 * and this body carries a secret) → fixed bad_request message. 404 (unknown profile) →
 * not_found. The reply carries {key} only — the route's config_updates list is panel noise
 * and the VALUE never appears in the reply.
 *
 * Returns: {ok:true, data:{key}} or the typed failure.
 */
export async function envSetKeyRest(
  gateway,
  key,
  value,
  { profile, providerSetup } = {},
  { fetchImpl } = {},
) {
  const nm = envKeyName(key);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'an env var name is required' } };
  if (typeof value !== 'string' || !value.trim())
    return { ok: false, error: { code: 'bad_request', message: 'a key value is required' } };
  if (isRedactedPreview(value))
    return {
      ok: false,
      error: {
        code: 'bad_request',
        message: 'that is a masked preview — paste the full key to replace it',
      },
    };
  const body = { key: nm, value };
  if (providerSetup) body.provider_setup = true;
  const r = await gatewayRest(gateway, '/api/env', {
    method: 'PUT',
    body,
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) {
    // 422 detail NEVER rides through: pydantic may echo the submitted key/value.
    if (r.error?.status === 422)
      return {
        ok: false,
        error: { ...r.error, message: 'the Hermes backend rejected the request' },
      };
    return sessionScoped(r);
  }
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return { ok: true, data: { key: data.key ?? nm } };
}

/**
 * Probe a candidate key before it is saved: POST /api/providers/validate with the
 * {key, value, api_key} body (web_models.py EnvVarUpdate — api_key is only the
 * OPENAI_BASE_URL connectivity probe's bearer, config_env.py:1032-1034). NO profile rides
 * anywhere: the route takes no profile param (:1011) and the probe is network-only. The
 * server probes OpenRouter/OpenAI/xAI/Gemini keys plus an OPENAI_BASE_URL connectivity
 * branch; any other key name answers {ok:true, reachable:false} — "can't validate, don't
 * block" — which is DATA, not a failure (mcpTestRest precedent). HTTP-200 probe verdicts
 * ride through as data.probe; only the transport can fail.
 *
 * Same local refusals as the set path (name, empty value, placeholder — zero fetches): the
 * probe is never fed a mask. Errors surface NO server detail (§2.3 — the request body carries
 * the value, so any 4xx/5xx text is untrusted): a fixed message replaces it, except
 * rest_unauthorized, which already rides gatewayRest's fixed house text. timeoutMs is clamped
 * [1, 600_000] with the ENV_VALIDATE_TIMEOUT_MS default.
 *
 * Returns: {ok:true, data:{probe:{ok, reachable, message, models?, resolved_base_url?}}}
 * or the typed failure.
 */
export async function envValidateKeyRest(
  gateway,
  key,
  value,
  { apiKey, timeoutMs } = {},
  { fetchImpl } = {},
) {
  const nm = envKeyName(key);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'an env var name is required' } };
  if (typeof value !== 'string' || !value.trim())
    return { ok: false, error: { code: 'bad_request', message: 'a key value is required' } };
  if (isRedactedPreview(value))
    return {
      ok: false,
      error: {
        code: 'bad_request',
        message: 'that is a masked preview — paste the full key to replace it',
      },
    };
  const r = await gatewayRest(gateway, '/api/providers/validate', {
    method: 'POST',
    body: { key: nm, value, api_key: typeof apiKey === 'string' ? apiKey : '' },
    timeoutMs: clampInt(timeoutMs, 1, 600_000, ENV_VALIDATE_TIMEOUT_MS),
    fetchImpl,
  });
  if (!r.ok) {
    // The body carries the value: no server detail is ever surfaced here (§2.3).
    if (r.error?.code === 'rest_unauthorized') return r;
    return {
      ok: false,
      error: { ...r.error, message: 'the Hermes backend could not validate the key' },
    };
  }
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  const probe = {
    ok: Boolean(data.ok),
    reachable: Boolean(data.reachable),
    message: typeof data.message === 'string' ? data.message.trim() : '',
  };
  if (Array.isArray(data.models)) probe.models = data.models.filter((m) => typeof m === 'string');
  if (typeof data.resolved_base_url === 'string') probe.resolved_base_url = data.resolved_base_url;
  return { ok: true, data: { probe } };
}

/**
 * Remove one provider key: DELETE /api/env with the {key} body (web_models.py EnvVarDelete;
 * the profile rides the query — the route reads `body.profile or profile`). The server removes
 * the .env entry AND every mirror of the credential (env-seeded credential-pool entries,
 * model-cache rows, value-matched config.yaml mirrors — credential_lifecycle.py
 * remove_provider_env_credential); OAuth/manual pool entries are preserved.
 *
 * Empty name → local bad_request, zero fetches. The route 404s '<key> not found in .env' when
 * nothing was found → not_found via sessionScoped (the panel's stale-row signal). The reply is
 * the minimal {key} echo (mcpRemoveRest precedent) — the route's full {removed, pool_pruned,
 * providers, config_scrubbed, found} lifecycle detail is panel noise and the refetch is the
 * truth; a 200 body carrying found:false (which the real route never sends — it 404s) is
 * tolerated, not an error. 422 detail is never surfaced, like the set path.
 *
 * Returns: {ok:true, data:{key}} or the typed failure.
 */
export async function envRemoveKeyRest(gateway, key, { profile } = {}, { fetchImpl } = {}) {
  const nm = envKeyName(key);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'an env var name is required' } };
  const r = await gatewayRest(gateway, '/api/env', {
    method: 'DELETE',
    body: { key: nm },
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) {
    if (r.error?.status === 422)
      return {
        ok: false,
        error: { ...r.error, message: 'the Hermes backend rejected the request' },
      };
    return sessionScoped(r);
  }
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return { ok: true, data: { key: data.key ?? nm } };
}

// ── Profiles (REST-first) ─────────────────────────────────────────────────────────────────────
// `hermes serve` also serves the profiles REST family on the same origin as the WS gateway
// (hermes_cli/web_routers/profiles.py): the machine-global roster (GET /api/profiles, 16-key
// rows), the per-profile SOUL.md (GET/PUT .../soul), the description write (PUT
// .../description — the read half rides the roster row; there is NO GET description route),
// the rename (PATCH .../{name}, which MOVES the profile directory) and the delete
// (DELETE .../{name}) with its settlement_pending special case. Every wrapper rides
// gatewayRest (same token header, rotate-once retry, time-box, typed errors, never throws)
// and normalizes to the panel's contract shapes.
//
// Unlike skills/mcp/env NONE of these routes take a ?profile= query param — the profile name
// is path-scoped, and the roster itself is machine-global (the route takes no params at all,
// profiles.py:809-811). There is NO gateway broadcast event for profile mutations (no
// profiles entry in tui_gateway/change_watcher.py's _CHANGE_WATCHES) — the panel refetches
// through profiles.list after a successful write, exactly the env family's rule.
//
// rename/delete are the family's long ops: the server polls a running gateway's stop for up
// to 10 s inside both handlers (profiles.py:970-971, :996-997 via _wait_then_force_kill
// wait=10.0, :1592-1605), so they ride PROFILE_OP_TIMEOUT_MS instead of the 5 s read default
// — same budget as ENV_VALIDATE_TIMEOUT_MS and cron.fire: an abort stops the WAIT, not the
// run. On timeout the outcome is UNKNOWN (the server may still complete), so the panel
// force-refetches after an op timeout rather than trusting the error alone.

/**
 * Request budget for profile rename/delete: the server-side handler stops a running gateway
 * with a 10 s poll before the directory move/removal, so the 5 s REST default would kill
 * healthy-but-slow ops. An abort stops the WAIT, not the run — a late server-side 500
 * ("retry the rename/delete once it settles") arrives as rest_unreachable on the next attempt.
 */
const PROFILE_OP_TIMEOUT_MS = 20_000;

/** The profile name a route targets: trimmed string, or '' when absent (local bad_request). */
function profileName(name) {
  return typeof name === 'string' ? name.trim() : '';
}

/**
 * Normalizes one roster row (_profile_to_dict, profiles.py:84-100 — 16 keys): nameless rows
 * are dropped, the five flags are coerced to Boolean, skill_count becomes an int >= 0 (junk →
 * 0; the count is lazy and may read stale until the background refresh lands), and
 * description/display_name/bot_title become strings ('' default — display_name is ABSENT on
 * the fallback directory-scan shape, web_server_profiles.py:145-158). model/provider/
 * distribution_* and every other key pass through. The server's order is PRESERVED (default
 * first is meaningful — no sort, unlike skills/env).
 */
function profileRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const name = typeof row.name === 'string' ? row.name : '';
  if (!name.trim()) return null;
  let skillCount = Number(row.skill_count);
  if (!Number.isFinite(skillCount)) skillCount = 0;
  return {
    ...row,
    is_default: Boolean(row.is_default),
    gateway_running: Boolean(row.gateway_running),
    has_env: Boolean(row.has_env),
    description_auto: Boolean(row.description_auto),
    has_alias: Boolean(row.has_alias),
    skill_count: Math.max(0, Math.trunc(skillCount)),
    description: typeof row.description === 'string' ? row.description : '',
    display_name: typeof row.display_name === 'string' ? row.display_name : '',
    bot_title: typeof row.bot_title === 'string' ? row.bot_title : '',
  };
}

/**
 * A profiles WRITE's error mapping: 422 detail NEVER rides through (a pydantic
 * RequestValidationError can echo the submitted body — long soul text among it) → the fixed
 * house message; everything else rides sessionScoped (404 → not_found, the stale-row signal).
 */
function profileWriteError(r) {
  if (r.error?.status === 422)
    return {
      ok: false,
      error: { ...r.error, message: 'the Hermes backend rejected the request' },
    };
  return sessionScoped(r);
}

/**
 * The machine-global roster: GET /api/profiles — NO query params at all (the route is
 * machine-global; unlike skills/mcp/env it never takes ?profile=). Rows keep the SERVER's
 * order (default first, then named profiles sorted by directory name — profiles.py:983-1001);
 * the wrapper never re-sorts. On a server-side listing failure the route falls back to a
 * directory scan whose rows lack display_name (web_server_profiles.py:161-187) — profileRow
 * defaults it to ''. The route never 404s (it lists everything); a backend without the route
 * degrades to not_found like every other family.
 *
 * Returns: {ok:true, data:{profiles:[row,…]}} or the typed failure.
 */
export async function profilesListRest(gateway, _params = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/profiles', { fetchImpl });
  if (!r.ok) return sessionScoped(r);
  // The live route answers {profiles:[…]}; tolerate a bare-array body too.
  const rows = Array.isArray(r.data)
    ? r.data
    : Array.isArray(r.data?.profiles)
      ? r.data.profiles
      : [];
  return { ok: true, data: { profiles: rows.map(profileRow).filter(Boolean) } };
}

/**
 * One profile's soul file: GET /api/profiles/{name}/soul — {content, exists} (the server
 * reads SOUL.md utf-8-sig, BOM-tolerant; a missing file is {content:'', exists:false}, NOT
 * an error). An invalid name shape 400s with the naming-rule text (detail passthrough) and
 * an unknown profile 404s → not_found via sessionScoped (the stale-row signal). A read
 * OSError 500s ("Could not read SOUL.md: …") → rest_unreachable carrying the detail.
 *
 * Returns: {ok:true, data:{content, exists}} or the typed failure.
 */
export async function profileGetSoulRest(gateway, name, { fetchImpl } = {}) {
  const nm = profileName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a profile name is required' } };
  const r = await gatewayRest(gateway, `/api/profiles/${encodeURIComponent(nm)}/soul`, {
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return {
    ok: true,
    data: {
      content: typeof data.content === 'string' ? data.content : '',
      exists: Boolean(data.exists),
    },
  };
}

/**
 * Save one profile's soul: PUT /api/profiles/{name}/soul with the {content} body
 * (web_models.py ProfileSoulUpdate). '' is LEGAL — it clears the soul (the server writes the
 * file atomically, 0644: SOUL.md is not a secret). Local refusals with ZERO fetches: empty
 * name; non-string content. 422 detail NEVER rides through (pydantic can echo the submitted
 * content) → the fixed house message. 400 (name rule) passes its server-authored detail
 * through; 404 → not_found; a write OSError 500s ("Could not write SOUL.md: …") →
 * rest_unreachable carrying the detail.
 *
 * Returns: {ok:true, data:{name}} or the typed failure.
 */
export async function profileSetSoulRest(gateway, name, content, { fetchImpl } = {}) {
  const nm = profileName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a profile name is required' } };
  if (typeof content !== 'string')
    return {
      ok: false,
      error: { code: 'bad_request', message: 'the soul content must be text' },
    };
  const r = await gatewayRest(gateway, `/api/profiles/${encodeURIComponent(nm)}/soul`, {
    method: 'PUT',
    body: { content },
    fetchImpl,
  });
  if (!r.ok) return profileWriteError(r);
  return { ok: true, data: { name: nm } };
}

/**
 * Set one profile's description: PUT /api/profiles/{name}/description with the
 * {description} body (web_models.py ProfileDescriptionUpdate). There is NO GET description
 * route — the read half rides the roster row. The text is trimmed locally so the echo
 * matches what the server stores (it strips anyway, profiles.py:1048) and is saved as
 * user-authored (description_auto forced false, :1044-1045); '' clears. Empty name /
 * non-string → local bad_request, zero fetches. 400 detail passes through; 404 → not_found.
 *
 * Returns: {ok:true, data:{name, description}} or the typed failure.
 */
export async function profileSetDescriptionRest(gateway, name, description, { fetchImpl } = {}) {
  const nm = profileName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a profile name is required' } };
  if (typeof description !== 'string')
    return {
      ok: false,
      error: { code: 'bad_request', message: 'the description must be text' },
    };
  const text = description.trim();
  const r = await gatewayRest(gateway, `/api/profiles/${encodeURIComponent(nm)}/description`, {
    method: 'PUT',
    body: { description: text },
    fetchImpl,
  });
  if (!r.ok) return profileWriteError(r);
  return { ok: true, data: { name: nm, description: text } };
}

/**
 * Rename one profile: PATCH /api/profiles/{name} with the {new_name} body (web_models.py
 * ProfileRename). This MOVES the profile directory (profiles.py:2310) and migrates its
 * identity/session state — it is not an alias. `default` is the special case: its id never
 * changes, the write sets the display name only (≤64 chars) and the reply carries
 * display_name (:979-980); the echo surfaces it as displayName. New names are normalized
 * (lowercased) server-side. Local refusals with ZERO fetches: empty name; empty newName;
 * trimmed newName equal to the current name ("that is already the profile's name" — the
 * server 400s the same shape via FileExistsError). 400 (collision, reserved, naming rule,
 * display-name rules) passes its server-authored detail through; 404 → not_found; the
 * owner-wait RuntimeError 500s ("a running gateway still owns this profile; retry the
 * rename once it settles") → rest_unreachable carrying the actionable detail.
 *
 * timeoutMs rides PROFILE_OP_TIMEOUT_MS (the server's 10 s gateway-stop poll), clamped
 * [1, 600_000]. An abort stops the WAIT, not the run.
 *
 * Returns: {ok:true, data:{name, displayName?}} or the typed failure.
 */
export async function profileRenameRest(
  gateway,
  name,
  newName,
  { timeoutMs } = {},
  { fetchImpl } = {},
) {
  const nm = profileName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a profile name is required' } };
  const nn = profileName(newName);
  if (!nn)
    return {
      ok: false,
      error: { code: 'bad_request', message: 'a new profile name is required' },
    };
  if (nn === nm)
    return {
      ok: false,
      error: { code: 'bad_request', message: "that is already the profile's name" },
    };
  const r = await gatewayRest(gateway, `/api/profiles/${encodeURIComponent(nm)}`, {
    method: 'PATCH',
    body: { new_name: nn },
    timeoutMs: clampInt(timeoutMs, 1, 600_000, PROFILE_OP_TIMEOUT_MS),
    fetchImpl,
  });
  if (!r.ok) return profileWriteError(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  const out = { name: typeof data.name === 'string' && data.name.trim() ? data.name : nn };
  // The default-profile rename answers display_name (:979-980); named renames carry none.
  if (typeof data.display_name === 'string' && data.display_name)
    out.displayName = data.display_name;
  return { ok: true, data: out };
}

/**
 * Delete one profile: DELETE /api/profiles/{name} — no body. The server refuses `default`
 * (400, "Cannot delete the default profile …") and unknown names 404; there is no
 * last-profile guard (default is undeletable and always exists) and no attached-profile
 * guard — the panel warns in its own UI. SETTLEMENT PENDING is ok DATA, never an error
 * (:999-1001): the directory is already gone but the identity purge stayed pending, and
 * the route answers HTTP 200 {ok, identity_settled:false, settlement_pending:true,
 * retry_command} — reading that as a failure made clients retry into a 404. The echo
 * surfaces it as {name, settlementPending, retryCommand}.
 *
 * timeoutMs rides PROFILE_OP_TIMEOUT_MS (the server's 10 s gateway-stop poll plus the
 * rmtree), clamped [1, 600_000]. An abort stops the WAIT, not the run — the outcome is
 * unknown, so the panel force-refetches after an op timeout.
 *
 * Returns: {ok:true, data:{name}} or {ok:true, data:{name, settlementPending:true,
 * retryCommand}} — or the typed failure.
 */
export async function profileRemoveRest(gateway, name, { timeoutMs } = {}, { fetchImpl } = {}) {
  const nm = profileName(name);
  if (!nm)
    return { ok: false, error: { code: 'bad_request', message: 'a profile name is required' } };
  const r = await gatewayRest(gateway, `/api/profiles/${encodeURIComponent(nm)}`, {
    method: 'DELETE',
    timeoutMs: clampInt(timeoutMs, 1, 600_000, PROFILE_OP_TIMEOUT_MS),
    fetchImpl,
  });
  if (!r.ok) return profileWriteError(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  if (data.settlement_pending)
    return {
      ok: true,
      data: {
        name: nm,
        settlementPending: true,
        retryCommand: typeof data.retry_command === 'string' ? data.retry_command : '',
      },
    };
  return { ok: true, data: { name: nm } };
}

// ── Config settings (REST-first) ───────────────────────────────────────────────────────────────
// `hermes serve` also serves the config REST family on the same origin as the WS gateway
// (hermes_cli/web_routers/config_env.py): GET /api/config answers the effective config
// (defaults merged in, `_`-keys stripped), GET /api/config/defaults answers DEFAULT_CONFIG
// verbatim (machine-global — no params, no profile scoping), and PUT /api/config deep-merges a
// partial config over the file. Every wrapper rides gatewayRest (same token header, rotate-once
// retry, time-box, typed errors, never throws) and normalizes to the panel's contract shapes.
//
// The app exposes a CURATED FIVE-FIELD subset of the gateway's config.yaml (CONFIG_FIELDS):
// model/provider belong to hermesGroup (a PUT model rides the _denormalize re-detection maze,
// web_server_config.py:1021-1085), approvals.mode has an app-side twin, and tts/stt provider
// options are discovery-driven (they would need GET /api/config/schema, a pinned follow-up).
// The allowlist is enforced LOCALLY — an unknown key is a bad_request with ZERO fetches — so
// the panel can never push an arbitrary key (or a secret) into the file through this family.
// PUT /api/config/raw (full-document replacement, analytics.py:64-68) is deliberately NOT
// wired anywhere.
//
// SECURITY is the design crux of the read path: GET /api/config is NOT redacted. load_config()
// runs _expand_env_vars (config.py:2283), so a stored `api_key: ${SOME_KEY}` comes back as the
// secret itself, and a legacy literal in config.yaml would ride the response. configGetRest
// therefore reads ONLY the allowlisted dotted paths out of the raw document and builds a FRESH
// result — the raw config never leaves the sidecar, in either direction. The five rendered
// fields are non-secret by construction (a timezone name, a language code, a log level, two
// numbers), so no value-shape sniffing is needed.
//
// The PUT is a DEEP MERGE, not a whole-config replace (config_env.py:129-138; _deep_merge at
// config.py:1373-1388 recurses dict-over-dict), so a single nested leaf body touches exactly
// that leaf and siblings survive. save_config then strips values equal to DEFAULT_CONFIG
// (config.py:2400-2403), so saving a field back to its default removes the override — the
// "customized" chip clears itself with no special casing here.
//
// There is NO gateway broadcast event for config saves (tui_gateway/change_watcher.py's
// _CHANGE_WATCHES has no config entry) — the panel refetches through config.get after a
// successful write. Both composites ride the default REST_TIMEOUT_MS (5 s): file-backed
// routes, no probe, no gateway polling.

/**
 * The editable subset, pinned from schema source. key = dotted config path; the sidecar, not
 * the panel, owns this list — an unknown key is a local bad_request, zero fetches. maxLength
 * caps the trimmed string; options pin the select's case-exact values.
 */
const CONFIG_FIELDS = [
  {
    key: 'timezone',
    label: 'Timezone',
    type: 'string',
    maxLength: 64,
    hint: 'IANA name like Asia/Taipei — empty uses the system timezone.',
  },
  {
    key: 'display.language',
    label: 'Language',
    type: 'string',
    maxLength: 32,
    hint: 'en, zh, ja, de, es, fr, tr, uk — an unknown code falls back to en.',
  },
  {
    key: 'logging.level',
    label: 'Log level',
    type: 'select',
    options: ['DEBUG', 'INFO', 'WARNING', 'ERROR'],
    hint: 'Verbosity of the gateway logs.',
  },
  {
    key: 'agent.gateway_timeout',
    label: 'Idle timeout',
    type: 'number',
    hint: 'Seconds before the gateway drops a completely idle agent — 0 disables.',
  },
  {
    key: 'max_live_sessions',
    label: 'Live sessions',
    type: 'number',
    hint: 'Most gateway sessions kept warm in memory — 0 disables the cap.',
  },
];

/** Walks one dotted config path through nested dicts; anything off-path reads as undefined. */
function configFieldValue(cfg, key) {
  let cur = cfg;
  for (const part of String(key).split('.')) {
    if (cur == null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * Builds the nested PUT body leaf for an allowlisted key ('agent.gateway_timeout' →
 * {agent: {gateway_timeout: value}}). Only ever called with a key from CONFIG_FIELDS, so the
 * path is always safe to nest.
 */
function configSetPath(key, value) {
  const parts = String(key).split('.');
  const root = {};
  let node = root;
  for (const part of parts.slice(0, -1)) {
    node[part] = {};
    node = node[part];
  }
  node[parts[parts.length - 1]] = value;
  return root;
}

/**
 * The five gateway settings in one shot: GET /api/config (the effective config — env-expanded,
 * NOT redacted) + GET /api/config/defaults (for the customized marking) as a Promise.all pair
 * (gatewayUsageOverview precedent). If either fails, that failure rides back — a half-summary
 * is not a thing.
 *
 * THE PROJECTION IS THE GUARD: the composite reads ONLY the allowlisted dotted paths out of
 * the raw document and builds a fresh result ({key, label, type, hint, options?, value,
 * customized}) — the raw config never leaves the sidecar (§ SECURITY above). `customized` is
 * strict value !== default ("" vs "" is not customized); a missing or off-type value reads as
 * null (the row renders "—"). Error mapping per route: 400 → bad_request detail passthrough
 * (the profile-naming rule); 404 → not_found via sessionScoped; 401 → the rotate-once retry
 * inside gatewayRest; 500 → rest_unreachable.
 *
 * Returns: {ok:true, data:{fields:[row,…]}} or the typed failure.
 */
export async function configGetRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const prof = restProfile(gateway, profile);
  const [cfg, defaults] = await Promise.all([
    gatewayRest(gateway, '/api/config', {
      query: { profile: prof, include_defaults: true },
      fetchImpl,
    }),
    gatewayRest(gateway, '/api/config/defaults', { fetchImpl }),
  ]);
  if (!cfg.ok) return sessionScoped(cfg);
  if (!defaults.ok) return sessionScoped(defaults);
  const doc = cfg.data && typeof cfg.data === 'object' && !Array.isArray(cfg.data) ? cfg.data : {};
  const defDoc =
    defaults.data && typeof defaults.data === 'object' && !Array.isArray(defaults.data)
      ? defaults.data
      : {};
  const fields = CONFIG_FIELDS.map((f) => {
    const row = { key: f.key, label: f.label, type: f.type, hint: f.hint };
    if (f.options) row.options = f.options;
    let value = configFieldValue(doc, f.key);
    if (f.type === 'number') value = Number.isFinite(value) ? value : null;
    else if (typeof value !== 'string') value = null;
    const dflt = configFieldValue(defDoc, f.key);
    row.value = value;
    row.customized = value !== null && value !== dflt;
    return row;
  });
  return { ok: true, data: { fields } };
}

/**
 * Save ONE editable setting: PUT /api/config with a single nested leaf body
 * ({config: configSetPath(key, value)}; the profile rides the query — env-family precedent,
 * the route reads `body.profile or profile`). The route deep-merges the leaf over the file
 * (config_env.py:138), so exactly one leaf moves and siblings survive; save_config strips
 * values equal to the defaults, so reverting a field to its default removes the override
 * (no special casing here).
 *
 * Local refusals with ZERO fetches (mcpSetEnabledRest empty-name precedent): the key is not
 * in CONFIG_FIELDS — 'that setting is not editable here', which is what keeps model,
 * security.* and any future secret-shaped key unreachable; a string field handed a non-string
 * or an over-long value ('' is LEGAL — it reverts to the default); a select value outside its
 * case-exact options; or a number that is not a whole number ≥ 0.
 *
 * Errors: 400 detail passthrough (the profile-naming rule — name-shaped, and the route has no
 * value-echoing 400 path on the file backend); 422 → FIXED message, detail never surfaces (a
 * pydantic RequestValidationError can echo the submitted config — house rule); 404 → not_found
 * via sessionScoped; 401 → the rotate-once retry; 500 → rest_unreachable. timeoutMs rides the
 * 5 s default — no override param exists (file-backed routes, no probe).
 *
 * Returns: {ok:true, data:{key, value}} (the trimmed value echoed for fidelity — profiles
 * setDescription precedent) or the typed failure.
 */
export async function configSetFieldRest(
  gateway,
  key,
  value,
  { profile } = {},
  { fetchImpl } = {},
) {
  const field = CONFIG_FIELDS.find((f) => f.key === key);
  if (!field)
    return {
      ok: false,
      error: { code: 'bad_request', message: 'that setting is not editable here' },
    };
  let out = value;
  if (field.type === 'string') {
    if (typeof value !== 'string')
      return { ok: false, error: { code: 'bad_request', message: 'that value must be text' } };
    out = value.trim();
    if (field.maxLength != null && out.length > field.maxLength)
      return {
        ok: false,
        error: {
          code: 'bad_request',
          message: `that value is too long (max ${field.maxLength} characters)`,
        },
      };
  } else if (field.type === 'select') {
    if (!field.options.includes(value))
      return {
        ok: false,
        error: {
          code: 'bad_request',
          message: `that value must be one of: ${field.options.join(', ')}`,
        },
      };
  } else if (field.type === 'number') {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
      return {
        ok: false,
        error: { code: 'bad_request', message: 'that value must be a whole number of 0 or more' },
      };
  }
  const r = await gatewayRest(gateway, '/api/config', {
    method: 'PUT',
    body: { config: configSetPath(field.key, out) },
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) {
    // 422 detail NEVER rides through: pydantic can echo the submitted config.
    if (r.error?.status === 422)
      return {
        ok: false,
        error: { ...r.error, message: 'the Hermes backend rejected the request' },
      };
    return sessionScoped(r);
  }
  return { ok: true, data: { key: field.key, value: out } };
}

// ── Session store hygiene (REST-first) ────────────────────────────────────────────────────────
// The Sessions tab's store-level cleanups ride the same REST origin as the browse family
// (hermes_cli/web_routers/sessions.py @ v0.23.0): GET /api/sessions/stats (already wrapped
// as sessionStatsRest above — this batch is what wires it), GET /api/sessions/empty/count
// (:511-516 — "empty" means NO messages rows, ended, non-archived), DELETE /api/sessions/empty
// (:519-535 — one transaction over every empty row; active and archived rows are skipped) and
// POST /api/sessions/prune (:981-991 with _prune_sessions :77-121 — a dry-run preview vs the
// real delete). Every wrapper rides gatewayRest (same token header, rotate-once retry, time-box,
// typed errors, never throws) and normalizes to the panel's contract shapes.
//
// The profile rule is the SERVER's, not the sidekick's: destructive_profile (_common.py:62-84)
// 400s an unnamed target on a multiplexed backend with a name-shaped detail that rides back
// verbatim as bad_request (config-family precedent). The sidekick passes the panel's pick
// through as-is — '' omits the param and lets the server decide; there is NO local profile
// refusal here. A dry-run prune skips the gate entirely (sessions.py:984-985 — "a dry run
// deletes nothing, so it keeps working unnamed"), and its DB open is read-only (:92).
//
// Prune sends ONLY {older_than_days, dry_run} (+ profile in the BODY when named — SessionPrune
// carries it, web_models.py:298-323; the query stays empty) — the extended filter surface
// (source/title_like/costs/…) and include_archived stay in the CLI/dashboard. The panel sends
// whole days; anything that is not an integer >= 1 is a local bad_request with ZERO fetches
// (the server 400s < 1 without a date window, :81-82).
//
// Timeout tiers: the hygiene READS ride the 5 s REST_TIMEOUT_MS default (both legs are plain
// file-backed reads); the delete-empty and the preview get 10 s; the REAL prune gets 15 s
// (delete + on-disk cleanup under session maintenance). An explicit timeoutMs clamps into
// [1, 600_000] (profiles op-tier precedent). An abort stops the WAIT, not the run — the panel
// force-refetches after an op timeout rather than trusting the error alone.

/** Default request budget for DELETE /api/sessions/empty (one delete transaction). */
const STORE_DELETE_TIMEOUT_MS = 10_000;
/** Default request budget for the dry-run prune preview (read-only open, no delete). */
const STORE_PRUNE_PREVIEW_TIMEOUT_MS = 10_000;
/** Default request budget for the REAL prune (delete + on-disk cleanup). */
const STORE_PRUNE_TIMEOUT_MS = 15_000;

/**
 * The sample cap for a preview's `sessions` rows: the route returns EVERY match (ordered by
 * last activity, sessions.py:103-114), the projection keeps the 20 oldest — `matched` is the
 * authoritative count the confirm dialog reads. Each row is projected to _PRUNE_ROW_KEYS
 * (id, source, title, model, started_at, last_active, message_count — sessions.py:74).
 */
const PRUNE_PREVIEW_ROW_CAP = 20;

/** Coerces a store number: finite Numbers ride (numeric strings coerce), null/blank/junk → null. */
function storeNum(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Projects one preview row to _PRUNE_ROW_KEYS: strings stay strings (else null), numbers coerce. */
function prunePreviewRow(row) {
  const src = row && typeof row === 'object' ? row : {};
  const str = (v) => (typeof v === 'string' ? v : null);
  return {
    id: str(src.id),
    source: str(src.source),
    title: str(src.title),
    model: str(src.model),
    started_at: storeNum(src.started_at),
    last_active: storeNum(src.last_active),
    message_count: storeNum(src.message_count),
  };
}

/**
 * Count the empty sessions: GET /api/sessions/empty/count — the "Delete empty (N)" badge source.
 * Read-only; the count rides Number(...) || 0 coercion.
 *
 * Returns: {ok:true, data:{count}} or the typed failure.
 */
export async function sessionsEmptyCountRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const r = await gatewayRest(gateway, '/api/sessions/empty/count', {
    query: { profile: restProfile(gateway, profile) },
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return { ok: true, data: { count: Number(data.count) || 0 } };
}

/**
 * The store summary in one shot: sessionStatsRest + sessionsEmptyCountRest as a Promise.all
 * pair (gatewayUsageOverview/configGetRest precedent). If either leg fails, that failure rides
 * back (sessionScoped on it) — a half-summary is not a thing.
 *
 * Returns: {ok:true, data:{stats:{total, active_store, archived, messages, by_source},
 * empty:{count}}} or the typed failure.
 */
export async function sessionsHygieneRest(gateway, { profile } = {}, { fetchImpl } = {}) {
  const [stats, empty] = await Promise.all([
    sessionStatsRest(gateway, { profile }, { fetchImpl }),
    sessionsEmptyCountRest(gateway, { profile }, { fetchImpl }),
  ]);
  if (!stats.ok) return sessionScoped(stats);
  if (!empty.ok) return sessionScoped(empty);
  return { ok: true, data: { stats: stats.data, empty: empty.data } };
}

/**
 * Delete every empty session: DELETE /api/sessions/empty — NO body (the route takes only the
 * query profile), one transaction server-side; active (ended_at IS NULL) and archived rows are
 * skipped. The profile pick rides through as-is: '' omits the param and the server's
 * destructive_profile rule decides (unnamed on a multiplexed backend → 400 naming-rule detail
 * passthrough). NO local profile refusal. timeoutMs defaults to STORE_DELETE_TIMEOUT_MS,
 * clamped [1, 600_000] on an explicit override.
 *
 * Returns: {ok:true, data:{deleted}} — the route's count — or the typed failure (400 naming
 * rule detail passthrough; 503 state_db_* → rest_corrupt; 401 → the rotate-once retry).
 */
export async function sessionsDeleteEmptyRest(
  gateway,
  { profile } = {},
  { fetchImpl, timeoutMs } = {},
) {
  const r = await gatewayRest(gateway, '/api/sessions/empty', {
    method: 'DELETE',
    query: { profile: restProfile(gateway, profile) },
    timeoutMs: clampInt(timeoutMs, 1, 600_000, STORE_DELETE_TIMEOUT_MS),
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  return { ok: true, data: { deleted: Number(data.deleted) || 0 } };
}

/**
 * Prune old sessions, dry-run-first: POST /api/sessions/prune with the body
 * {older_than_days, dry_run} (+ profile ONLY when named — omitting it lets the server apply
 * its own destructive_profile rule rather than the sidekick guessing; include_archived is left
 * at the route default and NOT exposed). Local refusal with ZERO fetches: olderDays must be an
 * integer >= 1 (the panel sends whole days; the server 400s < 1 without a date window,
 * sessions.py:81-82) — 'that must be a whole number of days, 1 or more'.
 *
 * timeoutMs defaults by tier — STORE_PRUNE_PREVIEW_TIMEOUT_MS for the preview,
 * STORE_PRUNE_TIMEOUT_MS for the real run — clamped [1, 600_000] on an explicit override.
 *
 * PREVIEW (dryRun true): the server opens the store read-only and deletes nothing; the
 * projection is {matched, skipped_open, oldest_last_active, newest_last_active, sessions} —
 * numbers via storeNum (null for non-finite) and `sessions` capped at PRUNE_PREVIEW_ROW_CAP
 * sample rows projected to _PRUNE_ROW_KEYS (matched is the authoritative count). REAL
 * (dryRun false): {removed, skipped_open} — only ENDED sessions are deleted; open ones count
 * in skipped_open (sessions.py:116-119).
 *
 * Errors: 400 detail passthrough (the naming rule AND the older_than_days validation — both
 * name-shaped and safe); 503 state_db_* → rest_corrupt; 401 → the rotate-once retry with the
 * body preserved (cron/skills/env write precedent).
 *
 * Returns: {ok:true, data:<preview or real projection>} or the typed failure.
 */
export async function sessionsPruneRest(
  gateway,
  { olderDays, dryRun, profile } = {},
  { fetchImpl, timeoutMs } = {},
) {
  if (typeof olderDays !== 'number' || !Number.isInteger(olderDays) || olderDays < 1)
    return {
      ok: false,
      error: { code: 'bad_request', message: 'that must be a whole number of days, 1 or more' },
    };
  const preview = dryRun === true;
  const body = { older_than_days: olderDays, dry_run: preview };
  const prof = restProfile(gateway, profile);
  if (prof) body.profile = prof;
  const r = await gatewayRest(gateway, '/api/sessions/prune', {
    method: 'POST',
    body,
    timeoutMs: clampInt(
      timeoutMs,
      1,
      600_000,
      preview ? STORE_PRUNE_PREVIEW_TIMEOUT_MS : STORE_PRUNE_TIMEOUT_MS,
    ),
    fetchImpl,
  });
  if (!r.ok) return sessionScoped(r);
  const data = r.data && typeof r.data === 'object' ? r.data : {};
  if (preview) {
    const rows = Array.isArray(data.sessions) ? data.sessions : [];
    return {
      ok: true,
      data: {
        matched: storeNum(data.matched),
        skipped_open: storeNum(data.skipped_open),
        oldest_last_active: storeNum(data.oldest_last_active),
        newest_last_active: storeNum(data.newest_last_active),
        sessions: rows.slice(0, PRUNE_PREVIEW_ROW_CAP).map(prunePreviewRow),
      },
    };
  }
  return {
    ok: true,
    data: {
      removed: Number(data.removed) || 0,
      skipped_open: Number(data.skipped_open) || 0,
    },
  };
}
