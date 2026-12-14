// agentagy.mjs — the Antigravity (agy) provider adapter. Google's terminal coding agent is the
// Gemini CLI's successor; its console output shapes are not documented well enough to pin
// fixtures against, so v1 is detection-first: presence answers whether the `agy` binary is
// reachable, and every data view is a typed unsupported with the install hint. When a binary
// exists to integrate against, the adapters grow here — the registry and the UI need no changes.

import { spawnCapture } from './agentcodex.mjs';
import { ProviderError } from './agenterror.mjs';

/** The install hint every typed agy answer carries. */
export const AGY_HINT =
  'Install the Antigravity CLI (agy), then refresh. JARVIS_AGY_BIN can point at the binary.';

/** Binary candidates in probe order (the env override first). */
const binCandidates = (env = process.env) =>
  [
    env.JARVIS_AGY_BIN,
    ...(process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy']),
  ].filter(Boolean);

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
  return { found: false, hint: AGY_HINT };
}

/** The typed answer every not-yet-integrated agy view gives. */
const pending = (view) =>
  new ProviderError(
    'unsupported',
    `The Antigravity (agy) console does not support ${view} yet.`,
    AGY_HINT,
  );

/** agy sessions: typed unsupported until the CLI's shapes are pinned against fixtures. */
export async function sessions() {
  throw pending('sessions');
}

/** agy transcripts: typed unsupported. */
export async function transcript() {
  throw pending('transcripts');
}

/** agy cron: typed unsupported (agy has no scheduler concept of its own). */
export async function cron() {
  throw pending('cron');
}

/** agy cron jobs: typed unsupported. */
export async function cronJob() {
  throw pending('cron');
}

/** agy skills: typed unsupported. */
export async function skills() {
  throw pending('skills');
}

/** agy artifacts: typed unsupported. */
export async function artifacts() {
  throw pending('artifacts');
}

/** agy chat: typed unsupported — talk to agy in its own terminal until the integration lands. */
export async function chat() {
  throw pending('chat');
}

/** Reachability is all v1's status knows: the presence probe's answer. */
export async function status(_msg = {}, { env = process.env, run } = {}) {
  return { presence: await presence({ env, ...(run ? { run } : {}) }) };
}

/** agy has no profiles concept. */
export async function profiles() {
  throw pending('profiles');
}
