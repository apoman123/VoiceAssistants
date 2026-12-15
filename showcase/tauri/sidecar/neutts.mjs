// Spoken replies through NeuTTS, a local text-to-speech model served by a small resident HTTP server
// (neutts-server.py) that the sidecar starts on this computer. No API key: it runs on the machine, so a
// reply never leaves it. The server loads the neutts-air model once and keeps it resident; each sentence is
// one POST /synthesize that comes back as 24 kHz 16-bit mono PCM.
// - One NeuttsVoice per reply, the same shape as StudioVoice: say() as sentences come, end() when the text is
//   done, abort() to stop. Sentences are synthesized one at a time (the model is not concurrent) and each one's
//   audio is played as it arrives.
// - CPU inference is slow (tens of seconds per sentence), so timeouts are generous, and the first sentence waits
//   for the model to finish loading (the server answers 503 until it is) instead of failing.
// - A failure is reported (onError, with a reason) and the reply stays text; it never falls back to a paid
//   service. Loopback only. Address: VOICEASSISTANTS_NEUTTS_URL (loopback http), else 127.0.0.1:3901.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const NEUTTS_DEFAULT_URL = 'http://127.0.0.1:3901';
export const NEUTTS_RATE = 24000;
// Generous on purpose: one sentence of CPU synthesis can take tens of seconds, and a cold start also waits for
// the model to load, which the server reports through /health (503 until it is ready).
export const SENTENCE_TIMEOUT = 120_000;
export const READY_TIMEOUT = 90_000;
const READY_RETRY_MS = 2_000; // how long to wait between "still loading" polls

// What the user reads when it isn't working, by reason.
export const NEUTTS_MESSAGES = {
  offline: 'The NeuTTS speech server isn’t running.',
  starting: 'NeuTTS is still loading its model. Give it a moment, then try again.',
  error: 'NeuTTS ran into a problem',
  timeout: 'NeuTTS took too long to answer.',
};

/** NeuTTS server's base URL; anything that isn't a loopback http URL falls back to the default. */
export function neuttsUrl(env = process.env) {
  const raw = env.VOICEASSISTANTS_NEUTTS_URL;
  if (!raw) return NEUTTS_DEFAULT_URL;
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
      return u.origin;
  } catch {
    /* not a URL */
  }
  return NEUTTS_DEFAULT_URL;
}

/**
 * Is the NeuTTS server up and its model loaded? Never throws.
 * { ok, reason, message, loaded_s } — reason: 'offline' | 'starting' | 'error'.
 */
export async function neuttsStatus({ fetchImpl = fetch, base = neuttsUrl(), timeout = 3000 } = {}) {
  let r;
  try {
    r = await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(timeout) });
  } catch {
    return { ok: false, reason: 'offline', message: NEUTTS_MESSAGES.offline };
  }
  const health = await r.json().catch(() => ({}));
  if (health.status === 'ready')
    return { ok: true, reason: null, message: null, loaded_s: health.loaded_s ?? null };
  if (health.status === 'error')
    return {
      ok: false,
      reason: 'error',
      message: `${NEUTTS_MESSAGES.error}: ${String(health.error ?? '').slice(0, 160)}`,
    };
  return { ok: false, reason: 'starting', message: NEUTTS_MESSAGES.starting }; // still loading
}

// Voice cues ([warm], [laughing]) are Fish Audio's; NeuTTS would read them out.
/** Text with voice cues and extra whitespace stripped, ready to speak. */
export const plain = (text) =>
  String(text ?? '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Builds the error for a failure, with its reason and how much was heard. */
const fail = (reason, detail, heard) => {
  const msg = NEUTTS_MESSAGES[reason] ?? NEUTTS_MESSAGES.error;
  const e = new Error(
    detail && reason === 'error'
      ? `${msg}: ${String(detail).slice(0, 200)}`
      : /[.!?]$/.test(msg)
        ? msg
        : `${msg}.`,
  );
  e.reason = reason;
  e.heard = heard;
  return e;
};

/**
 * One reply's voice, the same shape as StudioVoice: say() as many times as needed, then end(); abort() stops at
 * once. onAudio(Uint8Array, rate) gets whole 16-bit samples; onEnd() after the last audio; onError(err) instead,
 * with err.reason ('offline' | 'starting' | 'timeout' | 'error') and err.heard.
 */
export class NeuttsVoice {
  /** One reply's voice, configured with its endpoint, callbacks and timeouts. */
  constructor({
    base = neuttsUrl(),
    fetchImpl = fetch,
    onAudio,
    onEnd,
    onError,
    sentenceTimeout = SENTENCE_TIMEOUT,
    readyTimeout = READY_TIMEOUT,
    readyRetryMs = READY_RETRY_MS,
  } = {}) {
    Object.assign(this, {
      base,
      fetchImpl,
      onAudio,
      onEnd,
      onError,
      sentenceTimeout,
      readyTimeout,
      readyRetryMs,
    });
    this.queue = [];
    this.state = 'new'; // new → open → done
    this.ending = false;
    this.busy = false; // a sentence is being synthesized
    this.heard = false;
    this.rate = NEUTTS_RATE;
    this.timer = null;
    this.ctrl = null; // AbortController for the request in flight
  }

  /** Marks the voice open. HTTP has no socket to open, so this only flips the state. */
  open() {
    if (this.state !== 'new') return this;
    this.state = 'open';
    return this;
  }

  /** Queues a sentence to be spoken; opens on first use. */
  say(text) {
    if (this.state === 'done' || this.ending) return;
    const t = plain(text);
    if (!t) return;
    if (this.state === 'new') this.open();
    this.queue.push(t);
    this.pump();
  }

  /** Signals the last sentence; finishes once the queue drains. */
  end() {
    if (this.state === 'done' || this.ending) return;
    this.ending = true;
    if (this.state === 'new') {
      this.state = 'done';
      this.onEnd?.();
      return;
    } // nothing was said
    this.pump();
  }

  /** Stops at once, dropping the rest of the reply and any request in flight. */
  abort() {
    this.close();
  }

  /** Synthesizes the next queued sentence when free, or finishes. */
  pump() {
    if (this.state !== 'open' || this.busy) return;
    const text = this.queue.shift();
    if (text == null) {
      if (this.ending) this.finish();
      return;
    }
    this.busy = true;
    this.synth(text, Date.now() + this.readyTimeout);
  }

  /**
   * POSTs one sentence. While the model loads the server answers 503; this waits READY_RETRY_MS and tries again
   * until readyTimeout passes, then fails with 'starting'. A 200 carries the sentence's PCM.
   */
  async synth(text, deadline) {
    if (this.state === 'done') return;
    this.ctrl = new AbortController();
    this.arm(this.sentenceTimeout);
    let r;
    try {
      r = await this.fetchImpl(`${this.base}/synthesize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: this.ctrl.signal,
      });
    } catch (e) {
      this.clear();
      if (this.state === 'done') return; // aborted (by abort() or the timeout handler) — already reported
      this.fail(e?.name === 'AbortError' ? 'timeout' : 'offline');
      return;
    }
    this.clear();
    if (this.state === 'done') return;
    if (r.status === 503) {
      if (Date.now() >= deadline) return this.fail('starting');
      await new Promise((res) => {
        const t = setTimeout(res, this.readyRetryMs);
        t.unref?.();
      });
      if (this.state === 'done') return;
      return this.synth(text, deadline);
    }
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      return this.fail('error', body.error ?? `HTTP ${r.status}`);
    }
    const body = await r.json().catch(() => null);
    if (!body?.pcm) return this.fail('error', 'the server sent no audio');
    this.rate = Number(body.rate) || NEUTTS_RATE;
    const pcm = Buffer.from(body.pcm, 'base64');
    if (pcm.length) {
      this.heard = true;
      this.onAudio?.(pcm, this.rate);
    }
    this.busy = false;
    this.pump();
  }

  /** Starts the silence timer that fails with 'timeout' after ms. */
  arm(ms) {
    this.clear();
    this.timer = setTimeout(() => {
      try {
        this.ctrl?.abort();
      } catch {
        /* already settled */
      }
      this.fail('timeout');
    }, ms);
    this.timer.unref?.();
  }
  /** Cancels the pending silence timer. */
  clear() {
    clearTimeout(this.timer);
    this.timer = null;
  }
  /** Ends the reply for good, dropping the queue and any request in flight. */
  close() {
    if (this.state === 'done') return;
    this.state = 'done';
    this.clear();
    this.queue.length = 0;
    try {
      this.ctrl?.abort();
    } catch {
      /* already settled */
    }
  }
  /** Closes and reports the reply as done. */
  finish() {
    if (this.state === 'done') return;
    this.close();
    this.onEnd?.();
  }
  /** Reports a failure and closes, noting how much was heard. */
  fail(reason, detail) {
    if (this.state === 'done') return;
    const heard = this.heard;
    this.close();
    this.onError?.(fail(reason, detail, heard));
  }
}

// ---------- the resident server's lifecycle (neutts-server.py, started by the sidecar) ----------

// The server we started, while it runs; null when it isn't. Kept at module level so a second ensure() waits on
// the same process instead of spawning a duplicate, and stopNeuttsServer() can end it.
let serverProc = null;

/** The loopback port the server listens on: VOICEASSISTANTS_NEUTTS_PORT, else 3901. */
export function neuttsPort(env = process.env) {
  const n = Number(env.VOICEASSISTANTS_NEUTTS_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 3901;
}

/** neutts-server.py: VOICEASSISTANTS_NEUTTS_SERVER, else the copy shipped next to this module (or the bundle). */
export function neuttsServerScript(env = process.env) {
  if (env.VOICEASSISTANTS_NEUTTS_SERVER) return env.VOICEASSISTANTS_NEUTTS_SERVER;
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'neutts-server.py');
}

/**
 * The Python that has NeuTTS installed: VOICEASSISTANTS_NEUTTS_PYTHON, else the venv in the data directory
 * (neutts-venv2, then neutts-venv). Returns null when neither exists.
 */
export function resolveNeuttsPython({ dataDir, env = process.env } = {}) {
  if (env.VOICEASSISTANTS_NEUTTS_PYTHON) return env.VOICEASSISTANTS_NEUTTS_PYTHON;
  if (!dataDir) return null;
  const exe =
    process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');
  for (const name of ['neutts-venv2', 'neutts-venv']) {
    const p = path.join(dataDir, name, exe);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Makes sure the NeuTTS server is running with its model loaded, starting it when it is not, and waits for
 * /health. Never throws; the answer is the last status. dataDir locates the venv; spawnImpl/fetchImpl are
 * injectable for tests.
 *
 * Args:
 *   dataDir — the app's data directory, where the NeuTTS venv lives (or pythonPath given directly).
 *   pythonPath — the Python to run the server with; resolved from dataDir when not given.
 *
 * Returns:
 *   { ok, reason, message, loaded_s? } — ok when the model is ready to speak.
 */
export async function ensureNeuttsServer({
  dataDir,
  pythonPath = null,
  serverScript = neuttsServerScript(),
  spawnImpl = spawn,
  fetchImpl = fetch,
  base = neuttsUrl(),
  port = neuttsPort(),
  readyTimeout = READY_TIMEOUT,
  log = () => {},
} = {}) {
  const up = await neuttsStatus({ fetchImpl, base });
  if (up.ok || up.reason === 'starting') return up; // ready, or already loading: nothing to start
  if (up.reason === 'error') return up; // the model failed to load; report it, don't respawn in a loop
  // Offline: make sure a process is running (spawn one only when none is alive), then wait for it.
  if (!serverProc || serverProc.exitCode != null) {
    const py = pythonPath || resolveNeuttsPython({ dataDir });
    if (!py)
      return {
        ok: false,
        reason: 'error',
        message:
          'NeuTTS needs its Python environment (neutts-venv) in the data folder; none was found. Set VOICEASSISTANTS_NEUTTS_PYTHON.',
      };
    try {
      const proc = spawnImpl(py, [serverScript, '--port', String(port)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      serverProc = proc;
      proc.on('error', (e) => log('neutts_server_error', { message: e.message }));
      proc.stdout?.on('data', () => {}); // drain: the loader's progress must not fill the pipe and block it
      proc.stderr?.on('data', () => {});
      log('neutts_server_spawn', { port });
    } catch (e) {
      return {
        ok: false,
        reason: 'error',
        message: `The NeuTTS server could not start: ${e.message}`,
      };
    }
  }
  const deadline = Date.now() + readyTimeout;
  for (;;) {
    const s = await neuttsStatus({ fetchImpl, base });
    if (s.ok || s.reason === 'error') return s;
    if (serverProc && serverProc.exitCode != null)
      return {
        ok: false,
        reason: 'error',
        message: 'The NeuTTS server stopped while it was starting.',
      };
    if (Date.now() >= deadline)
      return { ok: false, reason: 'starting', message: NEUTTS_MESSAGES.starting };
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Ends the NeuTTS server if the sidecar started it. Safe to call when none is running. */
export function stopNeuttsServer() {
  const p = serverProc;
  serverProc = null;
  if (!p) return;
  try {
    p.kill();
  } catch {
    /* already gone */
  }
}
