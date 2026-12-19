// Group A of the chat-parity spec (spec-chat-parity.md §7) under the console's vm sandbox + fake
// bridge (the gatewaypanel.test.mjs:82-122 pattern): the approval/clarify wire contracts fixed
// (A1/A2 — {choice, all?} frames, contract-only RPC params, per-question clarify.lock), the
// approval.received ack (A3), the FIFO prompt queue with its queue-aware teardown (A4/A5), the
// restore of a reconnect's pending state (A7), the task-progress strip (A6) with its 5 s poll
// backstop, the gateway-down + gate (A8), and the static WKWebView guard (no window.prompt/
// confirm/alert, ever). Every ask lands in a fake bridge — the live gateway (127.0.0.1:9120/9121)
// is never touched. Fixtures never resemble API keys: ids are sess-1/rt-1/srq-*, commands are
// `npm test`. Run: node test/chatparity-panel.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const consoleCode = fs.readFileSync(
  new URL('../../../panel/agents-console.js', import.meta.url),
  'utf8',
);

// ===== the console harness (agents-console.js), modelled on gatewaypanel.test.mjs ==============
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
const setup = () => {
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
  sandbox.window = {
    __TAURI__: { core: { invoke: (cmd, { msg }) => (sent.push(msg), Promise.resolve()) } },
  };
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

/** Cross-realm objects don't deepEqual host literals: serialise first. */
const plain = (o) => JSON.parse(JSON.stringify(o ?? null));
const ev = (s, type, payload, extra = {}) =>
  s.console2.onMessage({ kind: 'agents', view: 'gatewayEvent', type, payload, ...extra });
const pushFrame = (s, method, id, params, extra = {}) =>
  s.console2.onMessage({ kind: 'agents', view: 'gatewayRequest', method, id, params, ...extra });
const pushGw = (s, extra) =>
  s.console2.onMessage({ kind: 'agents', view: 'gatewayState', ...extra });
/** A booted chat with the provider answer folded in (the gateway itself stays down). */
const openChatWith = (s) => {
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.openChat();
};
const click = (n) => {
  assert.ok(n, 'the control exists');
  n.listeners.click({ target: n, preventDefault() {}, stopPropagation() {} });
};
/** The clarify/approval card on screen, and the buttons inside it. */
const promptCard = (s) =>
  s.chatPane.walk().find((n) => (n.className ?? '').includes('hz-gateway-prompt')) ?? null;
const cardButton = (s, text) =>
  (promptCard(s)?.walk() ?? []).find((n) => n.tagName === 'BUTTON' && n.textContent === text) ??
  null;
/** The task-progress strip node, or null when the card is absent. */
const strip = (s) =>
  s.chatPane.walk().find((n) => n.attributes?.['data-k'] === 'task-strip') ?? null;

// --- 1. the approval frame answers {choice}, never {value} — the gateway reads result.choice ---
{
  const s = setup();
  openChatWith(s);
  pushFrame(s, 'approval', 'srq-ap1', {
    session_id: 'rt-1',
    request_id: 'r1',
    command: 'npm test',
    description: 'Run the tests',
    choices: ['once', 'session', 'deny'],
  });
  click(cardButton(s, 'once'));
  const respond = s.sent.find((m) => m.type === 'hermes_gateway' && m.action === 'respond');
  assert.ok(respond, 'clicking a choice answers the frame');
  assert.equal(respond.id, 'srq-ap1');
  assert.deepEqual(plain(respond.result), { choice: 'once' });
  assert.ok(
    !('value' in plain(respond.result)),
    'the {value:…} shape is gone — it silently denied every card (G1 regression guard)',
  );
}

// --- 2. deny rides {choice:'deny'}; a replay of several approvals offers Deny all (all:true) ----
{
  const s = setup();
  openChatWith(s);
  pushFrame(s, 'approval', 'srq-ap2', {
    session_id: 'rt-1',
    request_id: 'r2',
    command: 'npm test',
    choices: ['deny'],
  });
  click(cardButton(s, 'deny'));
  const respond = s.sent.find((m) => m.action === 'respond');
  assert.deepEqual(plain(respond.result), { choice: 'deny' });
}
{
  const s = setup();
  openChatWith(s);
  pushFrame(s, 'approval', 'srq-a', {
    session_id: 'rt-1',
    request_id: 'ra',
    command: 'npm test',
    choices: ['once', 'deny'],
  });
  pushFrame(s, 'approval', 'srq-b', {
    session_id: 'rt-1',
    request_id: 'rb',
    command: 'npm run build',
    choices: ['once', 'deny'],
  });
  assert.ok(cardButton(s, 'Deny all'), 'a replay with several pending approvals offers Deny all');
  assert.ok(cardButton(s, 'Allow all'), '…and Allow all');
  click(cardButton(s, 'Deny all'));
  const respond = s.sent.find((m) => m.action === 'respond');
  assert.deepEqual(plain(respond.result), { choice: 'deny', all: true });
}

// --- 3. the approval RPC path carries contract keys only — extra="forbid" (G2 regression guard) -
{
  const s = setup();
  openChatWith(s);
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayEvent',
    type: 'approval.request',
    sessionId: 's1',
    payload: {
      command: 'npm test',
      description: 'Run it',
      prompt_id: 'pr-1',
      execution_generation: 7,
      choices: ['once', 'deny'],
    },
  });
  click(cardButton(s, 'once'));
  const rpc = s.sent.find((m) => m.type === 'hermes_gateway' && m.method === 'approval.respond');
  assert.ok(rpc, 'the choice answers via approval.respond');
  const p = plain(rpc.params);
  assert.deepEqual(
    Object.keys(p).sort(),
    ['choice', 'request_id', 'session_id'],
    'only ApprovalRespondParams keys ride — a stray fence key is error 4000 (G2)',
  );
  assert.equal(p.session_id, 's1');
  assert.equal(p.request_id, 'pr-1', "the event's prompt_id maps to the contract's request_id");
  assert.equal(p.choice, 'once');
  assert.ok(!('prompt_id' in p) && !('execution_generation' in p), 'no fence keys on the wire');
}

// --- 4. approval.received fires once per rendered approval card, with the frame's ids (G4) ------
{
  const s = setup();
  openChatWith(s);
  pushFrame(s, 'approval', 'srq-ap4', {
    session_id: 'rt-1',
    request_id: 'r4',
    command: 'npm test',
    choices: ['deny'],
  });
  const acks = () => s.sent.filter((m) => m.method === 'approval.received');
  assert.equal(acks().length, 1, 'the rendered card acks once');
  assert.deepEqual(plain(acks()[0].params), { session_id: 'rt-1', request_id: 'r4' });
  s.openChat(); // a re-render must not re-ack
  assert.equal(acks().length, 1, 'the re-render does not re-ack');
  pushFrame(s, 'approval', 'srq-ap4b', {
    session_id: 'rt-1',
    request_id: 'r4b',
    command: 'npm test',
    choices: ['deny'],
  });
  assert.equal(acks().length, 1, 'the queued card waits for its render before acking');
  click(cardButton(s, 'deny')); // answers r4; r4b becomes the head
  assert.equal(acks().length, 2, 'the newly rendered card acks its own request_id');
  assert.deepEqual(plain(acks()[1].params), { session_id: 'rt-1', request_id: 'r4b' });
}

// --- 5. a clarify batch locks each answered question, then settles the frame (G3) ---------------
{
  const s = setup();
  openChatWith(s);
  pushFrame(s, 'clarify', 'srq-cl5', {
    session_id: 'rt-1',
    questions: [
      { qid: 'q1', question: 'First?', choices: ['a', 'b'] },
      { qid: 'q2', question: 'Second?', choices: ['c', 'd'] },
    ],
  });
  click(cardButton(s, 'a'));
  click(cardButton(s, 'd'));
  assert.ok(!s.sent.some((m) => m.type === 'hermes_gateway'), 'picking does not answer until Send');
  click(cardButton(s, 'Send answers'));
  const locks = s.sent.filter((m) => m.method === 'clarify.lock');
  assert.equal(locks.length, 2, 'each answered question locks first');
  assert.deepEqual(plain(locks[0].params), {
    request_id: 'srq-cl5',
    question_id: 'q1',
    answer: 'a',
  });
  assert.deepEqual(plain(locks[1].params), {
    request_id: 'srq-cl5',
    question_id: 'q2',
    answer: 'd',
  });
  const respond = s.sent.find((m) => m.action === 'respond');
  assert.equal(respond.id, 'srq-cl5');
  assert.deepEqual(plain(respond.result), {
    answers: { q1: 'a', q2: 'd' },
    outcome: 'submitted',
  });
}

// --- 6. multi_select toggles answer as a JSON array string of the labels (G9) -------------------
{
  const s = setup();
  openChatWith(s);
  pushFrame(s, 'clarify', 'srq-ms6', {
    session_id: 'rt-1',
    questions: [
      { qid: 'q1', question: 'Which envs?', choices: ['a', 'b', 'c'], multi_select: true },
    ],
  });
  const sendBtn = () => cardButton(s, 'Send answers');
  assert.ok(sendBtn(), 'a multi-select question offers Send');
  assert.ok(sendBtn().attributes.disabled !== undefined, 'Send waits for ≥2 selections');
  click(cardButton(s, 'a'));
  assert.ok(sendBtn().attributes.disabled !== undefined, 'one selection is not enough');
  click(cardButton(s, 'b'));
  assert.equal(sendBtn().attributes.disabled, undefined, 'two selections enable Send');
  click(sendBtn());
  const respond = s.sent.find((m) => m.action === 'respond');
  assert.deepEqual(plain(respond.result), {
    answers: { q1: '["a","b"]' },
    outcome: 'submitted',
  });
  assert.ok(
    !s.sent.some((m) => m.method === 'clarify.lock'),
    'a lone question settles without locks',
  );
}

// --- 7. request.cancel is queue-aware: the matching card drops, another id leaves it alone -----
{
  const s = setup();
  openChatWith(s);
  pushFrame(s, 'clarify', 'srq-c7a', {
    session_id: 'rt-1',
    questions: [{ qid: 'q1', question: 'First?', choices: ['a'] }],
  });
  pushFrame(s, 'clarify', 'srq-c7b', {
    session_id: 'rt-1',
    questions: [{ qid: 'q1', question: 'Second?', choices: ['a'] }],
  });
  const texts = () => s.chatPane.walk().map((n) => n.textContent);
  assert.ok(texts().includes('First?'), 'the head renders');
  assert.ok(
    texts().some((t) => /Another question is waiting/.test(t)),
    'the queue hint shows',
  );
  ev(s, 'request.cancel', { id: 'srq-nope', reason: 'timeout' });
  assert.ok(texts().includes('First?'), 'a non-matching id leaves the queue alone');
  ev(s, 'request.cancel', { id: 'srq-c7a', reason: 'resolved' });
  assert.ok(!texts().includes('First?'), "the cancelled card's slot drops");
  assert.ok(texts().includes('Second?'), 'the next card surfaces');
}

// --- 8. approval.cancelled drops the cards and says: cancelled, not refused (G11) ---------------
{
  const s = setup();
  openChatWith(s);
  pushFrame(s, 'approval', 'srq-ap8', {
    session_id: 'rt-1',
    request_id: 'r8',
    command: 'npm test',
    choices: ['deny'],
  });
  ev(s, 'approval.cancelled', {
    session_id: 'rt-1',
    stored_session_id: 'sess-1',
    reason: 'interrupted',
    cancelled_count: 1,
    request_ids: ['r8'],
  });
  const texts = s.chatPane.walk().map((n) => n.textContent);
  assert.ok(!texts.includes('Approval required'), "the cancelled approval's card drops");
  assert.ok(
    texts.some((t) => /cancelled \(not refused\)/.test(t)),
    'the one-line note explains it resolved as deny without a user decision',
  );
  assert.ok(!texts.some((t) => /npm test/.test(t)), 'the command went with the card');
}

// --- 9. restore: a resume re-delivers openRequests as frames; pendingApproval answers via RPC ---
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  pushGw(s, { connected: true, baseUrl: 'http://127.0.0.1:9121' });
  s.console2.onMessage({ kind: 'agents', view: 'voiceSession', sessionId: 'sess-1' });
  assert.ok(
    s.sent.some((m) => m.view === 'session.open' && m.echo === 'gwopen'),
    'the thread opened through the gateway',
  );
  s.openChat();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwopen',
    result: {
      sessionId: 'sess-1',
      meta: { title: 'Restored' },
      messages: [],
      live: {
        processes: [],
        subagents: [],
        todoState: {
          todos: [
            { id: 't1', content: 'Write the report', status: 'in_progress' },
            { id: 't2', content: 'Done thing', status: 'completed' },
          ],
          revision: 1,
        },
        status: 'working',
        openRequests: [
          {
            id: 'srq-r9',
            method: 'clarify',
            params: {
              session_id: 'rt-1',
              questions: [{ qid: 'q1', question: 'Restored?', choices: ['a', 'b'] }],
            },
          },
        ],
        pendingApproval: { request_id: 'r9a', command: 'npm test', choices: ['once', 'deny'] },
      },
    },
  });
  const texts = () => s.chatPane.walk().map((n) => n.textContent);
  assert.ok(texts().includes('Restored?'), 'live.openRequests re-renders the clarify card');
  const st = strip(s);
  assert.ok(st, 'the seeded todoState renders the strip');
  assert.ok(/Tasks 1\/2/.test(st.textContent), `the tasks count seeds: ${st.textContent}`);
  assert.ok(
    [...s.timers.values()].some((t) => t.ms === 5000 && t.interval),
    'a working resume arms the poll backstop',
  );
  click(cardButton(s, 'a'));
  const respond = s.sent.find((m) => m.action === 'respond');
  assert.equal(respond.id, 'srq-r9', 'the restored frame answers under its own id');
  assert.ok(texts().includes('Approval required'), 'the pendingApproval card surfaces next');
  click(cardButton(s, 'once'));
  const rpc = s.sent.find((m) => m.method === 'approval.respond');
  assert.ok(rpc, 'the restored approval answers via approval.respond');
  const p = plain(rpc.params);
  assert.deepEqual(Object.keys(p).sort(), ['choice', 'request_id', 'session_id']);
  assert.equal(p.session_id, 'sess-1');
  assert.equal(p.request_id, 'r9a');
  assert.equal(p.choice, 'once');
}

// --- 10. the strip: Tasks count + markers, stale revisions ignored, subagent rows, terminal -----
{
  // a) todo.updated folds into Tasks (n/m + the in_progress item); a stale revision is ignored;
  //    the whole card is null while every section is empty.
  const s = setup();
  openChatWith(s);
  assert.equal(strip(s), null, 'an idle session shows no strip');
  ev(s, 'todo.updated', {
    todos: [
      { id: '1', content: 'alpha', status: 'completed' },
      { id: '2', content: 'beta', status: 'completed' },
      { id: '3', content: 'Write the report', status: 'in_progress' },
      { id: '4', content: 'delta', status: 'pending' },
      { id: '5', content: 'epsilon', status: 'pending' },
    ],
    revision: 1,
  });
  let st = strip(s);
  assert.ok(st, 'the strip renders');
  assert.ok(/Tasks 2\/5/.test(st.textContent), `the tasks count shows: ${st.textContent}`);
  assert.ok(st.textContent.includes('Write the report'), 'the in_progress item shows');
  assert.ok(st.textContent.includes('[>]'), 'the server marker rides');
  ev(s, 'todo.updated', {
    todos: [{ id: '9', content: 'stale', status: 'pending' }],
    revision: 0,
  });
  st = strip(s);
  assert.ok(/Tasks 2\/5/.test(st.textContent), 'the stale revision did not clobber');
}
{
  // b) subagent.start adds a row, subagent.progress carries the tool preview, complete flips the
  //    pill to its terminal status.
  const s = setup();
  openChatWith(s);
  ev(s, 'subagent.start', {
    subagent_id: 'sa-1',
    goal: 'investigate the failure',
    status: 'running',
  });
  ev(s, 'subagent.progress', { subagent_id: 'sa-1', tool_preview: 'read src/app.py' });
  ev(s, 'subagent.complete', { subagent_id: 'sa-1', status: 'completed' });
  const st = strip(s);
  assert.ok(st, 'the strip renders');
  assert.ok(st.textContent.includes('investigate the failure'), 'the goal shows');
  assert.ok(st.textContent.includes('read src/app.py'), 'the tool preview shows');
  assert.ok(st.textContent.includes('completed'), 'the terminal pill shows');
}
{
  // c) terminal.close marks the process exited (+ re-reads the list); agent.terminal.output marks
  //    it running again and its chunk text never renders in the strip.
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  pushGw(s, { connected: true });
  s.console2.onMessage({ kind: 'agents', view: 'voiceSession', sessionId: 'sess-1' });
  s.openChat();
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwopen',
    result: { sessionId: 'sess-1', messages: [], live: { processes: [], subagents: [] } },
  });
  s.console2.onMessage({
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'gwact',
    result: {
      processes: [{ session_id: 'p-1', command: 'npm test', status: 'running' }],
      subagents: [],
    },
  });
  let st = strip(s);
  assert.ok(st && st.textContent.includes('npm test'), 'the seeded process row shows');
  ev(s, 'terminal.close', { process_id: 'p-1' });
  st = strip(s);
  assert.ok(st.textContent.includes('exited'), 'terminal.close marks the process exited');
  ev(s, 'agent.terminal.output', { process_id: 'p-1', chunk: 'secret output text' });
  st = strip(s);
  assert.ok(st.textContent.includes('running'), 'agent.terminal.output marks it running again');
  assert.ok(
    !st.textContent.includes('secret output text'),
    'the chunk text stays out of the strip',
  );
}

// --- 11. the 5 s poll backstop rides a turn in flight; message.complete stops it (G6) -----------
{
  const s = setup();
  s.console2.page();
  s.console2.onMessage(PROVIDERS_ANSWER);
  s.console2.onMessage({ kind: 'agents', view: 'voiceSession', sessionId: 'sess-1' });
  s.openChat();
  const area = s.chatPane
    .walk()
    .find((n) => n.tagName === 'TEXTAREA' && n.attributes['aria-label'] === 'Message');
  area.listeners.input({ target: { value: 'hello' } });
  click(s.chatPane.walk().find((n) => n.className === 'hz-send-btn'));
  const poll = () => [...s.timers.values()].find((t) => t.ms === 5000 && t.interval);
  assert.ok(poll(), 'the turn in flight arms the 5 s backstop');
  const before = s.sent.filter((m) => m.method === 'session.activity').length;
  poll().fn(); // one tick, by hand — the turn is still in flight
  assert.equal(
    s.sent.filter((m) => m.method === 'session.activity').length,
    before + 1,
    'the tick re-asks session.activity',
  );
  ev(s, 'message.complete', {});
  assert.ok(!poll(), 'message.complete stops the poll');
}

// --- 12. the + is disabled with the gateway note while the gateway is down (G8 panel half) ------
{
  const s = setup();
  openChatWith(s);
  const plus = () => s.chatPane.walk().find((n) => n.className === 'hz-attach-btn');
  assert.ok(plus(), 'the + button renders');
  assert.ok(plus().attributes.disabled !== undefined, '+ is disabled while the gateway is down');
  assert.match(plus().attributes.title, /Hermes gateway/, 'the note explains why');
  pushGw(s, { connected: true, baseUrl: 'http://127.0.0.1:9121' });
  assert.equal(plus().attributes.disabled, undefined, '+ re-enables once connected');
  assert.equal(plus().attributes.title, 'Attach a file, folder or link');
}

// --- 13. the static WKWebView guard: no window.prompt/confirm/alert, ever -----------------------
{
  // Comments are stripped first — this spec's own prose mentions them; call sites do not exist.
  const src = consoleCode.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  assert.ok(
    !/window\s*\.\s*(prompt|confirm|alert)\s*\(/.test(src),
    'no window.prompt/confirm/alert call sites',
  );
  assert.ok(
    !/(^|[^.\w])(prompt|confirm|alert)\s*\(/.test(src),
    'no bare prompt/confirm/alert calls either',
  );
}

console.log('chatparity-panel.test.mjs: all 13 chat-parity panel cases passed');
