// The Connections tab's MCP management (showcase/panel/panel.js) under a fake DOM and a fake
// Tauri bridge: the gateway wire contract (method/params/echo per ask, profile scoped), the rich
// list with its meta words and plugin badge, the optimistic enable/disable (flip, rollback on a
// typed error, the next-session note, the re-read after a write), the connection test (spinner,
// success card, ok:false rendered as a result, typed timeout with Retry), the two-step delete
// (arm, confirm, drop + re-read, stale and conflict handling), the give-up timeouts, the loading /
// empty / error states, and the AgentsConsole isolation of the MCP echoes.
// Run: node test/mcpconnectionspanel.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');

// --- the fake DOM: enough of it for the panel IIFE to boot and the Connections tab to draw -----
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

// The state the sidecar sends: enough for head(), Home and the Abilities page to draw.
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

// The gateway's own server summaries (web_server_mcp.py's shape, env redacted server-side).
const SERVERS = [
  {
    name: 'playwright',
    transport: 'http',
    url: 'http://127.0.0.1:9000/mcp',
    command: null,
    args: [],
    env: {},
    auth: null,
    enabled: true,
    tools: ['browser_click', 'browser_navigate'],
    source: 'config',
    plugin: null,
  },
  {
    name: 'files',
    transport: 'stdio',
    url: null,
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem'],
    env: { HOME: '***(redacted)' },
    auth: null,
    enabled: false,
    tools: null,
    source: 'config',
    plugin: null,
  },
  {
    name: 'voiceassistants',
    transport: 'http',
    url: 'http://127.0.0.1:9120/mcp',
    command: null,
    args: [],
    env: {},
    auth: null,
    enabled: true,
    tools: ['ask'],
    source: 'plugin',
    plugin: 'voiceassistants',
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
  const pane = () => node('pane-abilities');
  /** Cross-realm objects don't deepEqual host literals: serialise first. */
  const plain = (o) => JSON.parse(JSON.stringify(o ?? null));
  return {
    win,
    sent,
    timers,
    plain,
    /** The visible abilities pane's whole text. */
    text: () => pane().textContent,
    /** Finds a node by its data-k. */
    byK: (k) =>
      pane()
        .walk()
        .find((n) => n.attributes?.['data-k'] === k) ?? null,
    /** Finds a server row (<li class="mcp-item">) by the name it shows. */
    row: (name) =>
      pane()
        .walk()
        .find((n) => n.classList?.contains('mcp-item') && (n.textContent ?? '').includes(name)) ??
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
    /** Fires every pending timer whose delay is at most `ms`. */
    fireTimers: (ms = Infinity) => {
      for (const [id, t] of [...timers]) {
        if (t.ms <= ms) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    /** Opens the panel with state, then the Connections tab. */
    openConnections() {
      win.__panel({ kind: 'state', state: STATE });
      win.__jarvisTab('connections');
    },
  };
};
/** Answers the list ask with the fixture servers. */
const withList = (s, servers = SERVERS) =>
  s.reply('gwmcp.list', { method: 'mcp.list', result: { servers } });

// --- the wire contract: every ask carries its method, nested params and echo key ---------------
{
  const s = setup();
  s.openConnections();
  assert.deepEqual(s.plain(s.gw('mcp.list')[0]), {
    type: 'hermes_gateway',
    method: 'mcp.list',
    params: { profile: 'work' },
    echo: 'gwmcp.list',
  });
  assert.ok(
    s.sent.some((m) => m.type === 'hermes_abilities' && m.view === 'connections'),
    'the read-only CLI connectors read still goes out',
  );
  // Loading states for both halves, and the connectors stay on top.
  assert.match(s.text(), /Reading the connections…/);
  assert.match(s.text(), /Reading the MCP servers…/);
  assert.ok(
    s.text().indexOf('Reading the connections…') < s.text().indexOf('Reading the MCP servers…'),
    'the Apps half stays above the MCP section',
  );
  // A held, fresh list is not re-read when the tab is revisited.
  withList(s);
  const asked = s.gw('mcp.list').length;
  s.win.__jarvisTab('home');
  s.win.__jarvisTab('connections');
  assert.equal(s.gw('mcp.list').length, asked, 'no re-read while the held list is fresh');
  // A moved profile pick re-reads.
  s.win.__panel({
    kind: 'state',
    state: { ...STATE, chatBackend: { provider: 'hermes', profile: 'other' } },
  });
  s.win.__jarvisTab('connections');
  assert.ok(s.gw('mcp.list').length > asked, 'a profile switch re-reads the list');
  assert.equal(s.gw('mcp.list').at(-1).params.profile, 'other');
}

// --- the rows: names, meta words, plugin badge, no controls on plugin rows ----------------------
{
  const s = setup();
  s.openConnections();
  withList(s);
  assert.match(s.text(), /MCP servers — 3/);
  assert.match(s.text(), /playwright/);
  assert.match(s.text(), /http/);
  assert.match(s.text(), /2 tools/);
  assert.match(s.text(), /on/);
  // tools:null renders 'all tools'; the off server says off.
  assert.match(s.text(), /all tools/);
  assert.match(s.text(), /off/);
  assert.ok(s.byK('mcp-toggle:playwright') && s.byK('mcp-test:files') && s.byK('mcp-del:files'));
  assert.equal(s.byK('mcp-toggle:files').textContent, 'Enable', 'a disabled server offers Enable');
  assert.equal(s.byK('mcp-toggle:playwright').textContent, 'Disable');
  // The plugin-provided row: a badge and zero controls — the gateway would refuse them.
  assert.match(s.text(), /plugin/);
  assert.ok(!s.byK('mcp-toggle:voiceassistants'), 'plugin rows get no toggle');
  assert.ok(!s.byK('mcp-test:voiceassistants'), 'plugin rows get no test');
  assert.ok(!s.byK('mcp-del:voiceassistants'), 'plugin rows get no remove');
  assert.equal(s.row('voiceassistants').getAttribute('data-plugin'), 'true');
  assert.equal(s.row('playwright').getAttribute('data-plugin'), null);
}

// --- enable/disable: the optimistic flip, the wire, the next-session note and the re-read --------
{
  const s = setup();
  s.openConnections();
  withList(s);
  s.click(s.byK('mcp-toggle:playwright')); // on → off
  assert.deepEqual(s.plain(s.gw('mcp.setEnabled').at(-1)), {
    type: 'hermes_gateway',
    method: 'mcp.setEnabled',
    params: { name: 'playwright', enabled: false, profile: 'work' },
    echo: 'gwmcp.enabled',
  });
  // The row flipped before the answer arrived, and the button is held while the write runs.
  assert.match(s.row('playwright').textContent, /off/);
  assert.equal(s.byK('mcp-toggle:playwright').disabled, true);
  s.reply('gwmcp.enabled', {
    method: 'mcp.setEnabled',
    result: { name: 'playwright', enabled: false },
  });
  assert.match(s.noteText(), /Takes effect on the next session\./);
  assert.ok(s.gw('mcp.list').length >= 2, 'the list is re-read after the write');
  withList(s);
  // A typed error rolls the row back and shows the message with a Retry that re-sends.
  s.click(s.byK('mcp-toggle:files')); // off → on
  s.reply('gwmcp.enabled', {
    method: 'mcp.setEnabled',
    error: { code: 'rest_unauthorized', message: 'the token was rejected twice' },
  });
  assert.match(s.row('files').textContent, /off/, 'the row rolled back');
  assert.match(s.text(), /token was rejected twice/);
  assert.ok(s.byK('mcp-toggle-retry'));
  const asked = s.gw('mcp.setEnabled').length;
  s.click(s.byK('mcp-toggle-retry'));
  assert.equal(s.gw('mcp.setEnabled').length, asked + 1, 'Retry re-sends the flip');
  assert.equal(s.gw('mcp.setEnabled').at(-1).params.name, 'files');
  s.reply('gwmcp.enabled', { method: 'mcp.setEnabled', result: { name: 'files', enabled: true } });
  assert.ok(!s.byK('mcp-toggle-retry'), 'the error line clears on success');
}

// --- the test: spinner, success card, ok:false as a result, typed timeout with Retry -------------
{
  const s = setup();
  s.openConnections();
  withList(s);
  s.click(s.byK('mcp-test:playwright'));
  assert.deepEqual(s.plain(s.gw('mcp.test').at(-1)), {
    type: 'hermes_gateway',
    method: 'mcp.test',
    params: { name: 'playwright', profile: 'work' },
    echo: 'gwmcp.test',
  });
  // The spinner card and the held button while the probe runs.
  assert.match(s.text(), /Testing…/);
  assert.equal(s.byK('mcp-test:playwright').disabled, true);
  s.reply('gwmcp.test', {
    method: 'mcp.test',
    result: {
      probe: {
        ok: true,
        tools: [
          { name: 'browser_click', description: 'Click' },
          { name: 'browser_navigate', description: 'Go' },
        ],
        prompts: 0,
        resources: 1,
      },
    },
  });
  assert.match(s.text(), /2 tools/);
  assert.match(s.text(), /browser_click, browser_navigate/);
  // A second tap re-runs it.
  s.click(s.byK('mcp-test:playwright'));
  assert.equal(s.gw('mcp.test').length, 2);
  // probe.ok === false with an error string is a RESULT (HTTP 200), rendered in the danger tone.
  s.reply('gwmcp.test', {
    method: 'mcp.test',
    result: { probe: { ok: false, error: 'connect ECONNREFUSED 127.0.0.1:9000', tools: [] } },
  });
  assert.match(s.text(), /connect ECONNREFUSED 127\.0\.0\.1:9000/);
  const bad = s
    .row('playwright')
    .walk()
    .find((n) => n.classList.contains('mcp-probe-bad'));
  assert.ok(bad, 'the probe failure renders in the danger tone, not as an ask failure');
  assert.ok(!s.byK('mcp-probe-retry:playwright'), 'a probe result carries no Retry');
  // A transport error is an ask failure: typed message + Retry.
  s.click(s.byK('mcp-test:playwright'));
  s.reply('gwmcp.test', {
    method: 'mcp.test',
    error: { code: 'rest_unreachable', message: 'the gateway could not be reached.' },
  });
  assert.match(s.text(), /could not be reached/);
  assert.ok(s.byK('mcp-probe-retry:playwright'));
  const tests = s.gw('mcp.test').length;
  s.click(s.byK('mcp-probe-retry:playwright'));
  assert.equal(s.gw('mcp.test').length, tests + 1, 'Retry re-runs the probe');
  // Silence is an error too: the 70 s budget lapses into a typed mcp_timeout with a Retry.
  s.fireTimers(70_000);
  assert.match(s.text(), /did not answer "mcp\.test" within 70 s/);
  assert.ok(s.byK('mcp-probe-retry:playwright'));
}

// --- delete: the two-step confirm, the drop + re-read, stale and conflict handling ----------------
{
  const s = setup();
  s.openConnections();
  withList(s);
  s.click(s.byK('mcp-del:files'));
  // First press arms: no ask goes out, the button says Confirm for 4 s.
  assert.equal(s.gw('mcp.remove').length, 0, 'the first press sends nothing');
  const armed = s.byK('mcp-del:files');
  assert.equal(armed.getAttribute('aria-pressed'), 'true');
  s.fireTimers(4_000);
  assert.equal(
    s.byK('mcp-del:files').getAttribute('aria-pressed'),
    'false',
    'left alone for 4 s it goes back',
  );
  s.click(s.byK('mcp-del:files'));
  s.click(s.byK('mcp-del:files'));
  assert.deepEqual(s.plain(s.gw('mcp.remove').at(-1)), {
    type: 'hermes_gateway',
    method: 'mcp.remove',
    params: { name: 'files', profile: 'work' },
    echo: 'gwmcp.del',
  });
  assert.equal(s.byK('mcp-del:files').disabled, true, 'held while the remove runs');
  s.reply('gwmcp.del', { method: 'mcp.remove', result: { name: 'files' } });
  assert.match(s.noteText(), /removed/);
  assert.ok(!s.row('files'), 'the row leaves the held list at once');
  assert.ok(s.gw('mcp.list').length >= 2, 'the list is re-read after the delete');
  // A stale row (not_found) is not an error: it re-reads instead.
  withList(s);
  s.click(s.byK('mcp-del:playwright'));
  s.click(s.byK('mcp-del:playwright'));
  const asked = s.gw('mcp.list').length;
  s.reply('gwmcp.del', {
    method: 'mcp.remove',
    error: { code: 'not_found', message: "Server 'playwright' not found" },
  });
  assert.ok(s.gw('mcp.list').length > asked, 'not_found re-reads the list');
  assert.ok(!s.byK('mcp-del-retry'), 'a stale row is not an error to Retry');
  // A plugin-provided server the gateway refuses (rest_conflict) shows its detail text.
  withList(s);
  s.click(s.byK('mcp-del:playwright'));
  s.click(s.byK('mcp-del:playwright'));
  s.reply('gwmcp.del', {
    method: 'mcp.remove',
    error: {
      code: 'rest_conflict',
      message: "Server 'playwright' is provided by plugin 'x' and cannot be modified",
    },
  });
  assert.match(s.text(), /provided by plugin 'x' and cannot be modified/);
  assert.ok(s.byK('mcp-del-retry'));
}

// --- the list states: empty, error + Retry, and the give-up timeouts -----------------------------
{
  const s = setup();
  s.openConnections();
  s.reply('gwmcp.list', { method: 'mcp.list', result: { servers: [] } });
  assert.match(s.text(), /No MCP servers configured/);
  assert.match(s.text(), /ask the agent to add one/);
  assert.ok(!s.byK('mcp-list-retry'), 'an empty list is not an error');
  // A refused read renders the typed message with a Retry that re-sends.
  s.reply('gwmcp.list', {
    method: 'mcp.list',
    error: { code: 'rest_unreachable', message: 'the gateway could not be reached.' },
  });
  assert.match(s.text(), /could not be reached/);
  assert.ok(s.byK('mcp-list-retry'));
  const asks = s.gw('mcp.list').length;
  s.click(s.byK('mcp-list-retry'));
  assert.equal(s.gw('mcp.list').length, asks + 1, 'Retry re-sends the list ask');
  withList(s);
  assert.match(s.text(), /playwright/, 'the retry recovers the list');
}
{
  // Silence is an error too: the 20 s budget lapses into a typed mcp_timeout with a Retry.
  const s = setup();
  s.openConnections();
  s.fireTimers(20_000);
  assert.match(s.text(), /did not answer "mcp\.list" within 20 s/);
  assert.ok(s.byK('mcp-list-retry'));
  // The test ask waits its own, longer 70 s budget.
  withList(s);
  s.click(s.byK('mcp-test:playwright'));
  assert.ok(
    [...s.timers.values()].some((t) => t.ms === 70_000),
    "the test ask waits the sidecar's probe budget",
  );
}

// --- the Connections tab owns its echoes: AgentsConsole never sees them ---------------------------
{
  const s = setup();
  s.openConnections();
  const seen = [];
  s.win.AgentsConsole = { onMessage: (m) => seen.push(m) };
  withList(s);
  s.click(s.byK('mcp-test:files'));
  s.reply('gwmcp.test', { method: 'mcp.test', result: { probe: { ok: true, tools: [] } } });
  assert.equal(seen.length, 0, 'MCP echoes stay with the Connections tab');
  s.win.__panel({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: { sessions: [] },
  });
  assert.equal(seen.length, 1, 'other gateway traffic still reaches the console');
}

console.log('mcp connections panel tests: passed');
