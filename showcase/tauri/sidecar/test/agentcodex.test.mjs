// The Codex adapter: rollout walking and parsing (real zstd fixtures), history titles, session
// rows, transcripts, artifacts, the presence probe and the one-shot chat — all against fake runs,
// never a real CLI. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  artifacts,
  chat,
  codexHome,
  idFromRolloutName,
  parseCodexExec,
  presence,
  readRollout,
  sessionMeta,
  sessions,
  spawnCapture,
  transcript,
  walkRollouts,
} from '../agentcodex.mjs';

// A fake home with two rollouts (one zstd, one plain) and a history file.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentcodex-'));
const home = path.join(tmp, '.codex');
const sessDir = path.join(home, 'sessions', '2026', '12', '01');
fs.mkdirSync(sessDir, { recursive: true });
const ID_NEW = '01a22d2f-b7cd-7ce0-b37b-805ff83050cf';
const ID_OLD = '01a11111-1111-1111-1111-111111111111';
const rolloutLines = (id, ts, cwd, userText, asstText) =>
  [
    {
      timestamp: ts,
      ordinal: 0,
      type: 'session_meta',
      payload: { session_id: id, id, timestamp: ts, cwd },
    },
    {
      timestamp: ts,
      ordinal: 1,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'system prompt' }],
      },
    },
    {
      timestamp: ts,
      ordinal: 2,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: userText }] },
    },
    {
      timestamp: ts,
      ordinal: 3,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: asstText }],
      },
    },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n');
const newName = path.join(sessDir, `rollout-2026-12-01T00-00-31-${ID_NEW}.jsonl.zst`);
const oldName = path.join(sessDir, `rollout-2026-11-04T05-53-00-${ID_OLD}.jsonl.zst`);
fs.writeFileSync(
  newName,
  zlib.zstdCompressSync(
    rolloutLines(ID_NEW, '2026-11-30T16:00:31.737Z', 'C:\\work', 'fix the bug', 'done'),
  ),
);
fs.writeFileSync(
  oldName,
  zlib.zstdCompressSync(
    rolloutLines(ID_OLD, '2026-11-04T05:53:00Z', 'D:\\other', 'old question', 'old answer'),
  ),
);
// Explicit mtimes: the walk sorts by them, and write order alone would not prove it.
fs.utimesSync(newName, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'));
fs.utimesSync(oldName, new Date('2026-11-04T00:00:00Z'), new Date('2026-11-04T00:00:00Z'));
fs.writeFileSync(
  path.join(home, 'history.jsonl'),
  `${JSON.stringify({ session_id: ID_NEW, ts: 1787711745, text: 'fix the bug please' })}\n`,
);
const env = { JARVIS_CODEX_HOME: home };

// home override and the file-name id parse.
assert.equal(codexHome(env), home);
assert.equal(idFromRolloutName(newName), ID_NEW);
assert.equal(idFromRolloutName('rollout-2026-12-01T00-00-31-x.jsonl'), 'x', 'plain jsonl too');
assert.equal(idFromRolloutName('other.txt'), null);

// walkRollouts: newest first (mtime), zstd and plain alike.
const walked = walkRollouts(path.join(home, 'sessions'));
assert.equal(walked.length, 2);
assert.equal(walked[0].path, newName, 'the just-written file is newest');
// readRollout + sessionMeta on the zstd fixture.
const lines = readRollout(newName);
assert.equal(lines.length, 4);
const meta = sessionMeta(lines);
assert.deepEqual(meta, { id: ID_NEW, timestamp: '2026-11-30T16:00:31.737Z', cwd: 'C:\\work' });
assert.deepEqual(
  readRollout(path.join(home, 'missing.jsonl.zst')),
  [],
  'unreadable files parse to nothing',
);

// sessions: rows from the rollouts, titles from history.jsonl, newest first, limit applied.
const list = await sessions({ limit: 1 }, { env });
assert.equal(list.limit, 1);
assert.equal(list.sessions.length, 1);
assert.equal(list.sessions[0].id, ID_NEW);
assert.equal(list.sessions[0].title, 'fix the bug please');
assert.equal(list.sessions[0].workspace, 'C:\\work');
assert.equal(list.sessions[0].lastActive, '2026-11-30T16:00:31.737Z');
assert.equal(list.sessions[0].source, 'codex');
const both = await sessions({ limit: 10 }, { env });
assert.deepEqual(
  both.sessions.map((s) => s.id),
  [ID_NEW, ID_OLD],
  'newest first',
);
assert.equal(
  both.sessions[1].title,
  'old question',
  'no history row: the first user text is the title',
);

// transcripts: user and assistant messages only; the developer item is not transcript.
const tr = await transcript({ sessionId: ID_OLD }, { env });
assert.deepEqual(tr.messages, [
  { role: 'user', text: 'old question' },
  { role: 'assistant', text: 'old answer' },
]);
assert.equal(tr.session.workspace, 'D:\\other');
const codeOf = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    return e?.code ?? `untyped:${e?.name}`;
  }
};
assert.equal(await codeOf(() => transcript({ sessionId: 'nope' }, { env })), 'provider_failed');
assert.equal(await codeOf(() => transcript({}, { env })), 'bad_request');

// artifacts: one row per distinct workspace, counting its sessions.
const arts = await artifacts({}, { env });
assert.deepEqual(
  arts.artifacts.map((a) => [a.path, a.sessions]),
  [
    ['C:\\work', 1],
    ['D:\\other', 1],
  ],
);

// parseCodexExec: the last completed agent_message wins; failures and silence are typed errors.
const EVENTS = [
  JSON.stringify({ type: 'item.started', item: { type: 'agent_message', id: 'm1' } }),
  JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', id: 'm1', text: 'first' },
  }),
  JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', id: 'm2', text: 'final' },
  }),
  'not json',
].join('\n');
assert.equal(parseCodexExec(EVENTS), 'final');
assert.throws(
  () => parseCodexExec(''),
  (e) => e.code === 'provider_failed' && /no message/.test(e.message),
  'a silent successful exit is still "no message"',
);
assert.throws(
  () => parseCodexExec(JSON.stringify({ type: 'turn.failed', message: 'boom' })),
  (e) => e.code === 'provider_failed' && /boom/.test(e.message),
);

// presence: the first candidate that answers --version wins, with its bin name.
const okRun = async (bin, args) =>
  args[0] === '--version'
    ? { code: 0, stdout: 'codex-cli 0.172.0\n', stderr: '' }
    : { code: 1, stdout: '', stderr: '' };
const found = await presence({ env, run: okRun });
assert.equal(found.found, true);
assert.equal(found.version, 'codex-cli 0.172.0');
assert.ok(found.bin, 'the probed binary rides back for chat()');
const missing = await presence({
  env,
  run: async () => ({ code: null, stdout: '', stderr: 'ENOENT' }),
});
assert.equal(missing.found, false);
assert.match(missing.hint, /Codex CLI/);

// chat: the missing CLI is provider_missing with the hint; empty text is bad_request before any
// probe; a successful turn parses the reply out of the event stream.
assert.equal(
  await codeOf(() =>
    chat({ text: 'hi' }, { env, run: async () => ({ code: null, stdout: '', stderr: '' }) }),
  ),
  'provider_missing',
);
assert.equal(await codeOf(() => chat({ text: '  ' }, { env })), 'bad_request');
const chatRun = async (bin, args, opts) => {
  if (args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.172.0', stderr: '' };
  assert.equal(opts.input, 'hi', 'the prompt rides stdin, never argv');
  assert.ok(args.includes('--json') && args.includes('read-only'), 'the safe exec configuration');
  return { code: 0, stdout: EVENTS, stderr: '' };
};
const replied = await chat({ text: 'hi' }, { env, run: chatRun });
assert.equal(replied.reply, 'final');
assert.equal(replied.sessionId, null, 'v1 is single-shot: no thread resume yet');
const failedRun = async (bin, args) =>
  args[0] === '--version'
    ? { code: 0, stdout: 'codex-cli 0.172.0', stderr: '' }
    : { code: 1, stdout: '', stderr: 'sandbox error' };
assert.equal(await codeOf(() => chat({ text: 'hi' }, { env, run: failedRun })), 'provider_failed');

// spawnCapture: the spawn-throw path resolves with a null code instead of rejecting.
const threw = await spawnCapture('definitely-not-a-binary', ['--version'], { timeoutMs: 2000 });
assert.equal(threw.code, null);
assert.ok(threw.stderr.length > 0);

// The views Codex does not have answer a typed unsupported.
for (const fn of [
  () => import('../agentcodex.mjs').then((m) => m.cron()),
  () => import('../agentcodex.mjs').then((m) => m.cronJob()),
  () => import('../agentcodex.mjs').then((m) => m.skills()),
  () => import('../agentcodex.mjs').then((m) => m.profiles()),
]) {
  await assert.rejects(fn, (e) => e.code === 'unsupported');
}

// --- the branches the first fixtures never reached ----------------------------------------------
// A killed or failed spawn (code null) is provider_failed with the stderr tail.
const killedRun = async (bin, args) =>
  args[0] === '--version'
    ? { code: 0, stdout: 'codex-cli 0.172.0', stderr: '' }
    : { code: null, stdout: '', stderr: 'killed by the timeout' };
assert.equal(await codeOf(() => chat({ text: 'hi' }, { env, run: killedRun })), 'provider_failed');
// A home that does not exist answers an empty list, not an error.
const nowhere = await sessions(
  { limit: 5 },
  { env: { JARVIS_CODEX_HOME: path.join(tmp, 'nope') } },
);
assert.deepEqual(nowhere.sessions, []);
// A plain (uncompressed) rollout inside `sessions/` parses too, and a rollout without
// session_meta falls back to the file name for its id.
const PLAIN_ID = '01a99999-9999-9999-9999-999999999999';
const plainDir = path.join(home, 'sessions', '2026', '10', '01');
fs.mkdirSync(plainDir, { recursive: true });
fs.writeFileSync(
  path.join(plainDir, `rollout-2026-10-01T00-00-00-${PLAIN_ID}.jsonl`),
  rolloutLines(null, '2026-10-01T00:00:00Z', 'E:\\plain', 'plain question', 'plain answer'),
);
fs.utimesSync(
  path.join(plainDir, `rollout-2026-10-01T00-00-00-${PLAIN_ID}.jsonl`),
  new Date('2026-10-01T00:00:00Z'),
  new Date('2026-10-01T00:00:00Z'),
);
const plainMeta = sessionMeta(
  readRollout(path.join(plainDir, `rollout-2026-10-01T00-00-00-${PLAIN_ID}.jsonl`)),
);
assert.equal(plainMeta.id, null, 'no session_meta line: the meta carries nothing');
const byName = await transcript({ sessionId: PLAIN_ID }, { env });
assert.equal(byName.session.id, PLAIN_ID, 'the file name supplies the id');
assert.ok(
  byName.messages.some((m) => m.text === 'plain question'),
  'the plain rollout still parses',
);
// Artifacts skip rollouts without a cwd; status without the binary counts zero.
const NOCWD = path.join(plainDir, `rollout-2026-10-01T00-00-00-${ID_NEW}-x.jsonl.zst`);
fs.writeFileSync(
  NOCWD,
  zlib.zstdCompressSync(
    [
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x' }] },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n'),
  ),
);
fs.utimesSync(NOCWD, new Date('2026-10-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'));
const artsNoCwd = await artifacts({}, { env });
assert.ok(
  artsNoCwd.artifacts.every((a) => a.path !== ''),
  'cwd-less rollouts contribute nothing',
);
const stMissing = await (
  await import('../agentcodex.mjs')
).status(
  {},
  {
    env: { JARVIS_CODEX_HOME: path.join(tmp, 'no-home') },
    run: async () => ({ code: null, stdout: '', stderr: 'ENOENT' }),
  },
);
assert.equal(stMissing.presence.found, false);
assert.equal(stMissing.status.sessionsOnDisk, 0);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('agentcodex tests: passed');
