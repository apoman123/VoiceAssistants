// CP-11 / CP-12, setup guide side: the real onboarding/index.html + onboarding.js run in a linkedom DOM inside
// node:vm, with a fake Tauri invoke that records every message the guide sends the sidecar, and the sidecar's
// replies played back through window.__onboard. Covers the onboarding walk, the Hermes-only Agent step and
// the Replies voice keys. No browser, no app, no network, no real keys. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const ROOT = new URL('../../../onboarding/', import.meta.url);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// One guide, as opened by the app on a Mac with every permission already allowed. pick: the folder the system's
// folder dialog returns; brainAuto: the sidecar answers each ob_brain with ok (false: the test answers itself).
function openGuide({ pick = null, brainAuto = true } = {}) {
  const html = fs
    .readFileSync(new URL('index.html', ROOT), 'utf8')
    .replace(/<script[\s\S]*?<\/script>/g, '');
  const w = parseHTML(html);
  // Jarvis (the Sidekick's drawing kit) and the canvas: anything they're asked for is a harmless no-op.
  const noop = new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : noop),
    apply: () => noop,
    construct: () => noop,
  });
  const sent = [],
    calls = [],
    logs = [];
  const capture = (...a) => logs.push(a.map(String).join(' '));
  const globals = {
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    innerWidth: 800,
    innerHeight: 600,
    devicePixelRatio: 1,
    Jarvis: noop,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    performance,
    Date,
    Math,
    JSON,
    Promise,
    Map,
    Set,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URLSearchParams,
    location: { search: '' },
    navigator: { platform: 'MacIntel', userAgent: 'Macintosh' },
    console: { log: capture, info: capture, warn: capture, error: capture, debug: capture },
    __TAURI__: {
      core: {
        invoke: async (cmd, args) => {
          calls.push(cmd);
          if (cmd === 'sidecar_send') sent.push(JSON.parse(JSON.stringify(args.msg))); // out of the vm realm, so deepEqual compares plain objects
          if (cmd === 'perm_status')
            return {
              type: 'perms',
              mic: 'granted',
              speech: 'granted',
              screen: 'granted',
              accessibility: 'granted',
            };
          if (cmd === 'screen_check') return { seen: true };
          if (cmd === 'pick_folder') return pick;
          if (cmd === 'sidecar_send' && args.msg.type === 'ob_brain' && brainAuto)
            setTimeout(
              () => page.__onboard({ kind: 'brain', ok: true, choice: args.msg.choice }),
              0,
            );
          return undefined;
        },
      },
    },
  };
  // The page's own global (linkedom's window writes through to Node's globalThis, so it is not used as one).
  const page = { ...globals, document: w.document };
  for (const k of [
    'Event',
    'CustomEvent',
    'KeyboardEvent',
    'MouseEvent',
    'Node',
    'HTMLElement',
    'getComputedStyle',
  ])
    if (k in w.window) page[k] = w.window[k];
  page.window = page;
  page.self = page;
  page.addEventListener = () => {};
  page.removeEventListener = () => {};
  w.window.HTMLCanvasElement.prototype.getContext = () => noop;
  w.window.HTMLElement.prototype.focus = function () {};
  // linkedom's <select>.value has no setter: pick the matching option, as a browser does.
  Object.defineProperty(w.window.HTMLSelectElement.prototype, 'value', {
    configurable: true,
    get() {
      return (
        (this.querySelector('option[selected]') ?? this.querySelector('option'))?.getAttribute(
          'value',
        ) ?? ''
      );
    },
    set(v) {
      for (const o of this.querySelectorAll('option'))
        o.toggleAttribute('selected', o.getAttribute('value') === String(v));
    },
  });
  w.window.HTMLElement.prototype.getBoundingClientRect = () => ({
    top: 0,
    left: 0,
    width: 10,
    height: 10,
    right: 10,
    bottom: 10,
  });
  vm.runInContext(fs.readFileSync(new URL('onboarding.js', ROOT), 'utf8'), vm.createContext(page));
  const $ = (id) => w.document.getElementById(id);
  return {
    sent,
    calls,
    logs,
    $,
    doc: w.document,
    reply: (msg) => page.__onboard(msg),
    click: (id) => $(id).dispatchEvent(new page.Event('click')),
    submit: (id) => $(id).dispatchEvent(new page.Event('submit', { cancelable: true })),
    visible: () =>
      [...w.document.querySelectorAll('section.step')].filter((s) => !s.hidden).map((s) => s.id),
    steps: () => sent.filter((m) => m.type === 'ob_step').map((m) => m.step),
  };
}
// What the sidecar's obState() sends (the fields the guide reads). hermes is the Agent step's wire:
// { found, version, gateway: { connected, baseUrl, error } }, error being { code, message } or null.
const state = (over = {}) => ({
  kind: 'state',
  platform: 'darwin',
  step: 0,
  sound: true,
  look: 'jarvis',
  size: 'default',
  voice: true,
  actions: false,
  login: true,
  filesAsked: true,
  replies: 'text',
  voiceMode: 'classic',
  tts: 'fish',
  geminiKey: false,
  geminiVoice: 'Kore',
  liveVoice: 'Kore',
  geminiVoices: [{ id: 'Kore', style: 'Firm' }],
  keys: {
    talk: ['control', 'option'],
    write: ['option', 'command'],
    summon: 'Control+Alt+KeyS',
    snap: 'Control+Alt+KeyA',
  },
  hermes: {
    found: true,
    version: '0.23.0',
    gateway: { connected: true, baseUrl: 'http://hermes.local', error: null },
  },
  voiceModel: null,
  brain: { root: null, desktop: '/Users/sam/Desktop/Sam OS' },
  ...over,
});

// The install copy the Agent step shows when Hermes is missing — word for word, as the guide states it.
const INSTALL =
  'Hermes is not installed on this computer. Install it from hermes-agent.nousresearch.com/docs, then refresh.';

// CP-11 happy path: the guide says hello, opens on the saved step, and walks forward one step at a time to the end;
// each step is reported (ob_step) in order, and Done sends ob_done then hands over to the app (onboarding_finish).
{
  const g = openGuide();
  await tick();
  assert.deepEqual(g.sent[0], { type: 'ob_hello' }, 'CP-11: the guide asks for the state first');
  g.reply(state({ step: 0 }));
  await tick();
  assert.deepEqual(g.visible(), ['step-welcome'], 'CP-11: a fresh setup opens on Welcome');
  assert.deepEqual(g.steps(), [0]);
  for (let n = 0; n < 30 && !g.sent.some((m) => m.type === 'ob_done'); n++) {
    g.click(g.$('next').disabled ? 'skip' : 'next');
    await tick(5);
  }
  const order = [
    'step-welcome',
    'step-perms',
    'step-brain',
    'step-agent',
    'step-voice',
    'step-demo',
    'step-keys',
    'step-chat',
    'step-secondbrain',
    'step-find',
  ];
  assert.deepEqual(
    g.steps(),
    order.map((_, i) => i),
    'CP-11: every step, in order, none skipped or repeated',
  );
  assert.deepEqual(g.visible(), ['step-find'], 'CP-11: ends on Find me');
  assert.ok(
    g.sent.some((m) => m.type === 'ob_done'),
    'CP-11: Done finishes setup',
  );
  assert.deepEqual(
    g.sent.filter((m) => m.type === 'ob_brain'),
    [{ type: 'ob_brain', choice: 'desktop' }],
    'CP-11: going straight through makes the default second brain',
  );
  for (const dead of ['ob_login', 'ob_login_cancel', 'ob_apikey'])
    assert.ok(!g.sent.some((m) => m.type === dead), `CP-11: the guide never sends ${dead}`);
  await tick();
  assert.ok(g.calls.indexOf('onboarding_finish') > -1, 'CP-11: and hands over to the app');
}

// CP-11 resume: a saved step reopens there; Back walks to the step before and forward returns. A step
// past the end (an older, longer guide) opens the last step, not a blank page.
{
  const g = openGuide();
  await tick();
  g.reply(state({ step: 3 }));
  await tick();
  assert.deepEqual(g.visible(), ['step-agent'], 'CP-11: resumes at the saved step (Agent)');
  assert.deepEqual(g.steps(), [3], 'CP-11: without replaying the earlier steps');
  g.click('back');
  await tick(5);
  assert.deepEqual(g.visible(), ['step-brain'], 'CP-11: Back walks to Not a chatbot');
  g.click('next');
  await tick(5);
  assert.deepEqual(g.visible(), ['step-agent'], 'CP-11: and forward returns to the Agent');

  const h = openGuide();
  await tick();
  h.reply(state({ step: 42 }));
  await tick();
  assert.deepEqual(h.visible(), ['step-find'], 'CP-11: an out-of-range saved step is clamped');
}

// The Connect AI step is gone for good: no 'ai' entry in the step list, no sign-in cards or key fields
// in the page, and no trace of the removed ob_login / ob_login_cancel / ob_apikey actions.
{
  const src = fs.readFileSync(new URL('onboarding.js', ROOT), 'utf8');
  assert.ok(!/name: 'ai',/.test(src), "the step list has no 'ai' step");
  assert.ok(!/ob_login|ob_apikey/.test(src), 'the guide has no removed login or key actions');
  const g = openGuide();
  await tick();
  assert.equal(g.$('step-ai'), null, 'the Connect AI section is gone from the page');
  for (const id of [
    'providers',
    'key-providers',
    'key-form',
    'key-input',
    'key-save',
    'key-label',
    'key-link',
    'key-toggle',
    'login-error',
    'ai-version',
    'ai-lead',
  ])
    assert.equal(g.$(id), null, `#${id} went with the step`);
}

// The Agent step renders obState().hermes: the version and a lit gateway when connected; the install
// copy with a Retry when Hermes is missing — not found, or the gateway said hermes_missing; any other
// gateway error shows the sidecar's own words, verbatim. Retry re-probes with ob_hello, and the fresh
// state re-renders the step.
{
  const retryIn = (x) =>
    [...x.$('agent-rows').querySelectorAll('button')].find((b) => b.textContent === 'Retry');

  // Found and connected: the version, the light, Continue unlocked.
  const g = openGuide();
  await tick();
  g.reply(state({ step: 3 }));
  await tick();
  assert.deepEqual(g.visible(), ['step-agent'], 'the Agent step is step 3');
  assert.match(g.$('agent-lead').textContent, /0\.23\.0/, 'the found version shows');
  assert.ok(g.$('agent-rows').textContent.includes('Found'), 'Hermes shows as found');
  assert.ok(g.$('agent-rows').textContent.includes('Connected'), 'the gateway light is on');
  assert.equal(g.$('agent-error').hidden, true, 'no error line');
  assert.equal(g.$('next').disabled, false, 'connected: Continue unlocks');

  // Not found: the install copy, word for word, with a Retry that re-probes.
  const m = openGuide();
  await tick();
  m.reply(
    state({
      step: 3,
      hermes: {
        found: false,
        version: null,
        gateway: { connected: false, baseUrl: null, error: null },
      },
    }),
  );
  await tick();
  assert.equal(m.$('agent-lead').textContent, INSTALL, 'the install copy shows verbatim');
  assert.equal(m.$('next').disabled, true, 'missing Hermes: Continue waits');
  assert.ok(retryIn(m), 'Retry offers the way out');
  retryIn(m).onclick();
  assert.deepEqual(m.sent.at(-1), { type: 'ob_hello' }, 'Retry re-probes with ob_hello');
  // The sidecar answers with a fresh state, and the step re-renders on it.
  m.reply(state({ step: 3 }));
  await tick();
  assert.match(m.$('agent-lead').textContent, /0\.23\.0/, 'the fresh state re-renders the step');
  assert.equal(m.$('next').disabled, false, 'and Continue unlocks');

  // The gateway reporting hermes_missing reads the same as not being found.
  const h = openGuide();
  await tick();
  h.reply(
    state({
      step: 3,
      hermes: {
        found: true,
        version: '0.23.0',
        gateway: {
          connected: false,
          baseUrl: null,
          error: { code: 'hermes_missing', message: 'hermes was not found' },
        },
      },
    }),
  );
  await tick();
  assert.equal(h.$('agent-lead').textContent, INSTALL, 'hermes_missing shows the install copy');
  assert.equal(h.$('agent-error').hidden, true, 'not the sidecar message');
  assert.ok(retryIn(h), 'with its Retry');

  // Any other gateway error: the sidecar's own words, verbatim — never parsed.
  const why = 'The dashboard is not a Hermes server (no session token).';
  const e = openGuide();
  await tick();
  e.reply(
    state({
      step: 3,
      hermes: {
        found: true,
        version: '0.23.0',
        gateway: {
          connected: false,
          baseUrl: null,
          error: { code: 'token_missing', message: why },
        },
      },
    }),
  );
  await tick();
  assert.equal(e.$('agent-error').textContent, why, 'the sidecar message shows verbatim');
  assert.equal(e.$('next').disabled, true, 'gateway down: Continue waits');
  assert.ok(retryIn(e), 'with its Retry');
}

// The intro chat's no-brain line is install-Hermes copy, not sign-in copy.
{
  const g = openGuide();
  await tick();
  g.reply(state({ step: 7 }));
  await tick();
  assert.deepEqual(g.visible(), ['step-chat'], 'the chat is step 7');
  g.reply({ kind: 'chat_state', status: 'no_model' });
  await tick(5);
  assert.match(g.$('chat-lead').textContent, /Install Hermes/, 'the no_model line installs Hermes');
  assert.ok(
    !/Connect an AI account/.test(g.$('chat-lead').textContent),
    'and not the old sign-in line',
  );
}

// K2: the Replies step's voice keys are untouched — picking Voice without a key opens the Fish field,
// the affiliate link is still there, and the key saves as ob_fishkey.
{
  const g = openGuide();
  await tick();
  g.reply(state({ step: 4 }));
  await tick();
  assert.deepEqual(g.visible(), ['step-voice'], 'Replies is step 4');
  const voice = [...g.$('replies').querySelectorAll('button')].find((b) =>
    b.textContent.startsWith('Voice'),
  );
  voice.onclick();
  await tick(5);
  assert.equal(g.$('fish-form').hidden, false, 'voice without a key opens the key field');
  assert.ok(g.$('fish-link').textContent.includes('affiliate'), 'the key link is still there');
  g.$('fish-input').value = 'fish-key-fixture';
  g.submit('fish-form');
  assert.deepEqual(
    g.sent.at(-1),
    { type: 'ob_fishkey', key: 'fish-key-fixture' },
    'the voice key still saves as ob_fishkey',
  );
  assert.equal(g.$('fish-input').value, '', 'and the field is cleared');
}

// Your second brain: just before Find me. Create one on the Desktop is picked by default (where it goes shown),
// and Continue makes it (ob_brain), waiting for the sidecar before moving on.
{
  const g = openGuide({ brainAuto: false });
  await tick();
  g.reply(state({ step: 8 }));
  await tick();
  assert.deepEqual(g.visible(), ['step-secondbrain'], 'the second brain step is step 8');
  assert.match(g.$('h-secondbrain').textContent, /Your second brain/);
  const radios = [...g.$('brain-choices').querySelectorAll('[role="radio"]')];
  assert.deepEqual(
    radios.map((b) => b.querySelector('span').textContent),
    ['Create one on the Desktop', 'Use an existing folder', 'Skip for now'],
    'three choices',
  );
  assert.deepEqual(
    radios.map((b) => b.getAttribute('aria-checked')),
    ['true', 'false', 'false'],
    'Create one on the Desktop is picked by default',
  );
  assert.match(radios[0].textContent, /Desktop\/Sam OS/, 'and says where it goes');
  assert.equal(g.$('next').disabled, false, 'the default is ready to go');
  g.click('next');
  assert.deepEqual(g.sent.at(-1), { type: 'ob_brain', choice: 'desktop' }, 'Continue makes it');
  assert.equal(g.$('next').disabled, true, 'and waits while it is made');
  await tick(5);
  assert.deepEqual(g.visible(), ['step-secondbrain'], 'without moving on yet');
  g.reply({
    kind: 'brain',
    ok: true,
    choice: 'desktop',
    root: '/Users/sam/Desktop/Sam OS',
    made: [],
    kept: [],
  });
  await tick(5);
  assert.deepEqual(g.visible(), ['step-find'], 'made: on to Find me');
}

// Use an existing folder: Continue waits for a folder, Choose Folder opens the system's dialog, a folder the sidecar
// refuses shows its reason and stays; Skip for now sends skip and moves on.
{
  const g = openGuide({ brainAuto: false, pick: '/Users/sam/Notes' });
  await tick();
  g.reply(state({ step: 8 }));
  await tick();
  const radio = (name) =>
    [...g.$('brain-choices').querySelectorAll('[role="radio"]')].find((b) =>
      b.textContent.startsWith(name),
    );
  radio('Use an existing folder').onclick();
  assert.equal(radio('Use an existing folder').getAttribute('aria-checked'), 'true');
  assert.equal(g.$('brain-pick').hidden, false, 'the folder row shows');
  assert.equal(g.$('next').disabled, true, 'no folder yet: Continue waits');
  g.click('brain-choose');
  await tick();
  assert.ok(g.calls.includes('pick_folder'), 'Choose Folder opens the folder dialog');
  assert.match(
    g.$('brain-folder').textContent,
    /\/Users\/sam\/Notes/,
    'and shows the folder chosen',
  );
  assert.equal(g.$('next').disabled, false, 'a folder: Continue unlocks');
  g.click('next');
  assert.deepEqual(
    g.sent.at(-1),
    { type: 'ob_brain', choice: 'existing', root: '/Users/sam/Notes' },
    'Continue saves the chosen folder',
  );
  g.reply({
    kind: 'brain',
    ok: false,
    error: 'The second brain folder has to be inside your home folder.',
  });
  await tick(5);
  assert.deepEqual(g.visible(), ['step-secondbrain'], 'refused: stays on the step');
  assert.equal(g.$('brain-error').hidden, false);
  assert.match(g.$('brain-error').textContent, /inside your home folder/, "in the sidecar's words");
  assert.equal(g.$('next').disabled, false, 'ready to try again');
  radio('Skip for now').onclick();
  assert.equal(g.$('brain-pick').hidden, true, 'Skip hides the folder row');
  assert.equal(g.$('brain-error').hidden, true, 'and the old error');
  g.click('next');
  assert.deepEqual(
    g.sent.at(-1),
    { type: 'ob_brain', choice: 'skip' },
    'Skip for now saves nothing',
  );
  g.reply({ kind: 'brain', ok: true, choice: 'skip' });
  await tick(5);
  assert.deepEqual(g.visible(), ['step-find']);

  // Back on it with one already saved (a resumed setup): that folder, picked.
  const h = openGuide();
  await tick();
  h.reply(
    state({ step: 8, brain: { root: '/Users/sam/Notes', desktop: '/Users/sam/Desktop/Sam OS' } }),
  );
  await tick();
  const checked = [...h.$('brain-choices').querySelectorAll('[role="radio"]')].find(
    (b) => b.getAttribute('aria-checked') === 'true',
  );
  assert.match(
    checked.textContent,
    /^Use an existing folder/,
    'a saved one opens as Use an existing folder',
  );
  assert.match(h.$('brain-folder').textContent, /\/Users\/sam\/Notes/, 'with its folder');
  assert.equal(h.$('next').disabled, false);
}
console.log('cp11-12-guide: CP-11 onboarding flow, the Agent step and the voice keys ok');
