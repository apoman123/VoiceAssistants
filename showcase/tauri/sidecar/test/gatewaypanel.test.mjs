// The panel's gateway visibility (Phase 2 of the Hermes-only onboarding) under fake DOMs and fake
// bridges: the Chat strip's connection states (connecting / connected / error + Retry /
// reconnecting), the gateway.retry wire (echo gwtretry) from BOTH the strip and the Home card, the
// §2.3 typed-failure copy table verbatim, the G1 seed (panelState().gateway → gwConnected before
// the next push, console-side and panel.js-wired), the Hermes-shaped header copy, and the Model
// page's dead app-native surfaces gone. Every ask lands in a fake bridge — the live gateway
// (127.0.0.1:9120/9121) is never touched. Run: node test/gatewaypanel.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const consoleCode = fs.readFileSync(
  new URL('../../../panel/agents-console.js', import.meta.url),
  'utf8',
);
const panelCode = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');

// ===== the console harness (agents-console.js), modelled on agentsconsolepanel.test.mjs ========
/** One fake element: props, listeners, children and the text walk the assertions use. */
const fakeNode = (tag) => {
  const node = {
    tagName: String(tag).toUpperCase(),
    children: [],
    listeners: {},
    attributes: {},
    hidden: false,
    value: '',
    style: {},
    scrollTop: 0,
    clientHeight: 0,
    _scrollHeight: null,
    get scrollHeight() {
      return node._scrollHeight ?? node.children.length * 16;
    },
    set scrollHeight(v) {
      node._scrollHeight = v;
    },
    _text: '',
    set className(v) {
      node.attributes.class = v;
    },
    get className() {
      return node.attributes.class ?? '';
    },
    set textContent(v) {
      node._text = String(v);
      node.children = [];
    },
    get textContent() {
      return (
        node._text +
        node.children.map((c) => (typeof c === 'string' ? c : (c?.textContent ?? ''))).join('')
      );
    },
    setAttribute(k, v) {
      node.attributes[k] = v;
    },
    addEventListener(type, fn) {
      node.listeners[type] = fn;
    },
    append(...kids) {
      for (const k of kids) if (k) node.children.push(k);
    },
    replaceChildren(...kids) {
      node.children = [];
      node.append(...kids);
    },
    setSelectionRange() {},
    focus() {},
    /** Every descendant, in order. */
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

/** A sandbox: pane + document + bridge capture + controllable timers. */
const setup = ({ tauri = true } = {}) => {
  const sent = [];
  const timers = new Map();
  let nextTimer = 1;
  const pane = fakeNode('section');
  pane.hidden = false;
  const chatPane = fakeNode('section');
  chatPane.hidden = true;
  const search = fakeNode('input');
  const sandbox = {
    console,
    navigator: { clipboard: { writeText: async () => {} } },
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
    document: {
      createElement: (tag) => fakeNode(tag),
      getElementById: (id) =>
        id === 'pane-sessions' ? pane : id === 'pane-chat' ? chatPane : null,
      querySelector: (sel) => (sel.includes('hz-search') ? search : null),
    },
  };
  if (tauri)
    sandbox.window = {
      __TAURI__: { core: { invoke: (cmd, { msg }) => (sent.push(msg), Promise.resolve()) } },
    };
  else sandbox.window = {};
  vm.runInNewContext(consoleCode, sandbox);
  const api = sandbox.window.AgentsConsole;
  return {
    sandbox,
    pane,
    chatPane,
    search,
    sent,
    timers,
    console2: api,
    /** Show the Chat tab the way the app does: it becomes the visible pane and the console
        redraws into it, because renderPane targets whichever pane is visible. */
    openChat() {
      pane.hidden = true;
      chatPane.hidden = false;
      chatPane.replaceChildren(...api.chatPage());
    },
    /** Fires every pending timer whose delay is at most `ms`. */
    fireTimers(ms = Infinity) {
      for (const [id, t] of [...timers]) {
        if (t.ms <= ms) {
          timers.delete(id);
          t.fn();
        }
      }
    },
  };
};

const PROVIDERS_ANSWER = {
  kind: 'agents',
  view: 'providers',
  echo: {},
  providers: [
    {
      id: 'hermes',
      label: 'Hermes Agent',
      found: true,
      version: '0.23.0',
      capabilities: {
        sessions: true,
        transcripts: true,
        cron: true,
        skills: true,
        artifacts: true,
        chat: true,
        status: true,
        profiles: true,
      },
    },
  ],
};

/** The connection strips on screen, by data-kind ('connecting' | 'reconnecting' | 'error' | …). */
const strips = (s) =>
  s.chatPane
    .walk()
    .filter((n) => n.className === 'hz-gateway-status' && n.attributes['data-kind'] !== undefined);
const stripOf = (s, kind) => strips(s).find((n) => n.attributes['data-kind'] === kind) ?? null;
const pushGw = (s, extra) =>
  s.console2.onMessage({ kind: 'agents', view: 'gatewayState', ...extra });
const retryBtn = (s) =>
  strips(s)
    .flatMap((n) => n.walk())
    .find((n) => n.attributes?.['data-k'] === 'gw-retry') ?? null;

// --- connecting: a fresh chat says so concretely — never an endless "Loading…" ------------------
{
  const s = setup();
  s.openChat();
  const st = stripOf(s, 'connecting');
  assert.ok(st, 'the connecting strip renders');
  assert.equal(st.textContent, 'Connecting to the Hermes gateway…');
  assert.equal(st.attributes['data-kind'], 'connecting');
  assert.ok(!stripOf(s, 'error'), 'no error strip yet');
}

// --- connected: nothing extra; the status.update strip stays ------------------------------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  pushGw(s, { connected: true, baseUrl: 'http://127.0.0.1:9121' });
  assert.ok(!stripOf(s, 'connecting'), 'connected: no connection strip');
  assert.equal(strips(s).length, 0, 'connected with no status message: no strips at all');
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'status.update',
    payload: { kind: 'lifecycle', text: 'Provider temporarily unavailable — retrying' },
  });
  assert.ok(
    strips(s).some((n) => /Provider temporarily unavailable/.test(n.textContent)),
    'the status.update strip stays',
  );
}

// --- error: the typed failure's copy + a Retry that re-probes (gateway.retry / gwtretry) --------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  pushGw(s, { connected: false, error: { code: 'hermes_missing', message: 'hermes: not found' } });
  const st = stripOf(s, 'error');
  assert.ok(st, 'the error strip renders');
  assert.equal(st.attributes.role, 'alert');
  assert.ok(
    st.textContent.includes(
      'Hermes is not installed on this computer. Install it from hermes-agent.nousresearch.com/docs, then refresh.',
    ),
    `the hermes_missing copy renders verbatim: ${st.textContent}`,
  );
  assert.ok(!stripOf(s, 'connecting'), 'the error replaces the connecting strip');
  const btn = retryBtn(s);
  assert.ok(btn, 'the error strip carries Retry');
  btn.listeners.click({ target: btn });
  assert.ok(
    s.sent.some(
      (m) => m.type === 'hermes_gateway' && m.method === 'gateway.retry' && m.echo === 'gwtretry',
    ),
    'Retry sends gateway.retry with echo gwtretry',
  );
}

// --- reconnecting: a drop after a first connect says reconnecting, not connecting ---------------
{
  const s = setup();
  s.openChat();
  pushGw(s, { connected: true });
  assert.equal(strips(s).length, 0, 'connected: no strip');
  pushGw(s, { connected: false });
  const st = stripOf(s, 'reconnecting');
  assert.ok(st, 'the reconnecting strip renders');
  assert.equal(st.textContent, 'Reconnecting to the Hermes gateway…');
  assert.ok(!stripOf(s, 'error'), 'a drop without an error is not an error strip');
}

// --- the copy table: every typed failure, verbatim (§2.3); an unknown code rides its message ---
const COPY_CASES = [
  [
    {
      code: 'serve_not_ready',
      port: 9121,
      timeoutMs: 90_000,
      message: 'hermes serve did not become ready on http://127.0.0.1:9121 within 90000ms',
    },
    "The Hermes gateway didn't start on port 9121 within 90s. Check `hermes serve --status`, then retry.",
  ],
  [
    { code: 'token_missing', baseUrl: 'http://127.0.0.1:9999', message: 'no session token' },
    "The dashboard at http://127.0.0.1:9999 isn't a Hermes server (no session token). Another app may own that port.",
  ],
  [
    { code: 'ready_timeout', message: 'gateway never became ready' },
    "The Hermes gateway didn't finish connecting within 20 s. It may be busy — retry.",
  ],
  [{ code: 'weird_thing', message: 'custom server text' }, 'custom server text'],
];
for (const [error, expected] of COPY_CASES) {
  const s = setup();
  s.openChat();
  pushGw(s, { connected: false, error });
  const st = stripOf(s, 'error');
  assert.ok(st, `the error strip renders for ${error.code}`);
  assert.ok(st.textContent.includes(expected), `${error.code} copy: ${st.textContent}`);
  assert.ok(retryBtn(s), `${error.code} carries Retry`);
}

// --- the gwtretry reply folds: a refusal replaces the strip's error; an ack waits for the push --
{
  const s = setup();
  s.openChat();
  pushGw(s, { connected: false, error: { code: 'hermes_missing', message: 'x' } });
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwtretry',
    error: { code: 'serve_not_ready', port: 9121, timeoutMs: 90_000, message: 'not ready' },
  });
  const st = stripOf(s, 'error');
  assert.ok(
    st.textContent.includes("The Hermes gateway didn't start on port 9121 within 90s."),
    `the refusal replaces the strip error: ${st.textContent}`,
  );
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwtretry',
    result: { ok: true },
  });
  assert.ok(stripOf(s, 'error'), 'an ack leaves the error standing until the push lands');
}

// --- G1: panelState().gateway seeds the connection before the next push -------------------------
{
  const s = setup();
  s.console2.seedGateway({ connected: true, baseUrl: 'http://127.0.0.1:9121', error: null });
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  assert.ok(
    s.sent.some((m) => m.view === 'sessions.list' && m.echo === 'gwlist'),
    'the seeded connection asks REST-first',
  );
  assert.ok(!s.sent.some((m) => m.view === 'sessions'), 'the CLI fallback is not asked');
  s.openChat();
  assert.equal(strips(s).length, 0, 'seeded connected: no strip');
  // A drop after a seeded first connect reads as a reconnect, not a boot.
  pushGw(s, { connected: false });
  assert.ok(stripOf(s, 'reconnecting'), 'the seeded connect counts as ever-connected');
}

// --- the seed never fights a real push (gwPushed stands it down) --------------------------------
{
  const s = setup();
  pushGw(s, { connected: false }); // a real push arrived: the seed stands down from here
  s.console2.seedGateway({ connected: true, baseUrl: 'http://127.0.0.1:9121', error: null });
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  assert.ok(!s.sent.some((m) => m.view === 'sessions.list'), 'the seed does not override the push');
  assert.ok(
    s.sent.some((m) => m.view === 'sessions'),
    'the CLI path stands',
  );
}

// --- the seed carries a typed failure; junk seeds are ignored -----------------------------------
{
  const s = setup();
  s.console2.seedGateway({
    connected: false,
    baseUrl: null,
    error: { code: 'token_missing', baseUrl: 'http://127.0.0.1:9999' },
  });
  s.openChat();
  const st = stripOf(s, 'error');
  assert.ok(st, 'the seeded failure renders');
  assert.ok(
    st.textContent.includes(
      "The dashboard at http://127.0.0.1:9999 isn't a Hermes server (no session token). Another app may own that port.",
    ),
  );
}
{
  const s = setup();
  s.console2.seedGateway(undefined);
  s.console2.seedGateway(null);
  s.console2.seedGateway(42);
  s.openChat();
  assert.ok(stripOf(s, 'connecting'), 'junk seeds leave the boot state alone');
}

// ===== the panel harness (panel.js), modelled on configsettingspanel.test.mjs ===================
/** One fake element: classList, props, listeners, attributes and the text walk the tests use. */
const pfakeNode = (tag, body) => {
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
    // mark()'s screen-reader badge lookup: a real child search, so the badge updates in place.
    querySelector(sel) {
      if (sel === '.sr-only')
        return node.children.find((c) => c?.classList?.contains?.('sr-only')) ?? null;
      return null;
    },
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
const PANEL_STATE = {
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
    { id: 'hermes', found: true, version: '1.2.3', profiles: [{ name: 'edith', current: true }] },
  ],
  chatBackend: { provider: 'hermes', profile: 'edith' },
  hermesHome: null,
  recent: [],
  usage: null,
};

/** Boots panel.js in a vm and returns the handles the tests drive it with. */
const setupPanel = () => {
  const sent = [];
  const timers = new Map();
  let nextTimer = 1;
  const byId = new Map();
  const body = pfakeNode('div', null);
  const side = pfakeNode('nav', body);
  const node = (id) => {
    if (!byId.has(id)) byId.set(id, pfakeNode('div', body));
    return byId.get(id);
  };
  const sandbox = {
    console,
    document: {
      activeElement: null,
      hidden: false,
      title: '',
      createElement: (tag) => pfakeNode(tag, body),
      getElementById: (id) => node(id),
      querySelector: (sel) => {
        if (sel === '.side') return side;
        return null;
      },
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
  vm.runInNewContext(panelCode, sandbox);
  const win = sandbox.window;
  /** Cross-realm objects don't deepEqual host literals: serialise first. */
  const plain = (o) => JSON.parse(JSON.stringify(o ?? null));
  return {
    win,
    sent,
    timers,
    plain,
    node,
    /** Finds a node by its data-k across every drawn pane and control. */
    byK: (k) => {
      for (const n of byId.values()) {
        const hit = n.walk().find((c) => c.attributes?.['data-k'] === k);
        if (hit) return hit;
      }
      return null;
    },
    click: (n) => {
      assert.ok(n, 'the control exists');
      n.listeners.click?.({ target: n, preventDefault() {}, stopPropagation() {} });
    },
    /** Opens the panel with state, then the Model page. */
    openModel() {
      win.__panel({ kind: 'state', state: PANEL_STATE });
      win.__jarvisTab('model');
    },
  };
};

// --- the header is Hermes-shaped: off means "Install Hermes", never "Sign in" -------------------
{
  const s = setupPanel();
  s.win.__panel({
    kind: 'state',
    state: { ...PANEL_STATE, status: { state: 'off', text: 'Hermes not installed' }, model: null },
  });
  const now = s.node('now').textContent;
  assert.ok(now.includes('Install Hermes'), `the header carries the install hint: ${now}`);
  assert.ok(!/Sign in/.test(now), `no sign-in copy in the header: ${now}`);
  const nav = s.node('nav-model');
  assert.ok(nav.classList.contains('flag'), 'the Model nav button is flagged');
  assert.ok(
    nav
      .walk()
      .some((n) => n.classList?.contains?.('sr-only') && /not installed/.test(n.textContent)),
    'the badge says not installed',
  );
}
{
  const s = setupPanel();
  s.win.__panel({ kind: 'state', state: PANEL_STATE });
  const now = s.node('now').textContent;
  assert.ok(now.includes('All clear') && now.includes('test-model'), `ready header: ${now}`);
  assert.ok(!now.includes('Install Hermes'), 'no install hint when ready');
  assert.ok(!s.node('nav-model').classList.contains('flag'), 'no flag when ready');
}

// --- the Model page: the dead app-native surfaces are gone, the Hermes status line stays --------
{
  const s = setupPanel();
  s.openModel();
  const text = s.node('pane-model').textContent;
  for (const gone of [
    'Back to app models',
    'Use hybrid',
    'Use backup',
    'Use subagents',
    'Add server',
    'Another server',
    'Ollama',
    'LM Studio',
    'Effort',
    'Sign in',
    "app's own models",
  ])
    assert.ok(!text.includes(gone), `the Model page no longer carries "${gone}"`);
  assert.ok(
    text.includes('The chat runs through Hermes'),
    `the Hermes-only status line stays: ${text.slice(0, 200)}`,
  );
}

// --- the source itself: the R3-R8 symbols and R1's copy are gone --------------------------------
{
  for (const gone of [
    'hybridGroup',
    'fallbackGroup',
    'subagentGroup',
    'serverRow',
    'addServerRow',
    'modelOptgroups',
    'modelSelect',
    'findModel',
    'modelName',
    'effortRow',
    'effortStops',
    'effortStart',
    'effortNote',
    'effortHint',
    'EFFORT_NAMES',
    'EFFORT_HINT',
    'signIn',
    'addKey',
    'changeKey',
    'codexOptgroup',
    'crewSelect',
    'Back to app models',
    'Sign in on the Model page',
    'not signed in',
    'local:connect',
    'agentbackend:app',
    'hermes-app-models',
    'ui.addSent',
  ])
    assert.ok(!panelCode.includes(gone), `panel.js no longer carries ${gone}`);
}

// --- Home: hermes_missing gets ONE actionable Retry; other states stay as they were -------------
{
  const s = setupPanel();
  s.win.__panel({
    kind: 'state',
    state: {
      ...PANEL_STATE,
      agents: [
        {
          id: 'hermes',
          found: false,
          hint: 'Install Hermes (hermes-agent.nousresearch.com/docs), then refresh.',
        },
      ],
      chatBackend: null,
      gateway: {
        connected: false,
        baseUrl: null,
        error: { code: 'hermes_missing', message: 'hermes: not found' },
      },
    },
  });
  const retry = s.byK('home-gw-retry');
  assert.ok(retry, 'the not-installed card offers Retry while the gateway failed hermes_missing');
  assert.ok(
    s
      .node('pane-home')
      .textContent.includes('Install Hermes (hermes-agent.nousresearch.com/docs), then refresh.'),
    'the detection hint stays',
  );
  s.click(retry);
  assert.ok(
    s.sent.some(
      (m) => m.type === 'hermes_gateway' && m.method === 'gateway.retry' && m.echo === 'gwtretry',
    ),
    'Home Retry sends gateway.retry with echo gwtretry',
  );
}
{
  const s = setupPanel();
  s.win.__panel({
    kind: 'state',
    state: {
      ...PANEL_STATE,
      agents: [{ id: 'hermes', found: false, hint: 'Install Hermes' }],
      chatBackend: null,
      gateway: { connected: false, baseUrl: null, error: null },
    },
  });
  assert.ok(!s.byK('home-gw-retry'), 'no gateway error, no Retry');
}
{
  const s = setupPanel();
  s.win.__panel({
    kind: 'state',
    state: {
      ...PANEL_STATE,
      agents: [{ id: 'hermes', found: false, hint: 'Install Hermes' }],
      chatBackend: null,
      gateway: {
        connected: false,
        baseUrl: null,
        error: { code: 'serve_not_ready', message: 'x' },
      },
    },
  });
  assert.ok(
    !s.byK('home-gw-retry'),
    'a different gateway failure leaves the card alone (the strip carries it)',
  );
}

// --- G1 wiring: every state push seeds the console with panelState().gateway ---------------------
{
  const s = setupPanel();
  const seeds = [];
  s.win.AgentsConsole = {
    seedGateway: (gw) => seeds.push(gw),
    page: () => [],
    chatPage: () => [],
    onMessage: () => {},
    renderMarkdown: () => [],
  };
  const gw = { connected: true, baseUrl: 'http://127.0.0.1:9121', error: null };
  s.win.__panel({ kind: 'state', state: { ...PANEL_STATE, gateway: gw } });
  assert.equal(seeds.length, 1, 'the state push seeds the console once');
  assert.deepEqual(s.plain(seeds[0]), gw, 'the seed carries the gateway field');
  s.win.__panel({ kind: 'state', state: PANEL_STATE });
  assert.equal(seeds.length, 2, 'the next state push seeds again');
  assert.equal(
    seeds[1],
    undefined,
    'a state without the field seeds undefined (the console guards it)',
  );
}

console.log('gatewaypanel.test.mjs: all gateway-visibility assertions passed');
