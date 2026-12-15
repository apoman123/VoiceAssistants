// The LAN server's Abilities endpoints over real HTTP: GET /api/agents/hermes/mcps and
// GET /api/agents/hermes/connectors — the two CLI tables (`hermes mcp list`,
// `hermes connectors list`) parsed by agenthermes.mjs and served as { mcps } / { connectors }.
// The real adapter runs here with a fixture `run` injected through the agents opts, so the whole
// path (route regex → agentView → adapter → parser → JSON) is exercised; no real CLI runs.
// Run: npm test
import assert from 'node:assert/strict';
import { startLanServer } from '../lan.mjs';

// ---------- the CLI fixtures (the same table shapes test/agenthermes.test.mjs pins) ----------
const MCP_TABLE = [
  '',
  '  MCP Servers:',
  '',
  '  Name             Transport                      Tools        Status    ',
  '  ──────────────── ────────────────────────────── ──────────── ──────────',
  '  playwright       npx @playwright/mcp@latest     all          ✓ enabled',
  '  github           stdio: node server.js          read-only    ✓ enabled',
].join('\n');
const CONN_TABLE = [
  'airtable                   not connected',
  'github                     connected',
  'notion                     connected (user@example.com)',
].join('\n');

/** A recording runner: the mcp/connectors tables by subcommand, every arg list captured. */
const calls = [];
const fixtureRun = async (args) => {
  calls.push(args);
  return args.includes('mcp') ? MCP_TABLE : CONN_TABLE;
};

/** GET helper against an ephemeral port, like test/lanagents.test.mjs. */
const request = (port, pathname, init = {}) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, { redirect: 'manual', ...init });

const lan = startLanServer({
  hermes: { env: {}, run: fixtureRun },
  agents: { run: fixtureRun },
});
await lan.ready;
const port = lan.address().port;

// ---------- GET /api/agents/hermes/mcps: the table parses into { mcps: [...] } ----------
{
  calls.length = 0;
  const res = await request(port, '/api/agents/hermes/mcps');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(body.mcps, [
    {
      name: 'playwright',
      transport: 'npx @playwright/mcp@latest',
      tools: 'all',
      status: '✓ enabled',
    },
    {
      name: 'github',
      transport: 'stdio: node server.js',
      tools: 'read-only',
      status: '✓ enabled',
    },
  ]);
  assert.deepEqual(calls, [['mcp', 'list']], 'the bare route runs `hermes mcp list`');
}

// ---------- GET /api/agents/hermes/connectors: the states parse into { connectors: [...] } ----------
{
  calls.length = 0;
  const res = await request(port, '/api/agents/hermes/connectors');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(body.connectors, [
    { name: 'airtable', connected: false },
    { name: 'github', connected: true },
    { name: 'notion', connected: true },
  ]);
  assert.deepEqual(calls, [['connectors', 'list']], 'the bare route runs `hermes connectors list`');
}

// ---------- ?profile= scopes the CLI call ----------
{
  calls.length = 0;
  const res = await request(port, '/api/agents/hermes/mcps?profile=edith');
  assert.equal(res.status, 200);
  assert.ok((await res.json()).mcps.length > 0, 'the scoped call still answers its table');
  assert.deepEqual(calls, [['-p', 'edith', 'mcp', 'list']], 'mcps rides -p <profile>');
}
{
  calls.length = 0;
  const res = await request(port, '/api/agents/hermes/connectors?profile=work');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).connectors.length, 3);
  assert.deepEqual(calls, [['-p', 'work', 'connectors', 'list']], 'connectors rides -p <profile>');
}

// ---------- an unknown provider id is bad_request at the edge ----------
{
  const res = await request(port, '/api/agents/nope/mcps');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
  const res2 = await request(port, '/api/agents/nope/connectors');
  assert.equal(res2.status, 400);
  assert.equal((await res2.json()).error.code, 'bad_request');
}

// ---------- a partial adapter without the methods is unsupported ----------
{
  const lanP = startLanServer({
    hermes: { env: {}, run: fixtureRun },
    agents: { adapters: { hermes: { presence: async () => ({ found: true }) } }, env: {} },
  });
  await lanP.ready;
  const portP = lanP.address().port;
  const res = await request(portP, '/api/agents/hermes/mcps');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'unsupported');
  const res2 = await request(portP, '/api/agents/hermes/connectors');
  assert.equal(res2.status, 400);
  assert.equal((await res2.json()).error.code, 'unsupported');
  await lanP.close();
}

// ---------- the empty states parse to empty lists, not errors ----------
{
  const lanE = startLanServer({
    hermes: { env: {}, run: fixtureRun },
    agents: {
      run: async (args) =>
        args.includes('mcp') ? 'No MCP servers configured.' : 'No connectors configured.',
    },
  });
  await lanE.ready;
  const portE = lanE.address().port;
  const res = await request(portE, '/api/agents/hermes/mcps');
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).mcps, [], 'prose parses to an empty list');
  const res2 = await request(portE, '/api/agents/hermes/connectors');
  assert.equal(res2.status, 200);
  assert.deepEqual((await res2.json()).connectors, []);
  await lanE.close();
}

await lan.close();
console.log('lanabilities tests: passed');
