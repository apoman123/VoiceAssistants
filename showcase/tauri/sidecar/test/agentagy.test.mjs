// The Antigravity (agy) adapter: detection-first — presence answers from a fake probe, every
// data view is a typed unsupported with the install hint, status carries the presence. Run: npm test
import assert from 'node:assert/strict';
import {
  AGY_HINT,
  chat,
  cron,
  cronJob,
  presence,
  profiles,
  sessions,
  skills,
  status,
  transcript,
  artifacts,
} from '../agentagy.mjs';

// presence: the first candidate that answers --version wins, with its bin; none is a clean false.
const okRun = async (bin) => ({ code: 0, stdout: `agy ${bin} 1.0.0\n`, stderr: '' });
const found = await presence({ env: { JARVIS_AGY_BIN: 'agy-fake' }, run: okRun });
assert.equal(found.found, true);
assert.equal(found.version, 'agy agy-fake 1.0.0');
assert.equal(found.bin, 'agy-fake', 'the probed binary rides back');
const missing = await presence({
  env: {},
  run: async () => ({ code: null, stdout: '', stderr: 'ENOENT' }),
});
assert.equal(missing.found, false);
assert.equal(missing.hint, AGY_HINT);
assert.match(AGY_HINT, /Antigravity CLI/);

// Every data view is a typed unsupported carrying the hint — v1 integrates agy by detection only.
const codeOf = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    return e?.code ?? `untyped:${e?.name}`;
  }
};
for (const view of [
  () => sessions(),
  () => transcript({ sessionId: 'x' }),
  () => cron(),
  () => cronJob({ jobId: 'j' }),
  () => skills(),
  () => artifacts(),
  () => chat({ text: 'hi' }),
  () => profiles(),
]) {
  assert.equal(await codeOf(view), 'unsupported');
  await assert.rejects(view, (e) => e.hint === AGY_HINT, 'the hint rides along');
}

// status is presence: the rail's agy pill renders from it either way.
const st = await status({}, { env: {}, run: okRun });
assert.equal(st.presence.found, true);

console.log('agentagy tests: passed');
