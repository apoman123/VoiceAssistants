// The agent registry: provider descriptors, presence aggregation (a throwing adapter never breaks
// the rail) and view routing with capability gating. Run: npm test
import assert from 'node:assert/strict';
import {
  DEFAULT_ADAPTERS,
  PROVIDERS,
  PROVIDER_VIEWS,
  agentView,
  listProviders,
  providerOf,
} from '../agentregistry.mjs';

// The error code an async call throws, or null when it resolves.
const codeOf = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    return e?.code ?? `untyped:${e?.name ?? e}`;
  }
};

// The one provider in the registry — the app is the Hermes agent's interface — with the full
// capability shape.
assert.deepEqual(
  PROVIDERS.map((p) => p.id),
  ['hermes'],
);
for (const p of PROVIDERS) {
  assert.ok(p.label && p.hint, `${p.id} has a label and an install hint`);
  for (const cap of [
    'sessions',
    'transcripts',
    'cron',
    'skills',
    'artifacts',
    'chat',
    'status',
    'profiles',
  ])
    assert.equal(typeof p.capabilities[cap], 'boolean', `${p.id}.${cap} is a boolean`);
}
assert.equal(providerOf('hermes')?.label, 'Hermes Agent');
assert.equal(providerOf('nope'), null, 'an unknown id has no descriptor');

// A fake adapter set: hermes answers everything.
const fake = {
  hermes: {
    presence: async () => ({ found: true, version: '0.23.0' }),
    sessions: async () => ({ sessions: [{ id: 's1' }] }),
    transcript: async (msg) => ({ messages: [{ role: 'user', text: msg.sessionId }] }),
    cron: async () => ({ cron: { jobs: [] } }),
    cronJob: async (msg) => ({ job: { id: msg.jobId }, runs: [] }),
    skills: async () => ({ skills: [{ name: 'a' }] }),
    artifacts: async () => ({ artifacts: [] }),
    chat: async (msg) => ({ reply: `re:${msg.text}`, sessionId: 's9' }),
    status: async () => ({ presence: { found: true }, status: {} }),
    profiles: async () => ({ profiles: [{ name: 'edith' }] }),
  },
};

// listProviders: presence merged in, the version rides along.
const list = await listProviders({ env: {}, adapters: fake });
assert.deepEqual(
  list.map((p) => [p.id, p.found]),
  [['hermes', true]],
);
assert.equal(list[0].version, '0.23.0');
assert.equal(list[0].capabilities.sessions, true, 'capabilities ride along');

// A throwing presence adapter degrades to found:false with the descriptor's hint — the rail renders.
const throwing = await listProviders({
  env: {},
  adapters: {
    hermes: {
      presence: async () => {
        throw new Error('probe exploded');
      },
    },
  },
});
assert.equal(throwing[0].found, false);
assert.equal(throwing[0].hint, PROVIDERS[0].hint);

// Routing: every provider view reaches its adapter method with the message.
assert.deepEqual(
  (await agentView('hermes', 'sessions', { limit: 5 }, { adapters: fake })).sessions,
  [{ id: 's1' }],
);
assert.deepEqual(
  await agentView('hermes', 'session', { sessionId: 'x' }, { adapters: fake }),
  { messages: [{ role: 'user', text: 'x' }] },
  "'session' routes to transcript()",
);
assert.deepEqual(await agentView('hermes', 'chatSend', { text: 'hi' }, { adapters: fake }), {
  reply: 're:hi',
  sessionId: 's9',
});
assert.deepEqual(await agentView('hermes', 'cronJob', { jobId: 'j1' }, { adapters: fake }), {
  job: { id: 'j1' },
  runs: [],
});

// Gating: an unknown provider or view is bad_request; a false capability or a missing adapter
// method is unsupported — both typed, never a crash into the protocol loop.
assert.equal(
  await codeOf(() => agentView('nope', 'sessions', {}, { adapters: fake })),
  'bad_request',
);
assert.equal(
  await codeOf(() => agentView('hermes', 'bogus', {}, { adapters: fake })),
  'bad_request',
);
assert.equal(
  await codeOf(() => agentView('codex', 'sessions', {}, { adapters: fake })),
  'bad_request',
  'a removed provider id is simply unknown now',
);
assert.equal(
  await codeOf(() =>
    agentView('hermes', 'sessions', {}, { adapters: { hermes: { presence: async () => ({}) } } }),
  ),
  'unsupported',
  'the descriptor names the capability but the adapter lacks the method',
);
assert.equal(
  await codeOf(() => agentView('hermes', 'sessions', {}, { adapters: {} })),
  'unsupported',
  'an adapter with no entry is unsupported, not a crash',
);

// The default adapter map covers every provider (the real modules load without side effects).
for (const p of PROVIDERS) assert.ok(DEFAULT_ADAPTERS[p.id], `${p.id} has a default adapter`);
for (const v of PROVIDER_VIEWS) assert.ok(typeof v === 'string' && v.length > 0);

// isProviderError: the instanceof check and the duck-typed fallback (an error that crossed a
// module boundary or was re-thrown from another realm still carries its code).
const { isProviderError } = await import('../agenterror.mjs');
const { ProviderError: PE } = await import('../agenterror.mjs');
assert.equal(isProviderError(new PE('bad_request', 'x')), true);
assert.equal(isProviderError(new Error('plain')), false);
assert.equal(isProviderError(null), false);
assert.equal(isProviderError({ name: 'ProviderError', code: 'unsupported' }), true);
assert.equal(isProviderError({ name: 'ProviderError', message: 'no code' }), false);

console.log('agentregistry tests: passed');
