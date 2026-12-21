// The panel's Agents console (showcase/panel/agents-console.js) under a fake DOM and a fake Tauri
// bridge: the carrier-over checklist (rail, threads, transcripts, chat folds, voice loop, git and
// LAN cards, refresh), the never-stuck contract (timeout → typed error → Retry) and the browser
// preview notice. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import qrcode from 'qrcode-generator';

const code = fs.readFileSync(new URL('../../../panel/agents-console.js', import.meta.url), 'utf8');

// --- the fake DOM: just enough of it for the module's el()/renderPane()/oninput paths ----------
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

// --- the browser preview: no bridge, a gentle notice ------------------------------------------
{
  const s = setup({ tauri: false });
  const out = s.console2.page();
  const text = out.map((n) => n.textContent || '').join(' ');
  assert.match(text, /browser preview has no sidecar/);
  assert.equal(s.sent.length, 0, 'no bridge, no messages');
}

// --- detection first: the rail says "Detecting…"; app-level views go out, provider ones wait ---
{
  const s = setup();
  const out = s.console2.page();
  assert.deepEqual(
    s.sent.map((m) => m.view),
    ['providers', 'gitStatus'],
    'detection plus the git view go out before the agent is known',
  );
  const rail = out.find((n) => n.className === 'hz-rail');
  assert.ok(rail, 'the rail renders');
  assert.ok(
    rail.walk().some((n) => /Detecting agents/.test(n.textContent)),
    'the rail says it is detecting',
  );
}

// --- the provider answers: one status pill, its views go out ----------------------------------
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
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  const out = s.pane.children;
  const rail = out.find((n) => n.className === 'hz-rail');
  const pills = rail.children.filter((n) => n.className?.startsWith('hz-rail-pill'));
  assert.equal(pills.length, 1, 'the one agent carries one status pill');
  assert.match(pills[0].textContent, /Hermes Agent/);
  assert.match(pills[0].textContent, /0\.23\.0/, 'the version rides on the pill');
  const asked = s.sent.map((m) => m.view);
  for (const v of ['sessions', 'status', 'artifacts', 'profiles', 'gitStatus'])
    assert.ok(asked.includes(v), `hermes asked for ${v}`);
}
// --- cron and skills live in the Abilities tab: the Sessions console never asks for them -------
{
  const s = setup();
  s.console2.page();
  // The provider reports cron:true and skills:true; the console must still not request them.
  s.console2.onMessage(PROVIDERS_ANSWER);
  const asked = s.sent.map((m) => m.view);
  assert.ok(!asked.includes('cron'), 'cron is not asked for here (Abilities > Routines has it)');
  assert.ok(!asked.includes('skills'), 'skills is not asked for here (Abilities > Skills has it)');
}

// --- the never-stuck contract: a silent view times out, says so, and Retry re-sends ------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  // Drop the sessions answer on the floor: fire the 25 s timer, the frame must turn into an error.
  const before = s.sent.length;
  s.fireTimers(25_000);
  const errTexts = s.pane.walk().map((n) => n.textContent);
  assert.ok(
    errTexts.some((t) => /did not answer "sessions" within 25 s/.test(t)),
    `the timeout became a typed error: ${errTexts.filter(Boolean).join(' | ')}`,
  );
  const retryBtn = s.pane.walk().find((n) => n.textContent === 'Retry');
  assert.ok(retryBtn, 'the error frame offers Retry');
  retryBtn.listeners.click();
  assert.equal(s.sent.length, before + 1, 'Retry re-sent exactly the one request');
  assert.equal(s.sent.at(-1).view, 'sessions');
  // The re-sent request answers now: the frame shows its data again.
  s.console2.onMessage({
    kind: 'agents',
    view: 'sessions',
    echo: { provider: 'hermes' },
    sessions: [{ id: 's1', title: 'Hello', workspace: '/w', lastActive: '2m ago' }],
  });
  assert.ok(
    s.pane.walk().some((n) => n.textContent === 'Hello'),
    'the answered session renders',
  );
}

// --- the bridge itself failing is a typed state, not a swallowed one ----------------------------
{
  const sent = [];
  const timers = new Map();
  const pane = fakeNode('section');
  pane.hidden = false;
  const sandbox = {
    console,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (fn, ms) => timers.set(nextId(), { fn, ms }),
    clearTimeout: (id) => timers.delete(id),
    document: {
      createElement: (tag) => fakeNode(tag),
      getElementById: (id) => (id === 'pane-sessions' ? pane : null),
      querySelector: () => null,
    },
    window: {
      __TAURI__: {
        core: {
          invoke: (cmd, { msg }) => (sent.push(msg), Promise.reject(new Error('bridge down'))),
        },
      },
    },
  };
  let n = 0;
  function nextId() {
    return ++n;
  }
  vm.runInNewContext(code, sandbox);
  const api = sandbox.window.AgentsConsole;
  api.page();
  await new Promise((r) => setTimeout(r, 0)); // the rejection lands
  assert.ok(
    pane.walk().some((t) => /bridge down/.test(t.textContent)),
    'the bridge rejection surfaced in the pane',
  );
}

// --- the Sessions profile picker also picks the profile new chats use ---------------------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  // Profiles arrive: the sidebar picker renders and auto-selects the current profile as a filter.
  s.console2.onMessage({
    kind: 'agents',
    view: 'profiles',
    echo: { provider: 'hermes' },
    profiles: [{ name: 'edith', current: true }, { name: 'joseph' }],
  });
  const picker = s.pane
    .walk()
    .find((n) => n.tagName === 'SELECT' && n.attributes['aria-label'] === 'Profile');
  assert.ok(picker, 'the sidebar renders the profile picker once profiles are known');
  // Picking a profile in the Sessions list makes new chats go out on it.
  picker.listeners.change({ target: { value: 'joseph' } });
  s.openChat();
  const area = s.chatPane.walk().find((n) => n.tagName === 'TEXTAREA');
  area.listeners.input({ target: { value: 'hi' } });
  const sendBtn = s.chatPane.walk().find((n) => n.className === 'hz-send-btn');
  sendBtn.listeners.click();
  const chatMsg = s.sent.find((m) => m.view === 'chatSend');
  assert.equal(chatMsg.profile, 'joseph', 'the profile picked in Sessions rides the new chat');
}

// --- deleting a session: the row's × asks, Delete sends it, the answered delete re-reads -----
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.console2.onMessage({
    kind: 'agents',
    view: 'sessions',
    echo: { provider: 'hermes' },
    sessions: [
      { id: 's1', title: 'Keep me', workspace: '/w', lastActive: '2m ago', profile: 'edith' },
      { id: 's2', title: 'Delete me', workspace: '/w', lastActive: '1m ago', profile: 'edith' },
    ],
  });
  const crosses = s.pane.walk().filter((n) => n.className === 'hz-thread-del');
  assert.equal(crosses.length, 2, 'every session row carries a delete affordance');
  crosses[1].listeners.click(); // the × on "Delete me"
  assert.ok(
    s.pane.walk().some((n) => n.textContent === 'Delete this session?'),
    'the × raises an inline confirm instead of deleting outright',
  );
  const before = s.sent.length;
  s.pane
    .walk()
    .find((n) => n.className === 'hz-confirm-yes')
    .listeners.click();
  const delMsg = s.sent.find((m) => m.view === 'sessionDelete');
  assert.equal(delMsg.sessionId, 's2', 'Delete sends the delete for the row it was raised on');
  assert.equal(delMsg.profile, 'edith', 'the session profile pins the store');
  s.console2.onMessage({
    kind: 'agents',
    view: 'sessionDelete',
    echo: {},
    sessionId: 's2',
    ok: true,
  });
  assert.ok(
    s.sent.slice(before).some((m) => m.view === 'sessions'),
    'the list re-reads once the delete lands, so the gone row drops out',
  );
}

// --- chat folds: a new chat opens the session it created; a one-shot folds locally --------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  // The Chat tab with nothing picked is already a fresh conversation, so it opens straight in.
  s.openChat();
  // Type a draft through the textarea's oninput, then send through the Send button.
  const area = s.chatPane.walk().find((n) => n.tagName === 'TEXTAREA');
  area.listeners.input({ target: { value: 'hello agent' } });
  const sendBtn = s.chatPane.walk().find((n) => n.className === 'hz-send-btn');
  sendBtn.listeners.click();
  const chatMsg = s.sent.find((m) => m.view === 'chatSend');
  assert.equal(chatMsg.text, 'hello agent');
  assert.equal(chatMsg.provider, 'hermes');
  // The reply carries a session id: the Chat tab opens that session.
  s.console2.onMessage({
    kind: 'agents',
    view: 'chatSend',
    echo: {},
    reply: 'hi there',
    sessionId: 'sess-9',
  });
  assert.ok(
    s.sent.some((m) => m.view === 'session' && m.sessionId === 'sess-9'),
    'the created session is fetched',
  );
  // The session header offers a way back to a fresh chat; a reply without a session id (a
  // single-shot turn) keeps that conversation in the pane.
  s.chatPane
    .walk()
    .find((n) => n.textContent === '+ New chat')
    .listeners.click();
  const oneArea = s.chatPane.walk().find((n) => n.tagName === 'TEXTAREA');
  oneArea.listeners.input({ target: { value: 'one shot' } });
  s.chatPane
    .walk()
    .find((n) => n.className === 'hz-send-btn')
    .listeners.click();
  s.console2.onMessage({
    kind: 'agents',
    view: 'chatSend',
    echo: {},
    reply: 'done',
    sessionId: null,
  });
  const texts = s.chatPane.walk().map((n) => n.textContent);
  assert.ok(texts.includes('one shot') && texts.includes('done'), 'both turns render locally');
}

// --- the voice assistant's session is adopted by the Chat tab when nothing is open -------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  // The overlay voice assistant talks in a hermes session; with nothing selected the Chat tab
  // follows it instead of sitting on the welcome screen.
  s.console2.onMessage({
    kind: 'agents',
    view: 'voiceSession',
    echo: {},
    sessionId: 'voice-1',
  });
  assert.ok(
    s.sent.some((m) => m.view === 'session' && m.sessionId === 'voice-1'),
    'the Chat tab opens the session the voice assistant is talking in',
  );
}

// --- the voice loop: a transcript is sent as the next message, the reply is spoken ---------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  // Open the Chat tab (a fresh conversation) so a composer exists, then arm the voice toggle.
  s.openChat();
  const voiceBtn = s.chatPane
    .walk()
    .find((n) => n.className?.startsWith('hz-mode-btn') && /Voice/.test(n.textContent));
  assert.ok(voiceBtn, 'the composer carries the voice toggle');
  voiceBtn.listeners.click();
  // The mic transcript arrives: with the loop on it is sent, not just drafted.
  s.console2.onMessage({ kind: 'agents', view: 'voiceCapture', echo: {}, text: 'speak now' });
  const sent = s.sent.find((m) => m.view === 'chatSend' && m.text === 'speak now');
  assert.ok(sent, 'the transcript was sent as the next message');
  // The reply lands: the loop speaks it and re-arms the mic.
  s.console2.onMessage({
    kind: 'agents',
    view: 'chatSend',
    echo: {},
    reply: 'spoken reply',
    sessionId: 'v1',
  });
  assert.ok(
    s.sent.some((m) => m.view === 'speak' && m.text === 'spoken reply'),
    'the reply was handed to the speaker',
  );
  assert.ok(
    s.sent.some((m) => m.view === 'voiceListen'),
    'the mic re-armed for the next turn',
  );
  // A voice error ends the loop instead of spinning.
  s.console2.onMessage({
    kind: 'agents',
    view: 'voiceListen',
    echo: {},
    error: { code: 'voice_off', message: 'Voice input is off.' },
  });
  assert.ok(
    s.chatPane.walk().some((n) => /Voice input is off/.test(n.textContent)),
    'the voice error shows',
  );
}

// --- the carried-over cards: lan status, git writes, refresh ------------------------------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  // The card keeps its title, but the LAN pairing UI is gone: no port line, no allow button.
  s.console2.onMessage({ kind: 'lan', action: 'status', running: true, port: 8742 });
  assert.ok(
    s.pane.walk().some((n) => n.textContent === 'Phone connection'),
    'the card title stays',
  );
  assert.ok(
    !s.pane.walk().some((n) => /Serving on port|Allow phone connection/.test(n.textContent)),
    'the LAN pairing UI is gone',
  );
  // A git commit success notes and re-reads the status (the note rides inside the git card, so
  // answer gitStatus with a workspace first).
  s.console2.onMessage({
    kind: 'agents',
    view: 'gitStatus',
    echo: {},
    branch: 'main',
    ahead: 0,
    behind: 0,
    dirty: false,
    files: [],
  });
  const before = s.sent.length;
  s.console2.onMessage({ kind: 'agents', view: 'gitCommit', echo: {}, output: 'ok' });
  assert.ok(
    s.pane.walk().some((n) => n.textContent === 'Committed.'),
    'the commit note shows',
  );
  assert.ok(s.sent.length > before && s.sent.at(-1).view === 'gitStatus', 'gitStatus re-read');
  // needs_confirm raises the bar; Confirm re-sends with confirm.
  s.console2.onMessage({
    kind: 'agents',
    view: 'gitPush',
    echo: {},
    error: { code: 'needs_confirm', message: 'Pushing is a write.' },
  });
  assert.ok(
    s.pane.walk().some((n) => n.textContent === 'Confirm'),
    'the confirmation bar raised',
  );
  const pushBefore = s.sent.length;
  s.pane
    .walk()
    .find((n) => n.textContent === 'Confirm')
    .listeners.click();
  assert.equal(s.sent.at(-1).view, 'gitPush');
  assert.equal(s.sent.at(-1).confirm, true);
  assert.ok(s.sent.length > pushBefore);
  // Refresh drops the cache and re-detects.
  s.pane
    .walk()
    .find((n) => n.textContent === 'Refresh')
    .listeners.click();
  assert.ok(
    s.sent.some((m) => m.view === 'providers'),
    'refresh re-asked for detection',
  );
}

// --- the remote-access block: states, toggle actions, Retry, second QR, warning, rebuilds -------
{
  const WARN =
    "Goes through Cloudflare's public relay — anyone with your pairing token could connect. Leave it off unless you need it away from home.";
  const s = setup();
  // The fake pane lacks the query API the real DOM has; give it (and every node the module
  // builds) just enough of it for captureOpenCards/restoreOpenCards to actually run.
  const matches = (n, sel) => {
    const [tag, ...classes] = sel.split('.');
    if (n.tagName !== tag.toUpperCase()) return false;
    return classes.every((c) => n.className.split(' ').includes(c));
  };
  const withQuery = (n) => {
    n.querySelectorAll = (sel) => n.walk().filter((x) => matches(x, sel));
    n.querySelector = (sel) => n.querySelectorAll(sel)[0] ?? null;
    return n;
  };
  const origCreate = s.sandbox.document.createElement;
  s.sandbox.document.createElement = (tag) => withQuery(origCreate(tag));
  withQuery(s.pane);
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  const card = () =>
    s.pane.walk().find((n) => n.tagName === 'SECTION' && /Phone connection/.test(n.textContent));
  const block = () =>
    card()
      .walk()
      .find((n) => n.className === 'hz-remote');
  const btn = (label) =>
    block()
      .walk()
      .find((n) => n.tagName === 'BUTTON' && n.textContent === label);
  const hasText = (t) =>
    block()
      .walk()
      .some((n) => n.textContent === t);
  const lan = (m) =>
    s.console2.onMessage({ kind: 'lan', action: 'status', running: true, port: 8742, ...m });

  // With no lan answer yet the block still sits under the QR rows: toggle, title, warning.
  assert.ok(block(), 'the phone card carries the remote block');
  assert.ok(hasText('Remote access — connect from any network'), 'the block is titled');
  assert.ok(hasText(WARN), 'the warning line is always visible');
  assert.ok(btn('Start remote access'), 'off offers to start');
  let before = s.sent.length;
  btn('Start remote access').listeners.click();
  assert.equal(s.sent.length, before + 1, 'the toggle sends exactly one message');
  assert.deepEqual(JSON.parse(JSON.stringify(s.sent.at(-1))), {
    type: 'lan_control',
    action: 'remote-start',
  });

  // downloading / starting: the lifecycle lines, and the toggle now offers to stop.
  lan({ remote: { state: 'downloading', url: null, detail: null } });
  assert.ok(
    hasText('Downloading cloudflared… (first time only)'),
    'downloading shows the fetch note',
  );
  assert.ok(btn('Stop remote access'), 'in-flight offers to stop');
  before = s.sent.length;
  btn('Stop remote access').listeners.click();
  assert.deepEqual(JSON.parse(JSON.stringify(s.sent.at(-1))), {
    type: 'lan_control',
    action: 'remote-stop',
  });
  lan({ remote: { state: 'starting', url: null, detail: null } });
  assert.ok(hasText('Starting tunnel…'), 'starting shows the tunnel note');

  // ready: the tunnel URL rides as selectable text; the toggle offers to stop.
  const url = 'https://fixture-rational-tender.trycloudflare.com';
  lan({ remote: { state: 'ready', url, detail: null } });
  assert.ok(
    block()
      .walk()
      .some((n) => n.tagName === 'CODE' && n.textContent === url),
    'ready shows the tunnel URL',
  );
  assert.ok(btn('Stop remote access'), 'ready offers to stop');

  // error: the detail surfaces with a Retry that re-dispatches remote-start.
  lan({ remote: { state: 'error', url: null, detail: 'the proxy refused the connection' } });
  assert.ok(hasText('Failed: the proxy refused the connection'), 'error surfaces the detail');
  const retry = block()
    .walk()
    .find((n) => n.tagName === 'BUTTON' && n.textContent === 'Retry');
  assert.ok(retry, 'error offers Retry');
  before = s.sent.length;
  retry.listeners.click();
  assert.equal(s.sent.length, before + 1);
  assert.deepEqual(JSON.parse(JSON.stringify(s.sent.at(-1))), {
    type: 'lan_control',
    action: 'remote-start',
  });

  // No remoteUrl in the payload: no second QR — and the warning survives every state.
  assert.ok(
    !block()
      .walk()
      .some((n) => n.tagName === 'IMG'),
    'no second QR without a remoteUrl',
  );
  assert.ok(hasText(WARN), 'the warning is visible in the error state too');

  // The pairing payload's remoteUrl renders the second QR through the existing img path.
  const remoteUrl = `${url}/m/#token=***`;
  s.console2.onMessage({
    kind: 'lan',
    action: 'remote-start',
    ok: true,
    running: true,
    port: 8742,
    remote: { state: 'ready', url, detail: null },
    remoteUrl,
  });
  const img = block()
    .walk()
    .find((n) => n.tagName === 'IMG');
  assert.ok(img, 'the pairing payload remoteUrl renders the second QR');
  assert.equal(img.className, 'hz-qr', 'the second QR rides the existing hz-qr path');
  assert.ok(
    img.attributes.src.startsWith('data:image/svg+xml;utf8,'),
    'the QR is a data-URI img like the LAN one',
  );
  assert.ok(hasText('Remote (any network)'), 'the second QR is labelled');

  // The card is rebuilt per tick: an open details card must survive, and the block must
  // redraw from the fold — not from memory.
  const logs = () =>
    s.pane.walk().find((n) => n.tagName === 'DETAILS' && n.children[0]?.textContent === 'Logs');
  logs().open = true;
  s.console2.onMessage({
    kind: 'lan',
    action: 'status',
    running: true,
    port: 8743,
    remote: { state: 'ready', url, detail: null },
  });
  assert.equal(logs().open, true, 'the open Logs card is restored across the rebuild');
  assert.ok(
    block()
      .walk()
      .some((n) => n.tagName === 'IMG'),
    'the second QR survives the rebuild',
  );
  // A state change through the fold redraws the block: the stop result replaces the lan state.
  s.console2.onMessage({
    kind: 'lan',
    action: 'remote-stop',
    ok: true,
    running: true,
    port: 8743,
    remote: { state: 'off', url: null, detail: null },
    remoteUrl: null,
  });
  assert.ok(btn('Start remote access'), 'the block redraws from the new fold, not memory');
  assert.ok(
    !block()
      .walk()
      .some((n) => n.tagName === 'IMG'),
    'the QR drops with the stopped tunnel',
  );
  assert.ok(hasText(WARN), 'the warning is standing, not stateful');
}

// --- the panel's remote QR encoder is qrcode-generator's byte-mode/M output, byte for byte ------
{
  /** The sidecar's pairingQr recipe, verbatim — the oracle for the panel's port. */
  const expectedQrSvg = (url) => {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    const count = qr.getModuleCount(),
      cell = 4,
      margin = 4,
      size = (count + margin * 2) * cell;
    let d = '';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c))
          d += `M${(c + margin) * cell} ${(r + margin) * cell}h${cell}v${cell}h-${cell}z`;
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${d}" fill="#111111"/></svg>`;
  };
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  const remoteQr = () => {
    const card = s.pane
      .walk()
      .find((n) => n.tagName === 'SECTION' && /Phone connection/.test(n.textContent));
    return card
      .walk()
      .find((n) => n.className === 'hz-remote')
      .walk()
      .find((n) => n.tagName === 'IMG');
  };
  // Fixtures span version boundaries (v1, the multi-block M rows, the 16-bit count at v10+,
  // deep versions) and pin the library's Latin-1 byte conversion with a non-ASCII char.
  const fixtures = [
    'https://a.io/x',
    'https://fixture-abc.trycloudflare.com/m/#token=***',
    'https://fixture-rational-tender.trycloudflare.com/m/#token=***',
    `https://fixture-rational-tender.trycloudflare.com/m/#token=${'x'.repeat(160)}`,
    `https://fixture-rational-tender.trycloudflare.com/m/#token=${'x'.repeat(560)}`,
    'https://fixture-café-rational-tender.trycloudflare.com/m/#token=***',
  ];
  for (const url of fixtures) {
    s.console2.onMessage({
      kind: 'lan',
      action: 'remote-start',
      ok: true,
      running: true,
      port: 8742,
      remote: {
        state: 'ready',
        url: 'https://fixture-rational-tender.trycloudflare.com',
        detail: null,
      },
      remoteUrl: url,
    });
    const img = remoteQr();
    assert.ok(img, `a QR renders for the ${url.length}-char fixture`);
    const svg = decodeURIComponent(img.attributes.src.slice('data:image/svg+xml;utf8,'.length));
    assert.equal(
      svg,
      expectedQrSvg(url),
      `the panel port matches qrcode-generator at ${url.length} chars`,
    );
  }
}

// --- streaming chat: deltas grow a live bubble, the final answer commits and opens the session ---
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  const area = s.chatPane.walk().find((n) => n.tagName === 'TEXTAREA');
  area.listeners.input({ target: { value: 'hello agent' } });
  s.chatPane
    .walk()
    .find((n) => n.className === 'hz-send-btn')
    .listeners.click();
  // Streaming deltas grow the live reply bubble; the sent message rides along as a user bubble.
  s.console2.onMessage({ kind: 'agents', view: 'chatSend', streaming: true, delta: 'Hello ' });
  s.console2.onMessage({ kind: 'agents', view: 'chatSend', streaming: true, delta: 'world' });
  const texts = s.chatPane.walk().map((n) => n.textContent);
  assert.ok(
    texts.some((t) => /Hello world/.test(t)),
    'the reply streams in live',
  );
  assert.ok(
    texts.some((t) => /hello agent/.test(t)),
    'the sent message shows during the turn',
  );
  // The final answer (reply + session id) commits the turn and opens the created session.
  s.console2.onMessage({
    kind: 'agents',
    view: 'chatSend',
    echo: {},
    reply: 'Hello world',
    sessionId: 'sess-stream',
  });
  assert.ok(
    s.sent.some((m) => m.view === 'session' && m.sessionId === 'sess-stream'),
    'the final answer opens the session',
  );
}

// --- markdown rendering for transcript bubbles --------------------------------------------------
{
  const s = setup();
  const md = s.console2.renderMarkdown;
  /** Flatten a rendered node list into every string and element, in order. */
  const flat = (nodes) => {
    const out = [];
    const visit = (n) => {
      if (typeof n === 'string') return void out.push(n);
      out.push(n);
      for (const c of n.children ?? []) visit(c);
    };
    nodes.forEach(visit);
    return out;
  };
  const withClass = (nodes, name) =>
    flat(nodes).filter((n) => n.className?.split(' ').includes(name));

  // A fenced block becomes <pre><code> with the language hook and verbatim text; prose stays paragraphs.
  {
    const nodes = md('Here:\n```js\nconst a = 1;\n```\nDone.');
    const pre = nodes.find((n) => n.tagName === 'PRE');
    assert.ok(pre, 'a fenced block renders a <pre>');
    assert.equal(pre.children[0].textContent, 'const a = 1;', 'the code is verbatim');
    assert.ok(
      pre.children[0].className.includes('md-code-js'),
      'the language rides on the code class',
    );
    assert.equal(
      nodes.filter((n) => n.tagName === 'P').length,
      2,
      'the prose around it are paragraphs',
    );
  }
  // Headings, bold, italic, inline code and links render as their elements.
  {
    const nodes = md('# Title\n\nSome **bold**, *it*, `code` and [a link](https://x.dev).');
    assert.equal(flat(nodes).find((n) => n.tagName === 'H1').textContent, 'Title');
    assert.ok(withClass(nodes, 'md-strong').length, 'bold renders strong');
    assert.ok(withClass(nodes, 'md-em').length, 'italic renders em');
    assert.ok(withClass(nodes, 'md-code').length, 'inline code renders code');
    assert.equal(withClass(nodes, 'md-link')[0].attributes.href, 'https://x.dev', 'link href set');
  }
  // Lists, blockquote and rule.
  {
    const nodes = md('- one\n- two\n\n> quoted\n\n---\n\n1. first');
    assert.ok(
      nodes.some((n) => n.tagName === 'UL'),
      'unordered list',
    );
    assert.ok(
      nodes.some((n) => n.tagName === 'BLOCKQUOTE'),
      'blockquote',
    );
    assert.ok(
      nodes.some((n) => n.tagName === 'HR'),
      'horizontal rule',
    );
    assert.ok(
      nodes.some((n) => n.tagName === 'OL'),
      'ordered list',
    );
    assert.equal(nodes.find((n) => n.tagName === 'UL').children.length, 2, 'two list items');
  }
  // A single newline is a hard break; blank text renders nothing.
  {
    const p = md('line one\nline two').find((n) => n.tagName === 'P');
    assert.ok(
      p.walk().some((n) => n.tagName === 'BR'),
      'a newline becomes <br>',
    );
    assert.equal(md('   ').length, 0, 'whitespace renders nothing');
    assert.equal(md('').length, 0, 'empty renders nothing');
  }
}

// --- the Hermes gateway prompts: a clarify server request renders and answers via a response frame ---
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRequest',
    method: 'clarify',
    id: 'srq-abc',
    params: {
      session_id: 's1',
      questions: [
        {
          qid: 'q1',
          question: 'Which do you prefer?',
          choices: ['alpha', 'beta'],
          multi_select: false,
        },
      ],
    },
  });
  assert.ok(
    s.chatPane.walk().some((n) => n.textContent === 'Which do you prefer?'),
    'the clarify question renders in the transcript',
  );
  const alpha = s.chatPane.walk().find((n) => n.tagName === 'BUTTON' && n.textContent === 'alpha');
  assert.ok(alpha, 'the choices render as buttons');
  alpha.listeners.click();
  const respond = s.sent.find((m) => m.type === 'hermes_gateway' && m.action === 'respond');
  assert.ok(respond, 'clicking a choice answers the gateway');
  assert.equal(respond.id, 'srq-abc');
  assert.deepEqual(JSON.parse(JSON.stringify(respond.result)), {
    answers: { q1: 'alpha' },
    outcome: 'submitted',
  });
  assert.ok(
    !s.chatPane.walk().some((n) => n.textContent === 'Which do you prefer?'),
    'the card clears once answered',
  );
}

// --- a batch clarify is filled question by question, then sent as one {answers} frame -------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRequest',
    method: 'clarify',
    id: 'srq-b',
    params: {
      session_id: 's1',
      questions: [
        { qid: 'q1', question: 'First?', choices: ['a', 'b'] },
        { qid: 'q2', question: 'Second?', choices: ['c', 'd'] },
      ],
    },
  });
  s.chatPane
    .walk()
    .find((n) => n.tagName === 'BUTTON' && n.textContent === 'a')
    .listeners.click();
  s.chatPane
    .walk()
    .find((n) => n.tagName === 'BUTTON' && n.textContent === 'd')
    .listeners.click();
  assert.ok(!s.sent.some((m) => m.type === 'hermes_gateway'), 'a batch does not answer until Send');
  const sendBtn = s.chatPane.walk().find((n) => n.textContent === 'Send answers');
  assert.ok(sendBtn, 'a batch offers a Send answers button');
  sendBtn.listeners.click();
  const respond = s.sent.find((m) => m.type === 'hermes_gateway' && m.action === 'respond');
  assert.deepEqual(JSON.parse(JSON.stringify(respond.result)), {
    answers: { q1: 'a', q2: 'd' },
    outcome: 'submitted',
  });
}

// --- an approval.request event renders and answers via the approval.respond RPC ------------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'approval.request',
    sessionId: 's1',
    payload: {
      command: 'rm -rf /tmp/x',
      description: 'Delete a folder',
      prompt_id: 'pr-1',
      execution_generation: 7,
      choices: ['once', 'deny'],
    },
  });
  const texts = s.chatPane.walk().map((n) => n.textContent);
  assert.ok(texts.includes('Approval required'), 'the approval card renders');
  assert.ok(
    texts.some((t) => /rm -rf/.test(t)),
    'the command shows',
  );
  const deny = s.chatPane.walk().find((n) => n.tagName === 'BUTTON' && n.textContent === 'deny');
  assert.ok(deny, 'the approval choices render as buttons');
  deny.listeners.click();
  const rpc = s.sent.find((m) => m.type === 'hermes_gateway' && m.method === 'approval.respond');
  assert.ok(rpc, 'clicking a choice answers via approval.respond');
  assert.equal(rpc.params.session_id, 's1');
  // G2 (spec-chat-parity): ApprovalRespondParams is extra="forbid" — the event surface's
  // prompt_id maps to the contract's request_id, and the fence keys prompt_id /
  // execution_generation would be error 4000, so they never ride this RPC.
  assert.equal(rpc.params.request_id, 'pr-1');
  assert.equal(rpc.params.choice, 'deny');
  assert.ok(!('prompt_id' in rpc.params), 'the forbidden fence key prompt_id never rides');
  assert.ok(!('execution_generation' in rpc.params), 'the forbidden fence key never rides');
}

// --- a request.cancel event (settled elsewhere) drops the card without answering -----------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRequest',
    method: 'clarify',
    id: 'srq-x',
    params: { session_id: 's1', questions: [{ qid: 'q1', question: 'Q?', choices: ['a'] }] },
  });
  assert.ok(
    s.chatPane.walk().some((n) => n.textContent === 'Q?'),
    'the card is up',
  );
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'request.cancel',
    payload: { id: 'srq-x', reason: 'resolved' },
  });
  assert.ok(
    !s.chatPane.walk().some((n) => n.textContent === 'Q?'),
    'request.cancel clears the card',
  );
  assert.ok(!s.sent.some((m) => m.type === 'hermes_gateway'), 'cancelling answers nothing');
}

// --- the gateway status strip surfaces the latest status.update message -------------------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'status.update',
    payload: { kind: 'lifecycle', text: 'Provider temporarily unavailable — retrying' },
  });
  assert.ok(
    s.chatPane.walk().some((n) => /Provider temporarily unavailable/.test(n.textContent)),
    'the status strip shows the latest status.update message',
  );
}

// --- the status panel renders the open session's live activity from the gatewayRpc result -------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwact',
    method: 'session.activity',
    result: {
      processes: [{ command: 'npm run build', status: 'running' }],
      subagents: [{ goal: 'investigate the failure', status: 'running' }],
    },
  });
  const texts = s.chatPane.walk().map((n) => n.textContent);
  // The hz-task-strip (spec §4.2) replaced the old "Live activity" card: one card with labelled
  // sections, each hidden when empty — no todos in this answer, so the Tasks section stays out.
  assert.ok(
    texts.some((t) => /Processes/.test(t)),
    'the strip renders the Processes section',
  );
  assert.ok(
    texts.some((t) => /Subagents/.test(t)),
    'the strip renders the Subagents section',
  );
  assert.ok(!texts.some((t) => /Tasks \d/.test(t)), 'the Tasks section stays hidden without todos');
  assert.ok(
    texts.some((t) => /npm run build/.test(t)),
    'the background process shows',
  );
  assert.ok(
    texts.some((t) => /investigate the failure/.test(t)),
    'the subagent goal shows',
  );
}

// --- the old tool-calls strip is gone: hz-task-strip replaced it (spec §4.2) ---------------------
// tool.start/tool.complete no longer render a "Tool calls" surface — the task strip shows
// Tasks/Processes/Subagents instead. The events must still not crash the pane.
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'message.start',
    payload: {},
  });
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'tool.start',
    payload: { tool_id: 't1', name: 'bash', args: { command: 'ls' } },
  });
  const texts = s.chatPane.walk().map((n) => n.textContent);
  assert.ok(!texts.some((t) => /Tool calls/.test(t)), 'the old Tool calls strip does not render');
  assert.ok(!texts.some((t) => /bash/.test(t)), 'the tool name does not leak without the strip');
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'tool.complete',
    payload: { tool_id: 't1', result: 'ok' },
  });
  const after = s.chatPane.walk().map((n) => n.textContent);
  assert.ok(!after.some((t) => /done/.test(t)), 'the old done pill does not render');
}

// --- the + button opens the attach menu; staged items become removable chips in the tray --------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
  const plus = s.chatPane.walk().find((n) => n.className === 'hz-attach-btn');
  assert.ok(plus, 'the + attach button renders');
  plus.listeners.click();
  const texts = s.chatPane.walk().map((n) => n.textContent);
  assert.ok(
    texts.some((t) => /Photo or file/.test(t)),
    'the menu offers a photo/file',
  );
  assert.ok(
    texts.some((t) => /Folder/.test(t)),
    'the menu offers a folder',
  );
  assert.ok(
    texts.some((t) => /^Paste image$/.test(t)),
    'the menu offers a clipboard paste',
  );
  assert.ok(
    texts.some((t) => /^Link$/.test(t)),
    'the menu offers a link',
  );
  // Link opens an inline URL field; typing + Add stages the URL as a chip, not as draft text.
  const linkOpt = s.chatPane.walk().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Link');
  linkOpt.listeners.click();
  const linkArea = s.chatPane
    .walk()
    .find((n) => n.tagName === 'TEXTAREA' && n.attributes['aria-label'] === 'Link URL');
  assert.ok(linkArea, 'the link URL field opens');
  linkArea.listeners.input({ target: { value: 'https://example.com' } });
  const addBtn = s.chatPane.walk().find((n) => n.tagName === 'BUTTON' && n.textContent === 'Add');
  addBtn.listeners.click();
  const chipName = s.chatPane.walk().find((n) => n.className === 'hz-attach-chip-name');
  assert.ok(chipName, 'the URL becomes an attachment chip');
  assert.match(chipName.textContent, /https:\/\/example\.com/, 'the chip labels the URL');
  const composer = s.chatPane
    .walk()
    .find((n) => n.tagName === 'TEXTAREA' && n.attributes['aria-label'] === 'Message');
  assert.doesNotMatch(
    composer.textContent,
    /https:\/\/example\.com/,
    'the URL stays out of the draft',
  );
  // The chip's × removes it and the tray empties.
  const chipX = s.chatPane
    .walk()
    .find((n) => n.tagName === 'BUTTON' && n.attributes['aria-label'] === 'Remove attachment');
  assert.ok(chipX, 'the chip has a remove button');
  chipX.listeners.click();
  assert.equal(
    s.chatPane.walk().filter((n) => n.className === 'hz-attach-chip-name').length,
    0,
    'removing the chip empties the tray',
  );
}

// --- the logs card: four filter selects and the auto-refresh toggle -----------------------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  const card = () =>
    s.pane.walk().find((n) => n.tagName === 'DETAILS' && n.children[0]?.textContent === 'Logs');
  const logsCard = card();
  assert.ok(logsCard, 'the details column carries a Logs card');
  const labels = logsCard
    .walk()
    .filter((n) => n.tagName === 'SELECT')
    .map((n) => n.attributes['aria-label']);
  assert.deepEqual(labels, ['Log file', 'Min level', 'Component', 'Lines'], 'four filter selects');
  const auto = logsCard
    .walk()
    .find((n) => n.tagName === 'BUTTON' && n.className.startsWith('hz-mode-btn'));
  assert.ok(auto, 'the card carries the auto-refresh toggle');
  assert.equal(auto.attributes['aria-pressed'], 'false', 'auto-refresh starts off');
  assert.ok(
    logsCard.walk().some((n) => n.tagName === 'BUTTON' && n.textContent === 'Refresh'),
    'a manual Refresh rides along',
  );
  assert.ok(
    !s.sent.some((m) => m.action === 'logs'),
    'nothing goes out until the user asks for it',
  );
}

// --- the logs filters: picking one re-sends with the contract's normalized values ---------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  const card = () =>
    s.pane.walk().find((n) => n.tagName === 'DETAILS' && n.children[0]?.textContent === 'Logs');
  const sel = (label) =>
    card()
      .walk()
      .find((n) => n.tagName === 'SELECT' && n.attributes['aria-label'] === label);
  card()
    .walk()
    .find((n) => n.tagName === 'BUTTON' && n.textContent === 'Refresh')
    .listeners.click();
  let req = s.sent.at(-1);
  assert.equal(req.type, 'hermes_gateway');
  assert.equal(req.action, 'logs');
  assert.equal(req.file, 'agent');
  assert.equal(req.level, null, 'the ALL level rides as null');
  assert.equal(req.component, null, "the 'all' component rides as null");
  assert.equal(req.lines, 100);
  assert.equal(req.echo, 'logs');
  sel('Min level').listeners.change({ target: { value: 'ERROR' } });
  assert.equal(s.sent.at(-1).level, 'ERROR', 'the level pick rides on the wire');
  sel('Component').listeners.change({ target: { value: 'tools' } });
  assert.equal(s.sent.at(-1).component, 'tools');
  sel('Lines').listeners.change({ target: { value: '500' } });
  assert.equal(s.sent.at(-1).lines, 500, 'the line count rides as a number');
  sel('Log file').listeners.change({ target: { value: 'errors' } });
  assert.equal(s.sent.at(-1).file, 'errors');
}

// --- the logs answer: one text node per line, never markup, level carried for the tint ----------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'logs',
    method: 'logs',
    result: { file: 'agent', lines: ['10:00:00 ERROR <b>boom</b>', '10:00:01 plain line'] },
  });
  const card = s.pane
    .walk()
    .find((n) => n.tagName === 'DETAILS' && n.children[0]?.textContent === 'Logs');
  const box = card.walk().find((n) => n.className === 'hz-logs');
  assert.ok(box, 'the tail renders in a scroll box');
  assert.equal(box.children.length, 2, 'one line node per entry');
  assert.ok(
    box.children.every((n) => n.className === 'hz-log-line'),
    'every entry is a log line',
  );
  assert.equal(
    box.children[0].textContent,
    '10:00:00 ERROR <b>boom</b>',
    'the line is verbatim text, not parsed markup',
  );
  assert.equal(box.children[0].children.length, 0, 'no elements were made out of the line');
  assert.equal(
    box.children[0].attributes['data-level'],
    'ERROR',
    'the ERROR line carries its level',
  );
  assert.equal(box.children[1].attributes['data-level'], undefined, 'a plain line carries none');
}

// --- a failing logs read: the message shows, Retry re-sends, the poll stays dead ----------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'logs',
    method: 'logs',
    error: { code: 'logs_unavailable', message: 'No gateway log found.' },
  });
  const card = () =>
    s.pane.walk().find((n) => n.tagName === 'DETAILS' && n.children[0]?.textContent === 'Logs');
  assert.ok(
    card()
      .walk()
      .some((n) => /No gateway log found\./.test(n.textContent)),
    'the error message renders',
  );
  const retry = card()
    .walk()
    .find((n) => n.tagName === 'BUTTON' && n.textContent === 'Retry');
  assert.ok(retry, 'the error state offers Retry');
  const before = s.sent.length;
  retry.listeners.click();
  assert.equal(s.sent.length, before + 1, 'Retry re-sent exactly one request');
  assert.equal(s.sent.at(-1).action, 'logs');
}

// --- auto-refresh: the toggle arms a 5 s poll, an error answer clears it ------------------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  const autoBtn = () =>
    s.pane
      .walk()
      .find(
        (n) =>
          n.tagName === 'BUTTON' &&
          n.className.startsWith('hz-mode-btn') &&
          /Auto/.test(n.textContent),
      );
  autoBtn().listeners.click();
  assert.equal(autoBtn().attributes['aria-pressed'], 'true', 'the toggle reads pressed');
  const poll = () => [...s.timers.values()].find((t) => t.ms === 5000);
  assert.ok(poll(), 'auto-refresh armed a 5 s interval');
  const before = s.sent.length;
  poll().fn(); // the interval fires: a fresh tail request goes out
  assert.equal(s.sent.length, before + 1, 'the tick refetched the tail');
  assert.equal(s.sent.at(-1).action, 'logs');
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'logs',
    method: 'logs',
    error: { code: 'logs_unreachable', message: 'Sidecar unreachable.' },
  });
  assert.ok(!poll(), 'an error answer stopped the poll');
  autoBtn().listeners.click();
  assert.ok(poll(), 'toggling back on re-arms the interval');
  autoBtn().listeners.click();
  assert.ok(!poll(), 'toggling off clears the interval');
}

// --- an empty tail is the empty state, not an error ---------------------------------------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'logs',
    method: 'logs',
    result: { file: 'agent', lines: [] },
  });
  const card = s.pane
    .walk()
    .find((n) => n.tagName === 'DETAILS' && n.children[0]?.textContent === 'Logs');
  assert.ok(card, 'the Logs card renders');
  assert.ok(
    card.walk().some((n) => n.textContent === 'No log lines yet.'),
    'an empty tail says so',
  );
  assert.ok(!card.walk().some((n) => n.className === 'hz-logs'), 'no scroll box for an empty tail');
}

// --- stick-to-bottom: the first load sticks, a scrolled-up reader is left alone -----------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  const answer = (lines) =>
    s.console2.onMessage({
      kind: 'agents',
      view: 'gatewayRpc',
      echo: 'logs',
      method: 'logs',
      result: { file: 'agent', lines },
    });
  const box = () => s.pane.walk().find((n) => n.className === 'hz-logs');
  answer(['one', 'two', 'three']);
  let b = box();
  assert.ok(b, 'the tail renders');
  assert.equal(b.scrollTop, b.scrollHeight, 'the first load sticks to the bottom');
  // 30 px off the bottom: the reader took the wheel — the next draw must not yank them down.
  b.scrollTop = b.scrollHeight - 30;
  b.listeners.scroll();
  answer(['one', 'two', 'three', 'four']);
  b = box();
  assert.equal(b.scrollTop, 0, 'a scrolled-up reader is not yanked back down');
  // Back within the 24 px grace: the stick re-engages.
  b.scrollTop = b.scrollHeight - 20;
  b.listeners.scroll();
  answer(['one', 'two', 'three', 'four', 'five']);
  b = box();
  assert.equal(b.scrollTop, b.scrollHeight, 'returning to the bottom re-sticks');
}

// --- the sidebar search: typing debounces a server search; hits render as verbatim text --------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  const input = s.pane
    .walk()
    .find((n) => n.tagName === 'INPUT' && n.attributes['aria-label'] === 'Search threads');
  assert.ok(input, 'the sidebar carries the search input');
  input.listeners.input({ target: { value: 'hello' } });
  assert.ok(
    !s.sent.some((m) => m.view === 'sessions.search'),
    'the server search waits for the typing pause',
  );
  s.fireTimers(300);
  const search = s.sent.find((m) => m.view === 'sessions.search');
  assert.ok(search, 'the debounced server search went out');
  assert.equal(search.type, 'hermes_gateway');
  assert.equal(search.params.q, 'hello');
  assert.equal(search.echo, 'gwsearch');
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwsearch',
    method: 'sessions.search',
    result: {
      results: [
        {
          session_id: 'h1',
          title: 'Hello world',
          snippet: 'the <b>hello</b> matched',
          last_active: 1700000000,
          input_tokens: 100,
          output_tokens: 50,
        },
      ],
    },
  });
  const hit = s.pane
    .walk()
    .find((n) => n.tagName === 'BUTTON' && n.className?.split(' ').includes('hz-search-hit'));
  assert.ok(hit, 'the server hit renders with the hit marker');
  const snippet = s.pane.walk().find((n) => n.className === 'hz-search-snippet');
  assert.ok(snippet, 'the hit carries a snippet');
  assert.equal(snippet.textContent, 'the <b>hello</b> matched', 'the snippet is verbatim text');
  assert.equal(snippet.children.length, 0, 'no elements were made out of the snippet');
  assert.ok(
    s.pane.walk().some((n) => n.className === 'hz-thread-tokens'),
    'the hit carries its token total',
  );
}

// --- the gateway connection switches the list to REST; rows carry tokens; a click resumes -------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage({ kind: 'agents', view: 'gatewayState', connected: true });
  s.console2.onMessage(PROVIDERS_ANSWER);
  const listAsk = s.sent.find((m) => m.view === 'sessions.list');
  assert.ok(listAsk, 'the gateway connection asks for the REST session list');
  assert.equal(listAsk.type, 'hermes_gateway');
  assert.equal(listAsk.echo, 'gwlist');
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwlist',
    method: 'sessions.list',
    result: {
      sessions: [
        {
          id: 'r1',
          title: 'REST row',
          last_active: 1700000000,
          input_tokens: 1200,
          output_tokens: 300,
          preview: 'a preview',
        },
      ],
    },
  });
  const tokSpan = s.pane.walk().find((n) => n.className === 'hz-thread-tokens');
  assert.ok(tokSpan, 'the REST row carries its token total');
  assert.equal(tokSpan.textContent, '1.5k tok', 'tokens are formatted compactly');
  const rowBtn = s.pane
    .walk()
    .find((n) => n.tagName === 'BUTTON' && n.className?.split(' ').includes('hz-thread'));
  assert.ok(rowBtn, 'the REST row renders');
  rowBtn.listeners.click();
  const openAsk = s.sent.find((m) => m.view === 'session.open');
  assert.ok(openAsk, 'clicking a REST row opens via session.open (the resume path)');
  assert.equal(openAsk.params.sessionId, 'r1');
  assert.equal(openAsk.echo, 'gwopen');
}

// --- the usage chip: an open hermes session carries it; a tick updates it in place -------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.console2.onMessage({ kind: 'agents', view: 'voiceSession', echo: {}, sessionId: 'v1' });
  s.console2.onMessage({
    kind: 'agents',
    view: 'session',
    echo: { provider: 'hermes', sessionId: 'v1' },
    session: { title: 'Voice session' },
    messages: [{ role: 'user', text: 'hi' }],
  });
  s.openChat();
  let chip = s.chatPane.walk().find((n) => n.className === 'hz-usage-chip');
  assert.ok(chip, 'the open hermes session carries the usage chip');
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'session.usage',
    sessionId: 'v1',
    payload: { usage: { total: 1500, context_percent: 42, cache_hit_pct: 88 } },
  });
  chip = s.chatPane.walk().find((n) => n.className === 'hz-usage-chip');
  assert.ok(chip, 'the chip survives the tick');
  assert.equal(
    chip.textContent,
    '1.5k tok · ctx 42% · 88% cache',
    'the tick updates the chip in place',
  );
}

// --- the usage card: opening it loads the overview; the model bars and sparkline render --------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  const card = s.pane
    .walk()
    .find((n) => n.tagName === 'DETAILS' && n.children[0]?.textContent === 'Usage');
  assert.ok(card, 'the details column carries a Usage card');
  card.listeners.toggle({ target: { open: true } });
  const ovAsk = s.sent.find((m) => m.view === 'usage.overview');
  assert.ok(ovAsk, 'opening the usage card asks for the overview');
  assert.equal(ovAsk.echo, 'gwusageov');
  assert.ok(
    s.sent.some((m) => m.view === 'usage.bars'),
    'the plan/top-up bars ride along',
  );
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwusageov',
    method: 'usage.overview',
    result: {
      usage: {
        totals: {
          total_input: 1000,
          total_output: 500,
          total_sessions: 2,
          total_api_calls: 5,
        },
        by_model: [{ model: 'gpt-4', input_tokens: 1000, output_tokens: 500 }],
        daily: [{ day: '2026-12-18', input_tokens: 1000, output_tokens: 500 }],
      },
      days: 30,
    },
  });
  assert.ok(
    s.pane.walk().some((n) => n.className === 'hz-usage-bar'),
    'the per-model usage bar renders',
  );
  assert.ok(
    s.pane.walk().some((n) => n.className === 'hz-usage-bar-fill'),
    'the bar has a fill',
  );
  assert.ok(
    s.pane.walk().some((n) => n.className === 'hz-usage-spark-bar'),
    'the daily sparkline renders',
  );
}

// --- sessions.changed from any client re-reads the thread list ---------------------------------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.console2.onMessage({
    kind: 'agents',
    view: 'sessions',
    echo: { provider: 'hermes' },
    sessions: [{ id: 's1', title: 'One', lastActive: '2m ago' }],
  });
  const before = s.sent.length;
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'sessions.changed',
    payload: {},
  });
  assert.ok(s.sent.length > before, 'sessions.changed re-reads the thread list');
  assert.equal(s.sent.at(-1).view, 'sessions');
}

console.log('agentsconsolepanel tests: passed');
