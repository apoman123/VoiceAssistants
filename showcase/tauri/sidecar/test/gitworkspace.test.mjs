// gitworkspace.mjs: status/diff parsing, the write gates (mode confirmation + the safety verdict),
// typed failures, and argv-only execution — a message with shell metacharacters stays one element.
// Run: npm test
import assert from 'node:assert/strict';
import { createGitWorkspace, DIFF_LIMIT, parseStatus } from '../gitworkspace.mjs';

const REPO = 'C:/work/repo';
const REVPARSE = { bin: 'git', args: ['rev-parse', '--is-inside-work-tree'] };
const ok = (stdout) => ({ code: 0, stdout, stderr: '' });
const fail = (code, stderr) => ({ code, stdout: '', stderr });

/** A fake runner: answers from scripted [match, response] entries (prefix args, bin equal); records calls. */
function fakeRun(script) {
  const calls = [];
  const run = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    for (const [match, resp] of script) {
      if (match.bin !== bin) continue;
      if (!match.args.every((a, i) => args[i] === a)) continue;
      if (resp instanceof Error) throw resp;
      return typeof resp === 'function' ? resp(args) : resp;
    }
    return ok('');
  };
  return { run, calls };
}
const configured = [
  [REVPARSE, ok('true\n')],
  [{ bin: 'git', args: ['commit'] }, ok('[main 1234567] shipped\n')],
  [{ bin: 'git', args: ['push'] }, ok('To github.com:x/y.git\n')],
  [{ bin: 'gh', args: ['pr', 'create'] }, ok('https://github.com/x/y/pull/1\n')],
];

// ---------- parseStatus ----------
{
  const s = parseStatus(
    '## main...origin/main [ahead 2, behind 1]\n M src/a.js\n?? notes.md\nR  old.js -> new.js\n',
  );
  assert.equal(s.branch, 'main');
  assert.equal(s.upstream, 'origin/main');
  assert.equal(s.ahead, 2);
  assert.equal(s.behind, 1);
  assert.deepEqual(
    s.files.map((f) => f.path),
    ['src/a.js', 'notes.md', 'new.js'],
    'a rename keeps the new path',
  );
  assert.equal(s.dirty, true);
}
{
  const s = parseStatus('## No commits yet on main\n?? a.txt\n');
  assert.equal(s.branch, 'main');
  assert.equal(s.upstream, null);
  assert.equal(s.ahead, 0);
  assert.equal(s.files.length, 1);
}
{
  const s = parseStatus('');
  assert.equal(s.branch, null);
  assert.equal(s.dirty, false, 'an empty transcript is a clean repository');
}

// ---------- not configured ----------
{
  const ws = createGitWorkspace({ repo: '  ', run: fakeRun([]).run });
  assert.equal(await ws.isConfigured(), false);
  assert.deepEqual(await ws.status(), { configured: false });
  assert.deepEqual(await ws.diff(), { configured: false });
  const r = await ws.commit({ message: 'x', mode: 'full' });
  assert.equal(r.code, 'not_configured');
}
{
  // A directory that is not a git work tree probes as unconfigured, once.
  const { run, calls } = fakeRun([[REVPARSE, fail(128, 'not a git repository')]]);
  const ws = createGitWorkspace({ repo: REPO, run });
  assert.equal(await ws.isConfigured(), false);
  assert.equal(await ws.isConfigured(), false);
  assert.equal(calls.length, 1, 'the probe is cached');
}

// ---------- status ----------
{
  const { run, calls } = fakeRun([
    ...configured,
    [
      { bin: 'git', args: ['status', '--porcelain', '--branch'] },
      ok('## main...origin/main [ahead 1]\n M a.txt\n'),
    ],
  ]);
  const ws = createGitWorkspace({ repo: REPO, run });
  const s = await ws.status();
  assert.equal(s.configured, true);
  assert.equal(s.branch, 'main');
  assert.equal(s.ahead, 1);
  assert.equal(s.dirty, true);
  assert.deepEqual(calls.at(-1).opts, { cwd: REPO }, 'every call runs inside the repo');
}
{
  const { run } = fakeRun([...configured, [{ bin: 'git', args: ['status'] }, fail(128, 'boom')]]);
  const ws = createGitWorkspace({ repo: REPO, run });
  const s = await ws.status();
  assert.equal(s.error.code, 'git_failed');
  assert.equal(s.error.message, 'boom');
}

// ---------- diff ----------
{
  const { run } = fakeRun([
    ...configured,
    [{ bin: 'git', args: ['diff', 'HEAD', '--no-color'] }, ok('x'.repeat(DIFF_LIMIT + 10))],
  ]);
  const ws = createGitWorkspace({ repo: REPO, run });
  const d = await ws.diff();
  assert.equal(d.truncated, true);
  assert.equal(d.diff.length, DIFF_LIMIT);
}
{
  // A repository without commits yet: the HEAD diff fails and the worktree diff stands in.
  const { run, calls } = fakeRun([
    ...configured,
    [{ bin: 'git', args: ['diff', 'HEAD', '--no-color'] }, fail(128, 'ambiguous argument HEAD')],
    [{ bin: 'git', args: ['diff', '--no-color'] }, ok('diff --git a/x b/x\n')],
  ]);
  const ws = createGitWorkspace({ repo: REPO, run });
  const d = await ws.diff();
  assert.equal(d.truncated, false);
  assert.equal(d.diff, 'diff --git a/x b/x\n');
  assert.ok(
    calls.some((c) => c.bin === 'git' && c.args[0] === 'diff' && c.args[1] === '--no-color'),
    'the worktree diff stood in',
  );
}

// ---------- commit: the mode gate ----------
{
  for (const mode of ['supervised', 'auto']) {
    const { run, calls } = fakeRun(configured);
    const ws = createGitWorkspace({ repo: REPO, run });
    const r = await ws.commit({ message: 'ship it', mode });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'needs_confirm', `${mode} confirms a commit`);
    assert.equal(
      calls.filter((c) => c.args[0] === 'commit').length,
      0,
      'nothing runs before the confirmation',
    );
  }
}
{
  const { run, calls } = fakeRun(configured);
  const ws = createGitWorkspace({ repo: REPO, run });
  const r = await ws.commit({ message: 'ship it', mode: 'full' });
  assert.equal(r.ok, true);
  assert.equal(r.output, '[main 1234567] shipped');
  assert.deepEqual(
    calls.find((c) => c.args[0] === 'commit').args,
    ['commit', '-m', 'ship it'],
    'the message travels as one argv element',
  );
}
{
  // confirm resolves needs_confirm in every mode; an empty message never reaches the gate.
  const { run } = fakeRun(configured);
  const ws = createGitWorkspace({ repo: REPO, run });
  assert.equal((await ws.commit({ message: 'ship it', mode: 'auto', confirm: true })).ok, true);
  assert.equal((await ws.commit({ message: '   ', mode: 'full' })).code, 'bad_request');
}
{
  // The gatekeeper is policy, not preference: a BLOCK verdict is final even with confirm.
  const { run } = fakeRun(configured);
  const ws = createGitWorkspace({
    repo: REPO,
    run,
    classify: () => ({ level: 'block', reason: 'nope' }),
  });
  const r = await ws.commit({ message: 'ship it', mode: 'full', confirm: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'blocked');
  assert.equal(r.message, 'nope');
}
{
  // Metacharacters in the message stay inside the argv element: the classified string is policy only.
  const { run, calls } = fakeRun(configured);
  const ws = createGitWorkspace({ repo: REPO, run });
  const r = await ws.commit({ message: 'fix: handle a|b case; && more', mode: 'full' });
  assert.equal(r.ok, true);
  assert.equal(
    calls.find((c) => c.args[0] === 'commit').args[2],
    'fix: handle a|b case; && more',
    'one element, never a shell string',
  );
}

// ---------- push: outward, so every mode confirms ----------
{
  const { run, calls } = fakeRun(configured);
  const ws = createGitWorkspace({ repo: REPO, run });
  assert.equal((await ws.push({ mode: 'full' })).code, 'needs_confirm');
  const done = await ws.push({ mode: 'auto', confirm: true });
  assert.equal(done.ok, true);
  assert.deepEqual(calls.find((c) => c.args[0] === 'push').args, ['push']);
}
{
  const { run } = fakeRun([
    [REVPARSE, ok('true\n')],
    [{ bin: 'git', args: ['push'] }, fail(1, 'no upstream branch')],
  ]);
  const ws = createGitWorkspace({ repo: REPO, run });
  const r = await ws.push({ mode: 'full', confirm: true });
  assert.equal(r.code, 'git_failed');
  assert.equal(r.message, 'no upstream branch');
}

// ---------- pr: the GitHub CLI door ----------
{
  const { run } = fakeRun(configured);
  const ws = createGitWorkspace({ repo: REPO, run });
  assert.equal((await ws.pr({ title: '', mode: 'full' })).code, 'bad_request');
  assert.equal((await ws.pr({ title: 'T', mode: 'auto' })).code, 'needs_confirm');
  const r = await ws.pr({ title: 'T', body: 'B', mode: 'full', confirm: true });
  assert.equal(r.ok, true);
  assert.equal(r.output, 'https://github.com/x/y/pull/1');
}
{
  // A missing gh binary reads as a typed failure naming it, not a protocol throw.
  const err = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  const { run } = fakeRun([
    [REVPARSE, ok('true\n')],
    [{ bin: 'gh', args: ['pr'] }, err],
  ]);
  const ws = createGitWorkspace({ repo: REPO, run });
  const r = await ws.pr({ title: 'T', mode: 'full', confirm: true });
  assert.equal(r.code, 'git_failed');
  assert.match(r.message, /gh is not installed/);
}
{
  // The same for git itself: a rejected invocation becomes git_failed with the binary named.
  const err = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
  const { run } = fakeRun([
    [REVPARSE, err],
    [{ bin: 'git', args: ['status'] }, ok('')],
  ]);
  const ws = createGitWorkspace({ repo: REPO, run });
  assert.equal(await ws.isConfigured(), false, 'a missing git probes as unconfigured');
}

console.log('gitworkspace tests: passed');
