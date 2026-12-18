// The Model page's Profiles group (showcase/panel/panel.js) under a fake DOM and a fake Tauri
// bridge: the wire contract (method/params/echo per ask for all six methods), the roster ask on
// page draw (the opening pass carries the env ask alone; the roster follows one tick later — the
// env tests pin one synchronous ask per draw), the hermesGroup select untouched and env.list
// still sent, no re-read while fresh and NO re-read on a pick move (the roster is global), the
// loading / typed-error + Retry / empty states, the cards (server order, titles, the default and
// answers-the-chat badges, the auto chip, the meta words, Delete hidden on the default row), the
// Description flow (prefill from the held row, the 500 cap, the in-flight guard, the refused
// save keeping its text, the success note + forced refetch, the auto chip going with the save,
// empty clearing), the Soul flow (fresh read on every open, exists:false hint, Save held clean,
// dirty gating in place, the armed discard, '' legal, no refetch — the roster carries no soul),
// the Rename flow (canonical prefill, the unchanged gate, the collision 400 + Retry, the
// display-name semantics on the default row), the Delete two-step (arming sends nothing, the
// explainer + chat warning, settlementPending as a caveat note, not_found as a silent re-read,
// the 25 s op tier forcing a refetch), the stale-flag re-read, and the AgentsConsole isolation
// of the gwprof.* echoes. Run: node test/profilespanel.test.mjs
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
// answers as 'edith', so that row carries the answers-the-chat badge.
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

// The gateway's own roster (the sidecar's shape: the 16-key rows, default first). The friday row
// is fallback-shaped — no display_name key at all — and carries none of the optional words.
const ROSTER = [
  {
    name: 'default',
    display_name: '',
    description: 'The main profile',
    is_default: true,
    gateway_running: true,
    has_env: true,
    description_auto: false,
    has_alias: false,
    model: 'claude-haiku-5-5',
    provider: 'anthropic',
    skill_count: 204,
    distribution_name: null,
    distribution_version: null,
  },
  {
    name: 'edith',
    display_name: 'Edith',
    description: 'The work profile',
    is_default: false,
    gateway_running: false,
    has_env: true,
    description_auto: true,
    has_alias: true,
    model: 'gpt-6.1-terra',
    provider: 'openai',
    skill_count: 12,
    distribution_name: 'jarvis-family',
    distribution_version: '1.2.0',
  },
  {
    name: 'friday',
    description: '',
    is_default: false,
    gateway_running: true,
    has_env: false,
    description_auto: false,
    has_alias: false,
    model: '',
    provider: '',
    skill_count: 0,
    distribution_name: null,
    distribution_version: null,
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
      // '.side' for the boot wiring, and the pane's data-k walk for the editors' in-place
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
    /** Finds one roster card (<li class="prof-item">) by its profile name. */
    card: (name) => byK(`prof-${name}`),
    noteText: () => node('note').textContent,
    /** The gateway asks sent for one method, in order. */
    gw: (method) => sent.filter((m) => m.type === 'hermes_gateway' && m.method === method),
    /** Injects a gatewayRpc reply. */
    reply: (echo, extra) => win.__panel({ kind: 'agents', view: 'gatewayRpc', echo, ...extra }),
    click: (n) => {
      assert.ok(n, 'the control exists');
      n.listeners.click?.({ target: n, preventDefault() {}, stopPropagation() {} });
    },
    /** Types into an input or textarea by its data-k (firing its input listener). */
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
/** Answers the roster ask with the fixture rows (cloned: the fixture must stay pristine). */
const withProfiles = (s, rows = ROSTER) =>
  s.reply('gwprof.list', {
    method: 'profiles.list',
    result: { profiles: rows.map((p) => ({ ...p })) },
  });
/** Opens the Model page and lets the deferred roster ask go — the opening pass carries the
 *  provider-keys ask alone, and the roster follows one tick later. */
const openFlushed = (s) => {
  s.openModel();
  s.fireTimers(0);
};
/** Finds one badge chip on a roster card by its text. */
const badgeOf = (s, name, text) =>
  s
    .card(name)
    ?.walk()
    .find((n) => n.classList?.contains('prof-badge') && n.textContent === text);

// --- the wire contract: the draw, the deferred roster ask, the untouched picks ----------------
{
  const s = setup();
  s.openModel();
  // The opening pass carries the env ask alone (the env tests pin exactly one synchronous ask
  // per draw); the roster ask is scheduled behind it.
  const sync = s.sent.filter((m) => m.type === 'hermes_gateway');
  assert.equal(sync.length, 1, 'the Models page draw sends the env ask synchronously');
  assert.deepEqual(s.plain(sync[0]), {
    type: 'hermes_gateway',
    method: 'env.list',
    params: { profile: 'edith' },
    echo: 'gwenv.list',
  });
  assert.ok(s.byK('hermesprofile'), "the Hermes group's profile pick still renders");
  assert.match(
    s.text(),
    /Reading the profiles…/,
    'the loading state shows while the roster is out',
  );
  assert.match(s.text(), /Reading provider keys…/, 'the keys group still reads');
  s.fireTimers(0);
  const asks = s.sent.filter((m) => m.type === 'hermes_gateway');
  assert.equal(asks.length, 2, 'the roster ask follows on the next tick');
  assert.deepEqual(s.plain(asks[1]), {
    type: 'hermes_gateway',
    method: 'profiles.list',
    params: {},
    echo: 'gwprof.list',
  });
  // The hermesGroup select still dispatches act('hermesprofile:…') unchanged.
  s.pick('hermesprofile', 'work');
  const menus = s.sent.filter((m) => m.type === 'menu' && m.id === 'hermesprofile:work');
  assert.equal(menus.length, 1, 'the pick still dispatches the switch flow');
  // The roster and the keys list are answered; then: no re-read while fresh, and NO re-read on a pick move.
  withProfiles(s);
  s.reply('gwenv.list', { method: 'env.list', result: { vars: [] } });
  const held = s.gw('profiles.list').length;
  const envHeld = s.gw('env.list').length;
  s.win.__jarvisTab('home');
  s.win.__jarvisTab('model');
  assert.equal(s.gw('profiles.list').length, held, 'no re-read while the held roster is fresh');
  s.win.__panel({
    kind: 'state',
    state: { ...STATE, chatBackend: { provider: 'hermes', profile: 'other' } },
  });
  assert.equal(
    s.gw('profiles.list').length,
    held,
    'a pick move does NOT re-read the global roster',
  );
  assert.ok(s.gw('env.list').length > envHeld, 'the env list DOES re-read on a pick move');
  assert.equal(s.gw('env.list').at(-1).params.profile, 'other');
}

// --- the cards: order, titles, badges, meta words, the muted description, hidden Delete -------
{
  const s = setup();
  openFlushed(s);
  withProfiles(s);
  assert.match(s.text(), /Profiles/);
  assert.match(s.text(), /as the gateway sees it/, 'the group says where the roster comes from');
  // Server order, default first.
  const order = s
    .nodes()
    .filter((n) => n.classList?.contains('prof-item'))
    .map((n) => n.attributes['data-k']);
  assert.deepEqual(
    order,
    ['prof-default', 'prof-edith', 'prof-friday'],
    'server order, default first',
  );
  const title = (card) => card.walk().find((n) => n.classList?.contains('prof-name'))?.textContent;
  assert.equal(title(s.card('edith')), 'Edith', 'the display name leads the title');
  assert.equal(
    title(s.card('friday')),
    'friday',
    'the fallback row (no display_name) shows its name',
  );
  assert.equal(title(s.card('default')), 'default', 'the default row shows its name');
  const badge = (card, text) =>
    card.walk().find((n) => n.classList?.contains('prof-badge') && n.textContent === text);
  assert.ok(badge(s.card('default'), 'default'), 'the default row is chipped');
  assert.ok(
    !badge(s.card('default'), 'answers the chat'),
    "the default row is not the chat's profile",
  );
  assert.ok(badge(s.card('edith'), 'answers the chat'), "the chat's profile is chipped");
  assert.ok(badge(s.card('edith'), 'auto'), 'the LLM-written description is chipped auto');
  // The meta words, joined by faint dots.
  const def = s.card('default').textContent;
  assert.match(def, /gateway running/);
  assert.match(def, /\.env/);
  assert.match(def, /204 skills/);
  assert.match(def, /claude-haiku-5-5/);
  assert.match(def, /anthropic/);
  assert.ok(!/alias/.test(def), 'no alias word without the flag');
  const edith = s.card('edith').textContent;
  assert.match(edith, /The work profile/, 'the description line rides the card');
  assert.match(edith, /\.env/);
  assert.match(edith, /alias/);
  assert.match(edith, /12 skills/);
  assert.match(edith, /gpt-6.1-terra/);
  assert.match(edith, /openai/);
  assert.match(edith, /jarvis-family@1\.2\.0/, 'the distribution rides as name@version');
  assert.ok(!/gateway running/.test(edith), 'the stopped gateway says nothing');
  const fri = s.card('friday').textContent;
  assert.match(fri, /No description yet/, 'the muted line stands in for a missing description');
  assert.match(fri, /0 skills/);
  assert.ok(!/gpt|openai|claude/.test(fri), 'no model or provider words when the row has none');
  // The actions: Delete hidden on the default row; the default row's rename is a display name.
  assert.ok(!s.byK('prof-del-default'), 'the default row has no Delete (the server 400s it)');
  assert.ok(s.byK('prof-del-edith') && s.byK('prof-del-friday'), 'named rows offer Delete');
  assert.equal(
    s.byK('prof-rename-default').textContent,
    'Display name',
    'the default row offers a display name',
  );
  assert.equal(s.byK('prof-rename-edith').textContent, 'Rename');
  assert.ok(
    s.byK('prof-desc-edith') && s.byK('prof-soul-edith'),
    'every card offers Description and Soul',
  );
}

// --- the list states: typed error + Retry, the recovery, the empty roster, the 20 s tier ------
{
  const s = setup();
  s.openModel();
  s.fireTimers(0);
  s.reply('gwprof.list', {
    method: 'profiles.list',
    error: { code: 'rest_unreachable', message: 'the gateway could not be reached.' },
  });
  assert.match(s.text(), /could not be reached/);
  assert.ok(s.byK('prof-list-retry'));
  const asks = s.gw('profiles.list').length;
  s.click(s.byK('prof-list-retry'));
  assert.equal(s.gw('profiles.list').length, asks + 1, 'Retry re-sends the roster ask');
  withProfiles(s);
  assert.match(s.text(), /Edith/, 'the retry recovers the roster');
}
{
  // The reads and writes give up at 20 s, typed.
  const s = setup();
  s.openModel();
  s.fireTimers(0); // the roster ask goes out
  s.fireTimers(20_000);
  assert.match(s.text(), /did not answer "profiles\.list" within 20 s/);
  assert.ok(s.byK('prof-list-retry'));
}
{
  // Empty is tolerated (the default always exists, so this is defensive).
  const s = setup();
  s.openModel();
  s.fireTimers(0);
  s.reply('gwprof.list', { method: 'profiles.list', result: { profiles: [] } });
  assert.match(s.text(), /No profiles yet\./);
  assert.ok(!s.byK('prof-list-retry'), 'an empty roster is not an error');
}

// --- Description: the prefill, the cap, the wire, the guards, the note, the auto chip ---------
{
  const s = setup();
  openFlushed(s);
  withProfiles(s);
  // The input is prefilled from the held row — the roster carries the description, no read route.
  s.click(s.byK('prof-desc-edith'));
  const inp = s.byK('prof-desc-input-edith');
  assert.ok(inp, 'the editor opens');
  assert.equal(inp.value, 'The work profile', 'prefilled from the held row');
  assert.equal(inp.maxLength, 500, 'the local cap');
  s.setInput('prof-desc-input-edith', 'The side project profile');
  s.click(s.byK('prof-desc-save-edith'));
  assert.deepEqual(s.plain(s.gw('profiles.setDescription').at(-1)), {
    type: 'hermes_gateway',
    method: 'profiles.setDescription',
    params: { name: 'edith', description: 'The side project profile' },
    echo: 'gwprof.desc',
  });
  s.click(s.byK('prof-desc-save-edith'));
  assert.equal(s.gw('profiles.setDescription').length, 1, 'the in-flight guard holds the save');
  s.click(s.byK('prof-desc-friday'));
  assert.ok(!s.byK('prof-desc-input-friday'), 'the in-flight guard holds the other editor');
  // A typed error keeps the typed text and offers a Retry that re-sends it.
  s.reply('gwprof.desc', {
    method: 'profiles.setDescription',
    error: { code: 'bad_request', message: 'the gateway refused the description.' },
  });
  assert.match(s.text(), /gateway refused the description/);
  assert.ok(s.byK('prof-desc-save-retry'));
  assert.equal(
    s.byK('prof-desc-input-edith').value,
    'The side project profile',
    'the refused save keeps the text',
  );
  s.click(s.byK('prof-desc-save-retry'));
  assert.equal(s.gw('profiles.setDescription').length, 2, 'Retry re-sends the save');
  // Success: the note, the close, the forced re-read — and the auto chip goes with the save.
  s.reply('gwprof.desc', {
    method: 'profiles.setDescription',
    result: { name: 'edith', description: 'The side project profile' },
  });
  assert.match(s.noteText(), /Description saved\./);
  assert.ok(!s.byK('prof-desc-input-edith'), 'the editor closed after the save');
  assert.equal(s.gw('profiles.list').length, 2, 'the roster is re-read after the write');
  withProfiles(
    s,
    ROSTER.map((p) =>
      p.name === 'edith'
        ? { ...p, description: 'The side project profile', description_auto: false }
        : p,
    ),
  );
  assert.ok(!badgeOf(s, 'edith', 'auto'), 'the auto chip disappears after the user save');
  // Empty is legal — it clears the description.
  s.click(s.byK('prof-desc-edith'));
  s.setInput('prof-desc-input-edith', '');
  s.click(s.byK('prof-desc-save-edith'));
  assert.equal(
    s.gw('profiles.setDescription').at(-1).params.description,
    '',
    'an empty save clears',
  );
}

// --- Soul: the fresh read, the hint, the dirty gating, the armed discard, '' legal ------------
{
  const s = setup();
  openFlushed(s);
  withProfiles(s);
  // Open → a fresh read; the loading line while it runs.
  s.click(s.byK('prof-soul-edith'));
  assert.deepEqual(s.plain(s.gw('profiles.getSoul').at(-1)), {
    type: 'hermes_gateway',
    method: 'profiles.getSoul',
    params: { name: 'edith' },
    echo: 'gwprof.soul',
  });
  assert.match(s.text(), /Reading the soul file…/);
  // exists:false → an empty textarea and the hint; Save is held while the draft is clean.
  s.reply('gwprof.soul', { method: 'profiles.getSoul', result: { content: '', exists: false } });
  const ta = s.byK('prof-soul-input-edith');
  assert.ok(ta, 'the textarea opens');
  assert.equal(ta.value, '');
  assert.match(s.text(), /No SOUL\.md yet — saving creates it\./);
  assert.equal(
    s.byK('prof-soul-save-edith').disabled,
    true,
    'Save is held while the draft is clean',
  );
  s.click(s.byK('prof-soul-save-edith'));
  assert.equal(s.gw('profiles.setSoul').length, 0, 'a clean draft sends nothing');
  // Typing sets dirty — Save comes in step without rebuilding the pane under the caret.
  s.setInput('prof-soul-input-edith', 'A concise soul for Edith.');
  assert.equal(s.byK('prof-soul-save-edith').disabled, false, 'typing enables Save');
  s.click(s.byK('prof-soul-save-edith'));
  assert.deepEqual(s.plain(s.gw('profiles.setSoul').at(-1)), {
    type: 'hermes_gateway',
    method: 'profiles.setSoul',
    params: { name: 'edith', content: 'A concise soul for Edith.' },
    echo: 'gwprof.soulset',
  });
  s.click(s.byK('prof-soul-save-edith'));
  assert.equal(s.gw('profiles.setSoul').length, 1, 'the in-flight guard holds the save');
  // Success: the note and the close — and NO re-read (the roster carries no soul).
  const lists = s.gw('profiles.list').length;
  s.reply('gwprof.soulset', { method: 'profiles.setSoul', result: { name: 'edith' } });
  assert.match(s.noteText(), /Soul saved\./);
  assert.ok(!s.byK('prof-soul-input-edith'), 'the editor closed after the save');
  assert.equal(s.gw('profiles.list').length, lists, 'the roster is NOT re-read after a soul save');
  // Reopen always refetches; '' is legal — it clears the soul.
  s.click(s.byK('prof-soul-edith'));
  assert.equal(s.gw('profiles.getSoul').length, 2, 'reopen refetches');
  s.reply('gwprof.soul', {
    method: 'profiles.getSoul',
    result: { content: 'Loaded soul text.', exists: true },
  });
  s.setInput('prof-soul-input-edith', '');
  assert.equal(s.byK('prof-soul-save-edith').disabled, false, 'clearing the soul is a change');
  s.click(s.byK('prof-soul-save-edith'));
  assert.equal(s.gw('profiles.setSoul').at(-1).params.content, '', "'' is legal — it clears");
  s.reply('gwprof.soulset', { method: 'profiles.setSoul', result: { name: 'edith' } });
  // Cancel on a dirty draft: the arm IS the guard — first press sends nothing, second closes.
  s.click(s.byK('prof-soul-edith'));
  s.reply('gwprof.soul', {
    method: 'profiles.getSoul',
    result: { content: 'Soul text.', exists: true },
  });
  s.setInput('prof-soul-input-edith', 'Typed but unsaved.');
  const saves = s.gw('profiles.setSoul').length;
  s.click(s.byK('prof-soul-discard-edith')); // arm
  assert.equal(s.gw('profiles.setSoul').length, saves, 'arming the discard sends nothing');
  assert.equal(s.byK('prof-soul-discard-edith').getAttribute('aria-pressed'), 'true');
  assert.match(s.byK('prof-soul-discard-edith').textContent, /Discard changes\?/);
  s.fireTimers(4000); // left alone, it goes back
  assert.equal(s.byK('prof-soul-discard-edith').getAttribute('aria-pressed'), 'false');
  s.click(s.byK('prof-soul-discard-edith')); // arm again…
  s.click(s.byK('prof-soul-discard-edith')); // …and the second press discards
  assert.equal(s.gw('profiles.setSoul').length, saves, 'the discard closes without sending');
  assert.ok(!s.byK('prof-soul-input-edith'), 'the dirty draft was discarded');
}

// --- Rename: the canonical prefill, the unchanged gate, the collision, the display name -------
{
  const s = setup();
  openFlushed(s);
  withProfiles(s);
  // Prefill: the canonical name, not the display name.
  s.click(s.byK('prof-rename-edith'));
  const inp = s.byK('prof-rename-input-edith');
  assert.ok(inp, 'the editor opens');
  assert.equal(inp.value, 'edith', 'prefilled with the canonical name');
  assert.equal(inp.maxLength, 64, 'the local cap');
  assert.match(s.text(), /lowercased automatically/, 'the rule hint');
  // Unchanged: Save is held, and a press sends nothing.
  assert.equal(s.byK('prof-rename-save-edith').disabled, true, 'unchanged: Save is held');
  s.click(s.byK('prof-rename-save-edith'));
  assert.equal(s.gw('profiles.rename').length, 0, 'an unchanged value sends nothing');
  // A changed value enables Save (in place) and sends the exact wire.
  s.setInput('prof-rename-input-edith', 'edith-two');
  assert.equal(s.byK('prof-rename-save-edith').disabled, false, 'a changed value enables Save');
  s.click(s.byK('prof-rename-save-edith'));
  assert.deepEqual(s.plain(s.gw('profiles.rename').at(-1)), {
    type: 'hermes_gateway',
    method: 'profiles.rename',
    params: { name: 'edith', new_name: 'edith-two' },
    echo: 'gwprof.rename',
  });
  s.click(s.byK('prof-rename-save-edith'));
  assert.equal(s.gw('profiles.rename').length, 1, 'the in-flight guard holds the save');
  // A collision: the server's 400 text + a Retry that re-sends it.
  s.reply('gwprof.rename', {
    method: 'profiles.rename',
    error: { code: 'bad_request', message: "A profile named 'edith-two' already exists." },
  });
  assert.match(s.text(), /already exists/);
  assert.ok(s.byK('prof-rename-save-retry'));
  assert.equal(
    s.byK('prof-rename-input-edith').value,
    'edith-two',
    'the refused rename keeps the text',
  );
  s.click(s.byK('prof-rename-save-retry'));
  assert.equal(s.gw('profiles.rename').length, 2, 'Retry re-sends the rename');
  // Success: the note, the close, the re-read.
  const lists = s.gw('profiles.list').length;
  s.reply('gwprof.rename', { method: 'profiles.rename', result: { name: 'edith-two' } });
  assert.match(s.noteText(), /Profile renamed to edith-two\./);
  assert.ok(!s.byK('prof-rename-input-edith'), 'the editor closed');
  assert.ok(s.gw('profiles.list').length > lists, 'the roster is re-read after the rename');
  // The default row: a display name, and its id stays default.
  s.click(s.byK('prof-rename-default'));
  assert.equal(
    s.byK('prof-rename-input-default').value,
    '',
    'the default row prefills display_name',
  );
  assert.match(s.text(), /its id stays default/, 'the explainer');
  s.setInput('prof-rename-input-default', 'Main');
  s.click(s.byK('prof-rename-save-default'));
  assert.equal(
    s.gw('profiles.rename').at(-1).params.new_name,
    'Main',
    'the default row sends its display name',
  );
}

// --- Delete: the two-step, the explainer, the caveat note, the stale row, the op tier ---------
{
  const s = setup();
  openFlushed(s);
  withProfiles(s);
  // The first press only arms — nothing is sent; the explainer and the chat warning show.
  s.click(s.byK('prof-del-edith'));
  assert.equal(s.gw('profiles.remove').length, 0, 'arming sends nothing');
  assert.equal(s.byK('prof-del-edith').getAttribute('aria-pressed'), 'true');
  assert.match(s.byK('prof-del-edith').textContent, /Confirm\?/);
  assert.match(s.text(), /permanently deletes the profile's config/);
  assert.match(s.text(), /There is no undo\./);
  assert.match(
    s.text(),
    /The chat answers as this profile — deleting it sends the chat back/,
    "the warning rides when the target IS the chat's profile",
  );
  // Left alone for 4 s it goes back.
  s.fireTimers(4000);
  assert.equal(s.gw('profiles.remove').length, 0, 'the disarm sends nothing');
  assert.equal(s.byK('prof-del-edith').getAttribute('aria-pressed'), 'false');
  // Armed again: the confirm block's button sends the exact wire.
  s.click(s.byK('prof-del-edith'));
  s.click(s.byK('prof-del-yes-edith'));
  assert.deepEqual(s.plain(s.gw('profiles.remove').at(-1)), {
    type: 'hermes_gateway',
    method: 'profiles.remove',
    params: { name: 'edith' },
    echo: 'gwprof.del',
  });
  assert.equal(s.gw('profiles.remove').length, 1);
  // The guard holds a second confirm while the remove is in flight.
  s.click(s.byK('prof-del-edith')); // re-arm on the held card
  s.click(s.byK('prof-del-yes-edith'));
  assert.equal(s.gw('profiles.remove').length, 1, 'the in-flight guard holds the remove');
  // settlementPending: a caveat note with the retry command — never an error line.
  s.reply('gwprof.del', {
    method: 'profiles.remove',
    result: {
      name: 'edith',
      settlementPending: true,
      retryCommand: 'hermes profile purge-identity edith',
    },
  });
  assert.match(
    s.noteText(),
    /Profile deleted — its identity cleanup is still pending\. Run: hermes profile purge-identity edith/,
  );
  assert.ok(!s.byK('prof-del-retry'), 'a pending settlement is not an error to Retry');
  assert.ok(s.gw('profiles.list').length > 1, 'the roster is re-read after the delete');
  withProfiles(
    s,
    ROSTER.filter((p) => p.name !== 'edith'),
  );
  assert.ok(!s.card('edith'), 'the re-read drops the deleted row');
  // not_found: a stale row — a silent re-read, never an error line.
  s.click(s.byK('prof-del-friday'));
  s.click(s.byK('prof-del-yes-friday'));
  const stale = s.gw('profiles.list').length;
  s.reply('gwprof.del', {
    method: 'profiles.remove',
    error: { code: 'not_found', message: "Profile 'friday' does not exist." },
  });
  assert.ok(s.gw('profiles.list').length > stale, 'not_found re-reads the roster');
  assert.ok(!s.byK('prof-del-retry'), 'a stale row is not an error to Retry');
  assert.ok(!/does not exist/.test(s.noteText()), 'silently — no error note');
  withProfiles(s); // the stale re-read is answered, like a real gateway would
  // A real failure: the typed message + a Retry that re-sends it.
  s.click(s.byK('prof-del-friday'));
  s.click(s.byK('prof-del-yes-friday'));
  s.reply('gwprof.del', {
    method: 'profiles.remove',
    error: { code: 'rest_unreachable', message: 'the gateway could not be reached.' },
  });
  assert.match(s.text(), /could not be reached/);
  assert.ok(s.byK('prof-del-retry'));
  const rems = s.gw('profiles.remove').length;
  s.click(s.byK('prof-del-retry'));
  assert.equal(s.gw('profiles.remove').length, rems + 1, 'Retry re-sends the remove');
  // Success: the note, and the re-read is the truth.
  const asks = s.gw('profiles.list').length;
  s.reply('gwprof.del', { method: 'profiles.remove', result: { name: 'friday' } });
  assert.match(s.noteText(), /Profile deleted\./);
  assert.ok(s.gw('profiles.list').length > asks, 'the roster is re-read after the remove');
}
{
  // The ops get their own, longer budget: 25 s before a typed profiles_op_timeout — and the
  // lapsed op forces a roster re-read (the outcome is unknown; a delete may have landed).
  const s = setup();
  openFlushed(s);
  withProfiles(s); // the roster is answered — its 20 s tier is cleared
  s.reply('gwenv.list', { method: 'env.list', result: { vars: [] } }); // the keys list too
  s.click(s.byK('prof-del-edith'));
  s.click(s.byK('prof-del-yes-edith'));
  s.fireTimers(20_000);
  assert.ok(!/did not answer/.test(s.text()), 'the 20 s tier leaves the 25 s op alone');
  s.fireTimers(25_000);
  assert.match(s.text(), /did not answer "profiles\.remove" within 25 s/);
  assert.ok(s.byK('prof-del-retry'));
  assert.ok(s.gw('profiles.list').length > 1, 'the lapsed op forces a roster re-read');
}

// --- the stale-flag re-read: a write outranks an older read in flight --------------------------
{
  const s = setup();
  openFlushed(s);
  withProfiles(s); // #1 answered — the cards render
  s.reply('gwprof.list', {
    method: 'profiles.list',
    error: { code: 'rest_unreachable', message: 'a blip.' },
  });
  s.click(s.byK('prof-list-retry')); // #2 in flight (the held rows still render)
  s.click(s.byK('prof-desc-edith')); // the editor opens from the held row
  s.setInput('prof-desc-input-edith', 'stale probe');
  s.click(s.byK('prof-desc-save-edith'));
  s.reply('gwprof.desc', {
    method: 'profiles.setDescription',
    result: { name: 'edith', description: 'stale probe' },
  });
  assert.equal(s.gw('profiles.list').length, 2, 'the re-read waits for the older read in flight');
  s.reply('gwprof.list', {
    method: 'profiles.list',
    result: { profiles: ROSTER.map((p) => ({ ...p })) },
  });
  assert.equal(s.gw('profiles.list').length, 3, 'the re-read goes out once the older read lands');
}

// --- the Model page owns its echoes: AgentsConsole never sees them -----------------------------
{
  const s = setup();
  openFlushed(s);
  const seen = [];
  s.win.AgentsConsole = { onMessage: (m) => seen.push(m) };
  withProfiles(s);
  s.click(s.byK('prof-desc-edith'));
  s.setInput('prof-desc-input-edith', 'x');
  s.click(s.byK('prof-desc-save-edith'));
  s.reply('gwprof.desc', {
    method: 'profiles.setDescription',
    result: { name: 'edith', description: 'x' },
  });
  s.click(s.byK('prof-soul-edith'));
  s.reply('gwprof.soul', { method: 'profiles.getSoul', result: { content: 's', exists: true } });
  s.setInput('prof-soul-input-edith', 'x');
  s.click(s.byK('prof-soul-save-edith'));
  s.reply('gwprof.soulset', { method: 'profiles.setSoul', result: { name: 'edith' } });
  s.click(s.byK('prof-rename-edith'));
  s.setInput('prof-rename-input-edith', 'edith-x');
  s.click(s.byK('prof-rename-save-edith'));
  s.reply('gwprof.rename', { method: 'profiles.rename', result: { name: 'edith-x' } });
  s.click(s.byK('prof-del-friday'));
  s.click(s.byK('prof-del-yes-friday'));
  s.reply('gwprof.del', { method: 'profiles.remove', result: { name: 'friday' } });
  assert.equal(seen.length, 0, 'gwprof.* echoes stay with the Model page');
  s.win.__panel({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: { sessions: [] },
  });
  assert.equal(seen.length, 1, 'other gateway traffic still reaches the console');
}

console.log('profiles panel tests: passed');
