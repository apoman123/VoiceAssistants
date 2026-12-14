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

// The four providers the user asked for, in rail order, each with the full capability shape.
assert.deepEqual(
  PROVIDERS.map((p) => p.id),
  ['hermes', 'codex', 'claude', 'agy'],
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
assert.equal(providerOf('codex')?.label, 'Codex');
assert.equal(providerOf('nope'), null, 'an unknown id has no descriptor');

// A fake adapter set: hermes answers everything, the rest are missing or partial.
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
  codex: { presence: async () => ({ found: false, hint: 'install codex' }) },
  claude: {
    presence: async () => {
      throw new Error('probe exploded');
    },
  },
  // agy has no sessions method at all: routing must answer unsupported, never crash.
  agy: { presence: async () => ({ found: true, version: '1.0' }) },
};

// listProviders: presence merged in, a throwing adapter degrades to found:false, hints ride along.
const list = await listProviders({ env: {}, adapters: fake });
assert.deepEqual(
  list.map((p) => [p.id, p.found]),
  [
    ['hermes', true],
    ['codex', false],
    ['claude', false],
    ['agy', true],
  ],
);
assert.equal(list[0].version, '0.23.0');
assert.equal(list[1].hint, 'install codex', 'a missing provider carries its hint');
assert.equal(
  list[2].hint,
  PROVIDERS[2].hint,
  'a throwing adapter falls back to the descriptor hint',
);
assert.equal(list[0].capabilities.sessions, true, 'capabilities ride along');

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
assert.equal(await codeOf(() => agentView('codex', 'cron', {}, { adapters: fake })), 'unsupported');
assert.equal(
  await codeOf(() => agentView('agy', 'sessions', {}, { adapters: fake })),
  'unsupported',
);
assert.equal(
  await codeOf(() => agentView('agy', 'status', {}, { adapters: fake })),
  'unsupported',
  'agy has the status capability but this fake lacks the method',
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
