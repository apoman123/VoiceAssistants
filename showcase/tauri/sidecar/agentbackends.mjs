// agentbackends.mjs — the Model page's backend snapshot: the agents installed on this computer
// and what they can answer on. The app is the Hermes agent's interface, so Hermes is the one
// backend: its models come from its own catalog cache (the list `hermes model`'s picker offers)
// and its profiles ride along for the Model page's profile pick. The snapshot is cached for a few
// minutes because the panel pushes state often and a detection run spawns the CLI. The chat-engine
// wiring lives in sidekick's makeAgent and hermesengine.mjs; this module is pure data.

import fs from 'node:fs';
import path from 'node:path';
import { hermesHome } from './hermes.mjs';
import { listProviders, DEFAULT_ADAPTERS } from './agentregistry.mjs';

/** How long a detection snapshot is reused before the next state push refreshes it. */
export const BACKENDS_TTL_MS = 5 * 60_000;

/**
 * The models in Hermes's own catalog cache (hermes/cache/model_catalog.json), flattened across
 * providers to their ids — the same list `hermes model`'s picker offers, in the catalog's order.
 *
 * Args:
 *   env: environment for the home lookup (VOICEASSISTANTS_HERMES_HOME overrides).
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
 * The models one backend offers, and why the list is what it is. The app is the Hermes agent's
 * interface: Hermes reads its own catalog cache, and an unknown id has no list to read.
 *
 * Args:
 *   id: the provider id (hermes).
 *   opts: { env } for the home lookup.
 *
 * Returns: { models: [{ id, name }], status, note } — status is 'ready' (the catalog answered),
 * 'none' (no catalog yet); note carries the hint when the list is empty.
 */
export async function backendModels(id, { env = process.env } = {}) {
  if (id !== 'hermes') return { models: [], status: 'none', note: null };
  const models = hermesCatalogModels(env);
  return {
    models,
    status: models.length ? 'ready' : 'none',
    note: models.length ? null : 'Run hermes model once so its catalog is fetched, then refresh.',
  };
}

let snapshot = null; // { at, backends } — the last detection, or null

/**
 * The agent backends for the Model page: detection, each one's models and (for Hermes) its
 * profiles, in registry order.
 *
 * Args:
 *   opts: { env, force, adapters } — force skips the cache; adapters overrides the default map
 *   (tests inject fakes, profiles included).
 *
 * Returns: [{ id, label, found, version, hint, models, modelStatus, modelNote, profiles }].
 */
export async function listAgentBackends({ env = process.env, force = false, adapters } = {}) {
  if (!force && snapshot && Date.now() - snapshot.at < BACKENDS_TTL_MS) return snapshot.backends;
  const providers = await listProviders({ env, ...(adapters ? { adapters } : {}) });
  const map = adapters ?? DEFAULT_ADAPTERS;
  const backends = [];
  for (const p of providers) {
    const models = p.found
      ? await backendModels(p.id, { env })
      : { models: [], status: 'none', note: null };
    // The profiles ride along for the Model page's profile pick; the adapter answers them. The
    // adapter returns the console's { profiles: [...] } wrapper; the snapshot keeps a bare array.
    let profiles = [];
    if (p.found && map[p.id]?.profiles) {
      try {
        const r = await map[p.id].profiles({}, { env });
        profiles = Array.isArray(r) ? r : (r?.profiles ?? []);
      } catch {
        profiles = [];
      }
    }
    backends.push({
      id: p.id,
      label: p.label,
      found: !!p.found,
      version: p.version ?? null,
      hint: p.hint ?? null,
      models: models.models,
      modelStatus: models.status,
      modelNote: models.note,
      profiles,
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
