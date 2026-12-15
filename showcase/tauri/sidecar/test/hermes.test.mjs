// The hermes.mjs data layer: parsers over the CLI's output shapes, home/bin resolution, arg building, and the
// missing-binary error path. Fixtures mirror `hermes` v0.23.0 output with synthetic names. Run: npm test
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  HermesCliError,
  chatSend,
  cronRuns,
  cronStatus,
  deleteSession,
  deleteSessionAnywhere,
  exportSession,
  exportSessionAnywhere,
  hermesBin,
  hermesHome,
  hermesPresence,
  lastActiveMs,
  listAllSessions,
  listCron,
  listProfiles,
  listSessions,
  parseChatOutput,
  parseCronList,
  parseCronRuns,
  parseCronStatus,
  parseExport,
  parseProfileList,
  parseProfileShow,
  parseSessionsList,
  PHONE_EXEC_INSTRUCTION,
  profileInfo,
  renameSession,
  runHermes,
  stripAnsi,
  versionFromText,
} from '../hermes.mjs';

// ---------- home / bin resolution ----------
if (process.platform === 'win32') {
  // LOCALAPPDATA is the parent of the hermes folder (…\AppData\Local), so home joins 'hermes' onto it.
  assert.equal(hermesHome({ LOCALAPPDATA: 'L:\\AppData\\Local' }), 'L:\\AppData\\Local\\hermes');
  assert.equal(
    hermesBin({ LOCALAPPDATA: 'L:\\AppData\\Local' }),
    path.join('L:\\AppData\\Local', 'hermes', 'bin', 'hermes.exe'),
  );
} else {
  assert.equal(hermesHome({}), path.join(os.homedir(), '.hermes'));
  assert.equal(hermesBin({}), 'hermes');
}
assert.equal(hermesHome({ VOICEASSISTANTS_HERMES_HOME: '/tmp/h' }), '/tmp/h');
assert.equal(hermesBin({ VOICEASSISTANTS_HERMES_BIN: '/tmp/h/bin/hermes' }), '/tmp/h/bin/hermes');

// ---------- small helpers ----------
assert.equal(stripAnsi('\u001b[31mred\u001b[0m ok'), 'red ok');
assert.equal(
  versionFromText('Hermes Agent v0.23.0 (2026.9.24) · stable · local 2bd378ed1b8d'),
  '0.23.0',
);
assert.equal(versionFromText('no version here'), null);

// ---------- profile list ----------
const PROFILE_LIST = [
  '',
  ' Profile          Model                        Gateway      Alias        Distribution',
  ' ───────────────    ───────────────────────────    ───────────    ───────────    ────────────────────',
  '  default         orcarouter/Qwen3.8-27B-Unc   running      —            —',
  ' ◆edith           Qwen4-35B-A3B                running      edith        —',
  '  karen           gpt-5.6-terra                stopped      karen        beta',
  '',
].join('\n');
const profiles = parseProfileList(PROFILE_LIST);
assert.equal(profiles.length, 3, 'header, rule and blanks skipped');
assert.deepEqual(
  {
    name: profiles[1].name,
    current: profiles[1].current,
    model: profiles[1].model,
    alias: profiles[1].alias,
  },
  { name: 'edith', current: true, model: 'Qwen4-35B-A3B', alias: 'edith' },
);
assert.equal(profiles[0].current, false);
assert.equal(profiles[0].distribution, null, 'em dash reads as nothing');
assert.equal(profiles[2].gateway, 'stopped');
assert.equal(parseProfileList('').length, 0);

// ---------- profile show ----------
const show = parseProfileShow(
  [
    '',
    'Profile: edith',
    'Path:    C:\\Users\\someone\\AppData\\Local\\hermes\\profiles\\edith',
    'Model:   Qwen4-35B-A3B (custom)',
    'Gateway: running',
    'Skills:  1',
    '.env:    exists',
    'SOUL.md: missing',
    'Alias:   edith → hermes -p edith  (C:\\Users\\someone\\.local\\bin\\edith.bat)',
  ].join('\r\n'),
);
assert.equal(show.name, 'edith', 'single-space "Profile: edith" still parses');
assert.equal(show.skills, 1);
assert.equal(show.dotEnv, true);
assert.equal(show.soulMd, false);
assert.equal(show.alias, 'edith', 'alias is the first token of the alias line');
assert.ok(show.aliasRaw.includes('edith.bat'));

// ---------- sessions list ----------
const SESSIONS = [
  'Title                        Workspace          Last Active   ID',
  '──────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  'VoiceAssistants project co   —                  just now      local-a2b2f3392776a642df0074fb991033eb911167',
  '壓縮 context 的問題請幫我處理   voiceassistants-interface   22h ago       local-a2f73e05365332009adbaaaa3734d49ca58970',
  '  … more not shown (use --limit 8 to see more)',
].join('\n');
const sessions = parseSessionsList(SESSIONS);
assert.equal(sessions.length, 2, 'header, rule and overflow lines skipped');
assert.deepEqual(sessions[0], {
  title: 'VoiceAssistants project co',
  workspace: null,
  lastActive: 'just now',
  source: null,
  id: 'local-a2b2f3392776a642df0074fb991033eb911167',
});
assert.equal(sessions[1].workspace, 'voiceassistants-interface');
assert.equal(sessions[1].lastActive, '22h ago', 'a two-word "last active" survives the split');

// The 5-column shape (sessions carrying a source): Src sits between Last Active and ID.
const SESSIONS_5COL = [
  'Preview                        Workspace          Last Active   Src      ID',
  '──────────────────────────────────────────────────────────────────────────────────────────────────',
  '/macro-analysis                apoman123          17h ago       cron     local-2bb446b29274546467',
].join('\n');
const sessions5 = parseSessionsList(SESSIONS_5COL);
assert.equal(sessions5.length, 1, 'the Preview header and the rule are skipped');
assert.deepEqual(sessions5[0], {
  title: '/macro-analysis',
  workspace: 'apoman123',
  lastActive: '17h ago',
  source: 'cron',
  id: 'local-2bb446b29274546467',
});

// ---------- relative "Last Active" parsing ----------
assert.equal(lastActiveMs('just now'), 0);
assert.equal(lastActiveMs('17h ago'), 17 * 3_600_000);
assert.equal(lastActiveMs('22h ago'), 22 * 3_600_000);
assert.equal(lastActiveMs('yesterday'), 86_400_000);
assert.equal(lastActiveMs('3d ago'), 3 * 86_400_000);
assert.equal(lastActiveMs('2w ago'), 2 * 604_800_000);
assert.equal(lastActiveMs('2026-12-01T00:00:00'), null, 'absolute dates are not guessed at');
assert.equal(lastActiveMs(''), null);
assert.equal(lastActiveMs(null), null);

// ---------- export ----------
const EXPORT_LINE = JSON.stringify({
  id: 'local-abc',
  title: 'A session',
  model: 'm1',
  source: 'local',
  profile_name: 'edith',
  started_at: '2026-12-01T00:00:00',
  last_activity_at: '2026-12-02T00:00:00',
  message_count: 2,
  tool_call_count: 0,
  input_tokens: 10,
  output_tokens: 5,
  estimated_cost_usd: 0.01,
  messages: [
    { role: 'user', content: 'hello', timestamp: '2026-12-01T00:00:01' },
    {
      role: 'assistant',
      content: [{ text: 'part one ' }, { text: 'part two' }],
      timestamp: '2026-12-01T00:00:02',
    },
    { role: 'tool', content: '', tool_name: 'x' },
  ],
});
const exported = parseExport(EXPORT_LINE);
assert.equal(exported.session.id, 'local-abc');
assert.equal(exported.session.profile, 'edith');
assert.equal(exported.session.inputTokens, 10);
assert.equal(exported.messages.length, 3);
assert.equal(exported.messages[0].text, 'hello');
assert.equal(exported.messages[1].text, 'part one part two', 'content parts join');
assert.equal(exported.messages[2].text, '');
assert.throws(() => parseExport('not json'), HermesCliError, 'a garbage line throws a typed error');
assert.throws(() => parseExport('not json'), /export line 1 is not JSON/);

// ---------- chat output ----------
{
  // The plain one-shot shape: reply, blank line, session_id marker.
  const got = parseChatOutput('pong\r\n\r\nsession_id: local-abc\r\n');
  assert.deepEqual(got, { reply: 'pong', sessionId: 'local-abc' });
}
{
  // A resumed run prepends the CLI's status lines; they are stripped, the reply is not.
  const got = parseChatOutput(
    [
      '↻ Resumed session local-abc "Jarvis console test" (1 user message, 2 total messages)',
      'Model restored from session: Qwen4-35B-A3B (custom:local-(localhost:8080))',
      'pong',
      '',
      'session_id: local-abc',
    ].join('\r\n'),
  );
  assert.deepEqual(got, { reply: 'pong', sessionId: 'local-abc' });
}
{
  // With merged streams (stdout + stderr) the status lines land AFTER the reply —
  // they are still diagnostics, never reply content.
  const got = parseChatOutput(
    [
      'pong',
      '',
      '↻ Resumed session local-abc "Jarvis console test" (1 user message, 2 total messages)',
      'Model restored from session: Qwen4-35B-A3B (custom:local-(localhost:8080))',
      '',
      'session_id: local-abc',
      '',
    ].join('\r\n'),
  );
  assert.deepEqual(got, { reply: 'pong', sessionId: 'local-abc' });
}
{
  // A multi-paragraph reply keeps its inner blank lines.
  const got = parseChatOutput('line one\n\nline two\n\nsession_id: local-abc');
  assert.equal(got.reply, 'line one\n\nline two');
}
{
  // No marker (an older shape): everything is the reply, sessionId stays null.
  assert.deepEqual(parseChatOutput('just a reply'), { reply: 'just a reply', sessionId: null });
  assert.deepEqual(parseChatOutput(''), { reply: '', sessionId: null });
}

// ---------- cron list ----------
const CRON_LIST = [
  '',
  '┌─────────────────────────────────────────────────────────────────────────┐',
  '│                         Scheduled Jobs (profile: joseph)                │',
  '└─────────────────────────────────────────────────────────────────────────┘',
  '',
  '  07405a338531 [active]',
  '    Name:      每日綜合市場分析報告',
  '    Schedule:  0 0 * * *',
  '    Repeat:    ∞',
  '    Next run:  2026-12-13T00:00:00+08:00',
  '    Deliver:   telegram',
  '    Skills:    macro-analysis, onchain-analysis',
  '    Last run:  2026-12-12T00:58:18.634556+08:00  error: interrupted',
  '    Execution: failed  4642de9e518c4852b0d1c03a07a8321c',
  '    ⚠ Last failure at 2026-12-12T00:58:18.634556+08:00: interrupted',
  '',
  '  a158c9e4d65b [paused]',
  '    Name:      每日熱門永續合約掃描',
  '    Schedule:  30 0 * * *',
  '',
].join('\n');
const cron = parseCronList(CRON_LIST);
assert.equal(cron.profile, 'joseph', 'banner names the profile');
assert.equal(cron.empty, false);
assert.equal(cron.jobs.length, 2);
assert.deepEqual(cron.jobs[0].lastRun, {
  at: '2026-12-12T00:58:18.634556+08:00',
  status: 'error: interrupted',
});
assert.deepEqual(cron.jobs[0].execution, {
  status: 'failed',
  id: '4642de9e518c4852b0d1c03a07a8321c',
});
assert.equal(cron.jobs[0].warnings.length, 1);
assert.ok(cron.jobs[0].warnings[0].startsWith('Last failure at'));
assert.equal(cron.jobs[0].repeat, '∞');
assert.equal(cron.jobs[1].state, 'paused');
assert.equal(cron.jobs[1].nextRun, null, 'absent rows stay null');
const emptyCron = parseCronList(
  "No scheduled jobs in profile 'edith'.\nCreate one with 'hermes cron create ...'.",
);
assert.equal(emptyCron.empty, true);
assert.equal(
  emptyCron.profile,
  null,
  'the empty message quotes the profile, the banner pattern does not match',
);
assert.deepEqual(emptyCron.jobs, []);

// ---------- cron runs ----------
const runs = parseCronRuns(
  [
    '4642de9e518c4852b0d1c03a07a8321c  failed     job=07405a338531  source=builtin  2026-12-12T00:49:26.642918+08:00',
    '    interrupted',
    'bfcd8db04c9e4267a9132b7eb3d9decc  completed  job=07405a338531  source=builtin  2026-12-11T00:00:23.861865+08:00',
  ].join('\n'),
);
assert.equal(runs.length, 2);
assert.deepEqual(runs[0], {
  id: '4642de9e518c4852b0d1c03a07a8321c',
  status: 'failed',
  jobId: '07405a338531',
  source: 'builtin',
  at: '2026-12-12T00:49:26.642918+08:00',
  detail: 'interrupted',
});
assert.equal(runs[1].detail, null);

// ---------- cron status ----------
const status = parseCronStatus(
  [
    '  Scheduler host: the host gateway (PID 18520) serving profiles default, edith, friday, jarvis, joseph, karen',
    '✓ Gateway is running — cron jobs will fire automatically',
    '  PID: 18520',
    '  Ticker heartbeat: 19s ago',
    '',
    '  No active jobs',
  ].join('\n'),
);
assert.equal(status.gatewayRunning, true);
assert.equal(status.pid, 18520);
assert.equal(status.heartbeat, '19s ago');
assert.equal(status.hosts, 'default, edith, friday, jarvis, joseph, karen');
assert.equal(status.noActiveJobs, true);

// ---------- model functions: args and injection ----------
const fakeRun = (output) => {
  const calls = [];
  return {
    calls,
    run: async (args) => {
      calls.push(args);
      return typeof output === 'function' ? output(args) : output;
    },
  };
};

{
  const { calls, run } = fakeRun(PROFILE_LIST);
  const got = await listProfiles({ run });
  assert.deepEqual(calls[0], ['profile', 'list']);
  assert.equal(got.length, 3);
}
{
  const { calls, run } = fakeRun((args) =>
    args[1] === 'show' ? 'Profile: edith\nSkills:  2' : '',
  );
  const got = await profileInfo('edith', { run });
  assert.deepEqual(calls[0], ['profile', 'show', 'edith']);
  assert.equal(got.skills, 2);
}
{
  const { calls, run } = fakeRun(SESSIONS);
  await listSessions({ limit: 8, source: 'local', run });
  assert.deepEqual(calls[0], ['sessions', 'list', '--limit', '8', '--source', 'local']);
  await listSessions({ run });
  assert.deepEqual(calls[1], ['sessions', 'list', '--limit', '20'], 'limit defaults to 20');
}
{
  const { calls, run } = fakeRun(EXPORT_LINE);
  await exportSession('local-abc', { run });
  assert.deepEqual(calls[0], [
    'sessions',
    'export',
    '--session-id',
    'local-abc',
    '--format',
    'jsonl',
    '-',
  ]);
}
{
  // deleteSession: --yes skips the CLI's prompt; -p prefixes the profile when named.
  const { calls, run } = fakeRun('');
  await deleteSession('local-abc', { run });
  assert.deepEqual(calls[0], ['sessions', 'delete', 'local-abc', '--yes']);
  await deleteSession('local-abc', { profile: 'work', run });
  assert.deepEqual(calls[1], ['-p', 'work', 'sessions', 'delete', 'local-abc', '--yes']);
  await assert.rejects(
    () => deleteSession('  ', { run }),
    (error) => error instanceof HermesCliError,
    'a blank id never spawns the CLI',
  );
  assert.equal(calls.length, 2, 'the rejected blank id made no call');
}
{
  // renameSession: the title travels as one argv element; profile prefix when named.
  const { calls, run } = fakeRun('');
  await renameSession('local-abc', 'new title', { run });
  assert.deepEqual(calls[0], ['sessions', 'rename', 'local-abc', 'new title']);
  await renameSession('local-abc', 'new title', { profile: 'work', run });
  assert.deepEqual(calls[1], ['-p', 'work', 'sessions', 'rename', 'local-abc', 'new title']);
  await assert.rejects(() => renameSession('local-abc', '   ', { run }), HermesCliError);
  await assert.rejects(() => renameSession('', 'x', { run }), HermesCliError);
  assert.equal(calls.length, 2, 'the rejected blank inputs made no calls');
}

// ---------- listAllSessions: the cross-profile "all sessions" list ----------
{
  // default → the 5-column table, edith → the 4-column table, karen → a broken store.
  const outputs = (args) => {
    if (args[0] === 'profile') return PROFILE_LIST;
    const p = args.includes('-p') ? args[args.indexOf('-p') + 1] : null;
    if (p === 'edith') return SESSIONS;
    if (p === 'default') return SESSIONS_5COL;
    if (p === 'karen') throw new HermesCliError('hermes_failed', 'karen store unreadable');
    return '';
  };
  const { run } = fakeRun(outputs);
  const all = await listAllSessions({ limit: 20, run });
  assert.deepEqual(all.warnings, ['karen'], 'a broken profile is reported, not thrown');
  assert.equal(all.sessions.length, 3);
  assert.deepEqual(
    all.sessions.map((s) => s.id),
    [
      'local-a2b2f3392776a642df0074fb991033eb911167', // just now
      'local-2bb446b29274546467', // 17h ago
      'local-a2f73e05365332009adbaaaa3734d49ca58970', // 22h ago
    ],
    'merged newest-first across profiles',
  );
  assert.equal(all.sessions[0].profile, 'edith', 'rows carry their profile name');
  assert.equal(all.sessions[1].source, 'cron', 'the 5-column shape keeps its source');
}
{
  // The same id in two stores keeps one row: the first profile wins.
  const TWO = [
    ' Profile          Model    Gateway    Alias    Distribution',
    ' ───────────    ─────────    ─────────    ─────────    ────────────',
    '  alpha           m1         running    —        —',
    ' ◆beta            m2         running    —        —',
  ].join('\n');
  const SAME = [
    'Title    Workspace    Last Active    ID',
    '────────────────────────────────────────────',
    'Twin     —            just now       local-dup',
  ].join('\n');
  const all = await listAllSessions({
    run: async (args) => (args[0] === 'profile' ? TWO : SAME),
  });
  assert.equal(all.sessions.length, 1, 'duplicate ids collapse');
  assert.equal(all.sessions[0].profile, 'alpha');
}

// ---------- exportSessionAnywhere: find the session in whichever profile holds it ----------
{
  // Fast path: the default-profile export succeeds, nothing else is called.
  const { calls, run } = fakeRun(EXPORT_LINE);
  const got = await exportSessionAnywhere('local-abc', { run });
  assert.equal(got.session.id, 'local-abc');
  assert.equal(calls.length, 1, 'a hit on the fast path searches nothing');
}
{
  // The id lives in karen: the default export fails, the scan finds it, the re-export succeeds.
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === 'profile') return PROFILE_LIST;
    const p = args.includes('-p') ? args[args.indexOf('-p') + 1] : null;
    if (args.includes('export')) {
      if (p === 'karen') return EXPORT_LINE;
      throw new HermesCliError('hermes_failed', 'session not found');
    }
    if (p === 'karen')
      return [
        'Title    Workspace    Last Active    ID',
        '──────────────────────────────────────',
        'A session    —    1h ago    local-abc',
      ].join('\n');
    return '';
  };
  const got = await exportSessionAnywhere('local-abc', { run });
  assert.equal(got.session.id, 'local-abc');
  const lastExport = calls.filter((c) => c.includes('export')).pop();
  assert.deepEqual(
    lastExport.slice(0, 3),
    ['-p', 'karen', 'sessions'],
    'the re-export names the profile that holds the session',
  );
}
{
  // An explicit profile failure is rethrown as-is: it never silently searches elsewhere.
  const run = async () => {
    throw new HermesCliError('hermes_failed', 'nope');
  };
  await assert.rejects(
    exportSessionAnywhere('local-x', { profile: 'karen', run }),
    /nope/,
    'explicit profile choices do not trigger a search',
  );
}
{
  // Found nowhere: the first error surfaces.
  const run = async (args) => {
    if (args[0] === 'profile') return PROFILE_LIST;
    if (args.includes('export')) throw new HermesCliError('hermes_failed', 'session not found');
    return '';
  };
  await assert.rejects(exportSessionAnywhere('local-x', { run }), /session not found/);
}

// ---------- deleteSessionAnywhere: verify the delete landed, then scan for the id ----------
{
  // Fast path: the active profile holds it — one delete call, nothing else is searched.
  const { calls, run } = fakeRun("Deleted session 'local-abc'.");
  const got = await deleteSessionAnywhere('local-abc', { run });
  assert.equal(got.profile, null, 'a delete on the active profile reports no named profile');
  assert.equal(calls.length, 1, 'a hit on the fast path scans nothing');
}
{
  // A named profile that holds it: the hint pins the first attempt and is reported back.
  const { calls, run } = fakeRun("Deleted session 'local-abc'.");
  const got = await deleteSessionAnywhere('local-abc', { profile: 'karen', run });
  assert.equal(got.profile, 'karen');
  assert.deepEqual(calls[0].slice(0, 2), ['-p', 'karen'], 'the hint pins the first attempt');
  assert.equal(calls.length, 1, 'a hit on the named profile scans nothing');
}
{
  // The id lives in karen: the active-profile delete prints "No session" but exits 0, so the old
  // deleteSession reported success while the session survived. The scan finds it and re-deletes.
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === 'profile') return PROFILE_LIST;
    const p = args.includes('-p') ? args[args.indexOf('-p') + 1] : null;
    if (args.includes('delete'))
      return p === 'karen'
        ? "Deleted session 'local-abc'."
        : "No session 'local-abc'. Run: hermes sessions list to find the id.";
    if (p === 'karen')
      return [
        'Title    Workspace    Last Active    ID',
        '──────────────────────────────────────',
        'A session    —    1h ago    local-abc',
      ].join('\n');
    return '';
  };
  const got = await deleteSessionAnywhere('local-abc', { run });
  assert.equal(got.profile, 'karen', 'the scan finds the session in karen');
  const lastDel = calls.filter((c) => c.includes('delete')).pop();
  assert.deepEqual(
    lastDel.slice(0, 3),
    ['-p', 'karen', 'sessions'],
    'the re-delete names the profile that holds the session',
  );
}
{
  // Found nowhere: every profile prints "No session" and the scan comes up empty — a typed
  // not_found, never a silent success.
  const run = async (args) => {
    if (args[0] === 'profile') return PROFILE_LIST;
    if (args.includes('delete'))
      return "No session 'local-x'. Run: hermes sessions list to find the id.";
    return '';
  };
  await assert.rejects(
    () => deleteSessionAnywhere('local-x', { run }),
    (error) => error instanceof HermesCliError && error.code === 'not_found',
    'a session in no profile is a not_found error, never a silent success',
  );
}
{
  // A blank id never spawns the CLI.
  const { calls, run } = fakeRun('');
  await assert.rejects(
    () => deleteSessionAnywhere('  ', { run }),
    (error) => error instanceof HermesCliError,
    'a blank id is rejected before any call',
  );
  assert.equal(calls.length, 0, 'the rejected blank id made no call');
}

// ---------- chatSend: the write path ----------
{
  // A new conversation: no --resume, a cli source so it shows up in sessions list, guardrails on,
  // and the user's text travels on stdin — never in the args.
  const seen = [];
  const run = async (args, opts) => {
    seen.push({ args, opts });
    return 'pong\n\nsession_id: local-new\n';
  };
  const got = await chatSend({ profile: 'edith', text: 'hello "quoted" $text', run });
  assert.deepEqual(got, { reply: 'pong', sessionId: 'local-new' });
  assert.deepEqual(seen[0].args, [
    '-p',
    'edith',
    'chat',
    '-Q',
    '--format',
    'text',
    '--query-file',
    '-',
    '--source',
    'cli',
    '--max-turns',
    '20',
  ]);
  assert.equal(seen[0].opts.input, 'hello "quoted" $text', 'the text rides on stdin');
  assert.equal(
    seen[0].opts.timeout,
    360_000,
    'the process timeout is the run budget plus a margin',
  );
  assert.equal(seen[0].opts.mergeStderr, true, 'the session_id marker rides on stderr');
  assert.ok(
    !seen[0].args.includes('hello "quoted" $text'),
    'no user text ever reaches the argument list',
  );
}
{
  // Phone mode: the instruction prefix rides on stdin ahead of the text; the CLI shape is
  // unchanged and user text still never reaches argv.
  const seen = [];
  const run = async (args, opts) => {
    seen.push({ args, opts });
    return 'pong\n\nsession_id: local-new\n';
  };
  await chatSend({ profile: 'edith', text: 'run 21*2', execMode: 'phone', run });
  assert.equal(
    seen[0].opts.input,
    `${PHONE_EXEC_INSTRUCTION}\n\nrun 21*2`,
    'the instruction rides on stdin ahead of the text',
  );
  assert.deepEqual(
    seen[0].args,
    [
      '-p',
      'edith',
      'chat',
      '-Q',
      '--format',
      'text',
      '--query-file',
      '-',
      '--source',
      'cli',
      '--max-turns',
      '20',
    ],
    'phone mode does not change the CLI shape',
  );
  assert.ok(!seen[0].args.includes('run 21*2'), 'user text still never reaches the argument list');
  assert.ok(
    PHONE_EXEC_INSTRUCTION.includes('phone-run'),
    'the instruction names the marker the consoles parse',
  );
}
{
  // Continuing a session: --resume replaces --source, and the creation-only --max-turns is
  // omitted (the gateway rejects creation overrides on resume).
  const seen = [];
  const run = async (args) => {
    seen.push(args);
    return 'pong\n\nsession_id: local-x\n';
  };
  await chatSend({ sessionId: 'local-x', text: 'again', runBudget: 60, maxTurns: 5, run });
  assert.ok(seen[0].includes('--resume') && seen[0].includes('local-x'));
  assert.ok(!seen[0].includes('--source'), 'a resumed run does not restamp the source');
  assert.ok(!seen[0].includes('--max-turns'), 'resume omits the creation-only --max-turns');
}
{
  // A failing CLI run rejects with the typed error like every other call.
  const run = async () => {
    throw new HermesCliError('hermes_timeout', 'chat timed out');
  };
  await assert.rejects(chatSend({ text: 'hi', run }), /chat timed out/);
}
{
  // Real spawn: runHermes must feed `input` to the child's stdin and close it.
  // execFile has no `input` option — a `--query-file -` reader would hang
  // forever on stdin that is never closed, so this pins the real path.
  const echoStdin = await runHermes(
    [
      '-e',
      'let d="";process.stdin.on("data",(c)=>d+=c);process.stdin.on("end",()=>process.stdout.write(d))',
    ],
    { bin: process.execPath, input: 'hello stdin' },
  );
  assert.equal(echoStdin, 'hello stdin');
}
{
  // Real spawn: mergeStderr appends the child's stderr — the chat path needs it
  // because a successful quiet run prints the session_id marker there.
  const script = ['-e', 'process.stdout.write("out");process.stderr.write("err")'];
  const both = await runHermes(script, { bin: process.execPath, mergeStderr: true });
  assert.equal(both, 'outerr');
  const plain = await runHermes(script, { bin: process.execPath });
  assert.equal(plain, 'out', 'without mergeStderr only stdout resolves');
}
{
  const { calls, run } = fakeRun(CRON_LIST);
  await listCron({ profile: 'joseph', run });
  assert.deepEqual(calls[0], ['-p', 'joseph', 'cron', 'list', '--all']);
  await listCron({ profile: 'joseph', all: false, run });
  assert.deepEqual(calls[1], ['-p', 'joseph', 'cron', 'list'], 'all=false drops --all');
}
{
  const { calls, run } = fakeRun('');
  await cronRuns('07405a338531', { profile: 'joseph', run });
  assert.deepEqual(calls[0], ['-p', 'joseph', 'cron', 'runs', '07405a338531']);
}
{
  const { calls, run } = fakeRun('');
  await cronStatus({ run });
  assert.deepEqual(calls[0], ['cron', 'status'], 'no -p when no profile is named');
}

// ---------- presence and the missing-binary path ----------
{
  const found = await hermesPresence({ run: async () => 'Hermes Agent v0.23.0 · stable' });
  assert.deepEqual(found, { found: true, version: '0.23.0' });
}
{
  const missing = await hermesPresence({
    run: async () => {
      throw new HermesCliError('hermes_missing', 'nope');
    },
  });
  assert.deepEqual(missing, { found: false, version: null, code: 'hermes_missing' });
}
await assert.rejects(
  runHermes(['--version'], { bin: path.join(os.tmpdir(), 'definitely-not-a-hermes-binary.xyz') }),
  (error) => error instanceof HermesCliError && error.code === 'hermes_missing',
  'a spawn ENOENT becomes hermes_missing',
);

console.log('hermes tests: passed');
