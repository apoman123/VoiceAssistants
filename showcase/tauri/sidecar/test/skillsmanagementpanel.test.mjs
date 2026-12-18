// The Skills tab's gateway management (showcase/panel/panel.js) under a fake DOM and a fake
// Tauri bridge: the wire contract (method/params/echo per ask, profile scoped, no CLI skills
// read), the rich list with its meta words and badges, the optimistic enable/disable (flip,
// rollback on a typed error, the re-read after a write, the essential-skill echo-then-restore
// rendering as server truth with no error UI), the lock affordance (hint text, stale-404
// re-read, 500 detail with Retry), the house paging over a 170-row fixture, the 20 s give-up
// typed timeout, the loading / empty / error states, and the AgentsConsole isolation of the
// skills echoes. Run: node test/skillsmanagementpanel.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');

// --- the fake DOM: enough of it for the panel IIFE to boot and the Abilities page to draw -----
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

// The gateway's own skill rows (skills.py:343-378's shape, already sorted sidecar-side).
const SKILLS = [
  {
    name: 'alpha',
    description: 'an uncategoryd skill',
    category: null,
    enabled: true,
    locked: false,
    usage: 0,
    provenance: 'agent',
  },
  {
    name: 'hermes-agent',
    description: 'Configure, extend, or contribute to Hermes Agent',
    category: null,
    enabled: true,
    locked: false,
    usage: 180,
    provenance: 'bundled',
  },
  {
    name: 'vastai',
    description: 'Rent and manage GPU instances on Vast.ai',
    category: 'devops',
    enabled: false,
    locked: true,
    usage: 12,
    provenance: 'external',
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
    /** Finds a skill row (<li class="skill-item">) by the name it shows. */
    row: (name) =>
      pane()
        .walk()
        .find((n) => n.classList?.contains('skill-item') && (n.textContent ?? '').includes(name)) ??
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
    /** Opens the panel with state, then the Skills tab. */
    openSkills() {
      win.__panel({ kind: 'state', state: STATE });
      win.__jarvisTab('skills');
    },
  };
};
/** Answers the list ask with the fixture skills (cloned: the panel's optimistic flips mutate
 *  the held rows, and the fixture must stay pristine for the next block). */
const withList = (s, skills = SKILLS) =>
  s.reply('gwskills.list', {
    method: 'skills.list',
    result: { skills: skills.map((k) => ({ ...k })) },
  });

// --- the wire contract: every ask carries its method, nested params and echo key ---------------
{
  const s = setup();
  s.openSkills();
  assert.deepEqual(s.plain(s.gw('skills.list')[0]), {
    type: 'hermes_gateway',
    method: 'skills.list',
    params: { profile: 'work' },
    echo: 'gwskills.list',
  });
  // The rich list supersedes the CLI parse: no hermes_abilities skills read goes out.
  assert.ok(
    !s.sent.some((m) => m.type === 'hermes_abilities' && m.view === 'skills'),
    'the CLI skills read is gone from this tab',
  );
  // Loading state, and a held fresh list is not re-read when the tab is revisited.
  assert.match(s.text(), /Reading the skills…/);
  withList(s);
  const asked = s.gw('skills.list').length;
  s.win.__jarvisTab('home');
  s.win.__jarvisTab('skills');
  assert.equal(s.gw('skills.list').length, asked, 'no re-read while the held list is fresh');
  // A moved profile pick re-reads with the new profile.
  s.win.__panel({
    kind: 'state',
    state: { ...STATE, chatBackend: { provider: 'hermes', profile: 'other' } },
  });
  s.win.__jarvisTab('skills');
  assert.ok(s.gw('skills.list').length > asked, 'a profile switch re-reads the list');
  assert.equal(s.gw('skills.list').at(-1).params.profile, 'other');
}

// --- the rows: names, meta words, the provenance badge, every row controllable ------------------
{
  const s = setup();
  s.openSkills();
  withList(s);
  assert.match(s.text(), /Skills — 3/);
  assert.match(s.text(), /alpha/);
  assert.match(s.text(), /hermes-agent/);
  assert.match(s.text(), /devops/, 'the category rides on the row');
  assert.match(s.text(), /180 uses/);
  assert.match(s.text(), /12 uses/);
  assert.match(s.text(), /on/);
  assert.match(s.text(), /off/);
  // The badge shows for informative provenance ('bundled'), not for the common 'external'.
  const hermesRow = s.row('hermes-agent');
  assert.ok(
    hermesRow
      .walk()
      .some((n) => n.classList?.contains('skill-badge') && n.textContent === 'bundled'),
    "the 'bundled' provenance badges",
  );
  const vastaiRow = s.row('vastai');
  assert.ok(
    !vastaiRow.walk().some((n) => n.textContent === 'external'),
    "'external' is the common case: no badge",
  );
  // Every row is controllable — provenance is informational, never a no-controls concept.
  assert.ok(s.byK('skills-toggle:alpha'), 'the agent-provenance row still toggles');
  assert.ok(s.byK('skills-lock:alpha'), 'the agent-provenance row still locks');
  assert.equal(s.byK('skills-toggle:vastai').textContent, 'Enable', 'an off skill offers Enable');
  assert.equal(s.byK('skills-lock:vastai').textContent, 'Unlock', 'a locked skill offers Unlock');
  // The lock hint says exactly what lock does (agent edits stop; the user's do not).
  assert.match(
    s.text(),
    /Stops the agent from editing this skill — you still can\./,
    'the lock hint is exact',
  );
  // The locked row is marked at a glance.
  assert.equal(vastaiRow.getAttribute('data-locked'), 'true');
  assert.ok(
    vastaiRow
      .walk()
      .some((n) => n.classList?.contains('skill-badge') && n.textContent === 'locked'),
  );
}

// --- enable/disable: the optimistic flip, the wire, the rollback, the Retry, the re-read --------
{
  const s = setup();
  s.openSkills();
  withList(s);
  s.click(s.byK('skills-toggle:alpha')); // on → off
  assert.deepEqual(s.plain(s.gw('skills.setEnabled').at(-1)), {
    type: 'hermes_gateway',
    method: 'skills.setEnabled',
    params: { name: 'alpha', enabled: false, profile: 'work' },
    echo: 'gwskills.enabled',
  });
  // The row flipped before the answer arrived, and the button is held while the write runs.
  assert.match(s.row('alpha').textContent, /off/);
  assert.equal(s.byK('skills-toggle:alpha').disabled, true);
  // A typed error rolls the row back and shows the message with a Retry that re-sends.
  s.reply('gwskills.enabled', {
    method: 'skills.setEnabled',
    error: { code: 'bad_request', message: 'name and enabled are required.' },
  });
  assert.match(s.row('alpha').textContent, /on/, 'the row rolled back');
  assert.match(s.text(), /name and enabled are required/);
  assert.ok(s.byK('skills-toggle-retry'));
  const asked = s.gw('skills.setEnabled').length;
  s.click(s.byK('skills-toggle-retry'));
  assert.equal(s.gw('skills.setEnabled').length, asked + 1, 'Retry re-sends the flip');
  assert.equal(s.gw('skills.setEnabled').at(-1).params.name, 'alpha');
  // Success: no next-session note (the toggle is immediate), just the re-read as the truth.
  s.reply('gwskills.enabled', {
    method: 'skills.setEnabled',
    result: { name: 'alpha', enabled: false },
  });
  assert.ok(!/next session/.test(s.noteText()), 'no takes-effect note for skills');
  assert.ok(s.gw('skills.list').length >= 2, 'the list is re-read after the write');
  withList(
    s,
    SKILLS.map((k) => (k.name === 'alpha' ? { ...k, enabled: false } : k)),
  );
  assert.match(s.row('alpha').textContent, /off/, 'the re-read keeps the server state');
  assert.ok(!s.byK('skills-toggle-retry'), 'the error line clears on success');
}
{
  // The essential-skill wrinkle: the route echoes success but silently drops the disable, so
  // the re-read restores 'hermes-agent' — server truth, rendered with no error UI anywhere.
  const s = setup();
  s.openSkills();
  withList(s);
  s.click(s.byK('skills-toggle:hermes-agent')); // on → off
  s.reply('gwskills.enabled', {
    method: 'skills.setEnabled',
    result: { name: 'hermes-agent', enabled: false },
  });
  assert.ok(s.gw('skills.list').length >= 2, 'the re-read went out');
  withList(s); // the server's truth: still on
  assert.match(s.row('hermes-agent').textContent, /on/, 'the essential skill is restored');
  assert.ok(!s.byK('skills-toggle-retry'), 'a restored essential skill is not an error');
  assert.ok(!/rest|error|refused|failed/i.test(s.text()), 'no error UI for the restore');
}

// --- lock: the wire, the stale-404 re-read, the 500 detail with Retry ---------------------------
{
  const s = setup();
  s.openSkills();
  withList(s);
  s.click(s.byK('skills-lock:alpha')); // unlocked → locked
  assert.deepEqual(s.plain(s.gw('skills.setLocked').at(-1)), {
    type: 'hermes_gateway',
    method: 'skills.setLocked',
    params: { name: 'alpha', locked: true, profile: 'work' },
    echo: 'gwskills.locked',
  });
  // The optimistic lock stands while the write runs; the button is held.
  assert.match(s.row('alpha').textContent, /locked/);
  assert.equal(s.byK('skills-lock:alpha').disabled, true);
  s.reply('gwskills.locked', {
    method: 'skills.setLocked',
    result: { name: 'alpha', locked: true },
  });
  assert.ok(s.gw('skills.list').length >= 2, 'the list is re-read after the lock');
  withList(
    s,
    SKILLS.map((k) => (k.name === 'alpha' ? { ...k, locked: true } : k)),
  );
  assert.match(s.row('alpha').textContent, /locked/);
  // A stale row (not_found) is not an error to Retry: the re-read says what is left.
  const asked = s.gw('skills.list').length;
  s.click(s.byK('skills-lock:alpha'));
  s.reply('gwskills.locked', {
    method: 'skills.setLocked',
    error: { code: 'not_found', message: "Skill 'alpha' not found." },
  });
  assert.ok(s.gw('skills.list').length > asked, 'not_found re-reads the list');
  assert.ok(!s.byK('skills-lock-retry'), 'a stale row is not an error to Retry');
  // A 500 carrying the route's detail renders as-is with a Retry that re-sends.
  withList(s);
  s.click(s.byK('skills-lock:alpha'));
  s.reply('gwskills.locked', {
    method: 'skills.setLocked',
    error: {
      code: 'rest_unreachable',
      message: "Could not lock 'alpha': skills/.usage.json is not writable.",
    },
  });
  assert.match(s.text(), /\.usage\.json is not writable/, 'the 500 detail renders');
  assert.equal(s.byK('skills-lock:alpha').textContent, 'Lock', 'the row rolled its lock back');
  assert.notEqual(s.row('alpha').getAttribute('data-locked'), 'true');
  assert.ok(s.byK('skills-lock-retry'));
  const locks = s.gw('skills.setLocked').length;
  s.click(s.byK('skills-lock-retry'));
  assert.equal(s.gw('skills.setLocked').length, locks + 1, 'Retry re-sends the lock');
  assert.equal(s.gw('skills.setLocked').at(-1).params.name, 'alpha');
  s.reply('gwskills.locked', {
    method: 'skills.setLocked',
    result: { name: 'alpha', locked: true },
  });
}

// --- the list states: empty, error + Retry, and the give-up timeouts -----------------------------
{
  const s = setup();
  s.openSkills();
  s.reply('gwskills.list', { method: 'skills.list', result: { skills: [] } });
  assert.match(s.text(), /No skills in this profile yet\./);
  assert.ok(!s.byK('skills-list-retry'), 'an empty list is not an error');
  // A refused read renders the typed message with a Retry that re-sends.
  s.reply('gwskills.list', {
    method: 'skills.list',
    error: { code: 'rest_unreachable', message: 'the gateway could not be reached.' },
  });
  assert.match(s.text(), /could not be reached/);
  assert.ok(s.byK('skills-list-retry'));
  const asks = s.gw('skills.list').length;
  s.click(s.byK('skills-list-retry'));
  assert.equal(s.gw('skills.list').length, asks + 1, 'Retry re-sends the list ask');
  withList(s);
  assert.match(s.text(), /alpha/, 'the retry recovers the list');
}
{
  // Silence is an error too: the 20 s budget lapses into a typed skills_timeout with a Retry.
  const s = setup();
  s.openSkills();
  s.fireTimers(20_000);
  assert.match(s.text(), /did not answer "skills\.list" within 20 s/);
  assert.ok(s.byK('skills-list-retry'));
  // A lapsed flip rolls the row back and says so, typed.
  withList(s);
  s.click(s.byK('skills-toggle:alpha'));
  s.fireTimers(20_000);
  assert.match(s.text(), /did not answer "skills\.setEnabled" within 20 s/);
  assert.match(s.row('alpha').textContent, /on/, 'the lapsed flip rolled back');
  assert.ok(s.byK('skills-toggle-retry'));
}

// --- paging: 170 rows through the house paged() helper ------------------------------------------
{
  const s = setup();
  s.openSkills();
  const many = Array.from({ length: 170 }, (_, i) => ({
    name: `skill-${String(i).padStart(3, '0')}`,
    description: 'd',
    category: null,
    enabled: true,
    locked: false,
    usage: 0,
    provenance: 'external',
  }));
  withList(s, many);
  assert.match(s.text(), /Skills — 170/, 'the footer counts all rows');
  // The default page holds 8 rows (ui.per fallback); the pager arrows walk the pages.
  const shown = () => s.row('skill-000') || s.text();
  assert.ok(s.byK('skills:next'), 'the next arrow exists for 170 rows');
  assert.ok(s.byK('skills:prev').disabled, 'the first page has no previous');
  s.click(s.byK('skills:next'));
  assert.ok(!s.byK('skills-toggle:skill-000'), 'page one is gone after the arrow');
  assert.ok(s.byK('skills-toggle:skill-008'), 'page two starts at the eighth row');
  s.click(s.byK('skills:prev'));
  assert.ok(s.byK('skills-toggle:skill-000'), 'the previous arrow comes back');
  assert.ok(shown());
}

// --- the Skills tab owns its echoes: AgentsConsole never sees them -------------------------------
{
  const s = setup();
  s.openSkills();
  const seen = [];
  s.win.AgentsConsole = { onMessage: (m) => seen.push(m) };
  withList(s);
  s.click(s.byK('skills-toggle:alpha'));
  s.reply('gwskills.enabled', {
    method: 'skills.setEnabled',
    result: { name: 'alpha', enabled: false },
  });
  s.click(s.byK('skills-lock:vastai'));
  s.reply('gwskills.locked', {
    method: 'skills.setLocked',
    result: { name: 'vastai', locked: true },
  });
  assert.equal(seen.length, 0, 'gwskills.* echoes stay with the Skills tab');
  s.win.__panel({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: { sessions: [] },
  });
  assert.equal(seen.length, 1, 'other gateway traffic still reaches the console');
}

console.log('skills management panel tests: passed');
