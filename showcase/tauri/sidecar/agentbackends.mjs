// agentbackends.mjs — the Model page's agent backends: which agents are installed on this
// computer, and the models each can run the chat on. Hermes reads its own model-catalog cache
// (the list `hermes model`'s picker offers), Codex probes its account through codex.mjs, and the
// rest detect only — an honest empty list, never a guessed one. The snapshot is cached for a few
// minutes because the panel pushes state often and a Codex probe spawns the CLI. The chat-engine
// wiring lives in sidekick's makeAgent and hermesengine.mjs; this module is pure data.

import fs from 'node:fs';
import path from 'node:path';
import { hermesHome } from './hermes.mjs';
import { listProviders } from './agentregistry.mjs';
import { probeCodex } from './codex.mjs';

/** How long a detection snapshot is reused before the next state push refreshes it. */
export const BACKENDS_TTL_MS = 5 * 60_000;

/**
 * The models in Hermes's own catalog cache (hermes/cache/model_catalog.json), flattened across
 * providers to their ids — the same list `hermes model`'s picker offers, in the catalog's order.
 *
 * Args:
 *   env: environment for the home lookup (JARVIS_HERMES_HOME overrides).
 *
 * Returns: [{ id, name }], empty when the cache is missing or unreadable.
 */
export function hermesCatalogModels(env = process.env) {
  try {
    const file = path.join(hermesHome(env), 'cache', 'model_catalog.json');
    const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
    const out = [];
    const seen = new Set();
    for (const provider of Object.values(catalog.providers ?? {})) {
      for (const m of provider.models ?? []) {
        if (typeof m?.id !== 'string' || !m.id || seen.has(m.id)) continue;
        seen.add(m.id);
        out.push({ id: m.id, name: m.id });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * The models one backend offers, and why the list is what it is. The list follows the account:
 * Codex's models are its account's catalog and only while it is signed in — a signed-out Codex
 * answers an empty list with the reason, never a guessed one.
 *
 * Args:
 *   id: a provider id from the registry (hermes, codex, claude, agy).
 *   opts: { env, probe } — probe is the Codex account probe (injectable for tests).
 *
 * Returns: { models: [{ id, name }], status, note } — status is 'ready' (the list is the
 * account's), 'signed-out' (sign in first), 'unavailable' (the probe failed) or 'none' (the
 * backend has no list to read); note carries the reason in words when there is one.
 */
export async function backendModels(id, { env = process.env, probe = probeCodex } = {}) {
  if (id === 'hermes') {
    const models = hermesCatalogModels(env);
    return {
      models,
      status: models.length ? 'ready' : 'none',
      note: models.length ? null : 'Run hermes model once so its catalog is fetched, then refresh.',
    };
  }
  if (id === 'codex') {
    try {
      const result = await probe();
      if (!result.ok)
        return {
          models: [],
          status: /signed out/i.test(result.reason ?? '') ? 'signed-out' : 'unavailable',
          note: result.reason ?? null,
        };
      return { models: result.models ?? [], status: 'ready', note: null };
    } catch {
      return { models: [], status: 'unavailable', note: null };
    }
  }
  return { models: [], status: 'none', note: null };
}

let snapshot = null; // { at, backends } — the last detection, or null

/**
 * The agent backends for the Model page: detection plus each one's models, in registry order.
 *
 * Args:
 *   opts: { env, force, adapters } — force skips the cache; adapters forwards to listProviders.
 *
 * Returns: [{ id, label, found, version, hint, models: [{ id, name }] }].
 */
export async function listAgentBackends({
  env = process.env,
  force = false,
  adapters,
  probe,
} = {}) {
  if (!force && snapshot && Date.now() - snapshot.at < BACKENDS_TTL_MS) return snapshot.backends;
  const providers = await listProviders({ env, ...(adapters ? { adapters } : {}) });
  const backends = [];
  for (const p of providers) {
    const models = p.found
      ? await backendModels(p.id, { env, ...(probe ? { probe } : {}) })
      : { models: [], status: 'none', note: null };
    backends.push({
      id: p.id,
      label: p.label,
      found: !!p.found,
      version: p.version ?? null,
      hint: p.hint ?? null,
      models: models.models,
      modelStatus: models.status,
      modelNote: models.note,
    });
  }
  snapshot = { at: Date.now(), backends };
  return backends;
}

/** The cached snapshot's backends without refreshing (the panel's state pushes read this). */
export function backendsSnapshot() {
  return snapshot?.backends ?? null;
}

/** Whether the snapshot is missing or older than the TTL (the panel's state pushes check this). */
export function backendsStale() {
  return !snapshot || Date.now() - snapshot.at > BACKENDS_TTL_MS;
}

/** Marks the snapshot stale so the next state push refreshes it (a backend pick, a Refresh). */
export function dropBackends() {
  snapshot = null;
}
