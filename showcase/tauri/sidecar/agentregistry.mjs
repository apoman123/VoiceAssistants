// agentregistry.mjs — the middleware's front door: which agent providers exist, what each one can
// do, and which adapter answers a console view. The registry is data + routing only; every
// provider's CLI or file access lives in its adapter module (agenthermes, agentcodex, agentclaude,
// agentagy). Detection never throws and never hangs: a missing binary is a typed presence answer.

import * as agyAdapter from './agentagy.mjs';
import * as claudeAdapter from './agentclaude.mjs';
import * as codexAdapter from './agentcodex.mjs';
import * as hermesAdapter from './agenthermes.mjs';
import { ProviderError } from './agenterror.mjs';

/**
 * The provider descriptors, in rail order. `capabilities` gates what the UI and the LAN API may
 * ask of a provider: a false entry renders as "not supported by this agent", never a spinner.
 */
export const PROVIDERS = [
  {
    id: 'hermes',
    label: 'Hermes Agent',
    hint: 'Install Hermes (hermes-agent.nousresearch.com/docs), then refresh.',
    capabilities: {
      sessions: true,
      transcripts: true,
      cron: true,
      skills: true,
      artifacts: true,
      chat: true,
      status: true,
      profiles: true,
    },
  },
  {
    id: 'codex',
    label: 'Codex',
    hint: 'Install the OpenAI Codex CLI and sign in, then refresh. JARVIS_CODEX_BIN can point at the binary.',
    capabilities: {
      sessions: true,
      transcripts: true,
      cron: false,
      skills: false,
      artifacts: true,
      chat: true,
      status: true,
      profiles: false,
    },
  },
  {
    id: 'claude',
    label: 'Claude Code',
    hint: 'Install Claude Code and sign in, then refresh. JARVIS_CLAUDE_BIN can point at the binary.',
    capabilities: {
      sessions: true,
      transcripts: true,
      cron: false,
      skills: true,
      artifacts: true,
      chat: true,
      status: true,
      profiles: false,
    },
  },
  {
    id: 'agy',
    label: 'Antigravity (agy)',
    hint: 'Install the Antigravity CLI (agy), then refresh. JARVIS_AGY_BIN can point at the binary.',
    capabilities: {
      sessions: false,
      transcripts: false,
      cron: false,
      skills: false,
      artifacts: false,
      chat: false,
      status: true,
      profiles: false,
    },
  },
];

/** The adapter modules by provider id; tests inject fakes through agentView's opts.adapters. */
export const DEFAULT_ADAPTERS = {
  hermes: hermesAdapter,
  codex: codexAdapter,
  claude: claudeAdapter,
  agy: agyAdapter,
};

/** The console views a provider adapter may answer (bridges live in agentconsole.mjs). */
export const PROVIDER_VIEWS = [
  'sessions',
  'session',
  'cron',
  'cronJob',
  'skills',
  'artifacts',
  'chatSend',
  'status',
  'profiles',
];

/** The descriptor for a provider id, or null when the id is unknown. */
export const providerOf = (id) => PROVIDERS.find((p) => p.id === id) ?? null;

/**
 * Presence for every provider, in parallel: `{ id, label, hint, capabilities, found, version?,
 * hint? }` each. An adapter that throws still yields `found: false` — the rail must render.
 *
 * Args:
 *   opts: { env, adapters } — env rides to each adapter; adapters overrides the default map.
 *
 * Returns: the provider list with each adapter's presence merged in.
 */
export async function listProviders({ env = process.env, adapters = DEFAULT_ADAPTERS } = {}) {
  return Promise.all(
    PROVIDERS.map(async (desc) => {
      const adapter = adapters[desc.id];
      let presence = { found: false };
      if (adapter?.presence) {
        try {
          presence = (await adapter.presence({ env })) ?? {};
        } catch {
          presence = { found: false };
        }
      }
      return {
        id: desc.id,
        label: desc.label,
        hint: desc.hint,
        capabilities: desc.capabilities,
        found: !!presence.found,
        ...(presence.version ? { version: presence.version } : {}),
        ...(presence.found ? {} : { hint: presence.hint ?? desc.hint }),
      };
    }),
  );
}

/**
 * One console view for one provider, routed to its adapter with capability gating.
 *
 * Args:
 *   id: the provider id (see PROVIDERS).
 *   view: one of PROVIDER_VIEWS.
 *   msg: the request fields (sessionId, jobId, limit, text, …) — passed to the adapter as-is.
 *   opts: { env, adapters, …adapter opts } — adapters overrides the default map (tests).
 *
 * Returns: the adapter's data object.
 *
 * Raises: ProviderError — bad_request (unknown id/view), unsupported (capability false or the
 *   adapter lacks the method); adapter errors (HermesCliError, ProviderError) propagate typed.
 */
export async function agentView(id, view, msg = {}, opts = {}) {
  const desc = providerOf(id);
  if (!desc)
    throw new ProviderError('bad_request', `Unknown agent provider "${String(id ?? '')}".`);
  if (!PROVIDER_VIEWS.includes(view))
    throw new ProviderError('bad_request', `Unknown view "${String(view ?? '')}" for agents.`);
  const adapter = (opts.adapters ?? DEFAULT_ADAPTERS)[desc.id];
  const method = {
    sessions: 'sessions',
    session: 'transcript',
    cron: 'cron',
    cronJob: 'cronJob',
    skills: 'skills',
    artifacts: 'artifacts',
    chatSend: 'chat',
    status: 'status',
    profiles: 'profiles',
  }[view];
  // The capability a view needs: 'session' reads transcripts, 'cronJob' is cron's detail view,
  // 'chatSend' is the chat capability.
  const capability = { session: 'transcripts', cronJob: 'cron', chatSend: 'chat' }[view] ?? view;
  if (!desc.capabilities[capability] || !adapter?.[method]) {
    throw new ProviderError(
      'unsupported',
      `${desc.label} does not support ${view}.`,
      view === 'chatSend' ? desc.hint : '',
    );
  }
  return adapter[method](msg, opts);
}
