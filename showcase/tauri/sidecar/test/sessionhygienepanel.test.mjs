// The Sessions tab's Session-store hygiene group (showcase/panel/agents-console.js) under a fake
// DOM and a fake Tauri bridge: the stats read and its held-profile re-read rule, the delete-empty
// two-step, the dry-run-first prune (the run re-sends the PREVIEWED window, never a since-edited
// input) and the never-stuck timeout contract (a lapsed destructive ask shows its typed error AND
// forces the re-reads, because an aborted wait does not stop the run). Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../../../panel/agents-console.js', import.meta.url), 'utf8');

// --- the fake DOM: the same harness agentsconsolepanel.test.mjs uses ---------------------------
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
    // Scroll geometry for the logs box: the content height derives from the children (16px a
    // line, the .hz-log-line line box) unless a test pins an explicit value.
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
      // Aggregate like the DOM does: own text plus every child's text (string children included).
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
  vm.runInNewContext(code, sandbox);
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

const GATEWAY_ON = { kind: 'agents', view: 'gatewayState', connected: true };

/** Finds a node by its data-k key (string children have no attributes, hence the guard). */
const byK = (root, k) => root.walk().find((n) => n?.attributes && n.attributes['data-k'] === k);

/** Every node's text joined — for "this string is on screen" assertions. */
const textOf = (root) =>
  root
    .walk()
    .map((n) => n.textContent)
    .join('\n');

/** Fires ONLY the pending timer whose delay is exactly `ms`. The 25 s view timers must stay
    asleep while a 30 s destructive-ask lapse is exercised, so a broad fireTimers won not do. */
const fireTimerAt = (s, ms) => {
  for (const [id, t] of [...s.timers]) {
    if (t.ms === ms) {
      s.timers.delete(id);
      t.fn();
      return true;
    }
  }
  return false;
};

/** Boots the console with the gateway ready and settles the two reads the store group leans on:
    the thread list (so invalidations are observable) and the store summary itself. Returns the
    harness plus the sessions.hygiene ask the boot produced. */
const setupStore = ({ stats, empty } = {}) => {
  const s = setup();
  s.console2.page();
  s.console2.onMessage(GATEWAY_ON);
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: { sessions: [] },
  });
  const read = s.sent.find((m) => m.view === 'sessions.hygiene');
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.stats',
    method: 'sessions.hygiene',
    result: {
      stats: stats ?? { total: 11, active_store: 9, archived: 2, messages: 340, by_source: {} },
      empty: empty ?? { count: 3 },
    },
  });
  return { ...s, read };
};

const statsFold = (s, result) =>
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.stats',
    method: 'sessions.hygiene',
    result,
  });

// --- absent until the gateway can serve the sessions cluster; the read's shape -----------------
{
  const s = setup();
  s.console2.page();
  assert.ok(
    !s.pane.walk().find((n) => n.className === 'hz-store'),
    'no store group before detection',
  );
  s.console2.onMessage(PROVIDERS_ANSWER);
  assert.ok(
    !s.pane.walk().find((n) => n.className === 'hz-store'),
    'no store group without the gateway (the CLI path has no equivalent ask)',
  );
  assert.ok(
    !s.sent.some((m) => m.view === 'sessions.hygiene'),
    'no hygiene ask without the gateway',
  );
  s.console2.onMessage(GATEWAY_ON);
  const group = s.pane.walk().find((n) => n.className === 'hz-store');
  assert.ok(group, 'the group appears once the gateway can serve');
  assert.ok(
    group.walk().some((n) => n.textContent === 'Session store'),
    'the head reads "Session store"',
  );
  const asks = s.sent.filter((m) => m.view === 'sessions.hygiene');
  assert.equal(asks.length, 1, 'the store read goes out exactly once');
  assert.equal(asks[0].type, 'hermes_gateway');
  assert.equal(asks[0].method, 'sessions.hygiene');
  assert.equal(asks[0].echo, 'gwstore.stats');
  assert.equal(asks[0].params.profile, undefined, 'the unnamed pick rides as no profile');
  assert.ok(
    textOf(s.pane).includes('Reading the session store…'),
    'the loading state rides under the head',
  );
}

// --- the stats line: totals, the archived tail only when > 0, by_source is noise ----------------
{
  const s = setupStore();
  assert.equal(
    byK(s.pane, 'store-stats').textContent,
    '11 sessions · 340 messages · 3 empty · 2 archived',
  );
  const s2 = setupStore({
    stats: { total: 5, active_store: 5, archived: 0, messages: 40, by_source: { cli: 5 } },
    empty: { count: 0 },
  });
  assert.equal(
    byK(s2.pane, 'store-stats').textContent,
    '5 sessions · 40 messages · 0 empty',
    'no archived tail at zero, and by_source never renders',
  );
  assert.ok(!byK(s2.pane, 'store-del-empty'), 'the delete button hides at zero empty');
  assert.ok(byK(s2.pane, 'store-prune-toggle'), 'the prune toggle still renders');
}

// --- the scoping hint at '' and the pick-move re-read rule ---------------------------------------
{
  const s = setupStore();
  assert.ok(
    textOf(s.pane).includes(
      "These clean one profile's store — pick a profile above if the gateway serves several.",
    ),
    'the scoping hint pre-empts the unnamed-pick confusion',
  );
  byK(s.pane, 'store-del-empty').listeners.click();
  assert.ok(byK(s.pane, 'store-del-empty-yes'), 'armed before the move');
  // Profiles arrive WITHOUT a current flag: the pick stays '' and the picker renders.
  s.console2.onMessage({
    kind: 'agents',
    view: 'profiles',
    echo: { provider: 'hermes' },
    profiles: [{ name: 'edith' }, { name: 'joseph' }],
  });
  const picker = s.pane
    .walk()
    .find((n) => n.tagName === 'SELECT' && n.attributes['aria-label'] === 'Profile');
  assert.ok(picker, 'the picker renders once profiles are known');
  const mark = s.sent.length;
  picker.listeners.change({ target: { value: 'edith' } });
  const moved = s.sent.slice(mark).filter((m) => m.view === 'sessions.hygiene');
  assert.equal(moved.length, 1, 'the pick move forces exactly one hygiene re-read');
  assert.equal(moved[0].params.profile, 'edith', 'the re-read names the new pick');
  assert.ok(
    !byK(s.pane, 'store-del-empty') && !byK(s.pane, 'store-del-empty-yes'),
    'the move clears the old pick confirm and figures',
  );
  assert.ok(
    textOf(s.pane).includes('Reading the session store…'),
    'the re-read starts from a clean slate',
  );
  statsFold(s, {
    stats: { total: 4, active_store: 4, archived: 0, messages: 12, by_source: {} },
    empty: { count: 1 },
  });
  assert.equal(byK(s.pane, 'store-stats').textContent, '4 sessions · 12 messages · 1 empty');
  assert.equal(
    byK(s.pane, 'store-del-empty').textContent,
    'Delete empty',
    'the old pick confirm did not survive the move',
  );
  assert.ok(
    !textOf(s.pane).includes('pick a profile above'),
    'the scoping hint retires with the named pick',
  );
}

// --- delete empty: explainer, arm-then-send, 4 s disarm, success flow, plural + singular --------
{
  const s = setupStore();
  assert.ok(
    textOf(s.pane).includes(
      'Removes the 3 sessions with no messages. Active and archived sessions are skipped. This cannot be undone.',
    ),
    'the what-happens explainer rides under the row',
  );
  const delBtn = () => byK(s.pane, 'store-del-empty');
  delBtn().listeners.click();
  const armed = byK(s.pane, 'store-del-empty-yes');
  assert.ok(armed, 'the first press arms the confirm in place');
  assert.equal(armed.textContent, 'Confirm delete 3 empty?');
  assert.ok(!s.sent.some((m) => m.view === 'sessions.deleteEmpty'), 'arming sends nothing');
  assert.ok(
    [...s.timers.values()].some((t) => t.ms === 4_000),
    'the armed confirm carries its 4 s disarm',
  );
  s.fireTimers(4_000);
  assert.ok(delBtn(), 'left alone for 4 s the confirm goes back');
  assert.ok(!byK(s.pane, 'store-del-empty-yes'));
  // Arm again and go.
  delBtn().listeners.click();
  byK(s.pane, 'store-del-empty-yes').listeners.click();
  const ask = s.sent.find((m) => m.view === 'sessions.deleteEmpty');
  assert.ok(ask, 'the second press sends the delete');
  assert.equal(ask.type, 'hermes_gateway');
  assert.equal(ask.method, 'sessions.deleteEmpty');
  assert.equal(ask.echo, 'gwstore.del');
  assert.equal(ask.params.profile, undefined);
  const mark = s.sent.length;
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.del',
    method: 'sessions.deleteEmpty',
    result: { deleted: 3 },
  });
  assert.ok(textOf(s.pane).includes('Deleted 3 empty sessions.'), 'the success note');
  const after = s.sent.slice(mark).map((m) => m.view);
  assert.ok(after.includes('sessions.list'), 'the delete invalidates the thread list');
  assert.ok(after.includes('sessions.hygiene'), 'the delete forces a store re-read');
  assert.ok(!delBtn(), 'the stale figures are dropped while the store re-reads');
  assert.ok(textOf(s.pane).includes('Reading the session store…'));
  statsFold(s, {
    stats: { total: 11, active_store: 9, archived: 0, messages: 340, by_source: {} },
    empty: { count: 0 },
  });
  assert.equal(byK(s.pane, 'store-stats').textContent, '11 sessions · 340 messages · 0 empty');
  assert.ok(!delBtn(), 'the button hides at zero empty');
}
{
  const s = setupStore({ empty: { count: 1 } });
  assert.ok(
    textOf(s.pane).includes(
      'Removes the 1 session with no messages. Active and archived sessions are skipped. This cannot be undone.',
    ),
    'the singular explainer',
  );
  byK(s.pane, 'store-del-empty').listeners.click();
  byK(s.pane, 'store-del-empty-yes').listeners.click();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.del',
    method: 'sessions.deleteEmpty',
    result: { deleted: 1 },
  });
  assert.ok(textOf(s.pane).includes('Deleted 1 empty session.'), 'the singular success note');
}

// --- a refused write: the server's naming-rule detail rides VERBATIM, nothing re-reads ------------
{
  const s = setupStore();
  byK(s.pane, 'store-del-empty').listeners.click();
  byK(s.pane, 'store-del-empty-yes').listeners.click();
  const NAMING =
    'DELETE /api/sessions/empty requires an explicit profile: this backend serves several profiles, so an unnamed delete would hit the wrong store.';
  const mark = s.sent.length;
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.del',
    method: 'sessions.deleteEmpty',
    error: { code: 'bad_request', message: NAMING },
  });
  assert.ok(
    textOf(s.pane).includes(NAMING),
    'the naming-rule detail rides to the error line untouched',
  );
  assert.equal(s.sent.length, mark, 'a known-failed write re-reads nothing');
  assert.ok(byK(s.pane, 'store-del-empty'), 'the figures stay — the delete is retryable');
}

// --- an UNKNOWN outcome (not_found): the typed error shows AND the re-reads go out ----------------
{
  const s = setupStore();
  byK(s.pane, 'store-del-empty').listeners.click();
  byK(s.pane, 'store-del-empty-yes').listeners.click();
  const mark = s.sent.length;
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.del',
    method: 'sessions.deleteEmpty',
    error: { code: 'not_found', message: 'the session store is gone' },
  });
  assert.ok(textOf(s.pane).includes('the session store is gone'));
  const after = s.sent.slice(mark).map((m) => m.view);
  assert.ok(after.includes('sessions.list'), 'not_found is unknown: the list re-reads');
  assert.ok(after.includes('sessions.hygiene'), 'and the store re-reads');
}

// --- prune: toggle → days → preview card → the run re-sends the PREVIEWED window → success -------
{
  const s = setupStore();
  byK(s.pane, 'store-prune-toggle').listeners.click();
  const days = byK(s.pane, 'store-prune-days');
  assert.ok(days, 'the toggle expands the days input');
  assert.equal(days.attributes.value, '90', 'the default window is 90 days');
  const mark = s.sent.length;
  byK(s.pane, 'store-prune-preview').listeners.click();
  const pprev = s.sent.slice(mark).find((m) => m.view === 'sessions.prunePreview');
  assert.ok(pprev, 'Preview sends the dry-run ask');
  assert.equal(pprev.type, 'hermes_gateway');
  assert.equal(pprev.method, 'sessions.prunePreview');
  assert.equal(pprev.echo, 'gwstore.pprev');
  assert.equal(pprev.params.older_days, 90);
  assert.equal(pprev.params.profile, undefined);
  assert.ok(textOf(s.pane).includes('Checking the window…'), 'the loading line rides');
  const now = Math.floor(Date.now() / 1000);
  const titles = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.pprev',
    method: 'sessions.prunePreview',
    result: {
      matched: 7,
      skipped_open: 2,
      oldest_last_active: now - 3 * 86400,
      newest_last_active: now - 3600,
      sessions: titles.map((t, i) => ({
        id: `row-${i + 1}`,
        source: 'cli',
        title: `Thread ${t}`,
        model: 'hermes',
        started_at: 1_700_000_000 + i,
        last_active: 1_700_000_000 + i,
        message_count: 3,
      })),
    },
  });
  assert.ok(
    textOf(s.pane).includes(
      '7 sessions older than 90 days would be removed · 2 open skipped · oldest 3d ago · newest 1h ago',
    ),
    'the preview card carries the window, the counts and the dates',
  );
  const samples = s.pane.walk().filter((n) => n.className === 'hz-store-sample');
  assert.equal(samples.length, 5, 'at most five sample titles ride');
  assert.equal(samples[0].textContent, 'Thread one');
  assert.ok(
    samples.every((n) => n.attributes.dir === 'auto'),
    'the sample titles are bidi-safe (dir="auto")',
  );
  assert.ok(textOf(s.pane).includes('…and 2 more'), 'the remainder counts past the samples');
  assert.ok(
    textOf(s.pane).includes(
      'Only ended sessions are pruned; open ones are skipped. This cannot be undone.',
    ),
    'the run explainer rides under the row',
  );
  // The input is edited AFTER the preview: the run must still re-send the previewed window.
  byK(s.pane, 'store-prune-days').listeners.input({ target: { value: '30' } });
  byK(s.pane, 'store-prune-run').listeners.click();
  const armedRun = byK(s.pane, 'store-prune-run-yes');
  assert.ok(armedRun, 'the run arms in place first');
  assert.equal(armedRun.textContent, 'Confirm remove 7 sessions?');
  assert.ok(!s.sent.some((m) => m.view === 'sessions.prune'), 'arming sends nothing');
  armedRun.listeners.click();
  const run = s.sent.find((m) => m.view === 'sessions.prune');
  assert.ok(run, 'the armed confirm sends the real prune');
  assert.equal(run.type, 'hermes_gateway');
  assert.equal(run.method, 'sessions.prune');
  assert.equal(run.echo, 'gwstore.prune');
  assert.equal(
    run.params.older_days,
    90,
    'the run re-sends the PREVIEWED window, not the since-edited input',
  );
  assert.ok(textOf(s.pane).includes('Pruning…'), 'the in-flight line rides');
  const mark2 = s.sent.length;
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.prune',
    method: 'sessions.prune',
    result: { removed: 7, skipped_open: 2 },
  });
  assert.ok(
    textOf(s.pane).includes('Pruned 7 sessions — 2 open skipped.'),
    'the success note (the formatSessionPruneResult wording)',
  );
  assert.ok(!byK(s.pane, 'store-prune-days'), 'the panel collapses after the run');
  const after = s.sent.slice(mark2).map((m) => m.view);
  assert.ok(after.includes('sessions.list'), 'the run invalidates the thread list');
  assert.ok(after.includes('sessions.hygiene'), 'the run forces a store re-read');
}

// --- junk windows are refused LOCALLY: a typed error without an ask, Retry included ---------------
{
  const s = setupStore();
  byK(s.pane, 'store-prune-toggle').listeners.click();
  for (const junk of ['abc', '0', '-5', '1.5', '']) {
    byK(s.pane, 'store-prune-days').listeners.input({ target: { value: junk } });
    const mark = s.sent.length;
    byK(s.pane, 'store-prune-preview').listeners.click();
    assert.equal(
      s.sent.length,
      mark,
      `the junk window ${JSON.stringify(junk)} sends nothing — zero fetches`,
    );
    assert.ok(
      textOf(s.pane).includes('that must be a whole number of days, 1 or more'),
      `the junk window ${JSON.stringify(junk)} is refused with the typed error`,
    );
  }
  const group = s.pane.walk().find((n) => n.className === 'hz-store');
  const retry = group.walk().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Retry');
  assert.ok(retry, 'the inline preview error offers Retry');
  const mark = s.sent.length;
  retry.listeners.click();
  assert.equal(s.sent.length, mark, 'Retry re-validates locally — junk still sends nothing');
  byK(s.pane, 'store-prune-days').listeners.input({ target: { value: '30' } });
  byK(s.pane, 'store-prune-preview').listeners.click();
  const ask = s.sent.find((m) => m.view === 'sessions.prunePreview');
  assert.ok(ask, 'a valid window goes out');
  assert.equal(ask.params.older_days, 30);
}

// --- the 30 s prune-run lapse: store_prune_timeout shows AND the re-reads are forced --------------
{
  const s = setupStore();
  byK(s.pane, 'store-prune-toggle').listeners.click();
  byK(s.pane, 'store-prune-preview').listeners.click();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.pprev',
    method: 'sessions.prunePreview',
    result: {
      matched: 2,
      skipped_open: 1,
      oldest_last_active: null,
      newest_last_active: null,
      sessions: [
        {
          id: 'a',
          source: 'cli',
          title: 'A',
          model: 'hermes',
          started_at: 0,
          last_active: 0,
          message_count: 1,
        },
        {
          id: 'b',
          source: 'cli',
          title: 'B',
          model: 'hermes',
          started_at: 0,
          last_active: 0,
          message_count: 1,
        },
      ],
    },
  });
  byK(s.pane, 'store-prune-run').listeners.click();
  byK(s.pane, 'store-prune-run-yes').listeners.click();
  assert.ok(
    s.sent.some((m) => m.view === 'sessions.prune'),
    'the run is in flight',
  );
  const mark = s.sent.length;
  assert.ok(fireTimerAt(s, 30_000), 'the prune ask carries a 30 s give-up timer');
  assert.ok(
    textOf(s.pane).includes('The gateway did not answer "sessions.prune" within 30 s.'),
    'the lapse becomes the typed store_prune_timeout error',
  );
  const after = s.sent.slice(mark).map((m) => m.view);
  assert.ok(after.includes('sessions.list'), 'an aborted wait does not stop the run: list re-read');
  assert.ok(after.includes('sessions.hygiene'), 'and the store re-reads');
  // The real answer lands late, after the lapse: it folds NOTHING (the ask already went out).
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.prune',
    method: 'sessions.prune',
    result: { removed: 2, skipped_open: 1 },
  });
  assert.ok(!textOf(s.pane).includes('Pruned'), 'a late answer for a lapsed ask folds nothing');
  assert.ok(
    textOf(s.pane).includes('The gateway did not answer "sessions.prune" within 30 s.'),
    'the lapse error stays on screen',
  );
}

// --- echo isolation: a foreign echo never touches the live ask; the list and the store fold
// independently ----------------------------------------------------------------------------------
{
  const s = setupStore({ empty: { count: 2 } });
  byK(s.pane, 'store-del-empty').listeners.click();
  byK(s.pane, 'store-del-empty-yes').listeners.click();
  assert.ok(
    s.sent.some((m) => m.view === 'sessions.deleteEmpty'),
    'the delete is in flight',
  );
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.pprev',
    method: 'sessions.prunePreview',
    result: {
      matched: 99,
      skipped_open: 0,
      oldest_last_active: null,
      newest_last_active: null,
      sessions: [],
    },
  });
  // The foreign preview echo must not have killed the live delete ask: its own answer folds.
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.del',
    method: 'sessions.deleteEmpty',
    result: { deleted: 2 },
  });
  assert.ok(
    textOf(s.pane).includes('Deleted 2 empty sessions.'),
    'the foreign echo did not touch the live ask',
  );
  assert.ok(!textOf(s.pane).includes('99 sessions'), 'the foreign answer rendered nothing');
}
{
  const s = setupStore();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: { sessions: [{ id: 'r1', title: 'Row one', last_active: 1_700_000_000 }] },
  });
  assert.ok(textOf(s.pane).includes('Row one'), 'the thread list folds');
  assert.ok(byK(s.pane, 'store-stats'), 'and the store group is untouched by it');
  const s2 = setupStore();
  s2.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: { sessions: [{ id: 'r1', title: 'Row one', last_active: 1_700_000_000 }] },
  });
  statsFold(s2, {
    stats: { total: 2, active_store: 2, archived: 0, messages: 5, by_source: {} },
    empty: { count: 0 },
  });
  assert.ok(textOf(s2.pane).includes('Row one'), 'a store fold leaves the list rows alone');
  assert.equal(byK(s2.pane, 'store-stats').textContent, '2 sessions · 5 messages · 0 empty');
}

// --- one ask in flight: the buttons disable and a second ask cannot start -------------------------
{
  const s = setupStore({ empty: { count: 2 } });
  byK(s.pane, 'store-del-empty').listeners.click();
  byK(s.pane, 'store-del-empty-yes').listeners.click();
  assert.equal(
    byK(s.pane, 'store-del-empty').attributes.disabled,
    '',
    'the delete button disables while an ask is in flight',
  );
  byK(s.pane, 'store-prune-toggle').listeners.click();
  const mark = s.sent.length;
  byK(s.pane, 'store-prune-preview').listeners.click();
  assert.equal(s.sent.length, mark, 'one ask in flight: the preview cannot start a second');
}

// --- the never-stuck contract on the read: typed error + Retry, and the disconnected state --------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.console2.onMessage(GATEWAY_ON);
  assert.ok(byK(s.pane, 'store-stats') === undefined, 'loading before the answer');
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwstore.stats',
    method: 'sessions.hygiene',
    error: { code: 'rest_unreachable', message: 'the gateway did not answer' },
  });
  const retry = byK(s.pane, 'store-retry');
  assert.ok(retry, 'the typed error offers Retry');
  assert.ok(textOf(s.pane).includes('the gateway did not answer'));
  const mark = s.sent.length;
  retry.listeners.click();
  const reAsked = s.sent.slice(mark).filter((m) => m.view === 'sessions.hygiene');
  assert.equal(reAsked.length, 1, 'Retry re-sends the exact store read');
  assert.equal(reAsked[0].echo, 'gwstore.stats');
  statsFold(s, {
    stats: { total: 1, active_store: 1, archived: 0, messages: 2, by_source: {} },
    empty: { count: 0 },
  });
  assert.equal(byK(s.pane, 'store-stats').textContent, '1 sessions · 2 messages · 0 empty');
  // Disconnect: the group is absent — honest degradation, no dangling asks rendered.
  s.console2.onMessage({ kind: 'agents', view: 'gatewayState', connected: false });
  assert.ok(
    !s.pane.walk().find((n) => n.className === 'hz-store'),
    'the group is absent while the gateway is down',
  );
}

console.log('sessionhygienepanel tests: passed');
