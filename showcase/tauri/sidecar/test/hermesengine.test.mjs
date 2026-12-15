// hermesengine.test.mjs — the Hermes chat engine: stream-json parsing and one turn through a
// fake child (args, session resume, the model flag, error paths, cancellation). No real CLI runs.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseHermesLine, HermesEngine, chatStream } from '../hermesengine.mjs';
import { agentEvents } from '../agentstream.mjs';

// --- parseHermesLine: the event shapes, and everything else is skipped, never thrown on ---
assert.deepEqual(parseHermesLine(''), null);
assert.deepEqual(parseHermesLine('   '), null);
assert.deepEqual(parseHermesLine('not json at all'), null);
assert.deepEqual(parseHermesLine('{"type":"other"}'), null);
assert.deepEqual(parseHermesLine('{"type":"system","subtype":"init","session_id":"s9"}'), {
  type: 'system',
  sessionId: 's9',
});
assert.deepEqual(parseHermesLine('{"type":"text","text":"hello"}'), {
  type: 'text',
  text: 'hello',
});
assert.deepEqual(parseHermesLine('{"type":"text"}'), { type: 'text', text: '' });
const result = parseHermesLine(
  '{"type":"result","session_id":"s1","exit_code":0,"text":"ok","tokens":{"input":5,"output":2,"total":7}}',
);
assert.deepEqual(result, {
  type: 'result',
  sessionId: 's1',
  exitCode: 0,
  text: 'ok',
  usage: { input: 5, output: 2, total: 7 },
  error: null,
});
assert.equal(
  parseHermesLine('{"type":"result","exit_code":2,"error":"boom"}').error,
  'boom',
  'the result error rides through',
);

// --- the engine through a fake child ---
/** A fake child process: chunked stdout, a stderr emitter, a captured stdin and a scheduled close. */
const fakeChild = (chunks, { exitCode = 0, stderr = '' } = {}) => {
  const child = new EventEmitter();
  child.stdout = {
    setEncoding() {},
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
  child.stderr = {
    setEncoding() {},
    on(_ev, fn) {
      if (stderr) fn(stderr);
    },
  };
  child.stdin = {
    written: '',
    on() {},
    end(text) {
      child.stdin.written = text;
    },
  };
  child.kill = () => {
    child.killed = true;
    child.emit('close', null);
    return true;
  };
  // The engine registers its close listener after draining stdout; a macrotask lands after it.
  setTimeout(() => child.emit('close', exitCode), 0);
  return child;
};

const line = (o) => JSON.stringify(o) + '\n';
const happy = () =>
  fakeChild([
    line({ type: 'system', subtype: 'init', session_id: '' }),
    line({ type: 'text', text: 'Hello' }),
    line({ type: 'result', session_id: 'sess-1', exit_code: 0, text: 'Hello', tokens: {} }),
  ]);

// One turn: the query rides stdin, the text event becomes a text_delta, the session is kept.
{
  const engine = new HermesEngine({ env: {}, spawn: () => happy() });
  const events = [];
  for await (const e of agentEvents(engine.prompt('hi'))) events.push(e);
  assert.deepEqual(events, [
    { type: 'text_delta', text: 'Hello' },
    { type: 'agent_done', totalTurns: 1, totalUsage: undefined },
  ]);
  assert.equal(engine.sessionId, 'sess-1');
  assert.equal(engine.running, false);
}

// The args: chat -Q stream-json, the query on stdin, --source cli on a fresh session, the
// model on -m, and the resume after a turn.
{
  let seenArgs = null;
  let seenQuery = null;
  const engine = new HermesEngine({
    env: {},
    model: 'openai/gpt-6.1-terra',
    spawn: (bin, args) => {
      seenArgs = args;
      const child = happy();
      const realEnd = child.stdin.end;
      child.stdin.end = (text) => {
        seenQuery = text;
        realEnd.call(child.stdin, text);
      };
      return child;
    },
  });
  for await (const _ of agentEvents(engine.prompt('first'))) void _;
  assert.deepEqual(seenArgs, [
    'chat',
    '-Q',
    '--format',
    'stream-json',
    '--query-file',
    '-',
    '--source',
    'cli',
    '-m',
    'openai/gpt-6.1-terra',
  ]);
  assert.equal(seenQuery, 'first');
  for await (const _ of agentEvents(engine.prompt('second'))) void _;
  assert.ok(
    seenArgs.includes('--resume') && seenArgs[seenArgs.indexOf('--resume') + 1] === 'sess-1',
    "the second turn resumes the first turn's session",
  );
}

// The profile pick rides `-p` before the subcommand, the same shape hermes.mjs's chatSend uses.
{
  let seenArgs = null;
  const engine = new HermesEngine({
    env: {},
    profile: 'edith',
    spawn: (bin, args) => {
      seenArgs = args;
      return happy();
    },
  });
  for await (const _ of agentEvents(engine.prompt('hi'))) void _;
  assert.deepEqual(seenArgs.slice(0, 3), ['-p', 'edith', 'chat']);
}

// A result error and a failing exit both end the turn as an error event, with the words to act on.
{
  const engine = new HermesEngine({
    env: {},
    spawn: () =>
      fakeChild([line({ type: 'result', session_id: 's2', exit_code: 2, error: 'gateway down' })]),
  });
  const events = [];
  for await (const e of agentEvents(engine.prompt('hi'))) events.push(e);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'error');
  assert.match(events[0].error.message, /gateway down/);
  assert.equal(engine.sessionId, 's2', 'a failed turn still keeps its session id');
}
{
  const engine = new HermesEngine({
    env: {},
    spawn: () => fakeChild([], { exitCode: 3, stderr: 'bad flag' }),
  });
  const events = [];
  for await (const e of agentEvents(engine.prompt('hi'))) events.push(e);
  assert.equal(events[0].type, 'error');
  assert.match(events[0].error.message, /code 3/);
  assert.match(events[0].error.message, /bad flag/);
}
// A turn that ends without a result is an error, not a silent success.
{
  const engine = new HermesEngine({
    env: {},
    spawn: () => fakeChild([line({ type: 'text', text: 'partial' })]),
  });
  const events = [];
  for await (const e of agentEvents(engine.prompt('hi'))) events.push(e);
  assert.deepEqual(
    events.map((e) => e.type),
    ['text_delta', 'error'],
  );
}

// Garbage between events is skipped; an empty message never spawns.
{
  const engine = new HermesEngine({
    env: {},
    spawn: () =>
      fakeChild([
        'stray output\n',
        line({ type: 'text', text: 'ok' }),
        '{ broken json\n',
        line({ type: 'result', session_id: 's3', exit_code: 0, text: 'ok' }),
      ]),
  });
  const events = [];
  for await (const e of agentEvents(engine.prompt('hi'))) events.push(e);
  assert.deepEqual(
    events.map((e) => e.type),
    ['text_delta', 'agent_done'],
  );
}
{
  let spawned = false;
  const engine = new HermesEngine({
    env: {},
    spawn: () => {
      spawned = true;
      return happy();
    },
  });
  const events = [];
  for await (const e of agentEvents(engine.prompt('   '))) events.push(e);
  assert.equal(spawned, false, 'an empty message does not spawn the CLI');
  assert.equal(events[0].type, 'error');
}

// A cancelled turn kills the child and says so.
{
  const controller = new AbortController();
  controller.abort();
  const engine = new HermesEngine({ env: {}, signal: controller.signal, spawn: () => happy() });
  const events = [];
  for await (const e of agentEvents(engine.prompt('hi'))) events.push(e);
  assert.equal(events[0].type, 'error');
  assert.match(events[0].error.message, /cancelled/i);
}

// --- chatStream: the streaming one-shot chat. --max-turns is a creation-time override, so it
// tags along with a brand-new session but is omitted on resume (the gateway rejects creation
// overrides on resume). The text event streams through onDelta and the turn resolves.
{
  let seenArgs = null;
  const deltas = [];
  const fresh = await chatStream({
    text: 'hi',
    maxTurns: 7,
    env: {},
    spawn: (bin, args) => {
      seenArgs = args;
      return happy();
    },
    onDelta: (d) => deltas.push(d),
  });
  assert.ok(seenArgs.includes('--source') && seenArgs.includes('--max-turns'));
  assert.equal(seenArgs[seenArgs.indexOf('--max-turns') + 1], '7');
  assert.ok(!seenArgs.includes('--resume'), 'a fresh session does not resume');
  assert.deepEqual(deltas, ['Hello']);
  assert.equal(fresh.reply, 'Hello');
  assert.equal(fresh.sessionId, 'sess-1');
}
{
  let resumeArgs = null;
  const resumed = await chatStream({
    sessionId: 'sess-9',
    text: 'again',
    maxTurns: 7,
    env: {},
    spawn: (bin, args) => {
      resumeArgs = args;
      return happy();
    },
  });
  assert.ok(resumeArgs.includes('--resume') && resumeArgs.includes('sess-9'));
  assert.ok(!resumeArgs.includes('--max-turns'), 'resume omits the creation-only --max-turns');
  assert.ok(!resumeArgs.includes('--source'), 'a resume does not restamp the source');
  assert.equal(resumed.reply, 'Hello');
}

// setSignal hands the next turn its abort signal, so cancelling that controller cancels the turn.
{
  const engine = new HermesEngine({ env: {}, spawn: () => happy() });
  const controller = new AbortController();
  engine.setSignal(controller.signal);
  controller.abort();
  const events = [];
  for await (const e of agentEvents(engine.prompt('hi'))) events.push(e);
  assert.equal(
    events.some((e) => e.type === 'text_delta'),
    false,
    'an aborted turn streams no text',
  );
  assert.ok(
    events.some((e) => e.type === 'error'),
    'an aborted turn reports an error instead of running',
  );
}

// The transcript grows one turn at a time: getMessages returns the user prompt and the assistant reply.
{
  const engine = new HermesEngine({ env: {}, spawn: () => happy() });
  for await (const _ of agentEvents(engine.prompt('hi'))) void _;
  assert.deepEqual(engine.getMessages(), [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Hello' },
  ]);
}

console.log('hermesengine tests: passed');
