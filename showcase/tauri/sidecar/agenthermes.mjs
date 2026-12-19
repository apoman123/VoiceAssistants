// agenthermes.mjs — the Hermes provider adapter: every answer rides the installed hermes CLI
// through hermes.mjs, the console's proven data layer (v0.23.0-pinned parsers). The new surfaces
// here are the table parses (skills, mcp, connectors) and artifacts derived from the sessions'
// workspaces.

import {
  chatSend,
  cronRuns,
  cronStatus,
  exportSessionAnywhere,
  hermesPresence,
  listAllSessions,
  listCron,
  listProfiles,
  listSessions,
  runHermes,
} from './hermes.mjs';
import { ProviderError } from './agenterror.mjs';
import { chatStream } from './hermesengine.mjs';
import { gatewayChatTurn } from './hermes-gateway.mjs';

/** Split a ruled table row (`│ a │ b │`) into its trimmed cells; [] for anything else. */
const tableCells = (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith('│') || !trimmed.endsWith('│')) return [];
  return trimmed
    .slice(1, -1)
    .split('│')
    .map((c) => c.trim());
};

/**
 * Parse `hermes skills list`'s ruled table (Name │ Category │ Source │ Trust │ Status).
 *
 * Header, separator and empty lines are skipped; a truncated name (trailing …) is kept as printed.
 *
 * Args:
 *   text: the CLI's stdout.
 *
 * Returns: [{ name, category, source, trust, status }], empty when the table has no rows.
 */
export function parseSkillsList(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const cells = tableCells(line);
    if (cells.length < 5) continue;
    const [name, category, source, trust, status] = cells;
    if (!name || name === 'Name' || /^[-─\s]+$/.test(name)) continue;
    out.push({
      name,
      category: category || null,
      source: source || null,
      trust: trust || null,
      status: status || null,
    });
  }
  return out;
}

/** Whether the hermes CLI is reachable, and its version when it is (never throws). */
export async function presence({ env, run } = {}) {
  const p = await hermesPresence({ env, run });
  return p.found ? { found: true, version: p.version } : { found: false, version: null };
}

/** Recent sessions: one profile's store, or every profile's merged newest-first (the console default). */
export async function sessions(msg = {}, { env, run, profile: profileOpt } = {}) {
  const limit = Number(msg.limit) > 0 ? Number(msg.limit) : 20;
  // The protocol carries the pick in the message; opts.profile is the caller-level fallback.
  const profile = msg.profile || profileOpt;
  if (profile) return { sessions: await listSessions({ limit, profile, env, run }), limit };
  const all = await listAllSessions({ limit, env, run });
  return { sessions: all.sessions, warnings: all.warnings, limit };
}

/** One session's transcript, wherever the id lives. */
export async function transcript(msg = {}, { env, run, profile: profileOpt } = {}) {
  if (!msg.sessionId) throw new ProviderError('bad_request', 'Missing session id.');
  return exportSessionAnywhere(msg.sessionId, { profile: msg.profile || profileOpt, env, run });
}

/** The profile's cron jobs (hermes.mjs's text parser), empty-flagged when there are none. */
export async function cron(msg = {}, { env, run, profile: profileOpt } = {}) {
  return { cron: await listCron({ profile: msg.profile || profileOpt, env, run }) };
}

/** One cron job with its run history. */
export async function cronJob(msg = {}, { env, run, profile: profileOpt } = {}) {
  if (!msg.jobId) throw new ProviderError('bad_request', 'Missing job id.');
  const profile = msg.profile || profileOpt;
  const listing = await listCron({ profile, env, run });
  const job = listing.jobs.find((j) => j.id === msg.jobId) ?? null;
  const runs = job ? await cronRuns(job.id, { env, run }) : [];
  return { job, runs };
}

/** The profile's installed skills, from the CLI's ruled table. */
export async function skills(msg = {}, { env, run = runHermes, profile: profileOpt } = {}) {
  const profile = msg.profile || profileOpt;
  const args = ['skills', 'list'];
  if (profile) args.unshift('-p', profile);
  return { skills: parseSkillsList(await run(args, { env })) };
}

/**
 * Parse `hermes mcp list`'s space-aligned table (Name, Transport, Tools, Status).
 *
 * The banner, the header row, the ─── separator and empty lines are skipped.
 *
 * Args:
 *   text: the CLI's stdout.
 *
 * Returns: [{ name, transport, tools, status }], empty when the table has no rows.
 */
export function parseMcpsList(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^[-─\s]+$/.test(trimmed) || /^MCP Servers:?$/.test(trimmed)) continue;
    const cols = trimmed.split(/\s{2,}/);
    if (cols.length < 2 || cols[0] === 'Name') continue;
    const [name, transport, tools, status] = cols;
    out.push({ name, transport: transport ?? null, tools: tools ?? null, status: status ?? null });
  }
  return out;
}

/**
 * Parse `hermes connectors list`'s "name  state" lines.
 *
 * Args:
 *   text: the CLI's stdout.
 *
 * Returns: [{ name, connected }] — connected is false only for an explicit "not connected".
 */
export function parseConnectorsList(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\S+)\s{2,}(.+)$/.exec(trimmed);
    if (!m) continue;
    out.push({ name: m[1], connected: !/not connected/i.test(m[2]) });
  }
  return out;
}

/** The profile's MCP server connections, from the CLI's space-aligned table. */
export async function mcps(msg = {}, { env, run = runHermes, profile: profileOpt } = {}) {
  const profile = msg.profile || profileOpt;
  const args = ['mcp', 'list'];
  if (profile) args.unshift('-p', profile);
  return { mcps: parseMcpsList(await run(args, { env })) };
}

/** The hosted app connectors and whether each is connected. */
export async function connectors(msg = {}, { env, run = runHermes, profile: profileOpt } = {}) {
  const profile = msg.profile || profileOpt;
  const args = ['connectors', 'list'];
  if (profile) args.unshift('-p', profile);
  return { connectors: parseConnectorsList(await run(args, { env })) };
}

/**
 * The workspaces recent sessions happened in — the agent's artifacts at the folder level.
 *
 * Each distinct workspace counts its sessions and keeps the newest last-active stamp.
 */
export async function artifacts(msg = {}, { env, run } = {}) {
  const limit = Number(msg.limit) > 0 ? Number(msg.limit) : 50;
  const all = await listAllSessions({ limit, env, run });
  const byPath = new Map();
  for (const s of all.sessions) {
    const p = String(s.workspace ?? '').trim();
    if (!p) continue;
    const e = byPath.get(p) ?? { path: p, kind: 'workspace', sessions: 0, lastActive: null };
    e.sessions += 1;
    if (s.lastActive) e.lastActive = s.lastActive;
    byPath.set(p, e);
  }
  return { artifacts: [...byPath.values()], warnings: all.warnings };
}

/**
 * One user message to the agent, one reply back. With a live gateway the turn runs over it
 * (gatewayChatTurn) and streams through onDelta; otherwise onDelta (the console's chat) streams
 * through chatStream so the panel renders it live, and without onDelta the guarded chatSend answer
 * is collected in one piece (the LAN API and tests take this path). onRuntimeSession, when given
 * and a gateway is present, is called with the turn's runtime session id as soon as the session
 * exists (B3) — the sidekick uses it to stamp that turn's forwarded frames chat:true.
 */
export async function chat(
  msg = {},
  { env, run, profile: profileOpt, onDelta, gateway, onRuntimeSession } = {},
) {
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (!text) throw new ProviderError('bad_request', 'Missing chat text.');
  // Phone mode keeps the CLI path, which prepends the phone-run execution instruction; with no
  // gateway (or a dropped connection) every mode falls through to the CLI below.
  if (gateway && msg.execMode !== 'phone') {
    const { reply, sessionId } = await gatewayChatTurn(gateway, {
      text,
      sessionId: msg.sessionId || undefined,
      onDelta,
      attachments: msg.attachments,
      onRuntimeSession,
    });
    return { reply, sessionId };
  }
  // B4 (G8): the CLI path has no way to stage attachments — refuse loudly instead of silently
  // dropping them. The panel's disabled + button (A8) makes this rare; the guard makes it honest.
  if (msg.attachments?.length)
    throw new ProviderError(
      'bad_request',
      'Attachments need the Hermes gateway — reconnect and try again.',
    );
  const call = {
    sessionId: msg.sessionId || undefined,
    text,
    execMode: msg.execMode === 'phone' ? 'phone' : 'desktop',
    profile: msg.profile || profileOpt,
    env,
  };
  const { reply, sessionId } = onDelta
    ? await chatStream({ ...call, onDelta })
    : await chatSend({ ...call, run });
  return { reply, sessionId };
}

/** CLI reachability plus the gateway's cron status — the provider's status card data. */
export async function status(_msg = {}, { env, run } = {}) {
  const [p, s] = await Promise.all([hermesPresence({ env, run }), cronStatus({ env, run })]);
  return { presence: p, status: s };
}

/** Every profile the CLI knows (hermes-only capability). */
export async function profiles(_msg = {}, { env, run } = {}) {
  return { profiles: await listProfiles({ env, run }) };
}
