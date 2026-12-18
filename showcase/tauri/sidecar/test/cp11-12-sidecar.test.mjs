// CP-11 / CP-12, sidecar side: the real sidekick.mjs spawned with a temp HOME and data dir, driven over its stdin
// line protocol with the setup guide's ob_* messages. W6: a first run marks itself onboarded and opens the panel on
// Home instead of the guide — the guide survives as an optional tour (the Setup menu action). R11/R12: the guide's
// sign-in handlers are gone and obState carries the hermes field. The Hermes binary is pointed at a path that does
// not exist, so the spawned sidekick never touches the real CLI or a live gateway (hermes_missing, fail fast).
// No network, no keychain (VOICEASSISTANTS_DATA_DIR puts keys in a test file store), no real keys. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'voiceassistants-setup-'));
const data = path.join(home, 'data');
// The Hermes binary the spawned sidekick may resolve: a path that does not exist, so every
// presence probe fails fast with hermes_missing and nothing ever spawns or attaches.
const NO_HERMES = path.join(
  home,
  'no-hermes',
  process.platform === 'win32' ? 'hermes.exe' : 'hermes',
);

function start() {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    VOICEASSISTANTS_DATA_DIR: data,
    VOICEASSISTANTS_HERMES_BIN: NO_HERMES,
  };
  for (const k of Object.keys(env))
    if (/_API_KEY$|^VOICEASSISTANTS_HANDS$|^VOICEASSISTANTS_AGENT$|^JARVIS_HERMES_/.test(k))
      delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [],
    waiters = [];
  let buf = '',
    raw = '',
    err = '';
  child.stderr.on('data', (d) => {
    err += d;
  });
  child.stdout.on('data', (d) => {
    raw += d;
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      out.push(m);
      for (const w of [...waiters])
        if (w.pred(m)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.res(m);
        }
    }
  });
  return {
    out,
    get raw() {
      return raw;
    },
    get err() {
      return err;
    },
    send: (m) => child.stdin.write(`${JSON.stringify(m)}\n`),
    // Resolves with the first message (already seen after `from`, or still to come) that matches.
    next(pred, what, from = out.length, ms = 15000) {
      const seen = out.slice(from).find(pred);
      if (seen) return Promise.resolve(seen);
      return new Promise((res, rej) => {
        const t = setTimeout(
          () => rej(new Error(`timed out waiting for ${what}\nstderr:\n${err.slice(-2000)}`)),
          ms,
        );
        waiters.push({
          pred,
          res: (m) => {
            clearTimeout(t);
            res(m);
          },
        });
      });
    },
    async stop() {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    },
  };
}
const isState = (m) => m.type === 'onboard' && m.msg?.kind === 'state';
const config = () =>
  JSON.parse(
    fs.readFileSync(path.join(data, 'VoiceAssistantsData', 'Data', 'settings.json'), 'utf8'),
  );
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
// Polls settings.json until `pred` holds (saves can be debounced; a fixed sleep is flaky on a slow CI runner).
async function saved(pred, what) {
  for (let i = 0; i < 200; i++) {
    try {
      if (pred(config())) return config();
    } catch {}
    await settle(50);
  }
  assert.fail(
    `${what}: settings.json is ${fs.existsSync(path.join(data, 'VoiceAssistantsData', 'Data', 'settings.json')) ? JSON.stringify(config()) : 'missing'}`,
  );
}
async function hello(s) {
  const from = s.out.length;
  s.send({ type: 'ob_hello' });
  return (await s.next(isState, 'ob_hello state', from)).msg;
}

const FAKE_KEY = 'sk-cp12-FAKE-0123456789abcdef';
try {
  // CP-11 happy path (W6): a first run does NOT open the guide — it marks itself onboarded and opens the panel on
  // Home (deferred). The guide survives as an optional tour: the Setup menu action opens it, it resumes at the
  // saved step, and finishing still records the setup version. The guide's state carries the hermes field (R12),
  // never sign-in cards.
  {
    const s = start();
    await settle(600);
    assert.ok(
      !s.out.some((m) => m.type === 'onboarding'),
      'CP-11: a first run does not open the setup guide (W6)',
    );
    await s.next((m) => m.type === 'panel_show', 'CP-11: the panel opens once on first run');
    await saved((c) => c.onboarded === true, 'CP-11: the first run is marked onboarded');
    // The boot gateway work fails fast with the typed code (no Hermes in the test env): the push
    // carries it, and the guide's state reads the same gatewayStatus. `from = 0`: the push can
    // land before this wait is registered (it is the sidecar's first message).
    await s.next(
      (m) => m.msg?.view === 'gatewayState' && m.msg.error?.code === 'hermes_missing',
      'CP-11: the gateway fails fast with hermes_missing',
      0,
    );
    const from = s.out.length;
    s.send({ type: 'menu', id: 'setup' });
    await s.next((m) => m.type === 'onboarding', 'CP-11: the tour still opens on demand', from);
    const st = await hello(s);
    assert.equal(st.step, 0, 'CP-11: the tour starts at step 0');
    assert.equal(st.voiceMode, 'classic', 'CP-11: Classic until Live is picked');
    // R12: the guide's Agent step reads the hermes field — no sign-in cards, no connected block.
    assert.equal('oauth' in st, false, 'CP-11: no sign-in cards in the guide state');
    assert.equal('apikey' in st, false, 'CP-11: no key cards in the guide state');
    assert.equal('connected' in st, false, 'CP-11: no connected block in the guide state');
    assert.equal(st.hermes.found, false, 'CP-11: no Hermes binary in the test env');
    assert.equal(st.hermes.version, null);
    assert.equal(st.hermes.gateway.connected, false);
    assert.equal(
      st.hermes.gateway.error?.code,
      'hermes_missing',
      'CP-11: the gateway failed fast, with the typed code',
    );
    s.send({ type: 'ob_step', step: 3 });
    s.send({ type: 'ob_voicemode', mode: 'live' });
    const live = await s.next(
      (m) => isState(m) && m.msg.voiceMode === 'live',
      'CP-11: Live pick echoed in state',
    );
    assert.equal(live.msg.voiceMode, 'live');
    await saved(
      (c) => c.onboardStep === 3 && c.voiceMode === 'live',
      'CP-11: the step and the Live pick are saved as onboardStep and voiceMode',
    );
    await s.stop();

    const again = start();
    await settle(600);
    assert.ok(
      !again.out.some((m) => m.type === 'onboarding'),
      'CP-11: a restart does not reopen the guide (W6 removed the unfinished-setup gate)',
    );
    again.send({ type: 'menu', id: 'setup' });
    await again.next((m) => m.type === 'onboarding', 'CP-11: the tour reopens on demand');
    const back = await hello(again);
    assert.equal(back.step, 3, 'CP-11: the tour resumes at onboardStep');
    assert.equal(back.voiceMode, 'live', 'CP-11: the Live pick survives a restart');
    again.send({ type: 'ob_voicemode', mode: 'classic' });
    await again.next((m) => isState(m) && m.msg.voiceMode === 'classic', 'CP-11: back to Classic');
    again.send({ type: 'ob_done' });
    // The predicate waits for ob_done's own write: onboarded is already true (W6 marked it at
    // first run), so `onboarded === true` alone would resolve on the stale file before the flush.
    const c = await saved(
      (x) => x.onboarded === true && x.onboardStep === 0,
      'CP-11: finishing resets the step',
    );
    assert.equal(c.onboarded, true, 'CP-11: finishing sets onboarded');
    assert.equal(c.onboardStep, 0, 'CP-11: and resets the step');
    assert.ok(c.setupVersion >= 1, 'CP-11: and records the setup version');
    assert.equal(c.voiceMode, 'classic');
    await again.stop();

    const done = start();
    await done.next((m) => m.type === 'menu', 'CP-11: a finished install still starts');
    await settle(800);
    assert.ok(
      !done.out.some((m) => m.type === 'onboarding'),
      'CP-11: a finished install does not reopen the guide',
    );
    await done.stop();
  }

  // CP-11 failure path: out-of-range or junk steps and modes are clamped or ignored, never saved as is.
  {
    const s = start();
    await hello(s);
    s.send({ type: 'ob_step', step: 99 });
    await saved(
      (c) => c.onboardStep === 9,
      'CP-11: a step past the end is clamped to the last one (Find me, step 9 of 0-9)',
    );
    s.send({ type: 'ob_step', step: -4 });
    await saved((c) => c.onboardStep === 0, 'CP-11: a negative step is clamped to 0');
    s.send({ type: 'ob_step', step: 5 });
    await saved((c) => c.onboardStep === 5, 'CP-11: a normal step is saved');
    // From 5, so a junk step that was ignored (left at 5) or saved as is would fail here.
    s.send({ type: 'ob_step', step: 'drop table' });
    await saved((c) => c.onboardStep === 0, 'CP-11: a junk step reads as 0');
    s.send({ type: 'ob_voicemode', mode: 'telepathy' });
    await settle();
    assert.equal((await hello(s)).voiceMode, 'classic', 'CP-11: an unknown voice mode is ignored');
    assert.notEqual(config().voiceMode, 'telepathy');
    await s.stop();
  }

  // CP-12 happy path (R11): the guide's sign-in handlers are gone — a pasted key or a login request is ignored,
  // nothing is saved to the key store, and the fixture itself never appears in what the sidecar prints.
  {
    const s = start();
    await s.next(
      (m) => m.msg?.view === 'gatewayState' && m.msg.error?.code === 'hermes_missing',
      'CP-12: the gateway fails fast with hermes_missing',
      0,
    );
    const st = await hello(s);
    assert.equal('oauth' in st, false, 'CP-12: the guide state carries no sign-in cards');
    assert.equal('apikey' in st, false, 'CP-12: the guide state carries no key cards');
    assert.equal('connected' in st, false, 'CP-12: the guide state carries no connected block');
    assert.equal(st.hermes.found, false, 'CP-12: the hermes field reports the (absent) binary');
    assert.equal(st.hermes.gateway.error?.code, 'hermes_missing');
    const from = s.out.length;
    s.send({ type: 'ob_apikey', provider: 'anthropic', key: `  ${FAKE_KEY}  ` });
    s.send({ type: 'ob_login', provider: 'anthropic' });
    s.send({ type: 'ob_login_cancel' });
    await settle(700);
    assert.ok(
      !s.out
        .slice(from)
        .some((m) => m.type === 'onboard' && (m.msg?.kind === 'login' || m.msg?.kind === 'fish')),
      'CP-12: the removed sign-in handlers answer with nothing',
    );
    const authFile = path.join(home, '.gg', 'auth.json');
    assert.ok(
      !fs.existsSync(authFile) || !fs.readFileSync(authFile, 'utf8').includes(FAKE_KEY),
      'CP-12: a pasted key saves nothing now',
    );
    s.send({ type: 'ob_closed' });
    await settle();
    await s.stop();
    assert.ok(
      !s.raw.includes(FAKE_KEY) && !s.err.includes(FAKE_KEY),
      'CP-12: the pasted fixture is not printed',
    );
  }

  // CP-12 failure path (K2 kept): a voice key that can't be one is refused before any check or save, with a
  // fix-it message and nothing written to the key store or printed.
  {
    const s = start();
    await hello(s);
    const authFile = path.join(home, '.gg', 'auth.json');
    const before = fs.existsSync(authFile) ? fs.readFileSync(authFile, 'utf8') : '';
    const BAD = 'bad key with spaces';
    const from = s.out.length;
    s.send({ type: 'ob_geminikey', key: BAD });
    const said = await s.next(
      (m) => m.type === 'onboard' && m.msg?.kind === 'fish' && m.msg.ok === false,
      'CP-12: bad voice key refused',
      from,
    );
    assert.match(
      said.msg.error,
      /doesn't look like a Gemini key/,
      'CP-12: a malformed key gets a fix-it message',
    );
    await settle();
    assert.equal(
      fs.existsSync(authFile) ? fs.readFileSync(authFile, 'utf8') : '',
      before,
      'CP-12: a refused key writes nothing to the key store',
    );
    const secretsFile = path.join(data, 'VoiceAssistantsData', 'Data', 'test-secrets.json');
    assert.ok(
      !fs.existsSync(secretsFile) || !fs.readFileSync(secretsFile, 'utf8').includes(BAD),
      'CP-12: a refused key is not stored',
    );
    assert.ok(!(await hello(s)).geminiKey, 'CP-12: Gemini voice stays without a key');
    await s.stop();
    assert.ok(
      !s.raw.includes(BAD) && !s.err.includes(BAD),
      'CP-12: a refused key is not printed either',
    );
  }

  // W1/R2 (vm): the voice loop's not-ready note and the legacy {provider:'app'} normalization are the
  // sidekick's own, so they are extracted from source and run against stubs — no spawn, no CLI.
  {
    const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');

    // W1: readyAgent without Hermes returns the install-Hermes note (and still opens the Model page).
    const at = src.indexOf('async function readyAgent()');
    const noteAt = src.indexOf('I opened the Model page.', at);
    assert.ok(at >= 0 && noteAt > at, 'readyAgent carries the install-Hermes note');
    const ifEnd = src.indexOf('\n  }\n', noteAt);
    const readySlice = src.slice(at, ifEnd + 5) + '\n  return "continued";\n}\n';
    const runReady = async (error) => {
      const opened = [];
      const sandbox = {
        resumed: Promise.resolve(),
        voiceKeysLoaded: Promise.resolve(),
        refreshAuth: async () => {},
        effectiveBackend: async () => null,
        ensureModel: () => false,
        openPanel: (t) => opened.push(t),
        gatewayStatus: { connected: false, baseUrl: null, error, at: 0 },
        config: {},
      };
      vm.createContext(sandbox);
      vm.runInContext(readySlice, sandbox);
      const note = await vm.runInContext('readyAgent()', sandbox);
      return { note, opened };
    };
    const a = await runReady({
      code: 'hermes_missing',
      message:
        'Hermes is not installed on this computer. Install it from hermes-agent.nousresearch.com/docs, then refresh.',
    });
    assert.match(
      a.note,
      /^Hermes isn't installed\/connected yet — Hermes is not installed on this computer/,
      'W1: the note is install-Hermes, never "Sign in to an AI provider"',
    );
    assert.ok(a.note.includes('I opened the Model page.'), 'W1: the note says where it opened');
    assert.deepEqual(a.opened, ['model'], 'W1: the Model page still opens');
    const b = await runReady(null);
    assert.match(
      b.note,
      /Hermes is not installed on this computer\. Install it from hermes-agent\.nousresearch\.com\/docs/,
      'W1: with no recorded failure, the note falls back to the install copy',
    );

    // R2: a legacy {provider:'app'} pick reads as auto — Hermes when installed, else null — no crash.
    const ebAt = src.indexOf('async function effectiveBackend()');
    const ebEnd = src.indexOf('\n}\n', ebAt) + 3;
    const ebSlice = src.slice(ebAt, ebEnd);
    const runBackend = async (backend, hermesFound) => {
      const sandbox = {
        config: { agentBackend: backend, hermesProfile: 'p1' },
        hermesAvailable: async () => hermesFound,
      };
      vm.createContext(sandbox);
      vm.runInContext(ebSlice, sandbox);
      const result = await vm.runInContext('effectiveBackend()', sandbox);
      // JSON round-trip: the vm realm's object prototypes differ from the host's, and
      // deepStrictEqual compares prototypes.
      return JSON.parse(JSON.stringify(result));
    };
    assert.deepEqual(
      await runBackend({ provider: 'app' }, true),
      { provider: 'hermes', model: null, profile: 'p1' },
      'R2: legacy {provider:"app"} reads as auto: Hermes when installed',
    );
    assert.equal(
      await runBackend({ provider: 'app' }, false),
      null,
      'R2: legacy app with no Hermes reads as null',
    );
    assert.deepEqual(
      await runBackend(null, true),
      { provider: 'hermes', model: null, profile: 'p1' },
      'R2: no pick means Hermes when installed',
    );
    assert.deepEqual(
      await runBackend({ provider: 'hermes', model: 'm1' }, false),
      { provider: 'hermes', model: 'm1', profile: 'p1' },
      'R2: the hermes pick is explicit',
    );
    assert.equal(await runBackend(null, false), null, 'R2: no Hermes, no pick: null');
  }
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(
  'cp11-12-sidecar: W6 first-run panel, the optional tour, R11/R12 guide state and W1/R2 notes ok',
);
