// lan.mjs — the desktop's LAN server: it serves the Hermes console API (hermes.mjs) and the mobile web UI
// (showcase/mobileweb, served at /m) to the phone app. Loopback-only by default; binding the LAN interface is an
// explicit choice that comes with a Bearer pairing token, and the token is never logged. No new dependencies:
// node:http plus the static files as they are. The write paths are the chat (POST /api/hermes/chat — serialized,
// the agent is a single process), the streaming chat (POST /api/hermes/chat/stream — the same queue, NDJSON
// deltas over the response body), the gateway prompt answering (POST /api/hermes/chat/prompt and .../ack, plus
// the restore read GET /api/hermes/chat/prompts), the session delete/rename writes (POST
// /api/hermes/sessions/<id>/delete and .../rename), the phone-exec job relay (POST /api/hermes/exec-jobs,
// .../claim and .../<id>/result, plus a status GET — the relay hands agent-authored code to the phone and
// never reaches the agent itself), the cron writes (POST /api/hermes/cron, .../validate, .../instantiate,
// .../<id>/action and .../<id>/fire, plus the blueprint/targets reads — every one gateway-backed, delete
// behind confirm:true), and the abilities writes (POST /api/hermes/mcp/<name>/{enabled,test,delete} and
// /api/hermes/skills/<name>/{enabled,locked} — MCP delete behind confirm:true, no env ever rides the wire).
// The wave-2 settings pages added the Shortcuts page's read/write (GET/POST /api/shortcuts), the
// clone-a-voice upload (POST /api/voice/clone — base64 samples, capped far above the chat body),
// the gateway config group (GET/POST /api/gateway/config) and the Memory page's writes
// (POST /api/memory/facts/<id>/forget, /api/memory/forget-all, /api/memory/commitments/<id>/{done,drop}).
// The S2 desktop-parity pass added the last four desktop use cases: the Sessions Usage card's read
// (GET /api/hermes/usage?days=7|30|90 — the gateway's analytics REST through getGateway), the chat
// activity/task strip's read (GET /api/hermes/activity?sessionId= — process.list/subagent.list plus
// the resume's todo seed through the same gateway), chat attachments (the attachments array on
// /api/hermes/chat and .../stream — staged by gatewayChatTurn exactly like the desktop's + menu),
// and the Workspace/git card family (GET /api/git/status, GET /api/git/diff and the safety-gated
// writes POST /api/git/{commit,push,pr} — the git workspace arrives through opts.git or
// lanConfig.git; without one the family answers 501 unsupported, the shortcuts precedent, until
// the follow-up wiring pass hands sidekick.mjs's gitWorkspace through).
// Tests in test/lan.test.mjs drive it with real HTTP on an ephemeral port and a fixture hermes runner.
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
import {
  CRON_CREATE_FIELDS,
  CRON_UPDATE_FIELDS,
  analyticsUsageRest,
  configGetRest,
  configSetFieldRest,
  cronDeliveryTargetsRest,
  cronFireRest,
  cronJobActionRest,
  gatewaySessionActivity,
  instantiateCronBlueprintRest,
  listCronBlueprintsRest,
  mcpRemoveRest,
  mcpSetEnabledRest,
  mcpTestRest,
  pickCronFields,
  saveCronJobRest,
  skillsSetEnabledRest,
  skillsSetLockedRest,
} from './hermes-gateway.mjs';
import { PhoneExecError, createPhoneExecQueue } from './phoneexec.mjs';
import { ProviderError } from './agenterror.mjs';
import { agentView, listProviders } from './agentregistry.mjs';
import { clearFacts, forgetFact, listFacts, openCommitments, updateCommitment } from './store.mjs';
import { backendModels } from './agentbackends.mjs';
import { LOOKS } from './looks.mjs';
import { VOICE_MODES } from './voicemode.mjs';
import { LISTEN_SECS } from './speech.mjs';
import { FISH_CHOICES } from './fish.mjs';
import { GEMINI_CHOICES, GEMINI_VOICES } from './gemini.mjs';
import { cleanWakeName } from './wakename.mjs';
import { linuxSession, seesPointer } from './platform.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** Hard cap on a request body (chat text or exec-job code, plus a little JSON overhead). */
const REQUEST_BODY_LIMIT = 64 * 1024;
/** Cap on a voice-clone upload: the desktop refuses samples over 25 MB, whose base64 is ≈35 MB —
 * this leaves room for the JSON envelope and a second smaller sample. */
const CLONE_BODY_LIMIT = 36 * 1024 * 1024;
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
/** The cron write routes: POST /api/hermes/cron/<id>/action and .../fire (<id> carries no slash). */
const CRON_ACTION_RE = /^\/api\/hermes\/cron\/([^/]+)\/action$/;
const CRON_FIRE_RE = /^\/api\/hermes\/cron\/([^/]+)\/fire$/;
/** The abilities write routes: POST /api/hermes/mcp/<name>/{enabled,test,delete} and
 * /api/hermes/skills/<name>/{enabled,locked} (<name> is the percent-encoded path segment). */
const MCP_WRITE_RE = /^\/api\/hermes\/mcp\/([^/]+)\/(enabled|test|delete)$/;
const SKILL_WRITE_RE = /^\/api\/hermes\/skills\/([^/]+)\/(enabled|locked)$/;
/** The Memory page's write routes: POST /api/memory/facts/<id>/forget, /api/memory/forget-all
 * and POST /api/memory/commitments/<id>/{done,drop} — the desktop's forget/done/drop menu ids. */
const MEMORY_FORGET_RE = /^\/api\/memory\/facts\/([^/]+)\/forget$/;
const MEMORY_COMMITMENT_RE = /^\/api\/memory\/commitments\/([^/]+)\/(done|drop)$/;
/** The Shortcuts page's wire keys: talk/write carry lowercase 'mod+mod' pair ids ('off' for
 * write), summon/snap/list carry accelerators in wire form — the bridge validates the pairs and
 * collisions (applyKeys), the edge only the shape. */
const SHORTCUT_FIELDS = new Set(['talk', 'write', 'summon', 'snap', 'list']);
const PAIR_ID_RE = /^[a-z]+\+[a-z]+$/;
/** Cron action verbs the edge accepts — mirrors CRON_ACTIONS in hermes-gateway.mjs (which is
 * not exported); anything else is a local bad_request, never sent. */
const CRON_VERBS = new Set(['pause', 'resume', 'trigger', 'cancel', 'delete']);
/** The canonical approval choices (contracts/prompt_voice.py) — used when the frame offers none. */
const APPROVAL_CHOICES = ['once', 'session', 'always', 'deny'];
/** The canonical clarify-surface fence keys: they must NEVER ride a prompt-respond body (the
 * gateway's params models are extra="forbid"), and the restore route never emits them. */
const FORBIDDEN_PROMPT_KEYS = ['prompt_id', 'execution_generation'];
/** Control characters (C0 + DEL) — never allowed in a prompt id, an ack id, or an abilities name. */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
/** The prompt/ack id cap (the gateway mints "srq-" + 12 hex ids; the cap only bounds memory). */
const PROMPT_ID_MAX = 200;
/** A clarify lock answer's cap (§4.3): multi-select answers are a JSON array string of labels —
 * the client builds it, the server length-caps it. */
const CLARIFY_ANSWER_MAX = 4000;
/** Delivered-but-unanswered prompts are swept at 10 minutes: the gateway's own clarify deadline
 * is 300 s, so the TTL only bounds the map's memory. */
const DELIVERED_PROMPT_TTL_MS = 10 * 60 * 1000;
/** The chat stream's knobs (§2.1/§3.3/§3.4): the 15 s ping cadence and the 256 KB pending-byte
 * guard past which the frame writer coalesces adjacent deltas into single frames. */
const STREAM_PING_MS = 15_000;
export const STREAM_PENDING_LIMIT = 256 * 1024;
/** Per-field caps for the cron write edge (§2.3/§7): the edge caps sizes and gives mobile-friendly
 * 400 copy; saveCronJobRest re-whitelists, so no derived/runtime key ever rides. */
const CRON_FIELD_CAPS = {
  name: 120,
  prompt: 8000,
  schedule: 200,
  deliver: 120,
  model: 300,
  provider: 300,
  base_url: 300,
  script: 8000,
  timezone: 64,
};
/** A gateway-REST typed failure code → HTTP status at the LAN edge (§2.5); anything unmapped
 * (rest_unreachable, rest_unavailable, ...) is a 500 internal — the real code rides the log. */
const GATEWAY_ERROR_STATUS = {
  gateway_unavailable: 503,
  confirm_required: 400,
  rest_conflict: 409,
  rest_not_found: 404,
  not_found: 404,
  bad_request: 400,
};
/**
 * The abilities name rule (§2.4): decode the percent-encoded path segment, trim, require 1..200
 * characters, reject control characters/newlines and '..'. A rejected name is a 400 with ZERO
 * wire calls. (A bare ".." path segment never reaches a route — the URL parser resolves it
 * before the regex sees it — but a name carrying ".." is rejected by name.)
 */
const abilitiesNameOf = (rawSegment) => {
  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  if (decoded.includes('..') || CONTROL_CHARS_RE.test(decoded)) return null;
  const name = decoded.trim();
  if (!name || name.length > 200) return null;
  return name;
};
/** The Usage card's window picks — the desktop's picker offers exactly 7/30/90 days. */
const USAGE_WINDOWS = new Set([7, 30, 90]);
/**
 * The chat attachment rule (S2 parity): one message carries at most 8 attachments, each a plain
 * object of kind image/file/paste/url — the phone parity spec §5.13 drops the desktop's folder
 * kind. An image or file needs a path on the computer (the gateway's attach RPCs take paths, so
 * a phone file pick cannot satisfy one until the upload bridge lands — the edge refuses loudly
 * rather than letting the turn silently drop it, the agenthermes B4 precedent); a url needs an
 * http(s) URL; a paste needs nothing. Only whitelisted keys are ever rebuilt (never spread).
 */
const ATTACH_MAX = 8;
const ATTACH_PATH_MAX = 4096;
const ATTACH_NAME_MAX = 200;
const ATTACH_URL_MAX = 2000;
const ATTACH_URL_RE = /^https?:\/\//i;
const ATTACH_KINDS = new Set(['image', 'file', 'paste', 'url']);
/**
 * Validates one chat body's attachments array. Returns { attachments: [...] } (whitelist-rebuilt,
 * empty when the body carried none) or { error: message } for the edge's 400 — zero wire calls.
 */
function parseAttachments(raw) {
  if (raw == null) return { attachments: [] };
  if (!Array.isArray(raw)) return { error: 'Attachments must be an array.' };
  if (raw.length > ATTACH_MAX) return { error: `At most ${ATTACH_MAX} attachments per message.` };
  const attachments = [];
  for (const a of raw) {
    if (a == null || typeof a !== 'object' || Array.isArray(a))
      return { error: 'Each attachment must be an object.' };
    const kind = typeof a.kind === 'string' ? a.kind : '';
    if (!ATTACH_KINDS.has(kind))
      return {
        error:
          kind === 'folder'
            ? 'Folder attachments are not available from the phone.'
            : 'Each attachment needs a kind of image, file, paste or url.',
      };
    if (kind === 'paste') {
      attachments.push({ kind });
      continue;
    }
    if (kind === 'url') {
      const url = typeof a.url === 'string' ? a.url.trim() : '';
      if (url === '' || url.length > ATTACH_URL_MAX || CONTROL_CHARS_RE.test(url))
        return { error: 'A link attachment needs an http(s) URL.' };
      if (!ATTACH_URL_RE.test(url)) return { error: 'A link attachment needs an http(s) URL.' };
      attachments.push({ kind, url });
      continue;
    }
    // image | file: the path is what the computer's gateway attaches; the name is a label only.
    const path = typeof a.path === 'string' ? a.path.trim() : '';
    if (path === '' || path.length > ATTACH_PATH_MAX || CONTROL_CHARS_RE.test(path))
      return {
        error:
          'A photo or file attachment needs a path on the computer — the phone cannot hand over its files yet; attach a link or paste the desktop clipboard instead.',
      };
    if (a.name != null && (typeof a.name !== 'string' || a.name.length > ATTACH_NAME_MAX))
      return { error: 'An attachment name must be a short string.' };
    if (typeof a.name === 'string' && CONTROL_CHARS_RE.test(a.name))
      return { error: 'An attachment name must be a short string.' };
    attachments.push({ kind, path, ...(typeof a.name === 'string' ? { name: a.name } : {}) });
  }
  return { attachments };
}
/** The git write bodies' caps (S2): the commit message, the PR title and the PR body. */
const GIT_MESSAGE_MAX = 4000;
const GIT_TITLE_MAX = 200;
const GIT_BODY_MAX = 8000;
/** The git write routes: POST /api/git/{commit,push,pr} (the status/diff reads are GETs). */
const GIT_WRITE_PATHS = new Set(['/api/git/commit', '/api/git/push', '/api/git/pr']);
/**
 * Settings writable from the phone on the Settings page, each with its value validator. A key
 * that is not listed here is a 400, and so is a value its validator rejects. This mirrors the
 * desktop's config writes (the sidekick menu handlers) minus their spoken chatter. The mobile UI
 * port added the keys the Appearance/Speaking/General pages write (size, speechVolume, notch,
 * gameMode, login); still deliberately omitted are the desktop-bound controls (mute-while-
 * talking, speech language) and the TTS key values, which mobile hides rather than writes.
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
/** sidekick.mjs SIZES: the cursor size needs the pointer visible over other apps (Wayland: no). */
const POINTER_SESSION = process.platform === 'linux' ? linuxSession() : '';
const SIZE_IDS = new Set([
  'default',
  'small',
  ...(seesPointer(process.platform, POINTER_SESSION) ? ['cursor'] : []),
]);
const NOTCH_IDS = new Set(['off', 'drop', 'spread']);
/** sidekick.mjs speechvolume: the menu clamps; the edge refuses anything off the 0-100 ladder. */
const isSpeechVolume = (v) => Number.isInteger(v) && v >= 0 && v <= 100;
/** key -> validator; the POSTed value must pass it. */
const SETTINGS_VALIDATORS = {
  sound: isBool,
  allowActions: isBool,
  skipAllow: isBool,
  learnSkills: isBool,
  lite: isBool,
  notch: inSet(NOTCH_IDS),
  gameMode: isBool,
  login: isBool,
  look: inSet(LOOK_IDS),
  size: inSet(SIZE_IDS),
  voiceMode: inSet(VOICE_MODE_IDS),
  replies: inSet(REPLIES_IDS),
  tts: inSet(TTS_IDS),
  fishModel: inSet(FISH_MODEL_IDS),
  geminiModel: inSet(GEMINI_MODEL_IDS),
  geminiVoice: inSet(GEMINI_VOICE_IDS),
  studioVoice: isStudioVoice,
  studioSpeak: inSet(STUDIO_SPEAK_IDS),
  speechVolume: isSpeechVolume,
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
  size: `one of ${[...SIZE_IDS].join(', ')}`,
  notch: 'off, drop, or spread',
  speechVolume: 'a whole percentage from 0 to 100',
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
 * The NDJSON frame writer for the chat stream (§3.2-§3.3). Frames append in arrival order; the
 * pending-byte counter guards memory: past `limit` (256 KB by default) the writer coalesces runs
 * of adjacent deltas into single frames — text order never changes — and a full kernel buffer
 * (write() === false) pauses until the drain callback handed to onPause fires. Terminal frames
 * (done/error) always flush so the stream can end. close() ends the response (end) once the
 * queue drains; dispose() abandons it (the client is gone — the turn itself is not cancelled).
 */
export function createFrameWriter({ limit = STREAM_PENDING_LIMIT, write, end, onPause } = {}) {
  const queue = []; // [{frame, bytes}] in arrival order
  let pendingBytes = 0;
  let paused = false; // the kernel buffer is full; waiting for the drain callback
  let closing = false; // close() ran; end once the queue drains
  let finished = false; // ended or disposed; no more writes
  const sizeOf = (frame) => Buffer.byteLength(JSON.stringify(frame) + '\n');
  /** One frame out of the queue: past the byte limit the head run of adjacent deltas merges
   * into a single delta frame (order preserved); otherwise frames go out one by one. */
  const takeBatch = () => {
    if (pendingBytes > limit && queue[0].frame.t === 'delta') {
      let text = '';
      let bytes = 0;
      let n = 0;
      while (n < queue.length && queue[n].frame.t === 'delta') {
        text += queue[n].frame.text;
        bytes += queue[n].bytes;
        n += 1;
      }
      queue.splice(0, n);
      pendingBytes -= bytes;
      return { t: 'delta', text };
    }
    const [one] = queue.splice(0, 1);
    pendingBytes -= one.bytes;
    return one.frame;
  };
  const pump = () => {
    if (finished || paused) return;
    while (queue.length) {
      if (write(takeBatch()) === false) {
        paused = true;
        onPause?.(resume);
        return;
      }
    }
    if (closing) finish();
  };
  const resume = () => {
    paused = false;
    pump();
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    end?.();
  };
  return {
    enqueue(frame) {
      if (finished) return;
      const bytes = sizeOf(frame);
      queue.push({ frame, bytes });
      pendingBytes += bytes;
      pump();
    },
    /** No more frames: flush whatever is queued, then end the response. */
    close() {
      if (finished) return;
      closing = true;
      pump();
    },
    /** Abandon the stream (the client is gone): no more writes, and no end call. */
    dispose() {
      finished = true;
    },
  };
}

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
 *   opts.lanConfig: the sidekick's config bridge — { readBackend, setProfile, setModel,
 *   readSettings, setSettings } for the Model/Settings pages, plus the wave-2 pages' optional
 *   methods: readShortcuts()/setShortcuts(patch) (the Shortcuts page; setShortcuts answers
 *   applyKeys' error string — '' once saved) and cloneVoice(m) (the voice-clone upload;
 *   resolves { state: 'trained', id } | { state: 'failed', detail }). A route answers 501
 *   unsupported for a bridge method that is not wired.
 *   opts.version: the app version reported by /api/status.
 *   opts.isLoopback: override for tests; defaults to the socket address check.
 *   opts.lanPromptHub: the sidekick's prompt hub ({ add(sid, fn), remove(sid, fn) }): the chat
 *   stream registers a listener per turn's runtime session, so clarify/approval frames ride the
 *   NDJSON stream while the turn runs. Listeners receive the hub's broadcast args verbatim —
 *   fn(method, params, id) for server requests, fn(type, payload, sid) for cancel events.
 *   opts.getGateway: () => gateway accessor (a getter: the sidekick's gateway reconnects). The
 *   streaming chat rides it when present; every gateway-backed write answers 503
 *   gateway_unavailable without it. The Usage card's read (GET /api/hermes/usage) and the
 *   activity/task strip (GET /api/hermes/activity) ride the same getter — 503 without it.
 *   opts.git: the git workspace instance (gitworkspace.mjs's createGitWorkspace result:
 *   { status, diff, commit, push, pr }) for the Workspace card family (GET /api/git/status,
 *   GET /api/git/diff, POST /api/git/{commit,push,pr}). It also arrives through
 *   lanConfig.git so the sidekick can hand its workspace over without lancontrol.mjs growing
 *   another pass-through. Without one the family answers 501 unsupported — the shortcuts
 *   precedent — until the follow-up wiring pass connects it.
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
    git: gitWorkspaceOpt = null,
    version = null,
    isLoopback = isLoopbackRequest,
    lanPromptHub = null,
    getGateway = null,
    log = () => {},
  } = opts;
  const webRoot = webDir ? path.resolve(webDir) : null;
  const phoneExec = phoneExecQueue ?? createPhoneExecQueue();
  /** The git workspace the /api/git family serves: opts.git, else the config bridge's .git slot. */
  const gitWorkspace = () => gitWorkspaceOpt ?? lanConfig?.git ?? null;
  /** The options every provider view rides with: the environment plus injected adapters (tests). */
  const agentsOpts = () => ({ env: process.env, ...agents });
  /** Tail of the serialized chat queue: each agent run is appended to this chain. */
  let chatChain = Promise.resolve();
  /** Delivered-but-unanswered gateway prompts (id → {sid, listedSid, method, params, at, acked}),
   * swept at access (§4.2). Per-server on purpose: every consumer — the stream handler, the
   * respond/ack/restore routes — lives in this closure. */
  const deliveredPrompts = new Map();
  /** Drops entries older than the TTL; called on every access to the map (§4.2). */
  const sweepDelivered = () => {
    const now = Date.now();
    for (const [id, entry] of deliveredPrompts)
      if (now - entry.at > DELIVERED_PROMPT_TTL_MS) deliveredPrompts.delete(id);
  };
  /** The gateway-absent answer every gateway-backed write and the restore read share (§5.1). */
  const sendGatewayUnavailable = (req, res) =>
    sendError(
      req,
      res,
      503,
      'gateway_unavailable',
      'The Hermes gateway is not connected on this computer.',
    );
  /** Sends a gateway-REST typed failure at the LAN edge (§2.5): mapped codes keep their code and
   * message; anything unmapped is a 500 internal (the real code rides the log line, not the body). */
  const sendGatewayFailure = (req, res, result, logKind) => {
    const code = typeof result?.error?.code === 'string' ? result.error.code : 'internal';
    const message = typeof result?.error?.message === 'string' ? result.error.message : '';
    const status = GATEWAY_ERROR_STATUS[code] ?? 500;
    if (status >= 500) {
      log(`lan: ${logKind} ${code}${message ? `: ${message}` : ''}`);
      return sendError(req, res, 500, 'internal');
    }
    return sendError(req, res, status, code, message || undefined);
  };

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
    // S2 parity: the attachments array rides like the desktop's + menu stages it. The CLI one-shot
    // cannot stage attachments, so a turn with any rides the gateway path (gatewayChatTurn, the
    // same adapter the stream route uses) or answers the adapter's own honest refusal.
    const att = parseAttachments(body.attachments);
    if (att.error) return sendError(req, res, 400, 'bad_request', att.error);
    if (att.attachments.length > 0) {
      const gateway = getGateway ? getGateway() : null;
      if (!gateway)
        return sendError(
          req,
          res,
          400,
          'bad_request',
          'Attachments need the Hermes gateway — reconnect and try again.',
        );
      const msg = { view: 'chatSend', provider: 'hermes', text, attachments: att.attachments };
      if (typeof body.profile === 'string' && body.profile) msg.profile = body.profile;
      if (typeof body.sessionId === 'string' && body.sessionId) msg.sessionId = body.sessionId;
      chatChain = chatChain.then(async () => {
        try {
          const result = await agentView('hermes', 'chatSend', msg, {
            env: process.env,
            ...agents,
            ...hermes,
            gateway,
          });
          sendJson(req, res, 200, {
            reply: typeof result?.reply === 'string' ? result.reply : '',
            sessionId: result?.sessionId ?? null,
          });
        } catch (error) {
          if (error instanceof HermesCliError) {
            log(`lan: hermes ${error.code}: ${error.message}`);
            sendError(req, res, 502, error.code, error.message);
          } else if (error instanceof ProviderError) {
            log(`lan: chat ${error.code}: ${error.message}`);
            sendError(req, res, PROVIDER_ERROR_STATUS[error.code] ?? 500, error.code);
          } else {
            log(`lan: chat internal: ${error?.message ?? error}`);
            sendError(req, res, 500, 'internal');
          }
        }
      });
      return chatChain;
    }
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
   * POST /api/hermes/chat/stream: the streaming twin of the one-shot chat route (§3.2). Same body
   * and validation — failures are plain JSON before any stream starts — the same serialized queue
   * position, and a 200 NDJSON body (§2.1): a start frame as soon as the headers flush, delta
   * frames as the agent streams, prompt frames when the gateway asks a clarify/approval (they
   * ride the prompt hub for this turn's runtime session), 15 s pings, and exactly one terminal
   * done or error frame. A client that leaves mid-turn does not cancel the turn — the reply still
   * lands in the session transcript, the way closing the desktop pane does not.
   */
  const handleChatStream = async (req, res) => {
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
    // S2 parity: validated attachments ride into the adapter's msg — gatewayChatTurn stages them
    // (image.attach/file.attach/clipboard.paste + the @reference lines) exactly like the desktop's
    // + menu; without a gateway the adapter refuses them with its own typed bad_request, which
    // lands as a terminal error frame below. The edge validation stays a plain JSON 400 (the
    // stream has not started yet — same ladder as the missing-text check above).
    const att = parseAttachments(body.attachments);
    if (att.error) return sendError(req, res, 400, 'bad_request', att.error);
    const msg = { view: 'chatSend', provider: 'hermes', text };
    if (att.attachments.length > 0) msg.attachments = att.attachments;
    if (typeof body.profile === 'string' && body.profile) msg.profile = body.profile;
    if (typeof body.sessionId === 'string' && body.sessionId) msg.sessionId = body.sessionId;
    // Phone mode: the agent gets the execution-context instruction so it can hand code to the phone.
    if (body.execMode === 'phone') msg.execMode = 'phone';

    // The NDJSON headers (§2.1): ACAO * like every JSON reply — the token, not the origin, is the
    // gate — and no-store: the body is a live stream, never a cacheable document.
    res.writeHead(200, {
      'access-control-allow-origin': '*',
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
    });
    let clientGone = false;
    const writer = createFrameWriter({
      write: (frame) => res.write(JSON.stringify(frame) + '\n'),
      end: () => {
        if (!res.writableEnded) res.end();
      },
      onPause: (resume) => res.once('drain', resume),
    });
    writer.enqueue({ t: 'start' });
    const ping = setInterval(() => writer.enqueue({ t: 'ping' }), STREAM_PING_MS);
    ping.unref?.();

    // Prompt plumbing for this turn (§4.2): the hub listener registers the moment the runtime
    // session exists; delivered entries feed the respond/ack/restore routes until they settle.
    let runtimeSid = null;
    let listedSid = typeof msg.sessionId === 'string' ? msg.sessionId : null;
    const deliveredIds = new Set();
    const onPrompt = (kind, params, id) => {
      if (clientGone) return;
      if (kind === 'request.cancel') {
        const cid = params && typeof params.id === 'string' ? params.id : null;
        if (!cid) return;
        deliveredPrompts.delete(cid);
        deliveredIds.delete(cid);
        writer.enqueue({ t: 'prompt_cancel', id: cid });
        return;
      }
      if (kind === 'approval.cancelled') {
        const ids = Array.isArray(params?.request_ids)
          ? params.request_ids.filter((x) => typeof x === 'string' && x)
          : [];
        for (const rid of ids) {
          deliveredPrompts.delete(rid);
          deliveredIds.delete(rid);
        }
        if (ids.length) writer.enqueue({ t: 'approvals_cancelled', request_ids: ids });
        return;
      }
      // Fail-closed at the edge too: only the allowlisted prompt methods ever ride (§4.2).
      if (kind !== 'clarify' && kind !== 'approval') return;
      if (typeof id !== 'string' || !id || !params || typeof params !== 'object') return;
      sweepDelivered();
      deliveredPrompts.set(id, {
        sid: runtimeSid,
        listedSid,
        method: kind,
        params,
        at: Date.now(),
        acked: false,
      });
      deliveredIds.add(id);
      writer.enqueue({ t: 'prompt', id, method: kind, params });
    };
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(ping);
      if (runtimeSid && lanPromptHub?.remove) {
        try {
          lanPromptHub.remove(runtimeSid, onPrompt);
        } catch {
          /* the hub is best-effort: a stuck listener never wedges the next turn */
        }
      }
    };
    res.on('close', () => {
      clientGone = true;
      cleanup();
      writer.dispose(); // the client is gone; the turn itself is NOT cancelled (§3.2 step 6)
    });

    chatChain = chatChain.then(async () => {
      if (clientGone) return; // nobody is left to stream to: do not spawn the turn at all
      try {
        const result = await agentView('hermes', 'chatSend', msg, {
          env: process.env,
          ...agents,
          ...hermes,
          gateway: getGateway ? getGateway() : null,
          onRuntimeSession: (sid) => {
            if (typeof sid !== 'string' || !sid) return;
            runtimeSid = sid;
            if (lanPromptHub?.add) {
              try {
                lanPromptHub.add(sid, onPrompt);
              } catch {
                /* prompts stay desktop-only when the hub refuses */
              }
            }
          },
          onDelta: (chunk) => {
            if (!clientGone && typeof chunk === 'string' && chunk)
              writer.enqueue({ t: 'delta', text: chunk });
          },
        });
        cleanup();
        // Settle bookkeeping (§4.2): stamp the listed id on everything this stream delivered, so
        // the restore route finds unanswered prompts by the id the phone actually holds. This
        // runs even when the client left — the reply lands in the transcript either way.
        if (typeof result?.sessionId === 'string' && result.sessionId) {
          listedSid = result.sessionId;
          for (const id of deliveredIds) {
            const entry = deliveredPrompts.get(id);
            if (entry && entry.sid === runtimeSid) entry.listedSid = listedSid;
          }
        }
        if (clientGone) return;
        if (result?.error) {
          const code = typeof result.error.code === 'string' ? result.error.code : 'bad_request';
          log(`lan: chat stream ${code}`);
          writer.enqueue({
            t: 'error',
            code,
            message: typeof result.error.message === 'string' ? result.error.message : code,
          });
        } else {
          writer.enqueue({
            t: 'done',
            reply: typeof result?.reply === 'string' ? result.reply : '',
            sessionId: result?.sessionId ?? null,
          });
        }
      } catch (error) {
        cleanup();
        if (!clientGone) {
          if (error instanceof HermesCliError) {
            log(`lan: chat stream hermes ${error.code}: ${error.message}`);
            writer.enqueue({ t: 'error', code: error.code, message: error.message });
          } else if (error instanceof ProviderError) {
            log(`lan: chat stream ${error.code}: ${error.message}`);
            writer.enqueue({
              t: 'error',
              code: error.code,
              message: error.hint ? `${error.message} ${error.hint}` : error.message,
            });
          } else {
            log(`lan: chat stream internal: ${error?.message ?? error}`);
            writer.enqueue({ t: 'error', code: 'internal', message: 'The chat failed.' });
          }
        }
      } finally {
        writer.close(); // exactly one terminal frame, then the stream ends (§2.1)
      }
    });
    return chatChain;
  };

  /**
   * POST /api/hermes/chat/prompt: answers one delivered gateway prompt (§4.3, fail-closed). The
   * delivered frame — never the client body — chooses the method; the canonical-surface fence keys
   * (prompt_id, execution_generation) are rejected by name with zero wire calls; the wire result
   * is rebuilt from validated fields only (never spread); and an unknown or expired id is a 404
   * with zero wire calls.
   */
  const handlePromptRespond = async (req, res) => {
    const body = await readJsonBody(req);
    if (body == null || typeof body !== 'object' || Array.isArray(body))
      return sendError(req, res, 400, 'bad_request', 'Prompt body must be JSON.');
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!id || id.length > PROMPT_ID_MAX)
      return sendError(req, res, 400, 'bad_request', 'A prompt id is required.');
    sweepDelivered();
    const entry = deliveredPrompts.get(id);
    if (!entry) return sendError(req, res, 404, 'not_found', 'That prompt is no longer open.');
    const method = entry.method; // the delivered frame decides — the body never chooses
    const result =
      body.result && typeof body.result === 'object' && !Array.isArray(body.result)
        ? body.result
        : null;
    // The fence keys belong to the canonical clarify surface, not to this route: the gateway's
    // params models are extra="forbid", so the edge must never be what forwards them (§7).
    if (result) {
      for (const forbidden of FORBIDDEN_PROMPT_KEYS) {
        if (forbidden in result)
          return sendError(
            req,
            res,
            400,
            'bad_request',
            `"${forbidden}" is not accepted on the prompt surface.`,
          );
      }
    }
    const gateway = getGateway ? getGateway() : null;
    if (method === 'approval') {
      // Mirror the gateway's read (choice = str(result.get("choice") or "deny")): the choice must
      // be a string in the frame's offered set when it offers one, else the canonical set.
      const offered = Array.isArray(entry.params?.choices)
        ? entry.params.choices.filter((c) => typeof c === 'string')
        : [];
      const allowed = offered.length ? offered : APPROVAL_CHOICES;
      const choice = result ? result.choice : undefined;
      if (typeof choice !== 'string' || !allowed.includes(choice))
        return sendError(
          req,
          res,
          400,
          'invalid_choice',
          `"choice" must be one of ${allowed.join(', ')}.`,
        );
      if ('all' in result && typeof result.all !== 'boolean')
        return sendError(req, res, 400, 'bad_request', '"all" must be a boolean.');
      if (!gateway) return sendGatewayUnavailable(req, res);
      // The wire result is built EXPLICITLY from the validated fields — unknown keys (reason,
      // value, ...) are stripped by construction, never spread through.
      const wireResult = result.all === true ? { choice, all: true } : { choice };
      gateway.respond(id, wireResult);
      deliveredPrompts.delete(id);
      return sendJson(req, res, 200, { ok: true });
    }
    if (method === 'clarify') {
      const questions = Array.isArray(entry.params?.questions) ? entry.params.questions : [];
      const qids = new Set(
        questions
          .map((q) => (q && typeof q.qid === 'string' ? q.qid : null))
          .filter((qid) => qid != null),
      );
      const locks = body.locks === undefined ? [] : body.locks;
      if (!Array.isArray(locks))
        return sendError(req, res, 400, 'bad_request', '"locks" must be a list.');
      // Every lock validates before any wire call: fail-closed, zero wire calls on a bad lock.
      const validated = [];
      for (const lock of locks) {
        if (!lock || typeof lock !== 'object' || Array.isArray(lock))
          return sendError(req, res, 400, 'bad_request', 'Each lock must be an object.');
        const qid = typeof lock.question_id === 'string' ? lock.question_id : '';
        if (!qid || !qids.has(qid))
          return sendError(
            req,
            res,
            400,
            'unknown_question',
            `"${qid}" is not one of these questions.`,
          );
        const answer = lock.answer;
        if (typeof answer !== 'string' || answer.length > CLARIFY_ANSWER_MAX)
          return sendError(
            req,
            res,
            400,
            'invalid_answer',
            `A lock answer must be a string of at most ${CLARIFY_ANSWER_MAX} characters.`,
          );
        validated.push({ question_id: qid, answer });
      }
      // The frame result is rebuilt as {answers: {qid: string|null}} plus outcome "submitted"
      // when answers are present; a result without answers is cancel-all by gateway contract.
      let answers = null;
      if (result && result.answers != null) {
        if (typeof result.answers !== 'object' || Array.isArray(result.answers))
          return sendError(req, res, 400, 'bad_request', '"answers" must be an object.');
        answers = {};
        for (const [qid, value] of Object.entries(result.answers)) {
          if (!qids.has(qid))
            return sendError(
              req,
              res,
              400,
              'unknown_question',
              `"${qid}" is not one of these questions.`,
            );
          if (value !== null && typeof value !== 'string')
            return sendError(
              req,
              res,
              400,
              'invalid_answer',
              'An answer must be a string or null.',
            );
          answers[qid] = value;
        }
      }
      // Locks are fire-and-verify: an expired lock is logged, not an error — the wait already
      // ended (contracts/prompt_voice.py). The frame result resolves the batch either way.
      if (!gateway) return sendGatewayUnavailable(req, res);
      for (const lock of validated) {
        try {
          const lockResult = await gateway.send('clarify.lock', {
            request_id: id,
            question_id: lock.question_id,
            answer: lock.answer,
          });
          if (lockResult && lockResult.status === 'expired')
            log(`lan: clarify lock for ${id} expired — the wait already ended`);
        } catch (error) {
          log(`lan: clarify lock for ${id} failed: ${error?.code ?? error?.message ?? error}`);
        }
      }
      gateway.respond(id, answers ? { answers, outcome: 'submitted' } : {});
      deliveredPrompts.delete(id);
      return sendJson(req, res, 200, { ok: true });
    }
    // Unreachable while the hub allowlist holds (only clarify/approval are ever delivered).
    return sendError(req, res, 500, 'internal');
  };

  /**
   * POST /api/hermes/chat/prompt/ack: the courtesy "the card is on screen" clock-starter (§2.2).
   * Deliberately dumb: two validated strings, one approval.received send per delivered id, and
   * {ok:true} regardless — silent on failure matches the desktop rule (a reaped session answering
   * not_found is fine). No gateway → nothing to acknowledge to, still {ok:true}.
   */
  const handlePromptAck = async (req, res) => {
    const body = await readJsonBody(req);
    if (body == null || typeof body !== 'object' || Array.isArray(body))
      return sendError(req, res, 400, 'bad_request', 'Ack body must be JSON.');
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : '';
    const requestId = typeof body.request_id === 'string' ? body.request_id.trim() : '';
    const okId = (v) => v.length > 0 && v.length <= PROMPT_ID_MAX && !CONTROL_CHARS_RE.test(v);
    if (!okId(sessionId) || !okId(requestId))
      return sendError(
        req,
        res,
        400,
        'bad_request',
        `session_id and request_id must be plain strings of at most ${PROMPT_ID_MAX} characters.`,
      );
    sweepDelivered();
    const entry = deliveredPrompts.get(requestId);
    const gateway = getGateway ? getGateway() : null;
    if (gateway && (!entry || !entry.acked)) {
      if (entry) entry.acked = true; // once per delivered id — a second ack never re-sends
      gateway
        .send('approval.received', { session_id: sessionId, request_id: requestId })
        .catch(() => {}); // the ack is a courtesy: every failure is silent (§2.2)
    }
    return sendJson(req, res, 200, { ok: true });
  };

  /**
   * GET /api/hermes/chat/prompts?sessionId=<id> (D1): the prompt restore read. Every delivered-
   * but-unanswered prompt for the session rides back in the SAME frame shape the stream delivers
   * ({t:"prompt", id, method, params}); the canonical fence keys are never emitted. Entries match
   * the runtime session id or the listed id the turn settled on. Gateway absent → 503, zero side
   * effects.
   */
  const handlePromptsRestore = (req, res, query) => {
    const gateway = getGateway ? getGateway() : null;
    if (!gateway) return sendGatewayUnavailable(req, res);
    const sessionId = String(query.get('sessionId') ?? '').trim();
    if (!sessionId || sessionId.length > SESSION_ID_MAX || CONTROL_CHARS_RE.test(sessionId))
      return sendError(req, res, 400, 'bad_request', 'A sessionId is required.');
    sweepDelivered();
    const prompts = [];
    for (const [id, entry] of deliveredPrompts) {
      if (entry.sid !== sessionId && entry.listedSid !== sessionId) continue;
      const params = {};
      for (const [k, v] of Object.entries(entry.params ?? {}))
        if (!FORBIDDEN_PROMPT_KEYS.includes(k)) params[k] = v;
      prompts.push({ t: 'prompt', id, method: entry.method, params });
    }
    return sendJson(req, res, 200, { prompts });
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

  /**
   * Local normalization for the cron writes (§5.1): picks the whitelisted fields, applies the
   * per-field caps, and collects per-field messages in the SETTING_HINTS voice. Pure — the
   * validate route serves it with ZERO wire calls; the save route turns its errors into a 400.
   * The double whitelisting is intentional: the edge caps sizes and gives mobile-friendly copy,
   * saveCronJobRest guarantees no derived/runtime key ever rides.
   */
  const normalizeCronJob = (job) => {
    const errors = [];
    let creating = true;
    let id = null;
    if (job.id !== undefined) {
      id = typeof job.id === 'string' ? job.id.trim() : '';
      if (!id || id.length > SESSION_ID_MAX)
        errors.push(`"id" must be a trimmed string of 1..${SESSION_ID_MAX} characters.`);
      else creating = false;
    }
    const picked = pickCronFields(job, creating ? CRON_CREATE_FIELDS : CRON_UPDATE_FIELDS);
    for (const [field, cap] of Object.entries(CRON_FIELD_CAPS)) {
      const value = picked[field];
      if (value === undefined) continue;
      if (typeof value !== 'string') errors.push(`"${field}" must be a string.`);
      else if (value.length > cap) errors.push(`"${field}" is too long (max ${cap} characters).`);
    }
    if (creating && (typeof picked.schedule !== 'string' || !picked.schedule.trim()))
      errors.push('"schedule" is required on create.');
    // The helper branches create/update on the id; the id itself never rides the write body.
    if (!creating && id) picked.id = id;
    return { job: picked, errors };
  };

  /**
   * POST /api/hermes/cron: create (no id) or update (id present) a job (§2.3). Gateway-backed
   * only — the CLI has no cron write commands, and a silent CLI write path would bypass the
   * typed conflict/whitelist machinery. Nothing here fires, cancels or deletes implicitly
   * (§5.2): `paused` rides only when the client explicitly sends it.
   */
  const handleCronSave = async (req, res) => {
    const gateway = getGateway ? getGateway() : null;
    if (!gateway) return sendGatewayUnavailable(req, res);
    const body = await readJsonBody(req);
    if (
      body == null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !body.job ||
      typeof body.job !== 'object' ||
      Array.isArray(body.job)
    )
      return sendError(req, res, 400, 'bad_request', 'A job object is required.');
    const { job, errors } = normalizeCronJob(body.job);
    if (errors.length) return sendError(req, res, 400, 'bad_request', errors.join(' '));
    const r = await saveCronJobRest(gateway, { job, profile: body.profile });
    if (!r.ok) return sendGatewayFailure(req, res, r, 'cron save');
    return sendJson(req, res, 200, { ok: true, job: r.data.job });
  };

  /**
   * POST /api/hermes/cron/validate: the dry-run preview (§5.1) — local normalization and caps
   * only, ZERO wire calls. The editor's Preview step shows the normalized record and its
   * per-field errors before anything can be saved. It proves the job's shape, not that the
   * gateway will accept it (the schedule semantics live server-side). It needs no gateway at
   * all: a dry-run never touches the wire (§2.3 lists only 400 for this route).
   */
  const handleCronValidate = async (req, res) => {
    const body = await readJsonBody(req);
    if (
      body == null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !body.job ||
      typeof body.job !== 'object' ||
      Array.isArray(body.job)
    )
      return sendError(req, res, 400, 'bad_request', 'A job object is required.');
    const { job, errors } = normalizeCronJob(body.job);
    return sendJson(req, res, 200, { ok: true, job, errors });
  };

  /**
   * POST /api/hermes/cron/<id>/action: one lifecycle verb on a job (§2.3). The verb validates
   * against the action set before any wire call; delete additionally requires confirm:true —
   * the server-side half of the two-step confirm for the one irreversibly destructive verb.
   */
  const handleCronAction = async (req, res, id) => {
    if (!id || id.length > SESSION_ID_MAX)
      return sendError(req, res, 400, 'bad_request', 'Missing or oversized job id.');
    const gateway = getGateway ? getGateway() : null;
    if (!gateway) return sendGatewayUnavailable(req, res);
    const body = await readJsonBody(req);
    if (body == null || typeof body !== 'object' || Array.isArray(body))
      return sendError(req, res, 400, 'bad_request', 'Action body must be JSON.');
    const verb = typeof body.verb === 'string' ? body.verb.trim() : '';
    if (!CRON_VERBS.has(verb))
      return sendError(
        req,
        res,
        400,
        'bad_request',
        `unknown cron action "${verb}" (valid: ${[...CRON_VERBS].join(', ')}).`,
      );
    if (verb === 'delete' && body.confirm !== true)
      return sendError(
        req,
        res,
        400,
        'confirm_required',
        'Deleting a job needs confirm:true — this cannot be undone.',
      );
    const r = await cronJobActionRest(gateway, id, verb, { profile: body.profile });
    if (!r.ok) return sendGatewayFailure(req, res, r, `cron ${verb}`);
    return sendJson(req, res, 200, { ok: true });
  };

  /**
   * POST /api/hermes/cron/<id>/fire: the "run now" alias of the trigger verb (§5.1), with its
   * own allowlist entry so the action route stays verb-pure. The 120 s synchronous-run budget
   * rides cronFireRest; an abort stops the WAIT, not the run — the job continues on the
   * desktop either way (§5.2).
   */
  const handleCronFire = async (req, res, id) => {
    if (!id || id.length > SESSION_ID_MAX)
      return sendError(req, res, 400, 'bad_request', 'Missing or oversized job id.');
    const gateway = getGateway ? getGateway() : null;
    if (!gateway) return sendGatewayUnavailable(req, res);
    const body = await readJsonBody(req);
    if (body == null || typeof body !== 'object' || Array.isArray(body))
      return sendError(req, res, 400, 'bad_request', 'Fire body must be JSON.');
    const r = await cronFireRest(gateway, id, { profile: body.profile });
    if (!r.ok) return sendGatewayFailure(req, res, r, 'cron fire');
    return sendJson(req, res, 200, { ok: true });
  };

  /**
   * POST /api/hermes/cron/instantiate (D2): fill a blueprint's slots and create its job. The key
   * is required and capped like ids; every field value passes the SAME per-field caps as
   * cron.save; rejections are zero-fetch local 400s. The instantiate itself is gateway-backed
   * with typed-error passthrough.
   */
  const handleCronInstantiate = async (req, res) => {
    const gateway = getGateway ? getGateway() : null;
    if (!gateway) return sendGatewayUnavailable(req, res);
    const body = await readJsonBody(req);
    if (body == null || typeof body !== 'object' || Array.isArray(body))
      return sendError(req, res, 400, 'bad_request', 'Instantiate body must be JSON.');
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!key || key.length > SESSION_ID_MAX)
      return sendError(req, res, 400, 'bad_request', 'A blueprint key is required.');
    const values = {};
    const errors = [];
    for (const [field, value] of Object.entries(body)) {
      if (field === 'key' || field === 'profile') continue;
      if (field in CRON_FIELD_CAPS) {
        if (typeof value !== 'string') errors.push(`"${field}" must be a string.`);
        else if (value.length > CRON_FIELD_CAPS[field])
          errors.push(`"${field}" is too long (max ${CRON_FIELD_CAPS[field]} characters).`);
      }
      values[field] = value;
    }
    if (errors.length) return sendError(req, res, 400, 'bad_request', errors.join(' '));
    const r = await instantiateCronBlueprintRest(gateway, {
      key,
      profile: body.profile,
      ...values,
    });
    if (!r.ok) return sendGatewayFailure(req, res, r, 'cron instantiate');
    return sendJson(req, res, 200, { ok: true, job: r.data.job });
  };

  /** GET /api/hermes/cron/blueprints (D2): the blueprint catalog — read-only passthrough. */
  const handleCronBlueprints = async (req, res, query) => {
    const gateway = getGateway ? getGateway() : null;
    if (!gateway) return sendGatewayUnavailable(req, res);
    const r = await listCronBlueprintsRest(gateway, {
      profile: query.get('profile') || undefined,
    });
    if (!r.ok) return sendGatewayFailure(req, res, r, 'cron blueprints');
    return sendJson(req, res, 200, { blueprints: r.data.blueprints });
  };

  /** GET /api/hermes/cron/targets (D2): the delivery targets. An empty list is a fine answer —
   * the form's deliver field falls back to free text; a dead picker is never the UI. */
  const handleCronTargets = async (req, res, query) => {
    const gateway = getGateway ? getGateway() : null;
    if (!gateway) return sendGatewayUnavailable(req, res);
    const r = await cronDeliveryTargetsRest(gateway, {
      profile: query.get('profile') || undefined,
    });
    if (!r.ok) return sendGatewayFailure(req, res, r, 'cron targets');
    return sendJson(req, res, 200, { targets: r.data.targets });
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
      // The cron family: the mobile writes first (fixed paths and <id> subroutes), then the
      // unchanged reads. The fixed paths are checked before the <id> detail regex so "validate",
      // "blueprints", "targets" and "instantiate" are never read as job ids.
      if (pathname === '/api/hermes/cron') {
        if (req.method === 'POST') return await handleCronSave(req, res);
        const all = query.get('all') !== '0';
        const cronOpts = { ...hermesOpts };
        const profile = query.get('profile');
        if (profile) cronOpts.profile = profile;
        return sendJson(req, res, 200, await listCron({ all, ...cronOpts }));
      }
      if (pathname === '/api/hermes/cron/validate') {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return await handleCronValidate(req, res);
      }
      if (pathname === '/api/hermes/cron/blueprints') {
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return sendError(req, res, 405, 'method_not_allowed');
        return await handleCronBlueprints(req, res, query);
      }
      if (pathname === '/api/hermes/cron/targets') {
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return sendError(req, res, 405, 'method_not_allowed');
        return await handleCronTargets(req, res, query);
      }
      if (pathname === '/api/hermes/cron/instantiate') {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return await handleCronInstantiate(req, res);
      }
      const cronActionMatch = CRON_ACTION_RE.exec(pathname);
      if (cronActionMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return await handleCronAction(req, res, cronActionMatch[1]);
      }
      const cronFireMatch = CRON_FIRE_RE.exec(pathname);
      if (cronFireMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return await handleCronFire(req, res, cronFireMatch[1]);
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
      // The abilities writes (§2.4/§6.1): MCP enable/test/delete and skills enable/lock. The name
      // validates at the edge with ZERO wire calls on rejection; enabled/locked must be actual
      // booleans (the mobile client can't accidentally send "false"); MCP delete requires
      // confirm:true; a failed MCP probe is a 200 RESULT the client renders, never an error.
      // No new route returns env/config content — the helper echoes are the whole answer.
      const mcpWriteMatch = MCP_WRITE_RE.exec(pathname);
      if (mcpWriteMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        const [, rawName, action] = mcpWriteMatch;
        const name = abilitiesNameOf(rawName);
        if (!name)
          return sendError(
            req,
            res,
            400,
            'bad_request',
            `A server name of 1..200 plain characters is required.`,
          );
        const gateway = getGateway ? getGateway() : null;
        if (!gateway) return sendGatewayUnavailable(req, res);
        const body = await readJsonBody(req);
        if (body == null || typeof body !== 'object' || Array.isArray(body))
          return sendError(req, res, 400, 'bad_request', 'A JSON object is required.');
        if (action === 'enabled') {
          if (typeof body.enabled !== 'boolean')
            return sendError(req, res, 400, 'bad_request', '"enabled" must be a boolean.');
          const r = await mcpSetEnabledRest(gateway, name, body.enabled, { profile: body.profile });
          if (!r.ok) return sendGatewayFailure(req, res, r, 'mcp enabled');
          return sendJson(req, res, 200, { ok: true, name: r.data.name, enabled: r.data.enabled });
        }
        if (action === 'test') {
          const r = await mcpTestRest(gateway, name, {
            profile: body.profile,
            timeoutMs: body.timeout_ms,
          });
          if (!r.ok) return sendGatewayFailure(req, res, r, 'mcp test');
          return sendJson(req, res, 200, { ok: true, probe: r.data.probe });
        }
        if (body.confirm !== true)
          return sendError(
            req,
            res,
            400,
            'confirm_required',
            'Deleting a server needs confirm:true — this cannot be undone.',
          );
        const r = await mcpRemoveRest(gateway, name, { profile: body.profile });
        if (!r.ok) return sendGatewayFailure(req, res, r, 'mcp delete');
        return sendJson(req, res, 200, { ok: true, name: r.data.name });
      }
      const skillWriteMatch = SKILL_WRITE_RE.exec(pathname);
      if (skillWriteMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        const [, rawName, action] = skillWriteMatch;
        const name = abilitiesNameOf(rawName);
        if (!name)
          return sendError(
            req,
            res,
            400,
            'bad_request',
            `A skill name of 1..200 plain characters is required.`,
          );
        const gateway = getGateway ? getGateway() : null;
        if (!gateway) return sendGatewayUnavailable(req, res);
        const body = await readJsonBody(req);
        if (body == null || typeof body !== 'object' || Array.isArray(body))
          return sendError(req, res, 400, 'bad_request', 'A JSON object is required.');
        if (action === 'enabled') {
          if (typeof body.enabled !== 'boolean')
            return sendError(req, res, 400, 'bad_request', '"enabled" must be a boolean.');
          // The enable echo is the request itself — the client MUST refetch the list after any
          // success (hermes-gateway.mjs skillsSetEnabledRest); a 404 here means an unknown profile.
          const r = await skillsSetEnabledRest(gateway, name, body.enabled, {
            profile: body.profile,
          });
          if (!r.ok) return sendGatewayFailure(req, res, r, 'skill enabled');
          return sendJson(req, res, 200, { ok: true, name: r.data.name, enabled: r.data.enabled });
        }
        if (typeof body.locked !== 'boolean')
          return sendError(req, res, 400, 'bad_request', '"locked" must be a boolean.');
        // This route DOES 404 an unknown skill: the client treats it as "removed, refetch".
        const r = await skillsSetLockedRest(gateway, name, body.locked, { profile: body.profile });
        if (!r.ok) return sendGatewayFailure(req, res, r, 'skill locked');
        return sendJson(req, res, 200, { ok: true, name: r.data.name, locked: r.data.locked });
      }
      if (pathname === '/api/hermes/status') {
        const cronOpts = { ...hermesOpts };
        const profile = query.get('profile');
        if (profile) cronOpts.profile = profile;
        return sendJson(req, res, 200, await cronStatus(cronOpts));
      }
      // The Sessions page's Usage card (S2): the desktop usageCard's data through the gateway's
      // analytics REST — { days, usage: { totals, daily, by_model } }. The window is the desktop
      // picker's 7/30/90 (default 30); anything else is a 400 with zero wire calls. 503 without
      // the gateway, the family's typed failures through the same ladder as the cron routes.
      if (pathname === '/api/hermes/usage') {
        const gateway = getGateway ? getGateway() : null;
        if (!gateway) return sendGatewayUnavailable(req, res);
        const rawDays = query.get('days');
        let days = 30;
        if (rawDays != null && rawDays !== '') {
          const n = Number(rawDays);
          if (!USAGE_WINDOWS.has(n))
            return sendError(
              req,
              res,
              400,
              'bad_request',
              'The usage window must be 7, 30 or 90 days.',
            );
          days = n;
        }
        const r = await analyticsUsageRest(gateway, { days });
        if (!r.ok) return sendGatewayFailure(req, res, r, 'usage');
        return sendJson(req, res, 200, { days, usage: r.data ?? {} });
      }
      // The chat activity/task strip (S2): the open session's background processes, subagents and
      // todo progress — the desktop gatewayTaskStrip's data (gatewaySessionActivity: resume for
      // the runtime id, then process.list/subagent.list; the todo key rides when the resume
      // answered). Never throws: an unresumable session simply reads as empty activity.
      if (pathname === '/api/hermes/activity') {
        const gateway = getGateway ? getGateway() : null;
        if (!gateway) return sendGatewayUnavailable(req, res);
        const sid = query.get('sessionId') ?? '';
        if (sid === '' || sid.length > SESSION_ID_MAX || CONTROL_CHARS_RE.test(sid))
          return sendError(req, res, 400, 'bad_request', 'A sessionId is required.');
        return sendJson(req, res, 200, await gatewaySessionActivity(gateway, sid));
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
      // The Memory page's writes: the same store.mjs calls the desktop panel makes over the
      // websocket ('forget:<id>', 'forgetall:yes', 'done:<id>', 'drop:<id>'). The id rides the
      // path and the body is never read. The desktop asks before the destructive ones in its
      // own words; the phone's two-step confirm lives in the view (lib/cronform.js), the same
      // split the session deletes use — the server refuses bad ids with zero store calls.
      const memoryForgetMatch = MEMORY_FORGET_RE.exec(pathname);
      if (memoryForgetMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        const id = abilitiesNameOf(memoryForgetMatch[1]);
        if (!id)
          return sendError(
            req,
            res,
            400,
            'bad_request',
            'A fact id of 1..200 plain characters is required.',
          );
        const fact = await forgetFact(id);
        if (!fact)
          return sendError(req, res, 404, 'not_found', 'That fact is no longer on the list.');
        return sendJson(req, res, 200, { ok: true });
      }
      if (pathname === '/api/memory/forget-all') {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        const removed = await clearFacts();
        return sendJson(req, res, 200, { ok: true, removed });
      }
      const memoryCommitMatch = MEMORY_COMMITMENT_RE.exec(pathname);
      if (memoryCommitMatch) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        const id = abilitiesNameOf(memoryCommitMatch[1]);
        if (!id)
          return sendError(
            req,
            res,
            400,
            'bad_request',
            'A commitment id of 1..200 plain characters is required.',
          );
        const updated = await updateCommitment(id, {
          status: memoryCommitMatch[2] === 'done' ? 'done' : 'dropped',
        });
        if (!updated)
          return sendError(req, res, 404, 'not_found', 'That commitment is no longer on the list.');
        return sendJson(req, res, 200, { ok: true });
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
      // The wave-2 settings pages: the Shortcuts page's read/write and the Speaking page's
      // clone-a-voice upload ride the sidekick's config bridge (the key bindings and the Fish
      // Audio key live there), while the gateway config group rides the gateway's own REST
      // through the composites the desktop panel uses. Each answers 501 for a bridge method
      // that is not wired — the same ladder the settings and backend routes use.
      if (pathname === '/api/shortcuts') {
        if (req.method === 'POST') {
          if (
            typeof lanConfig?.readShortcuts !== 'function' ||
            typeof lanConfig?.setShortcuts !== 'function'
          )
            return sendError(req, res, 501, 'unsupported', 'Shortcuts control is unavailable.');
          const body = await readJsonBody(req);
          if (body == null || typeof body !== 'object' || Array.isArray(body))
            return sendError(req, res, 400, 'bad_request', 'A JSON object is required.');
          const patch = {};
          for (const [key, value] of Object.entries(body)) {
            if (!SHORTCUT_FIELDS.has(key))
              return sendError(req, res, 400, 'bad_request', `Unknown shortcut "${key}".`);
            if (
              typeof value !== 'string' ||
              value === '' ||
              value.length > 64 ||
              CONTROL_CHARS_RE.test(value)
            )
              return sendError(req, res, 400, 'bad_request', `"${key}" must be a short string.`);
            if (
              (key === 'talk' || key === 'write') &&
              !(key === 'write' && value === 'off') &&
              !PAIR_ID_RE.test(value)
            )
              return sendError(
                req,
                res,
                400,
                'bad_request',
                `"${key}" must be a pair like "control+shift"${key === 'write' ? ' or "off"' : ''}.`,
              );
            patch[key] = value;
          }
          let error;
          try {
            // The bridge splits the pair ids and runs applyKeys' rules (offered pairs,
            // collisions); '' means the keys are saved.
            error = await lanConfig.setShortcuts(patch);
          } catch (err) {
            return sendError(
              req,
              res,
              Number.isInteger(err?.statusCode) ? err.statusCode : 500,
              typeof err?.code === 'string' ? err.code : 'internal',
              err?.message ?? 'The shortcut write failed.',
            );
          }
          if (typeof error === 'string' && error !== '')
            return sendError(req, res, 400, 'bad_request', error);
          return sendJson(req, res, 200, lanConfig.readShortcuts());
        }
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return sendError(req, res, 405, 'method_not_allowed');
        if (typeof lanConfig?.readShortcuts !== 'function')
          return sendError(req, res, 501, 'unsupported', 'Shortcuts control is unavailable.');
        return sendJson(req, res, 200, lanConfig.readShortcuts());
      }
      if (pathname === '/api/voice/clone') {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        if (typeof lanConfig?.cloneVoice !== 'function')
          return sendError(req, res, 501, 'unsupported', 'Voice cloning is unavailable.');
        // The clone body cap is far above the chat body: the desktop refuses samples over
        // 25 MB and base64 inflates by ~4/3, so CLONE_BODY_LIMIT (36 MB) is the envelope.
        const raw = await readBody(req, CLONE_BODY_LIMIT);
        if (raw == null)
          return sendError(
            req,
            res,
            413,
            'payload_too_large',
            'That audio sample is too large — keep it under 25 MB.',
          );
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          body = null;
        }
        if (body == null || typeof body !== 'object' || Array.isArray(body))
          return sendError(req, res, 400, 'bad_request', 'A JSON object is required.');
        const files = Array.isArray(body.files) ? body.files : [];
        if (files.length === 0)
          return sendError(req, res, 400, 'bad_request', 'At least one audio sample is required.');
        const samples = [];
        for (const file of files) {
          if (
            file == null ||
            typeof file !== 'object' ||
            Array.isArray(file) ||
            typeof file.name !== 'string' ||
            file.name.trim() === '' ||
            file.name.length > 120 ||
            typeof file.data !== 'string' ||
            file.data === ''
          )
            return sendError(
              req,
              res,
              400,
              'bad_request',
              'Each sample needs a name and base64 data.',
            );
          if (Buffer.from(file.data, 'base64').length > 25 * 1024 * 1024)
            return sendError(
              req,
              res,
              400,
              'bad_request',
              'That sample is too large — keep it under 25 MB.',
            );
          samples.push({ name: file.name, data: file.data });
        }
        const title =
          typeof body.title === 'string' && body.title.trim() !== ''
            ? body.title.trim()
            : undefined;
        if (title != null && title.length > 80)
          return sendError(
            req,
            res,
            400,
            'bad_request',
            'The clone title must be at most 80 characters.',
          );
        let result;
        try {
          // The bridge trains through Fish Audio (the desktop polls it for up to ~30 s before
          // answering) and resolves with the outcome; a failed clone is a result, not an
          // HTTP error — the row shows its detail either way.
          result = await lanConfig.cloneVoice({
            files: samples,
            ...(title != null ? { title } : {}),
          });
        } catch (err) {
          return sendError(
            req,
            res,
            Number.isInteger(err?.statusCode) ? err.statusCode : 500,
            typeof err?.code === 'string' ? err.code : 'internal',
            err?.message ?? 'The clone failed.',
          );
        }
        if (
          result == null ||
          typeof result !== 'object' ||
          (result.state !== 'trained' && result.state !== 'failed')
        )
          return sendError(req, res, 500, 'internal');
        return sendJson(req, res, 200, result);
      }
      if (pathname === '/api/gateway/config') {
        const gateway = getGateway ? getGateway() : null;
        if (!gateway) return sendGatewayUnavailable(req, res);
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (body == null || typeof body !== 'object' || Array.isArray(body))
            return sendError(req, res, 400, 'bad_request', 'A JSON object is required.');
          const key = typeof body.key === 'string' ? body.key.trim() : '';
          if (!key || key.length > 200 || CONTROL_CHARS_RE.test(key))
            return sendError(req, res, 400, 'bad_request', 'A setting key is required.');
          const r = await configSetFieldRest(gateway, key, body.value, {
            profile: typeof body.profile === 'string' ? body.profile : undefined,
          });
          if (!r.ok) return sendGatewayFailure(req, res, r, 'gateway config set');
          return sendJson(req, res, 200, r.data);
        }
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return sendError(req, res, 405, 'method_not_allowed');
        const r = await configGetRest(gateway, {
          profile: query.get('profile') || undefined,
        });
        if (!r.ok) return sendGatewayFailure(req, res, r, 'gateway config get');
        return sendJson(req, res, 200, r.data);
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
      // The Sessions page's Workspace card family (S2): the git workspace's own reads and the
      // safety-gated writes. Without a wired workspace (opts.git / lanConfig.git) every route
      // answers 501 unsupported — the shortcuts precedent — until the follow-up wiring pass
      // hands sidekick.mjs's gitWorkspace over. The writes ride gitworkspace.mjs's gates: a
      // safety BLOCK verdict is final, needs_confirm is the state the phone's confirm bar
      // resolves by asking again with confirm:true (never a bypass), and only fixed argv arrays
      // ever reach git/gh — the mode is the phone's permission pick, normalized workspace-side.
      if (pathname === '/api/git/status' || pathname === '/api/git/diff') {
        const git = gitWorkspace();
        if (!git)
          return sendError(req, res, 501, 'unsupported', 'The git workspace is unavailable.');
        if (pathname === '/api/git/status') return sendJson(req, res, 200, await git.status());
        const staged = query.get('staged') === '1' || query.get('staged') === 'true';
        return sendJson(req, res, 200, await git.diff({ staged }));
      }
      if (GIT_WRITE_PATHS.has(pathname)) {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        const git = gitWorkspace();
        if (!git)
          return sendError(req, res, 501, 'unsupported', 'The git workspace is unavailable.');
        const body = await readJsonBody(req);
        if (body == null || typeof body !== 'object' || Array.isArray(body))
          return sendError(req, res, 400, 'bad_request', 'A JSON object is required.');
        // The mode is a hint for the workspace's confirm gates (permission.mjs normalizes it);
        // the edge only bounds its shape. confirm === true is the confirm bar's re-ask.
        const mode =
          typeof body.mode === 'string' &&
          body.mode.length <= 40 &&
          !CONTROL_CHARS_RE.test(body.mode)
            ? body.mode
            : undefined;
        const confirm = body.confirm === true;
        let result;
        if (pathname === '/api/git/commit') {
          const message = typeof body.message === 'string' ? body.message.trim() : '';
          if (message === '')
            return sendError(req, res, 400, 'bad_request', 'Missing commit message.');
          if (message.length > GIT_MESSAGE_MAX)
            return sendError(
              req,
              res,
              400,
              'bad_request',
              `The commit message must be at most ${GIT_MESSAGE_MAX} characters.`,
            );
          result = await git.commit({ message, mode, confirm });
        } else if (pathname === '/api/git/push') {
          result = await git.push({ mode, confirm });
        } else {
          const title = typeof body.title === 'string' ? body.title.trim() : '';
          const prBody = typeof body.body === 'string' ? body.body : '';
          if (title === '')
            return sendError(req, res, 400, 'bad_request', 'Missing pull-request title.');
          if (title.length > GIT_TITLE_MAX)
            return sendError(
              req,
              res,
              400,
              'bad_request',
              `The pull-request title must be at most ${GIT_TITLE_MAX} characters.`,
            );
          if (prBody.length > GIT_BODY_MAX)
            return sendError(
              req,
              res,
              400,
              'bad_request',
              `The pull-request body must be at most ${GIT_BODY_MAX} characters.`,
            );
          result = await git.pr({ title, body: prBody, mode, confirm });
        }
        if (result != null && result.ok === true)
          return sendJson(req, res, 200, {
            ok: true,
            output: typeof result.output === 'string' ? result.output : '',
          });
        // The typed failure ladder: needs_confirm is the confirm bar's state (400 confirm_required,
        // the cron-delete precedent — the message is the bar's reason); a BLOCK verdict keeps its
        // reason at 400; not_configured is a state conflict; a broken git/gh invocation is a 502
        // like every other tool failure; anything unmapped is a 500 with the code riding the log.
        const code = typeof result?.code === 'string' ? result.code : 'internal';
        const message = typeof result?.message === 'string' ? result.message : '';
        if (code === 'needs_confirm')
          return sendError(
            req,
            res,
            400,
            'confirm_required',
            message || 'This git write needs your confirmation.',
          );
        if (code === 'blocked')
          return sendError(
            req,
            res,
            400,
            'blocked',
            message || 'The safety gatekeeper blocks that change.',
          );
        if (code === 'not_configured')
          return sendError(req, res, 409, 'not_configured', message || undefined);
        if (code === 'bad_request')
          return sendError(req, res, 400, 'bad_request', message || undefined);
        if (code === 'git_failed')
          return sendError(req, res, 502, 'git_failed', message || undefined);
        log(`lan: git ${code}${message ? `: ${message}` : ''}`);
        return sendError(req, res, 500, 'internal');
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
    // write allowlist is separate — OPTIONS handling is added above it, and every new POST
    // route is an explicit allowlist entry in the gate below. Loopback stays token-exempt, so
    // desktop-local tooling and the tests are unaffected.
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
    // Read-only everywhere except the write paths: the chat routes (one-shot and streaming), the
    // prompt answering writes, the session delete/rename writes, the cron writes, the abilities
    // writes, the exec-job relay, the wave-2 settings pages' writes (shortcuts, voice clone,
    // gateway config, memory), and the S2 parity pass's git writes (commit/push/pr — the
    // workspace's own safety gates decide, the allowlist only admits the method). Every new POST
    // route is an explicit entry here (§7) — the gate is otherwise untouched, no method is
    // widened, and a non-allowlisted POST still 405s.
    const isExecWrite =
      pathname === '/api/hermes/exec-jobs' ||
      pathname === '/api/hermes/exec-jobs/claim' ||
      EXEC_RESULT_RE.test(pathname);
    const isSessionWrite = SESSION_DELETE_RE.test(pathname) || SESSION_RENAME_RE.test(pathname);
    const isCronWrite =
      pathname === '/api/hermes/cron' ||
      pathname === '/api/hermes/cron/validate' ||
      pathname === '/api/hermes/cron/instantiate' ||
      CRON_ACTION_RE.test(pathname) ||
      CRON_FIRE_RE.test(pathname);
    const isAbilitiesWrite = MCP_WRITE_RE.test(pathname) || SKILL_WRITE_RE.test(pathname);
    const isMemoryWrite =
      MEMORY_FORGET_RE.test(pathname) ||
      pathname === '/api/memory/forget-all' ||
      MEMORY_COMMITMENT_RE.test(pathname);
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      !(
        req.method === 'POST' &&
        (pathname === '/api/hermes/chat' ||
          pathname === '/api/hermes/chat/stream' ||
          pathname === '/api/hermes/chat/prompt' ||
          pathname === '/api/hermes/chat/prompt/ack' ||
          isExecWrite ||
          isSessionWrite ||
          isCronWrite ||
          isAbilitiesWrite ||
          isMemoryWrite ||
          AGENT_CHAT_RE.test(pathname) ||
          pathname === '/api/backend/profile' ||
          pathname === '/api/backend/model' ||
          pathname === '/api/settings' ||
          pathname === '/api/shortcuts' ||
          pathname === '/api/voice/clone' ||
          pathname === '/api/gateway/config' ||
          GIT_WRITE_PATHS.has(pathname))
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
      // The streaming chat, the prompt answering writes, and the prompt restore read (D1). The
      // restore route is a GET (the gate admits reads everywhere); POST to it is not a write.
      if (pathname === '/api/hermes/chat/stream') {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return handleChatStream(req, res);
      }
      if (pathname === '/api/hermes/chat/prompt') {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return handlePromptRespond(req, res);
      }
      if (pathname === '/api/hermes/chat/prompt/ack') {
        if (req.method !== 'POST') return sendError(req, res, 405, 'method_not_allowed');
        return handlePromptAck(req, res);
      }
      if (pathname === '/api/hermes/chat/prompts') {
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return sendError(req, res, 405, 'method_not_allowed');
        return handlePromptsRestore(req, res, query);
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
