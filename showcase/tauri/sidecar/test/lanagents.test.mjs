// The LAN server's provider-scoped agent API over real HTTP: /api/agents/providers, the per-provider
// views (sessions, transcripts, cron, cron jobs, skills, artifacts, status), the serialized
// provider chat write (validation, error mapping, one-at-a-time), the method gate, pairing-token
// auth on the new routes, and the legacy /api/hermes/* routes still answering. Tests inject fake
// adapters — no real CLI runs. Run: npm test
import assert from 'node:assert/strict';
import { HermesCliError } from '../hermes.mjs';
import { ProviderError } from '../agenterror.mjs';
import { generateToken, startLanServer } from '../lan.mjs';

// ---------- the fake provider adapter (the registry's contract, faked) ----------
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
      if (msg.text === 'missing')
        throw new ProviderError(
          'provider_missing',
          'Hermes is not installed.',
          'Install it first.',
        );
      return { reply: `re:${msg.text}`, sessionId: 's1' };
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
    [['hermes', true]],
  );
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
  // A removed provider id is simply unknown at the edge.
  const res = await request(port, '/api/agents/codex/sessions');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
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
]) {
  const res = await request(port, path);
  assert.equal(res.status, 200, path);
  assert.ok(probe(await res.json()), `${path} answers its data`);
}

// ---------- typed error states at the edge ----------
{
  // An adapter that does not answer a view: unsupported, 400 (a second server, partial adapter).
  const lanP = startLanServer({
    hermes: { env: {}, run: legacyRun },
    agents: {
      adapters: { hermes: { presence: async () => ({ found: true }) } },
      env: {},
    },
  });
  await lanP.ready;
  const portP = lanP.address().port;
  const res = await request(portP, '/api/agents/hermes/sessions');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'unsupported');
  const res2 = await request(portP, '/api/agents/hermes/skills');
  assert.equal(res2.status, 400);
  assert.equal((await res2.json()).error.code, 'unsupported');
  await lanP.close();
}
{
  // An unknown provider: bad_request, 400.
  const res = await request(port, '/api/agents/nope/sessions');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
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
  // A provider error maps to its own status: provider_missing is 404, the hint rides in the message.
  const res = await postJson(port, '/api/agents/hermes/chat', { text: 'missing' });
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

// ---------- the queue is serialized: one chat at a time ----------
{
  const events = [];
  const slowAdapters = {
    hermes: {
      ...fakeAdapters.hermes,
      // Two chats through the one provider, each tagged by its own text; the first is slower.
      chat: async (msg) => {
        const name = msg.text === 'first' ? 'first' : 'second';
        events.push({ ev: 'start', name, at: Date.now() });
        await new Promise((r) => setTimeout(r, name === 'first' ? 40 : 5));
        events.push({ ev: 'end', name, at: Date.now() });
        return { reply: msg.text, sessionId: null };
      },
    },
  };
  const lan2 = startLanServer({
    hermes: { env: {}, run: legacyRun },
    agents: { adapters: slowAdapters, env: {} },
  });
  await lan2.ready;
  const port2 = lan2.address().port;
  await Promise.all([
    postJson(port2, '/api/agents/hermes/chat', { text: 'first' }),
    postJson(port2, '/api/agents/hermes/chat', { text: 'second' }),
  ]);
  await lan2.close();
  assert.equal(events.length, 4, 'both chats ran');
  // Serialized: whichever ran first finished before the other started — no overlap, ever.
  const byName = {};
  for (const { ev, name, at } of events) (byName[name] ??= {})[ev] = at;
  const f = byName.first;
  const s = byName.second;
  assert.ok(
    f.end <= s.start || s.end <= f.start,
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
