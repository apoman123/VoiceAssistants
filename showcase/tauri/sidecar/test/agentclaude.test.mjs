// The Claude Code adapter: session files under projects/, SKILL.md folders (including a symlink),
// the presence probe's fallbacks and the one-shot chat — all against a fake home and fake runs.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  artifacts,
  chat,
  claudeHome,
  presence,
  sessions,
  skills,
  transcript,
} from '../agentclaude.mjs';

// A fake home: one project session file and two skill folders (one a symlink).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentclaude-'));
const home = path.join(tmp, '.claude');
const proj = path.join(home, 'projects', '--c-work');
fs.mkdirSync(proj, { recursive: true });
const SID = '11111111-2222-3333-4444-555555555555';
const sessionLines = [
  {
    type: 'user',
    message: { role: 'user', content: 'explain this repo' },
    sessionId: SID,
    timestamp: '2026-12-13T10:00:00.000Z',
    cwd: 'C:\\work',
  },
  {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: 'It is a Tauri app.' }] },
    sessionId: SID,
    timestamp: '2026-12-13T10:00:05.000Z',
    cwd: 'C:\\work',
  },
  {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'and the tests?' }] },
    sessionId: SID,
    timestamp: '2026-12-13T10:01:00.000Z',
    cwd: 'C:\\work',
  },
]
  .map((l) => JSON.stringify(l))
  .join('\n');
fs.writeFileSync(path.join(proj, `${SID}.jsonl`), sessionLines);
fs.mkdirSync(path.join(home, 'skills', 'real-skill'), { recursive: true });
fs.writeFileSync(
  path.join(home, 'skills', 'real-skill', 'SKILL.md'),
  '---\r\nname: real-skill\r\ndescription: "Does a thing."\r\n---\r\n\r\n# Steps\r\nDo it.\r\n',
);
const linkTarget = path.join(tmp, 'elsewhere', 'linked-skill');
fs.mkdirSync(linkTarget, { recursive: true });
fs.writeFileSync(
  path.join(linkTarget, 'SKILL.md'),
  '---\nname: linked-skill\ndescription: Lives elsewhere.\n---\n',
);
try {
  fs.symlinkSync(linkTarget, path.join(home, 'skills', 'link-skill'), 'junction');
} catch {
  // Symlinks may need privileges on Windows; the folder case is covered regardless.
}
const env = { JARVIS_CLAUDE_HOME: home };

assert.equal(claudeHome(env), home);

// sessions: one row per session file, title from the first user text, newest first.
const list = await sessions({ limit: 5 }, { env });
assert.equal(list.sessions.length, 1);
assert.equal(list.sessions[0].id, SID);
assert.equal(list.sessions[0].title, 'explain this repo');
assert.equal(list.sessions[0].workspace, 'C:\\work');
assert.equal(list.sessions[0].lastActive, '2026-12-13T10:01:00.000Z');
assert.equal(list.sessions[0].source, 'claude');
// An empty home answers an empty list, not an error.
const empty = await sessions({}, { env: { JARVIS_CLAUDE_HOME: path.join(tmp, 'missing') } });
assert.deepEqual(empty.sessions, []);

// transcript: user and assistant text in order; an unknown id is a typed provider_failed.
const tr = await transcript({ sessionId: SID }, { env });
assert.deepEqual(tr.messages, [
  { role: 'user', text: 'explain this repo' },
  { role: 'assistant', text: 'It is a Tauri app.' },
  { role: 'user', text: 'and the tests?' },
]);
assert.equal(tr.session.workspace, 'C:\\work');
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

// skills: every folder's SKILL.md front matter, symlinked folders included.
const sk = await skills({}, { env });
const names = sk.skills.map((s) => s.name).sort();
assert.ok(names.includes('real-skill'), `the real folder parsed: ${names}`);
if (fs.lstatSync(path.join(home, 'skills', 'link-skill')).isSymbolicLink())
  assert.ok(names.includes('linked-skill'), 'a symlinked skill folder is followed');
assert.equal(sk.skills.find((s) => s.name === 'real-skill').description, 'Does a thing.');

// artifacts: one row per distinct session cwd.
const arts = await artifacts({}, { env });
assert.deepEqual(
  arts.artifacts.map((a) => [a.path, a.sessions]),
  [['C:\\work', 1]],
);

// presence: the binary's version when it answers, the home folder when it does not, a hint
// when neither exists.
const okRun = async () => ({ code: 0, stdout: '1.2.3 (Claude Code)', stderr: '' });
assert.equal((await presence({ env, run: okRun })).version, '1.2.3 (Claude Code)');
const noBin = async () => ({ code: 1, stdout: '', stderr: 'ENOENT' });
const homeOnly = await presence({ env, run: noBin });
assert.equal(homeOnly.found, true, 'the data folder alone still counts as present');
assert.equal(homeOnly.version, null);
const nowhere = await presence({
  env: { JARVIS_CLAUDE_HOME: path.join(tmp, 'missing') },
  run: noBin,
});
assert.equal(nowhere.found, false);
assert.match(nowhere.hint, /Claude Code/);

// chat: no binary is provider_missing with the hint; empty text never probes; a result line
// parses into the reply, an error result into provider_failed.
assert.equal(await codeOf(() => chat({ text: 'hi' }, { env, run: noBin })), 'provider_missing');
assert.equal(await codeOf(() => chat({ text: ' ' }, { env, run: noBin })), 'bad_request');
const chatRun = async (bin, args, opts) => {
  if (args[0] === '--version') return { code: 0, stdout: '1.2.3', stderr: '' };
  assert.equal(opts.input, 'hi', 'the prompt rides stdin');
  assert.deepEqual(args, ['-p', '--output-format', 'json']);
  return {
    code: 0,
    stdout: `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cs1' })}\n${JSON.stringify({ type: 'result', subtype: 'success', result: 'done', session_id: 'cs1' })}\n`,
    stderr: '',
  };
};
const replied = await chat({ text: 'hi' }, { env, run: chatRun });
assert.deepEqual(replied, { reply: 'done', sessionId: 'cs1' });
const errRun = async (bin, args) =>
  args[0] === '--version'
    ? { code: 0, stdout: '1.2.3', stderr: '' }
    : {
        code: 0,
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'error',
          result: 'boom',
          session_id: null,
        }),
        stderr: '',
      };
assert.equal(await codeOf(() => chat({ text: 'hi' }, { env, run: errRun })), 'provider_failed');
const deadRun = async (bin, args) =>
  args[0] === '--version'
    ? { code: 0, stdout: '1.2.3', stderr: '' }
    : { code: 2, stdout: '', stderr: 'usage error' };
assert.equal(await codeOf(() => chat({ text: 'hi' }, { env, run: deadRun })), 'provider_failed');

// The views Claude Code does not have answer a typed unsupported.
for (const view of ['cron', 'cronJob', 'profiles']) {
  const mod = await import('../agentclaude.mjs');
  await assert.rejects(mod[view](), (e) => e.code === 'unsupported');
}

// --- the branches the first fixtures never reached ------------------------------------------------
// A file named after the requested id matches by name even when its lines name a different
// session.
const OTHER = '33333333-4444-4444-5555-555555555555';
fs.writeFileSync(
  path.join(proj, `${OTHER}.jsonl`),
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'by name' }, sessionId: 'zzz' }),
);
const byName = await transcript({ sessionId: OTHER }, { env });
assert.equal(byName.messages[0].text, 'by name', 'the file name matches when the lines do not');
// A session file whose lines carry no sessionId still answers a transcript request (the walk
// cannot tell which session it holds, so any id matches it). Written last so the basename case
// above is not shadowed by the catch-all.
const NOID = '22222222-3333-4444-5555-555555555555';
fs.writeFileSync(
  path.join(proj, `${NOID}.jsonl`),
  [
    { type: 'user', message: { role: 'user', content: 'no ids here' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
  ]
    .map((l) => JSON.stringify(l))
    .join('\n'),
);
const noIds = await transcript({ sessionId: 'whatever' }, { env });
assert.equal(
  noIds.messages[0].text,
  'no ids here',
  'a file without session ids matches any request',
);

// chat: output without a result line is provider_failed; unparseable lines are skipped.
const silentRun = async (bin, args) =>
  args[0] === '--version'
    ? { code: 0, stdout: '1.2.3', stderr: '' }
    : { code: 0, stdout: 'not json at all\n', stderr: '' };
assert.equal(await codeOf(() => chat({ text: 'hi' }, { env, run: silentRun })), 'provider_failed');
const junkRun = async (bin, args) =>
  args[0] === '--version'
    ? { code: 0, stdout: '1.2.3', stderr: '' }
    : {
        code: 0,
        stdout: `garbage\n${JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'ok',
          session_id: 'j1',
        })}\n`,
        stderr: '',
      };
assert.deepEqual(await chat({ text: 'hi' }, { env, run: junkRun }), {
  reply: 'ok',
  sessionId: 'j1',
});

// skills: a folder without SKILL.md and a stray file are skipped, not errors.
fs.mkdirSync(path.join(home, 'skills', 'empty-folder'), { recursive: true });
fs.writeFileSync(path.join(home, 'skills', 'stray.txt'), 'not a folder');
const sk2 = await skills({}, { env });
assert.ok(
  !sk2.skills.some((s) => s.name === 'empty-folder' || s.name === 'stray.txt'),
  'unreadable folders and stray files are skipped',
);

// status: the data card merges presence with the folder counts.
const st = await (await import('../agentclaude.mjs')).status({}, { env, run: okRun });
assert.equal(st.presence.found, true);
assert.ok(st.status.sessionFiles >= 1, 'the project files are counted');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('agentclaude tests: passed');
