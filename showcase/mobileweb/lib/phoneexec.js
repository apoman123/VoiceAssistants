// Phone-exec helpers — the phone side of the phone-exec relay: parse the agent's `phone-run`
// fenced blocks out of a reply, format execution results into the follow-up message sent back to
// the agent, and run agent-authored code in an on-device sandbox. Parsing and formatting are pure
// (unit-testable in node); the sandbox runner uses a Worker realm when one exists (no DOM, fetch
// disabled, hard timeout) and degrades to a best-effort synchronous run without one.

/** The fence marker the consoles and the agent instruction agree on. */
const FENCE = '```';
/** Fenced `phone-run` blocks: the info string may carry trailing spaces before the newline. */
const PHONE_RUN_RE = /```phone-run[^\S\n]*\n([\s\S]*?)```/g;
/** Marks output cut at the cap so the agent knows it is partial. */
const TRUNCATION_MARK = '\n… [truncated]';

/**
 * Extract the `phone-run` fenced blocks from an agent reply.
 * @param {string} text the reply (non-strings are treated as empty).
 * @returns {{code: string, index: number}[]} blocks in order of appearance; empty blocks are
 *   skipped and index is where the fence starts in the text.
 */
export function extractPhoneRunBlocks(text) {
  if (typeof text !== 'string' || text === '') return [];
  const blocks = [];
  PHONE_RUN_RE.lastIndex = 0;
  let m;
  while ((m = PHONE_RUN_RE.exec(text)) !== null) {
    const code = m[1].trim();
    if (code !== '') blocks.push({ code, index: m.index });
  }
  return blocks;
}

/**
 * Format sandbox execution results into the follow-up message the phone sends back to the agent.
 * @param {object[]} results one entry per snippet: { code, ok, stdout, stderr, error, durationMs }.
 * @returns {string} plain text; '' when there is nothing to report.
 */
export function formatExecFeedback(results) {
  const list = Array.isArray(results)
    ? results.filter((r) => r != null && typeof r === 'object')
    : [];
  if (list.length === 0) return '';
  const parts = ['Phone execution results — ran on this phone in a sandboxed JS realm:'];
  list.forEach((r, i) => {
    const code = typeof r.code === 'string' ? r.code : '';
    const stdout = typeof r.stdout === 'string' ? r.stdout : '';
    const stderr = typeof r.stderr === 'string' ? r.stderr : '';
    const error = typeof r.error === 'string' && r.error !== '' ? r.error : null;
    const dur = Number.isFinite(r.durationMs) ? ` (${r.durationMs} ms)` : '';
    const sections = [
      `--- snippet ${i + 1}${dur} — exit: ${r.ok === true ? 'ok' : 'error'} ---`,
      code !== '' ? `${FENCE}js\n${code}\n${FENCE}` : null,
      stdout !== '' ? `stdout:\n${stdout}` : null,
      stderr !== '' ? `stderr:\n${stderr}` : null,
      error !== null ? `error: ${error}` : null,
    ].filter((s) => s !== null);
    parts.push(sections.join('\n'));
  });
  return parts.join('\n\n');
}

// ── Sandbox runner ────────────────────────────────────────────────────

/**
 * The Worker realm's source: fetch is overridden to reject (no network), console is captured,
 * the snippet runs through new Function, and the outcome posts back to the main thread.
 */
const WORKER_SOURCE = [
  "self.fetch = () => Promise.reject(new Error('network is disabled in the phone sandbox'));",
  'self.onmessage = (event) => {',
  '  const out = [];',
  '  const fmt = (v) => {',
  '    try {',
  "      return typeof v === 'string' ? v : JSON.stringify(v) ?? String(v);",
  '    } catch {',
  '      return String(v);',
  '    }',
  '  };',
  "  const emit = (kind) => (...args) => out.push({ kind, text: args.map(fmt).join(' ') });",
  '  self.console = {',
  "    log: emit('log'),",
  "    info: emit('log'),",
  "    debug: emit('log'),",
  "    warn: emit('warn'),",
  "    error: emit('error'),",
  '  };',
  '  self.print = self.console.log;',
  '  try {',
  '    new Function(event.data.code)();',
  '    postMessage({ out });',
  '  } catch (err) {',
  '    postMessage({ out, error: String((err && err.message) || err) });',
  '  }',
  '};',
].join('\n');

/**
 * Run agent-authored code in the phone's sandbox.
 * Worker path (browser): the code runs in a Worker spawned from a Blob — no DOM access, fetch
 * overridden to reject, and a wall-clock timeout terminates the worker. Fallback (no Worker
 * realm, e.g. node tests): a best-effort synchronous run in the current realm with console
 * capture — it cannot interrupt an infinite loop.
 * @param {string} code the snippet text.
 * @param {object} [opts] { timeoutMs = 10000, maxOutputChars = 8192 }.
 * @returns {Promise<{ok: boolean, stdout: string, stderr: string, error: string|null, durationMs: number}>}
 */
export function runPhoneSandbox(code, opts = {}) {
  const { timeoutMs = 10_000, maxOutputChars = 8192 } = opts;
  const text = typeof code === 'string' ? code : '';
  const started = Date.now();
  if (text.trim() === '') {
    return Promise.resolve({
      ok: false,
      stdout: '',
      stderr: '',
      error: 'Nothing to run.',
      durationMs: 0,
    });
  }
  const url = workerUrl();
  if (url == null) {
    return Promise.resolve(runSync(text, { maxOutputChars, started }));
  }
  return runInWorker(url, text, { timeoutMs, maxOutputChars, started });
}

/** A Blob URL for the worker source, or null when no Worker realm is available. */
function workerUrl() {
  try {
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined') return null;
    if (typeof URL?.createObjectURL !== 'function') return null;
    return URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
  } catch {
    return null;
  }
}

/** Runs the snippet inside the worker; the timeout terminates it and reports a failed run. */
function runInWorker(url, code, { timeoutMs, maxOutputChars, started }) {
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(url);
    } catch {
      URL.revokeObjectURL(url);
      resolve(runSync(code, { maxOutputChars, started }));
      return;
    }
    let settled = false;
    const finish = (data, timedOut) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      worker.terminate();
      URL.revokeObjectURL(url);
      resolve(
        timedOut
          ? {
              ok: false,
              stdout: '',
              stderr: '',
              error: `Timed out after ${timeoutMs} ms.`,
              durationMs: Date.now() - started,
            }
          : finalize(data, { maxOutputChars, started }),
      );
    };
    const timer = globalThis.setTimeout(() => finish(null, true), timeoutMs);
    worker.onmessage = (event) => finish(event.data, false);
    worker.onerror = (event) =>
      finish({ out: [], error: String(event?.message ?? 'sandbox worker error') }, false);
    worker.postMessage({ code });
  });
}

/** Synchronous fallback run: console/print captured for the duration, then everything restored. */
function runSync(code, { maxOutputChars, started }) {
  const out = [];
  const fmt = (v) => {
    try {
      return typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v));
    } catch {
      return String(v);
    }
  };
  const emit =
    (kind) =>
    (...args) =>
      out.push({ kind, text: args.map(fmt).join(' ') });
  const realConsole = globalThis.console;
  const hadPrint = 'print' in globalThis;
  const realPrint = globalThis.print;
  try {
    globalThis.console = {
      log: emit('log'),
      info: emit('log'),
      debug: emit('log'),
      warn: emit('warn'),
      error: emit('error'),
    };
    globalThis.print = globalThis.console.log;
    new Function(code)();
    return finalize({ out }, { maxOutputChars, started });
  } catch (err) {
    return finalize(
      { out, error: String((err && err.message) || err) },
      { maxOutputChars, started },
    );
  } finally {
    globalThis.console = realConsole;
    if (hadPrint) globalThis.print = realPrint;
    else delete globalThis.print;
  }
}

/** Shapes a worker/fallback outcome into the result the relay and the feedback message consume. */
function finalize(data, { maxOutputChars, started }) {
  const out = Array.isArray(data?.out) ? data.out : [];
  const isErr = (line) => line?.kind === 'warn' || line?.kind === 'error';
  const stdout = capOutput(
    out
      .filter((line) => !isErr(line))
      .map((line) => line?.text ?? '')
      .join('\n'),
    maxOutputChars,
  );
  const stderr = capOutput(
    out
      .filter(isErr)
      .map((line) => line?.text ?? '')
      .join('\n'),
    maxOutputChars,
  );
  const error = typeof data?.error === 'string' && data.error !== '' ? data.error : null;
  return { ok: error == null, stdout, stderr, error, durationMs: Date.now() - started };
}

/** Caps captured output at the limit and marks the cut. */
function capOutput(text, limit) {
  if (typeof text !== 'string' || text === '') return text === '' ? '' : text;
  return text.length <= limit ? text : `${text.slice(0, limit)}${TRUNCATION_MARK}`;
}
