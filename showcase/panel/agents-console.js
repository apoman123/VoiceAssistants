// agents-console.js — the panel's "Agents" page: the Hermes console. This app is the Hermes
// agent's interface, so the page talks to one agent: its status sits on top, the thread sidebar
// and conversation below carry every one of the old Hermes console's use cases: threads with
// search, transcripts, new chat, resume, permission modes, the run-target toggle with the
// phone-exec relay, dictation, read-aloud, a voice-conversation loop, git writes with confirm
// bars, QR pairing and refresh. Every request has a timeout and a Retry: a lost answer becomes
// a typed error state, never an endless "Loading…" (the 2026-12-14 stall). In a plain browser
// preview (no Tauri bridge) it shows a gentle notice instead of data.
window.AgentsConsole = (() => {
  'use strict';

  const TAURI = window.__TAURI__?.core?.invoke;
  const SPEAK_LIMIT = 4000; // the longest reply handed to the speaker in one read-aloud
  const VOICE_TIMEOUT_MS = 30_000; // how long the mic waits for a transcript before giving up
  const REQUEST_TIMEOUT_MS = 25_000; // how long a console view waits for its answer before a typed timeout
  const LOGS_POLL_MS = 5_000; // the logs card's auto-refresh cadence (the dashboard's poll rate)
  const SEARCH_DEBOUNCE_MS = 300; // how long the sidebar search waits for typing to pause
  const USAGE_TICK_MS = 1_000; // usage redraw throttle: mid-turn session.usage ticks land ~1/s
  // The permission-mode vocabulary, mirrored from the sidecar's permission.mjs (same contract):
  // the picker offers them in this order and every git write rides along with the pick.
  const PERM_MODES = [
    {
      value: 'supervised',
      label: 'Supervised',
      hint: 'Approve every code run and every git change.',
    },
    {
      value: 'auto',
      label: 'Auto',
      hint: 'Run sandboxed code automatically; confirm every git change.',
    },
    {
      value: 'full',
      label: 'Full access',
      hint: 'Commit without asking; pushes and pull requests still confirm.',
    },
  ];

  /**
   * Sends one message to the sidekick.
   *
   * Args:
   *   msg: the protocol message ({type, view, …}).
   *   onReject: called with a typed error state when the bridge itself refuses the message.
   */
  const send = (msg, onReject) => {
    if (!TAURI) {
      // Never fail silently: an endless "Loading…" with no clue is worse than a typed error.
      onReject?.({
        code: 'bridge_missing',
        message: 'The app bridge is not available in this window. Close and reopen the panel.',
      });
      return;
    }
    const p = TAURI('sidecar_send', { msg });
    if (p?.catch && onReject)
      p.catch((e) =>
        onReject({
          code: 'bridge_failed',
          message: `The app could not deliver the message: ${e?.message ?? e}`,
        }),
      );
  };

  /**
   * Extracts the ```phone-run fenced blocks from an agent reply — the same contract the phone app's
   * lib/phoneexec.js parses, so both consoles agree on what the agent may hand over.
   */
  const extractPhoneRunBlocks = (text) => {
    if (typeof text !== 'string' || text === '') return [];
    const re = /```phone-run[^\S\n]*\n([\s\S]*?)```/g;
    const blocks = [];
    let m;
    while ((m = re.exec(text)) !== null) {
      const code = m[1].trim();
      if (code !== '') blocks.push(code);
    }
    return blocks;
  };

  /** Makes an element: text/class/listeners go through props, everything else is an attribute. */
  const el = (tag, props = {}, ...children) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'text') n.textContent = v;
      else if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2).toLowerCase(), v);
      else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) if (c) n.append(c);
    return n;
  };

  // ----- state -----
  const cache = new Map(); // key -> { loading, fetched, error, data, msg }
  let provider = 'hermes'; // the active provider the page talks to
  let profile = ''; // hermes' profile filter ('' = every profile / the CLI's active one)
  let newChatProfile = ''; // profile picked for a new hermes chat ('' = the CLI's active one)
  let confirmDeleteId = null; // the session id whose delete is waiting on the inline confirm
  let thread = null; // the open conversation: null (welcome) | 'new' | 'local' | a session id
  let localConv = []; // a single-shot provider's conversation (no session id to fold into)
  let lan = null; // last lan_control result
  let permMode = 'auto'; // the permission-mode pick; git writes ride along with it
  let execMode = 'desktop'; // run target chosen in the composer: 'desktop' | 'phone'
  let voiceMode = false; // the voice-conversation loop: reply spoken, mic re-armed
  let threadQuery = ''; // the sidebar search text
  let draft = ''; // the composer's half-typed message, kept across re-renders
  let attachOpen = false; // the composer's + menu is open
  let linkOpen = false; // the + menu's inline "add link" field is open
  let linkDraft = ''; // the half-typed link URL
  let attachments = []; // staged for the next message: [{kind, path?, url?, name?}]
  let voice = { listening: false, error: null }; // dictation state of the composer's mic
  let voiceTimer = null; // the mic's give-up timer
  let composerSubmit = null; // the open composer's submit, for the voice loop's auto-send
  // The workspace card: the commit message being typed, a pending confirmation, the last note
  // and error, and whether the review diff is open.
  let git = { message: '', confirm: null, note: '', error: null, diffOpen: false };
  // Chat send state: the in-flight flag, the last error, the message being sent (folded into the
  // transcript when the reply lands), the reply streaming in live, the phone-run note and the
  // read-aloud note.
  let chat = {
    sending: false,
    error: null,
    pendingText: '',
    streaming: '',
    execNote: '',
    speakNote: '',
  };
  // The logs card: the gateway log tail's filters, the last answer and the auto-refresh timer.
  // data is the last {file, lines} result; timer is the 5 s poll's interval id; stickBottom is
  // the scroll-follow flag (the reader sits at the bottom, so new lines should scroll into view).
  let logs = {
    file: 'agent',
    level: 'ALL',
    component: 'all',
    lines: 100,
    auto: false,
    data: null,
    error: null,
    loading: false,
    timer: null,
    stickBottom: true,
  };
  // The logs scroll container captured on render (the streamNode pattern) so the pane can stick
  // it back to the bottom after a redraw without a layout pass.
  let logsNode = null;
  // The gateway sessions/usage cluster: the debounced server search and the echo correlation of
  // every in-flight gateway ask, the open session's live usage figures (chat-head chip + full
  // card), the usage card's window pick and plan bars, and the captured chip node so a mid-turn
  // usage tick can update its text without a pane rebuild (the streamNode lesson).
  let gwSearchTimer = null; // the 300 ms debounce timer of the sidebar search
  let gwSearchAsk = null; // {key, q} of the in-flight sessions.search
  let gwSearchPending = null; // a newer query typed while a search was in flight
  let gwListAsk = null; // {key} of the in-flight sessions.list
  let gwOpenAsk = null; // {key, sessionId} of the in-flight session.open
  let gwSessAsk = null; // {key, sessionId} of the in-flight session.transcript
  let gwUsageOvAsk = null; // {key} of the in-flight usage.overview
  let gwUsage = null; // chip figures for the open session: {total?, ctx?, cache?} | null
  let gwUsageCard = null; // last session.usage result (normalized) for the open session
  let gwUsageCardError = null; // typed error of the last session.usage ask
  let gwUsageCardLoading = false;
  let gwUsageCardTimer = null; // the give-up timer of the session.usage ask
  let gwUsageCardAsk = null; // {sessionId} of the in-flight session.usage ask
  let gwUsageBars = null; // usage.bars result | null
  let gwUsageBarsLoading = false;
  let gwUsageBarsTimer = null; // the give-up timer of the usage.bars ask
  let usageDays = 30; // the usage card's window pick
  let usageChipNode = null; // the chip button, captured on render for in-place ticks
  let gwUsageRenderedAt = 0; // timestamp of the last usage-driven pane rebuild (throttle)
  // ----- the session store's hygiene cluster (the sidebar's store group) -----
  // The stats read rides the ordinary ensure() machinery under STORE_HYGIENE_KEY (the held
  // pick-move rule lives on the entry); the three asks — delete empty, prune preview, prune run
  // — are one-shot actions on their own slot with explicit give-up timers.
  const STORE_HYGIENE_KEY = 'storeHygiene';
  const GWSTORE_READ_TIMEOUT_MS = 25_000; // deleteEmpty + prunePreview give-up tier
  const GWSTORE_PRUNE_TIMEOUT_MS = 30_000; // real prune (sidecar waits 15 s) + forced re-read on lapse
  const GWSTORE_CONFIRM_DISARM_MS = 4_000; // the armed confirm goes back after 4 s alone (armed() precedent)
  const GWSTORE_ECHO = { del: 'gwstore.del', pprev: 'gwstore.pprev', prune: 'gwstore.prune' };
  let gwStoreAsk = null; // {kind:'del'|'pprev'|'prune', timer, profile} — one ask in flight
  let storeConfirm = null; // 'delEmpty' | 'pruneRun' | null — the in-place two-step confirm
  let storeConfirmTimer = null; // the armed confirm's 4 s disarm timer
  let storeNote = null; // the last cleanup's success note ('Deleted…' / 'Pruned…')
  let storeDelError = null; // typed error of the last delete-empty ask
  let pruneUI = null; // {open, days, preview, previewLoading, previewError, runLoading, runError}

  // ----- REST row mapping (the gateway composites' shapes → the shapes this file renders) ----
  /** Token count in the sidebar's compact words (the panel.js tokens() formatter, localized):
   *  millions get an M tier, so a heavy session reads "499.4M", never "499414.2k". */
  const tokens = (n) => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
  };

  /** An epoch-seconds timestamp (REST rows' last_active) as the CLI's relative words. */
  const relTime = (epochSeconds) => {
    const secs = Math.max(0, Math.round(Date.now() / 1000 - Number(epochSeconds)));
    if (!Number.isFinite(secs)) return '';
    if (secs < 60) return 'just now';
    const mins = Math.round(secs / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.round(hours / 24);
    if (days < 7) return `${days}d ago`;
    return new Date(Number(epochSeconds) * 1000).toISOString().slice(0, 10);
  };

  /**
   * Maps a REST session row (richRow: sessions-table columns plus preview/tokens/last_active)
   * onto the sidebar's row shape {id, title, lastActive, profile} plus the new tokens/preview.
   * The CLI rows keep their human lastActive string; REST rows carry epoch seconds.
   */
  const restSessionRow = (r) => {
    const input = typeof r.input_tokens === 'number' ? r.input_tokens : null;
    const output = typeof r.output_tokens === 'number' ? r.output_tokens : null;
    return {
      id: String(r.id ?? r.session_id ?? ''),
      title: typeof r.title === 'string' ? r.title : '',
      lastActive:
        r.last_active != null && Number.isFinite(Number(r.last_active))
          ? relTime(r.last_active)
          : typeof r.lastActive === 'string'
            ? r.lastActive
            : '',
      profile: typeof r.profile === 'string' && r.profile ? r.profile : null,
      tokens: input != null || output != null ? (input ?? 0) + (output ?? 0) : null,
      preview: typeof r.preview === 'string' ? r.preview : '',
    };
  };

  /**
   * Maps REST transcript messages onto the transcript's {role, text} bubbles. Rows the display
   * projection hid (display_kind 'hidden' — scaffold notices, unrecoverable compaction
   * summaries) are dropped, exactly as the gateway's own history projection drops them; a
   * display_content projection (steer text, withheld prompts) wins over the raw content.
   */
  const restMessages = (messages) => {
    const textOf = (m) => {
      if (typeof m.display_content === 'string' && m.display_content) return m.display_content;
      const c = m.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c))
        return c.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).join('');
      return '';
    };
    return (Array.isArray(messages) ? messages : [])
      .filter((m) => m && m.display_kind !== 'hidden')
      .map((m) => ({
        role: typeof m.role === 'string' ? m.role : 'assistant',
        text: textOf(m),
        at: m.timestamp ?? null,
      }));
  };

  /** The cache entry for a view key, created on first use. */
  const entry = (key) => {
    if (!cache.has(key))
      cache.set(key, { loading: false, fetched: false, error: null, data: null, msg: null });
    return cache.get(key);
  };

  /**
   * How long a thread list or an open transcript stays cached before the next render re-asks for
   * it, so sessions deleted or created outside the pane show up without a manual Refresh. The old
   * answer stays on screen while the new one is in flight (frame keeps data during a reload).
   */
  const AUTO_REFRESH_MS = 20_000;
  /** Flag a stale, idle entry for re-fetch; its data remains visible until the new answer lands. */
  const refreshIfStale = (key) => {
    const e = cache.get(key);
    if (e?.fetched && !e.loading && Date.now() - (e.ts ?? 0) > AUTO_REFRESH_MS) e.fetched = false;
  };

  /** The capabilities the cached providers answer declare for a provider id. */
  const capabilitiesOf = (id) =>
    cache.get('providers')?.data?.providers?.find((p) => p.id === id)?.capabilities ?? null;

  /** The provider descriptor for the active pick, from the cached detection answer. */
  const activeProvider = () =>
    cache.get('providers')?.data?.providers?.find((p) => p.id === provider) ?? null;

  /** The cache key a console response belongs to (view + the echoed request fields). */
  const keyOf = (m) => {
    const echo = m.echo ?? {};
    const who = echo.provider ?? provider;
    switch (m.view) {
      case 'sessions':
        return `sessions:${who}:${echo.profile ?? ''}`;
      case 'session':
        return `session:${who}:${echo.sessionId}`;
      case 'artifacts':
        return `artifacts:${who}`;
      case 'status':
        return `status:${who}`;
      default:
        return m.view;
    }
  };

  /** Marks one cache entry failed and redraws (the timeout's and the bridge's typed answer). */
  const failEntry = (key, error) => {
    const e = cache.get(key);
    if (!e) return;
    e.loading = false;
    e.error = error;
    renderPane();
  };

  /**
   * Asks the sidekick for a view once (loading or cached answers are not repeated).
   *
   * The request message is kept on the entry so Retry can re-send the exact same ask; a request
   * that neither answers nor fails within REQUEST_TIMEOUT_MS becomes a console_timeout error
   * state — the pane can never sit on "Loading…" forever.
   */
  const ensure = (key, msg) => {
    const e = entry(key);
    if (e.loading || e.fetched) return;
    e.fetched = true;
    e.ts = Date.now();
    e.loading = true;
    e.error = null;
    // The sidecar routes console traffic on m.type, but every caller passes a bare {view:...} —
    // stamp the type here, and on the stored request, so both the first send and a Retry are
    // routable. Without it the message falls through the sidecar's dispatch entirely and the pane
    // hangs on "Loading…" until the 25 s timeout.
    const req = { type: 'agent_console', ...msg };
    e.msg = req;
    const timer = setTimeout(() => {
      const cur = cache.get(key);
      if (cur && cur.loading && !cur.data && cur.msg === req)
        failEntry(key, {
          code: 'console_timeout',
          message: `The console did not answer "${msg.view}" within ${Math.round(REQUEST_TIMEOUT_MS / 1000)} s.`,
        });
    }, REQUEST_TIMEOUT_MS);
    e.timer = timer;
    send(req, (error) => {
      clearTimeout(timer);
      failEntry(key, error);
    });
  };

  /** Re-sends one entry's exact request (the Retry button on a typed error state). */
  const retry = (key) => {
    const e = cache.get(key);
    if (!e?.msg) return;
    clearTimeout(e.timer);
    e.fetched = false;
    e.loading = false;
    e.error = null;
    ensure(key, e.msg);
    renderPane();
  };

  /** Drops every cached answer and resets the open conversation so the next pass starts fresh. */
  const refresh = () => {
    for (const e of cache.values()) clearTimeout(e.timer);
    cache.clear();
    thread = null;
    localConv = [];
    git = { message: '', confirm: null, note: '', error: null, diffOpen: false };
    voice = { listening: false, error: null };
    if (voiceTimer) {
      clearTimeout(voiceTimer);
      voiceTimer = null;
    }
    // The gateway cluster rides along: no usage figure, ask or give-up timer survives, and the
    // open thread's live strip state (activity, tasks, poll backstop) goes with it.
    clearGwUsage();
    clearGatewayLive();
    if (gwSearchTimer) {
      clearTimeout(gwSearchTimer);
      gwSearchTimer = null;
    }
    if (gwUsageBarsTimer) {
      clearTimeout(gwUsageBarsTimer);
      gwUsageBarsTimer = null;
    }
    gwUsageBars = null;
    gwUsageBarsLoading = false;
    // The store hygiene cluster rides along too: no cleanup ask, armed confirm, note or open
    // prune panel survives — the next render re-reads the store from scratch.
    if (gwStoreAsk?.timer) clearTimeout(gwStoreAsk.timer);
    gwStoreAsk = null;
    clearStoreConfirmTimer();
    storeConfirm = null;
    storeNote = null;
    storeDelError = null;
    pruneUI = null;
    renderPane();
  };

  // ----- collapsible cards keep their open state across pane rebuilds -----
  // Every data tick (the mid-turn usage ticks, the 5 s activity and logs polls, the 20 s
  // auto-refresh) rebuilds the pane, and a freshly built <details> card defaults to closed —
  // the card the reader just opened snapped shut again on the next tick. The set remembers
  // which cards (by their summary text) the reader had open; page()/chatPage() capture the
  // live tree before rebuilding and re-open the remembered cards in the tree they return.
  const openCards = new Set();

  /** Records which details.hz-card cards of a live tree are open (before a rebuild wipes it). */
  const captureOpenCards = (root) => {
    if (!root?.querySelectorAll) return; // a fake-DOM root without the query API skips capture
    for (const d of root.querySelectorAll('details.hz-card')) {
      const key = d.querySelector('summary')?.textContent ?? '';
      if (!key) continue;
      if (d.open) openCards.add(key);
      else openCards.delete(key);
    }
  };

  /** Re-opens the remembered cards inside freshly built (detached) nodes. */
  const restoreOpenCards = (nodes) => {
    for (const n of nodes) {
      if (!n?.querySelectorAll) continue;
      for (const d of n.querySelectorAll('details.hz-card')) {
        const key = d.querySelector('summary')?.textContent ?? '';
        if (key && openCards.has(key)) d.open = true;
      }
    }
    return nodes;
  };

  // ----- the pane's scroll positions survive the rebuilds -----
  // Every data tick replaces the pane's children, and fresh trees start at the
  // top — a reader scrolling the thread list or the pane got thrown back up
  // every ~20 s, which also made a button near the fold look half-cut (the
  // reader could never stay scrolled down to reach it). page()/chatPage()
  // remember the live pane's and thread list's scrollTop before the rebuild;
  // the caller inserts the tree synchronously, so the rAF below always runs
  // after the insertion.
  const paneScroll = new Map();

  /** Remembers the live scrollers of a pane before its tree is replaced. */
  const capturePaneScroll = (paneId) => {
    const pane = document.getElementById(paneId);
    if (!pane) return;
    if (typeof pane.scrollTop === 'number') paneScroll.set(paneId, pane.scrollTop);
    if (typeof pane.querySelector === 'function') {
      const threads = pane.querySelector('.hz-threads');
      if (threads && typeof threads.scrollTop === 'number')
        paneScroll.set(`${paneId}|threads`, threads.scrollTop);
    }
  };

  /** Schedules the remembered scroll positions back once the rebuild lands. */
  const restorePaneScroll = (paneId) => {
    const keys = [paneId, `${paneId}|threads`].filter((k) => paneScroll.has(k));
    if (!keys.length) return;
    const saved = new Map(keys.map((k) => [k, paneScroll.get(k)]));
    for (const k of keys) paneScroll.delete(k);
    // The fake-DOM test realm has no rAF; the guard keeps page() callable there.
    if (typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(() => {
      const pane = document.getElementById(paneId);
      if (!pane) return;
      if (saved.has(paneId) && typeof pane.scrollTop === 'number')
        pane.scrollTop = saved.get(paneId);
      if (typeof pane.querySelector === 'function') {
        const threads = pane.querySelector('.hz-threads');
        if (threads && saved.has(`${paneId}|threads`) && typeof threads.scrollTop === 'number')
          threads.scrollTop = saved.get(`${paneId}|threads`);
      }
    });
  };

  /** Redraws the pane directly when it is the visible one (panel re-renders go through page()). */
  const renderPane = () => {
    // Two panes host the console: the Sessions list and the standalone Chat. Redraw whichever
    // one is on screen (the Chat first, since picking a session jumps there).
    const chat = document.getElementById('pane-chat');
    if (chat && !chat.hidden) return chat.replaceChildren(...chatPage());
    const pane = document.getElementById('pane-sessions');
    if (!pane || pane.hidden) return;
    pane.replaceChildren(...page());
    // Stick the logs box to its newest line when the reader is at the bottom (the container was
    // captured during this pass's build, the streamNode pattern).
    if (logs.stickBottom && logsNode) logsNode.scrollTop = logsNode.scrollHeight;
  };

  // ----- small pieces -----
  /** A pill: state words in status colors (ok/green, warn/amber, bad/red, anything else neutral). */
  const pill = (text, tone) =>
    el('span', { class: `hz-pill${tone ? ` hz-pill-${tone}` : ''}`, text });

  /** The loading / error / empty frame around a list's content, with the Retry on any error. */
  const frame = (key, emptyText, content) => {
    const e = cache.get(key);
    if (!e) return el('p', { class: 'hz-note', text: 'Loading…' });
    if (e.loading && !e.data) return el('p', { class: 'hz-note', text: 'Loading…' });
    if (e.error)
      return el(
        'div',
        { class: 'hz-frame-error' },
        el(
          'p',
          { class: 'hz-note hz-note-error' },
          e.error.message ?? 'Something went wrong.',
          e.error.hint ? el('span', { class: 'hz-note-sub', text: ` ${e.error.hint}` }) : null,
          e.error.code === 'hermes_missing'
            ? el('span', { class: 'hz-note-sub', text: ' Install the Hermes agent, then refresh.' })
            : null,
        ),
        el('button', {
          type: 'button',
          class: 'px btn ghost mini',
          text: 'Retry',
          onclick: () => retry(key),
        }),
      );
    if (!e.data) return el('p', { class: 'hz-note', text: emptyText });
    return content(e.data);
  };

  /** A capability-hint card: what the provider does not have, and where to get it. */
  const hintCard = (title, text, hint) =>
    el(
      'details',
      { class: 'hz-card' },
      el('summary', { text: title }),
      el('p', { class: 'hz-note', text }),
      hint ? el('p', { class: 'hz-note-sub', text: hint }) : null,
    );

  // ----- the agent status -----
  /** The status line: the one agent this console talks to, its presence dot and version. */
  const hermesStatus = () => {
    const p = (cache.get('providers')?.data?.providers ?? []).find((x) => x.id === 'hermes');
    if (!p)
      return el(
        'div',
        { class: 'hz-rail' },
        el('p', { class: 'hz-note', text: 'Detecting agents…' }),
      );
    return el(
      'div',
      { class: 'hz-rail', role: 'group', 'aria-label': 'Hermes agent' },
      el(
        'span',
        {
          class: `hz-rail-pill${p.found ? ' hz-rail-on' : ''}`,
          title: p.found ? (p.version ?? p.label) : (p.hint ?? 'Not installed'),
        },
        el('span', { class: `hz-dot${p.found ? ' hz-dot-on' : ''}` }),
        p.label,
        p.found && p.version ? el('span', { class: 'hz-rail-ver', text: p.version }) : null,
        p.found ? null : el('span', { class: 'hz-rail-ver', text: p.hint ?? '' }),
      ),
    );
  };

  // ----- the sidebar: new chat, filters and the thread list -----
  /**
   * The sidebar's profile picker (hermes only; '' keeps every profile's threads merged). Picking a
   * profile also makes it the one new chats use, so the list and the chat share one profile pick.
   */
  const profilePicker = () => {
    if (!capabilitiesOf(provider)?.profiles) return null;
    const names = cache.get('profiles')?.data?.profiles ?? [];
    if (!names.length) return null;
    return el(
      'label',
      { class: 'hz-picker' },
      el('span', { class: 'hz-picker-label', text: 'Profile' }),
      el(
        'select',
        {
          'aria-label': 'Profile',
          onchange: (ev) => {
            profile = ev.target.value;
            if (profile) newChatProfile = profile; // Also the profile new chats use.
            renderPane();
          },
        },
        el('option', { value: '', selected: profile === '' }, 'All profiles'),
        ...names.map((p) =>
          el(
            'option',
            { value: p.name, selected: profile === p.name },
            `${p.current ? '◆ ' : ''}${p.name}`,
          ),
        ),
      ),
    );
  };

  /** One thread row: the title plus its profile and last-activity meta; clicking opens it.
   *  Search hits pass {hit: true, snippet} — the same markup plus the server's snippet line. */
  /** Deletes one session: hides the row at once, then the sidecar removes it and onMessage reconciles. */
  const deleteThread = (s) => {
    confirmDeleteId = null;
    // Optimistic: a hermes delete takes seconds, so drop the row now instead of leaving the user
    // poking a row that is already gone. onMessage keeps it dropped on success, restores it on error.
    dropSessionRow(s.id);
    send({
      type: 'agent_console',
      view: 'sessionDelete',
      sessionId: s.id,
      provider,
      // The row's own profile when the merged list tagged it; otherwise the active profile filter —
      // a single-profile list is untagged and every row in it lives in that filter's store.
      profile: s.profile || profile || undefined,
    });
    renderPane();
  };

  const threadRow = (s, opts = {}) => {
    // Waiting on the confirm: the row becomes "Delete this session? [Delete] [Cancel]".
    if (confirmDeleteId === s.id)
      return el(
        'div',
        { class: 'hz-thread-row hz-thread-confirm' },
        el('span', { class: 'hz-confirm-label', text: 'Delete this session?' }),
        el('button', {
          type: 'button',
          class: 'hz-confirm-yes',
          text: 'Delete',
          onclick: () => deleteThread(s),
        }),
        el('button', {
          type: 'button',
          class: 'hz-confirm-no',
          text: 'Cancel',
          onclick: () => {
            confirmDeleteId = null;
            renderPane();
          },
        }),
      );
    return el(
      'div',
      { class: 'hz-thread-row' },
      el(
        'button',
        {
          type: 'button',
          class: `hz-thread${thread === s.id ? ' hz-thread-on' : ''}${
            opts.hit ? ' hz-search-hit' : ''
          }`,
          ...(s.preview ? { title: s.preview } : {}),
          onclick: () => openThread(s),
        },
        el('span', { class: 'hz-thread-title', text: s.title || String(s.id).slice(0, 14) }),
        ...(opts.snippet ? [el('span', { class: 'hz-search-snippet', text: opts.snippet })] : []),
        el('span', {
          class: 'hz-thread-meta',
          text: [s.profile, s.lastActive].filter(Boolean).join(' · '),
        }),
        ...(s.tokens != null && s.tokens > 0
          ? [el('span', { class: 'hz-thread-tokens', text: `${tokens(s.tokens)} tok` })]
          : []),
      ),
      el('button', {
        type: 'button',
        class: 'hz-thread-del',
        'aria-label': `Delete ${s.title || 'session'}`,
        text: '×',
        onclick: () => {
          confirmDeleteId = s.id;
          renderPane();
        },
      }),
    );
  };

  /** Maps one server search hit onto the row shape threadRow renders: the lineage tip
   *  (session_id) is the id that opens safely, and FTS hits carry no recency of their own —
   *  session_started stands in when last_active is null. */
  const searchHitRow = (h) => {
    const input = typeof h.input_tokens === 'number' ? h.input_tokens : null;
    const output = typeof h.output_tokens === 'number' ? h.output_tokens : null;
    const when = h.last_active ?? h.session_started;
    return threadRow(
      {
        id: String(h.session_id ?? h.id ?? ''),
        title: typeof h.title === 'string' ? h.title : '',
        lastActive: when != null && Number.isFinite(Number(when)) ? relTime(when) : '',
        profile: typeof h.profile === 'string' && h.profile ? h.profile : null,
        tokens: input != null || output != null ? (input ?? 0) + (output ?? 0) : null,
        preview: typeof h.preview === 'string' ? h.preview : '',
      },
      { hit: true, snippet: typeof h.snippet === 'string' && h.snippet ? h.snippet : null },
    );
  };

  /** The sessions list key for the active provider and profile filter. */
  const sessionsKey = () => `sessions:${provider}:${profile}`;

  /** The sidebar: new-chat button, profile filter (hermes), search and the matching threads.
   *  The search is two layers: the instant client-side title/id filter below, and — once typing
   *  pauses with at least two characters — the server's full-text hits, which replace the
   *  filtered list while they answer the current query. */
  const sidebar = () => {
    const all = cache.get(sessionsKey())?.data?.sessions ?? [];
    const raw = threadQuery.trim();
    const q = raw.toLowerCase();
    const visible = q
      ? all.filter(
          (s) =>
            String(s.title ?? '')
              .toLowerCase()
              .includes(q) ||
            String(s.id ?? '')
              .toLowerCase()
              .includes(q),
        )
      : all;
    // The server hits for the exact query on screen; anything else (older query, no answer, a
    // lost search) falls back to the client-filtered list silently.
    const se = cache.get(searchKey());
    const hits =
      provider === 'hermes' && raw.length >= 2 && se?.data && se.data.q === raw
        ? Array.isArray(se.data.results)
          ? se.data.results
          : []
        : null;
    const listErr = cache.get(sessionsKey());
    const rows = (m) =>
      el(
        'div',
        { class: 'hz-threads' },
        ...(m.warnings ?? []).map((w) => el('div', { class: 'hz-warn', text: `Not read: ${w}` })),
        ...(visible.length
          ? visible.map((s) => threadRow(s))
          : [
              el('p', {
                class: 'hz-note',
                text: q ? 'No threads match the search.' : 'Send your first message below.',
              }),
            ]),
      );
    let listBody;
    if (hits) {
      listBody = el(
        'div',
        { class: 'hz-threads' },
        ...(hits.length
          ? hits.map(searchHitRow)
          : [el('p', { class: 'hz-note', text: 'No threads match the search.' })]),
      );
    } else if (listErr?.error && listErr?.data) {
      // A corrupt/busy store answers with the server's text while the rows already on screen
      // stay (the gateway's own "list was not cleared" contract).
      listBody = el(
        'div',
        {},
        el(
          'div',
          { class: 'hz-frame-error' },
          el('p', {
            class: 'hz-note hz-note-error',
            text: listErr.error.message ?? 'The list could not be read.',
          }),
          el('button', {
            type: 'button',
            class: 'px btn ghost mini',
            text: 'Retry',
            onclick: () => retry(sessionsKey()),
          }),
        ),
        rows(listErr.data),
      );
    } else {
      listBody = frame(sessionsKey(), 'No sessions found.', rows);
    }
    return el(
      'nav',
      { class: 'hz-side', 'aria-label': 'Threads' },
      el(
        'button',
        {
          type: 'button',
          class: 'hz-new-btn',
          onclick: () => {
            thread = 'new';
            localConv = [];
            chat.error = null;
            clearGwUsage();
            clearGatewayLive(); // the old session's strip must not ride into the new chat (A6)
            renderPane();
            window.__jarvisTab?.('chat');
          },
        },
        '+ New chat',
      ),
      profilePicker(),
      el('input', {
        class: 'hz-search',
        type: 'search',
        placeholder: 'Search threads…',
        'aria-label': 'Search threads',
        value: threadQuery,
        oninput: (ev) => {
          threadQuery = ev.target.value;
          renderPane();
          scheduleGatewaySearch();
          // The list was just rebuilt: put the caret back where the user left it.
          const again = document.querySelector('#pane-sessions .hz-search');
          if (again) {
            again.focus();
            again.setSelectionRange(again.value.length, again.value.length);
          }
        },
      }),
      listBody,
      storeHygieneGroup(),
    );
  };

  // ----- the session store's hygiene: stats, delete-empty and the dry-run-first prune -------
  // The sidebar's store group reads {stats, empty} through the ordinary ensure() machinery and
  // runs the two cleanups behind in-place two-step confirms (the threadConfirm pattern). The
  // prune is dry-run-first: nothing is removed until a Preview has matched the window AND the
  // armed confirm says go — and the run re-sends the PREVIEWED window, never a since-edited
  // input. Every ask has a give-up timer; a lapsed ask (store_timeout / store_prune_timeout) or
  // a not_found has an UNKNOWN outcome — the write may have landed — so the pane forces the
  // stats re-read + the list invalidation and converges on the server's truth either way (the
  // op-timeout rule, panel.js:3365-3369 precedent). WKWebView-safe: inline DOM only, never
  // window.confirm/alert.

  /** Clears the armed confirm's 4 s disarm timer. */
  const clearStoreConfirmTimer = () => {
    if (storeConfirmTimer) {
      clearTimeout(storeConfirmTimer);
      storeConfirmTimer = null;
    }
  };

  /** The stats read: rides the ensure() machinery under STORE_HYGIENE_KEY (the free 25 s timeout
   *  tier, the AUTO_REFRESH staleness, the loading/error cache states). The pick the figures were
   *  read for is stamped on the entry; a render whose pick moved drops the held answer — it
   *  belongs to another profile's store — along with the notes, errors and open prune panel, and
   *  re-reads (the pick-move rule, panel.js:4216 precedent). An answer already in flight is left
   *  to land: its fold re-renders, and THIS render's move check fires against the fresh answer. */
  const ensureStoreHygiene = () => {
    const key = STORE_HYGIENE_KEY;
    const e = entry(key);
    const held = profile || undefined;
    if (e.loading) return;
    if (e.fetched && e.held !== held) {
      // The pick moved: everything held describes another profile's store.
      e.fetched = false;
      e.error = null;
      e.data = null;
      if (e.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      storeConfirm = null;
      clearStoreConfirmTimer();
      storeNote = null;
      storeDelError = null;
      pruneUI = null;
    } else {
      refreshIfStale(key);
      if (e.fetched) return; // this pick's read is fresh (stale marks fetched=false → re-read)
    }
    e.held = held;
    ensure(key, {
      type: 'hermes_gateway',
      view: 'sessions.hygiene',
      method: 'sessions.hygiene',
      params: { profile: held },
      echo: 'gwstore.stats',
    });
  };

  /** Forces the stats re-read (after a cleanup landed, or an unknown-outcome lapse): reset the
   *  entry and re-ask for the current pick — the refreshUsageOverview force precedent. With
   *  `dropData` (a cleanup LANDED: the held figures are definitively stale — showing them beside
   *  the success note would contradict it) the numbers go and the group reads "Reading…"; on an
   *  UNKNOWN outcome they STAY (the frame keeps-data-during-reload rule) so the typed error and
   *  the open prune panel do not vanish mid-flight. */
  const forceStoreHygieneReRead = (dropData = false) => {
    const e = entry(STORE_HYGIENE_KEY);
    e.fetched = false;
    e.loading = false;
    e.error = null;
    if (dropData) e.data = null;
    if (e.timer) {
      clearTimeout(e.timer);
      e.timer = null;
    }
    ensureStoreHygiene();
  };

  /** Arms one of the two destructive confirms; pressed again it goes, left alone for 4 s it goes
   *  back (the armed() pattern, panel.js:205-210). */
  const armStoreConfirm = (which) => {
    storeConfirm = which;
    clearStoreConfirmTimer();
    storeConfirmTimer = setTimeout(() => {
      if (storeConfirm === which) {
        storeConfirm = null;
        storeConfirmTimer = null;
        renderPane();
      }
    }, GWSTORE_CONFIRM_DISARM_MS);
    renderPane();
  };

  /** The prune window as it goes on the wire: whole days ≥ 1, else null. The sidecar refuses
   *  anything else with a zero-fetch bad_request — the panel refuses it locally first, so the
   *  user sees the same typed error without the round-trip. */
  const storePruneDays = () => {
    const n = Number(pruneUI?.days);
    return Number.isInteger(n) && n >= 1 ? n : null;
  };

  /** Folds one cleanup ask's answer into the slot state. `days` is the window the ask was ABOUT
   *  (it rides on the ask, so a preview still records its own window even if the input was edited
   *  or the panel reopened while it was in flight). The op-timeout rule: a lapsed ask
   *  (store_timeout / store_prune_timeout) or a not_found has an UNKNOWN outcome — the typed
   *  error shows AND the store re-reads + the list invalidates, so the pane converges on the
   *  server's truth whether the write landed or not. A refused write (the 400 naming rule, a
   *  corrupt store) is known-failed: the server's detail rides to the error line verbatim and
   *  nothing re-reads. */
  const foldStoreAsk = (kind, m, days = null) => {
    const err = m.error ?? null;
    if (kind === 'del') {
      storeDelError = err;
      if (!err) {
        const deleted = Number(m.result?.deleted) || 0;
        storeNote = `Deleted ${deleted} empty session${deleted === 1 ? '' : 's'}.`;
        storeConfirm = null;
        clearStoreConfirmTimer();
      }
    } else if (kind === 'pprev') {
      if (pruneUI) {
        pruneUI.previewLoading = false;
        pruneUI.previewError = err;
        if (err) pruneUI.preview = null;
        else {
          const r = m.result ?? {};
          const when = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
          pruneUI.preview = {
            matched: Number(r.matched) || 0,
            skippedOpen: Number(r.skipped_open) || 0,
            oldest: when(r.oldest_last_active),
            newest: when(r.newest_last_active),
            sessions: Array.isArray(r.sessions) ? r.sessions : [],
            days,
          };
        }
      }
    } else {
      if (pruneUI) {
        pruneUI.runLoading = false;
        pruneUI.runError = err;
      }
      if (!err) {
        const r = m.result ?? {};
        const removed = Number(r.removed) || 0;
        const skipped = Number(r.skipped_open) || 0;
        storeNote = `Pruned ${removed} session${removed === 1 ? '' : 's'} — ${skipped} open skipped.`;
        storeConfirm = null;
        clearStoreConfirmTimer();
        pruneUI = null; // the run is done: collapse the panel, the re-reads carry the truth
      }
    }
    const unknown =
      err &&
      (err.code === 'store_timeout' ||
        err.code === 'store_prune_timeout' ||
        err.code === 'not_found' ||
        err.code === 'rest_not_found');
    if (unknown || (!err && kind !== 'pprev')) {
      // A cleanup landed, or its outcome is unknown: the list and the stats are stale either way.
      // A LANDED cleanup drops the held figures (they are definitively wrong now — showing them
      // beside the success note would contradict it); an UNKNOWN outcome keeps them (the frame
      // keeps-data-during-reload rule) so the typed error and any open panel stay on screen.
      invalidateSessions();
      forceStoreHygieneReRead(!err);
    }
    renderPane();
  };

  /** Sends one of the three cleanup asks (delete empty, prune preview, prune run) on the
   *  dedicated slot: one ask in flight, an explicit give-up timer (the gwUsageCard pattern —
   *  the sidecar waits 10-15 s, so the panel outlasts it before calling the outcome unknown).
   *  `days` rides on the ask so the fold can record the window the answer is ABOUT — never the
   *  input's state at answer time, which may have been edited (or the panel reopened) meanwhile. */
  const sendStoreAsk = (kind, method, params, timeoutMs, days = null) => {
    if (gwStoreAsk) return; // one ask in flight
    const ask = { kind, timer: null, profile: profile || undefined, days };
    gwStoreAsk = ask;
    // The pick can move while an ask is in flight: a lapse or bridge refusal for the OLD pick
    // must not fold into the new pick's UI — the pick-move re-read carries that store's truth.
    const stalePick = () => ask.profile !== (profile || undefined);
    ask.timer = setTimeout(() => {
      if (gwStoreAsk !== ask) return;
      gwStoreAsk = null;
      if (stalePick()) {
        renderPane();
        return;
      }
      foldStoreAsk(
        kind,
        {
          error: {
            code: kind === 'prune' ? 'store_prune_timeout' : 'store_timeout',
            message: `The gateway did not answer "${method}" within ${Math.round(
              timeoutMs / 1000,
            )} s.`,
          },
        },
        ask.days,
      );
    }, timeoutMs);
    send(
      { type: 'hermes_gateway', view: method, method, params, echo: GWSTORE_ECHO[kind] },
      (error) => {
        if (gwStoreAsk !== ask) return; // the ask already lapsed — its error and re-read went out
        clearTimeout(ask.timer);
        gwStoreAsk = null;
        if (stalePick()) {
          renderPane();
          return;
        }
        foldStoreAsk(kind, { error }, ask.days);
      },
    );
  };

  /** Delete empty: the armed confirm's second press. No local profile refusal — on a
   *  multiplexed backend the server's naming-rule 400 is the honest answer and rides back. */
  const sendStoreDeleteEmpty = () => {
    if (gwStoreAsk) return;
    storeConfirm = null;
    clearStoreConfirmTimer();
    storeNote = null;
    storeDelError = null;
    sendStoreAsk(
      'del',
      'sessions.deleteEmpty',
      { profile: profile || undefined },
      GWSTORE_READ_TIMEOUT_MS,
    );
    renderPane();
  };

  /** The prune's dry-run preview: validates the window locally (zero fetches on junk — the same
   *  rule the sidecar enforces), then asks with the validated window. The run re-sends THIS
   *  window (it rides on the preview record), never a since-edited input. */
  const sendStorePrunePreview = () => {
    if (gwStoreAsk || !pruneUI) return;
    const days = storePruneDays();
    if (days == null) {
      pruneUI.previewError = {
        code: 'bad_request',
        message: 'that must be a whole number of days, 1 or more',
      };
      pruneUI.preview = null;
      renderPane();
      return;
    }
    pruneUI.previewError = null;
    pruneUI.preview = null;
    pruneUI.previewLoading = true;
    sendStoreAsk(
      'pprev',
      'sessions.prunePreview',
      { older_days: days, profile: profile || undefined },
      GWSTORE_READ_TIMEOUT_MS,
      days,
    );
    renderPane();
  };

  /** The real prune: only reachable through the armed confirm, only on the previewed window. */
  const sendStorePruneRun = () => {
    if (gwStoreAsk || !pruneUI?.preview) return;
    const days = pruneUI.preview.days;
    if (days == null) return;
    storeConfirm = null;
    clearStoreConfirmTimer();
    storeNote = null;
    pruneUI.runError = null;
    pruneUI.runLoading = true;
    sendStoreAsk(
      'prune',
      'sessions.prune',
      { older_days: days, profile: profile || undefined },
      GWSTORE_PRUNE_TIMEOUT_MS,
      days,
    );
    renderPane();
  };

  /** The sidebar's store group: the stats line, the delete-empty two-step and the dry-run-first
   *  prune. Renders ONLY while the gateway can serve the sessions cluster — honest degradation:
   *  the CLI path has no equivalent ask, so the group is absent there. */
  const storeHygieneGroup = () => {
    if (!gatewaySessionsReady()) return null;
    ensureStoreHygiene();
    const e = cache.get(STORE_HYGIENE_KEY);
    const st = e?.data?.stats ?? null;
    const emptyCount = Number(e?.data?.empty?.count) || 0;
    const errored = Boolean(e?.error);
    const kids = [el('p', { class: 'hz-store-head', text: 'Session store' })];
    if (profile === '')
      kids.push(
        el('p', {
          class: 'hz-note hz-note-sub',
          text: "These clean one profile's store — pick a profile above if the gateway serves several.",
        }),
      );
    if (errored)
      kids.push(
        el(
          'div',
          { class: 'hz-frame-error' },
          el('p', {
            class: 'hz-note hz-note-error',
            text: e.error.message ?? 'The session store could not be read.',
          }),
          el('button', {
            type: 'button',
            class: 'px btn ghost mini',
            'data-k': 'store-retry',
            text: 'Retry',
            onclick: () => retry(STORE_HYGIENE_KEY),
          }),
        ),
      );
    else if (e?.loading && !e?.data)
      kids.push(el('p', { class: 'hz-note', text: 'Reading the session store…' }));
    else if (st) {
      const total = Number(st.total) || 0;
      const messages = Number(st.messages) || 0;
      const archived = Number(st.archived) || 0;
      let line = `${total} sessions · ${messages} messages · ${emptyCount} empty`;
      if (archived > 0) line += ` · ${archived} archived`;
      kids.push(el('p', { class: 'hz-note', 'data-k': 'store-stats', text: line }));
    }
    if (storeNote) kids.push(el('p', { class: 'hz-note', text: storeNote }));
    const live = Boolean(st) && !errored; // the cleanups need figures to act on
    if (live && emptyCount > 0) {
      const armed = storeConfirm === 'delEmpty';
      kids.push(
        el(
          'div',
          { class: 'hz-store-row' },
          el('button', {
            type: 'button',
            class: armed ? 'hz-confirm-yes' : 'px btn ghost mini',
            'data-k': armed ? 'store-del-empty-yes' : 'store-del-empty',
            text: armed ? `Confirm delete ${emptyCount} empty?` : 'Delete empty',
            disabled: gwStoreAsk ? true : undefined,
            onclick: armed ? sendStoreDeleteEmpty : () => armStoreConfirm('delEmpty'),
          }),
        ),
      );
      // The what-happens explainer rides under the row (armed or not) — the dashboard pairs the
      // destructive button with its own summary (en.ts:200-204 wording).
      kids.push(
        el('p', {
          class: 'hz-note hz-note-sub',
          text: `Removes the ${emptyCount} session${
            emptyCount === 1 ? '' : 's'
          } with no messages. Active and archived sessions are skipped. This cannot be undone.`,
        }),
      );
      // The delete's own typed error (the 400 naming rule rides here verbatim): known-failed
      // leaves the figures held, so this row is always reachable while the count stands.
      if (storeDelError)
        kids.push(
          el('p', {
            class: 'hz-note hz-note-error',
            text: storeDelError.message ?? 'The delete failed.',
          }),
        );
    }
    if (live) {
      const open = Boolean(pruneUI?.open);
      kids.push(
        el('button', {
          type: 'button',
          class: 'px btn ghost mini',
          'data-k': 'store-prune-toggle',
          'aria-expanded': open ? 'true' : 'false',
          text: 'Prune old sessions…',
          onclick: () => {
            pruneUI = open
              ? null
              : {
                  open: true,
                  days: '90',
                  preview: null,
                  previewLoading: false,
                  previewError: null,
                  runLoading: false,
                  runError: null,
                };
            renderPane();
          },
        }),
      );
      if (open) {
        kids.push(
          el(
            'div',
            { class: 'hz-store-row' },
            el(
              'label',
              { class: 'hz-store-days-label' },
              'Older than',
              el('input', {
                class: 'hz-store-days',
                type: 'number',
                min: '1',
                step: '1',
                'data-k': 'store-prune-days',
                'aria-label': 'Older than (days)',
                value: pruneUI.days,
                oninput: (ev) => {
                  pruneUI.days = ev.target.value; // the draft lives here; Preview validates it
                },
              }),
              'days',
            ),
            el('button', {
              type: 'button',
              class: 'px btn ghost mini',
              'data-k': 'store-prune-preview',
              text: 'Preview',
              disabled: pruneUI.previewLoading || Boolean(gwStoreAsk) ? true : undefined,
              onclick: sendStorePrunePreview,
            }),
          ),
        );
        if (pruneUI.previewLoading)
          kids.push(el('p', { class: 'hz-note', text: 'Checking the window…' }));
        if (pruneUI.previewError)
          // Spec: preview errors render INLINE WITH Retry — the same frame-error shape the
          // stats read uses; Retry re-runs the preview (validating the days draft again).
          kids.push(
            el(
              'div',
              { class: 'hz-frame-error' },
              el('p', {
                class: 'hz-note hz-note-error',
                text: pruneUI.previewError.message ?? 'The preview failed.',
              }),
              el('button', {
                type: 'button',
                class: 'px btn ghost mini',
                text: 'Retry',
                disabled: gwStoreAsk ? true : undefined,
                onclick: sendStorePrunePreview,
              }),
            ),
          );
        const pv = pruneUI.preview;
        if (pv) {
          const when = (t) => (t == null ? '—' : relTime(t));
          kids.push(
            el(
              'div',
              { class: 'hz-store-preview' },
              el('p', {
                class: 'hz-note',
                text: `${pv.matched} sessions older than ${pv.days} days would be removed · ${pv.skippedOpen} open skipped · oldest ${when(
                  pv.oldest,
                )} · newest ${when(pv.newest)}`,
              }),
              ...pv.sessions.slice(0, 5).map((s) =>
                el('span', {
                  class: 'hz-store-sample',
                  dir: 'auto',
                  text:
                    (typeof s?.title === 'string' && s.title) || String(s?.id ?? '').slice(0, 14),
                }),
              ),
              pv.matched > 5
                ? el('p', { class: 'hz-note hz-note-sub', text: `…and ${pv.matched - 5} more` })
                : null,
            ),
          );
          if (pv.matched > 0) {
            const armed = storeConfirm === 'pruneRun';
            kids.push(
              el(
                'div',
                { class: 'hz-store-row' },
                el('button', {
                  type: 'button',
                  class: armed ? 'hz-confirm-yes' : 'px btn ghost mini',
                  'data-k': armed ? 'store-prune-run-yes' : 'store-prune-run',
                  text: armed
                    ? `Confirm remove ${pv.matched} sessions?`
                    : `Remove ${pv.matched} sessions`,
                  disabled: gwStoreAsk ? true : undefined,
                  onclick: armed ? sendStorePruneRun : () => armStoreConfirm('pruneRun'),
                }),
              ),
            );
            // The explainer rides under the run row like the delete-empty one — what pruning
            // really does, spelled out before the armed confirm.
            kids.push(
              el('p', {
                class: 'hz-note hz-note-sub',
                text: 'Only ended sessions are pruned; open ones are skipped. This cannot be undone.',
              }),
            );
            if (pruneUI.runLoading) kids.push(el('p', { class: 'hz-note', text: 'Pruning…' }));
            if (pruneUI.runError)
              kids.push(
                el('p', {
                  class: 'hz-note hz-note-error',
                  text: pruneUI.runError.message ?? 'The prune failed.',
                }),
              );
          }
        }
      }
    }
    return el('div', { class: 'hz-store' }, ...kids);
  };

  // ----- the middle column: the open conversation and its composer -----
  // ----- markdown rendering -----
  // Agent replies are markdown. The transcript shows them rendered — headings, lists,
  // fenced code, bold/italic, links — instead of one wall of raw text. Every node is
  // built with el (never innerHTML): a reply is data to display, not markup to inject.

  /**
   * Renders inline markdown — code spans, bold, italic, strikethrough, links and hard
   * line breaks — into a flat list of nodes. Plain runs come back as strings for el to
   * append as text nodes.
   *
   * Args:
   *   src: the raw inline text;
   * Returns: an array of strings and elements.
   */
  const mdInline = (src) => {
    const out = [];
    const s = String(src ?? '');
    let buf = '';
    let i = 0;
    const flush = () => {
      if (buf) {
        out.push(buf);
        buf = '';
      }
    };
    while (i < s.length) {
      const rest = s.slice(i);
      let m;
      if (s[i] === '`' && (m = /^`([^`\n]+)`/.exec(rest))) {
        flush();
        out.push(el('code', { class: 'md-code', text: m[1] }));
        i += m[0].length;
      } else if (s[i] === '*' && (m = /^\*\*(\S(?:[^*]*?\S)?)\*\*(?!\*)/.exec(rest))) {
        flush();
        out.push(el('strong', { class: 'md-strong' }, mdInline(m[1])));
        i += m[0].length;
      } else if (s[i] === '*' && (m = /^\*(\S(?:[^*\n]*?\S)?)\*(?!\*)/.exec(rest))) {
        flush();
        out.push(el('em', { class: 'md-em' }, mdInline(m[1])));
        i += m[0].length;
      } else if (s[i] === '~' && (m = /^~~(\S(?:[^~]*?\S)?)~~/.exec(rest))) {
        flush();
        out.push(el('s', { class: 'md-del' }, mdInline(m[1])));
        i += m[0].length;
      } else if (s[i] === '[' && (m = /^\[([^\]]*)\]\(\s*([^)\s]+)[^)]*\)/.exec(rest))) {
        flush();
        out.push(
          el(
            'a',
            { class: 'md-link', href: m[2], target: '_blank', rel: 'noreferrer noopener' },
            mdInline(m[1]),
          ),
        );
        i += m[0].length;
      } else if (s[i] === '\n') {
        flush();
        out.push(el('br'));
        i += 1;
      } else {
        buf += s[i];
        i += 1;
      }
    }
    flush();
    return out;
  };

  /**
   * Renders markdown into block nodes: fenced code, headings, rules, blockquotes, lists
   * and paragraphs. Anything unrecognized falls into the running paragraph.
   *
   * Args:
   *   text: the raw markdown;
   * Returns: an array of block elements.
   */
  const mdBlocks = (text) => {
    const lines = String(text ?? '').split('\n');
    const out = [];
    let para = [];
    let i = 0;
    const flushPara = () => {
      if (para.length) {
        out.push(el('p', { class: 'md-p' }, mdInline(para.join('\n'))));
        para = [];
      }
    };
    while (i < lines.length) {
      const line = lines[i];
      let m;
      if ((m = /^\s*```(.*)$/.exec(line))) {
        flushPara();
        const lang = m[1].trim().split(/\s+/)[0];
        const code = [];
        i += 1;
        while (i < lines.length && !/^\s*```/.test(lines[i])) {
          code.push(lines[i]);
          i += 1;
        }
        i += 1; // step over the closing fence
        out.push(
          el(
            'pre',
            { class: 'md-pre' },
            el('code', {
              class: lang ? `md-code md-code-${lang}` : 'md-code',
              text: code.join('\n'),
            }),
          ),
        );
        continue;
      }
      if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
        flushPara();
        out.push(el(`h${m[1].length}`, { class: 'md-h' }, mdInline(m[2])));
        i += 1;
        continue;
      }
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        flushPara();
        out.push(el('hr', { class: 'md-hr' }));
        i += 1;
        continue;
      }
      if (/^\s*>/.test(line)) {
        flushPara();
        const quote = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        out.push(el('blockquote', { class: 'md-quote' }, mdBlocks(quote.join('\n'))));
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        flushPara();
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(el('li', {}, mdInline(lines[i].replace(/^\s*[-*+]\s+/, ''))));
          i += 1;
        }
        out.push(el('ul', { class: 'md-list' }, items));
        continue;
      }
      if (/^\s*\d+[.)]\s+/.test(line)) {
        flushPara();
        const items = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          items.push(el('li', {}, mdInline(lines[i].replace(/^\s*\d+[.)]\s+/, ''))));
          i += 1;
        }
        out.push(el('ol', { class: 'md-list' }, items));
        continue;
      }
      if (!line.trim()) {
        flushPara();
        i += 1;
        continue;
      }
      para.push(line);
      i += 1;
    }
    flushPara();
    return out;
  };

  /**
   * Renders a message's markdown into the nodes a transcript bubble shows.
   *
   * Args:
   *   text: the raw message text;
   * Returns: an array of block elements; blank text yields none.
   */
  const renderMarkdown = (text) => (String(text ?? '').trim() ? mdBlocks(text) : []);

  /** One transcript bubble; the text renders as markdown; assistant bubbles also carry a read-aloud button. */
  const bubble = (msg) =>
    el(
      'div',
      { class: `hz-bubble hz-bubble-${msg.role === 'user' ? 'user' : 'assistant'}` },
      el('div', { class: 'hz-bubble-text md-body' }, ...renderMarkdown(msg.text)),
      msg.role !== 'user'
        ? el('button', {
            type: 'button',
            class: 'hz-bubble-speak',
            title: 'Read aloud',
            'aria-label': 'Read aloud',
            text: '🔊',
            onclick: () =>
              send({
                type: 'agent_console',
                view: 'speak',
                text: String(msg.text ?? '').slice(0, SPEAK_LIMIT),
              }),
          })
        : null,
    );

  /** Arms the mic: one listen through the sidekick's voice helper; the transcript rides back as voiceCapture. */
  const startDictation = () => {
    if (voice.listening) return;
    voice.listening = true;
    voice.error = null;
    send({ type: 'agent_console', view: 'voiceListen' });
    if (voiceTimer) clearTimeout(voiceTimer);
    voiceTimer = setTimeout(() => {
      voiceTimer = null;
      if (!voice.listening) return;
      voice.listening = false;
      voice.error = { message: 'No speech heard — the microphone timed out.' };
      renderPane();
    }, VOICE_TIMEOUT_MS);
    renderPane();
  };

  /** The voice-conversation toggle: on, every reply is spoken and the mic re-arms itself. */
  const voiceToggle = () =>
    el('button', {
      type: 'button',
      class: `hz-mode-btn${voiceMode ? ' hz-mode-btn-on' : ''}`,
      'aria-pressed': voiceMode ? 'true' : 'false',
      title: 'Voice conversation: speak your message, hear the reply, and the mic re-arms',
      text: voiceMode ? '🔊 Voice on' : '🔊 Voice',
      onclick: () => {
        voiceMode = !voiceMode;
        // A voice conversation needs a session to live in. With none open (the
        // welcome screen), start a new chat so the first turn creates and binds a
        // session and later turns reuse it, until the user picks another thread.
        if (voiceMode && !thread) thread = 'new';
        renderPane();
      },
    });

  /** The permission-mode picker: the pick rides along with every git write. */
  const permPicker = () =>
    el(
      'label',
      { class: 'hz-perm', title: PERM_MODES.find((p) => p.value === permMode)?.hint ?? '' },
      el('span', { class: 'hz-perm-label', text: 'Mode' }),
      el(
        'select',
        {
          class: 'hz-perm-select',
          'aria-label': 'Permission mode',
          onchange: (ev) => {
            permMode = ev.target.value;
            renderPane();
          },
        },
        ...PERM_MODES.map((p) =>
          el('option', { value: p.value, selected: permMode === p.value }, p.label),
        ),
      ),
    );

  /** One run-target toggle button; switching redraws the pane (the draft survives in `draft`). */
  const modeButton = (mode, label) =>
    el('button', {
      type: 'button',
      class: `hz-mode-btn${execMode === mode ? ' hz-mode-btn-on' : ''}`,
      'aria-pressed': execMode === mode ? 'true' : 'false',
      text: label,
      onclick: () => {
        if (execMode === mode) return;
        execMode = mode;
        renderPane();
      },
    });

  /**
   * Opens a native file or folder dialog through the shell and resolves to the chosen path, or null
   * when the user cancels or no shell dialog is available (the browser preview). The path is meant to
   * be dropped into the draft as an @reference the gateway expands into the model's context.
   */
  const pickPath = async (command, title) => {
    if (!TAURI) return null;
    try {
      return (await TAURI(command, { title })) ?? null;
    } catch {
      return null;
    }
  };

  /** The file-extension test for "is this an image" — drives image.attach vs file.attach. */
  const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?|svg|ico)$/i;

  /** The trailing path segment of a picked path, used as an attachment chip's label. */
  const baseName = (p) => String(p).split(/[\\/]/).pop() || String(p);

  /** Stages one attachment, closes the + menu, and re-renders the tray. */
  const addAttachment = (a) => {
    attachments.push(a);
    attachOpen = false;
    linkOpen = false;
    linkDraft = '';
    renderPane();
  };

  /**
   * The attachment tray above the composer: one removable chip per staged attachment. Null when
   * nothing is staged, so the composer stays compact. The chips are labels only — the sidecar turns
   * each into an attach RPC or @reference when the message is sent.
   *
   * Returns: a tray element, or null.
   */
  const attachTray = () => {
    if (!attachments.length) return null;
    const label = (a) =>
      a.kind === 'url' ? a.url : a.kind === 'paste' ? 'clipboard image' : baseName(a.path);
    return el(
      'div',
      { class: 'hz-attach-tray', 'aria-label': 'Attachments' },
      ...attachments.map((a, i) =>
        el(
          'span',
          { class: `hz-attach-chip hz-attach-chip-${a.kind}` },
          el('span', { class: 'hz-attach-chip-name', text: label(a) }),
          el('button', {
            type: 'button',
            class: 'hz-attach-chip-x',
            'aria-label': 'Remove attachment',
            text: '×',
            onclick: () => {
              attachments.splice(i, 1);
              renderPane();
            },
          }),
        ),
      ),
    );
  };

  /**
   * The + menu above the composer: stage a photo/file, a folder, a clipboard paste, or a link. Each
   * becomes a chip in the attachment tray; the sidecar stages them with the message on send. Null
   * when the menu is closed.
   *
   * Returns: a menu element, or null.
   */
  const attachMenu = () => {
    if (!attachOpen && !linkOpen) return null;
    const opt = (text, onclick) =>
      el('button', { type: 'button', class: 'hz-attach-opt', text, onclick });
    return el(
      'div',
      { class: 'hz-attach-menu' },
      // G8/A8: the menu stays honest while the gateway is down — the note explains the disabled
      // + even when the menu was already open as the connection dropped.
      gwConnected
        ? null
        : el('p', {
            class: 'hz-note hz-note-error',
            text: 'Attachments need the Hermes gateway — reconnect first',
          }),
      opt('Photo or file', async () => {
        const p = await pickPath('pick_file', 'Attach a file or image');
        if (p)
          addAttachment({
            kind: IMAGE_EXT.test(p) ? 'image' : 'file',
            path: p,
            name: baseName(p),
          });
      }),
      opt('Folder', async () => {
        const p = await pickPath('pick_folder', 'Choose a folder');
        if (p) addAttachment({ kind: 'folder', path: p, name: baseName(p) });
      }),
      opt('Paste image', () => {
        addAttachment({ kind: 'paste', name: 'clipboard image' });
      }),
      opt('Link', () => {
        linkOpen = !linkOpen;
        renderPane();
      }),
      linkOpen
        ? el(
            'div',
            { class: 'hz-attach-link' },
            el(
              'textarea',
              {
                class: 'hz-input',
                rows: '1',
                placeholder: 'https://',
                'aria-label': 'Link URL',
                oninput: (ev) => {
                  linkDraft = ev.target.value;
                },
                onkeydown: (ev) => {
                  if (ev.key === 'Enter' && !ev.isComposing) {
                    ev.preventDefault();
                    if (linkDraft.trim()) addAttachment({ kind: 'url', url: linkDraft.trim() });
                  }
                },
              },
              linkDraft,
            ),
            opt('Add', () => {
              if (linkDraft.trim()) addAttachment({ kind: 'url', url: linkDraft.trim() });
            }),
          )
        : null,
    );
  };

  /**
   * The composer dock: the mode row (permission mode, run target, voice loop) over the input row
   * (textarea, mic, send). Enter sends, Shift+Enter adds a line; the draft lives in `draft` so a
   * re-render mid-typing keeps it. opts.msg builds the sidekick message for one send.
   */
  const composerDock = (opts) => {
    /** Sends the draft; the voice loop re-enters through submitDraft(). */
    const submit = () => {
      const text = draft.trim();
      if (!text || chat.sending) return;
      draft = '';
      chat.pendingText = text;
      chat.sending = true;
      startGatewayPoll(); // the turn is in flight: the 5 s activity backstop watches it (A6)
      chat.error = null;
      chat.execNote = '';
      chat.speakNote = '';
      if (opts.before) opts.before(text);
      send(opts.msg(text));
      attachments = [];
      renderPane();
    };
    composerSubmit = submit;
    const area = el(
      'textarea',
      {
        class: 'hz-input',
        rows: '2',
        placeholder: 'Message the agent…',
        'aria-label': 'Message',
        disabled: chat.sending || undefined,
        oninput: (ev) => {
          draft = ev.target.value;
        },
        onkeydown: (ev) => {
          if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault();
            submit();
          }
        },
      },
      draft,
    );
    return el(
      'div',
      { class: 'hz-composer-dock' },
      el(
        'div',
        { class: 'hz-mode-row' },
        permPicker(),
        el(
          'div',
          { class: 'hz-modes', role: 'group', 'aria-label': 'Run target' },
          modeButton('desktop', '🖥 Desktop'),
          modeButton('phone', '📱 Phone'),
          voiceToggle(),
        ),
      ),
      attachMenu(),
      attachTray(),
      el(
        'div',
        { class: 'hz-composer' },
        el('button', {
          type: 'button',
          class: 'hz-attach-btn',
          // G8/A8: the CLI fallback cannot stage attachments, so with the gateway down the + is
          // out of reach and says why. The disabled attribute is the gate (WKWebView-safe).
          title: gwConnected
            ? 'Attach a file, folder or link'
            : 'Attachments need the Hermes gateway — reconnect first',
          'aria-label': 'Attach',
          text: '+',
          disabled: chat.sending || !gwConnected || undefined,
          onclick: () => {
            attachOpen = !attachOpen;
            if (!attachOpen) {
              linkOpen = false;
              linkDraft = '';
            }
            renderPane();
          },
        }),
        area,
        el('button', {
          type: 'button',
          class: `hz-mic-btn${voice.listening ? ' hz-mic-on' : ''}`,
          title: voice.listening ? 'Listening…' : 'Dictate into the message',
          'aria-label': voice.listening ? 'Listening' : 'Dictate',
          text: voice.listening ? '🎙' : '🎤',
          disabled: chat.sending || undefined,
          onclick: startDictation,
        }),
        el('button', {
          type: 'button',
          class: 'hz-send-btn',
          text: chat.sending ? '…' : 'Send',
          disabled: chat.sending || undefined,
          onclick: submit,
        }),
      ),
      voice.error
        ? el('p', { class: 'hz-note hz-note-error', text: voice.error.message ?? '' })
        : null,
    );
  };

  /** The chat notes shared by the new-chat and open-thread views: error, phone-run and read-aloud. */
  const chatNotes = () =>
    el(
      'div',
      { class: 'hz-chat-notes' },
      chat.error
        ? el('p', { class: 'hz-note hz-note-error', text: chat.error.message ?? 'Chat failed.' })
        : null,
      chat.execNote ? el('p', { class: 'hz-note', text: chat.execNote }) : null,
      chat.speakNote ? el('p', { class: 'hz-note', text: chat.speakNote }) : null,
    );

  // ----- the Hermes WS gateway: connection state and the clarify/approval prompts --------------
  // The sidecar owns the one gateway connection and forwards its server requests (clarify) and
  // *.request events (approval) here as gatewayRequest/gatewayEvent. Prompts queue (FIFO) instead
  // of occupying one slot: the scoped head renders, a collision waits instead of dropping, and
  // request.cancel / approval.cancelled drop theirs (A4/G10, A5/G11).
  let gwConnected = false;
  let gwPrompts = []; // normalized cards awaiting an answer: [{kind, questions?|approval?, via, sessionId, chat, threadId?}]
  // The request_ids already acked with approval.received (A3/G4) — the ack fires once per
  // rendered approval card, so a re-render must not re-send it.
  const gwApprovalAcked = new Set();
  // The one-line note after approval.cancelled (A5/G11): those approvals were dropped by
  // interrupt/reap/teardown and resolved as deny WITHOUT a user decision — the transcript says so.
  let gwApprovalNote = null;
  // The latest gateway status.update message ({kind, text}), shown as a strip so the agent's live
  // status — including provider trouble that would otherwise be a silent hang — stays visible.
  let gwStatus = null;
  // The connection's failure state: the sidecar's typed error ({code, message} | null) for the
  // strip, whether the gateway has ever been up (a drop after a first connect is a reconnect, not
  // a boot), and whether a real gatewayState push has arrived (after which the panel-state seed
  // stands down — the push owns the connection state from then on).
  let gwError = null;
  let gwEverConnected = false;
  let gwPushed = false;

  /** The strip's copy for a typed gateway failure — the onboarding spec's table verbatim: the code
   *  picks the sentence and the error's own figures (port, readiness budget, baseUrl) fill its
   *  blanks; an unknown code falls back to the server's message. */
  const gatewayErrorCopy = (err) => {
    if (!err) return '';
    switch (err.code) {
      case 'hermes_missing':
        return 'Hermes is not installed on this computer. Install it from hermes-agent.nousresearch.com/docs, then refresh.';
      case 'serve_not_ready': {
        const port = err.port != null ? ` on port ${err.port}` : '';
        const within = err.timeoutMs != null ? ` within ${Math.round(err.timeoutMs / 1000)}s` : '';
        return `The Hermes gateway didn't start${port}${within}. Check \`hermes serve --status\`, then retry.`;
      }
      case 'token_missing': {
        const at = err.baseUrl ? ` at ${err.baseUrl}` : '';
        return `The dashboard${at} isn't a Hermes server (no session token). Another app may own that port.`;
      }
      case 'ready_timeout':
        return "The Hermes gateway didn't finish connecting within 20 s. It may be busy — retry.";
      default:
        return err.message ?? 'The Hermes gateway could not connect.';
    }
  };

  /** The Retry on the connection strip: gateway.retry re-probes detection and re-runs the connect
   *  (the sidecar pushes the outcome as a gatewayState); the RPC reply only confirms the dispatch. */
  const sendGatewayRetry = () => {
    send({ type: 'hermes_gateway', method: 'gateway.retry', echo: 'gwtretry' });
  };

  /** The gateway status strip(s): the connection state — connecting on the boot, reconnecting
   *  after a drop, or the typed failure with its Retry — plus the latest status.update message.
   *  Null when connected with nothing to say (the common case). Every state is concrete: never an
   *  endless "Loading…". */
  const gatewayStatusLine = () => {
    const strips = [];
    if (!gwConnected)
      strips.push(
        gwError
          ? el(
              'div',
              {
                class: 'hz-gateway-status',
                'data-kind': 'error',
                role: 'alert',
                style: 'gap: var(--hz-space-sm)',
              },
              el('span', { class: 'hz-gateway-status-text', text: gatewayErrorCopy(gwError) }),
              el('button', {
                type: 'button',
                class: 'px btn ghost mini',
                'data-k': 'gw-retry',
                text: 'Retry',
                onclick: sendGatewayRetry,
              }),
            )
          : el(
              'div',
              {
                class: 'hz-gateway-status',
                'data-kind': gwEverConnected ? 'reconnecting' : 'connecting',
              },
              el('span', {
                class: 'hz-gateway-status-text',
                text: gwEverConnected
                  ? 'Reconnecting to the Hermes gateway…'
                  : 'Connecting to the Hermes gateway…',
              }),
            ),
      );
    if (gwStatus?.text)
      strips.push(
        el(
          'div',
          { class: 'hz-gateway-status', 'data-kind': gwStatus.kind ?? '' },
          el('span', { class: 'hz-gateway-status-text', text: gwStatus.text }),
        ),
      );
    return strips.length ? strips : null;
  };

  /** G1 insurance: seeds the connection state from panelState().gateway — panel.js calls this on
   *  every state push. The gatewayState push only fires on connect/close, so a panel opened after
   *  the gateway connected would otherwise sit on gwConnected=false (every REST-first ask degraded
   *  to the CLI path, no connection strip) until the next push. */
  const seedGateway = (gw) => {
    if (gwPushed || !gw || typeof gw !== 'object') return;
    gwConnected = !!gw.connected;
    gwError = gwConnected ? null : (gw.error ?? null);
    if (gwConnected) gwEverConnected = true;
  };

  // Live activity for the open session: background processes and subagents, fetched through the
  // sidecar's session.activity composite (it resumes the listed id to a runtime id first). Refreshed
  // when a session opens and after each turn completes.
  let gwActivity = null; // {processes: [], subagents: []} | null

  /** Ask the sidecar for the open session's live activity; clears it when no session is open. */
  const refreshGatewayActivity = () => {
    if (!thread || thread === 'new' || thread === 'local') {
      gwActivity = null;
      return;
    }
    send({
      type: 'hermes_gateway',
      method: 'session.activity',
      params: { session_id: thread },
      echo: 'gwact',
    });
  };

  // The strip's Tasks section (A6/G7): the open session's todo snapshot {todos, revision} —
  // seeded from the resume's todoState (session.open) or the activity composite, kept live by
  // todo.updated events (revision-monotonic). Cleared on thread switch with gwActivity.
  let gwTasks = null;
  // Turn-in-flight tracking + the 5 s session.activity poll backstop (A6/G6): armed while a turn
  // runs (a panel send, or the last resume's status === 'working'), stopped on complete/error/
  // thread-switch. A failed poll keeps the last rows and the tick retries — the never-hang
  // philosophy applied to polling: bounded, visible, never silently emptying the strip.
  const GW_POLL_MS = 5_000;
  let gwLiveWorking = false;
  let gwPollTimer = null;

  /** Starts the activity poll backstop (idempotent while one is armed). */
  const startGatewayPoll = () => {
    if (gwPollTimer !== null) return;
    gwPollTimer = setInterval(() => {
      if (!chat.sending && !gwLiveWorking) {
        stopGatewayPoll();
        return;
      }
      refreshGatewayActivity();
    }, GW_POLL_MS);
  };

  /** Stops the poll backstop and clears the turn-in-flight flag. */
  const stopGatewayPoll = () => {
    gwLiveWorking = false;
    if (gwPollTimer !== null) {
      clearInterval(gwPollTimer);
      gwPollTimer = null;
    }
  };

  /** Clears the open session's live strip state on a thread switch (A6): activity, tasks, the
   *  cancelled-approval note and the poll all belong to the thread left behind. The prompt queue
   *  survives — its cards are scoped, not cleared (they surface when their session opens). */
  const clearGatewayLive = () => {
    gwActivity = null;
    gwTasks = null;
    gwApprovalNote = null;
    stopGatewayPoll();
  };

  // ----- the gateway sessions cluster: browse, search, open, usage ----------------------------
  // The sidecar composites (sessions.list/search, session.open/transcript/usage, usage.overview,
  // usage.bars) ride the same gatewayRpc envelope as the logs tail. REST is the surface-
  // independent read path; every ask is gated on the gateway being connected AND hermes having
  // the sessions capability, and every typed failure degrades to the CLI path (or to nothing) —
  // the pane keeps working as today.

  /** True when the gateway can serve the sessions cluster right now. */
  const gatewaySessionsReady = () =>
    provider === 'hermes' && gwConnected && Boolean(capabilitiesOf('hermes')?.sessions);

  /** The open session's usage figures are cleared on every thread switch so the previous
   *  session's counters never leak into the new header. */
  const clearGwUsage = () => {
    gwUsage = null;
    gwUsageCard = null;
    gwUsageCardError = null;
    gwUsageCardLoading = false;
    gwUsageCardAsk = null;
    if (gwUsageCardTimer) {
      clearTimeout(gwUsageCardTimer);
      gwUsageCardTimer = null;
    }
    usageChipNode = null;
  };

  /** Drops one row from the cached list — the deleteThread optimistic-drop pattern, reused for
   *  sessions that died between list and open. */
  const dropSessionRow = (id) => {
    const se = entry(sessionsKey());
    if (se?.data && Array.isArray(se.data.sessions))
      se.data.sessions = se.data.sessions.filter((x) => x.id !== id);
  };

  /** The thread list's cache key. */
  const usageKey = () => `usage:${provider}`;

  /** Marks the thread list stale and re-reads it (sessions.changed, a dead row, a reconnect).
   *  An ask already in flight lands and renders; the 20 s AUTO_REFRESH backstop covers races. */
  const invalidateSessions = () => {
    const se = entry(sessionsKey());
    se.fetched = false;
    if (!se.loading) askSessionsList();
  };

  /**
   * Asks for the thread list: REST-first through the gateway when it can serve it (the rich
   * rows carry preview, last_active and the token totals the sidebar shows), the CLI `sessions`
   * view otherwise and as the silent fallback when the REST read is refused (401/unreachable).
   * Waits for the detection answer like every other provider view — an ask before it would
   * only earn a typed error.
   */
  const askSessionsList = () => {
    if (!capabilitiesOf(provider)) return;
    const key = sessionsKey();
    const e = entry(key);
    if (e.loading || e.fetched) return;
    if (gatewaySessionsReady()) {
      gwListAsk = { key };
      ensure(key, {
        type: 'hermes_gateway',
        view: 'sessions.list',
        method: 'sessions.list',
        params: { limit: 20, order: 'recent', profile: profile || undefined },
        echo: 'gwlist',
      });
    } else {
      ensure(key, { view: 'sessions', provider, profile: profile || undefined });
    }
  };

  /**
   * Opens a thread: the gateway's session.open round-trip (meta + latest messages + live
   * status) when it can serve it, the CLI export ask otherwise. The CLI path also refreshes the
   * activity panel; the gateway answer carries the live status itself.
   */
  const openThread = (s, opts = {}) => {
    thread = s.id;
    chat.error = null;
    clearGwUsage();
    // The previous session's live state must not ride into the new one (A6): the gateway answer
    // carries the fresh lists, the CLI path re-asks below.
    clearGatewayLive();
    const key = `session:${provider}:${s.id}`;
    const e = entry(key);
    if (!(e.loading || e.fetched)) {
      if (gatewaySessionsReady()) {
        gwOpenAsk = { key, sessionId: s.id, profile: s.profile || profile || undefined };
        ensure(key, {
          type: 'hermes_gateway',
          view: 'session.open',
          method: 'session.open',
          params: { sessionId: s.id, profile: s.profile || profile || undefined },
          echo: 'gwopen',
        });
      } else {
        ensure(key, {
          view: 'session',
          sessionId: s.id,
          provider,
          profile: s.profile || profile || undefined,
        });
        refreshGatewayActivity();
      }
    }
    renderPane();
    // Picking a thread means talking in it: hand over to the Chat tab.
    if (opts.jump !== false) window.__jarvisTab?.('chat');
  };

  /** Re-asks an open thread through the CLI export (the gateway ask failed with a typed error):
   *  the entry is reset first so ensure fires again — the open-thread behavior is never lost. */
  const openThreadCli = (key, sid, prof) => {
    const e = cache.get(key);
    if (e) {
      if (e.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      e.loading = false;
      e.fetched = false;
      e.error = null;
    }
    ensure(key, {
      view: 'session',
      sessionId: sid,
      provider,
      profile: prof || profile || undefined,
    });
  };

  /** A session-scoped read answered not_found: the row died elsewhere. The transcript area says
   *  so (with a Retry on the error frame), the dead row drops from the sidebar and the list
   *  re-reads — sessions.changed usually fires for the same reason. */
  const sessionGone = (sid, key) => {
    const gone = { code: 'not_found', message: 'That conversation no longer exists.' };
    chat.error = gone;
    if (sid) dropSessionRow(sid);
    invalidateSessions();
    const e = key ? cache.get(key) : null;
    if (e) {
      if (e.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      e.loading = false;
      e.error = gone;
    }
    renderPane();
  };

  /** The open thread's transcript, REST-first (session.transcript — a read with no resume side
   *  effects), gated by the same !chat.sending condition as the CLI refetch it replaces. */
  const sendSessionTranscript = (key, sid) => {
    const e = entry(key);
    if (e.loading || e.fetched) return;
    gwSessAsk = { key, sessionId: sid };
    ensure(key, {
      type: 'hermes_gateway',
      view: 'session.transcript',
      method: 'session.transcript',
      params: { sessionId: sid, limit: 200, profile: profile || undefined },
      echo: 'gwsess',
    });
  };

  /** The sidebar search's cache key: the server hits live beside the CLI list. */
  const searchKey = () => `search:${provider}:${profile}`;

  /**
   * Arms the debounced server search. The instant client-side title/id filter keeps running
   * regardless; once typing pauses for SEARCH_DEBOUNCE_MS with at least two characters, the
   * server search goes out. Below the threshold (or on another provider) the timer is dropped.
   */
  const scheduleGatewaySearch = () => {
    if (gwSearchTimer) {
      clearTimeout(gwSearchTimer);
      gwSearchTimer = null;
    }
    const q = threadQuery.trim();
    if (!(provider === 'hermes' && q.length >= 2)) return;
    gwSearchTimer = setTimeout(() => {
      gwSearchTimer = null;
      sendGatewaySearch(q);
    }, SEARCH_DEBOUNCE_MS);
  };

  /** One debounced sessions.search ask. A failure is silent: the client-side filter keeps the
   *  list working, and the hits list simply never appears. A newer query typed while this one
   *  is in flight waits in gwSearchPending and re-fires when the answer lands. */
  const sendGatewaySearch = (q) => {
    const key = searchKey();
    const e = entry(key);
    if (e.loading) {
      gwSearchPending = q;
      return;
    }
    e.loading = true;
    e.error = null;
    const req = {
      type: 'hermes_gateway',
      view: 'sessions.search',
      method: 'sessions.search',
      params: { q, limit: 20, profile: profile || undefined },
      echo: 'gwsearch',
    };
    e.msg = req;
    gwSearchAsk = { key, q };
    const timer = setTimeout(() => {
      const cur = cache.get(key);
      if (cur && cur.loading && cur.msg === req) {
        cur.loading = false;
        renderPane();
      }
    }, REQUEST_TIMEOUT_MS);
    e.timer = timer;
    send(req, () => {
      clearTimeout(timer);
      const cur = cache.get(key);
      if (cur) cur.loading = false;
      renderPane();
    });
  };

  // ----- usage: the chat-head chip, the per-session card, the details-column card ------------

  /** The chip's text: the present figures only — the contract omits absent ones, never zeros. */
  const usageChipText = () => {
    const parts = [];
    if (gwUsage) {
      if (typeof gwUsage.total === 'number') parts.push(`${tokens(gwUsage.total)} tok`);
      if (typeof gwUsage.context_percent === 'number')
        parts.push(`ctx ${Math.round(gwUsage.context_percent)}%`);
      if (typeof gwUsage.cache_hit_pct === 'number')
        parts.push(`${Math.round(gwUsage.cache_hit_pct)}% cache`);
    }
    return parts.length ? parts.join(' · ') : 'usage';
  };

  /**
   * Folds one usage tick in: with the Chat pane on screen the chip's text updates in place (the
   * streamNode lesson — a pane rebuild per tick is the jank); without the chip there, a full
   * redraw at most once per USAGE_TICK_MS, since mid-turn session.usage ticks land about every
   * second.
   */
  const applyUsageTick = () => {
    if (!thread || thread === 'new' || thread === 'local') return;
    const chatEl = document.getElementById('pane-chat');
    if (!chatEl || chatEl.hidden) return; // the chip lives in the Chat header only
    if (usageChipNode) {
      usageChipNode.textContent = usageChipText();
      return;
    }
    const now = Date.now();
    if (now - gwUsageRenderedAt < USAGE_TICK_MS) return;
    gwUsageRenderedAt = now;
    renderPane();
  };

  /** Asks for the open session's full usage card (the chip's click target). One ask in flight;
   *  a late answer for a thread the user already left is dropped. */
  const sendSessionUsage = () => {
    if (!thread || thread === 'new' || thread === 'local' || gwUsageCardLoading) return;
    gwUsageCardLoading = true;
    gwUsageCardError = null;
    gwUsageCardAsk = { sessionId: thread };
    if (gwUsageCardTimer) clearTimeout(gwUsageCardTimer);
    gwUsageCardTimer = setTimeout(() => {
      gwUsageCardTimer = null;
      if (!gwUsageCardLoading) return;
      gwUsageCardLoading = false;
      gwUsageCardError = {
        code: 'console_timeout',
        message: `The console did not answer "session.usage" within ${Math.round(
          REQUEST_TIMEOUT_MS / 1000,
        )} s.`,
      };
      renderPane();
    }, REQUEST_TIMEOUT_MS);
    send(
      {
        type: 'hermes_gateway',
        view: 'session.usage',
        method: 'session.usage',
        params: { session_id: thread, profile: profile || undefined },
        echo: 'gwusage',
      },
      (error) => {
        if (gwUsageCardTimer) {
          clearTimeout(gwUsageCardTimer);
          gwUsageCardTimer = null;
        }
        if (!gwUsageCardLoading) return;
        gwUsageCardLoading = false;
        gwUsageCardError = error;
        renderPane();
      },
    );
    renderPane();
  };

  /** Closes the per-session usage card. */
  const closeSessionUsage = () => {
    gwUsageCard = null;
    gwUsageCardError = null;
    gwUsageCardLoading = false;
    gwUsageCardAsk = null;
    if (gwUsageCardTimer) {
      clearTimeout(gwUsageCardTimer);
      gwUsageCardTimer = null;
    }
    renderPane();
  };

  /** The usage card's window: a day pick or Refresh forces the re-read, opening the collapsed
   *  card loads it once. The plan/top-up bars ride along (fail-open: a lost read is the
   *  "unavailable" note, never zeros and never a stuck card). */
  const refreshUsageOverview = (force) => {
    const key = usageKey();
    const e = entry(key);
    if (e.loading && !force) return;
    if (force) {
      // A forced re-read supersedes an ask in flight: reset the entry and re-send. The older
      // answer may still land first — last writer wins, and the newer ask re-arms the timer.
      e.loading = false;
      e.fetched = false;
      e.error = null;
      if (e.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
    } else if (e.fetched) return; // loaded already and not forced: nothing to re-read
    gwUsageOvAsk = { key };
    ensure(key, {
      type: 'hermes_gateway',
      view: 'usage.overview',
      method: 'usage.overview',
      params: { days: usageDays, profile: profile || undefined },
      echo: 'gwusageov',
    });
    sendUsageBars();
    renderPane();
  };

  /** The usage.bars proxy ask, with its own give-up timer (a rejected RPC answers nothing). */
  const sendUsageBars = () => {
    if (gwUsageBarsLoading) return;
    gwUsageBarsLoading = true;
    if (gwUsageBarsTimer) clearTimeout(gwUsageBarsTimer);
    gwUsageBarsTimer = setTimeout(() => {
      gwUsageBarsTimer = null;
      gwUsageBarsLoading = false;
      gwUsageBars = { available: false };
      renderPane();
    }, REQUEST_TIMEOUT_MS);
    send(
      {
        type: 'hermes_gateway',
        view: 'usage.bars',
        method: 'usage.bars',
        params: { profile: profile || undefined },
        echo: 'gwusagebars',
      },
      () => {
        if (gwUsageBarsTimer) {
          clearTimeout(gwUsageBarsTimer);
          gwUsageBarsTimer = null;
        }
        gwUsageBarsLoading = false;
        gwUsageBars = { available: false };
        renderPane();
      },
    );
  };

  /** The chat head's usage pill: the open session's live figures, click for the full card. The
   *  node is captured on render so a mid-turn tick can update its text in place. */
  const usageChip = () => {
    if (provider !== 'hermes') {
      usageChipNode = null;
      return null;
    }
    const btn = el('button', {
      type: 'button',
      class: 'hz-usage-chip',
      title: 'Session usage — click for the full card',
      text: usageChipText(),
      onclick: sendSessionUsage,
    });
    usageChipNode = btn;
    return btn;
  };

  /** One label/value line of the usage cards. */
  const usageRow = (label, value) =>
    el(
      'div',
      { class: 'hz-usage-row' },
      el('span', { class: 'hz-usage-key', text: label }),
      el('span', { class: 'hz-usage-val', text: value }),
    );

  /** A dollar figure: null is "—", never $0.00 (old rows carry null costs, not zeros). */
  const money = (v) =>
    typeof v === 'number' && Number.isFinite(v)
      ? `$${Math.abs(v) >= 0.01 ? v.toFixed(2) : v.toFixed(4)}`
      : '—';

  /** The normalized per-session usage (the sidecar's single contract) as label/value rows; a
   *  session that never ran a turn is "No turns yet", not zeros with decimals. */
  const sessionUsageBody = (u) => {
    const t = u?.tokens ?? {};
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    if (!num(t.input) && !num(t.output) && !num(t.total) && !num(t.calls) && !num(t.cacheRead))
      return el('p', { class: 'hz-note', text: 'No turns yet.' });
    const rows = [
      usageRow('Input', num(t.input) != null ? `${tokens(t.input)} tok` : '—'),
      usageRow('Output', num(t.output) != null ? `${tokens(t.output)} tok` : '—'),
      usageRow('Total', num(t.total) != null ? `${tokens(t.total)} tok` : '—'),
      usageRow('Turns', num(t.calls) != null ? String(num(t.calls)) : '—'),
    ];
    if (num(t.cacheRead) != null) rows.push(usageRow('Cache read', `${tokens(t.cacheRead)} tok`));
    const ctx = u?.context ?? {};
    if (num(ctx.percent) != null)
      rows.push(
        usageRow(
          'Context',
          `${Math.round(num(ctx.percent))}%${
            num(ctx.used) != null && num(ctx.max) != null
              ? ` (${tokens(num(ctx.used))} / ${tokens(num(ctx.max))} tok)`
              : ''
          }`,
        ),
      );
    const cost = u?.cost ?? {};
    if (num(cost.estimated) != null || num(cost.actual) != null)
      rows.push(usageRow('Cost', `${money(cost.estimated)} est / ${money(cost.actual)} act`));
    const lat = u?.latency ?? {};
    if (num(lat.avgS) != null || num(lat.tps) != null)
      rows.push(
        usageRow(
          'Latency',
          [
            num(lat.avgS) != null ? `${num(lat.avgS).toFixed(1)}s avg` : null,
            num(lat.tps) != null ? `${Math.round(num(lat.tps))} tok/s` : null,
          ]
            .filter(Boolean)
            .join(' · ') || '—',
        ),
      );
    const gauge = u?.planGauge;
    if (gauge && typeof gauge.label === 'string')
      rows.push(
        usageRow(
          'Plan',
          num(gauge.used_bp) != null
            ? `${gauge.label} — ${Math.round(num(gauge.used_bp) / 100)}% used`
            : gauge.label,
        ),
      );
    return el('div', { class: 'hz-usage-rows' }, ...rows);
  };

  /** The full per-session usage card (the chip's click target): the figures, or the typed error
   *  with its Retry, or the loading line while the ask is in flight. */
  const sessionUsagePanel = () => {
    if (provider !== 'hermes' || !thread || thread === 'new' || thread === 'local') return null;
    if (!gwUsageCardLoading && !gwUsageCard && !gwUsageCardError) return null;
    let body;
    if (gwUsageCardError)
      body = el(
        'div',
        { class: 'hz-frame-error' },
        el('p', {
          class: 'hz-note hz-note-error',
          text: gwUsageCardError.message ?? 'Usage could not be read.',
        }),
        el('button', {
          type: 'button',
          class: 'px btn ghost mini',
          text: 'Retry',
          onclick: sendSessionUsage,
        }),
      );
    else if (gwUsageCardLoading) body = el('p', { class: 'hz-note', text: 'Loading…' });
    else body = sessionUsageBody(gwUsageCard);
    return el(
      'div',
      { class: 'hz-card hz-usage-card' },
      el(
        'div',
        { class: 'hz-usage-head' },
        el('p', { class: 'hz-card-title', text: 'Session usage' }),
        el('button', {
          type: 'button',
          class: 'hz-usage-close',
          'aria-label': 'Close usage card',
          text: '×',
          onclick: closeSessionUsage,
        }),
      ),
      body,
    );
  };

  /**
   * The details column's Usage card: the global window (7/30/90 days) through the
   * usage.overview composite — totals, the per-model bars and the daily sparkline — plus the
   * plan/top-up bars. Collapsed by default like the other cards; it loads when opened, on a day
   * pick or on Refresh.
   */
  const usageCard = () => {
    if (provider !== 'hermes') return null;
    const key = usageKey();
    // Pre-create the entry: the frame shows its empty text until the first load, never "Loading…".
    entry(key);
    return el(
      'details',
      {
        class: 'hz-card hz-usage-card',
        ontoggle: (ev) => {
          if (ev?.target?.open) refreshUsageOverview(false);
        },
      },
      el('summary', { text: 'Usage' }),
      el(
        'div',
        { class: 'hz-token-row' },
        el(
          'label',
          { class: 'hz-picker' },
          el('span', { class: 'hz-picker-label', text: 'Window' }),
          el(
            'select',
            {
              'aria-label': 'Usage window',
              onchange: (ev) => {
                usageDays = Number(ev.target.value) || 30;
                refreshUsageOverview(true);
              },
            },
            ...[7, 30, 90].map((d) =>
              el('option', { value: String(d), selected: d === usageDays }, `${d} days`),
            ),
          ),
        ),
        el('button', {
          type: 'button',
          class: 'px btn ghost mini',
          text: 'Refresh',
          onclick: () => refreshUsageOverview(true),
        }),
      ),
      frame(key, 'No usage data yet.', usageCardBody),
      usageBarsBody(),
    );
  };

  /** The overview answer: totals row, the per-model bars and the daily sparkline. An empty
   *  window is the empty state ("No usage in the last N days."), never a blank pane. */
  const usageCardBody = (d) => {
    const usage = d?.usage ?? {};
    const totals = usage.totals ?? {};
    const daily = Array.isArray(usage.daily) ? usage.daily : [];
    const byModel = Array.isArray(usage.by_model) ? usage.by_model : [];
    const days = Number(d?.days) || usageDays;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const empty =
      daily.length === 0 &&
      byModel.length === 0 &&
      !num(totals.total_input) &&
      !num(totals.total_output) &&
      !num(totals.total_cache_read) &&
      !num(totals.total_sessions) &&
      !num(totals.total_api_calls);
    if (empty) return el('p', { class: 'hz-note', text: `No usage in the last ${days} days.` });
    const tok = (v) => (num(v) != null ? `${tokens(num(v))} tok` : '—');
    const rows = [
      usageRow('Input', tok(totals.total_input)),
      usageRow('Output', tok(totals.total_output)),
      usageRow('Cache read', tok(totals.total_cache_read)),
      usageRow(
        'Cost',
        `${money(totals.total_estimated_cost)} est / ${money(totals.total_actual_cost)} act`,
      ),
      usageRow(
        'Sessions',
        num(totals.total_sessions) != null ? String(num(totals.total_sessions)) : '—',
      ),
      usageRow(
        'API calls',
        num(totals.total_api_calls) != null ? String(num(totals.total_api_calls)) : '—',
      ),
    ];
    // The per-model bars: each model's share of the busiest model's tokens — client-side math
    // on the wire's figures (the wire carries numbers, never geometry).
    const modelRows = byModel
      .map((m) => ({
        name: String(m.model ?? 'model'),
        value: (num(m.input_tokens) ?? 0) + (num(m.output_tokens) ?? 0),
      }))
      .filter((m) => m.value > 0);
    const maxModel = Math.max(1, ...modelRows.map((m) => m.value));
    const models = modelRows.length
      ? el(
          'div',
          { class: 'hz-usage-models' },
          ...modelRows.map((m) =>
            el(
              'div',
              { class: 'hz-usage-model' },
              el('span', { class: 'hz-usage-model-name', text: m.name }),
              el(
                'span',
                { class: 'hz-usage-bar' },
                el('span', {
                  class: 'hz-usage-bar-fill',
                  style: `width:${Math.max(2, Math.round((m.value / maxModel) * 100))}%`,
                }),
              ),
              el('span', { class: 'hz-usage-model-tok', text: `${tokens(m.value)} tok` }),
            ),
          ),
        )
      : null;
    // The daily sparkline: one bar per day in the window, the height its tokens' share of the
    // busiest day. Decorative texture — the numbers above carry the meaning.
    const dayTokens = (x) => (num(x.input_tokens) ?? 0) + (num(x.output_tokens) ?? 0);
    const maxDay = Math.max(1, ...daily.map(dayTokens));
    const spark = daily.length
      ? el(
          'div',
          { class: 'hz-usage-spark', 'aria-hidden': 'true' },
          ...daily.map((day) =>
            el('span', {
              class: 'hz-usage-spark-bar',
              style: `height:${Math.max(4, Math.round((dayTokens(day) / maxDay) * 100))}%`,
            }),
          ),
        )
      : null;
    return el(
      'div',
      { class: 'hz-usage-body' },
      el('div', { class: 'hz-usage-rows' }, ...rows),
      models,
      spark,
    );
  };

  /** The plan/top-up bars under the overview: the fail-open {available:false} (or a lost ask)
   *  is the unavailable note, never zeros. */
  const usageBarsBody = () => {
    if (!gwUsageBars) return null;
    const bar = (label, b) =>
      b
        ? el(
            'div',
            { class: 'hz-usage-model' },
            el('span', { class: 'hz-usage-model-name', text: label }),
            el(
              'span',
              { class: 'hz-usage-bar' },
              el('span', {
                class: 'hz-usage-bar-fill',
                style: `width:${Math.min(
                  100,
                  Math.max(0, Math.round((Number(b.fill_fraction) || 0) * 100)),
                )}%`,
              }),
            ),
            el('span', { class: 'hz-usage-model-tok', text: String(b.remaining_display ?? '') }),
          )
        : null;
    const plan = bar('Plan', gwUsageBars.plan_bar);
    const topup = bar('Top-up', gwUsageBars.topup_bar);
    if (!plan && !topup) return el('p', { class: 'hz-note', text: 'Plan usage unavailable.' });
    return el('div', { class: 'hz-usage-models' }, plan, topup);
  };

  /** The todo status markers, mirroring the server's own tool (tools/todo_tool.py:22). */
  const TODO_MARKERS = { completed: '[x]', in_progress: '[>]', pending: '[ ]', cancelled: '[~]' };

  /** A ≤90-char single-line clip for strip rows (the old process-row truncation, reused for all). */
  const clip90 = (s) =>
    String(s ?? '')
      .split('\n')[0]
      .slice(0, 90);

  /** True when a gateway event belongs to the open thread: the sidekick's chat:true stamp (B3),
   *  no session on the event, an exact match, or no real session open — the same rule the usage
   *  ticks use, so a strip row never rides in from another session's stream. */
  const eventScoped = (m) =>
    m.chat === true ||
    !m.sessionId ||
    m.sessionId === thread ||
    !thread ||
    thread === 'new' ||
    thread === 'local';

  /** Folds one todo snapshot ({todos, revision} — a todo.updated event or the resume's
   *  todoState) into the strip: revision-monotonic, a stale revision is ignored
   *  (tool_progress.py:129-137). */
  const foldTodoState = (t) => {
    const todos = Array.isArray(t?.todos) ? t.todos : null;
    if (!todos) return;
    const revision = Number.isFinite(Number(t.revision)) ? Number(t.revision) : 0;
    if (gwTasks && revision < (Number(gwTasks.revision) || 0)) return;
    gwTasks = { todos, revision };
  };

  /** Mutates one strip process row by its wire process_id — which rides the wire's session_id
   *  key (§1.3: process.list rows carry the process id under session_id). */
  const markProcess = (processId, patch) => {
    const id = String(processId ?? '');
    if (!id || !gwActivity) return;
    const row = (gwActivity.processes ?? []).find(
      (p) => String(p.session_id ?? p.process_id ?? '') === id,
    );
    if (row) Object.assign(row, patch);
  };

  /** Folds one subagent.* event into the strip's rows: start adds, progress updates (goal /
   *  tool_preview / status), complete flips to its terminal status. A terminal row drops on the
   *  next refresh — no manual dismissal in this batch (A6/G6). */
  const foldSubagentEvent = (type, p) => {
    if (!gwActivity) gwActivity = { processes: [], subagents: [] };
    const subs = gwActivity.subagents ?? (gwActivity.subagents = []);
    const id = String(p.subagent_id ?? '');
    let row = id ? (subs.find((sb) => String(sb.subagent_id ?? '') === id) ?? null) : null;
    if (!row) {
      // Only start mints a row; a progress/complete for an unknown id is the next refresh's job.
      if (type !== 'subagent.start') return;
      row = { subagent_id: p.subagent_id ?? null, goal: '', status: p.status ?? 'running' };
      subs.push(row);
    }
    if (p.goal != null) row.goal = p.goal;
    if (type === 'subagent.progress' && p.tool_preview != null) row.tool_preview = p.tool_preview;
    if (p.status != null) row.status = p.status;
    else if (type === 'subagent.complete') row.status = 'completed';
  };

  /**
   * The task-progress strip above the composer (§4.2): Tasks (n/m + the current in_progress item
   * with the server's own markers), Processes (status pill + command + exit code) and Subagents
   * (status pill + goal + tool preview). One card; each section hides when empty and the whole
   * card is null when all three are — the panel stays out of the way until the agent actually
   * has something running. Seeded from the open thread's live state (session.open /
   * session.activity), kept live by the gateway events, cleared on thread switch.
   *
   * Returns: a card element, or null.
   */
  const gatewayTaskStrip = () => {
    const todos = gwTasks?.todos ?? [];
    const processes = gwActivity?.processes ?? [];
    const subagents = gwActivity?.subagents ?? [];
    if (!todos.length && !processes.length && !subagents.length) return null;
    const row = (status, text, extra) =>
      el(
        'div',
        { class: 'hz-activity-row' },
        el('span', {
          class: `hz-pill ${status === 'running' ? 'hz-pill-ok' : 'hz-pill-warn'}`,
          text: status || 'active',
        }),
        el('span', { class: 'hz-activity-text', text }),
        extra ?? null,
      );
    const sections = [];
    if (todos.length) {
      const done = todos.filter((t) => t.status === 'completed').length;
      const current = todos.find((t) => t.status === 'in_progress') ?? null;
      sections.push(
        el(
          'div',
          { class: 'hz-task-section', 'data-k': 'tasks' },
          el('p', { class: 'hz-task-label', text: `Tasks ${done}/${todos.length}` }),
          current
            ? el(
                'div',
                { class: 'hz-activity-row' },
                el('span', {
                  class: 'hz-task-marker',
                  text: TODO_MARKERS[current.status] ?? '[ ]',
                }),
                el('span', { class: 'hz-activity-text', text: clip90(current.content) }),
              )
            : null,
        ),
      );
    }
    if (processes.length)
      sections.push(
        el(
          'div',
          { class: 'hz-task-section', 'data-k': 'processes' },
          el('p', { class: 'hz-task-label', text: 'Processes' }),
          ...processes.map((p) =>
            row(
              p.status,
              clip90(p.command) || 'background process',
              p.status === 'exited' && p.exit_code != null
                ? el('span', { class: 'hz-task-exit', text: `exit ${p.exit_code}` })
                : null,
            ),
          ),
        ),
      );
    if (subagents.length)
      sections.push(
        el(
          'div',
          { class: 'hz-task-section', 'data-k': 'subagents' },
          el('p', { class: 'hz-task-label', text: 'Subagents' }),
          ...subagents.map((sb) =>
            row(
              sb.status,
              clip90(sb.goal ?? sb.subagent_id ?? 'subagent'),
              sb.tool_preview
                ? el('span', { class: 'hz-task-preview', text: clip90(sb.tool_preview) })
                : null,
            ),
          ),
        ),
      );
    return el('div', { class: 'hz-card hz-task-strip', 'data-k': 'task-strip' }, ...sections);
  };

  /** The clarify questions in a request, normalized to [{qid, question, choices, multiSelect}]. */
  const clarifyQuestions = (p) => {
    const list = Array.isArray(p.questions) ? p.questions : p.question ? [p] : [];
    return list.map((q, i) => ({
      qid: q.qid ?? q.question_id ?? p.prompt_id ?? `q${i}`,
      question: q.question ?? p.question ?? '',
      choices: Array.isArray(q.choices) ? q.choices : Array.isArray(p.choices) ? p.choices : [],
      multiSelect: !!(q.multi_select ?? p.multi_select),
    }));
  };

  /** The approval fields in a request/event, normalized for the card. Choices fall back to the
   *  gateway's own defaults when the request omits them (smart-approval → once/deny). */
  const approvalInfo = (p, sessionId) => ({
    command: p.command ?? '',
    description: p.description ?? p.command ?? '',
    choices:
      Array.isArray(p.choices) && p.choices.length
        ? p.choices
        : p.smart_denied
          ? ['once', 'deny']
          : ['once', 'session', 'always', 'deny'],
    // The approval's request id: a frame's own request_id, or the event surface's prompt_id (the
    // same id under its other name). approval.received, approval.respond and approval.cancelled
    // all key on it (A3/A5), so the card carries one identity.
    requestId: p.request_id ?? p.prompt_id ?? null,
    sessionId,
  });

  /** The {prompt_id, execution_generation} a clarify.respond RPC needs, when the request carried
   *  them. Approval RPCs never take these keys — ApprovalRespondParams is extra="forbid" (G2). */
  const promptIds = (p) => ({
    ...(p.prompt_id || p.request_id ? { prompt_id: p.prompt_id ?? p.request_id } : {}),
    ...(p.execution_generation != null ? { execution_generation: p.execution_generation } : {}),
  });

  /**
   * Normalizes a gateway server request or *.request event into the one shape the prompt card
   * renders, or null when it is not a clarify/approval the user must answer.
   *
   * Args:
   *   m: {view:'gatewayRequest', method, params, id} or {view:'gatewayEvent', type, payload, sessionId}.
   *
   * Returns: {kind, questions?|approval?, via, sessionId} or null. `via` is how to answer: {frame:id}
   *   replies to the server request with a JSON-RPC response; {rpc, params} calls an *.respond
   *   method with the params pre-filled to contract shape.
   */
  const normalizeGatewayPrompt = (m) => {
    const p = m.params ?? m.payload ?? {};
    const sessionId = m.sessionId ?? p.session_id ?? null;
    if (m.view === 'gatewayRequest') {
      if (m.method === 'clarify')
        return {
          kind: 'clarify',
          questions: clarifyQuestions(p),
          via: { frame: m.id },
          sessionId,
        };
      if (m.method === 'approval')
        return {
          kind: 'approval',
          approval: approvalInfo(p, sessionId),
          via: { frame: m.id },
          sessionId,
        };
      return null;
    }
    if (m.type === 'clarify.request')
      return {
        kind: 'clarify',
        questions: clarifyQuestions(p),
        // The canonical clarify.respond fence {session_id, execution_generation, prompt_id,
        // answer} — all four required (canonical.py:357-371); the event carries the first three.
        via: { rpc: 'clarify.respond', params: { session_id: sessionId, ...promptIds(p) } },
        sessionId,
      };
    if (m.type === 'approval.request') {
      const approval = approvalInfo(p, sessionId);
      return {
        kind: 'approval',
        approval,
        // ApprovalRespondParams is extra="forbid": {session_id, choice?, all?, request_id?,
        // profile?} ONLY — the fence keys prompt_id/execution_generation are error 4000 (G2), and
        // the event's prompt_id maps to the contract's request_id.
        via: {
          rpc: 'approval.respond',
          params: {
            session_id: sessionId,
            ...(approval.requestId != null ? { request_id: approval.requestId } : {}),
          },
        },
        sessionId,
      };
    }
    return null;
  };

  /**
   * Enqueues one prompt card (FIFO, A4/G10): a collision waits instead of dropping — the old
   * single-slot check silently discarded the second ask. A frame id or approval request id already
   * queued is a re-delivery (the resume replays open_requests "as if they had just arrived",
   * server_requests.py:15-19) — it never double-enqueues. A new card supersedes a stale
   * cancelled-approval note.
   */
  const enqueueGatewayPrompt = (prompt) => {
    const frame = prompt.via?.frame;
    const rid = prompt.approval?.requestId;
    if (frame != null && gwPrompts.some((p) => p.via?.frame === frame)) return;
    if (rid != null && gwPrompts.some((p) => p.approval?.requestId === rid)) return;
    gwApprovalNote = null;
    gwPrompts.push(prompt);
  };

  /** True when a queued prompt belongs on this screen (A4): the sidekick's chat:true stamp (B3),
   *  a session/thread match (restored prompts carry the thread they were queued for), or no real
   *  session open — nothing to scope against, so a new chat's own asks are its own. Otherwise the
   *  card waits in the queue until its session opens (G10: prompts are never scoped out of view,
   *  they wait for it). */
  const promptScoped = (p) =>
    p.chat === true ||
    (p.threadId != null && p.threadId === thread) ||
    (p.sessionId != null && p.sessionId === thread) ||
    !thread ||
    thread === 'new' ||
    thread === 'local';

  /** The queue's head that belongs on this screen (A4), or null. */
  const scopedPrompt = () => gwPrompts.find(promptScoped) ?? null;

  /** A7/G5: re-delivers a resume snapshot's pending state — live.openRequests as frames scoped to
   *  the session being opened, live.pendingApproval as an approval card keyed on its request_id.
   *  The frame id is gone after a reconnect, so the card answers through approval.respond
   *  {session_id, request_id, choice} — the RPC exists for exactly this (prompt_voice.py:345). */
  const restoreGatewayPrompts = (live, sid) => {
    for (const o of Array.isArray(live.openRequests) ? live.openRequests : []) {
      if (!o || o.id == null || o.method == null) continue;
      const prompt = normalizeGatewayPrompt({
        view: 'gatewayRequest',
        method: o.method,
        params: o.params ?? {},
        id: o.id,
      });
      if (prompt) enqueueGatewayPrompt({ ...prompt, threadId: sid });
    }
    const pa = live.pendingApproval;
    if (pa && typeof pa === 'object' && !Array.isArray(pa)) {
      enqueueGatewayPrompt({
        kind: 'approval',
        approval: approvalInfo(pa, sid),
        via: {
          rpc: 'approval.respond',
          params: {
            session_id: sid,
            ...(pa.request_id != null ? { request_id: pa.request_id } : {}),
          },
        },
        sessionId: sid,
        threadId: sid,
      });
    }
  };

  /**
   * Answers a clarify. The frame path settles the batch with {answers, outcome:'submitted'} — the
   * contract's shape (§1.1); a batch first rides a per-question clarify.lock
   * {request_id:<frame id>, question_id, answer} so the server holds the full answer set even if
   * the settle races (G3 — the last lock resolves the batch, prompt_voice.py:267-288). The RPC
   * path (clarify.request events carry one question per event) takes that question's answer
   * through the generation-fenced clarify.respond — never an arbitrary first value (G3).
   */
  const answerClarify = (prompt, answers) => {
    // Empty answers (untouched questions, deselected multi-selects) do not ride.
    const out = {};
    for (const [k, v] of Object.entries(answers)) if (v != null && v !== '') out[k] = v;
    if (prompt.via.frame) {
      if (prompt.questions.length > 1)
        for (const q of prompt.questions) {
          const a = out[q.qid];
          if (a == null) continue;
          send({
            type: 'hermes_gateway',
            method: 'clarify.lock',
            params: { request_id: prompt.via.frame, question_id: q.qid, answer: a },
            echo: 'clarifylock',
          });
        }
      send({
        type: 'hermes_gateway',
        action: 'respond',
        id: prompt.via.frame,
        result: { answers: out, outcome: 'submitted' },
      });
    } else {
      const qid = prompt.questions[0]?.qid ?? null;
      send({
        type: 'hermes_gateway',
        method: prompt.via.rpc,
        params: {
          ...prompt.via.params,
          answer: (qid != null && out[qid]) || Object.values(out)[0] || '',
        },
        echo: 'clarify',
      });
    }
    gwPrompts = gwPrompts.filter((p) => p !== prompt);
    renderPane();
  };

  /**
   * Answers an approval. The frame result is {choice, all?} — the gateway reads result.choice and
   * defaults anything else to "deny" (tui_gateway/server.py:729-731:
   * `choice = str(result.get("choice") or "deny")`, `resolve_all = bool(result.get("all"))`), so
   * the old {value: choice} shape silently denied every card (G1 — the critical bug this fixes).
   * The RPC path carries only ApprovalRespondParams' keys {session_id, choice?, all?, request_id?,
   * profile?} — extra="forbid", so a stray prompt_id/execution_generation is error 4000 (G2).
   */
  const answerApproval = (prompt, choice, all = false) => {
    if (prompt.via.frame)
      send({
        type: 'hermes_gateway',
        action: 'respond',
        id: prompt.via.frame,
        result: all ? { choice, all: true } : { choice },
      });
    else
      send({
        type: 'hermes_gateway',
        method: prompt.via.rpc,
        params: { ...prompt.via.params, choice, ...(all ? { all: true } : {}) },
        echo: 'approval',
      });
    // An all:true answer resolves every pending approval (resolve_all), so the whole approval
    // queue goes with it — their frames are withdrawn by request.cancel either way (§1.2).
    gwPrompts = all
      ? gwPrompts.filter((p) => p.kind !== 'approval')
      : gwPrompts.filter((p) => p !== prompt);
    renderPane();
  };

  /**
   * The clarify/approval card the gateway is waiting on, drawn at the foot of the transcript: the
   * queue's scoped head (A4), the "another question is waiting" hint when more are queued, and the
   * cancelled-not-refused note when approval.cancelled dropped cards (A5). Clarify choices are
   * buttons — a lone single-select answers on click, multi_select toggles and answers as a JSON
   * array string of the selected labels (≥2 selections enable Send, §4.3); a batch fills, locks
   * each answered question, then settles. Approval offers the gateway's choices as buttons
   * answering {choice, all?} — the shape the gateway reads (tui_gateway/server.py:729-731) — plus
   * Deny all / Allow all when a replay shows several pending approvals.
   *
   * Returns: an array of elements, or null when there is nothing to show.
   */
  const gatewayPromptCard = () => {
    const parts = [];
    const pr = scopedPrompt();
    if (pr) {
      if (pr.kind === 'clarify') {
        const answers = pr.answers || (pr.answers = {});
        const sel = pr.sel || (pr.sel = {}); // qid -> selected labels, for multi_select toggles
        const single = pr.questions.length === 1;
        const qRow = (q, i) => {
          const multi = q.multiSelect;
          const chosen = multi ? (sel[q.qid] ?? (sel[q.qid] = [])) : null;
          return el(
            'div',
            { class: 'hz-clarify-q' },
            el('p', { class: 'hz-card-title', text: q.question || `Question ${i + 1}` }),
            el(
              'div',
              { class: 'hz-clarify-choices' },
              ...q.choices.map((c) =>
                el('button', {
                  class: `px btn ghost mini${
                    multi
                      ? chosen.includes(c)
                        ? ' hz-btn-primary'
                        : ''
                      : answers[q.qid] === c
                        ? ' hz-btn-primary'
                        : ''
                  }`,
                  ...(multi ? { 'aria-pressed': chosen.includes(c) ? 'true' : 'false' } : {}),
                  type: 'button',
                  text: c,
                  onclick: () => {
                    if (multi) {
                      // Toggles accumulate; the wire's answer is a JSON array string of the
                      // selected labels (clarify_gateway.py:213-231), sent with Send.
                      const at = chosen.indexOf(c);
                      if (at >= 0) chosen.splice(at, 1);
                      else chosen.push(c);
                      answers[q.qid] = chosen.length ? JSON.stringify(chosen) : '';
                      renderPane();
                      return;
                    }
                    answers[q.qid] = c;
                    if (single) answerClarify(pr, answers);
                    else renderPane();
                  },
                }),
              ),
            ),
            // The free-text field is single-select's: a multi-select answer is a label array.
            multi
              ? null
              : el('input', {
                  class: 'px input hz-clarify-input',
                  type: 'text',
                  placeholder: 'or type an answer…',
                  'aria-label': q.question || 'Answer',
                  oninput: (ev) => {
                    answers[q.qid] = ev.target.value;
                  },
                  onkeydown: (ev) => {
                    if (ev.key === 'Enter' && ev.target.value.trim()) {
                      answers[q.qid] = ev.target.value.trim();
                      answerClarify(pr, answers);
                    }
                  },
                }),
          );
        };
        // A multi-select question needs ≥2 selections before Send (§4.3).
        const multiReady = pr.questions.every(
          (q) => !q.multiSelect || (sel[q.qid] ?? []).length >= 2,
        );
        parts.push(
          el(
            'div',
            { class: 'hz-card hz-gateway-prompt hz-clarify-card' },
            el('p', {
              class: 'hz-card-title',
              text: pr.questions.length > 1 ? 'The agent has questions' : 'The agent is asking',
            }),
            ...pr.questions.map(qRow),
            pr.questions.length > 1 || pr.questions[0]?.multiSelect
              ? el('button', {
                  class: 'px btn ghost mini hz-btn-primary',
                  type: 'button',
                  text: 'Send answers',
                  disabled: multiReady ? undefined : true,
                  onclick: () => {
                    if (!multiReady) return;
                    answerClarify(pr, answers);
                  },
                })
              : null,
          ),
        );
      } else {
        const a = pr.approval;
        // A3/G4: tell the backend the card is on screen so its timeout clock starts — once per
        // request_id, via the generic RPC passthrough, silent on failure (the ack is a courtesy
        // clock-starter; a reaped session answers not_found, which is fine — R4).
        if (a.requestId != null && a.sessionId != null && !gwApprovalAcked.has(a.requestId)) {
          gwApprovalAcked.add(a.requestId);
          send(
            {
              type: 'hermes_gateway',
              method: 'approval.received',
              params: { session_id: a.sessionId, request_id: a.requestId },
            },
            () => {},
          );
        }
        // A replay showing several pending approvals offers the batch answers riding all:true (§1.2).
        const batchApprovals = gwPrompts.filter((p) => p.kind === 'approval');
        const allowChoice =
          batchApprovals.length > 1
            ? (a.choices.find((c) => c === 'always') ??
              a.choices.find((c) => c === 'session') ??
              a.choices.find((c) => c !== 'deny') ??
              null)
            : null;
        parts.push(
          el(
            'div',
            { class: 'hz-card hz-gateway-prompt hz-approval-card' },
            el('p', { class: 'hz-card-title', text: 'Approval required' }),
            a.description ? el('p', { class: 'hz-note', text: a.description }) : null,
            a.command ? el('code', { class: 'hz-approval-cmd', text: a.command }) : null,
            el(
              'div',
              { class: 'hz-approval-actions' },
              ...a.choices.map((c) =>
                el('button', {
                  class: `px btn ghost mini${c === 'once' || c === 'deny' ? ' hz-btn-primary' : ''}`,
                  type: 'button',
                  text: c,
                  onclick: () => answerApproval(pr, c),
                }),
              ),
              batchApprovals.length > 1
                ? el('button', {
                    class: 'px btn ghost mini',
                    type: 'button',
                    text: 'Deny all',
                    onclick: () => answerApproval(pr, 'deny', true),
                  })
                : null,
              allowChoice
                ? el('button', {
                    class: 'px btn ghost mini',
                    type: 'button',
                    text: 'Allow all',
                    onclick: () => answerApproval(pr, allowChoice, true),
                  })
                : null,
            ),
          ),
        );
      }
      if (gwPrompts.length > 1)
        parts.push(
          el('p', { class: 'hz-note hz-prompt-waiting', text: 'Another question is waiting…' }),
        );
    }
    if (gwApprovalNote)
      parts.push(
        el('p', {
          class: 'hz-note hz-approval-cancelled',
          'data-k': 'approval-cancelled',
          text: gwApprovalNote,
        }),
      );
    return parts.length ? parts : null;
  };

  // The live reply bubble's text container, captured on render so streaming chunks can update it
  // in place; a full pane rebuild per chunk is what made streaming jank.
  let streamNode = null;

  /**
   * The turn in flight: the user's message as it was sent and the agent's reply as it streams in,
   * drawn as transcript bubbles so a conversation reads live instead of appearing whole at once.
   *
   * Returns: an array of bubble elements; empty between turns.
   */
  const streamingTurn = () => {
    const parts = [];
    if (chat.pendingText)
      parts.push(
        el(
          'div',
          { class: 'hz-bubble hz-bubble-user' },
          el('div', { class: 'hz-bubble-text md-body' }, ...renderMarkdown(chat.pendingText)),
        ),
      );
    if (chat.streaming) {
      const body = el(
        'div',
        { class: 'hz-bubble-text md-body' },
        ...renderMarkdown(chat.streaming),
      );
      streamNode = body;
      parts.push(el('div', { class: 'hz-bubble hz-bubble-assistant hz-bubble-streaming' }, body));
    } else {
      streamNode = null;
    }
    return parts;
  };

  /** The message builder for one send in the open conversation (new chat, local or a session). */
  const chatMsg = (text) => ({
    type: 'agent_console',
    view: 'chatSend',
    provider,
    text,
    ...(attachments.length ? { attachments } : {}),
    ...(thread && thread !== 'new' && thread !== 'local' ? { sessionId: thread } : {}),
    ...(provider === 'hermes' && thread === 'new' ? { profile: newChatProfile || undefined } : {}),
    ...(execMode === 'phone' ? { execMode: 'phone' } : {}),
  });

  /** The conversation column of the Chat tab: a new-chat draft, a local conversation or a thread. */
  const mainColumn = () => {
    // The Chat tab is the only conversation surface, so with nothing picked yet it opens a fresh
    // session — a null thread means "new" here (the old welcome screen went away with the split).
    const t = thread ?? 'new';
    if (t === 'new') {
      const names = capabilitiesOf(provider)?.profiles
        ? (cache.get('profiles')?.data?.profiles ?? [])
        : [];
      return el(
        'div',
        { class: 'hz-main' },
        el(
          'div',
          { class: 'hz-thread-head' },
          el('h3', {
            class: 'hz-card-title',
            text: `New chat — ${activeProvider()?.label ?? provider}`,
          }),
          names.length > 1
            ? el(
                'label',
                { class: 'hz-picker' },
                el('span', { class: 'hz-picker-label', text: 'Profile' }),
                el(
                  'select',
                  {
                    'aria-label': 'Profile',
                    onchange: (ev) => {
                      newChatProfile = ev.target.value;
                    },
                  },
                  el('option', { value: '', selected: newChatProfile === '' }, 'CLI default'),
                  ...names.map((p) =>
                    el(
                      'option',
                      { value: p.name, selected: newChatProfile === p.name },
                      `${p.current ? '◆ ' : ''}${p.name}`,
                    ),
                  ),
                ),
              )
            : null,
        ),
        el(
          'div',
          { class: 'hz-transcript' },
          el('p', {
            class: 'hz-note',
            text:
              thread2Note(provider) ??
              'Your first message starts the session — it appears in the sidebar once the agent replies.',
          }),
          ...streamingTurn(),
          chatNotes(),
          gatewayPromptCard(),
          gatewayStatusLine(),
          gatewayTaskStrip(),
        ),
        composerDock({ msg: chatMsg }),
      );
    }
    if (t === 'local') {
      return el(
        'div',
        { class: 'hz-main' },
        el(
          'div',
          { class: 'hz-thread-head' },
          el('h3', { class: 'hz-card-title', text: 'Conversation' }),
        ),
        el(
          'div',
          { class: 'hz-transcript' },
          ...localConv.map(bubble),
          ...streamingTurn(),
          chatNotes(),
          gatewayPromptCard(),
          gatewayStatusLine(),
          gatewayTaskStrip(),
        ),
        composerDock({ msg: chatMsg }),
      );
    }
    return el(
      'div',
      { class: 'hz-main' },
      frame(`session:${provider}:${t}`, 'No transcript.', (d) =>
        el(
          'div',
          { class: 'hz-transcript' },
          ...(d.messages ?? []).map(bubble),
          (d.messages ?? []).length === 0
            ? el('p', {
                class: 'hz-note',
                text: 'This session has no recorded messages — say hello below.',
              })
            : null,
          ...streamingTurn(),
          chatNotes(),
          gatewayPromptCard(),
          gatewayStatusLine(),
          gatewayTaskStrip(),
        ),
      ),
      composerDock({ msg: chatMsg }),
    );
  };

  /** The new-chat note: single-shot providers keep the conversation in the pane, not a session. */
  const thread2Note = (id) =>
    capabilitiesOf(id)?.chat
      ? id === 'hermes'
        ? null
        : 'One-shot provider: the conversation stays in this pane until you reload.'
      : null;

  // ----- the details column -----
  /** The active provider's status card: presence plus whatever its status view reports. */
  const statusCard = () =>
    el(
      'section',
      { class: 'hz-card' },
      el('h3', { class: 'hz-card-title', text: 'Status' }),
      frame(`status:${provider}`, '', (m) => {
        const p = m.presence ?? {};
        const s = m.status ?? {};
        const items = [];
        if (p.found)
          items.push(
            el(
              'span',
              { class: 'hz-status-item' },
              'Installed: ',
              pill(p.version ? `v${p.version}` : 'yes', 'ok'),
            ),
          );
        else
          items.push(
            el(
              'span',
              { class: 'hz-status-item' },
              'Installed: ',
              pill('not found', 'bad'),
              m.hint ? el('span', { class: 'hz-note-sub', text: ` ${m.hint}` }) : null,
            ),
          );
        if (s.gatewayRunning !== undefined)
          items.push(
            el(
              'span',
              { class: 'hz-status-item' },
              'Gateway: ',
              pill(s.gatewayRunning ? 'running' : 'stopped', s.gatewayRunning ? 'ok' : 'bad'),
            ),
          );
        if (s.pid) items.push(el('span', { class: 'hz-status-item', text: `PID ${s.pid}` }));
        if (s.heartbeat) items.push(el('span', { class: 'hz-status-item', text: s.heartbeat }));
        if (s.sessionsOnDisk !== undefined)
          items.push(
            el('span', { class: 'hz-status-item', text: `${s.sessionsOnDisk} sessions on disk` }),
          );
        if (s.sessionFiles !== undefined)
          items.push(
            el('span', { class: 'hz-status-item', text: `${s.sessionFiles} session files` }),
          );
        if (s.skills !== undefined)
          items.push(el('span', { class: 'hz-status-item', text: `${s.skills} skills` }));
        return el('div', { class: 'hz-status' }, ...items);
      }),
    );

  // ----- the remote pairing QR ---------------------------------------------------------------
  // The sidecar renders the LAN pairing QR with qrcode-generator (MIT license, (c) 2009 Kazuhiko
  // Arase) and hands the panel the SVG string; the remote URL only arrives as text (contract C2),
  // so the panel encodes it itself. Everything below is a compact port of that library's byte-
  // mode / EC-M path — same GF(256) tables, same version auto-pick, same mask scoring, same
  // Latin-1 byte conversion (charCodeAt & 0xff, NOT UTF-8) — and the sidecar tests pin the port
  // against the library itself, so the two QRs stay interchangeable.

  const QR_EXP = (() => {
    const table = new Array(256);
    for (let i = 0; i < 8; i += 1) table[i] = 1 << i;
    for (let i = 8; i < 256; i += 1)
      table[i] = table[i - 4] ^ table[i - 5] ^ table[i - 6] ^ table[i - 8];
    return table;
  })();
  const QR_LOG = (() => {
    const table = new Array(256);
    for (let i = 0; i < 255; i += 1) table[QR_EXP[i]] = i;
    return table;
  })();

  /** Discrete log base 2 in GF(256) — the library's QRMath.glog. */
  const qrGlog = (n) => {
    if (n < 1) throw new Error(`glog(${n})`);
    return QR_LOG[n];
  };

  /** Exponent in GF(256), wrapping n into range — the library's QRMath.gexp. */
  const qrGexp = (n) => {
    while (n < 0) n += 255;
    while (n >= 256) n -= 255;
    return QR_EXP[n];
  };

  /** Strips leading zeros and appends `shift` zero coefficients — the library's qrPolynomial ctor. */
  const qrPoly = (num, shift = 0) => {
    let offset = 0;
    while (offset < num.length && num[offset] == 0) offset += 1;
    const poly = new Array(num.length - offset + shift);
    for (let i = 0; i < num.length - offset; i += 1) poly[i] = num[i + offset];
    return poly;
  };

  /** Product of two GF(256) polynomials — XOR-convolution through the log/exp tables. */
  const qrPolyMul = (a, b) => {
    const num = new Array(a.length + b.length - 1);
    for (let i = 0; i < a.length; i += 1)
      for (let j = 0; j < b.length; j += 1) num[i + j] ^= qrGexp(qrGlog(a[i]) + qrGlog(b[j]));
    return qrPoly(num);
  };

  /** Remainder of a by b over GF(256), recursing like the library's qrPolynomial.mod. */
  const qrPolyMod = (a, b) => {
    if (a.length - b.length < 0) return a;
    const ratio = qrGlog(a[0]) - qrGlog(b[0]);
    const num = new Array(a.length);
    for (let i = 0; i < a.length; i += 1) num[i] = a[i];
    for (let i = 0; i < b.length; i += 1) num[i] ^= qrGexp(qrGlog(b[i]) + ratio);
    return qrPolyMod(qrPoly(num), b);
  };

  /** The Reed-Solomon generator polynomial for `ecCount` EC codewords (getErrorCorrectPolynomial). */
  const qrEcPoly = (ecCount) => {
    let a = [1];
    for (let i = 0; i < ecCount; i += 1) a = qrPolyMul(a, [1, qrGexp(i)]);
    return a;
  };

  /** M-level Reed-Solomon block rows — [count, totalCodewords, dataCodewords] triples per
      version 1-40, verbatim from the library's RS_BLOCK_TABLE (its M slice). */
  const QR_RS_M = [
    [1, 26, 16],
    [1, 44, 28],
    [1, 70, 44],
    [2, 50, 32],
    [2, 67, 43],
    [4, 43, 27],
    [4, 49, 31],
    [2, 60, 38, 2, 61, 39],
    [3, 58, 36, 2, 59, 37],
    [4, 69, 43, 1, 70, 44],
    [1, 80, 50, 4, 81, 51],
    [6, 58, 36, 2, 59, 37],
    [8, 59, 37, 1, 60, 38],
    [4, 64, 40, 5, 65, 41],
    [5, 65, 41, 5, 66, 42],
    [7, 73, 45, 3, 74, 46],
    [10, 74, 46, 1, 75, 47],
    [9, 69, 43, 4, 70, 44],
    [3, 70, 44, 11, 71, 45],
    [3, 67, 41, 13, 68, 42],
    [17, 68, 42],
    [17, 74, 46],
    [4, 75, 47, 14, 76, 48],
    [6, 73, 45, 14, 74, 46],
    [8, 75, 47, 13, 76, 48],
    [19, 74, 46, 4, 75, 47],
    [22, 73, 45, 3, 74, 46],
    [3, 73, 45, 23, 74, 46],
    [21, 73, 45, 7, 74, 46],
    [19, 75, 47, 10, 76, 48],
    [2, 74, 46, 29, 75, 47],
    [10, 74, 46, 23, 75, 47],
    [14, 74, 46, 21, 75, 47],
    [14, 74, 46, 23, 75, 47],
    [12, 75, 47, 26, 76, 48],
    [6, 75, 47, 34, 76, 48],
    [29, 74, 46, 14, 75, 47],
    [13, 74, 46, 32, 75, 47],
    [40, 75, 47, 7, 76, 48],
    [18, 75, 47, 31, 76, 48],
  ];

  /** Alignment-pattern centres per version — the library's PATTERN_POSITION_TABLE. */
  const QR_ALIGN = [
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
    [6, 30, 54],
    [6, 32, 58],
    [6, 34, 62],
    [6, 26, 46, 66],
    [6, 26, 48, 70],
    [6, 26, 50, 74],
    [6, 30, 54, 78],
    [6, 30, 56, 82],
    [6, 30, 58, 86],
    [6, 34, 62, 90],
    [6, 28, 50, 72, 94],
    [6, 26, 50, 74, 98],
    [6, 30, 54, 78, 102],
    [6, 28, 54, 80, 106],
    [6, 32, 58, 84, 110],
    [6, 30, 58, 86, 114],
    [6, 34, 62, 90, 118],
    [6, 26, 50, 74, 98, 122],
    [6, 30, 54, 78, 102, 126],
    [6, 26, 52, 78, 104, 130],
    [6, 30, 56, 82, 108, 134],
    [6, 34, 60, 86, 112, 138],
    [6, 30, 58, 86, 114, 142],
    [6, 34, 62, 90, 118, 146],
    [6, 30, 54, 78, 102, 126, 150],
    [6, 24, 50, 76, 102, 128, 154],
    [6, 28, 54, 80, 106, 132, 158],
    [6, 32, 58, 84, 110, 136, 162],
    [6, 26, 54, 82, 110, 138, 166],
    [6, 30, 58, 86, 114, 142, 170],
  ];

  /** Expands a version's M-level row into { totalCount, dataCount } blocks (getRSBlocks). */
  const qrRsBlocks = (typeNumber) => {
    const row = QR_RS_M[typeNumber - 1];
    const blocks = [];
    for (let i = 0; i < row.length / 3; i += 1)
      for (let j = 0; j < row[i * 3]; j += 1)
        blocks.push({ totalCount: row[i * 3 + 1], dataCount: row[i * 3 + 2] });
    return blocks;
  };

  /** MSB-first bit sink — the library's qrBitBuffer. */
  const qrBitBuffer = () => {
    const buffer = [];
    let length = 0;
    const putBit = (bit) => {
      const index = Math.floor(length / 8);
      if (buffer.length <= index) buffer.push(0);
      if (bit) buffer[index] |= 0x80 >>> (length % 8);
      length += 1;
    };
    return {
      getBuffer: () => buffer,
      getLengthInBits: () => length,
      put: (num, len) => {
        for (let i = 0; i < len; i += 1) putBit(((num >>> (len - i - 1)) & 1) === 1);
      },
      putBit,
    };
  };

  /** Interleaves data + EC codewords across the RS blocks — the library's createBytes. */
  const qrCreateBytes = (source, rsBlocks) => {
    let offset = 0;
    let maxDcCount = 0;
    let maxEcCount = 0;
    const dcdata = new Array(rsBlocks.length);
    const ecdata = new Array(rsBlocks.length);
    for (let r = 0; r < rsBlocks.length; r += 1) {
      const dcCount = rsBlocks[r].dataCount;
      const ecCount = rsBlocks[r].totalCount - dcCount;
      maxDcCount = Math.max(maxDcCount, dcCount);
      maxEcCount = Math.max(maxEcCount, ecCount);
      dcdata[r] = new Array(dcCount);
      for (let i = 0; i < dcCount; i += 1) dcdata[r][i] = 0xff & source[i + offset];
      offset += dcCount;
      const rsPoly = qrEcPoly(ecCount);
      const modPoly = qrPolyMod(qrPoly(dcdata[r], rsPoly.length - 1), rsPoly);
      ecdata[r] = new Array(rsPoly.length - 1);
      for (let i = 0; i < ecdata[r].length; i += 1) {
        const modIndex = i + modPoly.length - ecdata[r].length;
        ecdata[r][i] = modIndex >= 0 ? modPoly[modIndex] : 0;
      }
    }
    let totalCodeCount = 0;
    for (const block of rsBlocks) totalCodeCount += block.totalCount;
    const data = new Array(totalCodeCount);
    let index = 0;
    for (let i = 0; i < maxDcCount; i += 1)
      for (let r = 0; r < rsBlocks.length; r += 1)
        if (i < dcdata[r].length) data[index++] = dcdata[r][i];
    for (let i = 0; i < maxEcCount; i += 1)
      for (let r = 0; r < rsBlocks.length; r += 1)
        if (i < ecdata[r].length) data[index++] = ecdata[r][i];
    return data;
  };

  /** Byte-mode codewords for one version: mode + count + payload + terminator + padding, then
      the RS interleave — the library's qr8BitByte + createData, with its Latin-1 byte conversion. */
  const qrCreateData = (typeNumber, text) => {
    const bytes = [];
    for (let i = 0; i < text.length; i += 1) bytes.push(text.charCodeAt(i) & 0xff);
    const rsBlocks = qrRsBlocks(typeNumber);
    const buffer = qrBitBuffer();
    buffer.put(4, 4); // MODE_8BIT_BYTE.
    buffer.put(bytes.length, typeNumber < 10 ? 8 : 16); // the byte-mode count indicator width.
    for (const byte of bytes) buffer.put(byte, 8);
    let totalDataCount = 0;
    for (const block of rsBlocks) totalDataCount += block.dataCount;
    if (buffer.getLengthInBits() > totalDataCount * 8) throw new Error('code length overflow');
    if (buffer.getLengthInBits() + 4 <= totalDataCount * 8) buffer.put(0, 4); // terminator.
    while (buffer.getLengthInBits() % 8 !== 0) buffer.putBit(false);
    for (
      let pad = 0xec;
      buffer.getLengthInBits() < totalDataCount * 8;
      pad = pad === 0xec ? 0x11 : 0xec
    )
      buffer.put(pad, 8);
    return qrCreateBytes(buffer.getBuffer(), rsBlocks);
  };

  const QR_G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | 1;
  const QR_G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | 1;
  const QR_G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);

  /** Bit-length helper for the BCH arithmetic — the library's getBCHDigit. */
  const qrBchDigit = (data) => {
    let digit = 0;
    while (data !== 0) {
      digit += 1;
      data >>>= 1;
    }
    return digit;
  };

  /** Format-information BCH(15,5) with the G15 mask — QRUtil.getBCHTypeInfo. */
  const qrBchTypeInfo = (data) => {
    let d = data << 10;
    while (qrBchDigit(d) - qrBchDigit(QR_G15) >= 0)
      d ^= QR_G15 << (qrBchDigit(d) - qrBchDigit(QR_G15));
    return ((data << 10) | d) ^ QR_G15_MASK;
  };

  /** Version-information BCH(18,6) — QRUtil.getBCHTypeNumber. */
  const qrBchTypeNumber = (data) => {
    let d = data << 12;
    while (qrBchDigit(d) - qrBchDigit(QR_G18) >= 0)
      d ^= QR_G18 << (qrBchDigit(d) - qrBchDigit(QR_G18));
    return (data << 12) | d;
  };

  /** The eight mask conditions, verbatim from QRUtil.getMaskFunction. */
  const qrMaskFunc = (maskPattern) => {
    switch (maskPattern) {
      case 0:
        return (i, j) => (i + j) % 2 === 0;
      case 1:
        return (i, j) => i % 2 === 0;
      case 2:
        return (i, j) => j % 3 === 0;
      case 3:
        return (i, j) => (i + j) % 3 === 0;
      case 4:
        return (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0;
      case 5:
        return (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0;
      case 6:
        return (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0;
      default:
        return (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0;
    }
  };

  /**
   * Builds the module grid for a version + mask: finder, alignment and timing patterns, format
   * and version info, then the masked data placement — the library's makeImpl and its helpers.
   *
   * Args:
   *   typeNumber — 1-40.
   *   data — the interleaved codewords from qrCreateData.
   *   maskPattern — 0-7.
   *   test — true writes the format/version bits as light (the mask-scoring pass).
   * Returns: the count-by-count grid of booleans.
   */
  const qrBuildMatrix = (typeNumber, data, maskPattern, test) => {
    const count = typeNumber * 4 + 17;
    const modules = Array.from({ length: count }, () => new Array(count).fill(null));
    const probe = (row, col) => {
      for (let r = -1; r <= 7; r += 1) {
        if (row + r <= -1 || count <= row + r) continue;
        for (let c = -1; c <= 7; c += 1) {
          if (col + c <= -1 || count <= col + c) continue;
          modules[row + r][col + c] =
            (0 <= r && r <= 6 && (c === 0 || c === 6)) ||
            (0 <= c && c <= 6 && (r === 0 || r === 6)) ||
            (2 <= r && r <= 4 && 2 <= c && c <= 4);
        }
      }
    };
    probe(0, 0);
    probe(count - 7, 0);
    probe(0, count - 7);
    const positions = QR_ALIGN[typeNumber - 1];
    for (const row of positions)
      for (const col of positions) {
        if (modules[row][col] !== null) continue;
        for (let r = -2; r <= 2; r += 1)
          for (let c = -2; c <= 2; c += 1)
            modules[row + r][col + c] =
              r === -2 || r === 2 || c === -2 || c === 2 || (r === 0 && c === 0);
      }
    for (let r = 8; r < count - 8; r += 1) if (modules[r][6] === null) modules[r][6] = r % 2 === 0;
    for (let c = 8; c < count - 8; c += 1) if (modules[6][c] === null) modules[6][c] = c % 2 === 0;
    const infoBits = qrBchTypeInfo(maskPattern); // the M level is 0 in the library's enum.
    for (let i = 0; i < 15; i += 1) {
      const mod = !test && ((infoBits >> i) & 1) === 1;
      if (i < 6) modules[i][8] = mod;
      else if (i < 8) modules[i + 1][8] = mod;
      else modules[count - 15 + i][8] = mod;
    }
    for (let i = 0; i < 15; i += 1) {
      const mod = !test && ((infoBits >> i) & 1) === 1;
      if (i < 8) modules[8][count - i - 1] = mod;
      else if (i < 9) modules[8][15 - i - 1 + 1] = mod;
      else modules[8][15 - i - 1] = mod;
    }
    modules[count - 8][8] = !test; // the always-dark module.
    if (typeNumber >= 7) {
      const versionBits = qrBchTypeNumber(typeNumber);
      for (let i = 0; i < 18; i += 1) {
        const mod = !test && ((versionBits >> i) & 1) === 1;
        modules[Math.floor(i / 3)][(i % 3) + count - 8 - 3] = mod;
        modules[(i % 3) + count - 8 - 3][Math.floor(i / 3)] = mod;
      }
    }
    const mask = qrMaskFunc(maskPattern);
    let inc = -1;
    let row = count - 1;
    let bitIndex = 7;
    let byteIndex = 0;
    for (let col = count - 1; col > 0; col -= 2) {
      if (col === 6) col -= 1; // the timing column.
      for (;;) {
        for (let c = 0; c < 2; c += 1) {
          if (modules[row][col - c] === null) {
            let dark = byteIndex < data.length && ((data[byteIndex] >>> bitIndex) & 1) === 1;
            if (mask(row, col - c)) dark = !dark;
            modules[row][col - c] = dark;
            bitIndex -= 1;
            if (bitIndex === -1) {
              byteIndex += 1;
              bitIndex = 7;
            }
          }
        }
        row += inc;
        if (row < 0 || count <= row) {
          row -= inc;
          inc = -inc;
          break;
        }
      }
    }
    return modules;
  };

  /** The mask penalty score, all four levels (QRUtil.getLostPoint), over a built grid. */
  const qrLostPoint = (modules) => {
    const count = modules.length;
    const isDark = (row, col) => modules[row][col];
    let lost = 0;
    for (let row = 0; row < count; row += 1)
      for (let col = 0; col < count; col += 1) {
        let same = 0;
        const dark = isDark(row, col);
        for (let r = -1; r <= 1; r += 1) {
          if (row + r < 0 || count <= row + r) continue;
          for (let c = -1; c <= 1; c += 1) {
            if (col + c < 0 || count <= col + c) continue;
            if (r === 0 && c === 0) continue;
            if (dark === isDark(row + r, col + c)) same += 1;
          }
        }
        if (same > 5) lost += 3 + same - 5;
      }
    for (let row = 0; row < count - 1; row += 1)
      for (let col = 0; col < count - 1; col += 1) {
        let n = 0;
        if (isDark(row, col)) n += 1;
        if (isDark(row + 1, col)) n += 1;
        if (isDark(row, col + 1)) n += 1;
        if (isDark(row + 1, col + 1)) n += 1;
        if (n === 0 || n === 4) lost += 3;
      }
    for (let row = 0; row < count; row += 1)
      for (let col = 0; col < count - 6; col += 1)
        if (
          isDark(row, col) &&
          !isDark(row, col + 1) &&
          isDark(row, col + 2) &&
          isDark(row, col + 3) &&
          isDark(row, col + 4) &&
          !isDark(row, col + 5) &&
          isDark(row, col + 6)
        )
          lost += 40;
    for (let col = 0; col < count; col += 1)
      for (let row = 0; row < count - 6; row += 1)
        if (
          isDark(row, col) &&
          !isDark(row + 1, col) &&
          isDark(row + 2, col) &&
          isDark(row + 3, col) &&
          isDark(row + 4, col) &&
          !isDark(row + 5, col) &&
          isDark(row + 6, col)
        )
          lost += 40;
    let darkCount = 0;
    for (let col = 0; col < count; col += 1)
      for (let row = 0; row < count; row += 1) if (isDark(row, col)) darkCount += 1;
    lost += (Math.abs((100 * darkCount) / count / count - 50) / 5) * 10;
    return lost;
  };

  /** The smallest version whose M-level capacity fits the payload — the library's make() pick. */
  const qrAutoVersion = (byteLength) => {
    for (let typeNumber = 1; typeNumber < 40; typeNumber += 1) {
      const bits = 4 + (typeNumber < 10 ? 8 : 16) + byteLength * 8;
      let total = 0;
      for (const block of qrRsBlocks(typeNumber)) total += block.dataCount;
      if (bits <= total * 8) return typeNumber;
    }
    return 40; // nothing fits: version 40, where qrCreateData throws the overflow.
  };

  /** The lowest-penalty mask, first wins ties — the library's getBestMaskPattern. */
  const qrBestMask = (typeNumber, data) => {
    let minLost = 0;
    let pattern = 0;
    for (let i = 0; i < 8; i += 1) {
      const lost = qrLostPoint(qrBuildMatrix(typeNumber, data, i, true));
      if (i === 0 || minLost > lost) {
        minLost = lost;
        pattern = i;
      }
    }
    return pattern;
  };

  /**
   * Encodes one string as a byte-mode / EC-M QR code — the panel-side twin of the sidecar's
   * pairingQr.
   *
   * Args: text — the payload (a remote pairing URL in practice).
   * Returns: the boolean module grid, best mask applied.
   */
  const qrEncode = (text) => {
    const typeNumber = qrAutoVersion(text.length);
    const data = qrCreateData(typeNumber, text);
    return qrBuildMatrix(typeNumber, data, qrBestMask(typeNumber, data), false);
  };

  /**
   * Renders a remote pairing URL as the SVG the sidecar's pairingQr emits — same cell size,
   * margin, path segments and baked-in colors, so the panel's second QR is visually identical
   * to the LAN one. The hex fills are image content (a data-URI <img> cannot see page tokens),
   * mirroring the sidecar's output rather than styling the panel.
   *
   * Args: url — the remoteUrl string from the pairing payload.
   * Returns: the SVG markup, or null when the payload cannot be encoded (the status text line
   * still carries the URL — the card never breaks over a QR).
   */
  const remoteQrSvg = (url) => {
    try {
      const modules = qrEncode(url);
      const count = modules.length;
      const cell = 4;
      const margin = 4;
      const size = (count + margin * 2) * cell;
      let d = '';
      for (let r = 0; r < count; r += 1)
        for (let c = 0; c < count; c += 1)
          if (modules[r][c])
            d += `M${(c + margin) * cell} ${(r + margin) * cell}h${cell}v${cell}h-${cell}z`;
      return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${d}" fill="#111111"/></svg>`;
    } catch {
      return null;
    }
  };

  /**
   * The "Remote access" block under the LAN QR (contract C3): the tunnel toggle, the lifecycle
   * status line, the remote pairing QR when the payload carries one, and the standing relay
   * warning. Every fact is read from the lan fold at build time — the card is rebuilt per tick,
   * so nothing here is remembered locally.
   */
  const remoteBlock = () => {
    const remote = lan?.remote ?? null;
    const state = remote?.state ?? 'off';
    const on = state === 'downloading' || state === 'starting' || state === 'ready';
    const remoteUrl =
      typeof lan?.remoteUrl === 'string' && lan.remoteUrl !== '' ? lan.remoteUrl : null;
    const qrSvg = remoteUrl ? remoteQrSvg(remoteUrl) : null;
    let status = null;
    if (state === 'downloading')
      status = el('p', { class: 'hz-note', text: 'Downloading cloudflared… (first time only)' });
    else if (state === 'starting') status = el('p', { class: 'hz-note', text: 'Starting tunnel…' });
    else if (state === 'ready')
      status = remote?.url
        ? el(
            'p',
            { class: 'hz-note' },
            el('span', { text: 'On any network: ' }),
            el('code', { class: 'hz-token', text: remote.url }),
          )
        : el('p', { class: 'hz-note', text: 'Remote access is on.' });
    else if (state === 'error')
      status = el(
        'div',
        { class: 'hz-frame-error' },
        el('p', {
          class: 'hz-note hz-note-error',
          text: `Failed: ${remote.detail ?? 'the tunnel did not come up.'}`,
        }),
        el('button', {
          type: 'button',
          class: 'px btn ghost mini',
          text: 'Retry',
          onclick: () => send({ type: 'lan_control', action: 'remote-start' }),
        }),
      );
    return el(
      'div',
      { class: 'hz-remote' },
      el(
        'div',
        { class: 'hz-remote-head' },
        el('h4', { class: 'hz-remote-title', text: 'Remote access — connect from any network' }),
        el(
          'button',
          {
            type: 'button',
            class: 'px btn ghost mini',
            onclick: () =>
              send({ type: 'lan_control', action: on ? 'remote-stop' : 'remote-start' }),
          },
          on ? 'Stop remote access' : 'Start remote access',
        ),
      ),
      status,
      qrSvg
        ? el(
            'div',
            { class: 'hz-qr-row' },
            el('img', {
              class: 'hz-qr',
              alt: 'QR code of the remote pairing URL — scan it with the phone camera from any network',
              src: `data:image/svg+xml;utf8,${encodeURIComponent(qrSvg)}`,
            }),
            el('span', { class: 'hz-note-sub', text: 'Remote (any network)' }),
          )
        : null,
      el('p', {
        class: 'hz-note hz-note-sub hz-remote-warn',
        text: "Goes through Cloudflare's public relay — anyone with your pairing token could connect. Leave it off unless you need it away from home.",
      }),
    );
  };

  /** The "Phone connection" card: toggle, token, pairing QR, reset and the remote block. */
  const lanCard = () => {
    const running = !!lan?.running;
    const copy = (text) => async () => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        /* the token stays selectable on screen */
      }
    };
    return el(
      'section',
      { class: 'hz-card' },
      el(
        'div',
        { class: 'hz-lan-head' },
        el('h3', { class: 'hz-card-title', text: 'Phone connection' }),
        el(
          'button',
          {
            type: 'button',
            class: `px btn ghost mini${running ? '' : ' hz-btn-primary'}`,
            onclick: () => send({ type: 'lan_control', action: running ? 'disable' : 'enable' }),
          },
          running ? 'Disconnect' : 'Allow phone connection',
        ),
      ),
      lan?.error
        ? el('p', {
            class: 'hz-note hz-note-error',
            text: lan.error.message ?? 'LAN control failed.',
          })
        : null,
      running
        ? el(
            'p',
            { class: 'hz-note' },
            lan.url
              ? el('span', { text: 'On your phone: ' })
              : el('span', { text: `Serving on port ${lan.port}.` }),
            lan.url ? el('code', { class: 'hz-token', text: lan.url }) : null,
          )
        : el('p', {
            class: 'hz-note',
            text: lan?.hasToken
              ? 'A pairing token is stored.'
              : 'Off — the desktop is only reachable from this machine.',
          }),
      lan?.token
        ? el(
            'div',
            { class: 'hz-token-row' },
            el('code', { class: 'hz-token', text: lan.token }),
            el(
              'button',
              { type: 'button', class: 'px btn ghost mini', onclick: copy(lan.token) },
              'Copy',
            ),
            el('span', { class: 'hz-note-sub', text: 'Shown once — enter it in the app.' }),
          )
        : null,
      lan?.qrSvg
        ? el(
            'div',
            { class: 'hz-qr-row' },
            el('img', {
              class: 'hz-qr',
              alt: 'QR code of the pairing URL — scan it with the phone camera',
              src: `data:image/svg+xml;utf8,${encodeURIComponent(lan.qrSvg)}`,
            }),
            el('span', {
              class: 'hz-note-sub',
              text: 'Or scan this with the phone camera to open the app paired.',
            }),
          )
        : null,
      remoteBlock(),
      running
        ? el(
            'button',
            {
              type: 'button',
              class: 'px btn ghost mini',
              onclick: () => send({ type: 'lan_control', action: 'reset' }),
            },
            'Reset token',
          )
        : null,
    );
  };

  /** Sends one git write with the current permission mode; the confirm bar re-asks with confirm. */
  const sendGitWrite = (view, payload = {}, confirm = false) => {
    git.error = null;
    git.note = '';
    send({
      type: 'agent_console',
      view,
      mode: permMode,
      ...(confirm ? { confirm: true } : {}),
      ...payload,
    });
  };

  /** One workspace write button (Commit / Push / Open PR); each rides the current permission mode. */
  const gitWriteBtn = (label, view, payload) =>
    el('button', {
      type: 'button',
      class: 'px btn ghost mini',
      text: label,
      onclick: () => sendGitWrite(view, payload),
    });

  /** The confirmation bar a needs_confirm answer raises: the reason plus Confirm/Cancel. */
  const gitConfirmBar = () => {
    if (!git.confirm) return null;
    const { view, payload, reason } = git.confirm;
    return el(
      'div',
      { class: 'hz-git-confirm' },
      el('p', {
        class: 'hz-note',
        text: reason
          ? `${reason} Run it anyway in ${permMode} mode?`
          : `Run this ${view.replace('git', '').toLowerCase()} in ${permMode} mode?`,
      }),
      el('button', {
        type: 'button',
        class: 'px btn ghost mini hz-btn-primary',
        text: 'Confirm',
        onclick: () => {
          git.confirm = null;
          sendGitWrite(view, payload, true);
        },
      }),
      el('button', {
        type: 'button',
        class: 'px btn ghost mini',
        text: 'Cancel',
        onclick: () => {
          git.confirm = null;
          renderPane();
        },
      }),
    );
  };

  /** The git workspace card: branch state, the review diff, and the commit/push/PR writes. */
  const gitCard = () =>
    el(
      'section',
      { class: 'hz-card' },
      el('h3', { class: 'hz-card-title', text: 'Workspace' }),
      frame('gitStatus', '', (m) => {
        if (m.configured === false)
          return el('p', {
            class: 'hz-note',
            text: 'No repository configured — set VOICEASSISTANTS_GIT_REPO on the desktop to point the workspace at one.',
          });
        if (m.error)
          return el('p', {
            class: 'hz-note hz-note-error',
            text: m.error.message ?? 'The workspace could not be read.',
          });
        const files = m.files ?? [];
        return el(
          'div',
          { class: 'hz-git' },
          el(
            'div',
            { class: 'hz-git-branch' },
            el('code', { class: 'hz-token', text: m.branch ?? '(detached)' }),
            m.upstream ? el('span', { class: 'hz-note-sub', text: `→ ${m.upstream}` }) : null,
            m.ahead ? pill(`↑${m.ahead}`, 'ok') : null,
            m.behind ? pill(`↓${m.behind}`, null) : null,
            m.dirty ? pill(`${files.length} changed`, 'warn') : pill('clean', 'ok'),
          ),
          files.length
            ? el(
                'ul',
                { class: 'hz-git-files' },
                ...files.slice(0, 8).map((f) => el('li', { text: `${f.status} ${f.path}` })),
                files.length > 8
                  ? el('li', { class: 'hz-note-sub', text: `…and ${files.length - 8} more` })
                  : null,
              )
            : null,
          el(
            'div',
            { class: 'hz-git-actions' },
            el('button', {
              type: 'button',
              class: 'px btn ghost mini',
              text: git.diffOpen ? 'Hide diff' : 'Review diff',
              onclick: () => {
                git.diffOpen = !git.diffOpen;
                if (git.diffOpen) send({ type: 'agent_console', view: 'gitDiff' });
                renderPane();
              },
            }),
          ),
          git.diffOpen
            ? frame('gitDiff', 'No diff.', (d) =>
                d.error
                  ? el('p', { class: 'hz-note hz-note-error', text: d.error.message })
                  : el(
                      'pre',
                      { class: 'hz-diff' },
                      d.diff || '(no changes against HEAD)',
                      d.truncated
                        ? el('span', { class: 'hz-note-sub', text: ' — truncated' })
                        : null,
                    ),
              )
            : null,
          el(
            'div',
            { class: 'hz-git-commit' },
            el('input', {
              class: 'hz-input',
              type: 'text',
              placeholder: 'Commit message…',
              'aria-label': 'Commit message',
              value: git.message,
              oninput: (ev) => {
                git.message = ev.target.value;
              },
              onkeydown: (ev) => {
                if (ev.key === 'Enter' && !ev.isComposing) {
                  ev.preventDefault();
                  sendGitWrite('gitCommit', { message: git.message });
                }
              },
            }),
            gitWriteBtn('Commit', 'gitCommit', {}),
            gitWriteBtn('Push', 'gitPush', {}),
            gitWriteBtn('Open PR', 'gitPr', {}),
          ),
          gitConfirmBar(),
          git.note ? el('p', { class: 'hz-note', text: git.note }) : null,
          git.error
            ? el('p', { class: 'hz-note hz-note-error', text: git.error.message ?? '' })
            : null,
        );
      }),
    );

  /** The profiles card (hermes only): every profile with its model — the sidebar picker's source. */
  const profilesCard = () => {
    if (!capabilitiesOf(provider)?.profiles) return null;
    return el(
      'details',
      { class: 'hz-card' },
      el('summary', { text: 'Profiles' }),
      frame('profiles', 'No profiles found.', (m) =>
        el(
          'div',
          { class: 'hz-list' },
          ...m.profiles.map((p) =>
            el(
              'div',
              { class: 'hz-run' },
              el('span', { class: 'hz-run-at', text: `${p.current ? '◆ ' : ''}${p.name}` }),
              el('span', {
                class: 'hz-run-detail',
                text: [p.model, p.alias].filter(Boolean).join(' · ') || '—',
              }),
            ),
          ),
        ),
      ),
    );
  };

  /** The artifacts card: the folders the agent's recent sessions worked in. */
  const artifactsCard = () => {
    const caps = capabilitiesOf(provider);
    if (!caps) return null;
    if (!caps.artifacts)
      return hintCard(
        'Artifacts',
        `${activeProvider()?.label ?? provider} does not report artifacts.`,
        activeProvider()?.hint ?? null,
      );
    return el(
      'details',
      { class: 'hz-card', open: true },
      el('summary', { text: 'Artifacts' }),
      frame(`artifacts:${provider}`, 'No workspaces seen yet.', (m) =>
        el(
          'div',
          { class: 'hz-list' },
          ...(m.warnings ?? []).map((w) => el('div', { class: 'hz-warn', text: `Not read: ${w}` })),
          ...m.artifacts.map((a) =>
            el(
              'div',
              { class: 'hz-run' },
              el('span', { class: 'hz-run-at' }, el('code', { text: a.path })),
              el('span', {
                class: 'hz-run-detail',
                text: `${a.sessions} session${a.sessions === 1 ? '' : 's'}`,
              }),
            ),
          ),
        ),
      ),
    );
  };

  // ----- the logs card -----
  // The gateway log tail in the Sessions pane: file/level/component/line-count filters, an
  // optional 5-second auto-refresh, and a bottom-sticking scroll box. Wire contract: a
  // hermes_gateway request with action 'logs' and echo 'logs' — 'ALL' level and 'all'
  // component ride as null — answered by a gatewayRpc reply carrying {file, lines}.

  /** Is the Sessions pane (home of the logs card) actually on screen? */
  const logsPaneVisible = () => {
    const pane = document.getElementById('pane-sessions');
    return !!pane && !pane.hidden && !document.hidden;
  };

  /** Clear the auto-refresh interval; callers keep (or drop) the auto pick as their case needs. */
  const clearLogsTimer = () => {
    if (logs.timer !== null) {
      clearInterval(logs.timer);
      logs.timer = null;
    }
  };

  /** The logs request for the current filters, normalized to the gateway contract. */
  const logsRequest = () => ({
    type: 'hermes_gateway',
    action: 'logs',
    file: logs.file,
    level: logs.level === 'ALL' ? null : logs.level,
    component: logs.component === 'all' ? null : logs.component,
    lines: logs.lines,
    echo: 'logs',
  });

  /** Ask for the tail now; the answer lands in onMessage (echo 'logs'). Callers redraw. */
  const sendLogsRequest = () => {
    logs.loading = true;
    logs.error = null;
    send(logsRequest(), (error) => {
      logs.loading = false;
      logs.error = error;
      logs.auto = false; // a bridge that refuses will not start answering: stop the poll too
      clearLogsTimer();
      renderPane();
    });
  };

  /** Refresh / Retry / a filter change: re-ask with the current picks and redraw. */
  const refreshLogs = () => {
    sendLogsRequest();
    renderPane();
  };

  /** One auto-refresh tick: poll only while the card's pane is on screen. */
  const logsTick = () => {
    if (!logsPaneVisible()) {
      clearLogsTimer(); // tab switch or hidden window: stop until a render re-arms it
      return;
    }
    sendLogsRequest(); // no redraw here — the answer redraws when it lands
  };

  /** Arm the poll when auto-refresh is on and the pane is visible; idempotent. */
  const ensureLogsTimer = () => {
    if (logs.auto && logs.timer === null && logsPaneVisible()) {
      logs.timer = setInterval(logsTick, LOGS_POLL_MS);
    }
  };

  /**
   * The tail as a scroll box: one .hz-log-line per entry — the line rides through textContent,
   * never markup — with the level word picked up by data-level for the tint. The node is
   * captured on render (the streamNode pattern) so renderPane can stick it back to the bottom,
   * and its scroll listener releases the stick once the reader is more than 24px off the end.
   */
  const logsBox = (lines) => {
    const levelOf = (text) =>
      /\bERROR\b/.test(text) ? 'ERROR' : /\bWARNING\b/.test(text) ? 'WARNING' : null;
    const box = el(
      'div',
      { class: 'hz-logs' },
      ...lines.map((line) => {
        const text = String(line ?? '');
        const level = levelOf(text);
        return el('div', {
          class: 'hz-log-line',
          ...(level ? { 'data-level': level } : {}),
          text,
        });
      }),
    );
    logsNode = box;
    box.addEventListener('scroll', () => {
      const away = box.scrollHeight - box.scrollTop - box.clientHeight;
      logs.stickBottom = away <= 24;
    });
    return box;
  };

  /** One labelled filter select for the card's control row; picking it re-asks immediately. */
  const logsPicker = (label, value, options, onpick) =>
    el(
      'label',
      { class: 'hz-picker' },
      el('span', { class: 'hz-picker-label', text: label }),
      el(
        'select',
        {
          'aria-label': label,
          onchange: (ev) => {
            onpick(ev.target.value);
            refreshLogs();
          },
        },
        ...options.map((o) =>
          el('option', { value: String(o), selected: String(o) === String(value) }, String(o)),
        ),
      ),
    );

  /**
   * The Logs card: the gateway log tail behind its filters. Collapsed by default, like the
   * other details-column cards; nothing is asked for until the user pulls Refresh, changes a
   * filter or arms the auto-refresh.
   */
  const logsCard = () => {
    ensureLogsTimer(); // re-arm after a pane-hidden stop or a tab switch back
    logsNode = null; // recaptured by logsBox only when the tail actually renders
    const lines = Array.isArray(logs.data?.lines) ? logs.data.lines : [];
    let body;
    if (logs.error) {
      body = el(
        'div',
        { class: 'hz-frame-error' },
        el('p', {
          class: 'hz-note hz-note-error',
          text: logs.error.message ?? 'The logs could not be read.',
        }),
        el('button', {
          type: 'button',
          class: 'px btn ghost mini',
          text: 'Retry',
          onclick: () => refreshLogs(),
        }),
      );
    } else if (logs.loading && !logs.data) {
      body = el('p', { class: 'hz-note', text: 'Loading…' });
    } else if (!logs.data) {
      body = el('p', { class: 'hz-note', text: 'Press Refresh to load the log tail.' });
    } else if (lines.length === 0) {
      // A missing log file answers with an empty tail — that is the empty state, not an error.
      body = el('p', { class: 'hz-note', text: 'No log lines yet.' });
    } else {
      body = logsBox(lines);
    }
    return el(
      'details',
      { class: 'hz-card' },
      el('summary', { text: 'Logs' }),
      el(
        'div',
        { class: 'hz-token-row' },
        logsPicker('Log file', logs.file, ['agent', 'errors', 'gateway'], (v) => {
          logs.file = v;
        }),
        logsPicker('Min level', logs.level, ['ALL', 'DEBUG', 'INFO', 'WARNING', 'ERROR'], (v) => {
          logs.level = v;
        }),
        logsPicker(
          'Component',
          logs.component,
          ['all', 'gateway', 'agent', 'tools', 'cli', 'cron'],
          (v) => {
            logs.component = v;
          },
        ),
        logsPicker('Lines', logs.lines, [50, 100, 200, 500], (v) => {
          logs.lines = Number(v);
        }),
        el('button', {
          type: 'button',
          class: `hz-mode-btn${logs.auto ? ' hz-mode-btn-on' : ''}`,
          'aria-pressed': logs.auto ? 'true' : 'false',
          title: 'Refetch the tail every 5 seconds',
          text: logs.auto ? 'Auto on' : 'Auto 5s',
          onclick: () => {
            if (logs.auto) {
              logs.auto = false;
              clearLogsTimer();
              renderPane();
            } else {
              logs.auto = true;
              ensureLogsTimer();
              refreshLogs(); // first tail now, not 5 seconds from now
            }
          },
        }),
        el('button', {
          type: 'button',
          class: 'px btn ghost mini',
          text: 'Refresh',
          onclick: () => refreshLogs(),
        }),
      ),
      body,
    );
  };

  /** The right-hand column: provider status, app connection, usage, workspace, per-provider
   *  sections. */
  const detailsColumn = () =>
    el(
      'aside',
      { class: 'hz-details', 'aria-label': 'Details' },
      statusCard(),
      usageCard(),
      lanCard(),
      gitCard(),
      artifactsCard(),
      profilesCard(),
      logsCard(),
    );

  /**
   * Builds the whole Agents page. The panel calls this from its PANES registry on every render;
   * the module's own cache is what makes the data survive those re-renders.
   *
   * Returns: an array of top-level elements for #pane-sessions.
   */
  const page = () => {
    if (!TAURI) {
      return [
        el('h2', { class: 'hz-title', text: 'Sessions' }),
        el('p', {
          class: 'hz-note',
          text: 'Open the VoiceAssistants app to see your agents — the browser preview has no sidecar.',
        }),
      ];
    }
    captureOpenCards(document.getElementById('pane-sessions'));
    capturePaneScroll('pane-sessions');
    restorePaneScroll('pane-sessions');
    ensure('providers', { view: 'providers' });
    const caps = capabilitiesOf(provider);
    if (caps) {
      refreshIfStale(sessionsKey());
      askSessionsList();
      ensure(`status:${provider}`, { view: 'status', provider });
      if (caps.artifacts) ensure(`artifacts:${provider}`, { view: 'artifacts', provider });
      if (caps.profiles) ensure('profiles', { view: 'profiles', provider });
    }
    ensure('gitStatus', { view: 'gitStatus' });
    return restoreOpenCards([
      el(
        'div',
        { class: 'hz-head' },
        el('h2', { class: 'hz-title', text: 'Sessions' }),
        el('span', {
          class: 'hz-sub',
          text: 'Pick a thread to open it in the Chat tab.',
        }),
        el('button', { type: 'button', class: 'px btn ghost mini', onclick: refresh }, 'Refresh'),
      ),
      hermesStatus(),
      el('div', { class: 'hz-shell' }, sidebar(), detailsColumn()),
    ]);
  };

  /**
   * The Chat tab's slim header: the open session's title beside a way to start over, plus the
   * usage chip (hermes only — the click target for the full session-usage card). It stays away
   * on a fresh chat or a local one-shot, where the conversation column heads itself.
   *
   * @returns {Element|null} the header, or null when the column's own heading covers it.
   */
  const chatHead = () => {
    if (!thread || thread === 'new' || thread === 'local') {
      usageChipNode = null;
      return null;
    }
    const data = cache.get(`session:${provider}:${thread}`)?.data;
    const title = data?.title ?? data?.session?.title ?? 'Chat';
    return el(
      'div',
      { class: 'hz-chat-head' },
      el('h3', { class: 'hz-card-title', text: title }),
      usageChip(),
      el(
        'button',
        {
          type: 'button',
          class: 'hz-new-btn hz-chat-new',
          onclick: () => {
            thread = 'new';
            localConv = [];
            chat.error = null;
            clearGwUsage();
            clearGatewayLive(); // the old session's strip must not ride into the new chat (A6)
            renderPane();
          },
        },
        '+ New chat',
      ),
    );
  };

  /**
   * The Chat tab: the standalone conversation surface. With no session picked it opens a fresh
   * one (mainColumn treats a null thread as "new"); picking a session in Sessions jumps here.
   *
   * @returns {Array} the nodes to draw into #pane-chat.
   */
  const chatPage = () => {
    if (!TAURI) {
      return [
        el('h2', { class: 'hz-title', text: 'Chat' }),
        el('p', {
          class: 'hz-note',
          text: 'Open the VoiceAssistants app to chat — the browser preview has no sidecar.',
        }),
      ];
    }
    // The Chat tab defaults to a fresh session: with nothing picked, open a new conversation.
    // Materializing 'new' here also lets a reply's session bind (the binding keys off thread).
    if (!thread) thread = 'new';
    captureOpenCards(document.getElementById('pane-chat'));
    capturePaneScroll('pane-chat');
    restorePaneScroll('pane-chat');
    ensure('providers', { view: 'providers' });
    const caps = capabilitiesOf(provider);
    if (caps) {
      if (caps.profiles) ensure('profiles', { view: 'profiles', provider });
      // Not mid-turn: a refetch right now folds the user's just-sent message in from the server,
      // and the reply's commit below would then add it a second time (the message doubles).
      if (thread && thread !== 'new' && thread !== 'local' && !chat.sending) {
        const key = `session:${provider}:${thread}`;
        refreshIfStale(key);
        // REST-first: the transcript page is a read with no resume side effects; the CLI export
        // ask stays as the fallback path (gateway down, or a typed REST failure).
        if (gatewaySessionsReady()) sendSessionTranscript(key, thread);
        else
          ensure(key, {
            view: 'session',
            sessionId: thread,
            provider,
            profile: profile || undefined,
          });
      }
    }
    return restoreOpenCards([chatHead(), sessionUsagePanel(), mainColumn()]).filter(Boolean);
  };

  /**
   * Handles one panel message (kind agents, hermes or lan): updates the cache and redraws when the
   * pane is the visible one. panel.js routes m.kind 'agents'/'hermes'/'lan' here.
   *
   * Args:
   *   m: the message Rust forwarded; { kind, view, echo, ... } or { kind: 'lan', action, ... }.
   */
  const onMessage = (m) => {
    if (m.kind === 'lan') {
      // A status answer refreshes the running/port facts; action results replace the whole state
      // (only those carry the one-time token and its QR).
      lan = m.action === 'status' ? { ...(lan ?? {}), ...m } : m;
      renderPane();
      return;
    }
    if (m.kind !== 'agents' && m.kind !== 'hermes') return;
    if (m.view === 'gatewayState') {
      gwPushed = true; // a real push arrived: the panel-state seed stands down from here
      const was = gwConnected;
      gwConnected = !!m.connected;
      // The typed failure rides the push: connecting clears it, a drop carries the reason the
      // strip shows — a drop without one is the reconnecting state.
      gwError = gwConnected ? null : (m.error ?? null);
      if (gwConnected) gwEverConnected = true;
      if (m.connected && !was) {
        // Reconnected: the thread list re-reads REST-first, and the open thread re-opens through
        // the gateway (its live status came back with the connection). The entry is reset first
        // so the re-open actually re-asks instead of resting on the cached answer.
        invalidateSessions();
        // The store summary converges the same way — its held figures predate the outage.
        if (gatewaySessionsReady()) forceStoreHygieneReRead();
        if (thread && thread !== 'new' && thread !== 'local' && gatewaySessionsReady()) {
          const key = `session:${provider}:${thread}`;
          const e = entry(key);
          // Drop the pre-reconnect ask entirely (its answer may still land and is harmless —
          // last writer wins with a valid transcript either way) so the re-open actually fires.
          e.fetched = false;
          e.loading = false;
          e.error = null;
          if (e.timer) {
            clearTimeout(e.timer);
            e.timer = null;
          }
          openThread({ id: thread, profile: profile || undefined }, { jump: false });
        }
      }
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwtretry') {
      // The Retry answered: the sidecar re-ran detection + connect and the outcome rides the next
      // gatewayState push; a refusal here (the bridge or the sidecar failed outright) replaces the
      // strip's error so the Retry stays honest.
      if (m.error) gwError = m.error;
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwact') {
      // The activity composite came back: processes + subagents (+ the todo snapshot once the
      // composite carries it) for the open session. A failed poll keeps the last rows — the
      // strip never empties silently — and the 5 s backstop retries (§4.2, A6/G6).
      if (!m.error) {
        const r = m.result ?? {};
        gwActivity = {
          processes: Array.isArray(r.processes) ? r.processes : [],
          subagents: Array.isArray(r.subagents) ? r.subagents : [],
        };
        if (r.todo && Array.isArray(r.todo.todos)) foldTodoState(r.todo);
      }
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwlist') {
      // The REST session list: rich rows mapped onto the sidebar shape, or the typed failure.
      const ask = gwListAsk;
      gwListAsk = null;
      const key = ask?.key ?? sessionsKey();
      const e = cache.get(key);
      if (e?.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      if (!e) {
        renderPane();
        return;
      }
      e.loading = false;
      if (m.error) {
        if (m.error.code === 'rest_corrupt' || m.error.code === 'rest_unavailable') {
          // The server's detail text is the state; the rows already on screen stay (the
          // gateway's own "list was not cleared" contract) and Retry re-reads.
          e.error = m.error;
        } else {
          // 401 / unreachable / not-connected: degrade silently to the CLI list — the pane
          // keeps working as today.
          e.fetched = false;
          e.error = null;
          ensure(key, { view: 'sessions', provider, profile: profile || undefined });
        }
        renderPane();
        return;
      }
      const rows = Array.isArray(m.result?.sessions) ? m.result.sessions : [];
      e.fetched = true;
      e.ts = Date.now();
      e.error = null;
      e.data = { sessions: rows.map(restSessionRow), warnings: [] };
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwsearch') {
      // The debounced server search's hits, keyed by the query they answer for. A refused or
      // lost search is silent: the instant client-side filter keeps the list working.
      const ask = gwSearchAsk;
      gwSearchAsk = null;
      const key = ask?.key ?? searchKey();
      const e = cache.get(key);
      if (e?.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      if (e) {
        e.loading = false;
        if (m.error) e.data = null;
        else
          e.data = {
            q: ask?.q ?? '',
            results: Array.isArray(m.result?.results) ? m.result.results : [],
          };
      }
      // A newer query typed while this one was in flight goes out now.
      if (gwSearchPending) {
        const pending = gwSearchPending;
        gwSearchPending = null;
        sendGatewaySearch(pending);
      }
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwopen') {
      // The gateway's one-round-trip open: seed the transcript cache (the frame renders it),
      // fold the live status in (it replaces the separate session.activity ask), and let the
      // CLI export ask take over any other typed failure.
      const ask = gwOpenAsk;
      gwOpenAsk = null;
      const sid = m.result?.sessionId ?? ask?.sessionId ?? thread;
      const key = sid && sid !== 'new' && sid !== 'local' ? `session:${provider}:${sid}` : null;
      const e = key ? cache.get(key) : null;
      if (e?.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      if (m.error) {
        if (ask && thread && ask.sessionId !== thread) {
          renderPane();
          return; // the ask belongs to a thread that is no longer open
        }
        if (m.error.code === 'not_found') {
          sessionGone(sid, key);
          return;
        }
        if (key) openThreadCli(key, sid, ask?.profile);
        renderPane();
        return;
      }
      if (!e) {
        renderPane();
        return;
      }
      // Mid-turn (the chatPage condition): a seed now would fold the user's just-sent message
      // in from the server and the reply's commit would add it a second time. Leave the entry
      // un-fetched so the next render re-asks once the turn lands.
      if (chat.sending) {
        e.loading = false;
        e.fetched = false;
        renderPane();
        return;
      }
      e.loading = false;
      e.fetched = true;
      e.ts = Date.now();
      e.error = null;
      const r = m.result ?? {};
      e.data = {
        title: r.meta?.title ?? null,
        messages: restMessages(r.messages),
        meta: r.meta ?? null,
      };
      const live = r.live;
      if (live) {
        gwActivity = {
          processes: Array.isArray(live.processes) ? live.processes : [],
          subagents: Array.isArray(live.subagents) ? live.subagents : [],
        };
        // A7/G5: the resume snapshot seeds the strip's Tasks and re-delivers what the session
        // was waiting on — open_requests as frames, pending_approval as a card keyed on its
        // request_id (answered via approval.respond; the frame id is gone after a reconnect).
        if (live.todoState) foldTodoState(live.todoState);
        restoreGatewayPrompts(live, sid);
        // A6/G6: a resume that reports the session working keeps the poll backstop armed.
        if (live.status === 'working') {
          gwLiveWorking = true;
          startGatewayPoll();
        }
      }
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwsess') {
      // The open thread's stale re-read: map the REST page onto the transcript (the title an
      // earlier open seeded stays), and let the CLI ask take over any other typed failure.
      const ask = gwSessAsk;
      gwSessAsk = null;
      const sid = ask?.sessionId ?? thread;
      const key = sid && sid !== 'new' && sid !== 'local' ? `session:${provider}:${sid}` : null;
      const e = key ? cache.get(key) : null;
      if (e?.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      if (ask && thread && ask.sessionId !== thread) {
        renderPane();
        return; // the thread moved on
      }
      if (m.error) {
        if (m.error.code === 'not_found') {
          sessionGone(sid, key);
          return;
        }
        if (key) openThreadCli(key, sid, profile);
        renderPane();
        return;
      }
      if (!e) {
        renderPane();
        return;
      }
      if (chat.sending) {
        // Mid-turn: same gate as the chatPage refetch — leave the entry un-fetched so the
        // next render re-asks once the turn lands.
        e.loading = false;
        e.fetched = false;
        renderPane();
        return;
      }
      e.loading = false;
      e.fetched = true;
      e.ts = Date.now();
      e.error = null;
      e.data = { ...(e.data ?? {}), messages: restMessages(m.result?.messages) };
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwusage') {
      // The chip's full card: the normalized figures, or the typed error with its Retry.
      if (gwUsageCardTimer) {
        clearTimeout(gwUsageCardTimer);
        gwUsageCardTimer = null;
      }
      gwUsageCardLoading = false;
      const ask = gwUsageCardAsk;
      gwUsageCardAsk = null;
      if (!ask || ask.sessionId !== thread) {
        renderPane();
        return; // stale: the thread moved on between ask and answer
      }
      if (m.error) {
        gwUsageCardError = m.error;
        gwUsageCard = null;
      } else {
        gwUsageCardError = null;
        gwUsageCard = m.result ?? null;
      }
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwusageov') {
      // The usage card's window: the merged analytics bodies, or the typed error (the frame's
      // Retry re-sends it; cached figures stay put until a good answer lands).
      const ask = gwUsageOvAsk;
      gwUsageOvAsk = null;
      const key = ask?.key ?? usageKey();
      const e = cache.get(key);
      if (e?.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      if (e) {
        e.loading = false;
        if (m.error) e.error = m.error;
        else {
          e.fetched = true;
          e.ts = Date.now();
          e.error = null;
          e.data = m.result ?? null;
        }
      }
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwusagebars') {
      // The plan/top-up bars: fail-open by contract — a refused or lost read is the
      // "unavailable" note, never zeros.
      if (gwUsageBarsTimer) {
        clearTimeout(gwUsageBarsTimer);
        gwUsageBarsTimer = null;
      }
      gwUsageBarsLoading = false;
      gwUsageBars = m.error ? { available: false } : (m.result ?? { available: false });
      renderPane();
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'gwstore.stats') {
      // The store summary's answer: fold it into the ensure entry (clearing its give-up timer —
      // it answered, however late). The pick it answers for was stamped on the entry when the
      // ask went out, so a pick-move render drops it and re-reads.
      const e = cache.get(STORE_HYGIENE_KEY);
      if (e?.timer) {
        clearTimeout(e.timer);
        e.timer = null;
      }
      if (e) {
        e.loading = false;
        if (m.error) e.error = m.error;
        else {
          e.fetched = true;
          e.ts = Date.now();
          e.error = null;
          e.data = m.result ?? null;
        }
      }
      renderPane();
      return;
    }
    if (
      m.view === 'gatewayRpc' &&
      (m.echo === 'gwstore.del' || m.echo === 'gwstore.pprev' || m.echo === 'gwstore.prune')
    ) {
      // A cleanup ask's answer. The dedicated slot owns the fold. A late answer for an ask that
      // already lapsed (its error + forced re-read went out) is dropped — and so is one whose
      // KIND no longer matches the in-flight ask: a foreign echo must never touch the live ask
      // or its timer (one ask in flight; the others' answers are noise here). An answer whose
      // profile pick moved on while it was running is dropped too — its figures describe the old
      // pick's store; the pick-move re-read carries the truth — but that ask IS answered, so its
      // slot and timer are cleared.
      const kind =
        m.echo === 'gwstore.del' ? 'del' : m.echo === 'gwstore.pprev' ? 'pprev' : 'prune';
      const ask = gwStoreAsk;
      if (!ask || ask.kind !== kind) {
        renderPane();
        return;
      }
      if (ask.profile !== (profile || undefined)) {
        if (ask.timer) {
          clearTimeout(ask.timer);
          ask.timer = null;
        }
        gwStoreAsk = null;
        renderPane();
        return;
      }
      if (ask.timer) {
        clearTimeout(ask.timer);
        ask.timer = null;
      }
      gwStoreAsk = null;
      foldStoreAsk(kind, m, ask.days);
      return;
    }
    if (m.view === 'gatewayRpc' && m.echo === 'logs') {
      // The logs card's answer: fold the tail in, or the typed error. An error stops the
      // auto-refresh too — a failing file is not polled every 5 seconds.
      logs.loading = false;
      if (m.error) {
        logs.error = m.error;
        logs.data = null;
        logs.auto = false;
        clearLogsTimer();
      } else {
        logs.error = null;
        logs.data = m.result ?? null;
      }
      renderPane();
      return;
    }
    if (m.view === 'gatewayRequest' || m.view === 'gatewayEvent') {
      // A finished turn may have started or ended background work — refresh the activity panel —
      // and carry the authoritative final usage into the chip (payload.usage, Usage|null).
      if (m.view === 'gatewayEvent' && m.type === 'message.complete') {
        // The turn is over: the poll backstop stops (A6/G6); the one-shot refresh below still
        // folds in whatever background work the turn started.
        if (!m.sessionId || m.sessionId === thread || m.chat === true) stopGatewayPoll();
        refreshGatewayActivity();
        if (!m.sessionId || m.sessionId === thread) {
          gwUsage = m.payload?.usage ?? null;
          applyUsageTick();
        }
      }
      // The mid-turn usage ticker (~1/s): read payload.usage only (the top-level counters are
      // deprecated), and only for the open session — another session's figures must not leak
      // into the header.
      if (m.view === 'gatewayEvent' && m.type === 'session.usage') {
        if (!m.sessionId || m.sessionId === thread) {
          gwUsage = m.payload?.usage ?? null;
          applyUsageTick();
        }
        return;
      }
      // Store mutations from any client: the thread list is stale — re-read it (the 20 s
      // AUTO_REFRESH backstop stays either way).
      if (m.view === 'gatewayEvent' && m.type === 'sessions.changed') {
        invalidateSessions();
        renderPane();
        return;
      }
      // Auto-titling renamed a session: patch the cached row (and the open head) in place.
      if (m.view === 'gatewayEvent' && m.type === 'session.title') {
        const p = m.payload ?? {};
        const sid = p.session_id ?? m.sessionId;
        const title = typeof p.title === 'string' ? p.title : null;
        if (sid && title) {
          const se = cache.get(sessionsKey());
          if (se?.data && Array.isArray(se.data.sessions)) {
            const row = se.data.sessions.find((r) => r.id === sid);
            if (row) row.title = title;
          }
          if (thread === sid) {
            const oe = cache.get(`session:${provider}:${sid}`);
            if (oe?.data) oe.data = { ...oe.data, title };
          }
          renderPane();
        }
        return;
      }
      // A6/G6/G7: the strip's liveness — event-driven first (the sidekick forwards every event;
      // the 5 s poll is the backstop, not the primary). Scoped like the usage ticks, so another
      // session's rows never ride into the open thread's strip.
      if (m.view === 'gatewayEvent' && eventScoped(m)) {
        const p = m.payload ?? {};
        if (m.type === 'todo.updated') {
          // The task list changed: {todos, revision}, applied only when the revision is not stale.
          foldTodoState(p);
          renderPane();
          return;
        }
        if (
          m.type === 'subagent.start' ||
          m.type === 'subagent.progress' ||
          m.type === 'subagent.complete'
        ) {
          foldSubagentEvent(m.type, p);
          renderPane();
          return;
        }
        if (m.type === 'agent.terminal.output') {
          // The chunk text stays out of the strip (a tail view is a future surface); the row
          // reads running while its process keeps producing.
          markProcess(p.process_id, { status: 'running' });
          renderPane();
          return;
        }
        if (m.type === 'terminal.close') {
          // The process ended: mark it exited now, and re-read the list (the closed row drops
          // out on the refresh; exit_code arrives with it).
          markProcess(p.process_id, { status: 'exited' });
          refreshGatewayActivity();
          renderPane();
          return;
        }
      }
      if (m.view === 'gatewayEvent' && m.type === 'status.update') {
        gwStatus = m.payload ?? null;
        // A process-kind status line means background work moved: re-read the lists (§4.2).
        if (gwStatus?.kind === 'process' && eventScoped(m)) refreshGatewayActivity();
        renderPane();
        return;
      }
      if (m.view === 'gatewayEvent' && m.type === 'request.cancel') {
        // Settled or withdrawn elsewhere (another viewer answered, or it timed out): drop the
        // matching queued card — queue-aware (A5/G10). A cancel without an id drops the card on
        // screen, as the old single-slot check did.
        const cancelId = m.payload?.id ?? null;
        const before = gwPrompts.length;
        gwPrompts =
          cancelId == null
            ? scopedPrompt()
              ? gwPrompts.filter((p) => p !== scopedPrompt())
              : gwPrompts
            : gwPrompts.filter((p) => p.via?.frame !== cancelId);
        if (gwPrompts.length !== before) renderPane();
        return;
      }
      if (m.view === 'gatewayEvent' && m.type === 'approval.cancelled') {
        // A5/G11: pending approvals dropped by interrupt/reap/teardown resolved as deny WITHOUT
        // a user decision — drop their cards and say so in one line, so the transcript stays
        // honest about who decided what.
        const ids = new Set(Array.isArray(m.payload?.request_ids) ? m.payload.request_ids : []);
        gwPrompts = gwPrompts.filter(
          (p) => !(p.kind === 'approval' && ids.has(p.approval?.requestId ?? '')),
        );
        gwApprovalNote = 'The approval was cancelled (not refused)';
        renderPane();
        return;
      }
      const prompt = normalizeGatewayPrompt(m);
      if (prompt) {
        enqueueGatewayPrompt({ ...prompt, chat: m.chat === true });
        renderPane();
      }
      return;
    }
    if (m.view === 'voiceSession' && m.sessionId) {
      // The voice assistant just talked in this Hermes session. When the Chat tab has nothing
      // of its own open, adopt it so the user lands in the live conversation instead of the
      // blank welcome screen — through the same open path a sidebar click takes.
      if (!thread || thread === 'new' || thread === 'local') {
        openThread({ id: m.sessionId, profile: profile || undefined }, { jump: false });
      }
      return;
    }
    // Clear the timeout of the entry this answer lands in: it answered, however late.
    const clearing = cache.get(keyOf(m));
    if (clearing?.timer) {
      clearTimeout(clearing.timer);
      clearing.timer = null;
    }
    if (m.view === 'chatSend') {
      // A streaming chunk: grow the live reply bubble and keep the turn open — the final answer
      // (reply + session id) arrives as a separate, non-streaming message.
      if (m.streaming) {
        chat.streaming += m.delta ?? '';
        // Grow the live bubble in place. A full pane rebuild per chunk is what made streaming
        // jank; only the first chunk (before the bubble is on screen) pays for one full render.
        if (streamNode) streamNode.replaceChildren(...renderMarkdown(chat.streaming));
        else renderPane();
        return;
      }
      // A chat answer is an event, not a cached view: fold it into the open transcript, open the
      // session a brand-new chat just created, or keep a single-shot provider's conversation local.
      const sent = chat.pendingText;
      chat.sending = false;
      stopGatewayPoll(); // the turn landed (or failed): the poll backstop stops (A6/G6)
      chat.pendingText = '';
      chat.streaming = ''; // the committed transcript carries the reply now; drop the live bubble
      if (m.error) {
        chat.error = m.error;
        if (voiceMode) voiceMode = false; // a failed turn ends the voice loop instead of spinning
      } else {
        chat.error = null;
        if (thread === 'new' && m.sessionId) {
          thread = m.sessionId;
          ensure(`session:${provider}:${m.sessionId}`, {
            view: 'session',
            sessionId: m.sessionId,
            provider,
            profile: profile || undefined,
          });
        } else if (!m.sessionId) {
          // A one-shot provider (codex/claude v1): the conversation lives in the pane.
          if (!thread || thread === 'new') {
            thread = 'local';
            localConv = [];
          }
          localConv.push({ role: 'user', text: sent }, { role: 'assistant', text: m.reply ?? '' });
        } else {
          const e = cache.get(`session:${provider}:${thread}`);
          if (e?.data && Array.isArray(e.data.messages)) {
            const msgs = e.data.messages;
            // A mid-turn refetch may already have folded the user's message in from the server;
            // add just the reply then, instead of repeating the exchange.
            const last = msgs[msgs.length - 1];
            const sentAlready = last?.role === 'user' && last?.text === sent;
            e.data = {
              ...e.data,
              messages: sentAlready
                ? [...msgs, { role: 'assistant', text: m.reply ?? '' }]
                : [
                    ...msgs,
                    { role: 'user', text: sent },
                    { role: 'assistant', text: m.reply ?? '' },
                  ],
            };
          }
        }
        // The voice loop: speak the reply, then re-arm the mic so the conversation continues.
        if (voiceMode && m.reply) {
          send({
            type: 'agent_console',
            view: 'speak',
            text: String(m.reply).slice(0, SPEAK_LIMIT),
          });
          startDictation();
        }
      }
      // Phone run target: hand the agent's phone-run snippets to the paired phone through the
      // shared exec queue, carrying the conversation so the phone can route the results back.
      if (!m.error && execMode === 'phone') {
        const blocks = extractPhoneRunBlocks(m.reply ?? '');
        if (blocks.length > 0) {
          chat.execNote = `Sent ${blocks.length} snippet${blocks.length === 1 ? '' : 's'} to the phone…`;
          for (const code of blocks) {
            send({
              type: 'agent_console',
              view: 'execJobEnqueue',
              code,
              sessionId:
                m.sessionId ??
                (thread && thread !== 'new' && thread !== 'local' ? thread : undefined),
              profile: profile || newChatProfile || undefined,
            });
          }
        }
      }
      renderPane();
      return;
    }
    if (m.view === 'voiceCapture') {
      // The mic's transcript: in the voice loop it is sent as the next message; otherwise it lands
      // in the composer's draft, ready to edit or send.
      voice.listening = false;
      if (voiceTimer) {
        clearTimeout(voiceTimer);
        voiceTimer = null;
      }
      if (m.error) {
        voice.error = m.error;
        if (voiceMode) voiceMode = false;
      } else {
        voice.error = null;
        const text = String(m.text ?? '');
        if (voiceMode && text.trim() && composerSubmit) {
          draft = text;
          composerSubmit();
        } else draft = draft ? `${draft} ${text}` : text;
      }
      renderPane();
      return;
    }
    if (m.view === 'speak') {
      chat.speakNote = m.error ? (m.error.message ?? 'The reply could not be spoken.') : '';
      renderPane();
      return;
    }
    if (m.view === 'voiceListen') {
      // The listen was armed (or refused): the transcript itself arrives as voiceCapture.
      if (m.error) {
        voice.listening = false;
        voice.error = m.error;
        if (voiceMode) voiceMode = false;
      }
      renderPane();
      return;
    }
    if (m.view === 'gitCommit' || m.view === 'gitPush' || m.view === 'gitPr') {
      // A git write: needs_confirm raises the confirmation bar, success notes and re-reads the
      // status, anything else is an error note. The payload rides in git state.
      if (m.error?.code === 'needs_confirm') {
        git.confirm = {
          view: m.view,
          reason: m.error.message ?? '',
          payload:
            m.view === 'gitCommit'
              ? { message: git.message }
              : m.view === 'gitPr'
                ? { title: git.message }
                : {},
        };
        git.note = '';
        git.error = null;
      } else if (m.error) {
        git.confirm = null;
        git.error = m.error;
        git.note = '';
      } else {
        git.confirm = null;
        git.error = null;
        git.note =
          m.view === 'gitCommit'
            ? 'Committed.'
            : m.view === 'gitPush'
              ? 'Pushed.'
              : 'Pull request opened.';
        if (m.view === 'gitCommit') git.message = '';
        const e = entry('gitStatus');
        e.fetched = false;
        clearTimeout(e.timer);
        ensure('gitStatus', { view: 'gitStatus' });
      }
      renderPane();
      return;
    }
    if (m.view === 'sessionDelete') {
      // The delete landed: drop the confirm, close the thread if the one deleted was the open
      // one, and re-read the list — the optimistic row drop is kept on success and restored on
      // failure, so the list always ends up matching the server.
      confirmDeleteId = null;
      if (m.error) chat.error = m.error;
      else if (thread === m.sessionId) {
        thread = null;
        clearGwUsage();
        clearGatewayLive(); // the closed thread's strip state goes with it (A6)
      }
      const se = entry(sessionsKey());
      se.fetched = false;
      // An ask already in flight keeps its timer and its answer; otherwise re-read now.
      if (!se.loading) askSessionsList();
      renderPane();
      return;
    }
    const e = entry(keyOf(m));
    e.loading = false;
    e.fetched = true;
    e.error = m.error ?? null;
    e.data = m.error ? null : m;
    if (m.view === 'providers' && m.providers && !m.providers.some((p) => p.id === provider)) {
      // The picked provider vanished from the rail (its detection changed): fall back to the
      // first one that is installed, or stay put when none is.
      const first = m.providers.find((p) => p.found);
      if (first) provider = first.id;
    }
    if (m.view === 'profiles' && m.profiles && !profile) {
      const cur = m.profiles.find((p) => p.current);
      if (cur) profile = cur.name;
    }
    renderPane();
  };

  return { page, chatPage, onMessage, renderMarkdown, seedGateway };
})();
