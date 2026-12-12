// hermes.mjs — read-only window into the user's Hermes agent install for the console pages. Everything goes
// through the installed hermes CLI (JARVIS_HERMES_BIN, else the platform default bin path): no state.db access and
// no new dependencies. The JARVIS_ overrides are deliberate — hermes's own HERMES_HOME points at a profile folder
// when set inside a hermes session, which is not where the CLI lives. Parsers are pure functions over the CLI's
// v0.23.0 output shapes, fixture-tested in test/hermes.test.mjs; every model function takes { env, run } so tests
// inject fixtures instead of spawning.
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const HERMES_TIMEOUT_MS = 20_000;
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const EM_DASH = '—';

/** A CLI failure with a stable code, so the UI can tell "hermes missing" from "command failed". */
export class HermesCliError extends Error {
  /** @param {string} code One of hermes_missing, hermes_timeout, hermes_failed. @param {string} message Human detail. */
  constructor(code, message) {
    super(message);
    this.name = 'HermesCliError';
    this.code = code;
  }
}

/** The Hermes home folder: JARVIS_HERMES_HOME, else %LOCALAPPDATA%\hermes on Windows, ~/.hermes elsewhere. */
export const hermesHome = (env = process.env) =>
  env.JARVIS_HERMES_HOME ||
  (process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'hermes')
    : path.join(os.homedir(), '.hermes'));

/** The hermes executable: JARVIS_HERMES_BIN, else <home>/bin/hermes.exe on Windows, bare `hermes` elsewhere. */
export const hermesBin = (env = process.env) =>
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
 * Rejects with HermesCliError: hermes_missing (no binary), hermes_timeout, or hermes_failed (non-zero exit,
 * last stderr lines in the message). windowsHide keeps no console window flashing on Windows.
 */
export function runHermes(args, { env = process.env, bin, timeout = HERMES_TIMEOUT_MS } = {}) {
  const exe = bin || hermesBin(env);
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        if (error.code === 'ENOENT') {
          reject(
            new HermesCliError('hermes_missing', `hermes CLI not found at ${exe}; set HERMES_BIN.`),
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
      resolve(stripAnsi(stdout));
    });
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

/** Parse `hermes sessions list`'s table: Title, Workspace, Last Active, ID ("…" overflow lines skipped). */
export function parseSessionsList(text) {
  const out = [];
  for (const line of toLines(text)) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      /^[-─…\s]+$/.test(trimmed) ||
      trimmed.startsWith('Title ') ||
      trimmed.startsWith('…')
    )
      continue;
    const cols = trimmed.split(/\s{2,}/);
    if (cols.length !== 4) continue;
    out.push({ title: cols[0], workspace: cell(cols[1]), lastActive: cols[2], id: cols[3] });
  }
  return out;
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
