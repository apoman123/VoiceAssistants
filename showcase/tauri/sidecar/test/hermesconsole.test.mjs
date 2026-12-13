// The panel console protocol: hermes_console messages map onto hermes.mjs calls (with -p profile
// forwarding), answers come back as panel envelopes carrying an echo, and CLI failures become typed
// error states instead of throws. Fixtures mirror the shapes test/hermes.test.mjs pins. Run: npm test
import assert from 'node:assert/strict';
import { HermesCliError, PHONE_EXEC_INSTRUCTION } from '../hermes.mjs';
import { handleHermesConsole } from '../hermesconsole.mjs';
import { createPhoneExecQueue } from '../phoneexec.mjs';

// ---------- fixtures ----------
const PROFILE_LIST = [
  ' Profile          Model                        Gateway      Alias        Distribution',
  ' ───────────────    ───────────────────────────    ───────────    ───────────    ────────────────────',
  '  default         orcarouter/Qwen3.8-27B-Unc   running      —            —',
  ' ◆edith           Qwen4-35B-A3B                running      edith        —',
].join('\n');
const SESSIONS = [
  'Title                        Workspace          Last Active   ID',
  '────────────────────────────────────────────────────────────────────────────',
  'Fixture session              —                  5m ago        local-abc',
].join('\n');
const EXPORT_LINE = JSON.stringify({
  id: 'local-abc',
  title: 'Fixture session',
  source: 'local',
  profile_name: 'edith',
  message_count: 2,
  messages: [
    { role: 'user', content: 'hello', timestamp: '2026-12-01T00:00:01' },
    { role: 'assistant', content: [{ text: 'part one ' }, { text: 'part two' }] },
  ],
});
const CRON_LIST = [
  '┌─────────────────────────────────────────────────────────────────────────┐',
  '│                        Scheduled Jobs (profile: joseph)                 │',
  '└─────────────────────────────────────────────────────────────────────────┘',
  '',
  '  07405a338531 [active]',
  '    Name:      Fixture job',
  '    Schedule:  0 9 * * *',
  '    Last run:  2026-12-12T09:00:00+08:00  ok',
].join('\n');
const RUNS = [
  '4642de9e518c4852b0d1c03a07a8321c  failed     job=07405a338531  source=builtin  2026-12-12T09:00:00+08:00',
  '    interrupted',
].join('\n');
const STATUS = [
  '  Scheduler host: the host gateway (PID 18520) serving profiles default, edith',
  '✓ Gateway is running — cron jobs will fire automatically',
  '  PID: 18520',
  '  Ticker heartbeat: 19s ago',
  '  No active jobs',
].join('\n');
const CHAT_OUT = 'pong\n\nsession_id: local-abc\n';

/** A fixture runner: records args, answers from the fixtures, or fails on a marked command. */
const makeRun = (calls, fail) => async (args) => {
  calls.push(args);
  const key = args.join(' ');
  if (fail && key.includes(fail)) throw new HermesCliError('hermes_failed', `CLI failed on ${key}`);
  if (key === '--version') return 'Hermes Agent v0.23.0 · stable';
  if (args.includes('profile') && args.includes('list')) return PROFILE_LIST;
  if (args.includes('sessions') && args.includes('list')) return SESSIONS;
  if (args.includes('sessions') && args.includes('export')) return EXPORT_LINE;
  if (args.includes('cron') && args.includes('list')) return CRON_LIST;
  if (args.includes('cron') && args.includes('runs')) return RUNS;
  if (args.includes('cron') && args.includes('status')) return STATUS;
  if (args.includes('chat')) return CHAT_OUT;
  throw new HermesCliError('hermes_failed', `unexpected hermes command: ${key}`);
};

/** One request as { msg, opts }; the handler never throws, so every answer is an envelope. */
const ask = async (msg, calls, fail) =>
  handleHermesConsole(msg, { hermes: { env: {}, run: makeRun(calls, fail) } });

// ---------- profiles ----------
{
  const calls = [];
  const res = await ask({ view: 'profiles' }, calls);
  assert.equal(res.type, 'panel');
  assert.equal(res.msg.kind, 'hermes');
  assert.equal(res.msg.view, 'profiles');
  assert.deepEqual(res.msg.echo, {});
  assert.equal(res.msg.profiles.length, 2);
  assert.equal(res.msg.profiles[1].name, 'edith');
  assert.equal(res.msg.profiles[1].current, true);
  assert.deepEqual(calls[0], ['profile', 'list']);
}

// ---------- sessions: the default view aggregates every profile ----------
{
  const calls = [];
  const res = await ask({ view: 'sessions' }, calls);
  assert.equal(res.msg.sessions[0].id, 'local-abc');
  assert.equal(res.msg.sessions.length, 1, 'the same fixture id in both stores dedupes to one row');
  assert.equal(res.msg.sessions[0].profile, 'default', 'rows carry their profile name');
  assert.deepEqual(res.msg.warnings, [], 'no profile failed to list');
  assert.equal(res.msg.limit, 20, 'the default limit rides along');
  assert.deepEqual(calls[0], ['profile', 'list'], 'aggregation starts from the profile list');
  assert.ok(
    calls.some((c) => c[0] === '-p' && c[1] === 'default' && c.includes('sessions')),
    'every profile is queried with -p',
  );
}
{
  const calls = [];
  const res = await ask({ view: 'sessions', profile: 'joseph', limit: 5 }, calls);
  assert.deepEqual(calls[0], ['-p', 'joseph', 'sessions', 'list', '--limit', '5']);
  assert.deepEqual(res.msg.echo, { profile: 'joseph', limit: 5 });
}
{
  // A profile whose store is unreadable lands in warnings instead of failing the whole list.
  const res = await handleHermesConsole(
    { view: 'sessions' },
    {
      hermes: {
        env: {},
        run: async (args) => {
          const key = args.join(' ');
          if (args.includes('profile') && args.includes('list'))
            return `${PROFILE_LIST}\n  karen           m3         stopped      —            —`;
          if (args.includes('sessions') && args.includes('list')) {
            if (key.includes('karen'))
              throw new HermesCliError('hermes_failed', 'karen unreadable');
            return SESSIONS;
          }
          throw new HermesCliError('hermes_failed', `unexpected hermes command: ${key}`);
        },
      },
    },
  );
  assert.deepEqual(res.msg.warnings, ['karen'], 'the broken profile is named, not thrown');
  assert.equal(res.msg.sessions.length, 1, 'the readable profiles still answer');
}

// ---------- session transcript ----------
{
  const calls = [];
  const res = await ask({ view: 'session', sessionId: 'local-abc' }, calls);
  assert.equal(res.msg.session.id, 'local-abc');
  assert.equal(res.msg.messages.length, 2);
  assert.equal(res.msg.messages[1].text, 'part one part two');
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
  const calls = [];
  await ask({ view: 'session', sessionId: 'local-abc', profile: 'joseph' }, calls);
  assert.deepEqual(calls[0].slice(0, 2), ['-p', 'joseph']);
}
{
  // The export fails in every store the id could live in: a typed error, never a throw.
  const res = await ask({ view: 'session', sessionId: 'local-abc' }, [], 'sessions export');
  assert.equal(res.msg.error.code, 'hermes_failed');
}
{
  const calls = [];
  const res = await ask({ view: 'session' }, calls);
  assert.equal(res.msg.error.code, 'bad_request');
}

// ---------- cron ----------
{
  const calls = [];
  const res = await ask({ view: 'cron', profile: 'joseph' }, calls);
  assert.equal(res.msg.cron.profile, 'joseph');
  assert.equal(res.msg.cron.jobs[0].name, 'Fixture job');
  assert.deepEqual(calls[0], ['-p', 'joseph', 'cron', 'list', '--all']);
}
{
  const calls = [];
  const res = await ask({ view: 'cronJob', jobId: '07405a338531', profile: 'joseph' }, calls);
  assert.equal(res.msg.job.id, '07405a338531');
  assert.equal(res.msg.runs[0].status, 'failed');
  assert.equal(res.msg.runs[0].detail, 'interrupted');
}
{
  const calls = [];
  const res = await ask({ view: 'cronJob', jobId: 'deadbeef00' }, calls);
  assert.equal(res.msg.job, null, 'an unknown job reads as null, not an error');
  assert.deepEqual(res.msg.runs, []);
}
{
  const calls = [];
  const res = await ask({ view: 'cronJob' }, calls);
  assert.equal(res.msg.error.code, 'bad_request');
}

// ---------- chatSend: the console's write path ----------
{
  const calls = [];
  const res = await ask({ view: 'chatSend', text: 'hello', profile: 'edith' }, calls);
  assert.equal(res.msg.view, 'chatSend');
  assert.equal(res.msg.reply, 'pong');
  assert.equal(res.msg.sessionId, 'local-abc');
  assert.deepEqual(res.msg.echo, { profile: 'edith' });
  assert.deepEqual(
    calls[0].slice(0, 3),
    ['-p', 'edith', 'chat'],
    'the profile is forwarded and the chat subcommand runs',
  );
  assert.ok(!calls[0].includes('hello'), 'the user text never reaches the argument list');
}
{
  // A session id continues the conversation instead of starting a new one.
  const calls = [];
  const res = await ask({ view: 'chatSend', text: 'again', sessionId: 'local-x' }, calls);
  assert.ok(calls[0].includes('--resume') && calls[0].includes('local-x'));
  assert.deepEqual(res.msg.echo, { sessionId: 'local-x' });
}
{
  // Empty or missing text is a bad request: no CLI run at all.
  const calls = [];
  const res = await ask({ view: 'chatSend', text: '   ' }, calls);
  assert.equal(res.msg.error.code, 'bad_request');
  assert.equal(calls.length, 0);
}
{
  // A failing chat run becomes a typed error state, never a protocol throw.
  const res = await ask({ view: 'chatSend', text: 'hi' }, [], 'chat ');
  assert.equal(res.msg.error.code, 'hermes_failed');
}

// ---------- status is the default view ----------
{
  const calls = [];
  const res = await ask({ view: 'nonsense' }, calls);
  assert.equal(res.msg.view, 'status');
  assert.deepEqual(res.msg.presence, { found: true, version: '0.23.0' });
  assert.equal(res.msg.status.gatewayRunning, true);
  assert.equal(res.msg.status.pid, 18520);
}

// ---------- failure shapes ----------
{
  const calls = [];
  const res = await ask({ view: 'profiles' }, calls, 'profile list');
  assert.equal(res.msg.error.code, 'hermes_failed');
  assert.match(res.msg.error.message, /CLI failed/);
}
{
  const res = await handleHermesConsole(
    { view: 'profiles' },
    {
      hermes: {
        env: {},
        run: async () => {
          throw new Error('not a HermesCliError');
        },
      },
    },
  );
  assert.equal(res.msg.error.code, 'internal');
}

// ---------- execJobEnqueue / execJobStatus: the pane's door into the phone relay ----------
{
  const phoneExec = createPhoneExecQueue();
  const enq = await handleHermesConsole(
    { view: 'execJobEnqueue', code: 'console.log(1+1)', jobId: 'j1' },
    { phoneExec },
  );
  assert.equal(enq.msg.view, 'execJobEnqueue');
  assert.ok(enq.msg.jobId, 'enqueue answers with a job id');
  assert.deepEqual(enq.msg.echo, { jobId: 'j1' });
  const st = await handleHermesConsole(
    { view: 'execJobStatus', jobId: enq.msg.jobId },
    {
      phoneExec,
    },
  );
  assert.equal(st.msg.state, 'pending', 'the queued job is pending until a phone claims it');
}
{
  // Validation rides at the queue's edge: empty code and a missing job id are typed errors.
  const phoneExec = createPhoneExecQueue();
  const bad = await handleHermesConsole({ view: 'execJobEnqueue', code: '  ' }, { phoneExec });
  assert.equal(bad.msg.error.code, 'bad_request');
  const noId = await handleHermesConsole({ view: 'execJobStatus' }, { phoneExec });
  assert.equal(noId.msg.error.code, 'bad_request');
}
{
  // A harness without the queue wired gets a typed internal error, never a protocol throw.
  const res = await handleHermesConsole({ view: 'execJobEnqueue', code: 'x' }, {});
  assert.equal(res.msg.error.code, 'internal');
}
{
  // execMode: 'phone' prepends the execution instruction on stdin; the default sends verbatim.
  const seen = [];
  const run = async (args, opts) => {
    seen.push(opts);
    return 'pong\n\nsession_id: local-abc\n';
  };
  await handleHermesConsole(
    { view: 'chatSend', text: 'run 2+2', execMode: 'phone' },
    { hermes: { env: {}, run } },
  );
  assert.equal(seen[0].input, `${PHONE_EXEC_INSTRUCTION}\n\nrun 2+2`);
  await handleHermesConsole({ view: 'chatSend', text: 'hi there' }, { hermes: { env: {}, run } });
  assert.equal(seen[1].input, 'hi there', 'desktop mode sends the text verbatim');
}
// ---------- speak / voiceListen: the console's voice bridges ----------
{
  const spoken = [];
  const res = await handleHermesConsole(
    { view: 'speak', text: 'Hello there.' },
    { speak: (text) => (spoken.push(text), { ok: true }) },
  );
  assert.equal(res.msg.view, 'speak');
  assert.equal(res.msg.spoken, true);
  assert.deepEqual(spoken, ['Hello there.']);
}
{
  // Voice off reads as a typed state; a missing bridge or text never throws into the protocol.
  const off = await handleHermesConsole(
    { view: 'speak', text: 'Hi' },
    { speak: () => ({ ok: false, reason: 'voice_off' }) },
  );
  assert.equal(off.msg.error.code, 'voice_off');
  const noText = await handleHermesConsole({ view: 'speak' }, { speak: () => ({ ok: true }) });
  assert.equal(noText.msg.error.code, 'bad_request');
  const noBridge = await handleHermesConsole({ view: 'speak', text: 'x' }, {});
  assert.equal(noBridge.msg.error.code, 'internal');
}
{
  let armed = 0;
  const res = await handleHermesConsole(
    { view: 'voiceListen' },
    { voiceListen: () => (armed++, { listening: true }) },
  );
  assert.equal(armed, 1);
  assert.equal(res.msg.listening, true);
  const none = await handleHermesConsole({ view: 'voiceListen' }, {});
  assert.equal(none.msg.error.code, 'internal');
  // A bridge that reports voice-off maps to the same typed error the speak bridge uses.
  const off = await handleHermesConsole(
    { view: 'voiceListen' },
    { voiceListen: () => ({ ok: false, reason: 'voice_off' }) },
  );
  assert.equal(off.msg.error.code, 'voice_off');
  const bad = await handleHermesConsole(
    { view: 'voiceListen' },
    { voiceListen: () => ({ ok: false, reason: 'other' }) },
  );
  assert.equal(bad.msg.error.code, 'voice_failed');
}

// ---------- git views: the workspace rides through as data or typed states ----------
{
  const git = {
    status: async () => ({ configured: true, branch: 'main', dirty: false, files: [] }),
    diff: async (o) => ({ configured: true, diff: 'd', staged: !!o?.staged }),
    commit: async (o) =>
      o.mode === 'auto' && !o.confirm
        ? { ok: false, code: 'needs_confirm', message: 'confirm?' }
        : { ok: true, output: 'committed' },
    push: async () => ({ ok: true, output: 'pushed' }),
    pr: async () => ({ ok: false, code: 'blocked', message: 'nope' }),
  };
  const st = await handleHermesConsole({ view: 'gitStatus' }, { git });
  assert.equal(st.msg.branch, 'main');
  const d = await handleHermesConsole({ view: 'gitDiff', staged: true }, { git });
  assert.equal(d.msg.staged, true);
  const asked = await handleHermesConsole(
    { view: 'gitCommit', message: 'm', mode: 'auto' },
    { git },
  );
  assert.equal(
    asked.msg.error.code,
    'needs_confirm',
    'the mode gate rides through as a typed state',
  );
  const done = await handleHermesConsole(
    { view: 'gitCommit', message: 'm', mode: 'full' },
    { git },
  );
  assert.equal(done.msg.output, 'committed');
  const pushed = await handleHermesConsole(
    { view: 'gitPush', mode: 'full', confirm: true },
    { git },
  );
  assert.equal(pushed.msg.output, 'pushed');
  const pr = await handleHermesConsole(
    { view: 'gitPr', title: 't', mode: 'full', confirm: true },
    { git },
  );
  assert.equal(pr.msg.error.code, 'blocked');
  const noGit = await handleHermesConsole({ view: 'gitStatus' }, {});
  assert.equal(noGit.msg.error.code, 'internal');
}
console.log('hermesconsole tests: passed');
