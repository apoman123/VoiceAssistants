// The LAN server over real HTTP: every console route against a fixture hermes runner, pairing-token auth
// (enforced off loopback, exempt on it), static serving with the traversal guard, and the error shapes the
// mobile UI reads. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HermesCliError } from '../hermes.mjs';
import { generateToken, startLanServer } from '../lan.mjs';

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
  if (args[0] === 'sessions' && args[1] === 'list') return SESSIONS_OUT;
  if (args[0] === 'sessions' && args[1] === 'export') return EXPORT_OUT;
  if (args.includes('list') && args.includes('cron')) return CRON_OUT;
  if (args.includes('runs') && args.includes('cron')) return RUNS_OUT;
  if (args.includes('status') && args.includes('cron')) return CRON_STATUS_OUT;
  throw new HermesCliError('hermes_failed', `unexpected hermes command: ${key}`);
};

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
  const res = await request(portA, '/api/hermes/sessions?limit=5');
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.sessions.length, 1, 'header, rule and overflow lines skipped');
  assert.equal(body.sessions[0].title, 'Fixture session');
  assert.equal(body.sessions[0].id, 'local-abc');
  assert.equal(body.sessions[0].lastActive, '5m ago');
  assert.ok(
    callsA.some((args) => args.includes('--limit') && args.includes('5')),
    'limit forwarded to the CLI',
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
await lanB.close();

fs.rmSync(tmpParent, { recursive: true, force: true });
console.log('lan tests: passed');
