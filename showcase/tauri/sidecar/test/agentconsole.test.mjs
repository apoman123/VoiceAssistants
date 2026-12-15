// The agent console protocol: envelope shape, echo keys, typed error shaping (provider, hermes
// CLI, phone-exec and generic), the app's own jobs/skills views and every bridge view. The data
// dir is isolated before the module graph loads. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// jobs.mjs and skills.mjs resolve their folders at import time: point the data dir somewhere
// empty BEFORE the protocol module (and with it the app's own agent layer) loads.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentconsole-'));
process.env.VOICEASSISTANTS_DATA_DIR = tmp;

const { handleAgentConsole } = await import('../agentconsole.mjs');
const { HermesCliError } = await import('../hermes.mjs');
const { PhoneExecError } = await import('../phoneexec.mjs');
const { ProviderError } = await import('../agenterror.mjs');

// Fake adapters: hermes answers (the app's one agent).
const fakeAdapters = {
  hermes: {
    presence: async () => ({ found: true, version: '0.23.0' }),
    sessions: async () => ({ sessions: [{ id: 's1', title: 'T' }] }),
    chat: async (msg) => {
      if (msg.text === 'explode') throw new HermesCliError('hermes_timeout', 'took too long');
      return { reply: `re:${msg.text}`, sessionId: 's1' };
    },
    skills: async () => ({ skills: [{ name: 'a' }] }),
    cron: async () => ({ cron: { jobs: [], empty: true } }),
  },
};

// The bridges: a phone-exec queue double, a git workspace double and the two voice bridges.
const phoneExec = {
  calls: [],
  enqueue: (job) => {
    phoneExec.calls.push(job);
    return { jobId: 'j1', queued: true };
  },
  status: (id) => ({ jobId: id, state: 'pending' }),
};
const git = {
  status: () => ({ branch: 'main', ahead: 0, behind: 0 }),
  diff: () => ({ diff: 'd' }),
  commit: async () => ({ ok: true, output: 'committed' }),
  push: async () => ({ ok: false, code: 'needs_confirm', message: 'confirm first' }),
  pr: async () => ({ ok: true, output: 'pr' }),
};
const speak = async () => ({ ok: true });
const voiceListen = () => ({ listening: true });
const base = { env: {}, adapters: fakeAdapters, phoneExec, git, speak, voiceListen };

// The envelope and the echo: every answer is {type:'panel', msg:{kind:'agents', view, echo, …}}.
const r1 = await handleAgentConsole({ view: 'providers' }, base);
assert.equal(r1.type, 'panel');
assert.equal(r1.msg.kind, 'agents');
assert.equal(r1.msg.view, 'providers');
assert.equal(r1.msg.providers.length, 1);
const r2 = await handleAgentConsole({ view: 'sessions', provider: 'hermes', limit: 7 }, base);
assert.deepEqual(r2.msg.echo, { provider: 'hermes', limit: 7 });
assert.equal(r2.msg.sessions[0].id, 's1');
// An unknown view falls back to providers; a provider view without a provider is bad_request.
assert.equal((await handleAgentConsole({ view: 'bogus' }, base)).msg.view, 'providers');
assert.equal((await handleAgentConsole({ view: 'sessions' }, base)).msg.error.code, 'bad_request');
// A session delete with no id is a bad request; the delete itself is hermes.mjs's deleteSession,
// tested there, so only the guard and the routing (sessionDelete is a known view) are checked here.
assert.equal(
  (await handleAgentConsole({ view: 'sessionDelete', provider: 'hermes' }, base)).msg.error.code,
  'bad_request',
);

// Typed error shaping: provider errors keep code+message+hint, CLI and queue errors keep theirs,
// and anything unexpected becomes the generic internal state — never a throw into the loop.
const chat = (text) => handleAgentConsole({ view: 'chatSend', provider: 'hermes', text }, base);
assert.equal((await chat('ok')).msg.reply, 're:ok');
assert.deepEqual((await chat('explode')).msg.error, {
  code: 'hermes_timeout',
  message: 'took too long',
});
const badAdapter = {
  hermes: {
    presence: async () => ({ found: true }),
    sessions: async () => {
      throw new Error('something unexpected');
    },
  },
};
const rErr = await handleAgentConsole(
  { view: 'sessions', provider: 'hermes' },
  { ...base, adapters: badAdapter },
);
assert.deepEqual(rErr.msg.error, { code: 'internal', message: 'Unexpected console failure.' });
// An adapter without the chat method: the capability names it, so the answer is unsupported and
// the message names the provider (the panel shows it under the error).
const noChat = {
  hermes: {
    presence: async () => ({ found: true }),
    sessions: async () => ({ sessions: [] }),
  },
};
const rHint = await handleAgentConsole(
  { view: 'chatSend', provider: 'hermes', text: 'hi' },
  { ...base, adapters: noChat },
);
assert.equal(rHint.msg.error.code, 'unsupported');
assert.ok(
  typeof rHint.msg.error.message === 'string' && rHint.msg.error.message.includes('Hermes'),
  'the message names the provider',
);

// The app's own layer: scheduled jobs and skills, from the isolated data dir.
const jobs = await handleAgentConsole({ view: 'appJobs' }, base);
assert.deepEqual(jobs.msg.jobs, []);
assert.equal(jobs.msg.nextDue, null);
const own = await handleAgentConsole({ view: 'appSkills' }, base);
assert.deepEqual(own.msg.skills, []);

// The bridges: speak/voiceListen honor their injected doubles and their off-states; the exec
// queue and the git workspace answer through theirs, and missing doubles are internal errors.
assert.deepEqual((await handleAgentConsole({ view: 'speak', text: 'hi' }, base)).msg, {
  kind: 'agents',
  view: 'speak',
  echo: {},
  spoken: true,
});
assert.equal(
  (
    await handleAgentConsole(
      { view: 'speak', text: 'hi' },
      { ...base, speak: async () => ({ ok: false, reason: 'voice_off' }) },
    )
  ).msg.error.code,
  'voice_off',
);
assert.equal(
  (await handleAgentConsole({ view: 'speak', text: '' }, base)).msg.error.code,
  'bad_request',
);
assert.deepEqual(
  (
    await handleAgentConsole(
      { view: 'voiceListen' },
      { ...base, voiceListen: () => ({ ok: false, reason: 'voice_off' }) },
    )
  ).msg.error.code,
  'voice_off',
);
assert.deepEqual((await handleAgentConsole({ view: 'voiceListen' }, base)).msg.listening, true);
const enq = await handleAgentConsole(
  { view: 'execJobEnqueue', code: '1+1', lang: 'js', sessionId: 's1', profile: 'p' },
  base,
);
assert.equal(enq.msg.jobId, 'j1');
assert.equal(enq.msg.queued, true);
assert.deepEqual(phoneExec.calls[0], {
  code: '1+1',
  lang: 'js',
  source: 'pane',
  sessionId: 's1',
  profile: 'p',
});
const qErr = await handleAgentConsole(
  { view: 'execJobEnqueue', code: 'x' },
  {
    ...base,
    phoneExec: {
      enqueue: () => {
        throw new PhoneExecError('queue_full', 'the queue is full');
      },
      status: () => ({}),
    },
  },
);
assert.deepEqual(qErr.msg.error, { code: 'queue_full', message: 'the queue is full' });
assert.equal(
  (await handleAgentConsole({ view: 'execJobStatus' }, base)).msg.error.code,
  'bad_request',
);
assert.deepEqual(
  (await handleAgentConsole({ view: 'execJobStatus', jobId: 'j9' }, base)).msg.state,
  'pending',
);
assert.deepEqual((await handleAgentConsole({ view: 'gitStatus' }, base)).msg.branch, 'main');
assert.equal((await handleAgentConsole({ view: 'gitDiff', staged: true }, base)).msg.diff, 'd');
assert.deepEqual(
  (await handleAgentConsole({ view: 'gitCommit', message: 'm' }, base)).msg.output,
  'committed',
);
assert.deepEqual(
  (await handleAgentConsole({ view: 'gitPush' }, base)).msg.error.code,
  'needs_confirm',
);
assert.deepEqual((await handleAgentConsole({ view: 'gitPr', title: 't' }, base)).msg.output, 'pr');
const noGit = await handleAgentConsole({ view: 'gitStatus' }, { ...base, git: null });
assert.equal(noGit.msg.error.code, 'internal');
const noQueue = await handleAgentConsole(
  { view: 'execJobEnqueue', code: 'x' },
  { ...base, phoneExec: null },
);
assert.equal(noQueue.msg.error.code, 'internal');

// Missing bridges are typed internal errors, not throws; a failure that is not "off" is
// voice_failed; the git writes honor a missing workspace like gitStatus does.
assert.deepEqual(
  (await handleAgentConsole({ view: 'speak', text: 'hi' }, { ...base, speak: undefined })).msg
    .error,
  { code: 'internal', message: 'Voice output is unavailable.' },
);
assert.deepEqual(
  (await handleAgentConsole({ view: 'voiceListen' }, { ...base, voiceListen: undefined })).msg
    .error,
  { code: 'internal', message: 'Voice input is unavailable.' },
);
assert.equal(
  (
    await handleAgentConsole(
      { view: 'speak', text: 'hi' },
      { ...base, speak: async () => ({ ok: false, reason: 'muted' }) },
    )
  ).msg.error.code,
  'voice_failed',
);
assert.equal(
  (
    await handleAgentConsole(
      { view: 'voiceListen' },
      { ...base, voiceListen: () => ({ ok: false, reason: 'no_mic' }) },
    )
  ).msg.error.code,
  'voice_failed',
);
assert.equal(
  (await handleAgentConsole({ view: 'execJobStatus', jobId: 'j1' }, { ...base, phoneExec: null }))
    .msg.error.code,
  'internal',
);
for (const view of ['gitDiff', 'gitCommit', 'gitPush', 'gitPr']) {
  assert.equal(
    (await handleAgentConsole({ view }, { ...base, git: null })).msg.error.code,
    'internal',
    `${view} without a workspace`,
  );
}

// A ProviderError hint rides through to the message (the panel shows it under the error).
const hintAdapters = {
  hermes: {
    presence: async () => ({ found: true }),
    chat: async () => {
      throw new ProviderError('provider_failed', 'the CLI died', 'run: hermes update');
    },
  },
};
const hinted = await handleAgentConsole(
  { view: 'chatSend', provider: 'hermes', text: 'hi' },
  { ...base, adapters: hintAdapters },
);
assert.deepEqual(hinted.msg.error, {
  code: 'provider_failed',
  message: 'the CLI died',
  hint: 'run: hermes update',
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log('agentconsole tests: passed');
