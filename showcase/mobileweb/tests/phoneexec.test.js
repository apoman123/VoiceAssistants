// Tests for lib/phoneexec.js — block parsing, feedback formatting, and the sandbox's synchronous
// fallback path (node has no Worker realm, so runPhoneSandbox exercises the fallback). Pure and
// fast; no DOM, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { extractPhoneRunBlocks, formatExecFeedback, runPhoneSandbox } from '../lib/phoneexec.js';

test('extracts phone-run blocks in order', () => {
  const text = [
    'Sure — first check the math:',
    '```phone-run',
    'print(21 * 2)',
    '```',
    'then the loop:',
    '```phone-run   ', // trailing spaces on the info string are tolerated
    'for (let i = 0; i < 3; i++) print(i);',
    '```',
    'Done.',
  ].join('\n');
  const blocks = extractPhoneRunBlocks(text);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].code, 'print(21 * 2)');
  assert.equal(blocks[1].code, 'for (let i = 0; i < 3; i++) print(i);');
  assert.ok(blocks[1].index > blocks[0].index, 'blocks keep their order');
});

test('ignores other fences, empty blocks and non-strings', () => {
  assert.deepEqual(extractPhoneRunBlocks('```js\nprint(1)\n```'), []);
  assert.deepEqual(extractPhoneRunBlocks('```phone-run\n\n```'), [], 'empty blocks are skipped');
  assert.deepEqual(extractPhoneRunBlocks(null), []);
  assert.deepEqual(extractPhoneRunBlocks(''), []);
});

test('formatExecFeedback renders code, outputs and errors', () => {
  const feedback = formatExecFeedback([
    { code: 'print(1)', ok: true, stdout: '1\n', stderr: '', error: null, durationMs: 12 },
    { code: 'boom()', ok: false, stdout: '', stderr: '', error: 'boom is not defined' },
  ]);
  assert.match(feedback, /snippet 1 \(12 ms\) — exit: ok/);
  assert.match(feedback, /```js\nprint\(1\)\n```/);
  assert.match(feedback, /stdout:\n1\n/);
  assert.match(feedback, /snippet 2 — exit: error/);
  assert.match(feedback, /error: boom is not defined/);
  assert.equal(formatExecFeedback([]), '');
  assert.equal(formatExecFeedback(null), '');
});

test('sandbox fallback captures stdout, stderr and errors', async () => {
  const ok = await runPhoneSandbox('print("hi"); console.log(1 + 1);');
  assert.equal(ok.ok, true);
  assert.equal(ok.stdout, 'hi\n2');
  assert.equal(ok.error, null);
  assert.ok(ok.durationMs >= 0);

  const mixed = await runPhoneSandbox('console.log("out"); console.error("err");');
  assert.equal(mixed.stdout, 'out');
  assert.equal(mixed.stderr, 'err');

  const bad = await runPhoneSandbox('throw new Error("boom")');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /boom/);

  const empty = await runPhoneSandbox('   ');
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'Nothing to run.');
  assert.equal(empty.durationMs, 0);
});

test('sandbox caps runaway output', async () => {
  const res = await runPhoneSandbox('print("x".repeat(500))', { maxOutputChars: 100 });
  assert.ok(res.stdout.length < 500);
  assert.match(res.stdout, /\[truncated\]$/);
});

test('the fallback restores the real console afterwards', async () => {
  const before = globalThis.console;
  await runPhoneSandbox('print("captured")');
  assert.equal(globalThis.console, before, 'console is swapped only for the duration of the run');
  assert.equal('print' in globalThis, false, 'the print shim does not leak');
});
