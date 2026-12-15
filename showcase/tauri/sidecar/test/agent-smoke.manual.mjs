// Manual system smoke for the agents console protocol over the real sidekick process. Not
// auto-run by run.mjs (the name does not match *.test.mjs) so CI stays fast: spawn sidekick.mjs
// with an isolated data dir, drive agent_console (and the legacy hermes_console alias) over stdin,
// and assert the protocol replies on stdout. Every provider answers with data or a typed state —
// a missing binary is a hint, never a hang; the legacy hermes route keeps replying (R10).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIDECAR = path.resolve(HERE, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voiceassistants-agents-smoke-'));
const child = spawn(process.execPath, [path.join(SIDECAR, 'sidekick.mjs')], {
  cwd: SIDECAR,
  env: { ...process.env, VOICEASSISTANTS_DATA_DIR: dataDir },
  stdio: ['pipe', 'pipe', 'pipe'],
});

const replies = [];
let buf = '';
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      replies.push(JSON.parse(line));
    } catch {
      /* non-protocol stdout is ignored */
    }
  }
});
child.stderr.on('data', () => {});

/** One agents-console reply by view. */
const agentsView = (view) =>
  replies.find((r) => r?.type === 'panel' && r?.msg?.kind === 'agents' && r.msg.view === view)?.msg;
/** Every agents-console reply for a view (the two chatSend requests share the view name). */
const agentsViews = (view) =>
  replies
    .filter((r) => r?.type === 'panel' && r.msg.kind === 'agents' && r.msg.view === view)
    .map((r) => r.msg);
/** The legacy hermes_console reply (R10: the old route keeps answering). */
const hermesView = (view) =>
  replies.find((r) => r?.type === 'panel' && r?.msg?.kind === 'hermes' && r.msg.view === view)?.msg;

// The requests: detection, the provider's views, the app's own layer, the typed error
// paths, and the legacy alias — the completion check waits for every one of them.
const REQUESTS = [
  { type: 'agent_console', view: 'providers' },
  { type: 'agent_console', view: 'sessions', provider: 'hermes', limit: 5 },
  { type: 'agent_console', view: 'cron', provider: 'hermes' },
  { type: 'agent_console', view: 'skills', provider: 'hermes' },
  { type: 'agent_console', view: 'artifacts', provider: 'hermes' },
  { type: 'agent_console', view: 'status', provider: 'hermes' },
  { type: 'agent_console', view: 'chatSend', provider: 'hermes', text: '' },
  { type: 'agent_console', view: 'gitStatus' },
  { type: 'hermes_console', view: 'profiles' },
];
const expectedViews = [
  'providers',
  'sessions',
  'cron',
  'skills',
  'artifacts',
  'status',
  'chatSend',
  'gitStatus',
];

const answered = () => {
  const got = new Set(
    replies
      .filter((r) => r?.type === 'panel' && (r.msg.kind === 'agents' || r.msg.kind === 'hermes'))
      .map((r) => `${r.msg.kind}:${r.msg.view}`),
  );
  // The shared-view requests (sessions, chatSend) must land, told apart by the provider they
  // echo — a view name alone is not an answer per request.
  const echoed = (view) =>
    new Set(
      agentsViews(view)
        .map((m) => m.echo?.provider)
        .filter(Boolean),
    );
  const sessions = echoed('sessions');
  const chats = echoed('chatSend');
  return (
    expectedViews.every((v) => got.has(`agents:${v}`)) &&
    got.has('hermes:profiles') &&
    sessions.has('hermes') &&
    chats.has('hermes')
  );
};

const done = new Promise((resolve) => {
  const deadline = setTimeout(() => resolve('timeout'), 120_000);
  const timer = setInterval(() => {
    if (answered()) {
      clearTimeout(deadline);
      clearInterval(timer);
      resolve('ok');
    }
  }, 250);
  child.on('exit', () => {
    clearTimeout(deadline);
    clearInterval(timer);
    resolve('exit');
  });
});

for (const req of REQUESTS) child.stdin.write(JSON.stringify(req) + '\n');

const outcome = await done;
child.kill();
fs.rmSync(dataDir, { recursive: true, force: true });

// The empty chatSend is a bad_request — typed, neither a crash nor a hang.
const problems = [];
if (outcome !== 'ok') problems.push(`sidekick did not answer every request (${outcome})`);
const providers = agentsView('providers')?.providers;
if (!providers) problems.push('no providers reply');
else {
  assertShape(providers, Array.isArray(providers) && providers.length === 1, 'one provider');
  const ids = providers.map((p) => p.id);
  assertShape(ids.join(',') === 'hermes', true, 'the one provider is hermes');
  for (const p of providers) {
    assertShape(typeof p.found === 'boolean', true, `${p.id} presence is a boolean`);
    assertShape(
      p.capabilities && typeof p.capabilities.chat === 'boolean',
      true,
      `${p.id} capabilities`,
    );
    if (!p.found)
      assertShape(typeof p.hint === 'string' && p.hint !== '', true, `${p.id} carries a hint`);
  }
}
// Sessions: a data array or a typed error state — never silence, never a hang.
{
  const sessionsReplies = agentsViews('sessions');
  if (sessionsReplies.length < 1) problems.push('the sessions request must answer');
  const m = sessionsReplies.find((s) => s.echo?.provider === 'hermes');
  if (!m) {
    problems.push('no sessions reply echoed for hermes');
  } else if (m.error) {
    if (!['hermes_missing', 'hermes_timeout', 'hermes_failed', 'internal'].includes(m.error.code))
      problems.push(`sessions(hermes) unexpected error code ${m.error.code}`);
  } else if (!Array.isArray(m.sessions)) problems.push('sessions(hermes) reply shape wrong');
}
// The typed error path: the empty chat text is bad_request.
{
  const chatReplies = agentsViews('chatSend');
  const byProvider = Object.fromEntries(chatReplies.map((m) => [m.echo?.provider, m]));
  if (byProvider.hermes?.error?.code !== 'bad_request')
    problems.push('the empty hermes chat did not come back bad_request');
}
// The legacy route still answers (R10).
{
  const profiles = hermesView('profiles');
  if (!profiles) problems.push('the legacy hermes_console route stopped answering');
  else if (!(Array.isArray(profiles.profiles) || profiles.error?.code === 'hermes_missing'))
    problems.push(`legacy profiles reply shape wrong: ${JSON.stringify(profiles).slice(0, 160)}`);
}
// gitStatus answers one way or the other (configured:false in a repo-less smoke environment).
{
  const git = agentsView('gitStatus');
  if (!git) problems.push('no gitStatus reply');
}

function assertShape(ok, label) {
  if (!ok) problems.push(`providers: ${label}`);
}

if (problems.length) {
  console.error(`agents console smoke: FAILED\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
const found = providers.filter((p) => p.found).map((p) => p.id);
console.log(
  `agents console smoke: passed (sidekick answered every request; providers found: ${found.join(', ') || 'none'}; legacy hermes route intact)`,
);
