// The LAN server over real HTTP: every console route against a fixture hermes runner, the chat write route
// (POST /api/hermes/chat: validation, serialization, error mapping), the phone-exec job relay (enqueue /
// claim / result / status, single-consumer delivery, one queue behind two doors), pairing-token auth (enforced
// off loopback, exempt on it), static serving with the traversal guard, and the error shapes the mobile UI reads.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HermesCliError, PHONE_EXEC_INSTRUCTION } from '../hermes.mjs';
import { generateToken, startLanServer } from '../lan.mjs';
import { createPhoneExecQueue } from '../phoneexec.mjs';

// ---------- fixtures (the same shapes test/hermes.test.mjs pins) ----------
const PROFILES_OUT = [
  ' Profile          Model                        Gateway      Alias        Distribution',
  ' ───────────────    ───────────────────────────    ───────────    ───────────    ────────────────────',
  '  default         orcarouter/Qwen3.8-27B-Unc   running      —            —',
  ' ◆edith           Qwen4-35B-A3B                running      edith        —',
].join('\n');
const PROFILE_SHOW_OUT = [
  'Profile: edith',
  'Path:    C:\\Users\\someone\\AppData\\Local\\hermes\\profiles\\edith',
  'Model:   Qwen4-35B-A3B',
  'Gateway: running',
  'Skills:  1',
  '.env:    exists',
  'SOUL.md: missing',
].join('\n');
const SESSIONS_OUT = [
  'Title                        Workspace          Last Active   ID',
  '────────────────────────────────────────────────────────────────────────────',
  'Fixture session              —                  5m ago        local-abc',
  '  … more not shown (use --limit 5 to see more)',
].join('\n');
const EXPORT_OUT = JSON.stringify({
  id: 'local-abc',
  title: 'Fixture session',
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
  ],
});
const CRON_OUT = [
  '┌─────────────────────────────────────────────────────────────────────────┐',
  '│                        Scheduled Jobs (profile: joseph)                 │',
  '└─────────────────────────────────────────────────────────────────────────┘',
  '',
  '  07405a338531 [active]',
  '    Name:      Fixture job',
  '    Schedule:  0 9 * * *',
  '    Next run:  2026-12-13T09:00:00+08:00',
  '    Last run:  2026-12-12T09:00:00+08:00  ok',
  '    ⚠ Last failure at 2026-12-12T09:00:00+08:00: interrupted',
].join('\n');
const RUNS_OUT = [
  '4642de9e518c4852b0d1c03a07a8321c  failed     job=07405a338531  source=builtin  2026-12-12T09:00:00+08:00',
  '    interrupted',
].join('\n');
const CRON_STATUS_OUT = [
  '  Scheduler host: the host gateway (PID 18520) serving profiles default, edith',
  '✓ Gateway is running — cron jobs will fire automatically',
  '  PID: 18520',
  '  Ticker heartbeat: 19s ago',
  '',
  '  No active jobs',
].join('\n');
const CHAT_OUT = 'pong\n\nsession_id: local-abc\n';

/** A runner that records the args and answers from the fixtures; throws for unknown commands. */
const makeRun = (calls) => async (args) => {
  calls.push(args);
  const key = args.join(' ');
  if (key === '--version') return 'Hermes Agent v0.23.0 · stable 2026.6.5';
  if (key === 'profile list') return PROFILES_OUT;
  if (args[0] === 'profile' && args[1] === 'show') {
    if (args[2] === 'gone') {
      throw new HermesCliError('hermes_failed', `${args[2]} is not a profile`);
    }
    return PROFILE_SHOW_OUT;
  }
  if (args.includes('sessions') && args.includes('list')) return SESSIONS_OUT;
  if (args.includes('sessions') && args.includes('export')) return EXPORT_OUT;
  if (args.includes('sessions') && args.includes('delete')) return 'Deleted session.\n';
  if (args.includes('sessions') && args.includes('rename')) return 'Renamed session.\n';
  if (args.includes('list') && args.includes('cron')) return CRON_OUT;
  if (args.includes('runs') && args.includes('cron')) return RUNS_OUT;
  if (args.includes('status') && args.includes('cron')) return CRON_STATUS_OUT;
  if (args.includes('chat')) return CHAT_OUT;
  throw new HermesCliError('hermes_failed', `unexpected hermes command: ${key}`);
};

/** POST helper for the chat route: JSON body, manual redirects like the GET helper. */
const postChat = (port, body) =>
  request(port, '/api/hermes/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

// ---------- a temporary web root (the mobile UI stand-in) ----------
const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-test-'));
const webRoot = path.join(tmpParent, 'web');
fs.mkdirSync(webRoot);
fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>Mobile web UI</title>');
fs.writeFileSync(path.join(webRoot, 'app.js'), 'export const ok = true;\n');
fs.mkdirSync(path.join(webRoot, 'subdir'));
fs.writeFileSync(path.join(webRoot, 'subdir', 'inner.css'), 'body { margin: 0 }');
fs.writeFileSync(path.join(tmpParent, 'secret.txt'), 'must never be served');

/** GET/POST helper with manual redirects so the 302 can be inspected. */
const request = (port, pathname, init = {}) =>
  fetch(`http://127.0.0.1:${port}${pathname}`, { redirect: 'manual', ...init });

// ---------- token helper ----------
assert.match(generateToken(), /^[0-9a-f]{32}$/);

// ---------- server A: no token, loopback default ----------
const callsA = [];
const lanA = startLanServer({
  hermes: { env: {}, run: makeRun(callsA) },
  version: '9.9.9',
  webDir: webRoot,
});
await lanA.ready;
const portA = lanA.address().port;
assert.equal(typeof portA, 'number');

{
  const res = await request(portA, '/api/status');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.version, '9.9.9');
  assert.deepEqual(body.hermes, { found: true, version: '0.23.0' });
}
{
  const res = await request(portA, '/api/hermes/profiles');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.profiles.length, 2);
  assert.equal(body.profiles[0].name, 'default');
  assert.equal(body.profiles[1].name, 'edith');
  assert.equal(body.profiles[1].current, true);
}
{
  const res = await request(portA, '/api/hermes/profiles/edith');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.profile.name, 'edith');
  assert.equal(body.profile.model, 'Qwen4-35B-A3B');
  assert.equal(body.profile.skills, 1);
}
{
  const res = await request(portA, '/api/hermes/profiles/gone');
  const body = await res.json();
  assert.equal(res.status, 502);
  assert.equal(body.error.code, 'hermes_failed');
}
{
  // No ?profile=: every profile's store is queried, deduped and merged newest-first.
  const res = await request(portA, '/api/hermes/sessions?limit=5');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.sessions.length, 1, 'the same fixture id in both stores dedupes to one row');
  assert.equal(body.sessions[0].title, 'Fixture session');
  assert.equal(body.sessions[0].id, 'local-abc');
  assert.equal(body.sessions[0].lastActive, '5m ago');
  assert.equal(body.sessions[0].profile, 'default', 'rows carry their profile name');
  assert.deepEqual(body.warnings, [], 'no profile failed to list');
  assert.ok(
    callsA.some((args) => args.includes('--limit') && args.includes('5')),
    'limit forwarded to the CLI',
  );
  assert.ok(
    callsA.some((args) => args[0] === '-p' && args[1] === 'default' && args.includes('sessions')),
    'aggregation queries every profile with -p',
  );
}
{
  // ?profile= pins a single store: no aggregation, rows are that profile's list only.
  const res = await request(portA, '/api/hermes/sessions?profile=edith&limit=5');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.sessions.length, 1);
  assert.equal(body.sessions[0].id, 'local-abc');
  assert.equal(body.sessions[0].profile, undefined, 'a pinned store does not tag rows');
  assert.ok(
    callsA.some((args) => args[0] === '-p' && args[1] === 'edith' && args.includes('sessions')),
    'the pinned profile is forwarded with -p',
  );
}
{
  const res = await request(portA, '/api/hermes/sessions/local-abc');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.session.id, 'local-abc');
  assert.equal(body.session.profile, 'edith');
  assert.equal(body.messages.length, 2);
  assert.deepEqual(body.messages[0], { role: 'user', text: 'hello', at: '2026-12-01T00:00:01' });
  assert.equal(body.messages[1].text, 'part one part two', 'content parts join');
}
{
  // ?profile= on the detail route pins the store the export runs against.
  const res = await request(portA, '/api/hermes/sessions/local-abc?profile=edith');
  assert.equal(res.status, 200);
  assert.ok(
    callsA.some(
      (args) => args[0] === '-p' && args[1] === 'edith' && args.includes('export'),
      'the pinned profile is forwarded to sessions export',
    ),
  );
}
// ---------- session delete / rename writes ----------
const postSession = (port, pathname, body) =>
  request(port, pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
{
  // Delete with a profile: -p prefix, --yes so the CLI never blocks on a prompt.
  const res = await postSession(portA, '/api/hermes/sessions/local-abc/delete', {
    profile: 'work',
  });
  const body = await res.json();
  assert.equal(res.status, 200, 'the route is allowlisted: POST must not 405');
  assert.deepEqual(body, { ok: true });
  assert.ok(
    callsA.some(
      (args) => args.join(' ') === '-p work sessions delete local-abc --yes',
      'delete runs with the profile prefix and --yes',
    ),
  );
}
{
  // Delete without a profile: no -p prefix.
  const res = await postSession(portA, '/api/hermes/sessions/local-abc/delete', {});
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.ok(
    callsA.some((args) => args.join(' ') === 'sessions delete local-abc --yes'),
    'delete without a profile omits -p',
  );
}
{
  // Rename: the title travels as one argv element, profile prefix when named.
  const res = await postSession(portA, '/api/hermes/sessions/local-abc/rename', {
    title: '  new title  ',
    profile: 'work',
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.title, 'new title', 'the answer carries the trimmed title');
  assert.ok(
    callsA.some(
      (args) => args.join(' ') === '-p work sessions rename local-abc new title',
      'rename trims the title and forwards the profile',
    ),
  );
}
{
  // Validation at the edge: a blank title, a blank id, and oversized inputs are 400s.
  let res = await postSession(portA, '/api/hermes/sessions/local-abc/rename', { title: '   ' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
  res = await postSession(portA, '/api/hermes/sessions/local-abc/rename', {});
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
  res = await postSession(portA, '/api/hermes/sessions//rename', { title: 'x' });
  assert.equal(res.status, 400, 'a blank id is a 400, not a 404');
  res = await postSession(portA, '/api/hermes/sessions//delete', {});
  assert.equal(res.status, 400);
  res = await postSession(portA, `/api/hermes/sessions/${'x'.repeat(201)}/delete`, {});
  assert.equal(res.status, 400, 'an oversized id is rejected before spawning');
  res = await postSession(portA, '/api/hermes/sessions/local-abc/rename', {
    title: 'x'.repeat(201),
  });
  assert.equal(res.status, 400, 'an oversized title is rejected before spawning');
}
{
  // Method discipline: GET on either write path is a 405 (the allowlist admits POST only).
  let res = await request(portA, '/api/hermes/sessions/local-abc/delete');
  assert.equal(res.status, 405);
  res = await request(portA, '/api/hermes/sessions/local-abc/rename');
  assert.equal(res.status, 405);
}
{
  // A CLI failure on delete maps to 502 with its code, like every other hermes route.
  const failing = startLanServer({
    hermes: {
      env: {},
      run: async () => {
        throw new HermesCliError('hermes_failed', 'session not found');
      },
    },
  });
  await failing.ready;
  const res = await postSession(failing.address().port, '/api/hermes/sessions/nope/delete', {});
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error.code, 'hermes_failed');
  await failing.close();
}
{
  const res = await request(portA, '/api/hermes/cron?profile=joseph');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.profile, 'joseph');
  assert.equal(body.jobs[0].id, '07405a338531');
  assert.equal(body.jobs[0].name, 'Fixture job');
  assert.deepEqual(body.jobs[0].lastRun, {
    at: '2026-12-12T09:00:00+08:00',
    status: 'ok',
  });
  assert.equal(body.jobs[0].warnings.length, 1);
  assert.ok(
    callsA.some((args) => args[0] === '-p' && args[1] === 'joseph'),
    'profile forwarded to the CLI',
  );
}
{
  const res = await request(portA, '/api/hermes/cron/07405a338531?profile=joseph');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.job.id, '07405a338531');
  assert.equal(body.runs.length, 1);
  assert.equal(body.runs[0].status, 'failed');
  assert.equal(body.runs[0].detail, 'interrupted');
}
{
  const res = await request(portA, '/api/hermes/status');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.gatewayRunning, true);
  assert.equal(body.pid, 18520);
  assert.equal(body.heartbeat, '19s ago');
  assert.equal(body.hosts, 'default, edith');
  assert.equal(body.noActiveJobs, true);
}
{
  const res = await request(portA, '/api/nope');
  const body = await res.json();
  assert.equal(res.status, 404);
  assert.equal(body.error.code, 'not_found');
}
{
  const res = await request(portA, '/api/status', { method: 'POST' });
  assert.equal(res.status, 405);
}

// ---------- chat route on server A: the write path ----------
{
  const res = await postChat(portA, { text: 'hello agent', profile: 'edith' });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.reply, 'pong');
  assert.equal(body.sessionId, 'local-abc');
  assert.ok(
    callsA.some((args) => args[0] === '-p' && args[1] === 'edith' && args.includes('chat')),
    'the chat run names the profile',
  );
}
{
  // A session id continues the conversation instead of starting a new one.
  const res = await postChat(portA, { text: 'again', sessionId: 'local-x' });
  assert.equal(res.status, 200);
  assert.ok(
    callsA.some((args) => args.includes('--resume') && args.includes('local-x')),
    'the session id reaches the CLI as --resume',
  );
}
{
  const res = await postChat(portA, { text: '   ' });
  const body = await res.json();
  assert.equal(res.status, 400);
  assert.equal(body.error.code, 'bad_request');
}
{
  const res = await postChat(portA, 'not json');
  const body = await res.json();
  assert.equal(res.status, 400);
  assert.equal(body.error.code, 'bad_request');
}
{
  // Chat is the only write route: GET on it is a method error, and so is POST elsewhere.
  const res = await request(portA, '/api/hermes/chat');
  assert.equal(res.status, 405);
}
{
  // A body over the cap is drained (not buffered) and answered with 413.
  const res = await postChat(portA, { text: 'x'.repeat(70 * 1024) });
  const body = await res.json();
  assert.equal(res.status, 413);
  assert.equal(body.error.code, 'payload_too_large');
}

// ---------- exec-jobs relay on server A: enqueue / claim / result / status ----------
const postExec = (port, pathname, body, raw) =>
  request(port, pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ?? JSON.stringify(body),
  });
{
  const res = await postExec(portA, '/api/hermes/exec-jobs', {
    code: 'console.log(42)',
    source: 'pane',
  });
  const { jobId } = await res.json();
  assert.equal(res.status, 200);
  assert.ok(jobId, 'enqueue answers with a job id');
  const claim = await (await postExec(portA, '/api/hermes/exec-jobs/claim', {})).json();
  const job = claim.jobs.find((j) => j.jobId === jobId);
  assert.ok(job, 'the pane-enqueued job is claimable by a phone');
  assert.equal(job.code, 'console.log(42)');
  assert.equal(job.source, 'pane');
  const claim2 = await (await postExec(portA, '/api/hermes/exec-jobs/claim', {})).json();
  assert.ok(
    !claim2.jobs.some((j) => j.jobId === jobId),
    'claiming is single-consumer: the job is delivered exactly once',
  );
  const result = await postExec(portA, `/api/hermes/exec-jobs/${jobId}/result`, {
    ok: true,
    stdout: '42\n',
    durationMs: 3,
  });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).state, 'done');
  const st = await (await request(portA, `/api/hermes/exec-jobs/${jobId}`)).json();
  assert.equal(st.state, 'done');
  assert.equal(st.result.stdout, '42\n');
  assert.equal(st.result.ok, true);
  assert.equal(st.result.durationMs, 3);
}
{
  // Validation at the edge: empty code, a non-JSON body, and code over the queue cap.
  let res = await postExec(portA, '/api/hermes/exec-jobs', { code: '   ' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
  res = await postExec(portA, '/api/hermes/exec-jobs', null, 'not json');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'bad_request');
  res = await postExec(portA, '/api/hermes/exec-jobs', { code: 'x'.repeat(40 * 1024) });
  assert.equal(res.status, 413, 'code over the queue cap is answered like an oversized body');
  assert.equal((await res.json()).error.code, 'payload_too_large');
}
{
  // Method discipline: the enqueue path is POST-only, a result is POST-only, and an unknown id
  // reads as 404 on the status route.
  let res = await request(portA, '/api/hermes/exec-jobs');
  assert.equal(res.status, 404, 'GET on the enqueue path falls through to the API 404');
  res = await request(portA, '/api/hermes/exec-jobs/nope/result');
  assert.equal(res.status, 405, 'GET on the result path is a method error');
  res = await request(portA, '/api/hermes/exec-jobs/unknown-id', { method: 'POST' });
  assert.equal(res.status, 405, 'POST on the status path is not a write route');
  res = await request(portA, '/api/hermes/exec-jobs/unknown-id');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'not_found');
}
{
  // A result for a job that was never claimed is a state conflict, not a queue error.
  const { jobId } = await (
    await postExec(portA, '/api/hermes/exec-jobs', { code: 'unclaimed()' })
  ).json();
  const res = await postExec(portA, `/api/hermes/exec-jobs/${jobId}/result`, { ok: true });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, 'bad_state');
}
{
  const res = await request(portA, '/');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/m/');
}
{
  const res = await request(portA, '/m/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(await res.text(), /Mobile web UI/);
}
{
  const res = await request(portA, '/m/app.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/javascript/);
}
{
  const res = await request(portA, '/m/subdir/inner.css');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/css/);
}
{
  const res = await request(portA, '/m/nope.js');
  assert.equal(res.status, 404);
}
{
  // Encoded traversal must not escape the web root (the secret lives one level above it).
  const res = await request(portA, '/m/%2e%2e%2fsecret.txt');
  assert.equal(res.status, 404);
}
{
  const res = await request(portA, '/xyz');
  assert.equal(res.status, 404);
}
await lanA.close();

// ---------- server A2: a token, but loopback is exempt ----------
const callsA2 = [];
const lanA2 = startLanServer({
  token: 'tok-loop',
  hermes: { env: {}, run: makeRun(callsA2) },
  webDir: webRoot,
});
await lanA2.ready;
{
  const res = await request(lanA2.address().port, '/api/hermes/profiles');
  assert.equal(res.status, 200, 'loopback never needs the pairing token');
}
await lanA2.close();

// ---------- server B: off loopback, the token is required ----------
const callsB = [];
const lanB = startLanServer({
  token: 'tok123',
  hermes: { env: {}, run: makeRun(callsB) },
  webDir: webRoot,
  isLoopback: () => false,
});
await lanB.ready;
const portB = lanB.address().port;
{
  const res = await request(portB, '/api/hermes/profiles');
  const body = await res.json();
  assert.equal(res.status, 401);
  assert.equal(body.error.code, 'unauthorized');
}
{
  const res = await request(portB, '/api/hermes/profiles', {
    headers: { authorization: 'Bearer nope' },
  });
  assert.equal(res.status, 401);
}
{
  const res = await request(portB, '/api/hermes/profiles', {
    headers: { authorization: 'Bearer tok123' },
  });
  assert.equal(res.status, 200);
}
{
  // The chat route is behind the same pairing token as every other API route.
  const res = await postChat(portB, { text: 'hi' });
  const body = await res.json();
  assert.equal(res.status, 401);
  assert.equal(body.error.code, 'unauthorized');
}
{
  // The exec relay is behind the same token: enqueuing off loopback without it is rejected.
  const res = await request(portB, '/api/hermes/exec-jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: '1+1' }),
  });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error.code, 'unauthorized');
}
await lanB.close();

// ---------- server C: the detail route searches other profiles for the id ----------
const callsC = [];
const lanC = startLanServer({
  hermes: {
    env: {},
    run: async (args) => {
      callsC.push(args);
      const key = args.join(' ');
      const pFlag = args.indexOf('-p');
      const prof = pFlag >= 0 ? args[pFlag + 1] : null;
      if (key === 'profile list')
        return [
          ' Profile          Model    Gateway    Alias    Distribution',
          ' ───────────    ─────────    ─────────    ─────────    ────────────',
          ' ◆default         m1         running    —        —',
          '  karen           m2         running    —        —',
        ].join('\n');
      if (args.includes('sessions') && args.includes('export')) {
        if (prof === 'karen') return EXPORT_OUT;
        throw new HermesCliError('hermes_failed', 'session not found');
      }
      if (args.includes('sessions') && args.includes('list')) {
        if (prof === 'karen') return SESSIONS_OUT;
        return 'Title    Workspace    Last Active    ID\n';
      }
      throw new HermesCliError('hermes_failed', `unexpected hermes command: ${key}`);
    },
  },
  webDir: webRoot,
});
await lanC.ready;
{
  // The active profile does not hold the id; the route finds it in karen and re-exports there.
  const res = await request(lanC.address().port, '/api/hermes/sessions/local-abc');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.session.id, 'local-abc', 'the session is found in the other profile');
  assert.ok(
    callsC.some(
      (args) => args[0] === '-p' && args[1] === 'karen' && args.includes('export'),
      'the re-export names the profile that holds the session',
    ),
  );
}
{
  // A chat run the CLI rejects becomes a 502 with its code — the queue still stays usable.
  const res = await postChat(lanC.address().port, { text: 'hi' });
  const body = await res.json();
  assert.equal(res.status, 502);
  assert.equal(body.error.code, 'hermes_failed');
  const res2 = await postChat(lanC.address().port, { text: 'hi again' });
  assert.equal(res2.status, 502, 'a failed chat does not wedge the queue');
}
await lanC.close();

// ---------- server D: concurrent chat runs are serialized ----------
{
  let active = 0;
  let maxActive = 0;
  const lanD = startLanServer({
    hermes: {
      env: {},
      run: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 30));
        active -= 1;
        return CHAT_OUT;
      },
    },
  });
  await lanD.ready;
  const portD = lanD.address().port;
  const [r1, r2] = await Promise.all([
    postChat(portD, { text: 'one' }),
    postChat(portD, { text: 'two' }),
  ]);
  assert.equal((await r1.json()).reply, 'pong');
  assert.equal((await r2.json()).reply, 'pong');
  assert.equal(maxActive, 1, 'two concurrent chats never run the agent at the same time');
  await lanD.close();
}

// ---------- server E: one queue behind two doors (the pane's and the phone's) ----------
{
  const shared = createPhoneExecQueue();
  const lanE1 = startLanServer({ phoneExec: shared, hermes: { env: {}, run: makeRun([]) } });
  const lanE2 = startLanServer({ phoneExec: shared, hermes: { env: {}, run: makeRun([]) } });
  await Promise.all([lanE1.ready, lanE2.ready]);
  const post = (port, pathname, body) =>
    request(port, pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const { jobId } = await (
    await post(lanE1.address().port, '/api/hermes/exec-jobs', { code: '1+1', source: 'pane' })
  ).json();
  const claim = await (await post(lanE2.address().port, '/api/hermes/exec-jobs/claim', {})).json();
  assert.ok(
    claim.jobs.some((j) => j.jobId === jobId),
    'the second door claims what the first door queued — one queue, two front doors',
  );
  await Promise.all([lanE1.close(), lanE2.close()]);
}

// ---------- server F: execMode and conversation-context passthrough over HTTP ----------
{
  const seenOpts = [];
  const run = async (args, opts) => {
    seenOpts.push(opts);
    if (args.includes('chat')) return 'pong\n\nsession_id: local-abc\n';
    return '';
  };
  const lanF = startLanServer({ hermes: { env: {}, run } });
  await lanF.ready;
  const post = (pathname, body) =>
    request(lanF.address().port, pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  await post('/api/hermes/chat', { text: 'run 1+1', execMode: 'phone' });
  assert.ok(
    seenOpts.at(-1).input.startsWith(PHONE_EXEC_INSTRUCTION),
    'execMode phone prepends the execution instruction on stdin',
  );
  await post('/api/hermes/chat', { text: 'plain' });
  assert.equal(seenOpts.at(-1).input, 'plain', 'desktop mode sends the text verbatim');
  // The exec enqueue carries the conversation context to whichever phone claims the job.
  const { jobId } = await (
    await post('/api/hermes/exec-jobs', { code: 'f()', sessionId: 'local-abc', profile: 'edith' })
  ).json();
  const claim = await (await post('/api/hermes/exec-jobs/claim', {})).json();
  const job = claim.jobs.find((j) => j.jobId === jobId);
  assert.equal(job.sessionId, 'local-abc');
  assert.equal(job.profile, 'edith');
  await lanF.close();
}

// ---------- server G: CORS — the native shell's cross-origin preflight ----------
{
  // Fixture token: an obvious fake that never resembles a real key; assertions check presence
  // and shape, never the value itself (the token-is-never-logged rule applies to tests too).
  const corsToken = 'fixture-cors-token';
  const callsG = [];
  const fixtureRun = makeRun(callsG);
  let active = 0;
  let maxActive = 0;
  const run = async (args) => {
    if (!args.includes('chat')) return fixtureRun(args);
    callsG.push(args);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return CHAT_OUT;
  };
  const lanG = startLanServer({
    token: corsToken,
    hermes: { env: {}, run },
    webDir: webRoot,
    isLoopback: () => false, // every request looks like it came from the phone's network
  });
  await lanG.ready;
  const portG = lanG.address().port;
  const preflight = {
    origin: 'tauri://localhost',
    'access-control-request-method': 'GET',
    'access-control-request-headers': 'authorization, content-type',
  };
  {
    // (a) The preflight itself: 204, the full CORS header set, and no body — the token gate
    // never sees it (a browser preflight deliberately carries no credentials).
    const res = await request(portG, '/api/status', { method: 'OPTIONS', headers: preflight });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('access-control-allow-methods'), 'GET, HEAD, POST, OPTIONS');
    assert.equal(
      res.headers.get('access-control-allow-headers'),
      'authorization, content-type, accept',
    );
    assert.equal(res.headers.get('access-control-max-age'), '600');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(await res.text(), '', 'a 204 preflight carries no body');
  }
  {
    // (b) Auth is unchanged by CORS: off loopback, a GET without the token is still a 401.
    const res = await request(portG, '/api/status');
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'unauthorized');
    assert.equal(res.headers.get('access-control-allow-origin'), '*', 'even the 401 is readable');
  }
  {
    // (c) With the fixture token the same call answers 200 and the ACAO header rides along.
    const res = await request(portG, '/api/status', {
      headers: { authorization: `Bearer ${corsToken}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal((await res.json()).ok, true);
  }
  {
    // (d) Chat after a successful preflight: still validated at the edge, still serialized.
    const pre = await request(portG, '/api/hermes/chat', {
      method: 'OPTIONS',
      headers: { ...preflight, 'access-control-request-method': 'POST' },
    });
    assert.equal(pre.status, 204);
    await pre.text();
    const post = (body) =>
      request(portG, '/api/hermes/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${corsToken}` },
        body: JSON.stringify(body),
      });
    const bad = await post({ text: '   ' });
    assert.equal(bad.status, 400, 'validation is untouched by the preflight');
    const [r1, r2] = await Promise.all([post({ text: 'one' }), post({ text: 'two' })]);
    assert.equal((await r1.json()).reply, 'pong');
    assert.equal((await r2.json()).reply, 'pong');
    assert.equal(maxActive, 1, 'two concurrent chats still never run the agent at once');
  }
  {
    // (e) CORS does not widen writes: a POST outside the allowlist is still a 405, with full
    // preflight headers or without any.
    let res = await request(portG, '/api/hermes/profiles', {
      method: 'POST',
      headers: {
        ...preflight,
        'access-control-request-method': 'POST',
        authorization: `Bearer ${corsToken}`,
      },
    });
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');
    res = await request(portG, '/api/hermes/profiles', { method: 'POST' });
    assert.equal(res.status, 405, 'and without any preflight headers either');
  }
  await lanG.close();
}

fs.rmSync(tmpParent, { recursive: true, force: true });
console.log('lan tests: passed');
