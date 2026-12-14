// agentbackends.test.mjs — the Model page's backend enumeration: the hermes catalog parse, the
// per-backend model lists with an injected codex probe, and the snapshot cache. No real CLI runs.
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
const env = { JARVIS_HERMES_HOME: fakeHome };

// The catalog flattens across providers, keeps the catalog's order and drops duplicates/junk.
assert.deepEqual(hermesCatalogModels(env), [
  { id: 'openai/gpt-6.1-terra', name: 'openai/gpt-6.1-terra' },
  { id: 'openai/gpt-6.1-sol', name: 'openai/gpt-6.1-sol' },
  { id: 'anthropic/claude-sonnet-5.5', name: 'anthropic/claude-sonnet-5.5' },
]);
// A missing or unreadable catalog is an empty list, never a throw.
assert.deepEqual(hermesCatalogModels({ JARVIS_HERMES_HOME: path.join(tmp, 'nope') }), []);
fs.writeFileSync(path.join(fakeHome, 'cache', 'model_catalog.json'), '{ not json');
assert.deepEqual(hermesCatalogModels(env), [], 'a broken catalog reads as no models');
fs.writeFileSync(path.join(fakeHome, 'cache', 'model_catalog.json'), JSON.stringify(CATALOG));

// Per-backend model lists: hermes reads the catalog, codex asks its probe (and only while its
// account is signed in), the rest have no list to read.
const hermesModels = await backendModels('hermes', { env });
assert.equal(hermesModels.status, 'ready');
assert.equal(hermesModels.models.length, 3);
const hermesNoCatalog = await backendModels('hermes', {
  env: { JARVIS_HERMES_HOME: path.join(tmp, 'nope') },
});
assert.equal(hermesNoCatalog.status, 'none', 'a missing catalog is a none-status');
assert.match(hermesNoCatalog.note, /hermes model/, 'with a hint on how to fetch one');
const codexReady = await backendModels('codex', {
  probe: async () => ({ ok: true, models: [{ id: 'gpt-6.1-terra', name: 'GPT-6.1-Terra' }] }),
});
assert.deepEqual(codexReady, {
  models: [{ id: 'gpt-6.1-terra', name: 'GPT-6.1-Terra' }],
  status: 'ready',
  note: null,
});
// A signed-out Codex shows no models — its models are the account's, and there is no account.
const codexOut = await backendModels('codex', {
  probe: async () => ({ ok: false, reason: 'Codex is signed out. Run codex login in a terminal.' }),
});
assert.deepEqual(codexOut.models, []);
assert.equal(codexOut.status, 'signed-out');
assert.match(codexOut.note, /codex login/i);
const codexGone = await backendModels('codex', {
  probe: async () => ({ ok: false, reason: 'Codex CLI not found.' }),
});
assert.equal(codexGone.status, 'unavailable');
assert.deepEqual(
  await backendModels('codex', {
    probe: async () => {
      throw new Error('x');
    },
  }),
  { models: [], status: 'unavailable', note: null },
);
assert.deepEqual(await backendModels('claude', { env }), {
  models: [],
  status: 'none',
  note: null,
});
assert.deepEqual(await backendModels('agy', { env }), { models: [], status: 'none', note: null });

// The snapshot: detection through fake adapters, models through an injected probe, cached once.
dropBackends();
assert.equal(backendsStale(), true, 'a fresh module has no snapshot');
assert.equal(backendsSnapshot(), null);
let probes = 0;
const fakeProbe = async () => {
  probes += 1;
  return { ok: true, models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' }] };
};
const adapters = {
  hermes: { presence: async () => ({ found: true, version: '0.23.0' }) },
  codex: { presence: async () => ({ found: true, version: '0.172.0' }) },
  claude: { presence: async () => ({ found: false, hint: 'install claude' }) },
  agy: { presence: async () => ({ found: true }) },
};
const backends = await listAgentBackends({ env, adapters, probe: fakeProbe, force: true });
assert.deepEqual(
  backends.map((b) => [b.id, b.found]),
  [
    ['hermes', true],
    ['codex', true],
    ['claude', false],
    ['agy', true],
  ],
);
assert.equal(probes, 1, 'the codex probe ran once');
assert.equal(backends[0].models.length, 3, 'hermes models came from the fake home catalog');
assert.equal(backends[0].modelStatus, 'ready');
assert.deepEqual(backends[1].models, [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' }]);
assert.equal(backends[1].modelStatus, 'ready');
assert.deepEqual(backends[2].models, [], 'an absent backend carries no models');
assert.equal(backends[2].hint, 'install claude');
// The snapshot is cached: the second call does not probe again, and staleness flips only with time.
const again = await listAgentBackends({ env, adapters, probe: fakeProbe });
assert.equal(probes, 1, 'the cached snapshot is reused');
assert.equal(again, backends);
assert.equal(backendsStale(), false);
dropBackends();
assert.equal(backendsStale(), true);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('agentbackends tests: passed');
