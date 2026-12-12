// hermes-console.js — the panel's "Hermes" page: read-only agent profiles, past sessions, cron jobs and
// gateway status, plus the "Allow phone connection" toggle that pairs the mobile app. Self-contained on
// purpose: it builds its own DOM from cached console messages (the panel re-renders call page() again and
// the data survives), talks to the sidekick through the same invoke bridge as panel.js, and wears the
// Hermes design tokens from hermes-theme.css. In a plain browser preview (no Tauri bridge) it shows a
// gentle notice instead of data.
window.HermesConsole = (() => {
  'use strict';

  const TAURI = window.__TAURI__?.core?.invoke;
  const MAX_TEXT = 600;

  /** Sends one message to the sidekick; a no-op without the Tauri bridge (browser preview). */
  const send = (msg) => {
    if (!TAURI) return;
    TAURI('sidecar_send', { msg }).catch(() => {});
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
                el('div', { class: 'hz-msgs' }, ...(d.messages ?? []).map(messageRow)),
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
        el('span', { class: 'hz-sub', text: 'Agent profiles, sessions and cron — read-only' }),
        el('button', { type: 'button', class: 'px btn ghost mini', onclick: refresh }, 'Refresh'),
      ),
      statusCard(),
      tabs(),
      sub === 'profiles' ? profilesList() : null,
      sub !== 'profiles' ? el('div', { class: 'hz-picker-row' }, profilePicker()) : null,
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
