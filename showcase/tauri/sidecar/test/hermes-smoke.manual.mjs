// Manual system smoke for the Hermes console protocol over the real sidekick process. Not
// auto-run by run.mjs (the name does not match *.test.mjs) so CI stays fast: spawn sidekick.mjs
// with an isolated data dir, drive hermes_console and lan_control over stdin, and assert the
// protocol replies on stdout. Uses the real hermes CLI when installed; otherwise the profiles
// view must come back as the typed hermes_missing error state.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIDECAR = path.resolve(HERE, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voiceassistants-console-smoke-'));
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

const hermesView = (view) =>
  replies.find((r) => r?.type === 'panel' && r?.msg?.kind === 'hermes' && r.msg.view === view)?.msg;

const done = new Promise((resolve) => {
  const deadline = setTimeout(() => resolve('timeout'), 45_000);
  const timer = setInterval(() => {
    const profiles = hermesView('profiles');
    const sessions = hermesView('sessions');
    const lan = replies.some((r) => r?.type === 'panel' && r?.msg?.kind === 'lan');
    if (profiles && sessions && lan) {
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

child.stdin.write(JSON.stringify({ type: 'hermes_console', view: 'profiles' }) + '\n');
child.stdin.write(JSON.stringify({ type: 'hermes_console', view: 'sessions', limit: 50 }) + '\n');
child.stdin.write(JSON.stringify({ type: 'lan_control', action: 'status' }) + '\n');

const outcome = await done;

// Opt-in real-model chat round-trip (VOICEASSISTANTS_SMOKE_CHAT=1): one tiny message through the console
// protocol. The agent may take minutes, so the deadline is generous and the reply is asserted to
// be a non-empty string carrying a session id.
let chatMsg = null;
let chatOutcome = 'skipped';
if (process.env.VOICEASSISTANTS_SMOKE_CHAT === '1' && outcome === 'ok') {
  child.stdin.write(
    JSON.stringify({
      type: 'hermes_console',
      view: 'chatSend',
      profile: 'edith',
      text: 'Connectivity test from the Jarvis console smoke: reply with exactly one word: pong',
    }) + '\n',
  );
  chatOutcome = await new Promise((resolve) => {
    // Worst case: the run budget (300 s) + the process-timeout margin (60 s) + CLI overhead.
    const deadline = setTimeout(() => resolve('timeout'), 450_000);
    const timer = setInterval(() => {
      if (hermesView('chatSend')) {
        clearTimeout(deadline);
        clearInterval(timer);
        resolve('ok');
      }
    }, 500);
    child.on('exit', () => {
      clearTimeout(deadline);
      clearInterval(timer);
      resolve('exit');
    });
  });
  chatMsg = hermesView('chatSend');
}

child.kill();
fs.rmSync(dataDir, { recursive: true, force: true });

const hermesMsg = hermesView('profiles');
const sessionsMsg = hermesView('sessions');
const lanMsg = replies.find((r) => r?.type === 'panel' && r?.msg?.kind === 'lan')?.msg;
const problems = [];
if (outcome !== 'ok') problems.push(`sidekick did not answer all three messages (${outcome})`);
if (!hermesMsg) problems.push('no hermes profiles reply');
else if (
  hermesMsg.view !== 'profiles' ||
  !(Array.isArray(hermesMsg.profiles) || hermesMsg.error?.code === 'hermes_missing')
)
  problems.push(`unexpected profiles reply: ${JSON.stringify(hermesMsg).slice(0, 200)}`);
if (!sessionsMsg) problems.push('no hermes sessions reply');
else if (sessionsMsg.error?.code !== 'hermes_missing') {
  if (!Array.isArray(sessionsMsg.sessions))
    problems.push(`unexpected sessions reply: ${JSON.stringify(sessionsMsg).slice(0, 200)}`);
  else if (!sessionsMsg.sessions.every((s) => typeof s.profile === 'string' && s.profile !== ''))
    problems.push('a session row is missing its profile name — aggregation is incomplete');
}
if (!lanMsg) problems.push('no lan reply');
else if (
  lanMsg.action !== 'status' ||
  lanMsg.running !== false ||
  lanMsg.port !== 0 ||
  lanMsg.hasToken !== false
)
  problems.push(`unexpected lan status: ${JSON.stringify(lanMsg).slice(0, 200)}`);
if (process.env.VOICEASSISTANTS_SMOKE_CHAT === '1') {
  if (chatOutcome !== 'ok') problems.push(`chat round-trip did not answer (${chatOutcome})`);
  else if (chatMsg.error)
    problems.push(`chat reply was an error state: ${chatMsg.error.code}: ${chatMsg.error.message}`);
  else if (typeof chatMsg.reply !== 'string' || chatMsg.reply.trim() === '')
    problems.push('chat reply was empty');
  else if (typeof chatMsg.sessionId !== 'string' || chatMsg.sessionId === '')
    problems.push('chat reply carried no session id');
}

if (problems.length) {
  console.error(`hermes console smoke: FAILED\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
const detail = hermesMsg.error
  ? `error state ${hermesMsg.error.code}`
  : `${hermesMsg.profiles.length} profiles`;
const sessDetail = sessionsMsg.error
  ? `sessions error ${sessionsMsg.error.code}`
  : `${sessionsMsg.sessions.length} sessions merged across profiles`;
const chatDetail =
  process.env.VOICEASSISTANTS_SMOKE_CHAT !== '1'
    ? 'chat skipped (VOICEASSISTANTS_SMOKE_CHAT=1 to include)'
    : chatMsg?.error
      ? `chat error ${chatMsg.error.code}`
      : `chat round-trip ok ("${(chatMsg?.reply ?? '').slice(0, 40)}")`;
console.log(
  `hermes console smoke: passed (sidekick answered; ${detail}; ${sessDetail}; lan status off; ${chatDetail})`,
);
