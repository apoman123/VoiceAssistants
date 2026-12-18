// The Model page's Provider keys group (showcase/panel/panel.js) under a fake DOM and a fake
// Tauri bridge: the wire contract (method/params/echo per ask, profile scoped), the env.list ask
// on page draw, the loading / empty / error states, channel-managed rows hidden, presence dots and
// the server's masked sentinel, the Set flow (never pre-filled, empty and mask-shaped values
// refused locally with ZERO sends, the immediate-save note + refetch, the 400 detail keeping the
// typed text, Retry), the Check flow (spinner, accepted / refused / unreachable / unprobed
// verdicts, the 25 s typed give-up), the Remove two-step (arm, 4 s disarm, send, found:false and
// not_found stale refetches, typed error + Retry), the in-flight guards, the AgentsConsole
// isolation of the gwenv.* echoes, and the security pin: the fixture secret rides its ask params
// and no rendered text, ever. Run: node test/envkeyspanel.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');

// --- the fake DOM: enough of it for the panel IIFE to boot and the Model page to draw ----------
/** One fake element: props, listeners, attributes, children and the text walk assertions use. */
const fakeNode = (tag, body) => {
  const classes = new Set();
  const node = {
    tagName: String(tag).toUpperCase(),
    children: [],
    listeners: {},
    attributes: {},
    dataset: {},
    hidden: false,
    value: '',
    disabled: false,
    title: '',
    offsetWidth: 0,
    offsetHeight: 0,
    clientHeight: 0,
    scrollTop: 0,
    style: { setProperty() {} },
    _text: '',
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c);
        else classes.delete(c);
        return on;
      },
    },
    get className() {
      return [...classes].join(' ');
    },
    set className(v) {
      classes.clear();
      String(v)
        .split(/\s+/)
        .filter(Boolean)
        .forEach((c) => classes.add(c));
    },
    get textContent() {
      return (
        node._text +
        node.children.map((c) => (typeof c === 'string' ? c : (c?.textContent ?? ''))).join('')
      );
    },
    set textContent(v) {
      node._text = String(v);
      node.children = [];
    },
    setAttribute(k, v) {
      node.attributes[k] = String(v);
    },
    getAttribute(k) {
      return node.attributes[k] ?? null;
    },
    removeAttribute(k) {
      delete node.attributes[k];
    },
    addEventListener(type, fn) {
      node.listeners[type] = fn;
    },
    append(...kids) {
      for (const k of kids) if (k != null && k !== false) node.children.push(k);
    },
    replaceChildren(...kids) {
      node.children = [];
      node._text = '';
      node.append(...kids);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => body,
    focus() {},
    getClientRects: () => [],
    remove() {},
    /** Every descendant element, in order. */
    walk(out = []) {
      for (const c of node.children) {
        if (c?.walk) (out.push(c), c.walk(out));
        else if (c) out.push(c);
      }
      return out;
    },
  };
  return node;
};

// The state the sidecar sends: enough for head(), Home and the Model page to draw.
const STATE = {
  version: '9.9.9',
  os: 'win',
  name: 'Jarvis',
  busy: false,
  canNew: true,
  status: { state: 'ready', text: 'All clear' },
  model: { name: 'test-model' },
  update: {
    available: null,
    checking: false,
    result: null,
    done: null,
    installing: false,
    page: null,
  },
  look: 'jarvis',
  size: 'default',
  agents: [
    { id: 'hermes', found: true, version: '1.2.3', profiles: [{ name: 'work', current: true }] },
  ],
  chatBackend: { provider: 'hermes', profile: 'work' },
  hermesHome: null,
  recent: [],
  usage: null,
};

// The gateway's own env rows (the sidecar's shape: name attached from the key, the server's
// «redacted:…» sentinel verbatim, channel_managed rows the app hides).
const VARS = [
  {
    name: 'OPENAI_API_KEY',
    is_set: true,
    redacted_value: '«redacted:sk-T...9xyz»',
    description: 'OpenAI key for the chat',
    url: 'https://platform.openai.com/api-keys',
    category: 'provider',
    is_password: true,
    provider: 'openai',
    provider_label: 'OpenAI',
    channel_managed: false,
    provider_primary: true,
    advanced: false,
    custom: false,
  },
  {
    name: 'OPENAI_BASE_URL',
    is_set: false,
    redacted_value: null,
    description: 'Base URL override',
    url: null,
    category: 'provider',
    is_password: false,
    provider: 'openai',
    provider_label: 'OpenAI',
    channel_managed: false,
    provider_primary: false,
    advanced: true,
    custom: false,
  },
  {
    name: 'TELEGRAM_BOT_TOKEN',
    is_set: true,
    redacted_value: '«redacted:1234...5678»',
    description: 'Telegram bot token',
    url: null,
    category: 'channel',
    is_password: true,
    provider: 'telegram',
    provider_label: 'Telegram',
    channel_managed: true,
  },
  {
    name: 'DEEPSEEK_API_KEY',
    is_set: false,
    redacted_value: null,
    description: 'DeepSeek key',
    url: null,
    category: 'provider',
    is_password: true,
    provider: 'deepseek',
    provider_label: 'DeepSeek',
    channel_managed: false,
  },
  {
    name: 'MY_TOKEN',
    is_set: false,
    redacted_value: null,
    description: 'A key from the .env',
    url: null,
    category: 'custom',
    is_password: true,
    provider: null,
    provider_label: null,
    channel_managed: false,
    custom: true,
  },
];

/** Boots panel.js in a vm and returns the handles the tests drive it with. */
const setup = () => {
  const sent = [];
  const timers = new Map();
  let nextTimer = 1;
  const byId = new Map();
  const node = (id) => {
    if (!byId.has(id)) byId.set(id, fakeNode('div', body));
    return byId.get(id);
  };
  const body = fakeNode('div', null);
  const side = fakeNode('nav', body);
  const sandbox = {
    console,
    document: {
      activeElement: null,
      hidden: false,
      title: '',
      createElement: (tag) => fakeNode(tag, body),
      getElementById: (id) => node(id),
      querySelector: (sel) => (sel === '.side' ? side : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    setTimeout: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms, interval: true });
      return id;
    },
    clearInterval: (id) => timers.delete(id),
    requestAnimationFrame: () => 0,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({ updates: [] }) }),
    getComputedStyle: () => ({ rowGap: '0px' }),
    CSS: { escape: (s) => String(s) },
    devicePixelRatio: 1,
    navigator: { platform: 'TestNode' },
  };
  sandbox.window = {
    __TAURI__: { core: { invoke: (cmd, { msg }) => (sent.push(msg), Promise.resolve()) } },
  };
  vm.runInNewContext(code, sandbox);
  const win = sandbox.window;
  const pane = () => node('pane-model');
  /** Finds a node by its data-k. */
  const byK = (k) =>
    pane()
      .walk()
      .find((n) => n.attributes?.['data-k'] === k) ?? null;
  /** Cross-realm objects don't deepEqual host literals: serialise first. */
  const plain = (o) => JSON.parse(JSON.stringify(o ?? null));
  return {
    win,
    sent,
    timers,
    plain,
    /** The visible model pane's whole text. */
    text: () => pane().textContent,
    /** Every element in the pane, in order. */
    nodes: () => pane().walk(),
    /** Finds a node by its data-k. */
    byK,
    /** Finds a key row (<li class="env-item">) by the name it shows. */
    row: (name) =>
      pane()
        .walk()
        .find((n) => n.classList?.contains('env-item') && (n.textContent ?? '').includes(name)) ??
      null,
    noteText: () => node('note').textContent,
    /** The gateway asks sent for one method, in order. */
    gw: (method) => sent.filter((m) => m.type === 'hermes_gateway' && m.method === method),
    /** Injects a gatewayRpc reply. */
    reply: (echo, extra) => win.__panel({ kind: 'agents', view: 'gatewayRpc', echo, ...extra }),
    click: (n) => {
      assert.ok(n, 'the control exists');
      n.listeners.click?.({ target: n, preventDefault() {}, stopPropagation() {} });
    },
    /** Types into an input by its data-k (firing its input listener). */
    setInput: (k, v) => {
      const n = byK(k);
      assert.ok(n, `the input ${k} exists`);
      n.value = v;
      n.listeners.input?.({ target: n });
    },
    /** Chooses an option in a select by its data-k (firing its change listener). */
    pick: (k, v) => {
      const n = byK(k);
      assert.ok(n, `the select ${k} exists`);
      n.value = v;
      n.listeners.change?.({ target: n });
    },
    /** Fires every pending timer whose delay is at most `ms`. */
    fireTimers: (ms = Infinity) => {
      for (const [id, t] of [...timers]) {
        if (t.ms <= ms) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    /** Opens the panel with state, then the Model page. */
    openModel() {
      win.__panel({ kind: 'state', state: STATE });
      win.__jarvisTab('model');
    },
  };
};
/** Answers the list ask with the fixture vars (cloned: the fixture must stay pristine). */
const withVars = (s, vars = VARS) =>
  s.reply('gwenv.list', {
    method: 'env.list',
    result: { vars: vars.map((v) => ({ ...v })) },
  });

// --- the wire contract: the page draw reads the keys, the Hermes picks are untouched ------------
{
  const s = setup();
  s.openModel();
  const asks = s.sent.filter((m) => m.type === 'hermes_gateway');
  assert.equal(asks.length, 1, 'the Models page sends exactly one gateway ask');
  assert.deepEqual(s.plain(asks[0]), {
    type: 'hermes_gateway',
    method: 'env.list',
    params: { profile: 'work' },
    echo: 'gwenv.list',
  });
  assert.ok(s.byK('hermesprofile'), "the Hermes group's profile pick still renders");
  assert.match(s.text(), /Reading provider keys…/, 'the loading state shows while the list is out');
  withVars(s);
  assert.match(s.text(), /OpenAI/, 'the set provider gets a card');
  const held = s.gw('env.list').length;
  s.win.__jarvisTab('home');
  s.win.__jarvisTab('model');
  assert.equal(s.gw('env.list').length, held, 'no re-read while the held list is fresh');
  // A moved profile pick re-reads with the new profile.
  s.win.__panel({
    kind: 'state',
    state: { ...STATE, chatBackend: { provider: 'hermes', profile: 'other' } },
  });
  assert.ok(s.gw('env.list').length > held, 'a profile switch re-reads the list');
  assert.equal(s.gw('env.list').at(-1).params.profile, 'other');
}

// --- the rows: cards, hidden channel rows, presence, sentinel, meta words, the picker ----------
{
  const s = setup();
  s.openModel();
  withVars(s);
  assert.match(s.text(), /Provider keys/);
  assert.match(s.text(), /stored in the profile's \.env/, 'the group says where keys live');
  // Channel-managed rows never render — the app has no Channels UI.
  assert.ok(!/TELEGRAM_BOT_TOKEN/.test(s.text()), 'channel-managed rows are hidden');
  // Cards: the set provider and the custom keys; an unset provider waits for the pick.
  assert.ok(s.byK('env-provider:openai'), 'the set provider gets a card');
  assert.ok(s.byK('env-provider:custom'), 'custom keys get their card');
  assert.ok(!s.byK('env-provider:deepseek'), 'an unset provider has no card until picked');
  assert.match(s.text(), /Custom keys/);
  // The set row: presence light on, the server's sentinel verbatim in a dir=auto chip, main.
  const row = s.row('OPENAI_API_KEY');
  assert.ok(row, 'the set row renders');
  assert.ok(
    row.walk().some((n) => n.classList?.contains('led') && n.classList.contains('on')),
    'the presence light is on for a set key',
  );
  const chip = row.walk().find((n) => n.classList?.contains('env-preview'));
  assert.ok(chip, 'the masked preview chip renders');
  assert.equal(chip.textContent, '«redacted:sk-T...9xyz»', 'the sentinel renders verbatim');
  assert.equal(chip.dir, 'auto');
  assert.ok(
    row.walk().some((n) => n.classList?.contains('env-badge') && n.textContent === 'main'),
    "the primary credential is chipped 'main'",
  );
  assert.match(row.textContent, /OpenAI key for the chat/, 'the description rides on the row');
  // The unset sibling: 'not set', advanced, and no Remove; the set row offers Replace + Remove.
  const base = s.row('OPENAI_BASE_URL');
  assert.match(base.textContent, /not set/);
  assert.match(base.textContent, /advanced/);
  assert.equal(s.byK('env-set:OPENAI_BASE_URL').textContent, 'Set');
  assert.equal(s.byK('env-set:OPENAI_API_KEY').textContent, 'Replace', 'a set row offers Replace');
  assert.ok(!s.byK('env-remove:OPENAI_BASE_URL'), 'an unset row has no Remove');
  assert.ok(s.byK('env-remove:OPENAI_API_KEY'), 'a set row offers Remove');
  // The url rides the row (the panel cannot open links itself, so it shows the address).
  assert.match(s.text(), /platform\.openai\.com/);
  // Custom rows: set/remove only — never a Check (unprobed by definition).
  assert.ok(s.byK('env-set:MY_TOKEN'));
  assert.ok(!s.byK('env-check:MY_TOKEN'), 'custom keys are never probed');
  // The picker reveals an unset provider's card — with no fetch, the list is held.
  const asks = s.gw('env.list').length;
  s.pick('env-provider-pick', 'deepseek');
  assert.ok(s.byK('env-provider:deepseek'), 'the pick reveals the unset provider');
  assert.ok(s.byK('env-set:DEEPSEEK_API_KEY'), 'its row offers Set');
  assert.equal(s.gw('env.list').length, asks, 'the pick does not fetch');
}

// --- the list states: empty, error + Retry, and the recovery ----------------------------------------------------------------
{
  const s = setup();
  s.openModel();
  s.reply('gwenv.list', { method: 'env.list', result: { vars: [] } });
  assert.match(s.text(), /No provider keys configured for this profile\./);
  assert.ok(!s.byK('env-list-retry'), 'an empty list is not an error');
  // A refused read renders the typed message with a Retry that re-sends.
  s.reply('gwenv.list', {
    method: 'env.list',
    error: { code: 'rest_unreachable', message: 'the gateway could not be reached.' },
  });
  assert.match(s.text(), /could not be reached/);
  assert.ok(s.byK('env-list-retry'));
  const asks = s.gw('env.list').length;
  s.click(s.byK('env-list-retry'));
  assert.equal(s.gw('env.list').length, asks + 1, 'Retry re-sends the list ask');
  withVars(s);
  assert.match(s.text(), /OPENAI_API_KEY/, 'the retry recovers the list');
}

// --- Set: never pre-filled, local refusals with ZERO sends, the wire, the guards, the note -----
{
  const s = setup();
  s.openModel();
  withVars(s);
  const KEY = 'sk-…';
  // The editor opens EMPTY on a set row too — a masked preview is never pre-filled.
  s.click(s.byK('env-set:OPENAI_API_KEY'));
  const inp = s.byK('env-input:OPENAI_API_KEY');
  assert.ok(inp, 'the inline editor opens');
  assert.equal(inp.value, '', 'the input starts empty');
  assert.equal(inp.type, 'password', 'is_password rows type a password');
  assert.equal(inp.placeholder, 'Paste the key');
  // An empty value is refused locally: an inline hint, ZERO sends.
  s.click(s.byK('env-save:OPENAI_API_KEY'));
  assert.equal(s.gw('env.setKey').length, 0, 'an empty value sends nothing');
  assert.match(s.text(), /key value is required/);
  // Mask-shaped values are refused locally too — every shape, ZERO sends.
  for (const bad of ['«redacted:sk-p...7890»', '«redacted-secret»', '***', 'abcd...efgh']) {
    s.setInput('env-input:OPENAI_API_KEY', bad);
    s.click(s.byK('env-save:OPENAI_API_KEY'));
    assert.equal(s.gw('env.setKey').length, 0, `a masked preview sends nothing: ${bad}`);
    assert.match(s.text(), /masked preview/);
  }
  // The real value: one ask, exact params, and the section held while it runs.
  s.setInput('env-input:OPENAI_API_KEY', KEY);
  s.click(s.byK('env-save:OPENAI_API_KEY'));
  assert.deepEqual(s.plain(s.gw('env.setKey').at(-1)), {
    type: 'hermes_gateway',
    method: 'env.setKey',
    params: { name: 'OPENAI_API_KEY', value: KEY, profile: 'work' },
    echo: 'gwenv.set',
  });
  s.click(s.byK('env-save:OPENAI_API_KEY'));
  assert.equal(s.gw('env.setKey').length, 1, 'the in-flight guard holds the save');
  s.click(s.byK('env-set:OPENAI_BASE_URL'));
  assert.ok(!s.byK('env-input:OPENAI_BASE_URL'), 'the in-flight guard holds the editor');
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  assert.equal(s.gw('env.validateKey').length, 0, 'the in-flight guard holds the check');
  assert.equal(s.byK('env-save:OPENAI_API_KEY').disabled, true, 'Save is held while it runs');
  // A typed error keeps the typed text and offers a Retry that re-sends it.
  s.reply('gwenv.set', {
    method: 'env.setKey',
    error: { code: 'bad_request', message: "'OPENAI_API_KEY' is not a valid name." },
  });
  assert.match(s.text(), /not a valid name/, 'the 400 detail renders');
  assert.ok(s.byK('env-save-retry'));
  assert.equal(s.byK('env-input:OPENAI_API_KEY').value, KEY, 'the refused save keeps the text');
  s.click(s.byK('env-save-retry'));
  assert.equal(s.gw('env.setKey').length, 2, 'Retry re-sends the save');
  // Success: the editor closes, one line says the save is immediate, the list is re-read.
  s.reply('gwenv.set', {
    method: 'env.setKey',
    result: { ok: true, key: 'OPENAI_API_KEY', config_updates: [] },
  });
  assert.match(s.noteText(), /Saved — the gateway uses the new key right away\./);
  assert.ok(!s.byK('env-input:OPENAI_API_KEY'), 'the editor closed after the save');
  assert.ok(s.gw('env.list').length >= 2, 'the list is re-read after the write');
  assert.ok(!s.byK('env-save-retry'), 'the error line clears on success');
}

// --- Check: the spinner, the verdicts, the wire, the in-flight guard ------------------------------------------
{
  const s = setup();
  s.openModel();
  withVars(s);
  const KEY = 'sk-…';
  // Check with nothing typed: the editor opens with a hint, ZERO sends.
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  assert.equal(s.gw('env.validateKey').length, 0, 'a check with no draft sends nothing');
  assert.match(s.text(), /Paste the key first/);
  assert.ok(s.byK('env-input:OPENAI_API_KEY'), 'Check opens the editor');
  // A mask-shaped draft is refused locally too, ZERO sends.
  s.setInput('env-input:OPENAI_API_KEY', '«redacted:sk-T...9xyz»');
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  assert.equal(s.gw('env.validateKey').length, 0, 'a masked draft sends nothing');
  assert.match(s.text(), /masked preview/);
  s.setInput('env-input:OPENAI_API_KEY', KEY);
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  assert.deepEqual(s.plain(s.gw('env.validateKey').at(-1)), {
    type: 'hermes_gateway',
    method: 'env.validateKey',
    params: { name: 'OPENAI_API_KEY', value: KEY, profile: 'work' },
    echo: 'gwenv.validate',
  });
  // The spinner while the probe runs, and the row held.
  assert.match(s.text(), /Checking…/);
  assert.equal(s.byK('env-check:OPENAI_API_KEY').disabled, true);
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  assert.equal(s.gw('env.validateKey').length, 1, 'the in-flight guard holds the check');
  // Accepted, with the models the provider advertised.
  s.reply('gwenv.validate', {
    method: 'env.validateKey',
    result: { ok: true, reachable: true, message: '', models: ['gpt-4o', 'gpt-4o-mini'] },
  });
  assert.match(s.text(), /Reachable — 2 models advertised\./);
  assert.match(s.text(), /gpt-4o, gpt-4o-mini/);
  // Refused: the server's fixed message in the danger tone.
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  s.reply('gwenv.validate', {
    method: 'env.validateKey',
    result: { ok: false, reachable: true, message: 'The provider rejected this key.' },
  });
  const bad = s
    .row('OPENAI_API_KEY')
    .walk()
    .find((n) => n.classList?.contains('env-check-bad'));
  assert.ok(bad, 'a refused key renders in the danger tone');
  assert.match(bad.textContent, /rejected this key/);
  // Unreachable: a warning, and the save still stands.
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  s.reply('gwenv.validate', {
    method: 'env.validateKey',
    result: { ok: false, reachable: false, message: '' },
  });
  const warn = s
    .row('OPENAI_API_KEY')
    .walk()
    .find((n) => n.classList?.contains('env-check-warn'));
  assert.ok(warn, 'an unreachable provider renders as a warning');
  assert.match(warn.textContent, /Couldn't reach the provider to verify/);
  // Unprobed: neutral, not a failure.
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  s.reply('gwenv.validate', {
    method: 'env.validateKey',
    result: { ok: true, reachable: false, message: '' },
  });
  assert.match(s.row('OPENAI_API_KEY').textContent, /Can't verify this provider here\./);
}

// --- Remove: the two-step arm, the wire, the stale refetches, the typed error + Retry -----------
{
  const s = setup();
  s.openModel();
  withVars(s);
  const remove = () => {
    s.click(s.byK('env-remove:OPENAI_API_KEY')); // arm
    s.click(s.byK('env-remove:OPENAI_API_KEY')); // confirm
  };
  // The first press only arms — nothing is sent.
  s.click(s.byK('env-remove:OPENAI_API_KEY'));
  assert.equal(s.gw('env.removeKey').length, 0, 'arming sends nothing');
  assert.equal(s.byK('env-remove:OPENAI_API_KEY').getAttribute('aria-pressed'), 'true');
  assert.match(s.byK('env-remove:OPENAI_API_KEY').textContent, /Confirm\?/);
  // Left alone for 4 s it goes back.
  s.fireTimers(4000);
  assert.equal(s.gw('env.removeKey').length, 0, 'the disarm sends nothing');
  assert.equal(s.byK('env-remove:OPENAI_API_KEY').getAttribute('aria-pressed'), 'false');
  // Armed again, the second press sends the exact wire; the row is held while it runs.
  remove();
  assert.deepEqual(s.plain(s.gw('env.removeKey').at(-1)), {
    type: 'hermes_gateway',
    method: 'env.removeKey',
    params: { name: 'OPENAI_API_KEY', profile: 'work' },
    echo: 'gwenv.del',
  });
  assert.equal(s.gw('env.removeKey').length, 1);
  assert.equal(s.byK('env-remove:OPENAI_API_KEY').disabled, true);
  // found:false — nothing was there: the re-read is the truth, not an error.
  const asks = s.gw('env.list').length;
  s.reply('gwenv.del', {
    method: 'env.removeKey',
    result: { ok: true, key: 'OPENAI_API_KEY', removed: false, found: false },
  });
  assert.ok(s.gw('env.list').length > asks, 'found:false re-reads the list');
  assert.ok(!s.byK('env-remove-retry'), 'a stale row is not an error to Retry');
  withVars(s);
  assert.ok(s.row('OPENAI_API_KEY'), 'the row is back after the re-read');
  // A 404 (not_found) is the same stale handling.
  remove();
  const asks2 = s.gw('env.list').length;
  s.reply('gwenv.del', {
    method: 'env.removeKey',
    error: { code: 'not_found', message: "Env key 'OPENAI_API_KEY' not found." },
  });
  assert.ok(s.gw('env.list').length > asks2, 'not_found re-reads the list');
  assert.ok(!s.byK('env-remove-retry'), 'a stale row is not an error to Retry');
  withVars(s); // the re-read is answered, like a real gateway would
  assert.ok(s.row('OPENAI_API_KEY'), 'the row is back after the stale re-read');
  // A real failure renders the typed message with a Retry that re-sends.
  remove();
  s.reply('gwenv.del', {
    method: 'env.removeKey',
    error: { code: 'rest_unreachable', message: 'the gateway could not be reached.' },
  });
  assert.match(s.text(), /could not be reached/);
  assert.ok(s.byK('env-remove-retry'));
  const rems = s.gw('env.removeKey').length;
  s.click(s.byK('env-remove-retry'));
  assert.equal(s.gw('env.removeKey').length, rems + 1, 'Retry re-sends the remove');
  // Success: one line, and the re-read is the truth.
  const asks3 = s.gw('env.list').length;
  s.reply('gwenv.del', {
    method: 'env.removeKey',
    result: {
      ok: true,
      key: 'OPENAI_API_KEY',
      removed: true,
      pool_pruned: false,
      providers: ['openai'],
      config_scrubbed: false,
      found: true,
    },
  });
  assert.match(s.noteText(), /Provider key removed\./);
  assert.ok(s.gw('env.list').length > asks3, 'the list is re-read after the remove');
  withVars(
    s,
    VARS.filter((v) => v.name !== 'OPENAI_API_KEY'),
  );
  assert.ok(!s.row('OPENAI_API_KEY'), 'the re-read drops the removed row');
}

// --- the give-up tiers: 20 s for the list and the write, 25 s for the probe ---------------------
{
  const s = setup();
  s.openModel();
  s.fireTimers(20_000);
  assert.match(s.text(), /did not answer "env\.list" within 20 s/);
  assert.ok(s.byK('env-list-retry'));
  // A lapsed save says so too, typed, and keeps the typed text.
  withVars(s);
  s.click(s.byK('env-set:OPENAI_BASE_URL'));
  s.setInput('env-input:OPENAI_BASE_URL', 'sk-TEST-lapse-0000');
  s.click(s.byK('env-save:OPENAI_BASE_URL'));
  s.fireTimers(20_000);
  assert.match(s.text(), /did not answer "env\.setKey" within 20 s/);
  assert.ok(s.byK('env-save-retry'));
  assert.equal(s.byK('env-input:OPENAI_BASE_URL').value, 'sk-TEST-lapse-0000');
}
{
  // The validate probe gets its own, longer budget: 25 s before a typed env_timeout.
  const s = setup();
  s.openModel();
  withVars(s);
  s.click(s.byK('env-set:OPENAI_API_KEY'));
  s.setInput('env-input:OPENAI_API_KEY', 'sk-TEST-probe-1111');
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  s.fireTimers(20_000);
  assert.ok(!/did not answer/.test(s.text()), 'the 20 s tier leaves the 25 s probe alone');
  s.fireTimers(25_000);
  assert.match(s.text(), /did not answer "env\.validateKey" within 25 s/);
  assert.ok(s.byK('env-check-retry'));
}

// --- the Model page owns its echoes: AgentsConsole never sees them --------------------------------
{
  const s = setup();
  s.openModel();
  const seen = [];
  s.win.AgentsConsole = { onMessage: (m) => seen.push(m) };
  withVars(s);
  s.click(s.byK('env-set:OPENAI_API_KEY'));
  s.setInput('env-input:OPENAI_API_KEY', 'sk-TEST-isolate-3333');
  s.click(s.byK('env-save:OPENAI_API_KEY'));
  s.reply('gwenv.set', { method: 'env.setKey', result: { ok: true, key: 'OPENAI_API_KEY' } });
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  s.setInput('env-input:OPENAI_API_KEY', 'sk-TEST-isolate-4444');
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  s.reply('gwenv.validate', {
    method: 'env.validateKey',
    result: { ok: true, reachable: true, message: '' },
  });
  s.click(s.byK('env-remove:OPENAI_API_KEY'));
  s.click(s.byK('env-remove:OPENAI_API_KEY'));
  s.reply('gwenv.del', {
    method: 'env.removeKey',
    result: { ok: true, key: 'OPENAI_API_KEY', removed: true, found: true },
  });
  assert.equal(seen.length, 0, 'gwenv.* echoes stay with the Model page');
  s.win.__panel({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: { sessions: [] },
  });
  assert.equal(seen.length, 1, 'other gateway traffic still reaches the console');
}

// --- the security pin: the fixture secret rides its asks and no rendered text, ever --------------
{
  const s = setup();
  const SECRET = 'sk-Tes…0987654321';
  s.openModel();
  withVars(s);
  const carriers = () => s.sent.filter((m) => JSON.stringify(m.params ?? {}).includes(SECRET));
  const noLeak = () => {
    assert.ok(!s.text().includes(SECRET), 'no rendered text carries the secret');
    assert.ok(!s.noteText().includes(SECRET), 'the note never carries the secret');
    for (const n of s.nodes())
      for (const v of Object.values(n.attributes ?? {}))
        assert.ok(!String(v).includes(SECRET), 'no attribute carries the secret');
  };
  s.click(s.byK('env-set:OPENAI_BASE_URL'));
  s.setInput('env-input:OPENAI_BASE_URL', SECRET);
  s.click(s.byK('env-save:OPENAI_BASE_URL'));
  assert.equal(carriers().length, 1, 'the secret rides exactly its one intended send');
  assert.equal(carriers()[0].method, 'env.setKey');
  assert.equal(carriers()[0].params.value, SECRET);
  noLeak();
  // A refused save keeps the text in the user's own field — and nowhere else.
  s.reply('gwenv.set', {
    method: 'env.setKey',
    error: { code: 'bad_request', message: "'OPENAI_BASE_URL' is not a valid name." },
  });
  noLeak();
  s.click(s.byK('env-save-retry'));
  assert.equal(carriers().length, 2, 'the Retry is an intended send too');
  noLeak();
  s.reply('gwenv.set', { method: 'env.setKey', result: { ok: true, key: 'OPENAI_BASE_URL' } });
  assert.ok(!s.byK('env-input:OPENAI_BASE_URL'), 'the editor closed');
  noLeak();
  // A check carries the secret in its body and renders only the verdict.
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  s.setInput('env-input:OPENAI_API_KEY', SECRET);
  s.click(s.byK('env-check:OPENAI_API_KEY'));
  assert.equal(carriers().length, 3);
  assert.equal(carriers()[2].method, 'env.validateKey');
  s.reply('gwenv.validate', {
    method: 'env.validateKey',
    result: { ok: true, reachable: true, message: '', models: [] },
  });
  assert.match(s.text(), /The provider accepted this key\./);
  noLeak();
  assert.equal(carriers().length, 3, 'no send beyond the intended ones carries the secret');
}

console.log('env keys panel tests: passed');
