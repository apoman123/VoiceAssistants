// hermes.mjs — window into the user's Hermes agent install for the console pages: read-only browsing
// (profiles, sessions, cron) plus the write paths (chatSend, deleteSession, renameSession). Everything goes
// through the installed hermes CLI (VOICEASSISTANTS_HERMES_BIN, else the platform default bin path): no state.db access and
// no new dependencies. The VOICEASSISTANTS_ overrides are deliberate — hermes's own HERMES_HOME points at a profile folder
// when set inside a hermes session, which is not where the CLI lives. Parsers are pure functions over the CLI's
// v0.23.0 output shapes, fixture-tested in test/hermes.test.mjs; every model function takes { env, run } so tests
// inject fixtures instead of spawning.
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const HERMES_TIMEOUT_MS = 20_000;
/** Chat guardrails: --max-turns caps the turn count; runBudget caps the run as the process
 *  timeout (the hermes gateway rejects a --run-budget flag). */
export const CHAT_RUN_BUDGET_S = 300;
export const CHAT_MAX_TURNS = 20;
/**
 * The execution-context instruction prepended to every phone-mode message. Single source both
 * consoles share: it tells the agent how to hand code to the phone (`phone-run` fenced blocks)
 * and forbids claiming execution it has not seen results for.
 */
export const PHONE_EXEC_INSTRUCTION =
  'Execution context: the user is talking from a phone. When your answer needs code executed, ' +
  'wrap each JavaScript snippet in a fenced block whose info string is phone-run — the console ' +
  'runs it on the phone in a sandbox (no network, no DOM, output captured) and sends the output ' +
  'back to you. Never claim code ran unless you see phone-run results.';
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const EM_DASH = '—';

/** A CLI failure with a stable code, so the UI can tell "hermes missing" from "command failed". */
export class HermesCliError extends Error {
  /** @param {string} code One of hermes_missing, hermes_timeout, hermes_failed, not_found. @param {string} message Human detail. */
  constructor(code, message) {
    super(message);
    this.name = 'HermesCliError';
    this.code = code;
  }
}

/** The Hermes home folder: VOICEASSISTANTS_HERMES_HOME (or JARVIS_HERMES_HOME), else %LOCALAPPDATA%\hermes on Windows, ~/.hermes elsewhere. */
export const hermesHome = (env = process.env) =>
  env.VOICEASSISTANTS_HERMES_HOME ||
  env.JARVIS_HERMES_HOME ||
  (process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'hermes')
    : path.join(os.homedir(), '.hermes'));

/** The hermes executable: VOICEASSISTANTS_HERMES_BIN (or JARVIS_HERMES_BIN), else <home>/bin/hermes.exe on Windows, bare `hermes` elsewhere. */
export const hermesBin = (env = process.env) =>
  env.VOICEASSISTANTS_HERMES_BIN ||
  env.JARVIS_HERMES_BIN ||
  (process.platform === 'win32' ? path.join(hermesHome(env), 'bin', 'hermes.exe') : 'hermes');

/** ANSI colour sequences removed — the CLI colours on a terminal; a pipe should come back clean anyway. */
export const stripAnsi = (text) => String(text ?? '').replace(ANSI, '');

/** CLI output split into lines (Windows prints CRLF). */
const toLines = (text) => stripAnsi(text).split(/\r?\n/);

/** A table cell that is the em dash (or empty) means "nothing here": null. */
const cell = (value) => (value === EM_DASH || value === '' ? null : value);

/**
 * Run the hermes CLI once and resolve with its stdout.
 *
 * `input` (a string) is written to stdin — the chat path uses it with `--query-file -` so user
 * text is never shell-interpreted; `maxBuffer` raises the stdout cap for long replies.
 * `mergeStderr` (the chat path) resolves with stdout+stderr instead: on a successful quiet
 * one-shot run the `session_id:` marker rides on stderr, and parseChatOutput strips it.
 *
 * Rejects with HermesCliError: hermes_missing (no binary), hermes_timeout, or hermes_failed (non-zero exit,
 * last stderr lines in the message). windowsHide keeps no console window flashing on Windows.
 */
export function runHermes(
  args,
  {
    env = process.env,
    bin,
    timeout = HERMES_TIMEOUT_MS,
    input,
    maxBuffer,
    mergeStderr = false,
  } = {},
) {
  const exe = bin || hermesBin(env);
  return new Promise((resolve, reject) => {
    const child = execFile(
      exe,
      args,
      { timeout, windowsHide: true, maxBuffer },
      (error, stdout, stderr) => {
        if (error) {
          if (error.code === 'ENOENT') {
            reject(
              new HermesCliError(
                'hermes_missing',
                `hermes CLI not found at ${exe}; set HERMES_BIN.`,
              ),
            );
          } else if (error.killed || /timed out/i.test(String(error.message))) {
            reject(
              new HermesCliError(
                'hermes_timeout',
                `hermes ${args.join(' ')} timed out after ${timeout} ms.`,
              ),
            );
          } else {
            const tail = stripAnsi(stderr).trim().split('\n').slice(-3).join(' ');
            reject(
              new HermesCliError(
                'hermes_failed',
                `hermes ${args.join(' ')} failed: ${tail || error.message}`,
              ),
            );
          }
          return;
        }
        resolve(mergeStderr ? `${stripAnsi(stdout)}${stripAnsi(stderr)}` : stripAnsi(stdout));
      },
    );
    // execFile has no `input` option: feed stdin by hand and close it, so a
    // `--query-file -` reader sees EOF. EPIPE (the child exited first) is
    // ignored — the exit callback reports the real error.
    if (input != null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/** The version inside a `hermes --version` string ("Hermes Agent v0.23.0 …"), or null. */
export const versionFromText = (text) => {
  const m = /v?(\d+\.\d+\.\d+)/.exec(String(text ?? ''));
  return m ? m[1] : null;
};

/**
 * Parse `hermes profile list`'s table: Profile (◆ marks the current one), Model, Gateway, Alias, Distribution.
 * Read from both ends positionally so a column pair padded with a single space still splits.
 */
export function parseProfileList(text) {
  const out = [];
  for (const line of toLines(text)) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      /^[-─\s]+$/.test(trimmed) ||
      trimmed.startsWith('Profile ') ||
      trimmed.startsWith('…')
    )
      continue;
    const cols = trimmed.split(/\s{2,}/);
    if (cols.length < 5) continue;
    const [head, ...rest] = cols;
    out.push({
      name: head.replace(/^◆\s*/, ''),
      current: head.startsWith('◆'),
      model: rest.length > 3 ? rest.slice(0, rest.length - 3).join(' ') : null,
      gateway: cell(rest[rest.length - 3]),
      alias: cell(rest[rest.length - 2]),
      distribution: cell(rest[rest.length - 1]),
    });
  }
  return out;
}

/** Parse `hermes profile show <name>`'s "Key:   value" lines into one profile detail object. */
export function parseProfileShow(text) {
  const raw = {};
  for (const line of toLines(text)) {
    const m = /^\s*([A-Za-z.@ ]+?):\s+(.*)$/.exec(line);
    if (m) raw[m[1].trim()] = m[2].trim();
  }
  const alias = raw.Alias ?? '';
  return {
    name: raw.Profile ?? null,
    path: raw.Path ?? null,
    model: raw.Model ?? null,
    gateway: raw.Gateway ?? null,
    skills: raw.Skills !== undefined ? Number(raw.Skills) || 0 : null,
    dotEnv: raw['.env'] === 'exists',
    soulMd: raw['SOUL.md'] === 'exists',
    alias: alias ? alias.split(/\s+/)[0] : null,
    aliasRaw: alias || null,
  };
}

/** Parse `hermes sessions list`'s table. Two shapes share this command: the 4-column
 * Title/Workspace/Last Active/ID table, and a 5-column Preview/Workspace/Last Active/Src/ID
 * table (when sessions carry a source). Rows are told apart by their split width; "…"
 * overflow lines and both header forms are skipped. */
export function parseSessionsList(text) {
  const out = [];
  for (const line of toLines(text)) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      /^[-─…\s]+$/.test(trimmed) ||
      trimmed.startsWith('Title ') ||
      trimmed.startsWith('Preview ') ||
      trimmed.startsWith('…')
    )
      continue;
    const cols = trimmed.split(/\s{2,}/);
    if (cols.length === 5) {
      out.push({
        title: cols[0],
        workspace: cell(cols[1]),
        lastActive: cols[2],
        source: cols[3],
        id: cols[4],
      });
      continue;
    }
    if (cols.length !== 4) continue;
    out.push({
      title: cols[0],
      workspace: cell(cols[1]),
      lastActive: cols[2],
      source: null,
      id: cols[3],
    });
  }
  return out;
}

/**
 * The CLI's relative "Last Active" text ("just now", "17h ago", "yesterday", "3d ago")
 * as elapsed milliseconds, or null when it is not a relative form (absolute dates sink
 * to the end of a merged list instead of being guessed at).
 */
export function lastActiveMs(text) {
  const t = String(text ?? '')
    .trim()
    .toLowerCase();
  if (!t) return null;
  if (t === 'just now') return 0;
  if (t === 'yesterday') return 86_400_000;
  let m;
  if ((m = /^(\d+)m(?:in(?:utes?)?)? ago$/.exec(t))) return Number(m[1]) * 60_000;
  if ((m = /^(\d+)h(?:ours?(?: \d+m(?:in(?:utes?)?)?)?)? ago$/.exec(t)))
    return Number(m[1]) * 3_600_000;
  if ((m = /^(\d+)d(?:ays?(?: \d+h)?)? ago$/.exec(t))) return Number(m[1]) * 86_400_000;
  if ((m = /^(\d+)w(?:eeks?(?: \d+d)?)? ago$/.exec(t))) return Number(m[1]) * 604_800_000;
  if ((m = /^(\d+)mo?(?:nths?)? ago$/.exec(t))) return Number(m[1]) * 2_592_000_000;
  if ((m = /^(\d+)y(?:ears?)? ago$/.exec(t))) return Number(m[1]) * 31_536_000_000;
  return null;
}

/** A message's content as text: a plain string, or an array of parts whose .text is shown. */
const messageText = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).join('');
  }
  return '';
};

/** Parse `hermes sessions export --format jsonl -`: one session object per line carrying its messages. */
export function parseExport(text) {
  let session = null;
  const messages = [];
  let count = 0;
  for (const line of toLines(text)) {
    count += 1;
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      throw new HermesCliError('hermes_failed', `export line ${count} is not JSON`);
    }
    session = {
      id: obj.id ?? null,
      title: obj.title ?? null,
      model: obj.model ?? null,
      source: obj.source ?? null,
      profile: obj.profile_name ?? null,
      startedAt: obj.started_at ?? null,
      lastActiveAt: obj.last_activity_at ?? null,
      messageCount: obj.message_count ?? null,
      toolCallCount: obj.tool_call_count ?? null,
      inputTokens: obj.input_tokens ?? null,
      outputTokens: obj.output_tokens ?? null,
      estimatedCostUsd: obj.estimated_cost_usd ?? null,
    };
    for (const m of Array.isArray(obj.messages) ? obj.messages : []) {
      messages.push({
        role: m.role ?? null,
        text: messageText(m.content),
        at: m.timestamp ?? null,
      });
    }
  }
  return { session, messages };
}

/**
 * Parse `hermes chat -Q --format text` output (stdout, plus stderr when the chat path
 * merges it): the final reply, then a trailing "session_id: <id>" marker. The CLI's status
 * lines ("↻ Resumed session …", "Model restored from session: …") are diagnostics, not
 * reply content, and are dropped wherever they appear — with merged streams they land
 * after the reply, not before it. sessionId is null when the CLI printed no marker
 * (an older output shape).
 */
export function parseChatOutput(text) {
  const lines = toLines(text);
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let sessionId = null;
  const last = lines.length ? lines[lines.length - 1].trim() : '';
  const m = /^session_id:\s*(\S+)$/.exec(last);
  if (m) {
    sessionId = m[1];
    lines.pop();
  }
  const kept = lines.filter(
    (l) => !/^↻\s/.test(l.trim()) && !l.trim().startsWith('Model restored from session:'),
  );
  return { reply: kept.join('\n').trim(), sessionId };
}

/** cron list detail label → model key (the CLI pads labels to 11 chars, multi-word included). */
const CRON_LABELS = {
  Name: 'name',
  Schedule: 'schedule',
  Repeat: 'repeat',
  'Next run': 'nextRun',
  Overdue: 'overdue',
  Deliver: 'deliver',
  Skills: 'skills',
  'Last run': 'lastRun',
  Execution: 'execution',
  Dispatch: 'dispatch',
};

/** Parse `hermes cron list [--all]`: a banner, then "  <id> [state]" blocks of "Label:  value" rows. */
export function parseCronList(text) {
  const all = toLines(text);
  const joined = all.join('\n');
  const profile = /profile:\s*([^)]+)\)/.exec(joined)?.[1]?.trim() ?? null;
  const empty = /^No scheduled jobs in profile/.test(joined.trim());
  const jobs = [];
  let job = null;
  for (const line of all) {
    const head = /^ {2}([0-9a-f]{6,}) \[(\w+)\]\s*$/.exec(line);
    if (head) {
      job = {
        id: head[1],
        state: head[2],
        name: null,
        schedule: null,
        repeat: null,
        nextRun: null,
        deliver: null,
        skills: null,
        lastRun: null,
        execution: null,
        dispatch: null,
        warnings: [],
      };
      jobs.push(job);
      continue;
    }
    if (!job) continue;
    const warn = /^ {4}⚠\s*(.*)$/.exec(line);
    if (warn) {
      job.warnings.push(warn[1].trim());
      continue;
    }
    const detail = /^ {4}([A-Z][A-Za-z]*(?: [A-Za-z]+)*):\s*(.*)$/.exec(line);
    if (!detail || !CRON_LABELS[detail[1]]) continue;
    const key = CRON_LABELS[detail[1]];
    const value = detail[2].trim();
    if (key === 'lastRun') {
      const [at, ...rest] = value.split(/\s{2,}/);
      job.lastRun = { at: at ?? null, status: rest.join(' ').trim() || null };
    } else if (key === 'execution') {
      const [status, id] = value.split(/\s{2,}/);
      job.execution = { status: status || null, id: id ?? null };
    } else {
      job[key] = value === '' ? null : value;
    }
  }
  return { profile, empty, jobs };
}

/** Parse `hermes cron runs <job-id>`: "<exec-id>  <status>  job=…  source=…  <iso>" plus indented detail lines. */
export function parseCronRuns(text) {
  const out = [];
  let current = null;
  for (const line of toLines(text)) {
    const m = /^([0-9a-f]{12,})\s+(\S+)\s+job=(\S+)\s+source=(\S+)\s+(\S+)\s*$/.exec(
      line.trimEnd(),
    );
    if (m) {
      current = { id: m[1], status: m[2], jobId: m[3], source: m[4], at: m[5], detail: null };
      out.push(current);
      continue;
    }
    const detail = /^ {4}(.+)$/.exec(line);
    if (detail && current)
      current.detail = current.detail ? `${current.detail} ${detail[1].trim()}` : detail[1].trim();
  }
  return out;
}

/** Parse `hermes cron status`: gateway liveness, PID, ticker heartbeat, and whether any job is active. */
export function parseCronStatus(text) {
  const joined = toLines(text).join('\n');
  return {
    gatewayRunning: /Gateway is running/.test(joined),
    pid: Number(/PID:?\s*(\d+)/.exec(joined)?.[1] ?? 0) || null,
    heartbeat: /Ticker heartbeat:\s*(.+)/.exec(joined)?.[1]?.trim() ?? null,
    hosts: /serving profiles\s+(.+)$/m.exec(joined)?.[1]?.trim() ?? null,
    noActiveJobs: /No active jobs/.test(joined),
  };
}

/** Whether the hermes CLI is reachable, and its version when it is (never throws). */
export async function hermesPresence({ env, run = runHermes } = {}) {
  try {
    return { found: true, version: versionFromText(await run(['--version'], { env })) };
  } catch (error) {
    return { found: false, version: null, code: error?.code ?? 'hermes_failed' };
  }
}

/** Every Hermes profile: name, model, gateway, alias, and which one is current (◆). */
export async function listProfiles({ env, run = runHermes } = {}) {
  return parseProfileList(await run(['profile', 'list'], { env }));
}

/** One profile's detail lines: path, model, gateway, skills count, .env/SOUL.md presence, alias. */
export async function profileInfo(name, { env, run = runHermes } = {}) {
  return parseProfileShow(await run(['profile', 'show', name], { env }));
}

/** Recent sessions (title, workspace, last active, id), newest first as the CLI lists them. */
export async function listSessions({ limit = 20, source, profile, env, run = runHermes } = {}) {
  const args = [...(profile ? ['-p', profile] : []), 'sessions', 'list', '--limit', String(limit)];
  if (source) args.push('--source', source);
  return parseSessionsList(await run(args, { env }));
}

/** One session's metadata and full transcript (the UI slices what it renders; exports are not truncated). */
export async function exportSession(id, { profile, env, run = runHermes } = {}) {
  const args = [
    ...(profile ? ['-p', profile] : []),
    'sessions',
    'export',
    '--session-id',
    id,
    '--format',
    'jsonl',
    '-',
  ];
  return parseExport(await run(args, { env }));
}

/**
 * Delete one session by id. `--yes` skips the CLI's confirmation prompt — a LAN request must
 * never block on an interactive prompt. A bad or missing id surfaces as the CLI's own error
 * through runHermes (hermes_failed). Rejects with HermesCliError before spawning on a blank id.
 */
export async function deleteSession(id, { profile, env, run = runHermes } = {}) {
  if (typeof id !== 'string' || !id.trim())
    throw new HermesCliError('hermes_failed', 'deleteSession needs a session id.');
  const args = [...(profile ? ['-p', profile] : []), 'sessions', 'delete', id, '--yes'];
  return run(args, { env });
}
/**
 * Delete one session by id wherever it lives: the named (or CLI-active) profile first, then a
 * scan of every other profile's sessions for the id.
 *
 * `hermes sessions delete` exits 0 even when the id is not in the targeted store — it just prints
 * "No session" — so a delete that names the wrong (or no) profile would otherwise report success
 * while leaving the session behind. This checks the CLI actually said "Deleted", and when it did
 * not, finds the session's real profile and deletes it there. Mirrors exportSessionAnywhere.
 *
 * Args:
 *   id: the session id. opts.profile: a hint — try that store first, then scan the rest.
 *
 * Returns: { profile: the profile it was deleted from (null when the active one had it), output }.
 * Raises: HermesCliError — 'hermes_failed' for a blank id, 'not_found' when no profile has it.
 */
export async function deleteSessionAnywhere(id, { profile, env, run = runHermes } = {}) {
  if (typeof id !== 'string' || !id.trim())
    throw new HermesCliError('hermes_failed', 'deleteSessionAnywhere needs a session id.');
  const first = await deleteSession(id, { profile, env, run });
  if (/deleted session/i.test(first ?? '')) return { profile: profile ?? null, output: first };
  const profiles = await listProfiles({ env, run });
  for (const p of profiles) {
    if (p.name === profile) continue; // the first attempt already covered this store
    try {
      const list = await listSessions({ profile: p.name, limit: 200, env, run });
      if (!list.some((s) => s.id === id)) continue;
      const out = await deleteSession(id, { profile: p.name, env, run });
      if (/deleted session/i.test(out ?? '')) return { profile: p.name, output: out };
    } catch {
      continue; // a profile that fails to list or delete must not hide the others
    }
  }
  throw new HermesCliError('not_found', `No session '${id}' in any profile.`);
}

/**
 * Rename one session: `hermes sessions rename <id> <title>`. The title travels as a single
 * argv element (never shell-interpreted). Blank ids or titles are rejected before spawning.
 */
export async function renameSession(id, title, { profile, env, run = runHermes } = {}) {
  if (typeof id !== 'string' || !id.trim())
    throw new HermesCliError('hermes_failed', 'renameSession needs a session id.');
  if (typeof title !== 'string' || !title.trim())
    throw new HermesCliError('hermes_failed', 'renameSession needs a title.');
  const args = [...(profile ? ['-p', profile] : []), 'sessions', 'rename', id, title];
  return run(args, { env });
}

/**
 * Every recent session across every profile, newest first — the console's "all sessions" list.
 *
 * Each profile is queried in parallel and its rows tagged with the profile name; duplicates
 * (same id in two stores) keep the first. Rows merge by the parsed "Last Active" elapsed time;
 * unparseable stamps sink to the end without reordering. A profile that fails to list lands in
 * `warnings` instead of failing the whole list. `limit` applies per profile.
 *
 * Returns: { sessions: [{ title, workspace, lastActive, source, id, profile }], warnings: [name] }.
 */
export async function listAllSessions({ limit = 20, source, env, run = runHermes } = {}) {
  const profiles = await listProfiles({ env, run });
  const results = await Promise.allSettled(
    profiles.map((p) => listSessions({ limit, source, profile: p.name, env, run })),
  );
  const sessions = [];
  const warnings = [];
  results.forEach((r, i) => {
    const name = profiles[i].name;
    if (r.status === 'fulfilled') sessions.push(...r.value.map((s) => ({ ...s, profile: name })));
    else warnings.push(name);
  });
  const seen = new Set();
  const unique = sessions.filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
  unique.sort((a, b) => {
    const ma = lastActiveMs(a.lastActive);
    const mb = lastActiveMs(b.lastActive);
    if (ma == null && mb == null) return 0;
    if (ma == null) return 1;
    if (mb == null) return -1;
    return ma - mb;
  });
  return { sessions: unique, warnings };
}

/**
 * Export a session by id wherever it lives: the named (or CLI-active) profile first, then a
 * scan of every other profile's recent sessions for the id.
 *
 * Args:
 *   id: the session id. opts.profile: try that profile first; when set and it fails, the error
 *     is rethrown as-is (an explicit choice never silently searches elsewhere).
 *
 * Returns: parseExport's { session, messages }. Rejects with the first error when the id is
 * found nowhere.
 */
export async function exportSessionAnywhere(id, { profile, env, run = runHermes } = {}) {
  try {
    return await exportSession(id, { profile, env, run });
  } catch (first) {
    if (!(first instanceof HermesCliError) || profile) throw first;
    const profiles = await listProfiles({ env, run });
    for (const p of profiles) {
      if (p.current || p.name === profile) continue; // the fast path already covered these
      try {
        const list = await listSessions({ profile: p.name, limit: 200, env, run });
        if (list.some((s) => s.id === id))
          return await exportSession(id, { profile: p.name, env, run });
      } catch {
        continue; // a broken profile must not hide the others' sessions
      }
    }
    throw first;
  }
}

/** Scheduled jobs for one profile (`-p` when named; the CLI's active profile otherwise). */
export async function listCron({ profile, all = true, env, run = runHermes } = {}) {
  const args = [...(profile ? ['-p', profile] : []), 'cron', 'list'];
  if (all) args.push('--all');
  return parseCronList(await run(args, { env }));
}

/** Recent runs of one cron job: status per execution plus its detail line. */
export async function cronRuns(jobId, { profile, env, run = runHermes } = {}) {
  const args = [...(profile ? ['-p', profile] : []), 'cron', 'runs', jobId];
  return parseCronRuns(await run(args, { env }));
}

/** Scheduler health: gateway running, PID, heartbeat text, and whether any job is active. */
export async function cronStatus({ profile, env, run = runHermes } = {}) {
  const args = [...(profile ? ['-p', profile] : []), 'cron', 'status'];
  return parseCronStatus(await run(args, { env }));
}

/**
 * Send one text message to the agent and get its reply — the console's chat write path.
 *
 * The message travels on stdin (`--query-file -`), so nothing is shell-interpreted; the CLI runs
 * in quiet one-shot mode (`chat -Q --format text`) with hard guardrails (--run-budget, --max-turns).
 * New conversations are stored as `cli`-source sessions so they show up in `sessions list` like
 * any other; an existing conversation continues via `--resume <id>`.
 *
 * Args:
 *   text: the user's message. opts.profile: target profile (the CLI's active one when absent).
 *   opts.sessionId: continue that session instead of starting a new one. opts.execMode: 'phone'
 *   prepends PHONE_EXEC_INSTRUCTION so the agent can hand code to the phone; the default
 *   'desktop' sends the text verbatim. opts.runBudget / opts.maxTurns: override the guardrails.
 *
 * Returns: parseChatOutput's { reply, sessionId }. Rejects with HermesCliError like every other
 * call (hermes_missing, hermes_timeout, hermes_failed).
 */
export async function chatSend({
  profile,
  sessionId,
  text,
  execMode = 'desktop',
  runBudget = CHAT_RUN_BUDGET_S,
  maxTurns = CHAT_MAX_TURNS,
  env,
  run = runHermes,
}) {
  const args = [
    ...(profile ? ['-p', profile] : []),
    'chat',
    '-Q',
    '--format',
    'text',
    '--query-file',
    '-',
    // --max-turns is a creation-time override the gateway rejects on resume, so it only tags
    // along with a brand-new session. --run-budget is dropped for the same reason; runBudget
    // now caps the run as the process timeout below instead.
    ...(sessionId ? ['--resume', sessionId] : ['--source', 'cli', '--max-turns', String(maxTurns)]),
  ];
  const out = await run(args, {
    env,
    input: execMode === 'phone' ? `${PHONE_EXEC_INSTRUCTION}\n\n${text}` : text,
    timeout: (runBudget + 60) * 1000,
    mergeStderr: true, // the session_id marker rides on stderr in quiet mode
  });
  return parseChatOutput(out);
}
