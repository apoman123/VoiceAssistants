// agentcodex.mjs — the Codex provider adapter. Sessions, transcripts and artifacts come from the
// CLI's own data (~/.codex: rollout files under sessions/, zstd-compressed JSONL, plus the plain
// history.jsonl); chat is a one-shot `codex exec --json` turn with the same safety configuration
// the background-agent route uses (built-in shell/web off, read-only sandbox) and no tool bridge.
// cron and skills are not Codex concepts: they answer a typed unsupported, never a hang.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { ProviderError } from './agenterror.mjs';
import { codexArgs } from './codex.mjs';

/** The Codex home folder: JARVIS_CODEX_HOME, else ~/.codex. */
export const codexHome = (env = process.env) =>
  env.JARVIS_CODEX_HOME || path.join(os.homedir(), '.codex');

/** The install hint every typed Codex answer carries when the CLI is missing. */
export const CODEX_HINT =
  'Install the OpenAI Codex CLI and sign in, then refresh. JARVIS_CODEX_BIN can point at the binary.';

/** Binary candidates in probe order (the env override first); Windows resolves via PATH too. */
const binCandidates = (env = process.env) =>
  [
    env.JARVIS_CODEX_BIN,
    ...(process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex']),
  ].filter(Boolean);

/** Cap on how much of one process's output is kept (a runaway run cannot grow the sidecar). */
const MAX_OUTPUT = 16 * 1024 * 1024;

/**
 * Runs one process to completion, capturing stdout/stderr.
 *
 * Args:
 *   bin, args: the process to run.
 *   opts: { input, timeoutMs, env, spawn } — input rides stdin; spawn injects a fake in tests.
 *
 * Returns: { code, stdout, stderr } — code is null when the spawn failed or the timeout killed it.
 */
export function spawnCapture(
  bin,
  args,
  { input, timeoutMs = 20_000, env = process.env, spawn: spawnFn = spawn } = {},
) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(bin, args, { env, windowsHide: true });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: String(error?.message ?? error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr?.on('data', (d) => {
      if (stderr.length < MAX_OUTPUT) stderr += d;
    });
    child.on('error', (e) => {
      stderr += String(e?.message ?? e);
      finish(null);
    });
    child.on('close', (code) => finish(code));
    try {
      child.stdin?.end(input ?? '');
    } catch {}
  });
}

/** Every rollout file under `dir`, newest first by mtime, at most `limit` of them. */
export function walkRollouts(dir, { limit = 200 } = {}) {
  const found = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.jsonl(\.zst)?$/.test(e.name)) {
        let mtime = 0;
        try {
          mtime = fs.statSync(p).mtimeMs;
        } catch {}
        found.push({ path: p, mtime });
      }
    }
  };
  walk(dir);
  return found.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

/** One rollout file's lines as parsed objects (zstd decompressed when needed); [] when unreadable. */
export function readRollout(file) {
  let text;
  if (file.endsWith('.zst')) {
    if (typeof zlib.zstdDecompressSync !== 'function') return [];
    try {
      text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8');
    } catch {
      return [];
    }
  } else {
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return [];
    }
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

/** The session_meta line of a rollout, as { id, timestamp, cwd } (nulls when absent). */
export function sessionMeta(lines) {
  const meta = lines.find((l) => l?.type === 'session_meta')?.payload ?? {};
  return {
    id: meta.session_id ?? meta.id ?? null,
    timestamp: meta.timestamp ?? null,
    cwd: meta.cwd ?? null,
  };
}

/** The id encoded in a rollout file name (rollout-<timestamp>-<uuid>.jsonl[.zst]), or null. */
export function idFromRolloutName(file) {
  const m = /rollout-\d{4}-\d{2}-\d{2}T[\d-]+-(.+?)\.jsonl(\.zst)?$/.exec(path.basename(file));
  return m ? m[1] : null;
}

/** history.jsonl's first user text per session id, as a Map (the titles the rollouts lack). */
function historyTitles(home) {
  const titles = new Map();
  let text;
  try {
    text = fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8');
  } catch {
    return titles;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j.session_id && j.text && !titles.has(j.session_id)) titles.set(j.session_id, j.text);
    } catch {}
  }
  return titles;
}

/** A rollout's first user message text, the title fallback when history.jsonl has nothing. */
function firstUserText(lines) {
  for (const l of lines) {
    if (l?.type !== 'response_item' || l.payload?.type !== 'message') continue;
    if (l.payload.role !== 'user') continue;
    const text = (l.payload.content ?? [])
      .filter((c) => typeof c?.text === 'string')
      .map((c) => c.text)
      .join(' ')
      .trim();
    if (text) return text;
  }
  return null;
}

/** An ISO stamp or null, for sorting and display. */
const isoOf = (v) => {
  if (v == null) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/**
 * Presence: the first binary candidate that answers `--version`.
 *
 * Returns: { found, version?, bin?, hint? } — never throws; a missing CLI is the answer.
 */
export async function presence({ env, run = spawnCapture } = {}) {
  for (const bin of binCandidates(env)) {
    const r = await run(bin, ['--version'], { timeoutMs: 8_000, env });
    if (r.code === 0 && r.stdout.trim())
      return { found: true, version: r.stdout.trim().split('\n')[0], bin };
  }
  return { found: false, hint: CODEX_HINT };
}

/**
 * Recent Codex sessions, newest first: rollout metadata (id, workspace, last active) with the
 * first user text as the title. Files that cannot be read sink without breaking the list.
 */
export async function sessions(msg = {}, { env = process.env } = {}) {
  const limit = Number(msg.limit) > 0 ? Number(msg.limit) : 20;
  const home = codexHome(env);
  const files = walkRollouts(path.join(home, 'sessions'));
  const titles = historyTitles(home);
  const rows = [];
  for (const f of files) {
    const lines = readRollout(f.path);
    const meta = sessionMeta(lines);
    const id = meta.id ?? idFromRolloutName(f.path);
    if (!id) continue;
    const title = String(titles.get(id) ?? firstUserText(lines) ?? '').trim();
    rows.push({
      id,
      title: title ? title.slice(0, 80) : id.slice(0, 14),
      workspace: meta.cwd ?? null,
      lastActive: isoOf(meta.timestamp) ?? isoOf(f.mtime),
      source: 'codex',
    });
  }
  rows.sort((a, b) => (b.lastActive ?? '').localeCompare(a.lastActive ?? ''));
  return { sessions: rows.slice(0, limit), limit };
}

/**
 * One session's transcript: the rollout whose meta (or file name) carries the id, as
 * { session, messages }. User and assistant message items only; developer/system items are skipped.
 *
 * Raises: ProviderError bad_request (no id), provider_failed (the id is in no rollout).
 */
export async function transcript(msg = {}, { env = process.env } = {}) {
  if (!msg.sessionId) throw new ProviderError('bad_request', 'Missing session id.');
  const home = codexHome(env);
  const files = walkRollouts(path.join(home, 'sessions'), { limit: 400 });
  for (const f of files) {
    const lines = readRollout(f.path);
    const meta = sessionMeta(lines);
    if ((meta.id ?? idFromRolloutName(f.path)) !== msg.sessionId) continue;
    const messages = [];
    for (const l of lines) {
      if (l?.type !== 'response_item' || l.payload?.type !== 'message') continue;
      const role =
        l.payload.role === 'user' ? 'user' : l.payload.role === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      const text = (l.payload.content ?? [])
        .filter((c) => typeof c?.text === 'string')
        .map((c) => c.text)
        .join('\n')
        .trim();
      if (text) messages.push({ role, text });
    }
    return {
      session: { id: msg.sessionId, workspace: meta.cwd, lastActive: isoOf(meta.timestamp) },
      messages,
    };
  }
  throw new ProviderError(
    'provider_failed',
    `No Codex rollout found for session ${msg.sessionId}.`,
  );
}

/** The distinct workspaces recent rollouts happened in — Codex's artifacts at the folder level. */
export async function artifacts(msg = {}, { env = process.env } = {}) {
  const home = codexHome(env);
  const files = walkRollouts(path.join(home, 'sessions'));
  const byPath = new Map();
  for (const f of files) {
    const meta = sessionMeta(readRollout(f.path));
    const p = String(meta.cwd ?? '').trim();
    if (!p) continue;
    const e = byPath.get(p) ?? { path: p, kind: 'workspace', sessions: 0, lastActive: null };
    e.sessions += 1;
    const stamp = isoOf(meta.timestamp) ?? isoOf(f.mtime);
    if (!e.lastActive || (stamp && stamp > e.lastActive)) e.lastActive = stamp;
    byPath.set(p, e);
  }
  return { artifacts: [...byPath.values()] };
}

/**
 * The pure half of a chat turn: the reply parsed out of `codex exec --json`'s event stream.
 * The last completed `agent_message` item wins; a failed turn is an error.
 *
 * Args:
 *   stdout: the JSONL events the process printed.
 *
 * Returns: the reply text.
 *
 * Raises: ProviderError provider_failed when no agent message came back.
 */
export function parseCodexExec(stdout) {
  let reply = null;
  let failure = null;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (j.type === 'item.completed' && j.item?.type === 'agent_message')
      reply = String(j.item.text ?? '');
    else if (j.type === 'error' || j.type === 'turn.failed' || j.type === 'turn.aborted')
      failure = String(j.message ?? j.error ?? j.type);
  }
  if (reply === null)
    throw new ProviderError(
      'provider_failed',
      failure ? `Codex turn failed: ${failure}` : 'Codex returned no message.',
    );
  return reply;
}

/**
 * One chat turn: a one-shot `codex exec` (read-only sandbox, built-ins off, prompt on stdin).
 * v1 is single-shot per message — Codex thread resume rides with a later phase.
 */
export async function chat(msg = {}, { env = process.env, run = spawnCapture, cwd, model } = {}) {
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!text) throw new ProviderError('bad_request', 'Missing chat text.');
  const p = await presence({ env, run });
  if (!p.found) throw new ProviderError('provider_missing', 'Codex is not installed.', CODEX_HINT);
  const workdir = cwd || msg.workspace || os.homedir();
  const r = await run(p.bin, codexArgs({ cwd: workdir, model }), {
    input: text,
    timeoutMs: 180_000,
    env,
  });
  if (r.code !== 0)
    throw new ProviderError(
      'provider_failed',
      `codex exec failed (${r.code ?? 'killed'}): ${r.stderr.trim().split('\n').slice(-2).join(' ')}`,
    );
  return { reply: parseCodexExec(r.stdout), sessionId: null };
}

/** Reachability plus how many session rollouts are on disk — the provider's status card data. */
export async function status(_msg = {}, { env = process.env, run } = {}) {
  const p = await presence({ env, ...(run ? { run } : {}) });
  const count = p.found
    ? walkRollouts(path.join(codexHome(env), 'sessions'), { limit: 1000 }).length
    : 0;
  return { presence: p, status: { sessionsOnDisk: count } };
}

/** Codex has no cron concept: a typed unsupported, with the install hint. */
export async function cron() {
  throw new ProviderError('unsupported', 'Codex has no cron jobs.', CODEX_HINT);
}

/** Codex has no cron-job detail view. */
export async function cronJob() {
  throw new ProviderError('unsupported', 'Codex has no cron jobs.', CODEX_HINT);
}

/** Codex has no skills concept. */
export async function skills() {
  throw new ProviderError('unsupported', 'Codex has no skills.', CODEX_HINT);
}

/** Codex has no profiles concept. */
export async function profiles() {
  throw new ProviderError('unsupported', 'Codex has no profiles.', CODEX_HINT);
}
