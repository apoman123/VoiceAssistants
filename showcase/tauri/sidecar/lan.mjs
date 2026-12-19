// lan.mjs — the desktop's LAN server: it serves the Hermes console API (hermes.mjs) and the mobile web UI
// (showcase/mobileweb, served at /m) to the phone app. Loopback-only by default; binding the LAN interface is an
// explicit choice that comes with a Bearer pairing token, and the token is never logged. No new dependencies:
// node:http plus the static files as they are. The write paths are the chat (POST /api/hermes/chat — serialized,
// the agent is a single process), the session delete/rename writes (POST /api/hermes/sessions/<id>/delete and
// .../rename), and the phone-exec job relay (POST /api/hermes/exec-jobs, .../claim and
// .../<id>/result, plus a status GET) — the relay hands agent-authored code to the phone and never reaches the
// agent itself. Tests in test/lan.test.mjs drive it with real HTTP on an ephemeral port and a fixture hermes runner.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  HermesCliError,
  chatSend,
  cronRuns,
  cronStatus,
  deleteSessionAnywhere,
  exportSessionAnywhere,
  hermesPresence,
  listAllSessions,
  listCron,
  listProfiles,
  listSessions,
  profileInfo,
  renameSession,
} from './hermes.mjs';
import { PhoneExecError, createPhoneExecQueue } from './phoneexec.mjs';
import { ProviderError } from './agenterror.mjs';
import { agentView, listProviders } from './agentregistry.mjs';
import { listFacts, openCommitments } from './store.mjs';
import { backendModels } from './agentbackends.mjs';
import { LOOKS } from './looks.mjs';
import { VOICE_MODES } from './voicemode.mjs';
import { LISTEN_SECS } from './speech.mjs';
import { FISH_CHOICES } from './fish.mjs';
import { GEMINI_CHOICES, GEMINI_VOICES } from './gemini.mjs';
import { cleanWakeName } from './wakename.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** Hard cap on a request body (chat text or exec-job code, plus a little JSON overhead). */
const REQUEST_BODY_LIMIT = 64 * 1024;
/** PhoneExecError code → HTTP status at the LAN edge. */
const EXEC_ERROR_STATUS = {
  bad_request: 400,
  payload_too_large: 413,
  queue_full: 409,
  not_found: 404,
  bad_state: 409,
};
/** The exec-job result route: /api/hermes/exec-jobs/<id>/result. */
const EXEC_RESULT_RE = /^\/api\/hermes\/exec-jobs\/([^/]+)\/result$/;
/** The exec-job status route: /api/hermes/exec-jobs/<id> (checked after the fixed paths). */
const EXEC_STATUS_RE = /^\/api\/hermes\/exec-jobs\/([^/]+)$/;
/** The provider-scoped agent routes: /api/agents/<id>/<view>[/<arg>]. */
const AGENT_ROUTE_RE =
  /^\/api\/agents\/([^/]+)(?:\/(sessions|cron|skills|artifacts|status|profiles|chat|mcps|connectors))(?:\/([^/]+))?$/;
/** The provider chat write route: /api/agents/<id>/chat (the agents API's only write path). */
const AGENT_CHAT_RE = /^\/api\/agents\/([^/]+)\/chat$/;
/** The session delete write route: /api/hermes/sessions/<id>/delete (POST). <id> may be empty
 * so a blank id is answered with a 400 here instead of falling through to the API's 404. */
const SESSION_DELETE_RE = /^\/api\/hermes\/sessions\/([^/]*)\/delete$/;
/** The session rename write route: /api/hermes/sessions/<id>/rename (POST); same empty-id rule. */
const SESSION_RENAME_RE = /^\/api\/hermes\/sessions\/([^/]*)\/rename$/;
/** Sanity cap on a session id and a new title at the LAN edge. */
const SESSION_ID_MAX = 200;
const SESSION_TITLE_MAX = 200;
/**
 * Settings writable from the phone on the Settings page, each with its value validator. A key
 * that is not listed here is a 400, and so is a value its validator rejects. This mirrors the
 * desktop's config writes (the sidekick menu handlers) minus their spoken chatter, and it
 * deliberately omits desktop-bound controls (overlay size, notch position, mute-while-talking,
 * speech language) and the TTS key values, which mobile hides rather than writes.
 */
const isBool = (v) => typeof v === 'boolean';
const inSet = (set) => (v) => typeof v === 'string' && set.has(v);
const LOOK_IDS = new Set(LOOKS.map(([id]) => id));
const TTS_IDS = new Set(['fish', 'gemini', 'voicestudio']);
const VOICE_MODE_IDS = new Set(VOICE_MODES);
const REPLIES_IDS = new Set(['text', 'voice']);
const FISH_MODEL_IDS = new Set(FISH_CHOICES.map((c) => c.id));
const GEMINI_MODEL_IDS = new Set(GEMINI_CHOICES.map((c) => c.id));
const GEMINI_VOICE_IDS = new Set(GEMINI_VOICES.map((v) => v.id));
const STUDIO_SPEAK_IDS = new Set(['short', 'medium', 'full']);
/** sidekick.mjs setStudioVoice: 'default' is stored as null; else charset, length, and no '..'. */
const isStudioVoice = (v) =>
  v === 'default' ||
  (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(v) && !v.includes('..'));
/** sidekick.mjs mic handler: '' (automatic) or an id of at most 300 characters. */
const isMic = (v) => v === '' || (typeof v === 'string' && v.length > 0 && v.length <= 300);
/** wakename.mjs cleanWakeName accepts it; setSettings stores the cleaned r.name (may be ''). */
const isWakeName = (v) => typeof v === 'string' && cleanWakeName(v).ok;
const isListenSecs = (v) => Number.isInteger(v) && LISTEN_SECS.includes(v);
/** key -> validator; the POSTed value must pass it. */
const SETTINGS_VALIDATORS = {
  sound: isBool,
  allowActions: isBool,
  skipAllow: isBool,
  learnSkills: isBool,
  lite: isBool,
  look: inSet(LOOK_IDS),
  voiceMode: inSet(VOICE_MODE_IDS),
  replies: inSet(REPLIES_IDS),
  tts: inSet(TTS_IDS),
  fishModel: inSet(FISH_MODEL_IDS),
  geminiModel: inSet(GEMINI_MODEL_IDS),
  geminiVoice: inSet(GEMINI_VOICE_IDS),
  studioVoice: isStudioVoice,
  studioSpeak: inSet(STUDIO_SPEAK_IDS),
  voice: isBool,
  autoListen: isBool,
  listenEvery: isBool,
  snoozeListen: isBool,
  wakeWord: isBool,
  listenSecs: isListenSecs,
  mic: isMic,
  wakeName: isWakeName,
};
/** Per-key hints for the 400 message; boolean keys fall through to "a boolean". */
const SETTING_HINTS = {
  look: `one of ${[...LOOK_IDS].join(', ')}`,
  voiceMode: 'classic or live',
  replies: 'text or voice',
  tts: 'fish, gemini, or voicestudio',
  fishModel: `one of ${[...FISH_MODEL_IDS].join(', ')}`,
  geminiModel: `one of ${[...GEMINI_MODEL_IDS].join(', ')}`,
  geminiVoice: 'a Gemini voice id',
  studioVoice: 'a VoiceStudio voice id, or "default"',
  studioSpeak: 'short, medium, or full',
  listenSecs: `one of ${LISTEN_SECS.join(', ')}`,
  wakeName: 'a wake name of 4-20 letters',
  mic: 'a microphone id, or "" for automatic',
};
const settingErrorMessage = (key) => `"${key}" must be ${SETTING_HINTS[key] ?? 'a boolean'}.`;
/** ProviderError code → HTTP status at the LAN edge. */
const PROVIDER_ERROR_STATUS = {
  bad_request: 400,
  unsupported: 400,
  provider_missing: 404,
  provider_failed: 502,
};
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/** A fresh pairing token: 32 hex characters, for the phone to present as a Bearer token. */
export const generateToken = () => crypto.randomBytes(16).toString('hex');

/** True when the request comes from this machine (loopback is exempt from the pairing token). */
export const isLoopbackRequest = (req) => {
  const addr = req.socket?.remoteAddress ?? '';
  return LOOPBACK.has(addr) || addr.startsWith('::ffff:127.');
};

/** Send one JSON body with a status; HEAD gets the headers only. The ACAO header lets the
 * cross-origin native shell read the reply; the pairing token (not the origin) is the real gate. */
const sendJson = (req, res, status, body) => {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'access-control-allow-origin': '*',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
};

/** The API error shape the mobile UI expects: { error: { code, message? } }. */
const sendError = (req, res, status, code, message) =>
  sendJson(req, res, status, { error: message ? { code, message } : { code } });

/**
 * Start the console server.
 *
 * Args:
 *   opts.port: listen port (0 picks one; address() reports the real one).
 *   opts.host: bind address; '127.0.0.1' by default, '0.0.0.0' once the user allows phone connections.
 *   opts.token: pairing token; when set, non-loopback requests must send it as a Bearer token.
 *   opts.webDir: folder served at /m (the mobile web UI); missing files 404.
 *   opts.hermes: { env, run, profile } forwarded to hermes.mjs (tests inject fixtures).
 *   opts.phoneExec: the phone-exec job queue to serve; a fresh one is created when omitted (the
 *   sidekick shares one queue between the LAN routes and the pane's protocol views).
 *   opts.version: the app version reported by /api/status.
 *   opts.isLoopback: override for tests; defaults to the socket address check.
 *   opts.log: line logger (never receives the token).
 *
 * Returns: { server, ready, address, close } — ready resolves once listening started, close() ends the server.
 */
export function startLanServer(opts = {}) {
  const {
    port = 0,
    host = '127.0.0.1',
    token = null,
    webDir = null,
    hermes = {},
    agents = {},
    phoneExec: phoneExecQueue = null,
    lanConfig = null,
    version = null,
    isLoopback = isLoopbackRequest,
    log = () => {},
  } = opts;
  const webRoot = webDir ? path.resolve(webDir) : null;
  const phoneExec = phoneExecQueue ?? createPhoneExecQueue();
  /** The options every provider view rides with: the environment plus injected adapters (tests). */
  const agentsOpts = () => ({ env: process.env, ...agents });
  /** Tail of the serialized chat queue: each agent run is appended to this chain. */
  let chatChain = Promise.resolve();

  /**
   * Read a request body as text with a hard size cap. On overflow the chunks are dropped but the
   * body keeps draining (memory stays bounded) so the 413 response can still reach the client;
   * resolves to null when the cap was exceeded.
   */
  const readBody = (req, limit) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let overflow = false;
      req.on('data', (chunk) => {
        if (overflow) return;
        size += chunk.length;
        if (size > limit) {
          overflow = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(overflow ? null : Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });

  /** Reads a POST body as parsed JSON; null when it is missing, too large, or not valid JSON. */
  const readJsonBody = async (req) => {
    const raw = await readBody(req, REQUEST_BODY_LIMIT);
    if (raw == null) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };

  /**
   * POST /api/hermes/chat: one user message to the agent, one reply back. The run is appended to
   * a per-server queue so concurrent messages from several phones execute one at a time; hermes
   * failures map to 502 with their code, like every other API route.
   */
  const handleChat = async (req, res) => {
    let raw;
    try {
      raw = await readBody(req, REQUEST_BODY_LIMIT);
    } catch {
      return sendError(req, res, 400, 'bad_request');
    }
    if (raw === null) return sendError(req, res, 413, 'payload_too_large');
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendError(req, res, 400, 'bad_request', 'Chat body must be JSON.');
    }
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text) return sendError(req, res, 400, 'bad_request', 'Missing chat text.');
    const chatOpts = { ...hermes, text };
    if (typeof body.profile === 'string' && body.profile) chatOpts.profile = body.profile;
    if (typeof body.sessionId === 'string' && body.sessionId) chatOpts.sessionId = body.sessionId;
    // Phone mode: the agent gets the execution-context instruction so it can hand code to the phone.
    if (body.execMode === 'phone') chatOpts.execMode = 'phone';
    chatChain = chatChain.then(async () => {
      try {
        const { reply, sessionId } = await chatSend(chatOpts);
        sendJson(req, res, 200, { reply, sessionId });
      } catch (error) {
        if (error instanceof HermesCliError) {
          log(`lan: hermes ${error.code}: ${error.message}`);
          sendError(req, res, 502, error.code, error.message);
        } else {
          log(`lan: chat internal: ${error?.message ?? error}`);
          sendError(req, res, 500, 'internal');
        }
      }
    });
    return chatChain;
  };

  /**
   * POST /api/agents/<id>/chat: one user message to one provider's agent, one reply back. The run
   * joins the same serialized queue as the hermes chat (the agent is a single process); provider
   * failures map to their typed status, hermes CLI failures to 502 like every other route.
   */
  const handleAgentChat = async (req, res, id) => {
    let raw;
    try {
      raw = await readBody(req, REQUEST_BODY_LIMIT);
    } catch {
      return sendError(req, res, 400, 'bad_request');
    }
    if (raw === null) return sendError(req, res, 413, 'payload_too_large');
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendError(req, res, 400, 'bad_request', 'Chat body must be JSON.');
    }
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text) return sendError(req, res, 400, 'bad_request', 'Missing chat text.');
    const msg = { view: 'chatSend', provider: id, text };
    if (typeof body.profile === 'string' && body.profile) msg.profile = body.profile;
    if (typeof body.sessionId === 'string' && body.sessionId) msg.sessionId = body.sessionId;
    if (body.execMode === 'phone') msg.execMode = 'phone';
    chatChain = chatChain.then(async () => {
      try {
        const r = await agentView(id, 'chatSend', msg, agentsOpts());
        if (r?.error) return sendError(req, res, 400, r.error.code, r.error.message);
        sendJson(req, res, 200, { reply: r.reply, sessionId: r.sessionId ?? null });
      } catch (error) {
        if (error instanceof ProviderError) {
          log(`lan: agent ${id} ${error.code}: ${error.message}`);
          return sendError(
            req,
            res,
            PROVIDER_ERROR_STATUS[error.code] ?? 500,
            error.code,
            error.hint ? `${error.message} ${error.hint}` : error.message,
          );
        }
        if (error instanceof HermesCliError) {
          log(`lan: hermes ${error.code}: ${error.message}`);
          return sendError(req, res, 502, error.code, error.message);
        }
        log(`lan: agent chat internal: ${error?.message ?? error}`);
        return sendError(req, res, 500, 'internal');
      }
    });
    return chatChain;
  };

  /** Maps a PhoneExecError to its HTTP status and sends it; anything else is an internal 500. */
  const sendExecError = (req, res, error) => {
    if (error instanceof PhoneExecError)
      return sendError(req, res, EXEC_ERROR_STATUS[error.code] ?? 400, error.code, error.message);
    log(`lan: exec internal: ${error?.message ?? error}`);
    return sendError(req, res, 500, 'internal');
  };

  /**
   * POST /api/hermes/exec-jobs: enqueue an agent-authored snippet for phone execution. The queue
   * decides the outcome (bad_request / payload_too_large / queue_full); success is { jobId }.
   */
  const handleExecEnqueue = async (req, res) => {
    let raw;
    try {
      raw = await readBody(req, REQUEST_BODY_LIMIT);
    } catch {
      return sendError(req, res, 400, 'bad_request');
    }
    if (raw === null) return sendError(req, res, 413, 'payload_too_large');
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendError(req, res, 400, 'bad_request', 'Exec-job body must be JSON.');
    }
    try {
      return sendJson(req, res, 200, {
        jobId: phoneExec.enqueue({
          code: typeof body?.code === 'string' ? body.code : '',
          lang: body?.lang,
          source: body?.source === 'pane' ? 'pane' : 'phone',
          sessionId: body?.sessionId,
          profile: body?.profile,
        }).jobId,
      });
    } catch (error) {
      return sendExecError(req, res, error);
    }
  };

  /** POST /api/hermes/exec-jobs/claim: one phone takes every pending job (single-consumer delivery). */
  const handleExecClaim = (req, res) => sendJson(req, res, 200, { jobs: phoneExec.pending() });

  /**
   * POST /api/hermes/exec-jobs/<id>/result: the executing phone reports what happened; an unknown
   * id is 404 and a job that is not running (unclaimed, finished, expired) is 409.
   */
  const handleExecResult = async (req, res, jobId) => {
    let raw;
    try {
      raw = await readBody(req, REQUEST_BODY_LIMIT);
    } catch {
      return sendError(req, res, 400, 'bad_request');
    }
    if (raw === null) return sendError(req, res, 413, 'payload_too_large');
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendError(req, res, 400, 'bad_request', 'Result body must be JSON.');
    }
    try {
      return sendJson(req, res, 200, {
        state: phoneExec.submitResult({
          jobId,
          ok: body?.ok === true,
          stdout: typeof body?.stdout === 'string' ? body.stdout : '',
          error: typeof body?.error === 'string' ? body.error : null,
          durationMs: body?.durationMs,
        }).state,
      });
    } catch (error) {
      return sendExecError(req, res, error);
    }
  };

  /** GET /api/hermes/exec-jobs/<id>: the enqueuing console polls until the job reaches a terminal state. */
  const handleExecStatus = (req, res, jobId) => {
    const state = phoneExec.status(jobId);
    if (state.state === 'unknown') return sendError(req, res, 404, 'not_found', 'No such job.');
    return sendJson(req, res, 200, state);
  };

  /**
   * POST /api/hermes/sessions/<id>/delete: delete one session (the Sessions page's delete).
   * The body may carry { profile } to pin the store; hermes failures map to 502 via api()'s
   * catch, and a blank or oversized id is a 400 before anything spawns.
   */
  const handleSessionDelete = async (req, res, id) => {
    if (!id || id.length > SESSION_ID_MAX)
      return sendError(req, res, 400, 'bad_request', 'Missing or oversized session id.');
    const body = await readJsonBody(req);
    const opts = { ...hermes };
    if (body != null && typeof body.profile === 'string' && body.profile)
      opts.profile = body.profile;
    await deleteSessionAnywhere(id, opts);
    return sendJson(req, res, 200, { ok: true });
  };

  /**
   * POST /api/hermes/sessions/<id>/rename: give one session a new title. The body is
   * { title, profile? }; the title must be a non-empty string of a sane length (400 otherwise).
   */
  const handleSessionRename = async (req, res, id) => {
    if (!id || id.length > SESSION_ID_MAX)
      return sendError(req, res, 400, 'bad_request', 'Missing or oversized session id.');
    const body = await readJsonBody(req);
    const title = typeof body?.title === 'string' ? body.title.trim() : '';
    if (!title) return sendError(req, res, 400, 'bad_request', 'A new title is required.');
    if (title.length > SESSION_TITLE_MAX)
      return sendError(req, res, 400, 'bad_request', 'The new title is too long.');
    const opts = { ...hermes };
    if (typeof body.profile === 'string' && body.profile) opts.profile = body.profile;
    await renameSession(id, title, opts);
    return sendJson(req, res, 200, { ok: true, id, title });
  };

  /** One API route result as JSON, with hermes failures normalised to 502. */
  const api = async (req, res, pathname, query) => {
    const hermesOpts = { ...hermes };
    try {
      if (pathname === '/api/status') {
        return sendJson(req, res, 200, {
          ok: true,
          version,
          hermes: await hermesPresence(hermesOpts),
        });
      }
      if (pathname === '/api/hermes/profiles') {
        return sendJson(req, res, 200, { profiles: await listProfiles(hermesOpts) });
      }
      const profileMatch = /^\/api\/hermes\/profiles\/([^/]+)$/.exec(pathname);
      if (profileMatch) {
        return sendJson(req, res, 200, { profile: await profileInfo(profileMatch[1], hermesOpts) });
      }
      if (pathname === '/api/hermes/sessions') {
        const limit = Number(query.get('limit')) || 20;
        const source = query.get('source') || undefined;
        const profile = query.get('profile') || undefined;
        // No profile filter: every profile's sessions merged newest-first — the phone's default.
        if (profile) {
          const sessOpts = { ...hermesOpts };
          sessOpts.profile = profile;
          return sendJson(req, res, 200, {
            sessions: await listSessions({ limit, source, ...sessOpts }),
          });
        }
        const all = await listAllSessions({ limit, source, ...hermesOpts });
        return sendJson(req, res, 200, { sessions: all.sessions, warnings: all.warnings });
      }
      // The Sessions page's write paths: delete and rename. Checked before the GET detail
      // route (its <id> segment cannot contain a slash, so there is no overlap either way).
      const sessionDeleteMatch = SESSION_DELETE_RE.exec(pathname);
      if (sessionDeleteMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        // await (not a bare return): a returned promise settles outside the try/catch below.
        return await handleSessionDelete(req, res, sessionDeleteMatch[1]);
      }
      const sessionRenameMatch = SESSION_RENAME_RE.exec(pathname);
      if (sessionRenameMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return await handleSessionRename(req, res, sessionRenameMatch[1]);
      }
      const sessionMatch = /^\/api\/hermes\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        // ?profile= pins the store; without it the export searches every profile for the id.
        const detailOpts = { ...hermesOpts };
        const qProfile = query.get('profile');
        if (qProfile) detailOpts.profile = qProfile;
        const { session, messages } = await exportSessionAnywhere(sessionMatch[1], detailOpts);
        return sendJson(req, res, 200, { session, messages });
      }
      if (pathname === '/api/hermes/cron') {
        const all = query.get('all') !== '0';
        const cronOpts = { ...hermesOpts };
        const profile = query.get('profile');
        if (profile) cronOpts.profile = profile;
        return sendJson(req, res, 200, await listCron({ all, ...cronOpts }));
      }
      const cronMatch = /^\/api\/hermes\/cron\/([^/]+)$/.exec(pathname);
      if (cronMatch) {
        const cronOpts = { ...hermesOpts };
        const profile = query.get('profile');
        if (profile) cronOpts.profile = profile;
        const listing = await listCron(cronOpts);
        const job = listing.jobs.find((j) => j.id === cronMatch[1]) ?? null;
        const runs = job ? await cronRuns(job.id, cronOpts) : [];
        return sendJson(req, res, 200, { job, runs });
      }
      if (pathname === '/api/hermes/status') {
        const cronOpts = { ...hermesOpts };
        const profile = query.get('profile');
        if (profile) cronOpts.profile = profile;
        return sendJson(req, res, 200, await cronStatus(cronOpts));
      }
      // The Home page's Hermes card: presence, the gateway's state and recent sessions across
      // every profile — the same shape the desktop panel's Home shows (sidekick refreshHomeHermes).
      if (pathname === '/api/hermes/home') {
        const [presence, gateway, recent] = await Promise.all([
          hermesPresence(hermesOpts).catch(() => null),
          cronStatus(hermesOpts).catch(() => null),
          listAllSessions({ limit: 6, ...hermesOpts }).catch(() => ({ sessions: [] })),
        ]);
        return sendJson(req, res, 200, {
          found: !!presence?.found,
          version: presence?.version ?? null,
          gateway: gateway
            ? {
                running: !!gateway.gatewayRunning,
                pid: gateway.pid ?? null,
                heartbeat: gateway.heartbeat ?? null,
              }
            : null,
          recent: (recent?.sessions ?? []).slice(0, 6).map((s) => ({
            id: s.id ?? null,
            title: s.title ?? '(untitled)',
            profile: s.profile ?? null,
            lastActive: s.lastActive ?? null,
          })),
        });
      }
      // The Memory page: the app's own learned facts and open commitments (store.mjs — the same
      // store the desktop panel reads), and one profile's MEMORY.md read on demand.
      if (pathname === '/api/memory/facts') {
        return sendJson(req, res, 200, { facts: listFacts() });
      }
      if (pathname === '/api/memory/commitments') {
        return sendJson(req, res, 200, { commitments: openCommitments() });
      }
      if (pathname === '/api/hermes/memory') {
        const name = String(query.get('profile') ?? '')
          .trim()
          .slice(0, 100);
        if (!name || !/^[A-Za-z0-9._-]+$/.test(name))
          return sendError(req, res, 400, 'bad_request', 'Choose a profile first.');
        const info = await profileInfo(name, hermesOpts);
        if (!info?.path)
          return sendError(
            req,
            res,
            404,
            'not_found',
            `The ${name} profile has no path on this computer.`,
          );
        try {
          const text = await fs.promises.readFile(
            path.join(info.path, 'memories', 'MEMORY.md'),
            'utf8',
          );
          return sendJson(req, res, 200, { profile: name, text: text.slice(0, 200_000) });
        } catch (error) {
          if (error?.code === 'ENOENT') return sendJson(req, res, 200, { profile: name, text: '' });
          throw error;
        }
      }
      // The Model page's backend read/write: the desktop chat's effective Hermes backend. A
      // phone picking a profile or model changes the desktop chat from its next turn on.
      if (pathname === '/api/backend') {
        if (!lanConfig)
          return sendError(req, res, 501, 'unsupported', 'Backend control is unavailable.');
        return sendJson(req, res, 200, lanConfig.readBackend());
      }
      if (pathname === '/api/backend/profile' || pathname === '/api/backend/model') {
        if (!lanConfig)
          return sendError(req, res, 501, 'unsupported', 'Backend control is unavailable.');
        const body = await readJsonBody(req);
        if (body == null || typeof body !== 'object')
          return sendError(req, res, 400, 'bad_request', 'A JSON body is required.');
        if (pathname === '/api/backend/profile') lanConfig.setProfile(body.profile);
        else lanConfig.setModel(body.model);
        return sendJson(req, res, 200, lanConfig.readBackend());
      }
      // The Model page's catalog: the models Hermes's own cache offers (the `hermes model` picker's
      // list), flattened to ids — the same list the desktop Model page shows.
      if (pathname === '/api/model/catalog') {
        return sendJson(
          req,
          res,
          200,
          await backendModels('hermes', { env: hermes.env ?? process.env }),
        );
      }
      // The What's new page's change log, read from the panel's whatsnew.json at the web root.
      if (pathname === '/api/whatsnew') {
        let updates = [];
        try {
          if (webRoot) {
            const parsed = JSON.parse(
              await fs.promises.readFile(path.join(webRoot, 'whatsnew.json'), 'utf8'),
            );
            if (Array.isArray(parsed?.updates)) updates = parsed.updates;
          }
        } catch {
          updates = [];
        }
        return sendJson(req, res, 200, { updates });
      }
      // The General (Settings) page: read the desktop's settings, or write the phone-writable
      // subset. Validation lives here so a typo'd key is a 400, not a silent no-op.
      if (pathname === '/api/settings') {
        if (!lanConfig)
          return sendError(req, res, 501, 'unsupported', 'Settings control is unavailable.');
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (body == null || typeof body !== 'object' || Array.isArray(body))
            return sendError(req, res, 400, 'bad_request', 'A JSON object is required.');
          for (const [key, value] of Object.entries(body)) {
            const validate = SETTINGS_VALIDATORS[key];
            if (!validate)
              return sendError(req, res, 400, 'bad_request', `Unknown setting "${key}".`);
            if (!validate(value))
              return sendError(req, res, 400, 'bad_request', settingErrorMessage(key));
          }
          try {
            await lanConfig.setSettings(body);
          } catch (err) {
            // setSettings throws a typed error for the one guarded write (spoken replies with
            // no TTS key on the computer); anything else is a genuine failure.
            return sendError(
              req,
              res,
              Number.isInteger(err?.statusCode) ? err.statusCode : 500,
              typeof err?.code === 'string' ? err.code : 'internal',
              err?.message ?? 'Settings write failed.',
            );
          }
        }
        return sendJson(req, res, 200, lanConfig.readSettings());
      }
      // The provider-scoped agent API: /api/agents/providers and /api/agents/<id>/<view>[/<arg>].
      if (pathname === '/api/agents/providers')
        return sendJson(req, res, 200, { providers: await listProviders(agentsOpts()) });
      const agentMatch = AGENT_ROUTE_RE.exec(pathname);
      if (agentMatch) {
        const [, id, view, arg] = agentMatch;
        const msg = { provider: id };
        const limit = Number(query.get('limit'));
        if (limit > 0) msg.limit = limit;
        const qProfile = query.get('profile');
        if (qProfile) msg.profile = qProfile;
        if (view === 'sessions' && arg) {
          msg.sessionId = arg;
          return sendJson(req, res, 200, await agentView(id, 'session', msg, agentsOpts()));
        }
        if (view === 'cron' && arg) {
          msg.jobId = arg;
          return sendJson(req, res, 200, await agentView(id, 'cronJob', msg, agentsOpts()));
        }
        return sendJson(req, res, 200, await agentView(id, view, msg, agentsOpts()));
      }
      return sendError(req, res, 404, 'not_found');
    } catch (error) {
      if (error instanceof ProviderError) {
        log(`lan: agent ${error.code}: ${error.message}`);
        return sendError(
          req,
          res,
          PROVIDER_ERROR_STATUS[error.code] ?? 500,
          error.code,
          error.hint ? `${error.message} ${error.hint}` : error.message,
        );
      }
      if (error instanceof HermesCliError) {
        log(`lan: hermes ${error.code}: ${error.message}`);
        return sendError(req, res, 502, error.code, error.message);
      }
      log(`lan: internal: ${error?.message ?? error}`);
      return sendError(req, res, 500, 'internal');
    }
  };

  /** A static file under webDir for a /m/... path; traversal attempts and misses 404. */
  const staticFile = (req, res, pathname) => {
    if (!webRoot) return sendError(req, res, 404, 'not_found');
    let rel;
    try {
      rel = decodeURIComponent(pathname === '/m' ? '/' : pathname.slice(2));
    } catch {
      return sendError(req, res, 400, 'bad_path');
    }
    if (rel.includes('\0')) return sendError(req, res, 400, 'bad_path');
    const file = path.resolve(
      webRoot,
      rel.replace(/^\/+/, '') === '' ? 'index.html' : rel.replace(/^\/+/, ''),
    );
    const root = webRoot.endsWith(path.sep) ? webRoot : webRoot + path.sep;
    if (file !== webRoot && !file.startsWith(root)) return sendError(req, res, 404, 'not_found');
    fs.readFile(file, (error, data) => {
      if (error) return sendError(req, res, 404, 'not_found');
      res.writeHead(200, {
        'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'content-length': data.length,
        'cache-control': 'no-cache',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  };

  const server = http.createServer((req, res) => {
    let pathname;
    let query;
    try {
      const url = new URL(req.url ?? '/', 'http://lan.internal');
      pathname = url.pathname;
      query = url.searchParams;
    } catch {
      return sendError(req, res, 400, 'bad_path');
    }
    // CORS preflight for the native Tauri shell: its webview origin (tauri.localhost / tauri://)
    // is cross-origin to http://<desktop-ip>:<port>, and every API call carries an Authorization
    // and/or Content-Type header, so the browser sends an OPTIONS preflight first. Answer it here,
    // before the method gate below (which would otherwise 405 it). Security rationale: the Bearer
    // token check further down still gates every non-loopback /api/* call, so `ACAO: *` lets an
    // arbitrary web page *reach* the server but read nothing without the 32-hex pairing token,
    // which is handed out exactly once via the panel QR (lancontrol.mjs) and never logged. The
    // write allowlist is untouched — OPTIONS handling is added above it, and no new POST routes
    // appear. Loopback stays token-exempt, so desktop-local tooling and the tests are unaffected.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, accept',
        'access-control-max-age': '600',
        'cache-control': 'no-store',
      });
      return res.end();
    }
    // Read-only everywhere except the write paths: the chat routes, the session delete/rename
    // writes, and the exec-job relay.
    const isExecWrite =
      pathname === '/api/hermes/exec-jobs' ||
      pathname === '/api/hermes/exec-jobs/claim' ||
      EXEC_RESULT_RE.test(pathname);
    const isSessionWrite = SESSION_DELETE_RE.test(pathname) || SESSION_RENAME_RE.test(pathname);
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      !(
        req.method === 'POST' &&
        (pathname === '/api/hermes/chat' ||
          isExecWrite ||
          isSessionWrite ||
          AGENT_CHAT_RE.test(pathname) ||
          pathname === '/api/backend/profile' ||
          pathname === '/api/backend/model' ||
          pathname === '/api/settings')
      )
    ) {
      return sendError(req, res, 405, 'method_not_allowed');
    }
    if (pathname === '/') {
      res.writeHead(302, { location: '/m/' });
      return res.end();
    }
    if (pathname.startsWith('/api/')) {
      if (token && !isLoopback(req) && req.headers.authorization !== `Bearer ${token}`) {
        log('lan: rejected a request without the pairing token');
        return sendError(req, res, 401, 'unauthorized');
      }
      if (pathname === '/api/hermes/chat') {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return handleChat(req, res);
      }
      const agentChatMatch = AGENT_CHAT_RE.exec(pathname);
      if (agentChatMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return handleAgentChat(req, res, agentChatMatch[1]);
      }
      if (pathname === '/api/hermes/exec-jobs' && req.method === 'POST')
        return handleExecEnqueue(req, res);
      if (pathname === '/api/hermes/exec-jobs/claim' && req.method === 'POST')
        return handleExecClaim(req, res);
      const execResultMatch = EXEC_RESULT_RE.exec(pathname);
      if (execResultMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return handleExecResult(req, res, execResultMatch[1]);
      }
      const execStatusMatch = EXEC_STATUS_RE.exec(pathname);
      if (execStatusMatch) return handleExecStatus(req, res, execStatusMatch[1]);
      return api(req, res, pathname, query);
    }
    if (pathname === '/m' || pathname.startsWith('/m/')) return staticFile(req, res, pathname);
    return sendError(req, res, 404, 'not_found');
  });

  server.listen(port, host);
  server.on('error', (error) => log(`lan: server error: ${error.message}`));
  const ready = new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  ready.catch(() => {}); // an awaited ready still sees the error; an unawaited one never warns
  return {
    server,
    ready,
    /** The bound address (port is real once listening has started). */
    address: () => server.address(),
    /** Stop the server, drop keep-alive connections, and wait for it to finish. */
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
