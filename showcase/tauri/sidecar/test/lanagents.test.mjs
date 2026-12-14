// The LAN server's provider-scoped agent API over real HTTP: /api/agents/providers, the per-provider
// views (sessions, transcripts, cron, cron jobs, skills, artifacts, status), the serialized
// provider chat write (validation, error mapping, one-at-a-time), the method gate, pairing-token
// auth on the new routes, and the legacy /api/hermes/* routes still answering. Tests inject fake
// adapters — no real CLI runs. Run: npm test
import assert from 'node:assert/strict';
import { HermesCliError } from '../hermes.mjs';
import { ProviderError } from '../agenterror.mjs';
import { generateToken, startLanServer } from '../lan.mjs';

// ---------- fake provider adapters (the registry's contract, faked) ----------
const fakeAdapters = {
  hermes: {
    presence: async () => ({ found: true, version: '0.23.0' }),
    sessions: async (msg) => ({
      sessions: [{ id: 's1', title: 'Fixture', profile: msg.profile ?? null }],
      limit: msg.limit ?? 20,
    }),
    transcript: async (msg) => ({
      session: { id: msg.sessionId },
      messages: [{ role: 'user', text: 'hello' }],
    }),
    cron: async () => ({ cron: { jobs: [], empty: true } }),
    cronJob: async (msg) => ({ job: { id: msg.jobId, name: 'Fixture job' }, runs: [] }),
    skills: async () => ({ skills: [{ name: 'a-skill' }] }),
    artifacts: async () => ({ artifacts: [{ path: '/w', kind: 'workspace', sessions: 2 }] }),
    status: async () => ({ presence: { found: true }, status: { gatewayRunning: true, pid: 7 } }),
    profiles: async () => ({ profiles: [{ name: 'edith', current: true }] }),
    chat: async (msg) => {
      if (msg.text === 'timeout') throw new HermesCliError('hermes_timeout', 'took too long');
      return { reply: `re:${msg.text}`, sessionId: 's1' };
    },
  },
  codex: {
    presence: async () => ({ found: true, version: '0.172.0' }),
    sessions: async () => ({ sessions: [{ id: 'c1', title: 'Codex fixture' }] }),
    transcript: async (msg) => ({ session: { id: msg.sessionId }, messages: [] }),
    artifacts: async () => ({ artifacts: [] }),
    status: async () => ({ presence: { found: true }, status: { sessionsOnDisk: 3 } }),
    chat: async () => {
      throw new ProviderError('provider_missing', 'Codex is not installed.', 'Install it first.');
    },
  },
  claude: { presence: async () => ({ found: false, hint: 'Install Claude Code.' }) },
  agy: {
    presence: async () => ({ found: false, hint: 'Install the Antigravity CLI.' }),
    sessions: async () => {
      throw new ProviderError(
        'unsupported',
        'The Antigravity (agy) console does not support sessions yet.',
      );
    },
  },
};

// The fixture hermes runner the legacy routes need (empty-ish answers are fine here).
const legacyRun = async (args) => {
  if (args[0] === '--version') return 'Hermes Agent v0.23.0';
  if (args[0] === 'profile' && args[1] === 'list')
    return [
      ' Profile          Model            Gateway      Alias        Distribution',
      '  default         m1               running      —            —',
    ].join('\n');
  throw new HermesCliError('hermes_failed', `unexpected: ${args.join(' ')}`);
};

/** GET/POST helper against an ephemeral port, manual redirects like test/lan.test.mjs. */
const request = (port, pathname, init = {}) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, { redirect: 'manual', ...init });
const postJson = (port, pathname, body) =>
  request(port, pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const lan = startLanServer({
  hermes: { env: {}, run: legacyRun },
  agents: { adapters: fakeAdapters, env: {} },
  version: '9.9.9',
});
await lan.ready;
const port = lan.address().port;

// ---------- providers detection ----------
{
  const res = await request(port, '/api/agents/providers');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(
    body.providers.map((p) => [p.id, p.found]),
    [
      ['hermes', true],
      ['codex', true],
      ['claude', false],
      ['agy', false],
    ],
  );
  assert.equal(body.providers[2].hint, 'Install Claude Code.');
}

// ---------- the per-provider views ----------
{
  const res = await request(port, '/api/agents/hermes/sessions?limit=5&profile=edith');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.limit, 5);
  assert.equal(body.sessions[0].profile, 'edith', 'the profile query rides to the adapter');
}
{
  const res = await request(port, '/api/agents/hermes/sessions/s1');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(body.messages, [{ role: 'user', text: 'hello' }]);
}
{
  const res = await request(port, '/api/agents/codex/sessions');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).sessions[0].id, 'c1');
}
{
  const res = await request(port, '/api/agents/hermes/cron/j9');
  const body = await res.json();
  assert.deepEqual(body.job, { id: 'j9', name: 'Fixture job' });
}
for (const [path, probe] of [
  ['/api/agents/hermes/skills', (b) => b.skills[0].name === 'a-skill'],
  ['/api/agents/hermes/artifacts', (b) => b.artifacts[0].path === '/w'],
  ['/api/agents/hermes/status', (b) => b.status.gatewayRunning === true],
  ['/api/agents/hermes/profiles', (b) => b.profiles[0].name === 'edith'],
  ['/api/agents/codex/status', (b) => b.status.sessionsOnDisk === 3],
]) {
  const res = await request(port, path);
  assert.equal(res.status, 200, path);
  assert.ok(probe(await res.json()), `${path} answers its data`);
}

// ---------- typed error states at the edge ----------
{
  // A capability the provider does not declare: unsupported, 400.
  const res = await request(port, '/api/agents/agy/sessions');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'unsupported');
}
{
  // An unknown provider: bad_request, 400.
  const res = await request(port, '/api/agents/nope/sessions');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
}
{
  // An adapter missing the method: unsupported, 400.
  const res = await request(port, '/api/agents/claude/skills');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'unsupported');
}

// ---------- the provider chat write ----------
{
  const res = await postJson(port, '/api/agents/hermes/chat', { text: 'hi' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { reply: 're:hi', sessionId: 's1' });
}
{
  const res = await postJson(port, '/api/agents/hermes/chat', { text: '  ' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
}
{
  const res = await postJson(port, '/api/agents/hermes/chat', 'not json');
  assert.equal(res.status, 400);
}
{
  // A hermes CLI failure maps to 502 with its code, like the legacy chat route.
  const res = await postJson(port, '/api/agents/hermes/chat', { text: 'timeout' });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error.code, 'hermes_timeout');
}
{
  // A provider error maps to its own status: provider_missing is 404.
  const res = await postJson(port, '/api/agents/codex/chat', { text: 'hi' });
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.error.code, 'provider_missing');
  assert.match(body.error.message, /Install it first/);
}
{
  // The chat route is POST-only.
  const res = await request(port, '/api/agents/hermes/chat');
  assert.equal(res.status, 405);
}
{
  // Oversized bodies are refused before the agent runs.
  const res = await postJson(port, '/api/agents/hermes/chat', { text: 'x'.repeat(70 * 1024) });
  assert.equal(res.status, 413);
}

// ---------- the queue is serialized across providers: one chat at a time ----------
{
  const events = [];
  const slow = (name, ms) => async (msg) => {
    events.push({ ev: 'start', name, at: Date.now() });
    await new Promise((r) => setTimeout(r, ms));
    events.push({ ev: 'end', name, at: Date.now() });
    return { reply: msg.text, sessionId: null };
  };
  const slowAdapters = {
    ...fakeAdapters,
    hermes: { ...fakeAdapters.hermes, chat: slow('hermes', 40) },
    codex: { ...fakeAdapters.codex, chat: slow('codex', 5) },
  };
  const lan2 = startLanServer({
    hermes: { env: {}, run: legacyRun },
    agents: { adapters: slowAdapters, env: {} },
  });
  await lan2.ready;
  const port2 = lan2.address().port;
  await Promise.all([
    postJson(port2, '/api/agents/hermes/chat', { text: 'first' }),
    postJson(port2, '/api/agents/codex/chat', { text: 'second' }),
  ]);
  await lan2.close();
  assert.equal(events.length, 4, 'both chats ran');
  // Serialized: whichever ran first finished before the other started — no overlap, ever.
  const byName = {};
  for (const { ev, name, at } of events) (byName[name] ??= {})[ev] = at;
  const h = byName.hermes;
  const c = byName.codex;
  assert.ok(
    h.end <= c.start || c.end <= h.start,
    `the two chats overlapped: ${JSON.stringify(events)}`,
  );
}

// ---------- pairing-token auth covers the new routes ----------
{
  const token = generateToken();
  const lanT = startLanServer({
    hermes: { env: {}, run: legacyRun },
    agents: { adapters: fakeAdapters, env: {} },
    token,
    isLoopback: () => false,
  });
  await lanT.ready;
  const portT = lanT.address().port;
  const bare = await request(portT, '/api/agents/providers');
  assert.equal(bare.status, 401);
  const withToken = await request(portT, '/api/agents/providers', {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(withToken.status, 200);
  const chatBare = await postJson(portT, '/api/agents/hermes/chat', { text: 'hi' });
  assert.equal(chatBare.status, 401, 'the write route is token-gated too');
  await lanT.close();
}

// ---------- the legacy routes still answer (R10: nothing regressed) ----------
{
  const res = await request(port, '/api/hermes/profiles');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).profiles[0].name, 'default');
  const status = await request(port, '/api/status');
  assert.equal((await status.json()).version, '9.9.9');
}

await lan.close();
console.log('lanagents tests: passed');
