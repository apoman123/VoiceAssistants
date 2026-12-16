// The Hermes adapter: the skills table parse, the CLI delegation through an injected fake run,
// artifacts derived from session workspaces, and the typed bad_request paths. Run: npm test
import assert from 'node:assert/strict';
import {
  artifacts,
  chat,
  connectors,
  cron,
  cronJob,
  mcps,
  parseConnectorsList,
  parseMcpsList,
  parseSkillsList,
  presence,
  profiles,
  sessions,
  skills,
  transcript,
} from '../agenthermes.mjs';
import { versionFromText } from '../hermes.mjs';

// --- parseSkillsList: the ruled table `hermes skills list` prints ------------------------------
const SKILLS_TABLE = [
  '                               Installed Skills                                ',
  '┌───────────────────┬──────────────────┬──────────┬───────┬───────────────────────┐',
  '│ Name              │ Category         │ Source   │ Trust │ Status                │',
  '├───────────────────┼──────────────────┼──────────┼───────┼───────────────────────┤',
  '│ 3-statement-model │                  │ external │ local │ disabled              │',
  '│ analyze-long-ter… │ fin              │ external │ local │ enabled               │',
  '└───────────────────┴──────────────────┴──────────┴───────┴───────────────────────┘',
].join('\r\n');
const parsed = parseSkillsList(SKILLS_TABLE);
assert.equal(parsed.length, 2, 'the header, rules and the title line are not rows');
assert.deepEqual(parsed[0], {
  name: '3-statement-model',
  category: null,
  source: 'external',
  trust: 'local',
  status: 'disabled',
});
assert.equal(parsed[1].name, 'analyze-long-ter…', 'a truncated name is kept as printed');
assert.equal(parsed[1].category, 'fin');
assert.deepEqual(parseSkillsList(''), [], 'empty input parses to nothing');
assert.deepEqual(parseSkillsList('No scheduled jobs'), [], 'prose parses to nothing');

// --- parseMcpsList / parseConnectorsList: the Connections tab's two CLI tables -----------------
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
{
  const servers = parseMcpsList(MCP_TABLE);
  assert.equal(servers.length, 2, 'the banner, header and separator are not rows');
  assert.deepEqual(servers[0], {
    name: 'playwright',
    transport: 'npx @playwright/mcp@latest',
    tools: 'all',
    status: '✓ enabled',
  });
  assert.deepEqual(parseMcpsList('No MCP servers configured.'), [], 'prose parses to nothing');
}
{
  const apps = parseConnectorsList(CONN_TABLE);
  assert.deepEqual(apps, [
    { name: 'airtable', connected: false },
    { name: 'github', connected: true },
    { name: 'notion', connected: true },
  ]);
  assert.deepEqual(parseConnectorsList(''), []);
}

// --- a fake CLI run: --version, profile list and sessions list fixtures ------------------------
const VERSION_TEXT = 'Hermes Agent v0.23.0 (2026.9.24) · stable · local 2bd378ed';
const PROFILE_TEXT = [
  ' Profile          Model                        Gateway      Alias        Distribution',
  ' ───────────────    ───────────────────────────    ───────────    ───────────    ────────────────────',
  '  default         orcarouter/Qwen3.8-Unc   running      —            —',
  ' ◆edith           Qwen4-35B-A3B                running      edith        —',
].join('\r\n');
const SESSIONS_TEXT = [
  'Title                        Workspace          Last Active   ID',
  '──────────────────────────────────────────────────────────────────────────────────────',
  'my task                      VoiceAssistants    2m ago        local-abc123',
  '—                            apoman123          3h ago        local-def456',
].join('\r\n');

/** A run double: version text, profile table or sessions table by the first argument. */
const fakeRun = async (args) => {
  if (args[0] === '--version') return VERSION_TEXT;
  if (args[0] === 'profile') return PROFILE_TEXT;
  if (args[0] === 'skills') return SKILLS_TABLE;
  if (args[0] === 'cron') return "No scheduled jobs in profile 'edith'.\n";
  return SESSIONS_TEXT;
};

// presence rides hermesPresence: found with the version, or a clean false-state.
const here = await presence({ env: {}, run: fakeRun });
assert.equal(here.found, true);
assert.equal(here.version, versionFromText(VERSION_TEXT));
const gone = await presence({
  env: {},
  run: async () => {
    throw new Error('ENOENT');
  },
});
assert.equal(gone.found, false);

// sessions: every profile's merged list, tagged and deduped by listAllSessions.
const all = await sessions({ limit: 10 }, { env: {}, run: fakeRun });
assert.equal(all.sessions.length, 2);
assert.deepEqual(
  all.sessions.map((s) => s.id),
  ['local-abc123', 'local-def456'],
  'newest first as the CLI lists them',
);
assert.equal(all.sessions[0].profile, 'default', 'rows are tagged with their profile');
assert.equal(all.sessions[0].title, 'my task');
assert.equal(all.sessions[1].workspace, 'apoman123');
// One named profile keeps the single-store list.
const one = await sessions({ profile: 'edith', limit: 5 }, { env: {}, run: fakeRun });
assert.equal(one.sessions.length, 2);
assert.equal(one.sessions[0].profile, undefined, 'a single-profile list carries no tag');

// artifacts: the distinct workspaces of the recent sessions, each counting its rows.
const arts = await artifacts({}, { env: {}, run: fakeRun });
assert.deepEqual(
  arts.artifacts.map((a) => [a.path, a.sessions]),
  [
    ['VoiceAssistants', 1],
    ['apoman123', 1],
  ],
);
assert.equal(arts.artifacts[0].kind, 'workspace');

// skills: the CLI's table through the parser; cron: the empty-state text.
assert.equal((await skills({}, { env: {}, run: fakeRun })).skills.length, 2);
const cronEmpty = await cron({}, { env: {}, run: fakeRun });
assert.equal(cronEmpty.cron.empty, true);
assert.deepEqual(cronEmpty.cron.jobs, []);

// The typed bad_request paths never reach the CLI.
const codeOf = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    return e?.code ?? `untyped:${e?.name}`;
  }
};
assert.equal(await codeOf(() => chat({ text: '  ' }, { env: {}, run: fakeRun })), 'bad_request');
assert.equal(
  await codeOf(() => transcript({}, { env: {}, run: fakeRun })),
  'bad_request',
  'a transcript without an id',
);
assert.equal(
  await codeOf(() => cronJob({}, { env: {}, run: fakeRun })),
  'bad_request',
  'a cron-job detail without an id',
);

// --- the happy paths the first fixtures never reached ------------------------------------------
const CRON_FIXTURE = [
  '┌─────────────────────────────────────────────────────────────────────────┐',
  '│                        Scheduled Jobs (profile: edith)                 │',
  '└─────────────────────────────────────────────────────────────────────────┘',
  '',
  '  07405a338531 [active]',
  '    Name:      Fixture job',
  '    Schedule:  0 9 * * *',
  '    Next run:  2026-12-13T09:00:00+08:00',
  '    Last run:  2026-12-12T09:00:00+08:00  ok',
].join('\n');
const RUNS_FIXTURE =
  '4642de9e518c4852b0d1c03a07a8321c  failed     job=07405a338531  source=builtin  2026-12-12T09:00:00+08:00\n    interrupted\n';
const CHAT_FIXTURE = 'pong\n\nsession_id: local-abc\n';
const CRON_STATUS_FIXTURE = [
  '  Scheduler host: the host gateway (PID 18520) serving profiles default, edith',
  '✓ Gateway is running — cron jobs will fire automatically',
  '  PID: 18520',
  '  Ticker heartbeat: 19s ago',
].join('\n');
const SESSIONS_EMPTY_WS = [
  'Title                        Workspace          Last Active   ID',
  '────────────────────────────────────────────────────────────────────',
  'no workspace                   —                  5m ago        local-empty',
  'real one                       /w                 5m ago        local-real',
].join('\n');

/** A recording runner: jobs, runs, chat, status and the empty-workspace sessions list. */
const richRun = async (args) => {
  if (args[0] === '--version') return VERSION_TEXT;
  if (args[0] === 'profile') return PROFILE_TEXT;
  if (args.includes('skills')) return SKILLS_TABLE;
  if (args.includes('runs')) return RUNS_FIXTURE;
  if (args.includes('list') && args.includes('cron')) return CRON_FIXTURE;
  if (args.includes('status') && args.includes('cron')) return CRON_STATUS_FIXTURE;
  if (args.includes('chat')) return CHAT_FIXTURE;
  if (args.includes('export')) return '{"messages":[]}';
  return SESSIONS_EMPTY_WS;
};

// cron lists the fixture job; the job detail carries its runs.
const cronFull = await cron({}, { env: {}, run: richRun });
assert.equal(cronFull.cron.empty, false);
assert.equal(cronFull.cron.jobs.length, 1);
assert.equal(cronFull.cron.jobs[0].name, 'Fixture job');
const detail = await cronJob({ jobId: '07405a338531' }, { env: {}, run: richRun });
assert.equal(detail.job.id, '07405a338531');
assert.ok(Array.isArray(detail.runs), 'the job detail carries its run history');
// An unknown job id answers an empty run history, not an error.
const missing = await cronJob({ jobId: 'ffffffff' }, { env: {}, run: richRun });
assert.equal(missing.job, null);
assert.deepEqual(missing.runs, []);

// Chat resumes the session it was given and reports the CLI's reply.
const said = await chat({ text: 'ping', sessionId: 'local-abc' }, { env: {}, run: richRun });
assert.equal(said.reply, 'pong');
assert.equal(said.sessionId, 'local-abc');

// With a live gateway, chat() runs the turn over it (gatewayChatTurn) instead of the CLI: the
// listed session id is resumed to a runtime id, the reply streams through onDelta, and the
// persistent (listed) id is handed back so the thread stays resumable. The CLI fixture ('pong')
// must NOT appear — that is what proves the gateway path was taken, not the fallthrough.
{
  const { EventEmitter } = await import('node:events');
  class Gw extends EventEmitter {
    sends = [];
    send(method, params) {
      this.sends.push({ method, params });
      if (method === 'session.resume')
        return Promise.resolve({ session_id: 'rt1', resumed: 'local-xyz' });
      if (method === 'session.create')
        return Promise.resolve({ session_id: 'rt1', stored_session_id: 'st1' });
      return Promise.resolve({ status: 'streaming' });
    }
  }
  const gw = new Gw();
  const deltas = [];
  const turn = chat(
    { text: 'hi', sessionId: 'local-xyz' },
    { env: {}, run: richRun, gateway: gw, onDelta: (t) => deltas.push(t) },
  );
  const t0 = Date.now();
  while (!gw.sends.some((s) => s.method === 'prompt.submit')) {
    if (Date.now() - t0 > 2000) throw new Error('gateway turn never submitted');
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(gw.sends.find((s) => s.method === 'session.resume').params.session_id, 'local-xyz');
  assert.equal(gw.sends.find((s) => s.method === 'prompt.submit').params.session_id, 'rt1');
  gw.emit('event', 'message.delta', { text: 'Hello' }, 'rt1');
  gw.emit('event', 'message.complete', { text: 'Hello there' }, 'rt1');
  const r = await turn;
  assert.equal(r.reply, 'Hello there', 'the gateway reply, not the CLI fixture');
  assert.equal(r.sessionId, 'local-xyz', 'hands back the listed id so the thread stays resumable');
  assert.deepEqual(deltas, ['Hello']);
}

// Artifacts skip sessions without a workspace and count the one that has it.
const arts2 = await artifacts({}, { env: {}, run: richRun });
assert.deepEqual(
  arts2.artifacts.map((a) => [a.path, a.sessions]),
  [['/w', 1]],
);

// Skills ride the profile flag when one is named.
const skillArgs = [];
const profileRun = async (args) => {
  skillArgs.push(args);
  return SKILLS_TABLE;
};
await skills({ profile: 'edith' }, { env: {}, run: profileRun });
assert.deepEqual(skillArgs[0], ['-p', 'edith', 'skills', 'list']);

// Mcps and connectors ride the profile flag too, through their own parsers.
const connArgs = [];
const connRun = async (args) => {
  connArgs.push(args);
  return args.includes('mcp') ? MCP_TABLE : CONN_TABLE;
};
const mcpOut = await mcps({ profile: 'edith' }, { env: {}, run: connRun });
assert.equal(mcpOut.mcps.length, 2);
assert.deepEqual(connArgs[0], ['-p', 'edith', 'mcp', 'list']);
const connOut = await connectors({}, { env: {}, run: connRun });
assert.deepEqual(
  connOut.connectors.map((c) => c.connected),
  [false, true, true],
);
assert.deepEqual(connArgs[1], ['connectors', 'list']);

// Status merges the presence with the gateway's cron status.
const st = await (await import('../agenthermes.mjs')).status({}, { env: {}, run: richRun });
assert.equal(st.presence.found, true);
assert.equal(st.status.gatewayRunning, true);
assert.equal(st.status.pid, 18520);

// profiles: the whole profile table, the current one flagged.
const prof = await profiles({}, { env: {}, run: fakeRun });
assert.deepEqual(
  prof.profiles.map((p) => [p.name, p.current]),
  [
    ['default', false],
    ['edith', true],
  ],
);
assert.equal(prof.profiles[1].model, 'Qwen4-35B-A3B');
assert.equal(prof.profiles[1].alias, 'edith');

console.log('agenthermes tests: passed');
