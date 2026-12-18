// The Routines tab's cron CRUD (showcase/panel/panel.js) under a fake DOM and a fake Tauri bridge:
// the gateway wire contract (method/params/echo per ask), the job list and its actions (pause,
// resume, fire, history, edit, two-step delete), the inline create/edit form and its validation,
// the blueprint gallery and instantiate, the delivery targets, typed errors with Retry, the
// give-up timeouts, the cron.changed refresh, and the read-only CLI summary staying intact.
// Run: node test/routinescrud.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');

// --- the fake DOM: enough of it for the panel IIFE to boot and the Routines tab to draw --------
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

const JOBS = [
  {
    id: 'j1',
    name: 'Morning brief',
    prompt: 'Summarise',
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    schedule_display: 'every day at 9:00',
    state: 'scheduled',
    enabled: true,
    next_run_at: '2026-12-20T09:00:00',
    deliver: 'local',
  },
  {
    id: 'j2',
    name: 'Night tidy',
    schedule: '0 22 * * *',
    state: 'paused',
    enabled: false,
    deliver: 'local',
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
    noteText: () => node('note').textContent,
    /** The gateway asks sent for one method, in order. */
    gw: (method) => sent.filter((m) => m.type === 'hermes_gateway' && m.method === method),
    /** Injects a gatewayRpc reply. */
    reply: (echo, extra) => win.__panel({ kind: 'agents', view: 'gatewayRpc', echo, ...extra }),
    click: (n) => {
      assert.ok(n, 'the control exists');
      n.listeners.click?.({ target: n, preventDefault() {}, stopPropagation() {} });
    },
    type: (n, v) => {
      assert.ok(n, 'the field exists');
      n.value = v;
      n.listeners.input?.({ target: n });
    },
    keydown: (n, key) =>
      n.listeners.keydown?.({ key, target: n, preventDefault() {}, stopPropagation() {} }),
    /** Fires every pending timer whose delay is at most `ms`. */
    fireTimers: (ms = Infinity) => {
      for (const [id, t] of [...timers]) {
        if (t.ms <= ms) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    /** Opens the panel with state, then the Routines tab. */
    openRoutines() {
      win.__panel({ kind: 'state', state: STATE });
      win.__jarvisTab('routines');
    },
  };
};

// --- the wire contract: every ask carries its method, nested params and echo key ---------------
{
  const s = setup();
  s.win.__panel({ kind: 'state', state: STATE });
  s.win.__jarvisTab('routines');
  assert.deepEqual(s.plain(s.gw('cron.list')[0]), {
    type: 'hermes_gateway',
    method: 'cron.list',
    params: {},
    echo: 'gwcronlist',
  });
  assert.deepEqual(s.plain(s.gw('cron.blueprints')[0]), {
    type: 'hermes_gateway',
    method: 'cron.blueprints',
    params: {},
    echo: 'gwcronbp',
  });
  assert.deepEqual(s.plain(s.gw('cron.targets')[0]), {
    type: 'hermes_gateway',
    method: 'cron.targets',
    params: {},
    echo: 'gwcrontargets',
  });
  assert.ok(
    s.sent.some((m) => m.type === 'hermes_abilities' && m.view === 'routines'),
    'the read-only CLI summary still asks for its list',
  );
  // Loading states for every ask, and the three sections in order.
  assert.match(s.text(), /Reading the schedule…/);
  assert.match(s.text(), /Reading the blueprints…/);
  assert.match(s.text(), /Reading the cron list…/);
  const at = (word) => s.text().indexOf(word);
  assert.ok(
    at('Scheduled jobs') < at('Blueprints') && at('Blueprints') < at('Hermes cron jobs'),
    'CRUD, then blueprints, then the read-only summary',
  );
}

// --- the job list: names, schedules, states and per-job actions -------------------------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  assert.match(s.text(), /Morning brief/);
  assert.match(s.text(), /every day at 9:00/, 'the display schedule rides on the row');
  assert.match(s.text(), /Night tidy/);
  assert.match(s.text(), /scheduled/);
  assert.match(s.text(), /paused/);
  assert.ok(s.byK('cron-toggle:j1'), 'pause/resume per job');
  assert.equal(s.byK('cron-toggle:j1').textContent, 'Pause');
  assert.equal(s.byK('cron-toggle:j2').textContent, 'Resume', 'a paused job offers Resume');
  for (const k of ['cron-fire:j1', 'cron-hist:j1', 'cron-edit:j1', 'cron-del:j1'])
    assert.ok(s.byK(k), `${k} exists`);
  assert.ok(s.byK('cron-new'), 'the New job button');
  // A held, fresh list is not re-read when the tab is revisited.
  const asked = s.gw('cron.list').length;
  s.win.__jarvisTab('home');
  s.win.__jarvisTab('routines');
  assert.equal(s.gw('cron.list').length, asked, 'no re-read while the held list is fresh');
}

// --- pause/resume: the verb rides, the note says so, the list is re-read ------------------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.click(s.byK('cron-toggle:j1'));
  assert.deepEqual(s.plain(s.gw('cron.action').at(-1)), {
    type: 'hermes_gateway',
    method: 'cron.action',
    params: { id: 'j1', verb: 'pause' },
    echo: 'gwcronaction',
  });
  s.reply('gwcronaction', { method: 'cron.action', result: { ok: true } });
  assert.match(s.noteText(), /Routine paused/);
  // The job's state moved: the visible tab re-reads the list.
  assert.ok(s.gw('cron.list').length >= 2, 'the list is re-read after the action');
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
}

// --- fire: its own method, its own echo, its own longer timeout ---------------------------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.click(s.byK('cron-fire:j1'));
  assert.deepEqual(s.plain(s.gw('cron.fire').at(-1)), {
    type: 'hermes_gateway',
    method: 'cron.fire',
    params: { id: 'j1' },
    echo: 'gwcronfire',
  });
  assert.ok(
    [...s.timers.values()].some((t) => t.ms === 130_000),
    "the fire ask waits the sidecar's synchronous-run budget",
  );
  s.reply('gwcronfire', { method: 'cron.fire', result: { ok: true } });
  assert.match(s.noteText(), /triggered/);
  // A refused fire renders the typed message inline with a Retry — no hang.
  s.click(s.byK('cron-fire:j2'));
  s.reply('gwcronfire', {
    method: 'cron.fire',
    error: { code: 'rest_conflict', message: 'The job is already running.' },
  });
  assert.match(s.text(), /already running/);
  const fires = s.gw('cron.fire').length;
  s.click(s.byK('cron-act-retry'));
  assert.equal(s.gw('cron.fire').length, fires + 1, 'Retry re-sends the fire');
  s.reply('gwcronfire', { method: 'cron.fire', result: { ok: true } });
}

// --- the two-step delete: confirm in the row, cancel steps back out ------------------------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.click(s.byK('cron-del:j2'));
  assert.match(s.text(), /Delete “Night tidy”\?/);
  assert.ok(s.byK('cron-del-yes:j2') && s.byK('cron-del-no:j2'));
  s.click(s.byK('cron-del-no:j2'));
  assert.ok(!s.byK('cron-del-yes:j2'), 'Cancel steps back out without sending');
  assert.equal(s.gw('cron.action').length, 0);
  s.click(s.byK('cron-del:j2'));
  s.click(s.byK('cron-del-yes:j2'));
  assert.deepEqual(s.plain(s.gw('cron.action').at(-1).params), { id: 'j2', verb: 'delete' });
  s.reply('gwcronaction', { method: 'cron.action', result: { ok: true } });
  assert.match(s.noteText(), /deleted/);
  assert.ok(!/Night tidy/.test(s.text()), 'the job leaves the held list at once');
}

// --- run history: asked per job, newest rows render, a late answer is dropped --------------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.click(s.byK('cron-hist:j1'));
  assert.deepEqual(s.plain(s.gw('cron.runs').at(-1)), {
    type: 'hermes_gateway',
    method: 'cron.runs',
    params: { id: 'j1', limit: 20 },
    echo: 'gwcronruns',
  });
  assert.match(s.text(), /Reading the run history…/);
  s.reply('gwcronruns', {
    method: 'cron.runs',
    result: { runs: [{ id: 'r1', title: 'completed', started_at: 1765999200 }] },
  });
  assert.match(s.text(), /completed/);
  // The history was answered: a second, late gwcronruns belongs to nobody and is dropped.
  s.reply('gwcronruns', { method: 'cron.runs', result: { runs: [{ id: 'r2', title: 'stale' }] } });
  assert.ok(!/stale/.test(s.text()), 'a late answer for a closed history is dropped');
  s.click(s.byK('cron-hist:j1'));
  assert.ok(!/completed/.test(s.text()), 'History toggles the block shut');
  // An error renders with its Retry.
  s.click(s.byK('cron-hist:j1'));
  s.reply('gwcronruns', {
    method: 'cron.runs',
    error: { code: 'not_found', message: 'No such job.' },
  });
  assert.match(s.text(), /No such job\./);
  const runs = s.gw('cron.runs').length;
  s.click(s.byK('cron-runs-retry'));
  assert.equal(s.gw('cron.runs').length, runs + 1);
  s.reply('gwcronruns', { method: 'cron.runs', result: { runs: [] } });
  assert.match(s.text(), /No runs recorded/);
}

// --- the create form: inline fields, validation, the save wire, the upsert -----------------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.reply('gwcrontargets', {
    method: 'cron.targets',
    result: {
      targets: [
        { id: 'local', name: 'Local' },
        { id: 'telegram', name: 'Telegram' },
      ],
    },
  });
  s.click(s.byK('cron-new'));
  assert.match(s.text(), /New job/);
  assert.ok(s.byK('cron-f-name') && s.byK('cron-f-schedule') && s.byK('cron-f-prompt'));
  // No schedule: a typed inline error, nothing sent.
  s.click(s.byK('cron-save'));
  assert.match(s.text(), /Give the job a schedule/);
  assert.equal(s.gw('cron.save').length, 0);
  // Escape steps back out of the form.
  s.keydown(s.byK('cron-f-name'), 'Escape');
  assert.ok(!s.byK('cron-f-name'), 'Escape closes the form');
  // Fill it in: Enter saves from an input, the job rides nested under `job`.
  s.click(s.byK('cron-new'));
  s.type(s.byK('cron-f-name'), 'Standup');
  s.type(s.byK('cron-f-schedule'), '0 9 * * 1-5');
  s.type(s.byK('cron-f-prompt'), 'Summarise the overnight mail.');
  const sel = s.byK('cron-f-deliver');
  assert.ok(
    sel.children.some((o) => o.textContent === 'Telegram'),
    'the targets fill the select',
  );
  sel.value = 'telegram';
  sel.listeners.change?.({ target: sel });
  s.keydown(s.byK('cron-f-name'), 'Enter');
  const save = s.gw('cron.save').at(-1);
  assert.deepEqual(s.plain(save.params), {
    job: {
      name: 'Standup',
      schedule: '0 9 * * 1-5',
      prompt: 'Summarise the overnight mail.',
      deliver: 'telegram',
    },
  });
  assert.equal(save.echo, 'gwcronsave');
  s.reply('gwcronsave', {
    method: 'cron.save',
    result: { job: { id: 'j9', name: 'Standup', schedule: '0 9 * * 1-5', state: 'scheduled' } },
  });
  assert.match(s.noteText(), /Routine saved/);
  assert.ok(!s.byK('cron-f-name'), 'the form closes on success');
  assert.match(s.text(), /Standup/, 'the saved job is upserted into the list');
  // A refused save keeps the form open with the typed message, and Retry re-sends.
  s.click(s.byK('cron-new'));
  s.type(s.byK('cron-f-schedule'), '99 * * *');
  s.click(s.byK('cron-save'));
  s.reply('gwcronsave', {
    method: 'cron.save',
    error: { code: 'bad_request', message: 'That schedule is not valid.' },
  });
  assert.match(s.text(), /not valid/);
  assert.ok(s.byK('cron-f-name'), 'the form stays open with its values');
  const saves = s.gw('cron.save').length;
  s.click(s.byK('cron-save-retry'));
  assert.equal(s.gw('cron.save').length, saves + 1);
  s.reply('gwcronsave', {
    method: 'cron.save',
    result: { job: { id: 'j10', schedule: '99 * * *' } },
  });
}

// --- edit: the form pre-fills from the record, the id rides on the save ---------------------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.click(s.byK('cron-edit:j1'));
  assert.equal(s.byK('cron-f-name').value, 'Morning brief');
  assert.equal(s.byK('cron-f-schedule').value, '0 9 * * *', 'the schedule expression pre-fills');
  assert.equal(s.byK('cron-f-prompt').value, 'Summarise');
  assert.match(s.text(), /Edit “Morning brief”/);
  s.type(s.byK('cron-f-schedule'), '30 9 * * *');
  s.click(s.byK('cron-save'));
  assert.deepEqual(s.plain(s.gw('cron.save').at(-1).params.job), {
    name: 'Morning brief',
    schedule: '30 9 * * *',
    prompt: 'Summarise',
    deliver: 'local',
    id: 'j1',
  });
  s.reply('gwcronsave', {
    method: 'cron.save',
    result: {
      job: { id: 'j1', name: 'Morning brief', schedule: '30 9 * * *', state: 'scheduled' },
    },
  });
  assert.match(s.text(), /30 9 \* \* \*/, 'the edited record replaces the old one');
}

// --- blueprints: the gallery lists them, Use pre-fills the slots, instantiate creates --------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronbp', {
    method: 'cron.blueprints',
    result: {
      blueprints: [
        {
          key: 'daily-news',
          title: 'Daily news',
          description: 'Summarise the feed.',
          category: 'news',
          fields: [{ name: 'time', label: 'Time', default: '07:30' }],
        },
      ],
    },
  });
  assert.match(s.text(), /Daily news/);
  assert.match(s.text(), /Summarise the feed\./);
  s.click(s.byK('cron-bp-use:daily-news'));
  assert.match(s.text(), /“Daily news”/);
  const slot = s.byK('cron-f-bp-0');
  assert.equal(slot.value, '07:30', 'the slot pre-fills from the blueprint default');
  s.type(slot, '08:00');
  s.click(s.byK('cron-save'));
  const inst = s.gw('cron.instantiate').at(-1);
  assert.deepEqual(s.plain(inst.params), { key: 'daily-news', time: '08:00' });
  assert.equal(inst.echo, 'gwcronsave', 'instantiate answers on the save echo');
  s.reply('gwcronsave', {
    method: 'cron.instantiate',
    result: { job: { id: 'j11', name: 'Daily news', state: 'scheduled' } },
  });
  assert.match(s.noteText(), /Created from the blueprint/);
  assert.match(s.text(), /Daily news/);
}

// --- list error + Retry, and the give-up timeouts ------------------------------------------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronlist', {
    method: 'cron.list',
    error: { code: 'rest_unreachable', message: 'The gateway could not be reached.' },
  });
  assert.match(s.text(), /could not be reached/);
  assert.ok(s.byK('cron-list-retry'));
  const asks = s.gw('cron.list').length;
  s.click(s.byK('cron-list-retry'));
  assert.equal(s.gw('cron.list').length, asks + 1, 'Retry re-sends the list ask');
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  assert.match(s.text(), /Morning brief/, 'the retry recovers the list');
}
{
  // Silence is an error too: the 20 s budget lapses into a typed message with a Retry.
  const s = setup();
  s.openRoutines();
  s.fireTimers(20_000);
  assert.match(s.text(), /did not answer "cron\.list" within 20 s/);
  assert.ok(s.byK('cron-list-retry'));
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.click(s.byK('cron-fire:j1'));
  s.fireTimers(130_000);
  assert.match(s.text(), /did not answer "cron\.fire" within 130 s/);
  assert.ok(s.byK('cron-act-retry'));
}

// --- cron.changed: the visible tab re-reads; a hidden tab waits for its return --------------------
{
  const s = setup();
  s.openRoutines();
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.reply('gwcronbp', { method: 'cron.blueprints', result: { blueprints: [] } });
  s.reply('gwcrontargets', { method: 'cron.targets', result: { targets: [] } });
  let asked = s.gw('cron.list').length;
  s.win.__panel({ kind: 'agents', view: 'gatewayEvent', type: 'cron.changed', payload: {} });
  assert.equal(s.gw('cron.list').length, asked + 1, 'the visible tab re-reads on the event');
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.win.__jarvisTab('home');
  asked = s.gw('cron.list').length;
  s.win.__panel({ kind: 'agents', view: 'gatewayEvent', type: 'cron.changed', payload: {} });
  assert.equal(s.gw('cron.list').length, asked, 'a hidden tab is not re-read');
  s.win.__jarvisTab('routines');
  assert.equal(s.gw('cron.list').length, asked + 1, 'coming back re-reads the stale list');
}

// --- the Routines tab owns its echoes: AgentsConsole never sees them -------------------------------
{
  const s = setup();
  s.openRoutines();
  const seen = [];
  s.win.AgentsConsole = { onMessage: (m) => seen.push(m) };
  s.reply('gwcronlist', { method: 'cron.list', result: { jobs: JOBS } });
  s.win.__panel({ kind: 'agents', view: 'gatewayEvent', type: 'cron.changed', payload: {} });
  assert.equal(seen.length, 0, 'cron echoes and cron.changed stay with the Routines tab');
  s.win.__panel({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: { sessions: [] },
  });
  assert.equal(seen.length, 1, 'other gateway traffic still reaches the console');
}

// --- the read-only CLI summary still renders beside the CRUD ----------------------------------------
{
  const s = setup();
  s.openRoutines();
  const seq = s.sent.filter((m) => m.type === 'hermes_abilities').at(-1).seq;
  s.win.__panel({
    kind: 'abilities',
    view: 'routines',
    seq,
    profile: 'work',
    jobs: [{ id: 'c1', name: 'CLI job', schedule: '0 7 * * *', state: 'active', nextRun: 'soon' }],
  });
  assert.match(s.text(), /Hermes cron jobs/);
  assert.match(s.text(), /1 job · 1 active/);
  assert.match(s.text(), /CLI job/);
  assert.match(s.text(), /The work profile's schedule\./);
}

console.log('routines crud tests: passed');
