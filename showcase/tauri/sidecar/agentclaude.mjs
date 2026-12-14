// agentclaude.mjs — the Claude Code provider adapter. Sessions and transcripts come from the
// CLI's own data (~/.claude/projects/**/*.jsonl, the standard Claude Code layout), skills from
// ~/.claude/skills/*/SKILL.md (the same front matter parseSkillFile reads for Jarvis's own
// skills). Chat is a one-shot `claude -p --output-format json` turn; without the binary it is a
// typed provider_missing, never a hang. cron and profiles are not Claude concepts.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnCapture } from './agentcodex.mjs';
import { ProviderError } from './agenterror.mjs';
import { parseSkillFile } from './skills.mjs';

/** The Claude home folder: JARVIS_CLAUDE_HOME, else ~/.claude. */
export const claudeHome = (env = process.env) =>
  env.JARVIS_CLAUDE_HOME || path.join(os.homedir(), '.claude');

/** The install hint every typed Claude answer carries when the CLI is missing. */
export const CLAUDE_HINT =
  'Install Claude Code and sign in, then refresh. JARVIS_CLAUDE_BIN can point at the binary.';

/** Binary candidates in probe order (the env override first). */
const binCandidates = (env = process.env) =>
  [
    env.JARVIS_CLAUDE_BIN,
    ...(process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude']),
  ].filter(Boolean);

/** Per-file read cap: a pathological session cannot wedge the list. */
const MAX_SESSION_BYTES = 32 * 1024 * 1024;

/** Every .jsonl under `dir` (recursive), newest first by mtime, at most `limit`. */
function walkJsonl(dir, { limit = 200 } = {}) {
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
      else if (e.name.endsWith('.jsonl')) {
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

/** One session file's lines as parsed objects; [] when unreadable or over the cap. */
function readSession(file) {
  try {
    if (fs.statSync(file).size > MAX_SESSION_BYTES) return [];
  } catch {
    return [];
  }
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

/** The text of one transcript line's message content (string or text blocks only). */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c && (c.type === 'text' || c.type === 'input_text' || c.type === 'output_text'))
    .map((c) => String(c.text ?? ''))
    .join('\n')
    .trim();
}

/** An ISO stamp or null, for sorting and display. */
const isoOf = (v) => {
  if (v == null) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/**
 * Presence: the binary's version when it answers `--version`; otherwise whether the data folder
 * exists (the file-based views still work without the CLI, chat does not).
 *
 * Returns: { found, version?, hint? } — never throws.
 */
export async function presence({ env, run = spawnCapture } = {}) {
  for (const bin of binCandidates(env)) {
    const r = await run(bin, ['--version'], { timeoutMs: 8_000, env });
    if (r.code === 0 && r.stdout.trim())
      return { found: true, version: r.stdout.trim().split('\n')[0] };
  }
  const homeExists = fs.existsSync(claudeHome(env));
  return homeExists ? { found: true, version: null } : { found: false, hint: CLAUDE_HINT };
}

/**
 * Recent Claude sessions, newest first: one row per session file under projects/ (the standard
 * Claude Code layout) — id, first user text as title, cwd, last activity. Unreadable files sink.
 */
export async function sessions(msg = {}, { env = process.env } = {}) {
  const limit = Number(msg.limit) > 0 ? Number(msg.limit) : 20;
  const home = claudeHome(env);
  const rows = [];
  for (const f of walkJsonl(path.join(home, 'projects'))) {
    const lines = readSession(f.path);
    let id = null;
    let cwd = null;
    let title = null;
    let lastActive = null;
    for (const l of lines) {
      if (l.sessionId && !id) id = l.sessionId;
      if (l.cwd && !cwd) cwd = l.cwd;
      if (l.timestamp) {
        const stamp = isoOf(l.timestamp);
        if (stamp && (!lastActive || stamp > lastActive)) lastActive = stamp;
      }
      if (!title && l.type === 'user') title = contentText(l.message?.content);
    }
    if (!id) id = path.basename(f.path, '.jsonl');
    rows.push({
      id,
      title: title ? title.slice(0, 80) : id.slice(0, 14),
      workspace: cwd,
      lastActive: lastActive ?? isoOf(f.mtime),
      source: 'claude',
    });
  }
  rows.sort((a, b) => (b.lastActive ?? '').localeCompare(a.lastActive ?? ''));
  return { sessions: rows.slice(0, limit), limit };
}

/**
 * One session's transcript: the user/assistant text of every session file carrying the id
 * (the file name stem is the fallback id). Tool-use blocks are not transcript text.
 *
 * Raises: ProviderError bad_request (no id), provider_failed (the id is in no session file).
 */
export async function transcript(msg = {}, { env = process.env } = {}) {
  if (!msg.sessionId) throw new ProviderError('bad_request', 'Missing session id.');
  const home = claudeHome(env);
  for (const f of walkJsonl(path.join(home, 'projects'), { limit: 400 })) {
    const lines = readSession(f.path);
    const ids = new Set(lines.map((l) => l.sessionId).filter(Boolean));
    if (
      ids.size > 0 &&
      !ids.has(msg.sessionId) &&
      path.basename(f.path, '.jsonl') !== msg.sessionId
    )
      continue;
    const messages = [];
    let workspace = null;
    let lastActive = null;
    for (const l of lines) {
      if (l.cwd && !workspace) workspace = l.cwd;
      const stamp = isoOf(l.timestamp);
      if (stamp && (!lastActive || stamp > lastActive)) lastActive = stamp;
      const role = l.type === 'user' ? 'user' : l.type === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      const text = contentText(l.message?.content);
      if (text) messages.push({ role, text });
    }
    return {
      session: { id: msg.sessionId, workspace, lastActive },
      messages,
    };
  }
  throw new ProviderError(
    'provider_failed',
    `No Claude session file found for session ${msg.sessionId}.`,
  );
}

/** The skills ~/.claude/skills holds: each folder's SKILL.md front matter (name, description). */
export async function skills(msg = {}, { env = process.env } = {}) {
  const dir = path.join(claudeHome(env), 'skills');
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { skills: out };
  }
  for (const e of entries) {
    // A skill folder may be a symlink into another tree (the vastai layout): follow it.
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    const file = path.join(dir, e.name, 'SKILL.md');
    try {
      const parsed = parseSkillFile(fs.readFileSync(file, 'utf8'), e.name);
      out.push({
        name: parsed.name || e.name,
        description: parsed.description || null,
        source: 'claude',
      });
    } catch {}
  }
  return { skills: out };
}

/** The distinct workspaces recent sessions happened in — Claude's artifacts at the folder level. */
export async function artifacts(msg = {}, { env = process.env } = {}) {
  const home = claudeHome(env);
  const byPath = new Map();
  for (const f of walkJsonl(path.join(home, 'projects'))) {
    for (const l of readSession(f.path)) {
      const p = String(l.cwd ?? '').trim();
      if (!p) continue;
      const e = byPath.get(p) ?? { path: p, kind: 'workspace', sessions: 0, lastActive: null };
      e.sessions += 1;
      const stamp = isoOf(l.timestamp) ?? isoOf(f.mtime);
      if (stamp && (!e.lastActive || stamp > e.lastActive)) e.lastActive = stamp;
      byPath.set(p, e);
      break; // one row per file: the cwd is per session, not per line
    }
  }
  return { artifacts: [...byPath.values()] };
}

/**
 * One chat turn: `claude -p --output-format json` with the text on stdin (never argv), the
 * result line parsed out. v1 is single-shot per message; the session_id rides back for a later
 * resume phase. Without the binary this is a typed provider_missing, with the install hint.
 */
export async function chat(msg = {}, { env = process.env, run = spawnCapture } = {}) {
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!text) throw new ProviderError('bad_request', 'Missing chat text.');
  let bin = null;
  for (const candidate of binCandidates(env)) {
    const r = await run(candidate, ['--version'], { timeoutMs: 8_000, env });
    if (r.code === 0) {
      bin = candidate;
      break;
    }
  }
  if (!bin)
    throw new ProviderError('provider_missing', 'Claude Code is not installed.', CLAUDE_HINT);
  const r = await run(bin, ['-p', '--output-format', 'json'], {
    input: text,
    timeoutMs: 180_000,
    env,
  });
  if (r.code !== 0)
    throw new ProviderError(
      'provider_failed',
      `claude -p failed (${r.code ?? 'killed'}): ${r.stderr.trim().split('\n').slice(-2).join(' ')}`,
    );
  let result = null;
  let sessionId = null;
  let failure = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (j.session_id) sessionId = j.session_id;
    if (j.type === 'result') {
      if (j.is_error || j.subtype === 'error') failure = String(j.result ?? 'error');
      else result = String(j.result ?? '');
    }
  }
  if (failure) throw new ProviderError('provider_failed', `Claude turn failed: ${failure}`);
  if (result === null) throw new ProviderError('provider_failed', 'Claude returned no result.');
  return { reply: result, sessionId };
}

/** Reachability plus what the data folder holds — the provider's status card data. */
export async function status(_msg = {}, { env = process.env, run } = {}) {
  const p = await presence({ env, ...(run ? { run } : {}) });
  const home = claudeHome(env);
  let skillCount = 0;
  try {
    skillCount = fs
      .readdirSync(path.join(home, 'skills'), { withFileTypes: true })
      .filter((e) => e.isDirectory()).length;
  } catch {}
  const sessionFiles = walkJsonl(path.join(home, 'projects'), { limit: 1000 }).length;
  return { presence: p, status: { skills: skillCount, sessionFiles } };
}

/** Claude Code has no cron concept: a typed unsupported. */
export async function cron() {
  throw new ProviderError('unsupported', 'Claude Code has no cron jobs.', CLAUDE_HINT);
}

/** Claude Code has no cron-job detail view. */
export async function cronJob() {
  throw new ProviderError('unsupported', 'Claude Code has no cron jobs.', CLAUDE_HINT);
}

/** Claude Code has no profiles concept. */
export async function profiles() {
  throw new ProviderError('unsupported', 'Claude Code has no profiles.', CLAUDE_HINT);
}
