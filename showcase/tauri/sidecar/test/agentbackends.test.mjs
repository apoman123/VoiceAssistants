// agentbackends.test.mjs — the Model page's backend enumeration: the hermes catalog parse, the
// hermes model list and profiles through fake adapters, and the snapshot cache. No real CLI runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  hermesCatalogModels,
  backendModels,
  listAgentBackends,
  backendsSnapshot,
  backendsStale,
  dropBackends,
} from '../agentbackends.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbackends-'));
const fakeHome = path.join(tmp, 'hermes-home');
fs.mkdirSync(path.join(fakeHome, 'cache'), { recursive: true });
const CATALOG = {
  version: 1,
  providers: {
    openrouter: {
      models: [
        { id: 'openai/gpt-6.1-terra', description: '' },
        { id: 'openai/gpt-6.1-sol', description: '' },
        { id: 'openai/gpt-6.1-terra', description: 'duplicate ids collapse' },
      ],
    },
    anthropic: { models: [{ id: 'anthropic/claude-sonnet-5.5', description: '' }] },
    broken: { models: [null, { description: '' }, { id: 42 }] },
  },
};
fs.writeFileSync(path.join(fakeHome, 'cache', 'model_catalog.json'), JSON.stringify(CATALOG));
const env = { VOICEASSISTANTS_HERMES_HOME: fakeHome };

// The catalog flattens across providers, keeps the catalog's order and drops duplicates/junk.
assert.deepEqual(hermesCatalogModels(env), [
  { id: 'openai/gpt-6.1-terra', name: 'openai/gpt-6.1-terra' },
  { id: 'openai/gpt-6.1-sol', name: 'openai/gpt-6.1-sol' },
  { id: 'anthropic/claude-sonnet-5.5', name: 'anthropic/claude-sonnet-5.5' },
]);
// A missing or unreadable catalog is an empty list, never a throw.
assert.deepEqual(hermesCatalogModels({ VOICEASSISTANTS_HERMES_HOME: path.join(tmp, 'nope') }), []);
fs.writeFileSync(path.join(fakeHome, 'cache', 'model_catalog.json'), '{ not json');
assert.deepEqual(hermesCatalogModels(env), [], 'a broken catalog reads as no models');
fs.writeFileSync(path.join(fakeHome, 'cache', 'model_catalog.json'), JSON.stringify(CATALOG));

// Per-backend model lists: hermes reads the catalog; any other id has no list to read.
const hermesModels = await backendModels('hermes', { env });
assert.equal(hermesModels.status, 'ready');
assert.equal(hermesModels.models.length, 3);
const hermesNoCatalog = await backendModels('hermes', {
  env: { VOICEASSISTANTS_HERMES_HOME: path.join(tmp, 'nope') },
});
assert.equal(hermesNoCatalog.status, 'none', 'a missing catalog is a none-status');
assert.match(hermesNoCatalog.note, /hermes model/, 'with a hint on how to fetch one');
// A removed provider id simply has no list.
assert.deepEqual(await backendModels('codex', { env }), {
  models: [],
  status: 'none',
  note: null,
});

// The snapshot: detection through fake adapters, the catalog models and the adapter's profiles,
// cached once.
dropBackends();
assert.equal(backendsStale(), true, 'a fresh module has no snapshot');
assert.equal(backendsSnapshot(), null);
const adapters = {
  hermes: {
    presence: async () => ({ found: true, version: '0.23.0' }),
    profiles: async () => ({
      profiles: [
        { name: 'default', current: false },
        { name: 'edith', current: true },
      ],
    }),
  },
};
const backends = await listAgentBackends({ env, adapters, force: true });
assert.deepEqual(
  backends.map((b) => [b.id, b.found]),
  [['hermes', true]],
);
assert.equal(backends[0].models.length, 3, 'hermes models came from the fake home catalog');
assert.equal(backends[0].modelStatus, 'ready');
assert.deepEqual(backends[0].profiles, [
  { name: 'default', current: false },
  { name: 'edith', current: true },
]);
// The snapshot is cached: the second call reuses it, and staleness flips only with time.
const again = await listAgentBackends({ env, adapters });
assert.equal(again, backends);
assert.equal(backendsStale(), false);
dropBackends();
assert.equal(backendsStale(), true);
// A throwing profiles adapter degrades to an empty list — the pick simply has no options.
const badProfiles = await listAgentBackends({
  env,
  adapters: {
    hermes: {
      presence: async () => ({ found: true }),
      profiles: async () => {
        throw new Error('x');
      },
    },
  },
  force: true,
});
assert.deepEqual(badProfiles[0].profiles, []);
// An absent hermes: no models, no profiles, the hint rides along.
const absent = await listAgentBackends({
  env,
  adapters: { hermes: { presence: async () => ({ found: false, hint: 'install hermes' }) } },
  force: true,
});
assert.deepEqual(absent[0].models, []);
assert.deepEqual(absent[0].profiles, []);
assert.equal(absent[0].hint, 'install hermes');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('agentbackends tests: passed');
