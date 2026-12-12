// hermes-console.js — the panel's "Hermes" page: agent profiles, past sessions, cron jobs, gateway status,
// a Hermes-style text chat with each agent (with a run-target toggle: desktop vs phone execution), plus
// the "Allow phone connection" toggle that pairs the mobile app. Self-contained on purpose: it builds its
// own DOM from cached console messages (the panel re-renders call page() again and the data survives),
// talks to the sidekick through the same invoke bridge as panel.js, and wears the Hermes design tokens
// from hermes-theme.css. In a plain browser preview (no Tauri bridge) it shows a gentle notice instead of data.
window.HermesConsole = (() => {
  'use strict';

  const TAURI = window.__TAURI__?.core?.invoke;
  const MAX_TEXT = 600;

  /** Sends one message to the sidekick; a no-op without the Tauri bridge (browser preview). */
  const send = (msg) => {
    if (!TAURI) return;
    TAURI('sidecar_send', { msg }).catch(() => {});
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
  const cache = new Map(); // key -> { loading, fetched, error, data }
  let sub = 'profiles'; // sub-tab: profiles | sessions | cron
  let profile = ''; // selected profile for sessions/cron ('' = the CLI's active one)
  let openSession = null; // session id whose transcript is expanded
  let openJob = null; // cron job id whose runs are expanded
  let lan = null; // last lan_control result
  // Chat send state: the key whose composer is live, the in-flight flag, the last error, the
  // draft text (kept across re-renders), whether the new-chat card is open, and the last
  // "sent to phone" note.
  let chat = {
    key: null,
    sending: false,
    error: null,
    text: '',
    pendingText: '',
    newChat: false,
    execNote: '',
  };
  let newChatProfile = ''; // profile picked for a new chat ('' = the CLI's active one)
  let execMode = 'desktop'; // run target chosen in the composer: 'desktop' | 'phone'

  /** The cache entry for a view key, created on first use. */
  const entry = (key) => {
    if (!cache.has(key))
      cache.set(key, { loading: false, fetched: false, error: null, data: null });
    return cache.get(key);
  };

  /** The cache key a hermes response belongs to (view + the echoed request fields). */
  const keyOf = (m) => {
    const echo = m.echo ?? {};
    switch (m.view) {
      case 'sessions':
        return `sessions:${echo.profile ?? ''}`;
      case 'session':
        return `session:${echo.sessionId}`;
      case 'cron':
        return `cron:${echo.profile ?? ''}`;
      case 'cronJob':
        return `job:${echo.jobId}:${echo.profile ?? ''}`;
      default:
        return m.view;
    }
  };

  /** Asks the sidekick for a view once (loading or cached answers are not repeated). */
  const ensure = (key, msg) => {
    const e = entry(key);
    if (e.loading || e.fetched) return;
    e.fetched = true;
    e.loading = true;
    send(msg);
  };

  /** Drops every cached answer so the next page() pass re-asks for everything. */
  const refresh = () => {
    cache.clear();
    openSession = null;
    openJob = null;
    renderPane();
  };

  /** Redraws the pane directly when it is the visible one (panel re-renders go through page()). */
  const renderPane = () => {
    const pane = document.getElementById('pane-hermes');
    if (!pane || pane.hidden) return;
    pane.replaceChildren(...page());
  };

  // ----- small pieces -----
  /** A pill: state words in Hermes status colors (ok/green, error/red, anything else neutral). */
  const pill = (text, tone) =>
    el('span', { class: `hz-pill${tone ? ` hz-pill-${tone}` : ''}`, text });

  /** One list row: a clickable button line with a title cell and trailing meta cells. */
  const row = (title, meta, onClick, open = false) =>
    el(
      'button',
      {
        type: 'button',
        class: `hz-row${open ? ' hz-row-open' : ''}`,
        onclick: onClick,
      },
      el('span', { class: 'hz-row-title', text: title }),
      el('span', { class: 'hz-row-meta' }, ...meta),
    );

  /** The loading / error / empty frame around a list's content. */
  const frame = (key, emptyText, content) => {
    const e = cache.get(key);
    if (!e) return el('p', { class: 'hz-note', text: 'Loading…' });
    if (e.loading && !e.data) return el('p', { class: 'hz-note', text: 'Loading…' });
    if (e.error)
      return el(
        'p',
        { class: 'hz-note hz-note-error' },
        e.error.message ?? 'Something went wrong.',
        e.error.code === 'hermes_missing'
          ? el('span', { class: 'hz-note-sub', text: ' Install the Hermes agent, then refresh.' })
          : null,
      );
    if (!e.data) return el('p', { class: 'hz-note', text: emptyText });
    return content(e.data);
  };

  // ----- the three lists -----
  /** Profiles: name (with the current mark), model, gateway, alias. */
  const profilesList = () =>
    frame('profiles', 'No profiles found.', (m) =>
      el(
        'div',
        { class: 'hz-list' },
        ...m.profiles.map((p) =>
          row(
            `${p.current ? '◆ ' : ''}${p.name}`,
            [p.model ?? '—', p.gateway ?? null, p.alias ?? null].filter(Boolean),
            null,
          ),
        ),
      ),
    );

  /** One transcript message: a role badge and its text (long messages clamp in CSS). */
  const messageRow = (msg) =>
    el(
      'div',
      { class: `hz-msg hz-msg-${msg.role ?? 'x'}` },
      el('span', { class: 'hz-msg-role', text: msg.role ?? '?' }),
      el('span', {
        class: 'hz-msg-text',
        text: (msg.text ?? '').slice(0, MAX_TEXT) + ((msg.text ?? '').length > MAX_TEXT ? '…' : ''),
      }),
    );

  /**
   * The Hermes-style composer: the run-target toggle, one text field and a send button; Enter
   * sends. The draft text lives in `chat` so a re-render mid-typing keeps it. opts.msg builds
   * the sidekick message; opts.before (optional) sets the send context — which transcript folds
   * the answer in.
   */
  const composer = (opts) => {
    const submit = () => {
      const text = (chat.text ?? '').trim();
      if (!text || chat.sending) return;
      chat.text = '';
      chat.pendingText = text;
      chat.sending = true;
      chat.error = null;
      chat.execNote = '';
      if (opts.before) opts.before(text);
      send(opts.msg(text));
      renderPane();
    };
    const input = el('input', {
      type: 'text',
      class: 'hz-composer-input',
      placeholder: 'Message the agent…',
      'aria-label': 'Message',
      value: chat.text,
      disabled: chat.sending || undefined,
      oninput: (ev) => {
        chat.text = ev.target.value;
      },
      onkeydown: (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          submit();
        }
      },
    });
    const modes = el(
      'div',
      { class: 'hz-modes', role: 'group', 'aria-label': 'Run target' },
      modeButton('desktop', '🖥 Desktop'),
      modeButton('phone', '📱 Phone'),
    );
    return el(
      'div',
      { class: 'hz-composer-dock' },
      modes,
      el(
        'div',
        { class: 'hz-composer' },
        input,
        el('button', {
          type: 'button',
          class: 'px btn ghost mini hz-composer-send',
          text: chat.sending ? '…' : 'Send',
          disabled: chat.sending || undefined,
          onclick: submit,
        }),
      ),
    );
  };

  /**
   * One run-target toggle button. Switching redraws the pane; the draft survives because the
   * input value is bound to chat.text.
   */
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

  /** The profile choice for a new chat ('' keeps the CLI's active profile); hidden with <2 profiles. */
  const newChatPicker = () => {
    const names = cache.get('profiles')?.data?.profiles ?? [];
    if (names.length < 2) return null;
    return el(
      'label',
      { class: 'hz-picker' },
      el('span', { class: 'hz-picker-label', text: 'Profile' }),
      el(
        'select',
        {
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
    );
  };

  /** The new-chat card: pick a profile, send the first message; the reply opens the session. */
  const newChatCard = () => {
    if (!chat.newChat) return null;
    return el(
      'section',
      { class: 'hz-card' },
      el('h3', { class: 'hz-card-title', text: 'New chat' }),
      newChatPicker(),
      chat.error
        ? el('p', {
            class: 'hz-note hz-note-error',
            text: chat.error.message ?? 'Chat failed.',
          })
        : null,
      chat.execNote ? el('p', { class: 'hz-note', text: chat.execNote }) : null,
      composer({
        msg: (text) => ({
          type: 'hermes_console',
          view: 'chatSend',
          text,
          profile: newChatProfile || undefined,
          execMode: execMode === 'phone' ? 'phone' : undefined,
        }),
        before: () => {
          chat.newChat = true;
        },
      }),
    );
  };

  /** Sessions: the recent list; opening one pulls its transcript through sessions export. */
  const sessionsList = () =>
    frame(`sessions:${profile}`, 'No sessions found.', (m) =>
      el(
        'div',
        { class: 'hz-list' },
        ...(m.warnings ?? []).map((w) => el('div', { class: 'hz-warn', text: `Not read: ${w}` })),
        ...m.sessions.map((s) => {
          const open = openSession === s.id;
          const detail = open
            ? frame(`session:${s.id}`, 'No transcript.', (d) =>
                el(
                  'div',
                  { class: 'hz-detail' },
                  el('div', { class: 'hz-msgs' }, ...(d.messages ?? []).map(messageRow)),
                  chat.error
                    ? el('p', {
                        class: 'hz-note hz-note-error',
                        text: chat.error.message ?? 'Chat failed.',
                      })
                    : null,
                  chat.execNote ? el('p', { class: 'hz-note', text: chat.execNote }) : null,
                  composer({
                    msg: (text) => ({
                      type: 'hermes_console',
                      view: 'chatSend',
                      text,
                      sessionId: s.id,
                      profile: profile || undefined,
                      execMode: execMode === 'phone' ? 'phone' : undefined,
                    }),
                    before: () => {
                      chat.key = `session:${s.id}`;
                      chat.newChat = false;
                    },
                  }),
                ),
              )
            : null;
          return el(
            'div',
            { class: 'hz-item' },
            row(
              s.title || s.id.slice(0, 14),
              // Aggregated views tag every row with the profile that holds it.
              [s.profile, s.lastActive, s.id.slice(0, 14) + '…'].filter(Boolean),
              () => {
                openSession = open ? null : s.id;
                if (openSession)
                  ensure(`session:${s.id}`, {
                    view: 'session',
                    sessionId: s.id,
                    profile: profile || undefined,
                  });
                renderPane();
              },
              open,
            ),
            detail,
          );
        }),
      ),
    );

  /** One cron run: when it fired, its status and the CLI's detail line. */
  const runRow = (r) =>
    el(
      'div',
      { class: 'hz-run' },
      el('span', { class: 'hz-run-at', text: r.at ?? '—' }),
      pill(
        r.status ?? '?',
        r.status === 'completed' || r.status === 'ok' ? 'ok' : r.status === 'failed' ? 'bad' : null,
      ),
      r.detail ? el('span', { class: 'hz-run-detail', text: r.detail }) : null,
    );

  /** Cron: jobs of the selected profile; opening one pulls its run history. */
  const cronList = () =>
    frame(`cron:${profile}`, 'No scheduled jobs.', (m) =>
      el(
        'div',
        { class: 'hz-list' },
        ...m.cron.jobs.map((j) => {
          const open = openJob === j.id;
          const detail = open
            ? frame(`job:${j.id}:${profile}`, 'No runs recorded.', (d) =>
                el('div', { class: 'hz-runs' }, ...(d.runs ?? []).map(runRow)),
              )
            : null;
          const last = j.lastRun;
          return el(
            'div',
            { class: 'hz-item' },
            row(
              j.name ?? j.id,
              [
                pill(j.state, j.state === 'active' ? 'ok' : null),
                j.schedule,
                last ? `last ${last.status ?? ''}`.trim() : null,
                j.warnings?.length ? `⚠ ${j.warnings.length}` : null,
              ].filter(Boolean),
              () => {
                openJob = open ? null : j.id;
                if (openJob)
                  ensure(`job:${j.id}:${profile}`, {
                    view: 'cronJob',
                    jobId: j.id,
                    profile: profile || undefined,
                  });
                renderPane();
              },
              open,
            ),
            detail,
          );
        }),
      ),
    );

  // ----- status and the phone toggle -----
  /** The gateway/hermes status card: is the scheduler up, and which hermes is this. */
  const statusCard = () =>
    el(
      'section',
      { class: 'hz-card' },
      frame('status', '', (m) => {
        const p = m.presence ?? {};
        const s = m.status ?? {};
        return el(
          'div',
          { class: 'hz-status' },
          el(
            'span',
            { class: 'hz-status-item' },
            'Gateway: ',
            pill(s.gatewayRunning ? 'running' : 'stopped', s.gatewayRunning ? 'ok' : 'bad'),
          ),
          s.pid ? el('span', { class: 'hz-status-item', text: `PID ${s.pid}` }) : null,
          s.heartbeat ? el('span', { class: 'hz-status-item', text: s.heartbeat }) : null,
          s.hosts ? el('span', { class: 'hz-status-item', text: s.hosts }) : null,
          el(
            'span',
            { class: 'hz-status-item' },
            'Hermes: ',
            p.found ? `v${p.version ?? '?'}` : 'not found',
          ),
        );
      }),
    );

  /** The "Allow phone connection" card: toggle, the one-time token, and the reset affordance. */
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

  // ----- the page -----
  /** The sub-tab button row: Profiles / Sessions / Cron. */
  const tabs = () =>
    el(
      'div',
      { class: 'hz-tabs', role: 'tablist', 'aria-label': 'Hermes console' },
      ...['profiles', 'sessions', 'cron'].map((t) =>
        el(
          'button',
          {
            type: 'button',
            role: 'tab',
            class: `hz-tab${sub === t ? ' hz-tab-on' : ''}`,
            'aria-selected': sub === t ? 'true' : 'false',
            onclick: () => {
              sub = t;
              renderPane();
            },
          },
          t[0].toUpperCase() + t.slice(1),
        ),
      ),
    );

  /** The profile picker for the sessions and cron lists ('' keeps the CLI's active profile). */
  const profilePicker = () => {
    const e = cache.get('profiles');
    const names = e?.data?.profiles ?? [];
    if (!names.length) return null;
    return el(
      'label',
      { class: 'hz-picker' },
      el('span', { class: 'hz-picker-label', text: 'Profile' }),
      el(
        'select',
        {
          onchange: (ev) => {
            profile = ev.target.value;
            openSession = null;
            openJob = null;
            renderPane();
          },
        },
        el(
          'option',
          { value: '', selected: profile === '' },
          sub === 'sessions' ? 'All profiles' : 'CLI default',
        ),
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

  /**
   * Builds the whole Hermes page. The panel calls this from its PANES registry on every render; the
   * module's own cache is what makes the data survive those re-renders.
   *
   * Returns: an array of top-level elements for #pane-hermes.
   */
  const page = () => {
    if (!TAURI) {
      return [
        el('h2', { class: 'hz-title', text: 'Hermes' }),
        el('p', {
          class: 'hz-note',
          text: 'Open the Jarvis app to see Hermes data — the browser preview has no sidecar.',
        }),
      ];
    }
    ensure('status', { view: 'status' });
    ensure('profiles', { view: 'profiles' });
    if (sub === 'sessions')
      ensure(`sessions:${profile}`, { view: 'sessions', profile: profile || undefined });
    if (sub === 'cron') ensure(`cron:${profile}`, { view: 'cron', profile: profile || undefined });
    return [
      el(
        'div',
        { class: 'hz-head' },
        el('h2', { class: 'hz-title', text: 'Hermes' }),
        el('span', {
          class: 'hz-sub',
          text: 'Agent profiles, sessions, cron — and a text chat with each agent',
        }),
        el('button', { type: 'button', class: 'px btn ghost mini', onclick: refresh }, 'Refresh'),
      ),
      statusCard(),
      tabs(),
      sub === 'profiles' ? profilesList() : null,
      sub !== 'profiles'
        ? el(
            'div',
            { class: 'hz-picker-row' },
            profilePicker(),
            sub === 'sessions'
              ? el(
                  'button',
                  {
                    type: 'button',
                    class: 'px btn ghost mini',
                    onclick: () => {
                      chat.newChat = !chat.newChat;
                      chat.error = null;
                      renderPane();
                    },
                  },
                  chat.newChat ? 'Close new chat' : 'New chat',
                )
              : null,
          )
        : null,
      sub === 'sessions' ? newChatCard() : null,
      sub === 'sessions' ? sessionsList() : null,
      sub === 'cron' ? cronList() : null,
      lanCard(),
    ];
  };

  /**
   * Handles one panel message (kind hermes or lan): updates the cache and redraws when the pane
   * is the visible one. panel.js routes m.kind 'hermes'/'lan' here.
   *
   * Args:
   *   m: the message Rust forwarded; { kind, view, echo, ... } or { kind: 'lan', action, ... }.
   */
  const onMessage = (m) => {
    if (m.kind === 'lan') {
      // A status answer refreshes the running/port facts; action results replace the whole state
      // (only those carry the one-time token).
      lan = m.action === 'status' ? { ...(lan ?? {}), ...m } : m;
      renderPane();
      return;
    }
    if (m.kind !== 'hermes') return;
    if (m.view === 'chatSend') {
      // A chat answer is an event, not a cached view: fold it into the open transcript, or open
      // the session a brand-new chat just created.
      const sent = chat.pendingText;
      chat.sending = false;
      chat.pendingText = '';
      if (m.error) {
        chat.error = m.error;
      } else if (chat.newChat && m.sessionId) {
        chat.newChat = false;
        openSession = m.sessionId;
        ensure(`session:${m.sessionId}`, {
          view: 'session',
          sessionId: m.sessionId,
          profile: profile || undefined,
        });
      } else {
        chat.error = null;
        const e = cache.get(chat.key);
        if (e?.data && Array.isArray(e.data.messages))
          e.data = {
            ...e.data,
            messages: [
              ...e.data.messages,
              { role: 'user', text: sent },
              { role: 'assistant', text: m.reply ?? '' },
            ],
          };
      }
      // Phone run target: hand the agent's phone-run snippets to the paired phone through the
      // shared exec queue, carrying the conversation so the phone can route the results back.
      if (!m.error && execMode === 'phone') {
        const blocks = extractPhoneRunBlocks(m.reply ?? '');
        if (blocks.length > 0) {
          chat.execNote = `Sent ${blocks.length} snippet${blocks.length === 1 ? '' : 's'} to the phone…`;
          for (const code of blocks) {
            send({
              type: 'hermes_console',
              view: 'execJobEnqueue',
              code,
              sessionId: m.sessionId ?? undefined,
              profile: profile || newChatProfile || undefined,
            });
          }
        }
      }
      renderPane();
      return;
    }
    const e = entry(keyOf(m));
    e.loading = false;
    e.fetched = true;
    e.error = m.error ?? null;
    e.data = m.error ? null : m;
    if (m.view === 'profiles' && m.profiles && !profile) {
      const cur = m.profiles.find((p) => p.current);
      if (cur) profile = cur.name;
    }
    renderPane();
  };

  return { page, onMessage };
})();
