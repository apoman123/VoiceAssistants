// phoneexec.test.mjs — the job queue's contract: caps, single-consumer claiming, typed rejections,
// lazy TTL expiry and terminal-record pruning. No timers and no CLI: the queue is pure in-memory
// state, so these run in milliseconds with tiny overrides.
import assert from 'node:assert/strict';
import { PhoneExecError, createPhoneExecQueue } from '../phoneexec.mjs';

{
  const q = createPhoneExecQueue();
  const { jobId } = q.enqueue({ code: 'console.log(1+1)' });
  assert.match(jobId, /^[0-9a-f-]{36}$/, 'the id is a uuid');
  assert.equal(q.size(), 1);
  const claimed = q.pending();
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].code, 'console.log(1+1)');
  assert.equal(claimed[0].lang, 'js');
  assert.equal(claimed[0].source, 'phone');
  assert.equal(q.size(), 1, 'a running job still counts as open');
  assert.deepEqual(q.pending(), [], 'claiming is single-consumer: the second phone sees nothing');
}
{
  const q = createPhoneExecQueue();
  assert.throws(
    () => q.enqueue({ code: '   ' }),
    (e) => e instanceof PhoneExecError && e.code === 'bad_request',
  );
  assert.throws(
    () => q.enqueue({}),
    (e) => e.code === 'bad_request',
  );
}
{
  const q = createPhoneExecQueue({ codeLimit: 50 });
  assert.throws(
    () => q.enqueue({ code: 'x'.repeat(100) }),
    (e) => e.code === 'payload_too_large',
  );
  assert.ok(q.enqueue({ code: 'x'.repeat(50) }).jobId, 'the limit itself is accepted');
}
{
  // maxPending counts open jobs; terminal ones free their slot.
  const q = createPhoneExecQueue({ maxPending: 2 });
  const a = q.enqueue({ code: 'a' });
  q.enqueue({ code: 'b' });
  assert.throws(
    () => q.enqueue({ code: 'c' }),
    (e) => e.code === 'queue_full',
  );
  q.pending(); // both running
  q.submitResult({ ...a, ok: true, stdout: 'x' }); // a is done -> one slot free
  const c = q.enqueue({ code: 'c' });
  assert.ok(c.jobId);
}
{
  const q = createPhoneExecQueue();
  const { jobId } = q.enqueue({ code: 'print(1)', source: 'pane' });
  assert.throws(
    () => q.submitResult({ jobId, ok: true, stdout: 'x' }),
    (e) => e.code === 'bad_state',
    'a pending (unclaimed) job cannot take a result',
  );
  assert.throws(
    () => q.submitResult({ jobId: 'nope', ok: true }),
    (e) => e.code === 'not_found',
  );
  q.pending();
  assert.deepEqual(q.submitResult({ jobId, ok: true, stdout: '1\n' }), { state: 'done' });
  assert.throws(
    () => q.submitResult({ jobId, ok: true }),
    (e) => e.code === 'bad_state',
    'a finished job takes exactly one result',
  );
}
{
  // ok:false is a failed job carrying the error text, not a queue error.
  const q = createPhoneExecQueue();
  const { jobId } = q.enqueue({ code: 'boom()' });
  q.pending();
  assert.deepEqual(q.submitResult({ jobId, ok: false, stdout: '', error: 'boom is not defined' }), {
    state: 'failed',
  });
  const st = q.status(jobId);
  assert.equal(st.state, 'failed');
  assert.equal(st.result.error, 'boom is not defined');
  assert.equal(st.result.ok, false);
}
{
  // stdout over the limit is truncated and marked; short output is untouched.
  const q = createPhoneExecQueue({ resultLimit: 50 });
  const { jobId } = q.enqueue({ code: 'x' });
  q.pending();
  q.submitResult({ jobId, ok: true, stdout: 'y'.repeat(200), durationMs: 12 });
  const st = q.status(jobId);
  assert.ok(st.result.stdout.length < 200);
  assert.match(st.result.stdout, /\[truncated\]$/);
  assert.equal(st.result.durationMs, 12);
}
{
  // status of an unknown or pruned id reads 'unknown'; a live job carries its metadata.
  const q = createPhoneExecQueue({ retainTerminalMs: 0 });
  assert.equal(q.status('nope').state, 'unknown');
  const { jobId } = q.enqueue({ code: 'x', source: 'pane' });
  assert.equal(q.status(jobId).state, 'pending');
  assert.equal(q.status(jobId).job.source, 'pane');
  q.pending();
  q.submitResult({ jobId, ok: true, stdout: '' });
  q.sweep(Date.now() + 60_000); // retention 0 -> the terminal record is pruned on the next sweep
  assert.equal(q.status(jobId).state, 'unknown');
}
{
  // Lazy TTLs: a finished job stays readable, a running one whose phone vanished expires.
  const q = createPhoneExecQueue({ pendingTtlMs: 30, runningTtlMs: 30 });
  const a = q.enqueue({ code: 'a' });
  const b = q.enqueue({ code: 'b' });
  q.pending(); // both delivered -> both running
  q.submitResult({ ...a, ok: true, stdout: 'ok' }); // a finishes before the TTL
  await new Promise((r) => setTimeout(r, 40));
  q.enqueue({ code: 'c' }); // the sweep inside enqueue expires b (running, no result)
  assert.equal(q.status(a.jobId).state, 'done', 'a finished job is retained past its TTL');
  assert.equal(q.status(b.jobId).state, 'expired');
  assert.equal(q.status(q.enqueue({ code: 'never claimed' }).jobId).state, 'pending');
}
{
  // Conversation context rides along: the executing phone can route results back to the session
  // the code came from. Non-string or empty context is dropped, oversized context is capped.
  const q = createPhoneExecQueue();
  const { jobId } = q.enqueue({
    code: 'f()',
    source: 'pane',
    sessionId: 'local-abc',
    profile: 'edith',
  });
  const [job] = q.pending();
  assert.equal(job.jobId, jobId);
  assert.equal(job.sessionId, 'local-abc');
  assert.equal(job.profile, 'edith');
  const bare = q.enqueue({ code: 'g()', sessionId: 42, profile: '' });
  const [second] = q.pending().slice(-1);
  assert.equal(second.sessionId, null, 'a non-string session id is dropped');
  assert.equal(second.profile, null, 'an empty profile is dropped');
  const long = q.enqueue({ code: 'h()', sessionId: 's'.repeat(200) });
  assert.equal(q.pending().at(-1).sessionId.length, 128, 'oversized context is capped');
}
{
  // A pending job expires when nobody claims it within the TTL.
  const q = createPhoneExecQueue({ pendingTtlMs: 20 });
  const { jobId } = q.enqueue({ code: 'x' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(q.status(jobId).state, 'expired');
  assert.deepEqual(q.pending(), [], 'expired jobs are never delivered');
}
console.log('phoneexec tests: passed');
