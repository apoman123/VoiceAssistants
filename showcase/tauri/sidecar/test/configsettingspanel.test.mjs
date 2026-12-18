// The Model page's Gateway settings group (showcase/panel/panel.js) under a fake DOM and a fake
// Tauri bridge: the wire contract (config.get / config.setField — exact method/params/echo), the
// deferred first read (the opening pass carries the env ask alone, the roster follows one tick
// later, the settings read the tick after — the wire contracts the env and roster tests pin),
// the five rows with their values, hints and customized chips, the restart-lag hint line, the
// per-type edit flows (select / text / number — prefilled, dirty-gated Save, Cancel discards,
// invalid drafts refused locally with ZERO sends), the success note + forced refetch, the
// bad_request text-keeping + Retry, not_found's forced re-read, the single 20 s tier
// (config_timeout; a lapsed save forces a refetch), the pick-move re-read, the stale-flag
// re-read, and the AgentsConsole isolation of the gwcfg.* echoes. Run: node test/configsettingspanel.test.mjs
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

// The state the sidecar sends: enough for head(), Home and the Model page to draw. The chat
// answers as 'edith', so the settings read carries that profile.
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
    { id: 'hermes', found: true, version: '1.2.3', profiles: [{ name: 'edith', current: true }] },
  ],
  chatBackend: { provider: 'hermes', profile: 'edith' },
  hermesHome: null,
  recent: [],
  usage: null,
};

// The gateway's own settings, in the sidecar's projected shape: the five allowlisted rows with
// their effective value, the default-differing flag and the descriptor's own words.
const FIELDS = [
  {
    key: 'timezone',
    label: 'Timezone',
    type: 'string',
    hint: 'IANA name like Asia/Taipei — empty uses the system timezone.',
    value: 'Asia/Taipei',
    customized: true,
  },
  {
    key: 'display.language',
    label: 'Language',
    type: 'string',
    hint: 'en, zh, ja, de, es, fr, tr, uk — an unknown code falls back to en.',
    value: 'zh',
    customized: true,
  },
  {
    key: 'logging.level',
    label: 'Log level',
    type: 'select',
    options: ['DEBUG', 'INFO', 'WARNING', 'ERROR'],
    hint: 'Verbosity of the gateway logs.',
    value: 'INFO',
    customized: false,
  },
  {
    key: 'agent.gateway_timeout',
    label: 'Idle timeout',
    type: 'number',
    hint: 'Seconds before the gateway drops a completely idle agent — 0 disables.',
    value: 900,
    customized: true,
  },
  {
    key: 'max_live_sessions',
    label: 'Live sessions',
    type: 'number',
    hint: 'Most gateway sessions kept warm in memory — 0 disables the cap.',
    value: null,
    customized: false,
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
  const pane = () => node('pane-model');
  const sandbox = {
    console,
    document: {
      activeElement: null,
      hidden: false,
      title: '',
      createElement: (tag) => fakeNode(tag, body),
      getElementById: (id) => node(id),
      // '.side' for the boot wiring, and the pane's data-k walk for the editor's in-place
      // Save-button sync (the panel keeps the button in step without rebuilding under the caret).
      querySelector: (sel) => {
        if (sel === '.side') return side;
        const m = /^\.pane \[data-k="(.+)"\]$/.exec(sel);
        if (!m) return null;
        return (
          pane()
            .walk()
            .find((n) => n.attributes?.['data-k'] === m[1]) ?? null
        );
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
  vm.runInNewContext(code, sandbox);
  const win = sandbox.window;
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
/** Answers the settings read with the fixture fields (cloned: the fixture must stay pristine). */
const withFields = (s, fields = FIELDS) =>
  s.reply('gwcfg.get', {
    method: 'config.get',
    result: { fields: fields.map((f) => ({ ...f })) },
  });
/** Opens the Model page and lets the deferred asks go: the roster on its tick, the settings
 *  read on the tick after (tick 0 belongs to the roster — the roster tests pin exactly two asks
 *  after the opening flush). */
const openFlushed = (s) => {
  s.openModel();
  s.fireTimers(1);
};
/** One row's value cell text. */
const valueOf = (s, key) =>
  s
    .byK(`cfg-${key}`)
    ?.walk()
    .find((n) => n.classList?.contains('cfg-value'))?.textContent ?? '';
/** One row's customized chip, if it is there. */
const chipOf = (s, key) =>
  s
    .byK(`cfg-${key}`)
    ?.walk()
    .find((n) => n.classList?.contains('cfg-chip')) ?? null;
/** One select editor's selected option value. */
const selectedOf = (s, key) =>
  s.byK(`cfg-input-${key}`)?.children.find((o) => o.selected)?.value ?? null;

// --- the wire contract: the deferred read, the exact asks, the untouched sections --------------
{
  const s = setup();
  s.openModel();
  // The opening pass carries the env ask alone (the contract the env tests pin).
  const sync = s.sent.filter((m) => m.type === 'hermes_gateway');
  assert.equal(sync.length, 1, 'the Models page draw sends the env ask synchronously');
  assert.deepEqual(s.plain(sync[0]), {
    type: 'hermes_gateway',
    method: 'env.list',
    params: { profile: 'edith' },
    echo: 'gwenv.list',
  });
  assert.ok(s.byK('hermesprofile'), "the Hermes group's profile pick still renders");
  assert.match(s.text(), /Reading the gateway settings…/, 'the loading state shows on the draw');
  // The roster ask owns tick 0 (the contract the roster tests pin: exactly two asks there)…
  s.fireTimers(0);
  const afterTick = s.sent.filter((m) => m.type === 'hermes_gateway');
  assert.equal(afterTick.length, 2, 'the roster ask follows on the next tick');
  assert.deepEqual(s.plain(afterTick[1]), {
    type: 'hermes_gateway',
    method: 'profiles.list',
    params: {},
    echo: 'gwprof.list',
  });
  assert.equal(s.gw('config.get').length, 0, 'the settings read does not crowd tick 0');
  // …and the settings read goes out on the tick after, with the picked profile.
  s.fireTimers(1);
  assert.deepEqual(s.plain(s.gw('config.get').at(-1)), {
    type: 'hermes_gateway',
    method: 'config.get',
    params: { profile: 'edith' },
    echo: 'gwcfg.get',
  });
  // The hermesGroup select still dispatches the switch flow unchanged.
  s.pick('hermesprofile', 'work');
  const menus = s.sent.filter((m) => m.type === 'menu' && m.id === 'hermesprofile:work');
  assert.equal(menus.length, 1, 'the pick still dispatches the switch flow');
}

// --- the rows: order, values, chips, the count badge, the hints, the foot note -------------------
{
  const s = setup();
  openFlushed(s);
  withFields(s);
  assert.match(s.text(), /Gateway settings/);
  assert.match(
    s.text(),
    /config file on the gateway computer/,
    'the group says where the settings live',
  );
  // One row per field, in the sidecar's order.
  const order = s
    .nodes()
    .filter((n) => n.classList?.contains('cfg-item'))
    .map((n) => n.attributes['data-k']);
  assert.deepEqual(order, [
    'cfg-timezone',
    'cfg-display.language',
    'cfg-logging.level',
    'cfg-agent.gateway_timeout',
    'cfg-max_live_sessions',
  ]);
  // The values: strings verbatim, the number, and the em dash for a missing one.
  assert.equal(valueOf(s, 'timezone'), 'Asia/Taipei');
  assert.equal(valueOf(s, 'display.language'), 'zh');
  assert.equal(valueOf(s, 'logging.level'), 'INFO');
  assert.equal(valueOf(s, 'agent.gateway_timeout'), '900');
  assert.equal(valueOf(s, 'max_live_sessions'), '—', 'a missing value renders as an em dash');
  const tzValue = s
    .byK('cfg-timezone')
    .walk()
    .find((n) => n.classList?.contains('cfg-value'));
  assert.equal(tzValue.dir, 'auto', 'user-typed values are direction-auto');
  // The muted customized chip rides exactly the fields that differ from the defaults.
  assert.ok(
    chipOf(s, 'timezone') && chipOf(s, 'display.language') && chipOf(s, 'agent.gateway_timeout'),
  );
  assert.ok(!chipOf(s, 'logging.level'), 'a default value is not chipped');
  assert.ok(!chipOf(s, 'max_live_sessions'));
  // The count badge is the number of customized fields.
  const head = s.nodes().find((n) => n.tagName === 'H2' && /Gateway settings/.test(n.textContent));
  assert.ok(head, 'the group head renders');
  assert.equal(head.walk().find((n) => n.classList?.contains('n'))?.textContent, '3');
  // The field hints and the restart-lag note at the group's foot.
  assert.match(s.byK('cfg-timezone').textContent, /IANA name like Asia\/Taipei/);
  assert.match(s.byK('cfg-logging.level').textContent, /Verbosity of the gateway logs\./);
  assert.match(
    s.text(),
    /Timezone, language and log level apply fully after the gateway restarts\./,
  );
  // Every row offers its editor.
  for (const key of [
    'timezone',
    'display.language',
    'logging.level',
    'agent.gateway_timeout',
    'max_live_sessions',
  ])
    assert.ok(s.byK(`cfg-edit-${key}`), `the ${key} row offers Edit`);
}

// --- the select flow: options, prefill, the dirty gate, the wire, the note + forced refetch ----
{
  const s = setup();
  openFlushed(s);
  withFields(s);
  s.click(s.byK('cfg-edit-logging.level'));
  const sel = s.byK('cfg-input-logging.level');
  assert.ok(sel, 'the inline editor opens');
  assert.equal(sel.tagName, 'SELECT');
  assert.deepEqual(
    sel.children.map((o) => o.value),
    ['DEBUG', 'INFO', 'WARNING', 'ERROR'],
    'the select renders the descriptor options',
  );
  assert.equal(selectedOf(s, 'logging.level'), 'INFO', 'prefilled with the current value');
  // Clean draft: Save is held, and pressing it sends nothing.
  assert.equal(
    s.byK('cfg-save-logging.level').disabled,
    true,
    'Save is held while the draft is clean',
  );
  s.click(s.byK('cfg-save-logging.level'));
  assert.equal(s.gw('config.setField').length, 0, 'a clean draft sends nothing');
  // A changed draft enables Save in place (no rebuild under the caret).
  s.pick('cfg-input-logging.level', 'WARNING');
  assert.equal(s.byK('cfg-save-logging.level').disabled, false);
  s.click(s.byK('cfg-save-logging.level'));
  assert.deepEqual(s.plain(s.gw('config.setField').at(-1)), {
    type: 'hermes_gateway',
    method: 'config.setField',
    params: { key: 'logging.level', value: 'WARNING', profile: 'edith' },
    echo: 'gwcfg.set',
  });
  // The in-flight guard holds the save and the section.
  s.click(s.byK('cfg-save-logging.level'));
  assert.equal(s.gw('config.setField').length, 1, 'the in-flight guard holds the save');
  s.click(s.byK('cfg-edit-timezone'));
  assert.ok(!s.byK('cfg-input-timezone'), 'the in-flight guard holds the editor');
  // Success: the editor closes, one honest line, and the forced refetch updates the chip.
  const gets = s.gw('config.get').length;
  s.reply('gwcfg.set', {
    method: 'config.setField',
    result: { key: 'logging.level', value: 'WARNING' },
  });
  assert.match(s.noteText(), /Settings saved — the gateway reads them from disk\./);
  assert.ok(!s.byK('cfg-input-logging.level'), 'the editor closed after the save');
  assert.ok(s.gw('config.get').length > gets, 'the list is re-read after the write');
  withFields(
    s,
    FIELDS.map((f) =>
      f.key === 'logging.level' ? { ...f, value: 'WARNING', customized: true } : { ...f },
    ),
  );
  assert.ok(chipOf(s, 'logging.level'), 'the chip follows the re-read');
}

// --- the text flow: prefill, the attributes, the trim, '' legal (revert) ------------------------
{
  const s = setup();
  openFlushed(s);
  withFields(s);
  s.click(s.byK('cfg-edit-timezone'));
  const inp = s.byK('cfg-input-timezone');
  assert.ok(inp, 'the inline editor opens');
  assert.equal(inp.type, 'text');
  assert.equal(inp.value, 'Asia/Taipei', 'prefilled with the current value');
  assert.equal(inp.autocomplete, 'off');
  assert.equal(inp.dir, 'auto', 'user-typed text is direction-auto');
  assert.equal(s.byK('cfg-save-timezone').disabled, true, 'Save is held while clean');
  s.setInput('cfg-input-timezone', ' Europe/Berlin ');
  assert.equal(s.byK('cfg-save-timezone').disabled, false);
  s.click(s.byK('cfg-save-timezone'));
  assert.deepEqual(
    s.plain(s.gw('config.setField').at(-1)),
    {
      type: 'hermes_gateway',
      method: 'config.setField',
      params: { key: 'timezone', value: 'Europe/Berlin', profile: 'edith' },
      echo: 'gwcfg.set',
    },
    'the trimmed draft rides the ask',
  );
  // Success, then the revert: '' is legal — it sends the field back to its default.
  s.reply('gwcfg.set', {
    method: 'config.setField',
    result: { key: 'timezone', value: 'Europe/Berlin' },
  });
  withFields(
    s,
    FIELDS.map((f) => (f.key === 'timezone' ? { ...f, value: 'Europe/Berlin' } : { ...f })),
  );
  s.click(s.byK('cfg-edit-timezone'));
  s.setInput('cfg-input-timezone', '');
  assert.equal(s.byK('cfg-save-timezone').disabled, false, 'clearing the field is a change');
  s.click(s.byK('cfg-save-timezone'));
  assert.equal(s.gw('config.setField').at(-1).params.value, '', "'' is legal — it reverts");
}

// --- the number flow: prefill, the local refusals with ZERO sends, the valid send ---------------
{
  const s = setup();
  openFlushed(s);
  withFields(s);
  s.click(s.byK('cfg-edit-agent.gateway_timeout'));
  const inp = s.byK('cfg-input-agent.gateway_timeout');
  assert.ok(inp, 'the inline editor opens');
  assert.equal(inp.type, 'number');
  assert.equal(inp.value, '900', 'the number is prefilled');
  assert.equal(inp.min, '0');
  assert.equal(inp.step, '1');
  assert.equal(s.byK('cfg-save-agent.gateway_timeout').disabled, true, 'Save is held while clean');
  // Invalid drafts are refused locally — the hint says why, ZERO sends ride.
  for (const bad of ['-5', '1.5', 'abc', '', '  ']) {
    s.setInput('cfg-input-agent.gateway_timeout', bad);
    s.click(s.byK('cfg-save-agent.gateway_timeout'));
    assert.equal(
      s.gw('config.setField').length,
      0,
      `an invalid draft sends nothing: ${JSON.stringify(bad)}`,
    );
    assert.match(s.text(), /whole number of 0 or more/);
  }
  // A valid draft rides the ask as a number.
  s.setInput('cfg-input-agent.gateway_timeout', '0');
  s.click(s.byK('cfg-save-agent.gateway_timeout'));
  assert.deepEqual(s.plain(s.gw('config.setField').at(-1)), {
    type: 'hermes_gateway',
    method: 'config.setField',
    params: { key: 'agent.gateway_timeout', value: 0, profile: 'edith' },
    echo: 'gwcfg.set',
  });
}

// --- one editor at a time: the toggle, the switch, Cancel discards ------------------------------
{
  const s = setup();
  openFlushed(s);
  withFields(s);
  s.click(s.byK('cfg-edit-timezone'));
  s.click(s.byK('cfg-edit-logging.level'));
  assert.ok(!s.byK('cfg-input-timezone'), 'one editor at a time — the first closed');
  assert.ok(s.byK('cfg-input-logging.level'), 'the second opened');
  s.pick('cfg-input-logging.level', 'ERROR');
  s.click(s.byK('cfg-cancel-logging.level'));
  assert.ok(!s.byK('cfg-input-logging.level'), 'Cancel discards and closes');
  assert.equal(s.gw('config.setField').length, 0, 'the discarded draft never went out');
  s.click(s.byK('cfg-edit-logging.level'));
  assert.equal(
    selectedOf(s, 'logging.level'),
    'INFO',
    'reopening prefills the loaded value, not the discarded draft',
  );
  // The Edit link toggles the open editor shut.
  s.click(s.byK('cfg-edit-logging.level'));
  assert.ok(!s.byK('cfg-input-logging.level'), 'the second press closes the editor');
}

// --- the typed errors: bad_request keeps the text, not_found forces a re-read --------------------
{
  const s = setup();
  openFlushed(s);
  withFields(s);
  s.click(s.byK('cfg-edit-logging.level'));
  s.pick('cfg-input-logging.level', 'ERROR');
  s.click(s.byK('cfg-save-logging.level'));
  // A typed error keeps the editor and its selection, with a Retry that re-sends.
  s.reply('gwcfg.set', {
    method: 'config.setField',
    error: {
      code: 'bad_request',
      message: 'that value must be one of: DEBUG, INFO, WARNING, ERROR',
    },
  });
  assert.match(s.text(), /must be one of/);
  assert.ok(s.byK('cfg-save-retry'));
  assert.equal(selectedOf(s, 'logging.level'), 'ERROR', 'the refused save keeps the selection');
  const sets = s.gw('config.setField').length;
  s.click(s.byK('cfg-save-retry'));
  assert.equal(s.gw('config.setField').length, sets + 1, 'Retry re-sends the save');
  // A 404 (a pick the gateway no longer knows) shows the message AND forces a re-read.
  const gets = s.gw('config.get').length;
  s.reply('gwcfg.set', {
    method: 'config.setField',
    error: { code: 'not_found', message: "Profile 'edith' does not exist." },
  });
  assert.ok(s.gw('config.get').length > gets, 'not_found forces a re-read');
  assert.match(s.text(), /does not exist/);
}

// --- the single 20 s tier: typed config_timeout; a lapsed save forces a re-read -----------------
{
  // The read gives up typed, with its Retry — nothing was written, so no forced re-read.
  const s = setup();
  openFlushed(s);
  assert.equal(s.gw('config.get').length, 1, 'the settings read went out');
  s.fireTimers(20_000);
  assert.match(s.text(), /did not answer "config\.get" within 20 s/);
  assert.ok(s.byK('cfg-retry'));
  const gets = s.gw('config.get').length;
  s.click(s.byK('cfg-retry'));
  assert.equal(s.gw('config.get').length, gets + 1, 'Retry re-sends the read');
}
{
  // A lapsed SAVE has an unknown outcome (the write may have landed): the typed error rides
  // AND the list is re-read either way.
  const s = setup();
  openFlushed(s);
  withFields(s);
  s.click(s.byK('cfg-edit-timezone'));
  s.setInput('cfg-input-timezone', 'UTC');
  s.click(s.byK('cfg-save-timezone'));
  const gets = s.gw('config.get').length;
  s.fireTimers(20_000);
  assert.match(s.text(), /did not answer "config\.setField" within 20 s/);
  assert.ok(s.byK('cfg-save-retry'));
  assert.equal(s.byK('cfg-input-timezone').value, 'UTC', 'the lapsed save keeps the typed text');
  assert.ok(s.gw('config.get').length > gets, 'the lapsed save forces a re-read');
  s.click(s.byK('cfg-save-retry'));
  assert.equal(s.gw('config.setField').length, 2, 'Retry re-sends the save');
}

// --- the states: loading, the typed error + Retry, the pick-move re-read, not-connected ---------
{
  const s = setup();
  s.openModel();
  assert.match(s.text(), /Reading the gateway settings…/);
  s.fireTimers(1);
  s.reply('gwcfg.get', {
    method: 'config.get',
    error: { code: 'rest_unreachable', message: 'the gateway could not be reached.' },
  });
  assert.match(s.text(), /could not be reached/);
  assert.ok(s.byK('cfg-retry'));
  const gets = s.gw('config.get').length;
  s.click(s.byK('cfg-retry'));
  assert.equal(s.gw('config.get').length, gets + 1, 'Retry re-sends the read');
  withFields(s);
  assert.equal(valueOf(s, 'timezone'), 'Asia/Taipei', 'the retry recovers the rows');
  // The settings are profile-scoped: a moved pick re-reads them with the new profile.
  s.win.__panel({
    kind: 'state',
    state: { ...STATE, chatBackend: { provider: 'hermes', profile: 'work' } },
  });
  assert.ok(s.gw('config.get').length > gets + 1, 'a pick move re-reads the settings');
  assert.equal(s.gw('config.get').at(-1).params.profile, 'work');
  // The not-connected guard rides the same error line.
  s.reply('gwcfg.get', { method: 'config.get', error: { message: 'gateway not connected' } });
  assert.match(s.text(), /gateway not connected/);
  assert.ok(s.byK('cfg-retry'));
}

// --- the stale-flag re-read: a write outranks an older read in flight ---------------------------
{
  const s = setup();
  openFlushed(s);
  withFields(s); // read #1 answered
  s.win.__panel({
    kind: 'state',
    state: { ...STATE, chatBackend: { provider: 'hermes', profile: 'other' } },
  });
  assert.equal(s.gw('config.get').length, 2, 'the pick move re-reads immediately');
  s.click(s.byK('cfg-edit-timezone'));
  s.setInput('cfg-input-timezone', 'UTC');
  s.click(s.byK('cfg-save-timezone'));
  s.reply('gwcfg.set', {
    method: 'config.setField',
    result: { key: 'timezone', value: 'UTC' },
  });
  assert.equal(s.gw('config.get').length, 2, 'the re-read waits for the older read in flight');
  s.reply('gwcfg.get', {
    method: 'config.get',
    result: { fields: FIELDS.map((f) => ({ ...f })) },
  });
  assert.equal(s.gw('config.get').length, 3, 'the re-read goes out once the older read lands');
}

// --- the Model page owns its echoes: AgentsConsole never sees them -------------------------------
{
  const s = setup();
  openFlushed(s);
  const seen = [];
  s.win.AgentsConsole = { onMessage: (m) => seen.push(m) };
  withFields(s);
  s.click(s.byK('cfg-edit-timezone'));
  s.setInput('cfg-input-timezone', 'UTC');
  s.click(s.byK('cfg-save-timezone'));
  s.reply('gwcfg.set', {
    method: 'config.setField',
    result: { key: 'timezone', value: 'UTC' },
  });
  assert.equal(seen.length, 0, 'gwcfg.* echoes stay with the Model page');
  s.win.__panel({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: { sessions: [] },
  });
  assert.equal(seen.length, 1, 'other gateway traffic still reaches the console');
}

console.log('gateway settings panel tests: passed');
