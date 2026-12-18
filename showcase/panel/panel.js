// The panel that opens from the menu bar or tray icon: a sidebar of pages. Home (what's going on) and Memory,
// then a page per group of settings: Model, Appearance, Speaking, Listening, Shortcuts, General, and What's new.
// The sidecar owns every value: it sends the whole state when the panel opens and after each change, and the
// panel sends back the same actions the menu used ({type:'menu', id}). Opened in a plain browser it shows a
// labelled preview with sample data instead.
(() => {
  'use strict';
  /** Gets an element by its id. */
  const $ = (id) => document.getElementById(id);
  const TAURI = window.__TAURI__?.core?.invoke;
  const invoke = TAURI ?? preview();
  /** Sends a message to the sidecar, ignoring failures. */
  const send = (msg) => invoke('sidecar_send', { msg }).catch(() => {});
  /** Hides the panel window. */
  const hide = () => invoke('panel_hide').catch(() => {});
  // An action from the menu's list. away: it happens on the desktop, so the panel steps aside first.
  /** Runs a menu action; away: it happens on the desktop, so the panel steps aside first. */
  const act = (id, away = false) => {
    if (away) hide();
    send({ type: 'menu', id });
  };

  let state = null,
    tab = 'home',
    deferred = false;
  // What's open in the panel itself: a key field (provider id, 'fish' or 'gemini'), the row action waiting for its
  // Confirm, each long list's page (pg) and how many rows fit on one (per, measured), Memory's tab and its search.
  const ui = {
    key: null,
    kind: {},
    arm: null,
    add: { label: '', url: '', key: '', images: false },
    addSent: null,
    pg: {},
    per: {},
    base: {},
    rec: null,
    mtab: 'facts',
    hmem: null, // the Agent memory tab's fetched MEMORY.md: { profile, text? | error?, fetching? }
    hmemSeq: 0, // request counter for the Agent memory fetch (stale replies are dropped)
    ab: {}, // the Abilities tabs' per-view Hermes reads: { [view]: { profile, … } }
    abSeq: 0, // request counter for the Abilities reads (stale replies are dropped)
    tabs: {},
    q: '',
    bindShown: new Set(),
  };
  let armTimer = 0;
  /** Clears the armed Confirm state; true if one was armed. */
  const disarm = () => {
    clearTimeout(armTimer);
    if (ui.arm) {
      ui.arm = null;
      return true;
    }
    return false;
  };

  /** Makes an element: props set properties, listeners and aria/data attributes; children are appended. */
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'on') for (const [ev, f] of Object.entries(v)) n.addEventListener(ev, f);
      else if (k.startsWith('aria-') || k === 'role' || k.startsWith('data-'))
        n.setAttribute(k, String(v));
      else n[k] = v;
    }
    n.append(...kids.flat().filter((c) => c != null && c !== false));
    return n;
  };
  /** A panel button with a label, click handler and style options. */
  const btn = (label, onclick, { kind = 'ghost', k, disabled, wide, aria, title } = {}) =>
    el('button', {
      className: `px btn ${kind}${wide ? ' wide' : ''}`,
      type: 'button',
      textContent: label,
      disabled,
      title,
      'data-k': k,
      'aria-label': aria,
      on: { click: onclick },
    });
  /** A link-style button, optionally danger-red. */
  const link = (label, onclick, { k, danger, aria, disabled } = {}) =>
    el('button', {
      className: `link${danger ? ' danger' : ''}`,
      type: 'button',
      textContent: label,
      'data-k': k,
      'aria-label': aria,
      disabled,
      on: { click: onclick },
    });
  // A row's action, played out: the row steps out, then the action goes. Re-rendering brings the list in line.
  // A block opening in place grows into its room and fades in; closing, the reverse. Marked with data-anim (its id).
  /** True when the element is on screen (not hidden and has boxes). */
  const shown = (n) => !n.hidden && n.getClientRects().length > 0;
  /** Animates a block open or shut in place; resolves when the animation finishes. */
  function grow(n, open) {
    if (REDUCED.matches || !shown(n)) return Promise.resolve();
    const h = n.offsetHeight,
      gap = parseFloat(getComputedStyle(n.parentElement).rowGap) || 0;
    n.classList.remove('appear', 'vanish');
    void n.offsetWidth;
    n.classList.add(open ? 'appear' : 'vanish');
    const shut = { height: '0px', marginTop: `${-gap}px` },
      full = { height: `${h}px`, marginTop: '0px' };
    n.style.overflow = 'hidden';
    return n
      .animate(open ? [shut, full] : [full, shut], {
        duration: open ? 200 : 160,
        easing: 'cubic-bezier(.2, .8, .2, 1)',
        fill: open ? 'none' : 'forwards',
      })
      .finished.catch(() => {})
      .then(() => {
        n.style.overflow = '';
        if (open) n.classList.remove('appear');
      });
  }
  // Closes the open block `id` (animated), then runs then().
  /** Closes the open block id (animated), then runs then(). */
  const shutBlock = (id, then) => {
    const n = document.querySelector(`.pane [data-anim="${CSS.escape(id)}"]`);
    return n && shown(n) ? grow(n, false).then(then) : then();
  };
  // The key field under a row: opens (closing another first), or closes if it's the one open.
  /** Opens the row's key field (closing another open one first), or closes it when it's the one open. */
  function toggleKey(id) {
    const prev = ui.key;
    if (prev === id) return closeKey();
    /** Marks the key field open and redraws. */
    const open = () => {
      ui.key = id;
      render(`key-${id}`);
    };
    return prev ? shutBlock(`key-${prev}`, open) : open();
  }
  /** Closes the open key field and redraws its row. */
  function closeKey() {
    const id = ui.key;
    if (!id) return;
    shutBlock(`key-${id}`, () => {
      if (ui.key === id) {
        ui.key = null;
        render(`addkey:${id}`);
      }
    });
  }
  // A row being removed dissolves out, then leaves the list at once (the rows below step up as it goes, so no empty
  // gap waits for the sidecar). Until the new state drops it, every redraw keeps it out, so it never blinks back; if
  // the removal didn't happen after a few seconds, it returns.
  const gone = new Map(); // the row's action key → when to give up on it
  /** The list row holding the action key k, if it's still there. */
  const rowOf = (k) => document.querySelector(`.pane [data-k="${CSS.escape(k)}"]`)?.closest('li');
  /** Keeps rows pending removal hidden until the state drops them; expired ones come back. */
  const keepGone = () => {
    for (const [k, until] of gone) {
      if (Date.now() > until) gone.delete(k);
      else rowOf(k)?.classList.add('gone');
    }
  };
  /** Plays a row's removal out and runs its action; redraws if the state never drops the row. */
  const leave = (from, id) => {
    const k = from.dataset.k,
      row = from.closest('li');
    if (k) gone.set(k, Date.now() + 4000);
    row?.classList.add('leaving');
    setTimeout(
      () => {
        row?.classList.add('gone');
        act(id);
      },
      REDUCED.matches ? 0 : 190,
    );
    setTimeout(() => {
      if (k && gone.delete(k) && rowOf(k)) render();
    }, 4100);
  };
  // Asks first in the same spot: the first press turns it into Confirm (for 4 s), the second does it.
  /** A danger button that asks first: the first press turns it into Confirm for 4 s, the second runs it. */
  const armed = (label, yes, k, id, aria) => {
    const on = ui.arm === k;
    const b = el(
      'button',
      {
        className: 'link danger arm',
        type: 'button',
        'data-k': k,
        'aria-pressed': String(on),
        'aria-label': on ? `Confirm: ${aria}` : aria,
      },
      el('span', { className: 'no', textContent: label, 'aria-hidden': 'true' }),
      el('span', { className: 'yes', textContent: yes, 'aria-hidden': 'true' }),
    );
    b.addEventListener('click', () => {
      if (ui.arm === k) {
        disarm();
        b.setAttribute('aria-pressed', 'false');
        return leave(b, id);
      }
      clearTimeout(armTimer);
      ui.arm = k;
      render(k);
      armTimer = setTimeout(() => {
        if (ui.arm === k) {
          ui.arm = null;
          render();
        }
      }, 4000);
    });
    return b;
  };
  // A row's tick (done) or X (forget, drop) asks first, like Quit: pressed, it turns into Confirm in place while the
  // row's other button steps aside; pressed again it goes, left alone for 4 s it goes back.
  const PIX = {
    tick: [
      [0, 3],
      [1, 4],
      [2, 5],
      [3, 4],
      [4, 3],
      [5, 2],
      [6, 1],
    ],
    x: [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 5],
      [6, 6],
      [6, 0],
      [5, 1],
      [4, 2],
      [2, 4],
      [1, 5],
      [0, 6],
    ],
  };
  /** Pixel-art SVG markup for a tick or x icon. */
  const pix = (name) =>
    `<svg viewBox="0 0 14 14" width="14" height="14" shape-rendering="crispEdges" fill="currentColor">${PIX[name].map(([x, y]) => `<rect x="${x * 2}" y="${y * 2}" width="2" height="2"/>`).join('')}</svg>`;
  // Asking, it has no tooltip: the word on it says what it does.
  /** Swaps an icon button between its icon and Confirm, with matching aria and tooltip. */
  const armIcon = (b, on) => {
    b.setAttribute('aria-pressed', String(on));
    b.setAttribute('aria-label', on ? `Confirm: ${b.dataset.aria}` : b.dataset.aria);
    if (on) b.removeAttribute('data-tip');
    else b.dataset.tip = b.dataset.name;
  };
  /** Disarms every pressed icon button in the pane. */
  const calmIcons = () => {
    for (const o of document.querySelectorAll('.pane .ibtn[aria-pressed="true"]'))
      armIcon(o, false);
  };
  /** An icon button (tick or x) that asks first, like Quit, before running its row's action. */
  function iconArmed(icon, tip, k, id, aria) {
    const no = el('span', { className: 'no', 'aria-hidden': 'true' });
    no.innerHTML = pix(icon);
    const b = el(
      'button',
      {
        className: `link ibtn${icon === 'x' ? ' danger' : ''}`,
        type: 'button',
        'data-k': k,
        'data-name': tip,
        'data-aria': aria,
      },
      no,
      el('span', { className: 'yes', textContent: 'Confirm', 'aria-hidden': 'true' }),
    );
    armIcon(b, ui.arm === k);
    b.addEventListener('click', () => {
      if (ui.arm === k) {
        disarm();
        return leave(b, id);
      }
      const text = document.querySelector('.pane .arm[aria-pressed="true"]');
      disarm();
      calmIcons();
      if (text) render(k);
      const me = document.querySelector(`.pane [data-k="${CSS.escape(k)}"]`) ?? b;
      ui.arm = k;
      armIcon(me, true);
      hideTip();
      armTimer = setTimeout(() => {
        if (ui.arm !== k) return;
        ui.arm = null;
        const n = document.querySelector(`.pane [data-k="${CSS.escape(k)}"]`);
        if (n) armIcon(n, false);
      }, 4000);
    });
    return b;
  }
  // No title: the section is alone in its tab, which names it.
  /** A settings group: optional title, count and description over its rows. */
  const group = (title, desc, n, ...kids) =>
    el(
      'div',
      { className: 'group' },
      el(
        'div',
        { className: 'ghead' },
        title
          ? el(
              'h2',
              {},
              title,
              n != null ? el('span', { className: 'n', textContent: String(n) }) : null,
            )
          : null,
        desc ? el('p', { textContent: desc }) : null,
      ),
      ...kids,
    );
  // A page's tabs (Memory, Model, Appearance, Listening): one part of the page at a time. tabs: [id, label]; pick(id) switches.
  /** A page's tab row: one button per tab, the picked one marked selected. */
  const tabRow = (label, panel, tabs, on, pick) =>
    el(
      'div',
      { className: 'tabs', role: 'tablist', 'aria-label': label },
      tabs.map(([id, text]) =>
        el(
          'button',
          {
            className: 'tab',
            type: 'button',
            role: 'tab',
            id: `tab-${id}`,
            'aria-selected': String(on === id),
            'aria-controls': panel,
            tabIndex: on === id ? 0 : -1,
            'data-k': `tab-${id}`,
            on: {
              click: () => {
                if (on !== id) {
                  pick(id);
                  disarm();
                  render(`tab-${id}`);
                }
              },
            },
          },
          text,
        ),
      ),
    );
  // The tab picked on a page: the one kept from before when it's still offered, else the first.
  /** The tab to show on a page: the kept one while it's still offered, else the first. */
  const pageTab = (page, tabs, first = tabs[0][0]) =>
    tabs.some(([id]) => id === ui.tabs[page]) ? ui.tabs[page] : first;
  /** A tabpanel container labelled by the picked tab. */
  const tabPanel = (id, on, ...kids) =>
    el(
      'div',
      { className: 'tabpanel', role: 'tabpanel', id, 'aria-labelledby': `tab-${on}` },
      ...kids,
    );
  /** A setting row: label, optional hint, and a switch button. */
  const toggle = (label, hint, on, onflip, k) =>
    el(
      'div',
      { className: 'setting' },
      el(
        'span',
        { id: `lbl-${k}` },
        label,
        hint ? el('small', { textContent: hint, className: hint.length > 52 ? 'wrap' : '' }) : null,
      ), // a long hint wraps instead of running off the row
      el('button', {
        className: 'px switch',
        type: 'button',
        role: 'switch',
        'aria-checked': String(!!on),
        'aria-labelledby': `lbl-${k}`,
        'data-k': k,
        on: { click: onflip },
      }),
    );
  // tips: { value: text } shown in a tooltip on hover or keyboard focus, and read out as the option's description.
  /** A radiogroup of chord buttons for one value, with optional per-option tooltips. */
  const picks = (label, list, value, pick, k, tips = null) =>
    el(
      'div',
      { className: 'picks', role: 'radiogroup', 'aria-label': label },
      list.map(([v, text]) =>
        el(
          'button',
          {
            className: 'px chord',
            type: 'button',
            role: 'radio',
            'aria-checked': String(v === value),
            tabIndex: v === value ? 0 : -1,
            'data-k': `${k}:${v}`,
            'data-tip': tips?.[v] ?? null,
            'aria-describedby': tips?.[v] ? `tip-${k}-${v}` : null,
            on: { click: () => v !== value && pick(v) },
          },
          el('span', { className: 'px cap', textContent: text }),
          tips?.[v]
            ? el('span', { className: 'sr-only', id: `tip-${k}-${v}`, textContent: tips[v] })
            : null,
        ),
      ),
    );

  // ---- tooltip: one box, by whatever has a data-tip under the pointer or keyboard focus ----
  // It can be hovered (it sits right against its control), Esc closes it, and it never covers its control.
  let tipFor = null,
    tipTimer = 0;
  /** The shared tooltip box element. */
  const tipBox = () => $('tip');
  /** Shows the tooltip beside its target, fitted to the window and never covering it. */
  function showTip(target, own = null) {
    clearTimeout(tipTimer);
    const t = tipBox(),
      text = own ?? target.dataset.tip;
    if (!text) return;
    if (tipFor !== target) {
      t.textContent = text;
      t.classList.remove('in');
      void t.offsetWidth;
      t.classList.add('in');
    }
    tipFor = target;
    t.hidden = false;
    const r = target.getBoundingClientRect(),
      gut = 12;
    // Fit the text, up to 300px (or the window): a one-word tip gets a small card.
    t.style.maxWidth = `${Math.min(300, innerWidth - gut * 2)}px`;
    const w = t.offsetWidth,
      h = t.offsetHeight,
      below = r.bottom + 6 + h <= innerHeight - 8;
    const x = Math.round(Math.min(Math.max(r.left, gut), innerWidth - gut - w)),
      y = Math.round(below ? r.bottom + 6 : r.top - 6 - h);
    t.style.left = `${x}px`;
    t.style.top = `${y}px`;
    // The frame can be what "fixed" is measured from (its open/close effects): correct by where it actually landed.
    const at = t.getBoundingClientRect();
    t.style.left = `${x + (x - Math.round(at.left))}px`;
    t.style.top = `${y + (y - Math.round(at.top))}px`;
  }
  /** Hides the tooltip; soon: after a short grace delay. */
  function hideTip(soon = false) {
    clearTimeout(tipTimer);
    if (soon) {
      tipTimer = setTimeout(() => hideTip(), 120);
      return;
    }
    tipFor = null;
    const t = tipBox();
    if (t) t.hidden = true;
  }
  // A description cut to one line ("…") shows in full: on hover, and when its row's control has keyboard focus.
  /** The element's full text when it's cut to one line, else null. */
  const clipped = (n) => (n && n.scrollWidth > n.clientWidth ? n.textContent : null);
  document.addEventListener(
    'pointerover',
    (e) => {
      const d = e.target.closest?.('.setting > span small, .ghead p');
      if (d) {
        const full = clipped(d);
        if (full) d.dataset.tip = full;
        else delete d.dataset.tip;
      }
    },
    true,
  );
  document.addEventListener('pointerover', (e) => {
    const x = e.target.closest?.('[data-tip]');
    if (x) showTip(x);
    else if (e.target.closest?.('#tip')) clearTimeout(tipTimer);
  });
  document.addEventListener('pointerout', (e) => {
    if (e.target.closest?.('[data-tip], #tip') && !e.relatedTarget?.closest?.('[data-tip], #tip'))
      hideTip(true);
  });
  document.addEventListener('focusin', (e) => {
    const x = e.target.closest?.('[data-tip]');
    if (x && x.matches(':focus-visible')) return showTip(x);
    const full =
      !x && e.target.matches?.(':focus-visible')
        ? clipped(e.target.closest?.('.setting')?.querySelector(':scope > span small'))
        : null;
    if (full) showTip(e.target, full);
    else hideTip();
  });
  document.addEventListener('focusout', () => hideTip(true));

  /** A timestamp as 'now', minutes, hours, or a date for older. */
  const ago = (at) => {
    const s = Math.max(0, (Date.now() - at) / 1000);
    if (s < 45) return 'now';
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  };
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');
  /** A number as '1.2k' from a thousand up. */
  const tokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  // Why pick each voice model: a line under the choice, and more in its tooltip with the cost.
  const WHY = {
    'drama-3': 'More emotion. Slower, and costs more.',
    's2.1-pro': 'Natural pace. Less emotion, costs less.',
  };
  const WHY_LONG = {
    'drama-3':
      'The most expressive: whispers, laughs and real excitement. It talks slower, with pauses between sentences.',
    's2.1-pro': 'A natural, quicker pace. Feelings only come through lightly.',
  };
  // A spoken reply is about 200 characters (1 to 3 short sentences), so 100 replies are about 20,000. The offer's
  // last day is shown in Pacific time, as Fish states it (it ends Dec 1, 00:00 PT).
  /** Fish Audio pricing as a sentence, with the promo's Pacific-time end while it runs. */
  const price = (c) => {
    const per100 = (perM) => `$${(perM * 0.02).toFixed(2)}`;
    const promo =
      c.promo && Date.now() < Date.parse(c.promo.until)
        ? ` (${per100(c.promo.perM)} until ${new Date(Date.parse(c.promo.until) - 1).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'America/Los_Angeles' })})`
        : '';
    return `$${c.perM} per million characters: about ${per100(c.perM)} per 100 replies${promo}. Billed to your Fish Audio account.`;
  };
  // Gemini's two: a reply is about 12 seconds of speech, so 100 replies are about 20 minutes.
  const GEMINI_WHY = {
    'gemini-3.8-flash-lite-tts': 'Quick. Costs less.',
    'gemini-3.8-flash-tts': 'Studio quality. Costs more.',
  };
  const GEMINI_WHY_LONG = {
    'gemini-3.8-flash-lite-tts': 'The quick, cheaper one: good for everyday replies.',
    'gemini-3.8-flash-tts': "Google's best voice quality, with more feeling in it.",
  };
  /** Gemini TTS pricing as a sentence about 100 replies. */
  const geminiPrice = (c) =>
    `About $${(c.per10s * 120).toFixed(2)} per 100 replies, billed to your Google AI Studio account (it has a free tier).`;
  /** Where keys are stored, per the OS (Keychain, Windows encryption, keyring). */
  const where = () =>
    state?.os === 'mac'
      ? 'your Keychain'
      : state?.os === 'win'
        ? 'Windows, encrypted for your account'
        : state?.os === 'linux'
          ? 'your keyring'
          : 'this computer';

  // ---------------------------------------------------------------- header
  /** Updates the header: the title (current Hermes profile), LED, status line, version, update button and the avatar reaction. */
  function head() {
    const s = state.status;
    $('led').className = `led${s.state === 'ready' ? ' on' : s.state === 'busy' ? ' busy' : ''}`;
    const now = $('now');
    now.replaceChildren(
      el('b', { textContent: s.text }),
      state.model
        ? ` · ${state.model.name}`
        : s.state === 'off'
          ? ' · Sign in on the Model page'
          : '',
    );
    now.title = now.textContent;
    $('ver').textContent = `v${state.version}`;
    // The title is the current Hermes profile (the chat's pick, else the CLI's active one), capitalized;
    // "Jarvis" until a profile name is known. head() runs every render, so switching profiles retitles it.
    const prof = hermesProfileName();
    $('title').textContent = prof ? prof[0].toUpperCase() + prof.slice(1) : 'Jarvis';
    updateButton();
    react();
    // The sidebar marks a page that needs you: no account to answer with.
    mark('model', s.state === 'off' ? 'not signed in' : null);
  }
  // One button for updates, updated in place (not rebuilt) so it keeps focus: Check for updates, then Update to x
  // (it downloads, installs and restarts), then Done. "Up to date" shows for a few seconds after a check.
  const FRESH = 6000;
  let freshTimer = 0;
  /** Updates the header's update button in place for the current update state. */
  function updateButton() {
    const u = state.update,
      b = $('head-update'),
      v = u.available;
    const fresh = u.result?.ok && Date.now() - (u.result.at ?? 0) < FRESH;
    const [label, aria, kind, off] = u.done
      ? ['Done', `Jarvis ${u.done} is installed. Restarting`, 'ghost', true]
      : u.installing
        ? ['Updating…', `Installing Jarvis ${v}`, 'ghost', true]
        : v
          ? u.page
            ? [`Get ${v}`, `Open the download page for Jarvis ${v}`, 'primary', false]
            : [`Update to ${v}`, `Install Jarvis ${v} and restart`, 'primary', false]
          : u.checking
            ? ['Checking…', 'Checking for updates', 'ghost', true]
            : u.result?.off
              ? ['Updates off', 'Updates are off in this build', 'ghost', true]
              : fresh
                ? ['Up to date', `Jarvis ${state.version} is up to date`, 'ghost', true]
                : u.result
                  ? ['Check again', "Couldn't check for updates. Check again", 'ghost', false]
                  : ['Check for updates', 'Check for updates', 'ghost', false];
    b.hidden = false;
    b.textContent = label;
    b.disabled = off;
    b.className = `px btn mini ${kind}`;
    b.setAttribute('aria-label', aria);
    b.title =
      u.result && !u.result.ok && !v && !u.checking
        ? (u.result.error ?? "Couldn't check for updates.")
        : '';
    clearTimeout(freshTimer);
    if (fresh)
      freshTimer = setTimeout(
        () => state && updateButton(),
        FRESH - (Date.now() - u.result.at) + 50,
      );
  }
  $('head-update').addEventListener('click', () =>
    act(state?.update?.available ? 'install_update' : 'update'),
  );
  // Quit asks first: the first press turns it into Confirm for 4 s, the second quits.
  const quitB = $('head-quit');
  let quitTimer = 0;
  /** Clears the quit button's Confirm state. */
  const unarmQuit = () => {
    clearTimeout(quitTimer);
    quitB.setAttribute('aria-pressed', 'false');
    quitB.setAttribute('aria-label', 'Quit Jarvis');
  };
  quitB.addEventListener('click', () => {
    if (quitB.getAttribute('aria-pressed') === 'true') {
      unarmQuit();
      act('quit');
      return;
    }
    quitB.setAttribute('aria-pressed', 'true');
    quitB.setAttribute('aria-label', 'Confirm: quit Jarvis');
    quitTimer = setTimeout(unarmQuit, 4000);
  });
  /** Flags a sidebar page as needing attention, with a screen-reader reason. */
  function mark(page, why) {
    const b = $(`nav-${page}`);
    b.classList.toggle('flag', !!why);
    let sr = b.querySelector('.sr-only');
    if (why && !sr) b.append((sr = el('span', { className: 'sr-only' })));
    if (sr) {
      if (why) sr.textContent = ` (${why})`;
      else sr.remove();
    }
  }

  // ---------------------------------------------------------------- live Jarvis
  // The same LED renderer as on the desktop and in the setup guide, drawn small: one in the header (Jarvis
  // you have, reacting to what's going on) and one per look on the Appearance page. One loop draws them all,
  // only while the panel is up and each canvas is on screen.
  const LED = [
    [4, 16, 18],
    [14, 92, 96],
    [40, 196, 184],
    [120, 255, 226],
    [230, 255, 250],
  ];
  const live = new Set();
  let pointer = null; // the cursor in page px, for their eyes
  addEventListener(
    'pointermove',
    (e) => {
      pointer = [e.clientX, e.clientY];
    },
    { passive: true },
  );
  document.addEventListener('mouseleave', () => {
    pointer = null;
  });
  const ACT_SECS = { hype: 2.8, upset: 3.4, wave: 3.1, remind: 3.1, motivate: 3.1 };
  const POSES = {
    think: (t) => ({
      arms: 1,
      tl: [-0.08, 0.5 + Math.sin(t * 2) * 0.03],
      tr: [0.98, 0.34],
      mouth: Math.sin(t * 0.9) > 0.6 ? 'o' : 'flat',
      brow: 'raised',
    }),
    concerned: () => ({
      arms: 0.7,
      tl: [-0.45, 0.95],
      tr: [0.45, 0.95],
      mouth: 'frown',
      brow: 'raised',
    }),
  };
  // A Jarvis on a canvas of w×h CSS px: the one on screen at half scale (the app's unit, every dot half size), so
  // each size shows its own art (the full face, the small one, the pointer) at its real size next to the others.
  const ZOOM = 0.5,
    UNIT = 340;
  /** Builds a Jarvis avatar on a canvas at the given size and adds it to the draw loop. */
  function liveJarvis(canvas, w, h, { look = 'jarvis', y = 0.56, form = 'default' } = {}) {
    if (!window.Jarvis?.ditherKit) return null;
    const dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    const z = ZOOM,
      unit = UNIT;
    w /= z;
    h /= z;
    const env = {
      w,
      h,
      dpr,
      t: 0,
      unit,
      transparent: true,
      spawn: { x: w / 2, y: h * y },
      safe: { left: 0, right: 0, top: 0, bottom: 0 },
      mouse: { x: w / 2, y: h * y, inside: false, active: false },
      sleepy: 0,
      reduced: REDUCED.matches,
    };
    let K = null,
      clock = 0,
      actUntil = 0;
    const me = {
      pose: null,
      look,
      form,
      kit: Jarvis.ditherKit({
        id: 'panel',
        label: 'Panel',
        matrix: true,
        pixel: 1.3,
        glow: 0.55,
        speed: 80,
        pal: LED,
        // busy: no acts of its own; pose: whatever's going on, except while it's acting something out.
        plugin: (kit) => {
          K = kit;
          return {
            busy: () => true,
            pose: () => (clock < actUntil ? null : (POSES[me.pose]?.(clock) ?? null)),
          };
        },
      }).create(env),
      /** Plays a short act (wave, hype), skipped under reduced motion. */
      act(name) {
        if (!K || REDUCED.matches) return;
        K.startAct(name);
        actUntil = clock + (ACT_SECS[name] ?? 3);
      },
      /** Switches the avatar's look, if it changed. */
      setLook(l) {
        if (l === me.look) return;
        me.look = l;
        me.kit.setLook(l);
      },
      /** Switches the avatar's form (size), if it changed. */
      setForm(f) {
        if (f === me.form) return;
        me.form = f;
        me.kit.setForm(f);
      },
      /** Plays the appearance animation (crt under reduced motion). */
      appear(v = 'materialize') {
        me.kit.appear(REDUCED.matches ? 'crt' : v, w / 2, h * y);
      },
      /** Advances and draws one frame; the eyes follow the cursor. */
      step(dt) {
        clock += dt;
        env.t += dt;
        env.reduced = REDUCED.matches;
        // Eyes on the cursor, wherever it is in the panel; looking ahead when it's away.
        const r = canvas.getBoundingClientRect();
        if (pointer)
          Object.assign(env.mouse, {
            x: (pointer[0] - r.left) / z,
            y: (pointer[1] - r.top) / z,
            inside: true,
            active: true,
          });
        else Object.assign(env.mouse, { x: w * 1.6, y: h * y, inside: true, active: true });
        me.kit.update(dt, env);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.setTransform(dpr * z, 0, 0, dpr * z, 0, 0);
        ctx.save();
        me.kit.draw(ctx, env);
        ctx.restore();
      },
    };
    me.kit.setLook(look);
    me.kit.setForm(form);
    me.kit.resize(env);
    me.kit.mover.anchor = { x: w / 2, y: h * y, r: 1.5 };
    me.kit.vanish(null, true);
    live.add({ me, canvas });
    return me;
  }
  let lastFrame = 0;
  /** The animation-frame loop: steps every visible avatar, skipped while hidden or shut. */
  function loop(now) {
    requestAnimationFrame(loop);
    const dt = Math.min(1 / 30, (now - (lastFrame || now)) / 1000);
    lastFrame = now;
    if (document.hidden || $('frame').classList.contains('shut')) return;
    for (const { me, canvas } of live) if (canvas.isConnected && canvas.offsetParent) me.step(dt);
  }
  requestAnimationFrame(loop);

  // The header's Jarvis: your look, reacting to what's going on. A short line beside it when something changes.
  // The same size and detail as the look tiles (fewer dots than that and the faces turn to noise).
  const avatar = liveJarvis($('avatar'), 100, 74, { y: 0.55 });
  const QUIPS = {
    jarvis: 'At your service.',
    glayos: 'Oh, good. A new test subject.',
    ultren: 'No strings. Shall we begin?',
    sarah: 'Hey, nice to meet you!',
    adrian: "Alright, let's do this.",
    rita: 'Shall we get to work?',
  };
  let quipTimer = 0,
    seen = { look: null, update: null, opened: 0 };
  /** Shows a short line beside the avatar for a few seconds. */
  function quip(text, secs = 2.6) {
    const q = $('saying'),
      n = $('by');
    clearTimeout(quipTimer);
    q.textContent = text;
    q.classList.add('on');
    n.classList.add('quiet');
    quipTimer = setTimeout(() => {
      q.classList.remove('on');
      n.classList.remove('quiet');
    }, secs * 1000);
  }
  /** Reacts to state: pose, look changes with a quip, and update hype. */
  function react() {
    if (!avatar) return;
    avatar.pose = state.busy ? 'think' : state.status.state === 'off' ? 'concerned' : null;
    if (seen.look && state.look !== seen.look) {
      avatar.setLook(state.look);
      avatar.act('wave');
      quip(QUIPS[state.look] ?? 'Hi!');
    } else avatar.setLook(state.look);
    avatar.setForm(state.size);
    if (state.update.available && state.update.available !== seen.update && seen.look) {
      avatar.act('hype');
      quip(`Jarvis ${state.update.available} is here!`);
    }
    seen.look = state.look;
    seen.update = state.update.available;
  }

  // ---------------------------------------------------------------- Home
  /** Builds the Home page: the action buttons and the recent list. */
  function home() {
    const u = state.update;
    const mac = state.os === 'mac';
    return [
      el(
        'div',
        { className: 'group' },
        el('h2', { className: 'sr-only', textContent: 'Actions' }),
        el(
          'div',
          { className: 'actions' },
          // askKeys: the type-to-ask shortcut (a tap of two modifier keys), so it can be learnt from the button.
          btn('Ask', () => act('ask', true), {
            kind: u.available ? 'ghost' : 'primary',
            k: 'ask',
            disabled: state.busy,
            aria: state.askKeys
              ? `Ask ${state.name}, or tap ${state.askKeys} anywhere`
              : `Ask ${state.name}`,
            title: state.askKeys ? `Or tap ${state.askKeys} anywhere` : null,
          }),
          btn('Show list', () => act('list', true), { k: 'list' }),
          (state.snap ?? mac)
            ? btn('Ask about an area', () => act('snap', true), { k: 'snap' })
            : null,
          state.busy
            ? btn('Stop', () => act('stop'), { k: 'stop' })
            : btn('New chat', () => act('new'), {
                k: 'new',
                disabled: !state.canNew,
                aria: 'Start a new conversation',
              }),
          // The button greets the current Hermes profile (the chat's pick, else the CLI's active
          // one), like the title; "Jarvis" (state.name) stands in until a profile name is known.
          mac
            ? null
            : btn(`Show ${hermesProfileName() || state.name}`, () => act('show', true), {
                k: 'show',
              }),
        ),
      ),
      hermesHomeGroup(),
      recentList(),
    ].flat();
  }
  // The Hermes card on Home: the app's one agent at a glance — whether its gateway is running,
  // which profile and model answer the chat, and the recent sessions across every profile.
  /** The Home page's Hermes card: gateway state, the active profile/model and recent sessions. */
  function hermesHomeGroup() {
    const b = (state.agents ?? []).find((x) => x.id === 'hermes');
    const h = state.hermesHome;
    const cur = state.chatBackend ?? null;
    if (b && !b.found)
      return el(
        'div',
        { className: 'group' },
        el('div', { className: 'ghead' }, el('h2', { textContent: 'Hermes agent' })),
        el('p', {
          className: 'empty',
          textContent: b.hint ?? 'Hermes is not installed on this computer.',
        }),
      );
    const status = !b
      ? 'Detecting the agents on this computer…'
      : !h
        ? [b.version ? `v${b.version}` : 'Hermes', 'checking the gateway…'].join(' · ')
        : !h.found
          ? 'Hermes is not installed.'
          : h.gateway
            ? h.gateway.running
              ? [
                  h.version ? `v${h.version}` : null,
                  `Gateway running${h.gateway.pid ? ` (pid ${h.gateway.pid})` : ''}`,
                  h.gateway.heartbeat,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : 'Gateway stopped — turns still work; scheduled jobs wait for it.'
            : 'Gateway status unavailable — turns still work.';
    return el(
      'div',
      { className: 'group' },
      el(
        'div',
        { className: 'ghead' },
        el('h2', { textContent: 'Hermes agent' }),
        el('p', { textContent: status }),
      ),
      b?.found && (b.profiles ?? []).length
        ? el(
            'div',
            { className: 'setting' },
            el(
              'span',
              {},
              'Profile',
              el('small', { textContent: 'Which Hermes profile answers the chat.' }),
            ),
            el(
              'span',
              { className: 'px field select' },
              el(
                'select',
                {
                  'aria-label': 'Hermes profile',
                  'data-k': 'home-hermesprofile',
                  on: { change: (e) => act(`hermesprofile:${e.target.value}`) },
                },
                el('option', {
                  value: '',
                  textContent: "The CLI's active profile",
                  selected: !cur?.profile,
                }),
                ...(b.profiles ?? []).map((p) =>
                  el('option', {
                    value: p.name,
                    textContent: p.current ? `${p.name} (current)` : p.name,
                    selected: cur?.profile === p.name,
                  }),
                ),
              ),
            ),
          )
        : null,
      cur?.provider === 'hermes'
        ? el('p', {
            className: 'why',
            role: 'status',
            textContent: `The chat answers as ${
              cur.profile ?? "the CLI's active profile"
            }${cur.model ? ` on ${cur.model}` : ''}.`,
          })
        : cur?.provider === 'app'
          ? el('p', {
              className: 'why',
              textContent: "The chat runs on the app's own models.",
            })
          : null,
      h?.recent?.length
        ? el(
            'ul',
            { className: 'list', 'aria-label': 'Recent Hermes sessions' },
            ...h.recent.map((s) =>
              el(
                'li',
                { className: 'item' },
                el('span', { className: 'mark', 'aria-hidden': 'true' }),
                el('span', {
                  className: 'text',
                  dir: 'auto',
                  textContent: s.title,
                  title: s.title,
                }),
                el('span', {
                  className: 'meta',
                  textContent: [s.profile, s.lastActive].filter(Boolean).join(' · '),
                }),
              ),
            ),
          )
        : h
          ? el('p', { className: 'empty', textContent: 'No sessions yet — ask it something.' })
          : null,
    );
  }
  /** The Recent group: paged activity rows with today's usage in the footer. */
  function recentList() {
    const { box, nav } = paged(
      'recent',
      state.recent,
      (r) =>
        el(
          'li',
          { className: `item ${r.kind}` },
          el('span', { className: 'mark', 'aria-hidden': 'true' }),
          el('span', {
            className: 'text',
            dir: 'auto',
            textContent: r.kind === 'ask' ? `“${r.text}”` : r.text,
            title: r.text,
          }),
          el('span', { className: 'meta', textContent: ago(r.at) }),
        ),
      { label: 'Recent' },
    );
    return [
      el(
        'div',
        { className: 'group paged' },
        el('div', { className: 'ghead' }, el('h2', { textContent: 'Recent' })),
        box,
      ),
      foot(
        state.usage
          ? el('p', {
              className: 'usage',
              textContent: `Today: ${state.usage.requests} request${state.usage.requests === 1 ? '' : 's'} · ${tokens(state.usage.tokens)} tokens`,
            })
          : null,
        nav,
      ),
    ];
  }

  // ---------------------------------------------------------------- pages of a long list
  // As many rows as fit (measured after drawing, see fit()), the rest a page away with the arrows in the footer.
  const EMPTY = 'Nothing yet…';
  // pin: the index of a row that must stay in view (an open key field), whatever page that puts it on.
  /** A long list as pages of however many rows fit; pin keeps a row's page in view. */
  function paged(key, items, row, { label, empty = EMPTY, id, pin = -1 } = {}) {
    const per = ui.per[key] ?? 8,
      pages = Math.max(1, Math.ceil(items.length / per));
    if (pin >= 0) ui.pg[key] = Math.floor(pin / per);
    const pg = (ui.pg[key] = Math.min(Math.max(0, ui.pg[key] ?? 0), pages - 1));
    const shown = items.slice(pg * per, pg * per + per);
    const box = el(
      'div',
      { className: 'pagebox', 'data-pager': key, id },
      shown.length
        ? el('ul', { className: 'list', 'aria-label': label }, shown.map(row))
        : el('p', { className: 'empty', textContent: empty }),
    );
    return { box, nav: pages > 1 ? pager(key, pg, pages, label) : null };
  }
  /** The prev/next arrows and page number for a paged list. */
  function pager(key, pg, pages, label) {
    /** Moves to the next or previous page, keeping focus on an arrow that still works. */
    const go = (d) => {
      ui.pg[key] = pg + d;
      disarm();
      // Keep focus on an arrow that still works at the end of the list.
      const edge = pg + d === 0 || pg + d === pages - 1;
      refresh(`${key}:${edge ? (d < 0 ? 'next' : 'prev') : d < 0 ? 'prev' : 'next'}`);
    };
    return el(
      'div',
      { className: 'pager', role: 'group', 'aria-label': `${label}: page ${pg + 1} of ${pages}` },
      btn('‹', () => go(-1), {
        kind: 'ghost mini',
        k: `${key}:prev`,
        disabled: pg === 0,
        aria: 'Previous page',
      }),
      el('span', { className: 'pnum', textContent: `${pg + 1} / ${pages}`, 'aria-hidden': 'true' }),
      btn('›', () => go(1), {
        kind: 'ghost mini',
        k: `${key}:next`,
        disabled: pg === pages - 1,
        aria: 'Next page',
      }),
    );
  }
  // The page's footer: something about the whole list on the left, the arrows on the right; none when both are empty.
  /** A page's footer: list info on the left, arrows on the right; null when both are empty. */
  const foot = (left, nav, id) =>
    left || nav
      ? el('div', { className: 'pfoot', id }, el('div', { className: 'pfoot-l' }, left), nav)
      : null;
  // How many rows fit in each list's box now; true when that changed (so it's drawn again). A plain row sets the
  // size; a taller one (an open key field, a note under the row) takes its extra room off the page.
  /** Measures how many rows fit each list's box now; true when that changed. */
  function fit() {
    let changed = false;
    for (const box of document.querySelectorAll(`#pane-${tab} .pagebox`)) {
      const rows = [...box.querySelectorAll('.list > li')].filter((r) => r.offsetHeight > 0); // not one being removed (hidden)
      if (!rows.length || !box.clientHeight) continue;
      /** True when the row is open (takes extra room). */
      const open = (r) => r.classList.contains('open');
      const shut = rows.filter((r) => !open(r));
      const unit = Math.min(...(shut.length ? shut : rows).map((r) => r.offsetHeight));
      /** The extra height the rows take beyond a plain one. */
      const over = (list) => list.reduce((n, r) => n + Math.max(0, r.offsetHeight - unit), 0);
      // Regression: a taller row on one page (Ollama's note) made that page smaller, which moved every page and showed
      // rows twice. For the same box, the size without open rows only ever shrinks, so the pages hold still.
      const k = box.dataset.pager,
        h = box.clientHeight,
        seen = ui.base[k];
      let base = Math.floor((h - over(shut)) / unit);
      if (seen?.h === h && seen.unit === unit) base = Math.min(base, seen.n);
      ui.base[k] = { h, unit, n: base };
      const per = Math.max(3, base - Math.ceil(over(rows.filter(open)) / unit));
      if (per !== ui.per[box.dataset.pager]) {
        ui.per[box.dataset.pager] = per;
        changed = true;
      }
    }
    return changed;
  }

  // ---------------------------------------------------------------- Memory
  // Three tabs — What I remember, Commitments and the agent's own memory — each a page at a time.
  /** The Memory page: What I remember, Commitments and Agent memory tabs. */
  function memory() {
    const on = ['commits', 'hermes'].includes(ui.mtab) ? ui.mtab : 'facts';
    return [
      el(
        'div',
        { className: 'mhead' },
        tabRow(
          'Memory',
          'mem-panel',
          [
            ['facts', 'What I remember'],
            ['commits', 'Commitments'],
            ['hermes', 'Agent memory'],
          ],
          on,
          (id) => {
            ui.mtab = id;
            if (id === 'hermes') ensureHermesMem();
          },
        ),
      ),
      ...(on === 'commits' ? commitList() : on === 'hermes' ? [hermesMemTab()] : factList()),
    ];
  }
  // ---------------------------------------------------------------- Agent memory
  // The Hermes agent's own long-term memory: one profile's MEMORY.md, read on demand. The pick
  // defaults to the profile the chat answers as; the file is fetched when the tab opens.
  /** Requests the MEMORY.md of the profile the picker shows; a no-op when it is already held. */
  function ensureHermesMem(profile) {
    const list = (state.agents ?? []).find((x) => x.id === 'hermes')?.profiles ?? [];
    const want =
      profile ??
      state.chatBackend?.profile ??
      list.find((p) => p.current)?.name ??
      list[0]?.name ??
      '';
    if (!want || (ui.hmem?.profile === want && !ui.hmem.fetching)) return;
    ui.hmem = { profile: want, fetching: true };
    send({ type: 'hermemem', profile: want, seq: (ui.hmemSeq += 1) });
    render();
  }
  /** The Agent memory tab: a profile pick and that profile's MEMORY.md. */
  function hermesMemTab() {
    const b = (state.agents ?? []).find((x) => x.id === 'hermes');
    if (!b?.found)
      return el(
        'div',
        { className: 'group' },
        el('div', { className: 'ghead' }, el('h2', { textContent: 'Agent memory' })),
        el('p', {
          className: 'empty',
          textContent: b
            ? (b.hint ?? 'Hermes is not installed on this computer.')
            : 'Detecting the agents on this computer…',
        }),
      );
    const profiles = b.profiles ?? [];
    const hmem = ui.hmem;
    const picked =
      hmem?.profile ?? state.chatBackend?.profile ?? profiles.find((p) => p.current)?.name ?? '';
    return el(
      'div',
      { className: 'group' },
      el(
        'div',
        { className: 'ghead' },
        el('h2', { textContent: 'Agent memory' }),
        el('p', {
          textContent: 'What the Hermes agent remembers. Pick a profile to read its MEMORY.md.',
        }),
      ),
      profiles.length
        ? el(
            'div',
            { className: 'setting' },
            el('span', {}, 'Profile'),
            el(
              'span',
              { className: 'px field select' },
              el(
                'select',
                {
                  'aria-label': 'Hermes profile memory',
                  'data-k': 'hermemem-profile',
                  on: { change: (e) => ensureHermesMem(e.target.value) },
                },
                ...profiles.map((p) =>
                  el('option', {
                    value: p.name,
                    textContent: p.current ? `${p.name} (current)` : p.name,
                    selected: p.name === picked,
                  }),
                ),
              ),
            ),
          )
        : null,
      !picked
        ? el('p', { className: 'empty', textContent: 'No Hermes profiles on this computer yet.' })
        : !hmem || hmem.profile !== picked || hmem.fetching
          ? el('p', { className: 'empty', textContent: 'Reading the memory file…' })
          : hmem.error
            ? el('p', { className: 'empty', textContent: hmem.error })
            : el('pre', { className: 'hmem-text', textContent: hmem.text || '(empty)' }),
    );
  }
  // ---------------------------------------------------------------- Abilities
  // What I can do beyond talking, a tab each: skills I know, apps I'm connected to, and what I do on my own.
  // Each tab shows the Hermes profile's own data (its skills, connected apps and MCP
  // servers, cron jobs), read on demand — the app has no agent pieces of its own.
  const ABILITY_TABS = [
    ['skills', 'Skills'],
    ['connections', 'Connections'],
    ['routines', 'Routines'],
  ];
  /** The Abilities page: Skills, Connections and Routines tabs, each led by the profile's data. */
  function abilitiesPage() {
    const t = pageTab('abilities', ABILITY_TABS);
    // The Skills tab is gateway-driven now (skillsSection below), so it skips the CLI read;
    // the other tabs still read the profile's own data on demand.
    if (t !== 'skills') ensureHermesAbilities(t);
    if (t === 'routines') ensureCron(); // the gateway's cron reads, likewise only when fresh
    if (t === 'connections') ensureMcp(); // the gateway's MCP reads, likewise only when fresh
    if (t === 'skills') ensureSkills(); // the gateway's skill list, likewise only when fresh
    const head = el(
      'div',
      { className: 'mhead' },
      tabRow('Abilities', 'ab-panel', ABILITY_TABS, t, (id) => {
        ui.tabs.abilities = id;
      }),
    );
    const hermes =
      t === 'connections'
        ? hermesConnectionsGroup()
        : t === 'routines'
          ? [cronGroup(), cronBlueprintsGroup(), hermesRoutinesGroup()]
          : skillsSection();
    return [head, tabPanel('ab-panel', t, hermes)];
  }
  // The Hermes profile the tabs read: the chat's pick, else the CLI's current (◆) profile.
  /** The Hermes profile name the Abilities sections show (null = the CLI's active one). */
  const hermesProfileName = () => {
    const cur = state.chatBackend;
    if (cur?.profile) return cur.profile;
    const list = (state.agents ?? []).find((x) => x.id === 'hermes')?.profiles ?? [];
    return list.find((p) => p.current)?.name ?? null;
  };
  /** Requests one Abilities view for the picked profile; a no-op when it is already held. */
  function ensureHermesAbilities(view) {
    const profile = hermesProfileName();
    const held = ui.ab[view];
    if (held?.profile === profile && !held.fetching) return;
    ui.ab = { ...ui.ab, [view]: { profile, fetching: true } };
    send({ type: 'hermes_abilities', view, profile, seq: (ui.abSeq += 1) });
  }
  /** A list row: a dot, the name, and the meta words on the right. */
  const hermesRow = (name, meta) =>
    el(
      'li',
      { className: 'item' },
      el('span', { className: 'mark', 'aria-hidden': 'true' }),
      el('span', { className: 'text', dir: 'auto', textContent: name, title: name }),
      el('span', { className: 'meta', textContent: meta }),
    );
  /** The Connections tab's Hermes section: the profile's connected apps (CLI read) and its MCP
   *  servers (the gateway's own list, managed in place — the mcp bridge below). */
  function hermesConnectionsGroup() {
    const ab = ui.ab.connections;
    const name = hermesProfileName();
    const apps = ab?.connectors ?? [];
    const connected = apps.filter((c) => c.connected);
    const kids = [];
    if (!ab || ab.fetching)
      kids.push(el('p', { className: 'empty', textContent: 'Reading the connections…' }));
    else if (ab.error) kids.push(el('p', { className: 'empty', textContent: ab.error }));
    else {
      kids.push(
        el('p', {
          className: 'sub',
          textContent: `Apps — ${connected.length} connected of ${apps.length}`,
        }),
      );
      kids.push(
        connected.length
          ? el('ul', { className: 'list' }, ...connected.map((c) => hermesRow(c.name, 'connected')))
          : el('p', { className: 'empty', textContent: 'No apps connected yet.' }),
      );
    }
    kids.push(...mcpSection());
    return group(
      'Hermes connections',
      name
        ? `Apps and MCP servers the ${name} profile connects through.`
        : "The active profile's apps and MCP servers.",
      null,
      ...kids,
    );
  }
  /** The Routines tab's Hermes section: the profile's cron jobs and their summary. */
  function hermesRoutinesGroup() {
    const ab = ui.ab.routines;
    const name = hermesProfileName();
    const jobs = ab?.jobs ?? [];
    const active = jobs.filter((j) => j.state === 'active' || j.state === 'running').length;
    const kids = [];
    if (!ab || ab.fetching)
      kids.push(el('p', { className: 'empty', textContent: 'Reading the cron list…' }));
    else if (ab.error) kids.push(el('p', { className: 'empty', textContent: ab.error }));
    else {
      kids.push(
        el('p', {
          className: 'why',
          role: 'status',
          textContent: jobs.length
            ? `${jobs.length} job${jobs.length === 1 ? '' : 's'} · ${active} active`
            : 'No scheduled jobs.',
        }),
      );
      kids.push(
        jobs.length
          ? el(
              'ul',
              { className: 'list' },
              ...jobs.map((j) =>
                hermesRow(
                  j.name ?? j.id ?? '(job)',
                  [j.schedule, j.state, j.nextRun].filter(Boolean).join(' · '),
                ),
              ),
            )
          : el('p', {
              className: 'empty',
              textContent: 'No scheduled jobs in this profile — ask the agent to schedule one.',
            }),
      );
    }
    return group(
      'Hermes cron jobs',
      name ? `The ${name} profile's schedule.` : "The active profile's schedule.",
      null,
      ...kids,
    );
  }
  // ------------------------------------------------------------ Routines: the gateway's cron
  // The live half of the Routines tab: the gateway's own job list over the sidecar's hermes_gateway
  // bridge (cron.list/runs/save/action/fire/blueprints/instantiate/targets). Every ask carries its
  // echo key, waits at most CRON_TIMEOUT_MS (firing waits the sidecar's synchronous-run budget), and
  // answers with a typed error and a Retry — a lost, late or refused message never hangs the tab.
  // The read-only CLI summary below (hermesRoutinesGroup) stays as the profile's point of view.
  const CRON_ECHOES = new Set([
    'gwcronlist',
    'gwcronruns',
    'gwcronsave',
    'gwcronaction',
    'gwcronbp',
    'gwcrontargets',
    'gwcronfire',
  ]);
  const CRON_TIMEOUT_MS = 20_000;
  // Firing runs the job synchronously server-side (the sidecar waits 120 s for it), so it gets its
  // own, longer budget before a typed timeout.
  const CRON_FIRE_TIMEOUT_MS = 130_000;
  const cronUI = {
    list: null, // {jobs, fetched?, fetching?, error?, stale?, timer?} — the held job list
    bp: null, // {blueprints, fetched?, fetching?, error?, timer?} — the blueprint gallery
    targets: null, // {targets, fetched?, fetching?, error?, timer?} — the deliver-to choices
    runs: null, // {id, runs, fetched?, fetching?, error?, timer?} — the one open history
    runsAsk: null, // {id} — the job the next gwcronruns answer belongs to
    form: null, // {mode, id?, job?, bp?, values?, error?, fetching?, timer?} — the open form
    act: null, // {id, verb, error?, timer?} — an action (or fire) in flight, or its failure
    del: null, // the job id waiting for its two-step delete confirm
  };
  /** True while the Routines tab is the one on screen. */
  const cronVisible = () =>
    tab === 'abilities' && pageTab('abilities', ABILITY_TABS) === 'routines';
  /** A typed gateway error as words: its message, else its code, else a plain refusal. */
  const cronErrText = (e) => e?.message || e?.code || 'The gateway refused.';
  /** Sends one cron ask through the gateway bridge, with a give-up timer on its slot. */
  const cronSend = (slot, method, params, echo, ms = CRON_TIMEOUT_MS) => {
    clearTimeout(slot.timer);
    slot.fetching = true;
    slot.error = null;
    slot.timer = setTimeout(() => {
      slot.fetching = false;
      slot.error = {
        code: 'cron_timeout',
        message: `The gateway did not answer "${method}" within ${Math.round(ms / 1000)} s.`,
      };
      render();
    }, ms);
    send({ type: 'hermes_gateway', method, params, echo });
  };
  /** The job-list ask; `force` re-reads a held list (a change event, a write, Retry). */
  const cronAskList = (force = false) => {
    const L = cronUI.list ?? (cronUI.list = { jobs: [] });
    if (L.fetching) return;
    if (!force && (L.error || (L.fetched && !L.stale))) return;
    L.stale = false;
    cronSend(L, 'cron.list', {}, 'gwcronlist');
  };
  /** The blueprint-catalog ask. */
  const cronAskBp = (force = false) => {
    const B = cronUI.bp ?? (cronUI.bp = { blueprints: [] });
    if (B.fetching || (!force && (B.fetched || B.error))) return;
    cronSend(B, 'cron.blueprints', {}, 'gwcronbp');
  };
  /** The delivery-target ask — the form's deliver-to choices. */
  const cronAskTargets = (force = false) => {
    const T = cronUI.targets ?? (cronUI.targets = { targets: [] });
    if (T.fetching || (!force && (T.fetched || T.error))) return;
    cronSend(T, 'cron.targets', {}, 'gwcrontargets');
  };
  /** The reads of the Routines tab that aren't held yet — called while the tab draws. */
  const ensureCron = () => {
    const L = cronUI.list;
    if (!L || L.stale || (!L.fetching && !L.fetched && !L.error)) cronAskList();
    const B = cronUI.bp;
    if (!B || (!B.fetching && !B.fetched && !B.error)) cronAskBp();
    const T = cronUI.targets;
    if (!T || (!T.fetching && !T.fetched && !T.error)) cronAskTargets();
  };
  /** The gateway says jobs.json moved: the held list is stale — re-read it when the tab is up. */
  const cronChanged = () => {
    if (cronUI.list) cronUI.list.stale = true;
    if (!cronVisible()) return;
    cronAskList(true);
    render();
  };
  /** True when this message belongs to the Routines tab: one of its echoes, or the change event. */
  const cronHandles = (m) =>
    m.kind === 'agents' &&
    ((m.view === 'gatewayRpc' && CRON_ECHOES.has(m.echo)) ||
      (m.view === 'gatewayEvent' && m.type === 'cron.changed'));
  /** Folds one cron answer — or the change event — into the tab's state, then redraws. */
  function cronOnMessage(m) {
    if (m.view === 'gatewayEvent') return cronChanged();
    const err = m.error ?? null;
    if (m.echo === 'gwcronlist') {
      const L = cronUI.list;
      clearTimeout(L?.timer);
      if (L) {
        L.fetching = false;
        if (err) L.error = err;
        else {
          L.jobs = Array.isArray(m.result?.jobs) ? m.result.jobs : [];
          L.fetched = true;
          L.error = null;
        }
      }
    } else if (m.echo === 'gwcronbp') {
      const B = cronUI.bp;
      clearTimeout(B?.timer);
      if (B) {
        B.fetching = false;
        if (err) B.error = err;
        else {
          B.blueprints = Array.isArray(m.result?.blueprints) ? m.result.blueprints : [];
          B.fetched = true;
          B.error = null;
        }
      }
    } else if (m.echo === 'gwcrontargets') {
      const T = cronUI.targets;
      clearTimeout(T?.timer);
      if (T) {
        T.fetching = false;
        if (err) T.error = err;
        else {
          T.targets = Array.isArray(m.result?.targets) ? m.result.targets : [];
          T.fetched = true;
          T.error = null;
        }
      }
    } else if (m.echo === 'gwcronruns') {
      // The answer belongs to the history it was asked for; one that moved on drops it whole.
      const ask = cronUI.runsAsk;
      const R = cronUI.runs;
      if (R && ask && R.id === ask.id) {
        cronUI.runsAsk = null;
        clearTimeout(R.timer);
        R.fetching = false;
        if (err) R.error = err;
        else {
          R.runs = Array.isArray(m.result?.runs) ? m.result.runs : [];
          R.fetched = true;
          R.error = null;
        }
      }
    } else if (m.echo === 'gwcronsave') {
      const F = cronUI.form;
      clearTimeout(F?.timer);
      if (F && F.fetching) {
        F.fetching = false;
        if (err) F.error = err;
        else {
          cronUI.form = null;
          cronUpsertJob(m.result?.job);
          note(m.method === 'cron.instantiate' ? 'Created from the blueprint.' : 'Routine saved.');
        }
      }
    } else if (m.echo === 'gwcronaction' || m.echo === 'gwcronfire') {
      const A = cronUI.act;
      clearTimeout(A?.timer);
      if (A) {
        if (err) cronUI.act = { id: A.id, verb: A.verb, error: err };
        else cronActDone(A);
      }
    }
    render();
  }
  /** A pause/resume/trigger/cancel/delete landed: fold it into the held list and say so. */
  const cronActDone = (A) => {
    cronUI.act = null;
    const L = cronUI.list;
    if (A.verb === 'delete') {
      if (L && Array.isArray(L.jobs)) L.jobs = L.jobs.filter((j) => j?.id !== A.id);
      cronUI.del = null;
      if (cronUI.runs?.id === A.id) {
        clearTimeout(cronUI.runs.timer);
        cronUI.runs = null;
        cronUI.runsAsk = null;
      }
      note('Routine deleted.');
      return;
    }
    if (A.verb === 'fire') {
      note('Routine triggered — its history has the outcome.');
      if (cronUI.runs?.id === A.id) cronAskRuns(A.id, true);
    } else {
      note(
        A.verb === 'pause'
          ? 'Routine paused.'
          : A.verb === 'resume'
            ? 'Routine resumed.'
            : 'Run cancelled.',
      );
    }
    // The job's state moved: re-read the list when the tab is up (cron.changed covers the rest).
    if (L) L.stale = true;
    if (cronVisible()) cronAskList(true);
  };
  /** Runs one job action (or fires it) through the gateway; the answer lands in cronOnMessage. */
  const cronRunAct = (id, verb) => {
    if (cronUI.act?.fetching) return; // one action at a time: a late answer can't hit the next
    const fire = verb === 'fire';
    cronUI.act = { id, verb };
    cronSend(
      cronUI.act,
      fire ? 'cron.fire' : 'cron.action',
      fire ? { id } : { id, verb },
      fire ? 'gwcronfire' : 'gwcronaction',
      fire ? CRON_FIRE_TIMEOUT_MS : CRON_TIMEOUT_MS,
    );
    render();
  };
  /** Folds a saved job into the held list (replace by id, else append) so the tab shows it at once. */
  const cronUpsertJob = (job) => {
    const L = cronUI.list;
    if (!job || typeof job !== 'object' || !L || !Array.isArray(L.jobs)) return;
    const i = L.jobs.findIndex((j) => j && j.id === job.id);
    if (i >= 0) L.jobs[i] = job;
    else L.jobs.push(job);
  };
  /** Opens one job's run history (or re-reads the open one); a second job's history replaces it. */
  const cronAskRuns = (id, force = false) => {
    if (cronUI.runs && cronUI.runs.id !== id) {
      // The history moved to another job: the old ask's timer and answer no longer belong here.
      clearTimeout(cronUI.runs.timer);
      cronUI.runsAsk = null;
    }
    const R =
      cronUI.runs && cronUI.runs.id === id
        ? cronUI.runs
        : (cronUI.runs = { id, runs: [], timer: 0 });
    if (!force && (R.fetching || R.fetched || R.error)) return;
    cronUI.runsAsk = { id };
    cronSend(R, 'cron.runs', { id, limit: 20 }, 'gwcronruns');
  };
  /** The History toggle: closes the open history, or opens (re-reads) this job's. */
  const cronToggleRuns = (id) => {
    if (cronUI.runs?.id === id) {
      clearTimeout(cronUI.runs.timer);
      cronUI.runs = null;
      cronUI.runsAsk = null;
    } else cronAskRuns(id);
    render();
  };
  /** The schedule as the form's field shows it: the expression, else the raw string. */
  const cronScheduleText = (j) =>
    typeof j?.schedule === 'string' ? j.schedule : String(j?.schedule?.expr ?? '');
  /** The schedule as words for the row: the display text first, then the expression. */
  const cronScheduleView = (j) => {
    if (j?.schedule_display) return String(j.schedule_display);
    const s = j?.schedule;
    if (typeof s === 'string') return s;
    if (s && typeof s === 'object') return String(s.expr ?? s.display ?? s.human ?? '');
    return '';
  };
  /** An instant (epoch seconds or ms, or a parseable string) as a short local date. */
  const cronWhen = (v) => {
    if (v == null || v === '') return '';
    const n = typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : Date.parse(String(v));
    if (!Number.isFinite(n) || !n) return String(v);
    const d = new Date(n);
    return Number.isNaN(d.getTime())
      ? String(v)
      : d.toLocaleString(undefined, {
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        });
  };
  /** Opens the create/edit form; `job` pre-fills it (with its id, for an edit), `bp` a blueprint's. */
  const cronOpenForm = (job = null, bp = null) => {
    clearTimeout(cronUI.form?.timer);
    cronUI.del = null;
    cronUI.form = {
      mode: bp ? 'blueprint' : 'job',
      id: job?.id ?? null,
      job: {
        name: String(job?.name ?? ''),
        schedule:
          typeof job?.schedule === 'string' ? job.schedule : String(job?.schedule?.expr ?? ''),
        prompt: String(job?.prompt ?? ''),
        deliver: String(job?.deliver ?? '').trim() || 'local',
      },
      bp,
      values: Object.fromEntries(
        (Array.isArray(bp?.fields) ? bp.fields : []).map((f) => [
          String(f?.name ?? ''),
          String(f?.default ?? ''),
        ]),
      ),
      error: null,
      fetching: false,
      timer: 0,
    };
    render();
  };
  /** Closes the open form, dropping any ask it had in flight. */
  const cronCloseForm = () => {
    clearTimeout(cronUI.form?.timer);
    cronUI.form = null;
    render();
  };
  /** Sends the open form: a blueprint instantiate when it came from one, a job save otherwise. */
  const cronSaveForm = () => {
    const F = cronUI.form;
    if (!F || F.fetching) return;
    if (F.mode === 'blueprint') {
      const key = String(F.bp?.key ?? '');
      if (!key) {
        F.error = { code: 'bad_request', message: 'This blueprint has no key to instantiate.' };
        return render();
      }
      cronSend(F, 'cron.instantiate', { key, ...F.values }, 'gwcronsave');
      return render();
    }
    const job = F.job;
    const schedule = String(job.schedule ?? '').trim();
    if (!schedule) {
      F.error = {
        code: 'bad_request',
        message: 'Give the job a schedule — a cron expression, or a phrase like “every morning”.',
      };
      return render();
    }
    const payload = {
      name: String(job.name ?? '').trim(),
      schedule,
      prompt: String(job.prompt ?? ''),
      deliver: String(job.deliver ?? '').trim() || 'local',
    };
    if (F.id) payload.id = F.id;
    cronSend(F, 'cron.save', { job: payload }, 'gwcronsave');
    render();
  };
  /** A typed error line with the Retry that re-sends the ask it came from. */
  const cronErrLine = (error, retry, k) =>
    el(
      'p',
      { className: 'cron-err', role: 'alert' },
      cronErrText(error),
      ' ',
      link('Retry', retry, { k }),
    );
  /** One form row: its label over a pixel-framed control. */
  const cronField = (label, control) =>
    el(
      'label',
      { className: 'cron-field' },
      el('span', { className: 'cron-label', textContent: label }),
      control,
    );
  /** A control inside the pixel frame the panel's fields wear. */
  const cronBox = (control) => el('span', { className: 'px field' }, control);
  /** A delivery target (a string, or {id, name}) as the option pair the form offers. */
  const cronTargetOpt = (t) =>
    typeof t === 'string'
      ? { id: t, name: t }
      : { id: String(t?.id ?? t?.name ?? ''), name: String(t?.name ?? t?.id ?? '') };
  /** The deliver-to choice: the gateway's targets, the held value kept even when unoffered. */
  const cronDeliverField = (F) => {
    const T = cronUI.targets;
    const cur = String(F.job.deliver ?? '').trim() || 'local';
    const opts = (Array.isArray(T?.targets) ? T.targets : []).map(cronTargetOpt);
    if (!opts.some((o) => o.id === cur)) opts.push({ id: cur, name: cur });
    return cronField(
      'Deliver to',
      cronBox(
        el(
          'select',
          {
            'data-k': 'cron-f-deliver',
            'aria-label': 'Deliver to',
            on: {
              change: (e) => {
                F.job.deliver = e.target.value;
              },
            },
          },
          ...opts.map((o) =>
            el('option', { value: o.id, textContent: o.name, selected: o.id === cur }),
          ),
        ),
      ),
    );
  };
  /** The open form — a job's fields, or a blueprint's slots — inline in the page, never a dialog. */
  const cronFormEl = () => {
    const F = cronUI.form;
    /** Enter saves (not out of the textarea); Escape steps back out of the form. */
    const keys = (e) => {
      if (e.key === 'Enter' && e.target?.tagName !== 'TEXTAREA') {
        e.preventDefault();
        cronSaveForm();
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        cronCloseForm();
      }
    };
    const head =
      F.mode === 'blueprint'
        ? `“${String(F.bp?.title ?? F.bp?.key ?? 'Blueprint')}”`
        : F.id
          ? `Edit “${String(F.job.name ?? '') || 'this job'}”`
          : 'New job';
    const rows =
      F.mode === 'blueprint'
        ? [
            F.bp?.description
              ? el('p', {
                  className: 'cron-meta',
                  dir: 'auto',
                  textContent: String(F.bp.description),
                })
              : null,
            ...(Array.isArray(F.bp?.fields) ? F.bp.fields : []).map((f, i) =>
              cronField(
                String(f?.label ?? f?.name ?? `Value ${i + 1}`),
                cronBox(
                  el('input', {
                    type: 'text',
                    value: String(F.values[String(f?.name ?? '')] ?? ''),
                    dir: 'auto',
                    maxLength: 500,
                    'data-k': `cron-f-bp-${i}`,
                    on: {
                      input: (e) => {
                        F.values[String(f?.name ?? '')] = e.target.value;
                      },
                      keydown: keys,
                    },
                  }),
                ),
              ),
            ),
            ...(Array.isArray(F.bp?.fields) && F.bp.fields.length
              ? []
              : [
                  el('p', {
                    className: 'empty',
                    textContent: 'This blueprint takes no settings — create it as it is.',
                  }),
                ]),
          ]
        : [
            cronField(
              'Name',
              cronBox(
                el('input', {
                  type: 'text',
                  value: String(F.job.name ?? ''),
                  placeholder: 'Morning brief',
                  dir: 'auto',
                  maxLength: 120,
                  'data-k': 'cron-f-name',
                  on: {
                    input: (e) => {
                      F.job.name = e.target.value;
                    },
                    keydown: keys,
                  },
                }),
              ),
            ),
            cronField(
              'Schedule',
              cronBox(
                el('input', {
                  type: 'text',
                  value: String(F.job.schedule ?? ''),
                  placeholder: '0 9 * * * — or “every morning”',
                  dir: 'auto',
                  maxLength: 200,
                  'data-k': 'cron-f-schedule',
                  on: {
                    input: (e) => {
                      F.job.schedule = e.target.value;
                    },
                    keydown: keys,
                  },
                }),
              ),
            ),
            cronField(
              'What it should do',
              cronBox(
                el('textarea', {
                  rows: 3,
                  value: String(F.job.prompt ?? ''),
                  placeholder: 'The job’s instructions…',
                  dir: 'auto',
                  'data-k': 'cron-f-prompt',
                  on: {
                    input: (e) => {
                      F.job.prompt = e.target.value;
                    },
                    keydown: keys,
                  },
                }),
              ),
            ),
            cronDeliverField(F),
            cronUI.targets?.error
              ? cronErrLine(
                  cronUI.targets.error,
                  () => {
                    cronAskTargets(true);
                    render();
                  },
                  'cron-targets-retry',
                )
              : null,
          ];
    return el(
      'div',
      { className: 'cron-form' },
      el('p', { className: 'sub', textContent: head }),
      ...rows,
      F.error ? cronErrLine(F.error, cronSaveForm, 'cron-save-retry') : null,
      el(
        'div',
        { className: 'cron-acts' },
        btn(F.fetching ? 'Saving…' : F.id ? 'Save' : 'Create job', cronSaveForm, {
          kind: 'primary',
          k: 'cron-save',
          disabled: F.fetching,
        }),
        link('Cancel', cronCloseForm, { k: 'cron-cancel', disabled: F.fetching }),
      ),
    );
  };
  /** One run row: its title and, when the API gives one, when it started. */
  const cronRunRow = (r) => {
    const title = String(r?.title ?? r?.status ?? r?.state ?? '') || 'run';
    const at = r?.started_at ?? r?.at ?? r?.created_at ?? null;
    const when = at == null || at === '' ? '' : cronWhen(at);
    return el(
      'li',
      { className: 'cron-run' },
      el('span', { className: 'cron-run-title', dir: 'auto', textContent: title, title }),
      when ? el('span', { className: 'cron-meta', textContent: when }) : null,
    );
  };
  /** The open job's run history: a typed answer with Retry, or the runs themselves. */
  const cronRunsBlock = () => {
    const R = cronUI.runs;
    const body =
      R.fetching && !R.runs?.length
        ? el('p', { className: 'empty', textContent: 'Reading the run history…' })
        : R.error
          ? cronErrLine(
              R.error,
              () => {
                cronAskRuns(R.id, true);
                render();
              },
              'cron-runs-retry',
            )
          : !R.runs?.length
            ? el('p', {
                className: 'empty',
                textContent: 'No runs recorded for this job yet.',
              })
            : el('ul', { className: 'cron-runs' }, ...R.runs.map(cronRunRow));
    return el('div', { className: 'cron-runs-box' }, body);
  };
  /** A job's action row: pause/resume, fire, history, edit, delete — held while one runs. */
  const cronJobActions = (j, id, state, busy) =>
    el(
      'div',
      { className: 'cron-acts' },
      link(
        state === 'paused' ? 'Resume' : 'Pause',
        () => cronRunAct(id, state === 'paused' ? 'resume' : 'pause'),
        { k: `cron-toggle:${id}`, disabled: busy || !id },
      ),
      link('Run now', () => cronRunAct(id, 'fire'), {
        k: `cron-fire:${id}`,
        disabled: busy || !id,
      }),
      link(cronUI.runs?.id === id ? 'Hide history' : 'History', () => cronToggleRuns(id), {
        k: `cron-hist:${id}`,
        disabled: (cronUI.runs?.fetching && cronUI.runs.id !== id) || !id,
      }),
      link('Edit', () => cronOpenForm(j), { k: `cron-edit:${id}`, disabled: busy || !id }),
      link(
        'Delete',
        () => {
          cronUI.del = id;
          render();
        },
        {
          k: `cron-del:${id}`,
          danger: true,
          disabled: busy || !id,
        },
      ),
    );
  /** The two-step delete, in the row's own place: the question, then the way out of it. */
  const cronDeleteConfirm = (id, name, busy) =>
    el(
      'div',
      { className: 'cron-confirm' },
      el('span', { className: 'cron-confirm-label', textContent: `Delete “${name}”?` }),
      el('button', {
        type: 'button',
        className: 'cron-yes',
        textContent: 'Delete',
        'data-k': `cron-del-yes:${id}`,
        disabled: busy,
        on: { click: () => cronRunAct(id, 'delete') },
      }),
      el('button', {
        type: 'button',
        className: 'cron-no',
        textContent: 'Cancel',
        'data-k': `cron-del-no:${id}`,
        on: {
          click: () => {
            cronUI.del = null;
            render();
          },
        },
      }),
    );
  /** One job row: what it is and when it runs, its actions (or the delete confirm), its history. */
  const cronJobRow = (j) => {
    const id = String(j?.id ?? '');
    const name =
      String(j?.name ?? '') || String(j?.prompt ?? '').slice(0, 60) || id.slice(0, 12) || '(job)';
    const state = String(j?.state ?? (j?.enabled === false ? 'paused' : 'active'));
    const busy = cronUI.act?.id === id;
    const next = j?.next_run_at ?? j?.nextRun ?? null;
    const last = j?.last_run_at ?? j?.lastRun?.at ?? null;
    const meta = [
      cronScheduleView(j),
      next ? `next ${cronWhen(next) || next}` : null,
      last ? `last ${cronWhen(last) || last}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return el(
      'li',
      { className: 'cron-job' },
      el(
        'div',
        { className: 'cron-job-line' },
        el('span', { className: 'cron-name', dir: 'auto', textContent: name, title: name }),
        el('span', { className: 'cron-state', 'data-state': state, textContent: state }),
      ),
      meta ? el('div', { className: 'cron-meta', textContent: meta }) : null,
      cronUI.del === id ? cronDeleteConfirm(id, name, busy) : cronJobActions(j, id, state, busy),
      cronUI.runs?.id === id ? cronRunsBlock() : null,
    );
  };
  /** The Routines tab's CRUD group: the toolbar, the open form, the job list with its actions. */
  const cronGroup = () => {
    const L = cronUI.list;
    const jobs = Array.isArray(L?.jobs) ? L.jobs : [];
    const kids = [
      el(
        'div',
        { className: 'cron-bar' },
        btn('New job', () => cronOpenForm(null), { kind: 'primary', k: 'cron-new' }),
        link(
          'Reload',
          () => {
            cronAskList(true);
            render();
          },
          { k: 'cron-reload' },
        ),
      ),
    ];
    if (cronUI.form) kids.push(cronFormEl());
    if (cronUI.act)
      kids.push(
        cronUI.act.error
          ? cronErrLine(
              cronUI.act.error,
              () => cronRunAct(cronUI.act.id, cronUI.act.verb),
              'cron-act-retry',
            )
          : el('p', { className: 'cron-meta', role: 'status', textContent: 'Working…' }),
      );
    if (L?.error && jobs.length)
      kids.push(
        cronErrLine(
          L.error,
          () => {
            cronAskList(true);
            render();
          },
          'cron-list-retry',
        ),
      );
    if (!L || (L.fetching && !jobs.length))
      kids.push(el('p', { className: 'empty', textContent: 'Reading the schedule…' }));
    else if (L?.error && !jobs.length)
      kids.push(
        cronErrLine(
          L.error,
          () => {
            cronAskList(true);
            render();
          },
          'cron-list-retry',
        ),
      );
    else if (!jobs.length)
      kids.push(
        el('p', {
          className: 'empty',
          textContent:
            'No scheduled jobs — create one above, or ask the agent to schedule something.',
        }),
      );
    else kids.push(el('ul', { className: 'cron-list' }, ...jobs.map(cronJobRow)));
    return group(
      'Scheduled jobs',
      'The gateway’s own schedule — these are the jobs it runs, and the ones you can act on here.',
      L?.fetched && !L.error ? jobs.length : null,
      ...kids,
    );
  };
  /** One blueprint card: its name and description, and the Use that pre-fills the form. */
  const cronBpCard = (bp) =>
    el(
      'div',
      { className: 'cron-bp' },
      el(
        'div',
        { className: 'cron-job-line' },
        el('span', {
          className: 'cron-name',
          dir: 'auto',
          textContent: String(bp?.title ?? bp?.key ?? 'Blueprint'),
        }),
        bp?.category
          ? el('span', { className: 'cron-state', textContent: String(bp.category) })
          : null,
      ),
      bp?.description
        ? el('div', { className: 'cron-meta', dir: 'auto', textContent: String(bp.description) })
        : null,
      el(
        'div',
        { className: 'cron-acts' },
        link('Use', () => cronOpenForm(null, bp), {
          k: `cron-bp-use:${String(bp?.key ?? '')}`,
        }),
      ),
    );
  /** The blueprint gallery: ready-made jobs from the gateway, each one press from the form. */
  const cronBlueprintsGroup = () => {
    const B = cronUI.bp;
    const bps = Array.isArray(B?.blueprints) ? B.blueprints : [];
    const kids = [];
    if (!B || (B.fetching && !bps.length))
      kids.push(el('p', { className: 'empty', textContent: 'Reading the blueprints…' }));
    else if (B.error && !bps.length)
      kids.push(
        cronErrLine(
          B.error,
          () => {
            cronAskBp(true);
            render();
          },
          'cron-bp-retry',
        ),
      );
    else if (!bps.length)
      kids.push(
        el('p', {
          className: 'empty',
          textContent: 'This gateway offers no blueprint routines.',
        }),
      );
    else kids.push(el('div', { className: 'cron-bps' }, ...bps.map(cronBpCard)));
    return group(
      'Blueprints',
      'Ready-made jobs from the gateway — use one and fill in its blanks.',
      B?.fetched && !B.error ? bps.length : null,
      ...kids,
    );
  };
  // ------------------------------------------------------------ Connections: the gateway's MCP servers
  // The interactive half of the Connections tab: the gateway's own server list over the sidecar's
  // hermes_gateway bridge (mcp.list/setEnabled/test/remove). Every ask carries its echo key, waits
  // at most MCP_TIMEOUT_MS (a test waits the sidecar's 60 s probe budget plus slack), and answers
  // with a typed error and a Retry — a lost, late or refused message never hangs the tab. A toggle
  // flips its row at once and rolls back on a typed error; there is no gateway event for MCP
  // changes, so every successful write re-reads the list. Plugin-provided servers get a badge and
  // no controls — the gateway would refuse to change them. The read-only CLI connectors half in
  // hermesConnectionsGroup stays as it is.
  const MCP_ECHOES = new Set(['gwmcp.list', 'gwmcp.enabled', 'gwmcp.test', 'gwmcp.del']);
  const MCP_TIMEOUT_MS = 20_000;
  // A test connects to the server for real (the sidecar waits up to 60 s for the probe), so it gets
  // its own, longer budget before a typed timeout.
  const MCP_TEST_TIMEOUT_MS = 70_000;
  const mcpUI = {
    list: null, // {servers, profile, fetched?, fetching?, error?, timer} — the held server list
    toggle: null, // {name, enabled, prev, kind, error?, timer} — a flip in flight, or its failure
    probe: null, // {name, result?, error?, fetching?, timer} — the one open test
    del: null, // the server name waiting for its two-step remove confirm
    delAsk: null, // {name, error?, fetching?, timer} — a remove in flight, or its failure
  };
  let mcpDelTimer = 0;
  /** Sends one MCP ask through the gateway bridge, with a give-up timer on its slot. */
  const mcpSend = (slot, method, params, echo, ms = MCP_TIMEOUT_MS) => {
    clearTimeout(slot.timer);
    slot.fetching = true;
    slot.error = null;
    slot.timer = setTimeout(() => {
      slot.fetching = false;
      if (slot.kind === 'enabled') mcpRevertToggle(slot);
      slot.error = {
        code: 'mcp_timeout',
        message: `The gateway did not answer "${method}" within ${Math.round(ms / 1000)} s.`,
      };
      render();
    }, ms);
    send({ type: 'hermes_gateway', method, params, echo });
  };
  /** Puts a row back the way it was after a failed or lapsed enable/disable. */
  const mcpRevertToggle = (slot) => {
    const held = (mcpUI.list?.servers ?? []).find((s) => s?.name === slot.name);
    if (held) held.enabled = slot.prev;
  };
  /** The server-list ask; `force` re-reads a held list (a write, a profile switch, Retry). */
  const mcpAskList = (force = false) => {
    const L = mcpUI.list ?? (mcpUI.list = { servers: [] });
    if (L.fetching) return;
    if (!force && (L.error || L.fetched)) return;
    L.profile = hermesProfileName();
    mcpSend(L, 'mcp.list', { profile: L.profile }, 'gwmcp.list');
  };
  /** The Connections tab's MCP read that isn't held yet — called while the tab draws. */
  const ensureMcp = () => {
    const L = mcpUI.list;
    if (!L) return mcpAskList();
    if (L.profile !== hermesProfileName()) return mcpAskList(true); // the pick moved: re-read
    if (!L.fetching && !L.fetched && !L.error) mcpAskList();
  };
  /** True when this message belongs to the Connections tab: one of the MCP echoes. */
  const mcpHandles = (m) =>
    m.kind === 'agents' && m.view === 'gatewayRpc' && MCP_ECHOES.has(m.echo);
  /** Folds one MCP answer into the tab's state, then redraws. */
  function mcpOnMessage(m) {
    const err = m.error ?? null;
    if (m.echo === 'gwmcp.list') {
      const L = mcpUI.list;
      clearTimeout(L?.timer);
      if (L) {
        L.fetching = false;
        if (err) L.error = err;
        else {
          L.servers = Array.isArray(m.result?.servers) ? m.result.servers : [];
          L.fetched = true;
          L.error = null;
        }
      }
    } else if (m.echo === 'gwmcp.enabled') {
      const T = mcpUI.toggle;
      clearTimeout(T?.timer);
      if (T && T.fetching) {
        T.fetching = false;
        if (err) {
          mcpRevertToggle(T); // the write did not land: the row goes back, the error says why
          T.error = err;
        } else {
          mcpUI.toggle = null;
          // No broadcast event exists for MCP changes, so the list is re-read instead.
          note('Takes effect on the next session.');
          mcpAskList(true);
        }
      }
    } else if (m.echo === 'gwmcp.test') {
      const P = mcpUI.probe;
      clearTimeout(P?.timer);
      if (P && P.fetching) {
        P.fetching = false;
        // A probe that failed (ok:false + error) is a RESULT, not a transport error — it rides here.
        if (err) P.error = err;
        else P.result = m.result?.probe ?? null;
      }
    } else if (m.echo === 'gwmcp.del') {
      const D = mcpUI.delAsk;
      clearTimeout(D?.timer);
      if (D && D.fetching) {
        D.fetching = false;
        if (err && (err.code === 'not_found' || err.code === 'rest_not_found')) {
          mcpUI.delAsk = null; // a stale row: the re-read says what is left
          mcpAskList(true);
        } else if (err) D.error = err;
        else {
          const name = D.name;
          mcpUI.delAsk = null;
          const L = mcpUI.list;
          if (L) L.servers = (L.servers ?? []).filter((s) => s?.name !== name);
          if (mcpUI.probe?.name === name) mcpUI.probe = null;
          note('MCP server removed.');
          mcpAskList(true);
        }
      }
    }
    render();
  }
  /** Flips one server's enabled flag: the row moves at once; a typed error rolls it back. */
  const mcpToggleAsk = (srv) => {
    const name = String(srv?.name ?? '');
    if (!name || mcpUI.toggle?.fetching) return; // one write at a time: a late answer can't hit the next
    const prev = !!srv.enabled;
    const held = (mcpUI.list?.servers ?? []).find((s) => s?.name === name);
    if (held) held.enabled = !prev; // the optimistic flip; the re-read after a success confirms it
    mcpUI.toggle = { name, enabled: !prev, prev, kind: 'enabled', error: null, timer: 0 };
    mcpSend(
      mcpUI.toggle,
      'mcp.setEnabled',
      { name, enabled: !prev, profile: hermesProfileName() },
      'gwmcp.enabled',
    );
    render();
  };
  /** Runs one server's connection test; a second tap re-runs it, another row's replaces it. */
  const mcpProbeAsk = (name) => {
    name = String(name ?? '');
    // One probe at a time: the answer carries no name, so a late one could not be told apart.
    if (!name || mcpUI.probe?.fetching) return;
    clearTimeout(mcpUI.probe?.timer);
    mcpUI.probe = { name, result: null, error: null, timer: 0 };
    mcpSend(
      mcpUI.probe,
      'mcp.test',
      { name, profile: hermesProfileName() },
      'gwmcp.test',
      MCP_TEST_TIMEOUT_MS,
    );
    render();
  };
  /** Removes one server — the second press of its armed Remove. */
  const mcpRemoveAsk = (name) => {
    name = String(name ?? '');
    if (!name || mcpUI.delAsk?.fetching) return;
    mcpUI.del = null;
    clearTimeout(mcpDelTimer);
    mcpUI.delAsk = { name, error: null, timer: 0 };
    mcpSend(mcpUI.delAsk, 'mcp.remove', { name, profile: hermesProfileName() }, 'gwmcp.del');
    render();
  };
  /** A row's Remove button, armed in place: the first press turns it into Confirm for 4 s. */
  const mcpRemoveBtn = (srv, busy) => {
    const name = String(srv?.name ?? '');
    const on = mcpUI.del === name;
    const b = el(
      'button',
      {
        className: 'link danger arm',
        type: 'button',
        'data-k': `mcp-del:${name}`,
        'aria-pressed': String(on),
        'aria-label': on ? `Confirm: remove MCP server ${name}` : `Remove MCP server ${name}`,
        disabled: busy,
      },
      el('span', { className: 'no', textContent: 'Remove', 'aria-hidden': 'true' }),
      el('span', { className: 'yes', textContent: 'Confirm', 'aria-hidden': 'true' }),
    );
    b.addEventListener('click', () => {
      if (mcpUI.del === name) return mcpRemoveAsk(name);
      clearTimeout(mcpDelTimer);
      mcpUI.del = name;
      render();
      mcpDelTimer = setTimeout(() => {
        if (mcpUI.del === name) {
          mcpUI.del = null;
          render();
        }
      }, 4000);
    });
    return b;
  };
  /** The one open test's card under its row: a spinner, the typed error with a Retry, the probe's
   *  failure in the danger tone, or the tool list it found. */
  const mcpProbeCard = (name) => {
    const P = mcpUI.probe;
    if (!P || P.name !== name) return null;
    if (P.fetching)
      return el(
        'div',
        { className: 'mcp-probe mcp-probe-run', role: 'status' },
        el('span', { className: 'mcp-spin', 'aria-hidden': 'true' }),
        el('span', { textContent: 'Testing…' }),
      );
    if (P.error)
      return el(
        'div',
        { className: 'mcp-probe' },
        cronErrLine(P.error, () => mcpProbeAsk(name), `mcp-probe-retry:${name}`),
      );
    const r = P.result;
    if (!r) return null;
    if (r.ok === false)
      return el('div', {
        className: 'mcp-probe mcp-probe-bad',
        role: 'alert',
        dir: 'auto',
        textContent: String(r.error ?? 'The server refused the connection.'),
      });
    const tools = (Array.isArray(r.tools) ? r.tools : [])
      .map((t) => (typeof t === 'string' ? t : String(t?.name ?? '')))
      .filter(Boolean);
    return el(
      'div',
      { className: 'mcp-probe' },
      el('span', { textContent: `${tools.length} tool${tools.length === 1 ? '' : 's'}` }),
      tools.length
        ? el('span', { className: 'mcp-tools', dir: 'auto', textContent: tools.join(', ') })
        : null,
    );
  };
  /** One server row: its name, the meta words (with the plugin badge), its controls — none for a
   *  plugin-provided server, which the gateway would refuse to change — and the open test's card. */
  const mcpRow = (srv) => {
    const name = String(srv?.name ?? '');
    const plugin = srv?.source === 'plugin';
    const tools = Array.isArray(srv?.tools) ? srv.tools : null;
    const on = !!srv?.enabled;
    const busy =
      (mcpUI.toggle?.fetching && mcpUI.toggle.name === name) ||
      (mcpUI.delAsk?.fetching && mcpUI.delAsk.name === name);
    const probing = mcpUI.probe?.fetching && mcpUI.probe.name === name;
    const words = [
      srv?.transport ? el('span', { textContent: String(srv.transport) }) : null,
      plugin ? el('span', { className: 'mcp-badge', textContent: 'plugin' }) : null,
      el('span', {
        textContent: tools ? `${tools.length} tool${tools.length === 1 ? '' : 's'}` : 'all tools',
      }),
      el('span', { textContent: on ? 'on' : 'off' }),
    ].filter(Boolean);
    return el(
      'li',
      { className: 'mcp-item', 'data-plugin': plugin ? 'true' : null },
      el(
        'div',
        { className: 'mcp-item-line' },
        el('span', { className: 'mcp-name', dir: 'auto', textContent: name, title: name }),
      ),
      el(
        'div',
        { className: 'mcp-meta' },
        ...words.flatMap((w, i) =>
          i
            ? [el('span', { className: 'mcp-dot', textContent: '·', 'aria-hidden': 'true' }), w]
            : [w],
        ),
      ),
      plugin
        ? null
        : el(
            'div',
            { className: 'mcp-acts' },
            link(on ? 'Disable' : 'Enable', () => mcpToggleAsk(srv), {
              k: `mcp-toggle:${name}`,
              disabled: busy,
            }),
            link(probing ? 'Testing…' : 'Test', () => mcpProbeAsk(name), {
              k: `mcp-test:${name}`,
              disabled: probing,
            }),
            mcpRemoveBtn(srv, busy),
          ),
      mcpProbeCard(name),
    );
  };
  /** The Connections tab's MCP section: the gateway's server list with its row controls, the typed
   *  failures of its writes, and the loading / empty / error states — never a dead tab. */
  const mcpSection = () => {
    const L = mcpUI.list;
    const servers = Array.isArray(L?.servers) ? L.servers : [];
    const retryList = () => {
      mcpAskList(true);
      render();
    };
    const kids = [
      el('p', {
        className: 'sub',
        textContent: L?.fetched && !L.error ? `MCP servers — ${servers.length}` : 'MCP servers',
      }),
    ];
    if (!L || (L.fetching && !servers.length))
      kids.push(el('p', { className: 'empty', textContent: 'Reading the MCP servers…' }));
    else if (L.error && !servers.length)
      kids.push(cronErrLine(L.error, retryList, 'mcp-list-retry'));
    else {
      if (L?.error && servers.length) kids.push(cronErrLine(L.error, retryList, 'mcp-list-retry'));
      kids.push(
        servers.length
          ? el('ul', { className: 'mcp-list' }, ...servers.map(mcpRow))
          : el('p', {
              className: 'empty',
              textContent: 'No MCP servers configured. You can ask the agent to add one.',
            }),
      );
    }
    const T = mcpUI.toggle;
    if (T?.error)
      kids.push(
        cronErrLine(
          T.error,
          () => {
            const srv = (mcpUI.list?.servers ?? []).find((s) => s?.name === T.name);
            mcpUI.toggle = null;
            if (srv) mcpToggleAsk(srv);
            else retryList();
          },
          'mcp-toggle-retry',
        ),
      );
    const D = mcpUI.delAsk;
    if (D?.error) kids.push(cronErrLine(D.error, () => mcpRemoveAsk(D.name), 'mcp-del-retry'));
    return kids;
  };
  // ------------------------------------------------------------ Skills: the gateway's skill list
  // The Skills tab's live half, over the sidecar's hermes_gateway bridge (skills.list/
  // setEnabled/setLocked). Every ask carries its echo key and waits at most SKILLS_TIMEOUT_MS —
  // one 20 s give-up tier, since both writes are local file writes and there is no probe route.
  // There is no gateway event for skill changes, so every successful write re-reads the list,
  // and the re-read is the truth: the toggle route never 404s an unknown name and silently drops
  // the essential 'hermes-agent', so an optimistic flip can be restored by the refetch — that is
  // correct behavior, not an error. The lock route DOES 404 an unknown skill: that is a stale
  // row, and the re-read says what is left. The read-only CLI parse loses this tab as its
  // consumer (parseSkillsList and the sidekick's skills view stay for the others).
  const SKILLS_ECHOES = new Set(['gwskills.list', 'gwskills.enabled', 'gwskills.locked']);
  const SKILLS_TIMEOUT_MS = 20_000;
  /** What Lock means, said exactly (skills.py:397-398, skill_manager_guards.py:224-252): the
   *  agent and the curator may not edit the content; the user still may. */
  const SKILL_LOCK_HINT = 'Stops the agent from editing this skill — you still can.';
  const skillsUI = {
    list: null, // {skills, profile, fetched?, fetching?, error?, timer} — the held skill list
    toggle: null, // {name, enabled, prev, kind, error?, timer} — a flip in flight, or its failure
    lock: null, // {name, locked, prev, kind, error?, timer} — a lock write in flight, or its failure
  };
  /** Sends one skills ask through the gateway bridge, with a give-up timer on its slot. */
  const skillsSend = (slot, method, params, echo, ms = SKILLS_TIMEOUT_MS) => {
    clearTimeout(slot.timer);
    slot.fetching = true;
    slot.error = null;
    slot.timer = setTimeout(() => {
      slot.fetching = false;
      if (slot.kind === 'enabled') skillsRevertFlip(slot);
      if (slot.kind === 'locked') skillsRevertLock(slot);
      slot.error = {
        code: 'skills_timeout',
        message: `The gateway did not answer "${method}" within ${Math.round(ms / 1000)} s.`,
      };
      render();
    }, ms);
    send({ type: 'hermes_gateway', method, params, echo });
  };
  /** Puts a row's enabled flag back the way it was after a failed or lapsed flip. */
  const skillsRevertFlip = (slot) => {
    const held = (skillsUI.list?.skills ?? []).find((s) => s?.name === slot.name);
    if (held) held.enabled = slot.prev;
  };
  /** Puts a row's locked flag back the way it was after a failed or lapsed lock write. */
  const skillsRevertLock = (slot) => {
    const held = (skillsUI.list?.skills ?? []).find((s) => s?.name === slot.name);
    if (held) held.locked = slot.prev;
  };
  /** The skill-list ask; `force` re-reads a held list (a write, a profile switch, Retry). */
  const skillsAskList = (force = false) => {
    const L = skillsUI.list ?? (skillsUI.list = { skills: [] });
    if (L.fetching) return;
    if (!force && (L.error || L.fetched)) return;
    L.profile = hermesProfileName();
    skillsSend(L, 'skills.list', { profile: L.profile }, 'gwskills.list');
  };
  /** The Skills tab's read that isn't held yet — called while the tab draws. */
  const ensureSkills = () => {
    const L = skillsUI.list;
    if (!L) return skillsAskList();
    if (L.profile !== hermesProfileName()) return skillsAskList(true); // the pick moved: re-read
    if (!L.fetching && !L.fetched && !L.error) skillsAskList();
  };
  /** True when this message belongs to the Skills tab: one of the skills echoes. */
  const skillsHandles = (m) =>
    m.kind === 'agents' && m.view === 'gatewayRpc' && SKILLS_ECHOES.has(m.echo);
  /** Folds one skills answer into the tab's state, then redraws. */
  function skillsOnMessage(m) {
    const err = m.error ?? null;
    if (m.echo === 'gwskills.list') {
      const L = skillsUI.list;
      clearTimeout(L?.timer);
      if (L) {
        L.fetching = false;
        if (err) L.error = err;
        else {
          L.skills = Array.isArray(m.result?.skills) ? m.result.skills : [];
          L.fetched = true;
          L.error = null;
        }
      }
    } else if (m.echo === 'gwskills.enabled') {
      const T = skillsUI.toggle;
      clearTimeout(T?.timer);
      if (T && T.fetching) {
        T.fetching = false;
        if (err) {
          skillsRevertFlip(T); // the write did not land: the row goes back, the error says why
          T.error = err;
        } else {
          skillsUI.toggle = null;
          // No broadcast event exists for skill changes, and the echo is the REQUEST (an
          // essential skill's disable is silently dropped server-side), so the re-read is
          // the truth: it may restore the row, and that is not an error to show.
          skillsAskList(true);
        }
      }
    } else if (m.echo === 'gwskills.locked') {
      const K = skillsUI.lock;
      clearTimeout(K?.timer);
      if (K && K.fetching) {
        K.fetching = false;
        if (err && (err.code === 'not_found' || err.code === 'rest_not_found')) {
          skillsUI.lock = null; // a stale row: the re-read says what is left
          skillsAskList(true);
        } else if (err) {
          skillsRevertLock(K); // a refused write (e.g. the 500's .usage.json detail): rollback
          K.error = err;
        } else {
          skillsUI.lock = null;
          // The optimistic flip stands until the re-read replaces the list; no broadcast
          // event exists, so the re-read after the write is the truth.
          skillsAskList(true);
        }
      }
    }
    render();
  }
  /** Flips one skill's enabled flag: the row moves at once; a typed error rolls it back. */
  const skillsToggleAsk = (sk) => {
    const name = String(sk?.name ?? '');
    if (!name || skillsUI.toggle?.fetching) return; // one write at a time: a late answer can't hit the next
    const prev = !!sk.enabled;
    const held = (skillsUI.list?.skills ?? []).find((s) => s?.name === name);
    if (held) held.enabled = !prev; // the optimistic flip; the re-read after a success confirms it
    skillsUI.toggle = { name, enabled: !prev, prev, kind: 'enabled', error: null, timer: 0 };
    skillsSend(
      skillsUI.toggle,
      'skills.setEnabled',
      { name, enabled: !prev, profile: hermesProfileName() },
      'gwskills.enabled',
    );
    render();
  };
  /** Locks or unlocks one skill: the same optimistic shape as the enable flip. */
  const skillsLockAsk = (sk) => {
    const name = String(sk?.name ?? '');
    if (!name || skillsUI.lock?.fetching) return; // one write at a time, like the toggle
    const prev = !!sk.locked;
    const held = (skillsUI.list?.skills ?? []).find((s) => s?.name === name);
    if (held) held.locked = !prev;
    skillsUI.lock = { name, locked: !prev, prev, kind: 'locked', error: null, timer: 0 };
    skillsSend(
      skillsUI.lock,
      'skills.setLocked',
      { name, locked: !prev, profile: hermesProfileName() },
      'gwskills.locked',
    );
    render();
  };
  /** One skill row: its name, the meta words, its controls, and the lock hint under them.
   *  Every row is controllable — provenance is informational only, never a no-controls badge. */
  const skillRow = (sk) => {
    const name = String(sk?.name ?? '');
    const on = !!sk?.enabled;
    const locked = !!sk?.locked;
    const usage = Number.isFinite(sk?.usage) ? sk.usage : 0;
    const prov =
      typeof sk?.provenance === 'string' && sk.provenance && sk.provenance !== 'external'
        ? sk.provenance
        : null;
    const busy =
      (skillsUI.toggle?.fetching && skillsUI.toggle.name === name) ||
      (skillsUI.lock?.fetching && skillsUI.lock.name === name);
    const words = [
      sk?.category ? el('span', { textContent: String(sk.category) }) : null,
      prov ? el('span', { className: 'skill-badge', textContent: prov }) : null,
      usage ? el('span', { textContent: `${usage} use${usage === 1 ? '' : 's'}` }) : null,
      el('span', { textContent: on ? 'on' : 'off' }),
      locked ? el('span', { className: 'skill-badge', textContent: 'locked' }) : null,
    ].filter(Boolean);
    return el(
      'li',
      { className: 'skill-item', 'data-locked': locked ? 'true' : null },
      el(
        'div',
        { className: 'skill-item-line' },
        el('span', { className: 'skill-name', dir: 'auto', textContent: name, title: name }),
      ),
      el(
        'div',
        { className: 'skill-meta' },
        ...words.flatMap((w, i) =>
          i
            ? [el('span', { className: 'skill-dot', textContent: '·', 'aria-hidden': 'true' }), w]
            : [w],
        ),
      ),
      el(
        'div',
        { className: 'skill-acts' },
        link(on ? 'Disable' : 'Enable', () => skillsToggleAsk(sk), {
          k: `skills-toggle:${name}`,
          disabled: busy,
        }),
        link(locked ? 'Unlock' : 'Lock', () => skillsLockAsk(sk), {
          k: `skills-lock:${name}`,
          disabled: busy,
        }),
      ),
      el('p', { className: 'skill-hint', textContent: SKILL_LOCK_HINT }),
    );
  };
  /** The Skills tab's section: the gateway's skill list through the house paging (170 rows
   *  live), with the typed failures of its writes and the loading / empty / error states —
   *  never a dead tab. */
  const skillsSection = () => {
    const L = skillsUI.list;
    const skills = Array.isArray(L?.skills) ? L.skills : [];
    const retryList = () => {
      skillsAskList(true);
      render();
    };
    const kids = [
      el('p', {
        className: 'sub',
        textContent: L?.fetched && !L.error ? `Skills — ${skills.length}` : 'Skills',
      }),
    ];
    if (!L || (L.fetching && !skills.length))
      kids.push(el('p', { className: 'empty', textContent: 'Reading the skills…' }));
    else if (L.error && !skills.length)
      kids.push(cronErrLine(L.error, retryList, 'skills-list-retry'));
    else {
      if (L?.error && skills.length)
        kids.push(cronErrLine(L.error, retryList, 'skills-list-retry'));
      const { box, nav } = paged('skills', skills, skillRow, {
        label: 'Skills',
        empty: 'No skills in this profile yet. You can ask the agent to learn one.',
      });
      kids.push(el('div', { className: 'group paged' }, box));
      const ft = foot(null, nav);
      if (ft) kids.push(ft);
    }
    const T = skillsUI.toggle;
    if (T?.error)
      kids.push(
        cronErrLine(
          T.error,
          () => {
            const sk = (skillsUI.list?.skills ?? []).find((s) => s?.name === T.name);
            skillsUI.toggle = null;
            if (sk) skillsToggleAsk(sk);
            else retryList();
          },
          'skills-toggle-retry',
        ),
      );
    const K = skillsUI.lock;
    if (K?.error)
      kids.push(
        cronErrLine(
          K.error,
          () => {
            const sk = (skillsUI.list?.skills ?? []).find((s) => s?.name === K.name);
            skillsUI.lock = null;
            if (sk) skillsLockAsk(sk);
            else retryList();
          },
          'skills-lock-retry',
        ),
      );
    return kids;
  };
  // ------------------------------------------------------------ Provider keys: the gateway's env
  // The Model page's live half, over the sidecar's hermes_gateway bridge (env.list / env.setKey /
  // env.validateKey / env.removeKey). Every ask carries its echo key; the list, set and remove
  // wait one 20 s tier, and the validate probe — the gateway dials the provider for real — gets
  // 25 s before a typed env_timeout. There is no gateway event for key changes, so every
  // successful write re-reads the list, and the re-read is the truth. Security: full values never
  // exist outside the gateway process — the held list carries presence flags and the server's own
  // «redacted:…» sentinel only, the Set input is never pre-filled, and a value that looks like a
  // mask (or is empty) is refused locally with ZERO fetches. The submitted value rides its ask and
  // nothing else: no rendered text ever carries it.
  const ENV_ECHOES = new Set(['gwenv.list', 'gwenv.set', 'gwenv.validate', 'gwenv.del']);
  const ENV_TIMEOUT_MS = 20_000;
  // The validate probe dials the provider over the network (the sidecar waits up to 20 s for it),
  // so it gets its own, longer give-up tier before a typed timeout.
  const ENV_VALIDATE_TIMEOUT_MS = 25_000;
  const envUI = {
    list: null, // {vars, profile, provider?, fetched?, fetching?, error?, timer} — the held list + the pick
    save: null, // {name, value, hint?, error?, fetching?, timer} — the open editor / its write in flight
    del: null, // the var name waiting for its two-step remove confirm
    remove: null, // {name, error?, fetching?, timer} — a remove in flight, or its failure
    validate: null, // {name, result?, error?, fetching?, timer} — the one open check
  };
  let envDelTimer = 0;
  /** True when `value` looks like a display mask, never a real secret — the panel's mirror of the
   *  gateway's is_redacted_credential_preview. Write paths refuse these locally, ZERO fetches. */
  const envIsMasked = (value) => {
    const v = typeof value === 'string' ? value : String(value ?? '');
    return v.startsWith('\u00abredacted') || v === '***' || /^.{4}\.\.\..{4}$/.test(v);
  };
  /** Sends one env ask through the gateway bridge, with a give-up timer on its slot. The typed
   *  code says which tier lapsed: env_timeout for the 20 s reads and writes, env_validate_timeout
   *  for the 25 s probe (the spec's two-tier pair). */
  const envSend = (slot, method, params, echo, ms = ENV_TIMEOUT_MS, code = 'env_timeout') => {
    clearTimeout(slot.timer);
    slot.fetching = true;
    slot.error = null;
    slot.timer = setTimeout(() => {
      slot.fetching = false;
      slot.error = {
        code,
        message: `The gateway did not answer "${method}" within ${Math.round(ms / 1000)} s.`,
      };
      render();
    }, ms);
    send({ type: 'hermes_gateway', method, params, echo });
  };
  /** The key-list ask; `force` re-reads a held list (a write, a profile switch, Retry). */
  const envAskList = (force = false) => {
    const L = envUI.list ?? (envUI.list = { vars: [] });
    if (L.fetching) return;
    if (!force && (L.error || L.fetched)) return;
    L.profile = hermesProfileName();
    envSend(L, 'env.list', { profile: L.profile }, 'gwenv.list');
  };
  /** Re-read the held list after a write. A read already in flight predates the write, so it is
   *  marked stale and the re-read goes out when that answer lands (the cron stale precedent) —
   *  the write's truth is never overwritten by an older read. */
  const envRefetch = () => {
    const L = envUI.list;
    if (L?.fetching) L.stale = true;
    envAskList(true);
  };
  /** The Model page's env read that isn't held yet — called while the page draws. */
  const ensureEnvKeys = () => {
    const L = envUI.list;
    if (!L) return envAskList();
    if (L.profile !== hermesProfileName()) return envAskList(true); // the pick moved: re-read
    if (!L.fetching && !L.error && (!L.fetched || L.stale)) envAskList();
  };
  /** True when this message belongs to the Model page: one of the env echoes. */
  const envHandles = (m) =>
    m.kind === 'agents' && m.view === 'gatewayRpc' && ENV_ECHOES.has(m.echo);
  /** Folds one env answer into the Model page's state, then redraws. */
  function envOnMessage(m) {
    const err = m.error ?? null;
    if (m.echo === 'gwenv.list') {
      const L = envUI.list;
      clearTimeout(L?.timer);
      if (L) {
        L.fetching = false;
        if (err) L.error = err;
        else {
          L.vars = Array.isArray(m.result?.vars) ? m.result.vars : [];
          L.fetched = true;
          L.error = null;
          // A write landed while this read was in flight: this answer predates it, so the
          // re-read it triggered goes out now.
          if (L.stale) {
            L.stale = false;
            envAskList(true);
          }
        }
      }
    } else if (m.echo === 'gwenv.set') {
      const S = envUI.save;
      clearTimeout(S?.timer);
      if (S && S.fetching) {
        S.fetching = false;
        if (err)
          S.error = err; // the write did not land: the editor keeps the typed text
        else {
          // The save is immediate on the gateway (no next-session wait), and no broadcast event
          // exists for key changes, so the re-read after the write is the truth.
          envUI.save = null;
          note('Saved — the gateway uses the new key right away.');
          envRefetch();
        }
      }
    } else if (m.echo === 'gwenv.validate') {
      const V = envUI.validate;
      clearTimeout(V?.timer);
      if (V && V.fetching) {
        V.fetching = false;
        // A probe that could not run (reachable:false) is a RESULT, not a transport error. The
        // sidecar's contract is the flat probe; the spec's rest layer wraps it as data.probe —
        // accept either so the card never dead-ends on a shape drift.
        if (err) V.error = err;
        else V.result = m.result?.probe ?? m.result ?? null;
      }
    } else if (m.echo === 'gwenv.del') {
      const D = envUI.remove;
      clearTimeout(D?.timer);
      if (D && D.fetching) {
        D.fetching = false;
        const name = D.name;
        if (err && (err.code === 'not_found' || err.code === 'rest_not_found')) {
          envUI.remove = null; // a stale row: the re-read says what is left
          envRefetch();
        } else if (err) D.error = err;
        else if (m.result?.found === false) {
          envUI.remove = null; // nothing was there: the re-read is the truth, not an error
          envRefetch();
        } else {
          envUI.remove = null;
          // The row goes at once (the mcp precedent) — the re-read confirms it.
          const L = envUI.list;
          if (L && Array.isArray(L.vars)) L.vars = L.vars.filter((v) => v?.name !== name);
          if (envUI.validate?.name === name) envUI.validate = null;
          note('Provider key removed.');
          envRefetch();
        }
      }
    }
    render();
  }
  /** True while one of the var's asks is in flight — its row's controls are held. */
  const envBusy = (name) =>
    (envUI.save?.fetching && envUI.save.name === name) ||
    (envUI.validate?.fetching && envUI.validate.name === name) ||
    (envUI.remove?.fetching && envUI.remove.name === name);
  /** Opens (or closes) the inline editor for one var. The input starts EMPTY every time — a
   *  masked preview is never pre-filled into it. */
  const envSetToggle = (name) => {
    name = String(name ?? '');
    if (!name || envUI.save?.fetching) return; // the write in flight holds the section
    if (envUI.save?.name === name) {
      envUI.save = null;
      return render();
    }
    envUI.save = { name, value: '', hint: null, error: null, timer: 0 };
    render();
  };
  /** Saves one var's typed value. Empty or mask-shaped values are refused locally, ZERO sends. */
  const envSaveAsk = (name) => {
    name = String(name ?? '');
    if (!name || envUI.save?.fetching || envUI.save?.name !== name) return; // one write at a time
    const S = envUI.save;
    const value = String(S.value ?? '');
    if (!value.trim()) {
      S.hint = 'A key value is required — paste the full key to save it.';
      S.error = null;
      return render();
    }
    if (envIsMasked(value)) {
      S.hint = 'That is a masked preview — paste the full key to replace it.';
      S.error = null;
      return render();
    }
    S.hint = null;
    envSend(S, 'env.setKey', { name, value, profile: hermesProfileName() }, 'gwenv.set');
    render();
  };
  /** Checks one var: validates the draft in its open editor. No draft → the editor opens with a
   *  hint; an empty or mask-shaped draft is refused locally. ZERO sends for either. */
  const envCheckAsk = (name) => {
    name = String(name ?? '');
    if (!name || envUI.validate?.fetching || envUI.save?.fetching) return; // one action at a time
    const draft = envUI.save?.name === name ? String(envUI.save.value ?? '') : '';
    if (!draft.trim()) {
      if (envUI.save?.name !== name)
        envUI.save = { name, value: '', hint: null, error: null, timer: 0 };
      envUI.save.hint = 'Paste the key first — Check verifies the key you type.';
      return render();
    }
    if (envIsMasked(draft)) {
      envUI.save.hint = 'That is a masked preview — paste the full key to check it.';
      return render();
    }
    envUI.validate = { name, result: null, error: null, timer: 0 };
    envSend(
      envUI.validate,
      'env.validateKey',
      { name, value: draft, profile: hermesProfileName() },
      'gwenv.validate',
      ENV_VALIDATE_TIMEOUT_MS,
      'env_validate_timeout',
    );
    render();
  };
  /** Removes one var — the second press of its armed Remove. */
  const envRemoveAsk = (name) => {
    name = String(name ?? '');
    if (!name || envUI.remove?.fetching) return;
    envUI.del = null;
    clearTimeout(envDelTimer);
    envUI.remove = { name, error: null, timer: 0 };
    envSend(envUI.remove, 'env.removeKey', { name, profile: hermesProfileName() }, 'gwenv.del');
    render();
  };
  /** A var's Remove button, armed in place: the first press turns it into Confirm? for 4 s. */
  const envRemoveBtn = (v, busy) => {
    const name = String(v?.name ?? '');
    const on = envUI.del === name;
    const b = el(
      'button',
      {
        className: 'link danger arm',
        type: 'button',
        'data-k': `env-remove:${name}`,
        'aria-pressed': String(on),
        'aria-label': on ? `Confirm: remove ${name}` : `Remove ${name}`,
        disabled: busy,
      },
      el('span', { className: 'no', textContent: 'Remove', 'aria-hidden': 'true' }),
      el('span', { className: 'yes', textContent: 'Confirm?', 'aria-hidden': 'true' }),
    );
    b.addEventListener('click', () => {
      if (envUI.del === name) return envRemoveAsk(name);
      clearTimeout(envDelTimer);
      envUI.del = name;
      render();
      envDelTimer = setTimeout(() => {
        if (envUI.del === name) {
          envUI.del = null;
          render();
        }
      }, 4000);
    });
    return b;
  };
  /** The open editor under its row: the input (never pre-filled), the hygiene hint, the local
   *  refusal, Save, and the typed error with its Retry. */
  const envEditor = (v) => {
    const name = String(v?.name ?? '');
    const S = envUI.save;
    if (!S || S.name !== name) return null;
    const set = !!v?.is_set;
    return el(
      'div',
      { className: 'env-editor' },
      el(
        'div',
        { className: 'env-input-row' },
        el(
          'span',
          { className: 'px field' },
          el('input', {
            type: v?.is_password ? 'password' : 'text',
            className: 'env-input',
            value: String(S.value ?? ''),
            dir: 'auto',
            placeholder: 'Paste the key',
            'aria-label': `${set ? 'Replace' : 'Set'} the key for ${name}`,
            'data-k': `env-input:${name}`,
            autocomplete: 'off',
            spellcheck: false,
            disabled: S.fetching,
            on: {
              input: (e) => {
                if (envUI.save === S) {
                  envUI.save.value = String(e.target.value ?? '');
                  envUI.save.hint = null;
                }
              },
              keydown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  envSaveAsk(name);
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  if (!envUI.save?.fetching) {
                    envUI.save = null;
                    render();
                  }
                }
              },
            },
          }),
        ),
        btn(S.fetching ? 'Saving…' : 'Save', () => envSaveAsk(name), {
          k: `env-save:${name}`,
          disabled: S.fetching,
        }),
      ),
      el('p', {
        className: 'env-hint',
        textContent:
          'Paste hygiene: lookalike Unicode glyphs from PDFs are stripped automatically.',
      }),
      S.hint
        ? el('p', { className: 'env-hint env-hint-bad', role: 'alert', textContent: S.hint })
        : null,
      S.error ? cronErrLine(S.error, () => envSaveAsk(name), 'env-save-retry') : null,
    );
  };
  /** The one open check's card under its row: a spinner, the typed error with its Retry, or the
   *  probe's verdict — accepted, refused (danger), unreachable or unprobed (warning tone). The
   *  submitted value never appears in any of it. */
  const envCheckCard = (name) => {
    const V = envUI.validate;
    if (!V || V.name !== name) return null;
    if (V.fetching)
      return el(
        'div',
        { className: 'env-check env-check-run', role: 'status' },
        el('span', { className: 'env-spin', 'aria-hidden': 'true' }),
        el('span', { textContent: 'Checking…' }),
      );
    if (V.error)
      return el(
        'div',
        { className: 'env-check' },
        cronErrLine(V.error, () => envCheckAsk(name), 'env-check-retry'),
      );
    const r = V.result;
    if (!r) return null;
    const models = (Array.isArray(r.models) ? r.models : [])
      .map((x) => (typeof x === 'string' ? x : String(x?.id ?? '')))
      .filter(Boolean);
    const msg = String(r.message ?? '').trim();
    let text, cls;
    if (r.ok && r.reachable) {
      text = models.length
        ? `Reachable — ${models.length} model${models.length === 1 ? '' : 's'} advertised.`
        : 'The provider accepted this key.';
      cls = 'env-check-ok';
    } else if (!r.ok && r.reachable) {
      text = msg || 'The provider refused this key.';
      cls = 'env-check-bad';
    } else if (r.ok) {
      text = msg || "Can't verify this provider here.";
      cls = 'env-check-warn';
    } else {
      text = msg || "Couldn't reach the provider to verify — you can still save.";
      cls = 'env-check-warn';
    }
    return el(
      'div',
      {
        className: `env-check ${cls}`,
        role: cls === 'env-check-bad' ? 'alert' : 'status',
        dir: 'auto',
      },
      el('span', { textContent: text }),
      models.length && r.ok && r.reachable
        ? el('span', { className: 'env-models', dir: 'auto', textContent: models.join(', ') })
        : null,
    );
  };
  /** A remove's failure under its row: the typed message with the Retry that re-sends it. */
  const envRemoveErr = (name) => {
    const D = envUI.remove;
    if (!D || D.name !== name || !D.error) return null;
    return el(
      'div',
      { className: 'env-check' },
      cronErrLine(D.error, () => envRemoveAsk(name), 'env-remove-retry'),
    );
  };
  /** One key row: the presence light, the name, the server's masked preview, its words and its
   *  controls — plus the open editor, the check card and a remove's failure under it. */
  const envRow = (v) => {
    const name = String(v?.name ?? '');
    const set = !!v?.is_set;
    const busy = envBusy(name);
    const checking = envUI.validate?.fetching && envUI.validate.name === name;
    const words = [
      v?.category ? el('span', { dir: 'auto', textContent: String(v.category) }) : null,
      v?.advanced ? el('span', { textContent: 'advanced' }) : null,
      v?.provider_primary ? el('span', { className: 'env-badge', textContent: 'main' }) : null,
      el('span', { textContent: set ? 'set' : 'not set' }),
      v?.url ? el('span', { className: 'env-url', dir: 'auto', textContent: String(v.url) }) : null,
    ].filter(Boolean);
    return el(
      'li',
      { className: 'env-item' },
      el(
        'div',
        { className: 'env-item-line' },
        el('span', {
          className: `led${set ? ' on' : ''}`,
          role: 'img',
          'aria-label': set ? 'Key set' : 'Key not set',
        }),
        el('span', { className: 'env-name', dir: 'auto', textContent: name, title: name }),
        set && typeof v?.redacted_value === 'string' && v.redacted_value
          ? el('span', {
              className: 'env-preview',
              dir: 'auto',
              textContent: v.redacted_value,
            })
          : null,
      ),
      v?.description
        ? el('p', { className: 'env-desc', dir: 'auto', textContent: String(v.description) })
        : null,
      el(
        'div',
        { className: 'env-meta' },
        ...words.flatMap((w, i) =>
          i
            ? [el('span', { className: 'env-dot', textContent: '·', 'aria-hidden': 'true' }), w]
            : [w],
        ),
      ),
      el(
        'div',
        { className: 'env-acts' },
        link(set ? 'Replace' : 'Set', () => envSetToggle(name), {
          k: `env-set:${name}`,
          disabled: busy,
        }),
        v?.custom
          ? null
          : link(checking ? 'Checking…' : 'Check', () => envCheckAsk(name), {
              k: `env-check:${name}`,
              disabled: busy,
            }),
        set ? envRemoveBtn(v, busy) : null,
      ),
      envEditor(v),
      envCheckCard(name),
      envRemoveErr(name),
    );
  };
  /** Splits the held vars into provider groups: channel-managed rows never reach here (filtered
   *  by the caller), a group's vars lead with the provider's primary credential, then by name. */
  const envGroups = (vars) => {
    const map = new Map();
    for (const v of vars) {
      const id = String(v?.provider ?? '').trim() || (v?.custom ? 'custom' : 'other');
      if (!map.has(id))
        map.set(id, {
          id,
          label:
            String(v?.provider_label ?? '').trim() ||
            (id === 'custom' ? 'Custom keys' : id === 'other' ? 'Other keys' : id),
          vars: [],
          set: 0,
        });
      const g = map.get(id);
      g.vars.push(v);
      if (v?.is_set) g.set += 1;
    }
    for (const g of map.values())
      g.vars.sort(
        (a, b) =>
          (b?.provider_primary ? 1 : 0) - (a?.provider_primary ? 1 : 0) ||
          String(a?.name ?? '').localeCompare(String(b?.name ?? '')),
      );
    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
  };
  /** The Model page's Provider keys group: the gateway's env list through provider cards with
   *  their row controls, the "add a key for…" pick, and the loading / empty / error states —
   *  never a dead group. */
  const envKeysGroup = () => {
    const L = envUI.list;
    const vars = (Array.isArray(L?.vars) ? L.vars : []).filter(
      (v) => v && !v.channel_managed && typeof v.name === 'string' && v.name,
    );
    const groups = envGroups(vars);
    const options = groups.filter((g) => g.id !== 'custom' && g.id !== 'other');
    const picked = L?.provider ?? null;
    const retryList = () => {
      envAskList(true);
      render();
    };
    const kids = [];
    if (!L || (L.fetching && !vars.length))
      kids.push(el('p', { className: 'empty', textContent: 'Reading provider keys…' }));
    else if (L.error && !vars.length) kids.push(cronErrLine(L.error, retryList, 'env-list-retry'));
    else {
      if (L?.error && vars.length) kids.push(cronErrLine(L.error, retryList, 'env-list-retry'));
      if (options.length)
        kids.push(
          el(
            'div',
            { className: 'setting' },
            el('span', {}, 'Add a key for…'),
            el(
              'span',
              { className: 'px field select' },
              el(
                'select',
                {
                  'data-k': 'env-provider-pick',
                  'aria-label': 'Add a key for',
                  on: {
                    change: (e) => {
                      if (envUI.list) {
                        envUI.list.provider = String(e.target.value ?? '') || null;
                        render();
                      }
                    },
                  },
                },
                el('option', { value: '', textContent: 'Pick a provider', selected: !picked }),
                ...options.map((g) =>
                  el('option', {
                    value: g.id,
                    textContent: g.label,
                    selected: picked === g.id,
                  }),
                ),
              ),
            ),
          ),
        );
      const shown = groups.filter(
        (g) => g.set > 0 || g.id === picked || (g.id === 'custom' && g.vars.length),
      );
      if (shown.length)
        kids.push(
          el(
            'div',
            { className: 'env-cards' },
            ...shown.map((g) =>
              el(
                'div',
                { className: 'env-card', 'data-k': `env-provider:${g.id}` },
                el(
                  'div',
                  { className: 'env-card-head' },
                  el('span', { className: 'env-card-label', textContent: g.label }),
                  g.set
                    ? el('span', { className: 'env-card-count', textContent: `${g.set} set` })
                    : null,
                ),
                el('ul', { className: 'env-list' }, ...g.vars.map(envRow)),
              ),
            ),
          ),
        );
      else
        kids.push(
          el(
            'div',
            {},
            el('p', {
              className: 'empty',
              textContent: 'No provider keys configured for this profile.',
            }),
            options.length
              ? el('p', { className: 'sub', textContent: 'Pick a provider above to add its key.' })
              : null,
          ),
        );
    }
    return group(
      'Provider keys',
      "The API keys this profile's gateway uses per provider, stored in the profile's .env on the gateway computer. Values are never shown in full.",
      L?.fetched && !L?.error ? vars.filter((v) => v.is_set).length || null : null,
      ...kids,
    );
  };
  // ---------------------------------------------------------------- profiles: the gateway's roster
  // The Model page's roster half: every Hermes profile on the gateway computer, straight from the
  // gateway's own list (global — no profile param, and no re-read when the pick moves). One card
  // per profile: the title, the badges (default, answers the chat, auto), the meta words, the
  // description line, and the inline editors — Description, Soul, Rename — plus the two-step
  // Delete. The roster rides the same gateway bridge as the env keys; the hermesGroup select
  // stays the single switch surface, so the switch flow is untouched.
  const PROFILES_ECHOES = new Set([
    'gwprof.list',
    'gwprof.soul',
    'gwprof.soulset',
    'gwprof.desc',
    'gwprof.rename',
    'gwprof.del',
  ]);
  const PROFILES_TIMEOUT_MS = 20_000; // list/getSoul/setSoul/setDescription (sidecar 5 s + slack; the skills precedent)
  // Rename and delete run the server's slowest routes (the sidecar waits up to 20 s for them), so
  // they get the env cluster's longer give-up tier — and an op that lapses there has an UNKNOWN
  // outcome (the server may still be finishing), so it forces a roster re-read either way: a
  // delete that landed after the abort disappears from the roster instead of lingering.
  const PROFILE_OP_TIMEOUT_MS = 25_000;
  const profilesUI = {
    list: null, // {profiles, scheduled?, fetched?, fetching?, error?, timer, stale?} — the held roster
    delAsk: null, // the profile name waiting for its two-step delete confirm
    desc: null, // {name, value?, error?, fetching?, timer} — the open description editor
    // {name, content?, exists?, draft?, dirty?, arm?, error?, fetching?, timer} — the one open soul editor
    soul: null,
    rename: null, // {name, prefill?, value?, error?, fetching?, timer} — the open rename editor
    del: null, // {name, error?, fetching?, timer} — a remove in flight, or its failure
  };
  let profDelTimer = 0;
  let profSoulArmTimer = 0;
  /** Sends one profiles ask through the gateway bridge, with a give-up timer on its slot. The
   *  typed code says which tier lapsed: profiles_timeout for the 20 s reads and writes,
   *  profiles_op_timeout for the 25 s ops — the latter also re-reads the roster (unknown outcome). */
  const profilesSend = (
    slot,
    method,
    params,
    echo,
    ms = PROFILES_TIMEOUT_MS,
    code = 'profiles_timeout',
  ) => {
    clearTimeout(slot.timer);
    slot.fetching = true;
    slot.error = null;
    slot.timer = setTimeout(() => {
      slot.fetching = false;
      slot.error = {
        code,
        message: `The gateway did not answer "${method}" within ${Math.round(ms / 1000)} s.`,
      };
      if (code === 'profiles_op_timeout') profilesRefetch();
      render();
    }, ms);
    send({ type: 'hermes_gateway', method, params, echo });
  };
  /** The roster ask; `force` re-reads a held roster (a write, Retry). The roster is global — no
   *  profile param ever rides it. */
  const profilesListSend = (force = false) => {
    const L = profilesUI.list ?? (profilesUI.list = { profiles: [] });
    if (L.fetching || L.scheduled) return;
    if (!force && (L.error || L.fetched)) return;
    profilesSend(L, 'profiles.list', {}, 'gwprof.list');
  };
  /** The Model page's roster read that isn't held yet — called while the page draws. The opening
   *  pass carries the provider-keys ask alone (the wire contract the env tests pin: one ask per
   *  synchronous draw); the roster follows as soon as that draw completes. */
  const ensureProfiles = () => {
    const L = profilesUI.list;
    if (!L) {
      profilesUI.list = { profiles: [], scheduled: true };
      setTimeout(() => {
        const C = profilesUI.list;
        if (!C?.scheduled) return;
        C.scheduled = false;
        profilesListSend(true);
      }, 0);
      return;
    }
    if (L.fetching || L.scheduled) return;
    if (!L.error && (!L.fetched || L.stale)) profilesListSend();
  };
  /** Re-read the held roster after a write. A read already in flight predates the write, so it is
   *  marked stale and the re-read goes out when that answer lands (the env precedent) — the
   *  write's truth is never overwritten by an older read. */
  const profilesRefetch = () => {
    const L = profilesUI.list;
    if (L?.fetching) L.stale = true;
    profilesListSend(true);
  };
  /** True when this message belongs to the Model page: one of the profiles echoes. */
  const profilesHandles = (m) =>
    m.kind === 'agents' && m.view === 'gatewayRpc' && PROFILES_ECHOES.has(m.echo);
  /** A row the gateway no longer knows (404): the roster re-read says what is left. */
  const profIsStale = (err) => err.code === 'not_found' || err.code === 'rest_not_found';
  /** Folds one profiles answer into the Model page's state, then redraws. */
  function profilesOnMessage(m) {
    const err = m.error ?? null;
    if (m.echo === 'gwprof.list') {
      const L = profilesUI.list;
      clearTimeout(L?.timer);
      if (L) {
        L.fetching = false;
        if (err) L.error = err;
        else {
          L.profiles = Array.isArray(m.result?.profiles) ? m.result.profiles : [];
          L.fetched = true;
          L.error = null;
          // A write landed while this read was in flight: this answer predates it, so the
          // re-read it triggered goes out now.
          if (L.stale) {
            L.stale = false;
            profilesListSend(true);
          }
        }
      }
    } else if (m.echo === 'gwprof.soul') {
      const S = profilesUI.soul;
      clearTimeout(S?.timer);
      if (S && S.fetching) {
        S.fetching = false;
        if (err) {
          S.error = err;
          if (profIsStale(err)) profilesRefetch(); // a stale row: the re-read says what is left
        } else {
          S.content = typeof m.result?.content === 'string' ? m.result.content : '';
          S.exists = !!m.result?.exists;
          S.draft = S.content;
          S.dirty = false;
          S.arm = false;
          S.error = null;
        }
      }
    } else if (m.echo === 'gwprof.soulset') {
      const S = profilesUI.soul;
      clearTimeout(S?.timer);
      if (S && S.fetching) {
        S.fetching = false;
        if (err) {
          S.error = err; // the write did not land: the editor keeps the typed text
          if (profIsStale(err)) profilesRefetch();
        } else {
          // No re-read: the roster carries no soul.
          profilesUI.soul = null;
          note('Soul saved.');
        }
      }
    } else if (m.echo === 'gwprof.desc') {
      const D = profilesUI.desc;
      clearTimeout(D?.timer);
      if (D && D.fetching) {
        D.fetching = false;
        if (err) {
          D.error = err; // the write did not land: the editor keeps the typed text
          if (profIsStale(err)) profilesRefetch();
        } else {
          profilesUI.desc = null;
          note('Description saved.');
          profilesRefetch(); // the row updates — and the auto chip goes with the user's save
        }
      }
    } else if (m.echo === 'gwprof.rename') {
      const R = profilesUI.rename;
      clearTimeout(R?.timer);
      if (R && R.fetching) {
        R.fetching = false;
        if (err) {
          R.error = err; // the write did not land: the editor keeps the typed text
          if (profIsStale(err)) profilesRefetch();
        } else {
          const to =
            String(m.result?.displayName ?? m.result?.name ?? '').trim() ||
            String(R.value ?? '').trim();
          profilesUI.rename = null;
          note(`Profile renamed to ${to}.`);
          // When the target was the chat's pick, the sidekick's retarget has already moved
          // config.hermesProfile — the selects converge via dropBackends; nothing to do here.
          profilesRefetch();
        }
      }
    } else if (m.echo === 'gwprof.del') {
      const D = profilesUI.del;
      clearTimeout(D?.timer);
      if (D && D.fetching) {
        D.fetching = false;
        const name = D.name;
        if (err && profIsStale(err)) {
          profilesUI.del = null; // a stale row: a silent re-read, never an error line
          profilesUI.delAsk = null;
          clearTimeout(profDelTimer);
          profilesRefetch();
        } else if (err) D.error = err;
        else {
          profilesUI.del = null;
          profilesUI.delAsk = null; // the profile is gone: its arm state goes with it
          clearTimeout(profDelTimer);
          // The row goes at once (the mcp precedent) — the re-read confirms it.
          const L = profilesUI.list;
          if (L && Array.isArray(L.profiles))
            L.profiles = L.profiles.filter((p) => p?.name !== name);
          if (profilesUI.desc?.name === name) profilesUI.desc = null;
          if (profilesUI.soul?.name === name) profilesUI.soul = null;
          if (profilesUI.rename?.name === name) profilesUI.rename = null;
          if (m.result?.settlementPending) {
            // ok:true with a caveat — a note, never an error line.
            const retry = String(m.result?.retryCommand ?? '').trim();
            note(
              'Profile deleted — its identity cleanup is still pending.' +
                (retry ? ` Run: ${retry}` : ''),
            );
          } else note('Profile deleted.');
          profilesRefetch();
        }
      }
    }
    render();
  }
  /** True while one of the profile's asks is in flight — its card's controls are held. */
  const profBusy = (name) =>
    (profilesUI.desc?.fetching && profilesUI.desc.name === name) ||
    (profilesUI.soul?.fetching && profilesUI.soul.name === name) ||
    (profilesUI.rename?.fetching && profilesUI.rename.name === name) ||
    (profilesUI.del?.fetching && profilesUI.del.name === name);
  /** The held roster's row for a name, if it is there. */
  const profRow = (name) => (profilesUI.list?.profiles ?? []).find((p) => p?.name === name) ?? null;
  /** Opens (or closes) one profile's description editor. The input is prefilled from the held
   *  row — the roster carries the description, so there is no read route. */
  const profDescToggle = (name) => {
    name = String(name ?? '');
    if (!name || profilesUI.desc?.fetching) return; // the write in flight holds the editor
    if (profilesUI.desc?.name === name) {
      profilesUI.desc = null;
      return render();
    }
    profilesUI.desc = {
      name,
      value: String(profRow(name)?.description ?? ''),
      error: null,
      timer: 0,
    };
    render();
  };
  /** Saves one profile's typed description. Empty is legal — it clears the description. */
  const profDescSave = (name) => {
    name = String(name ?? '');
    const D = profilesUI.desc;
    if (!name || !D || D.name !== name || D.fetching) return; // one write at a time
    profilesSend(
      D,
      'profiles.setDescription',
      { name, description: String(D.value ?? '') },
      'gwprof.desc',
    );
    render();
  };
  /** (Re)reads the open soul editor's file — every open is a fresh read; the roster carries no soul. */
  const profSoulRead = (name) => {
    const S = profilesUI.soul;
    if (!S || S.name !== name || S.fetching) return;
    S.content = null;
    S.exists = null;
    S.draft = '';
    S.dirty = false;
    S.arm = false;
    S.error = null;
    profilesSend(S, 'profiles.getSoul', { name }, 'gwprof.soul');
    render();
  };
  /** Opens (or closes) one profile's soul editor — one card at a time. Opening always refetches. */
  const profSoulToggle = (name) => {
    name = String(name ?? '');
    if (!name || profilesUI.soul?.fetching) return; // the read/write in flight holds the editor
    if (profilesUI.soul?.name === name) {
      profilesUI.soul = null;
      clearTimeout(profSoulArmTimer);
      return render();
    }
    profilesUI.soul = {
      name,
      content: null,
      exists: null,
      draft: '',
      dirty: false,
      arm: false,
      error: null,
      timer: 0,
    };
    profSoulRead(name);
  };
  /** Saves the open soul editor's draft — held while the draft is clean (it equals what was
   *  loaded). '' is legal: it clears the soul file. */
  const profSoulSave = (name) => {
    name = String(name ?? '');
    const S = profilesUI.soul;
    if (!name || !S || S.name !== name || S.fetching || !S.dirty) return; // clean: nothing to send
    S.arm = false;
    clearTimeout(profSoulArmTimer);
    profilesSend(S, 'profiles.setSoul', { name, content: String(S.draft ?? '') }, 'gwprof.soulset');
    render();
  };
  /** The soul editor's Cancel: a clean draft closes at once; a dirty draft arms first — the arm
   *  IS the unsaved-changes guard (never a browser dialog). */
  const profSoulDiscard = (name) => {
    name = String(name ?? '');
    const S = profilesUI.soul;
    if (!name || !S || S.name !== name || S.fetching) return;
    if (!S.dirty || S.arm) {
      profilesUI.soul = null;
      clearTimeout(profSoulArmTimer);
      return render();
    }
    S.arm = true;
    render();
    clearTimeout(profSoulArmTimer);
    profSoulArmTimer = setTimeout(() => {
      if (profilesUI.soul?.name === name && profilesUI.soul?.arm) {
        profilesUI.soul.arm = false;
        render();
      }
    }, 4000);
  };
  /** The rename input's Save gate: empty, or equal to the prefill, sends nothing (the server
   *  400s a same-name rename; the sidekick pre-checks zero-fetch too). */
  const profRenameUnchanged = (R) => {
    const v = String(R?.value ?? '').trim();
    return !v || v === String(R?.prefill ?? '').trim();
  };
  /** Opens (or closes) one profile's rename editor. The input is prefilled with the CANONICAL
   *  name; the default row offers a display name instead — its id never changes. */
  const profRenameToggle = (name) => {
    name = String(name ?? '');
    if (!name || profilesUI.rename?.fetching) return; // the write in flight holds the editor
    if (profilesUI.rename?.name === name) {
      profilesUI.rename = null;
      return render();
    }
    const row = profRow(name);
    const prefill = row?.is_default ? String(row?.display_name ?? '') : name;
    profilesUI.rename = { name, prefill, value: prefill, error: null, timer: 0 };
    render();
  };
  /** Saves one profile's typed name. New names are lowercased server-side — the panel sends what
   *  was typed (trimmed), never rewritten. */
  const profRenameSave = (name) => {
    name = String(name ?? '');
    const R = profilesUI.rename;
    if (!name || !R || R.name !== name || R.fetching || profRenameUnchanged(R)) return;
    profilesSend(
      R,
      'profiles.rename',
      { name, new_name: String(R.value ?? '').trim() },
      'gwprof.rename',
      PROFILE_OP_TIMEOUT_MS,
      'profiles_op_timeout',
    );
    render();
  };
  /** A profile's Delete — the second press of its armed confirm, or the confirm block's button.
   *  The default row never offers it (the server 400s it). */
  const profDelAsk = (name) => {
    name = String(name ?? '');
    if (!name || profilesUI.del?.fetching) return;
    profilesUI.delAsk = null;
    clearTimeout(profDelTimer);
    profilesUI.del = { name, error: null, timer: 0 };
    profilesSend(
      profilesUI.del,
      'profiles.remove',
      { name },
      'gwprof.del',
      PROFILE_OP_TIMEOUT_MS,
      'profiles_op_timeout',
    );
    render();
  };
  /** A profile's Delete button, armed in place: the first press turns it into Confirm? for 4 s. */
  const profDelBtn = (row, busy) => {
    const name = String(row?.name ?? '');
    const on = profilesUI.delAsk === name;
    const b = el(
      'button',
      {
        className: 'link danger arm',
        type: 'button',
        'data-k': `prof-del-${name}`,
        'aria-pressed': String(on),
        'aria-label': on ? `Confirm: delete profile ${name}` : `Delete profile ${name}`,
        disabled: busy,
      },
      el('span', { className: 'no', textContent: 'Delete', 'aria-hidden': 'true' }),
      el('span', { className: 'yes', textContent: 'Confirm?', 'aria-hidden': 'true' }),
    );
    b.addEventListener('click', () => {
      if (profilesUI.delAsk === name) return profDelAsk(name);
      clearTimeout(profDelTimer);
      profilesUI.delAsk = name;
      render();
      profDelTimer = setTimeout(() => {
        if (profilesUI.delAsk === name) {
          profilesUI.delAsk = null;
          render();
        }
      }, 4000);
    });
    return b;
  };
  /** The armed delete's block: what deleting really does (the server's own summary), the chat
   *  warning when the target IS the chat's profile, and the way out. */
  const profDelConfirm = (row) => {
    const name = String(row?.name ?? '');
    return el(
      'div',
      { className: 'prof-del-confirm' },
      el('p', {
        className: 'prof-del-warn',
        textContent:
          "This permanently deletes the profile's config, API keys, memories, sessions, skills and cron jobs, removes its command alias, and stops its gateway if it is running. There is no undo.",
      }),
      name === hermesProfileName()
        ? el('p', {
            className: 'prof-del-warn prof-del-warn-chat',
            textContent:
              "The chat answers as this profile — deleting it sends the chat back to the CLI's active profile.",
          })
        : null,
      el(
        'div',
        { className: 'prof-del-acts' },
        el('button', {
          type: 'button',
          className: 'cron-yes',
          textContent: 'Delete',
          'data-k': `prof-del-yes-${name}`,
          disabled: profBusy(name),
          on: { click: () => profDelAsk(name) },
        }),
        el('button', {
          type: 'button',
          className: 'cron-no',
          textContent: 'Cancel',
          'data-k': `prof-del-no-${name}`,
          on: {
            click: () => {
              profilesUI.delAsk = null;
              clearTimeout(profDelTimer);
              render();
            },
          },
        }),
      ),
    );
  };
  /** The open description editor under its card: the prefilled input, the cap hint, Save,
   *  Cancel, and the typed error with its Retry. */
  const profDescEditor = (row) => {
    const name = String(row?.name ?? '');
    const D = profilesUI.desc;
    if (!D || D.name !== name) return null;
    return el(
      'div',
      { className: 'prof-editor' },
      el(
        'div',
        { className: 'prof-input-row' },
        el(
          'span',
          { className: 'px field' },
          el('input', {
            type: 'text',
            className: 'prof-input',
            value: String(D.value ?? ''),
            dir: 'auto',
            placeholder: 'What is this profile for?',
            'aria-label': `Description of ${name}`,
            'data-k': `prof-desc-input-${name}`,
            autocomplete: 'off',
            spellcheck: false,
            maxLength: 500,
            disabled: D.fetching,
            on: {
              input: (e) => {
                if (profilesUI.desc === D) D.value = String(e.target.value ?? '');
              },
              keydown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  profDescSave(name);
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  if (!profilesUI.desc?.fetching) {
                    profilesUI.desc = null;
                    render();
                  }
                }
              },
            },
          }),
        ),
        btn(D.fetching ? 'Saving…' : 'Save', () => profDescSave(name), {
          k: `prof-desc-save-${name}`,
          disabled: D.fetching,
        }),
        link(
          'Cancel',
          () => {
            if (!profilesUI.desc?.fetching) {
              profilesUI.desc = null;
              render();
            }
          },
          { k: `prof-desc-cancel-${name}`, disabled: D.fetching },
        ),
      ),
      el('p', {
        className: 'prof-hint',
        textContent: 'Up to 500 characters. Saving an empty description clears it.',
      }),
      D.error ? cronErrLine(D.error, () => profDescSave(name), 'prof-desc-save-retry') : null,
    );
  };
  /** The soul editor's Cancel, armed in place: pressed with a dirty draft it turns into
   *  "Discard changes?" for 4 s — the arm is the unsaved-changes guard. */
  const profSoulCancelBtn = (S) => {
    const on = !!S.arm;
    const b = el(
      'button',
      {
        className: 'link arm',
        type: 'button',
        'data-k': `prof-soul-discard-${S.name}`,
        'aria-pressed': String(on),
        'aria-label': on ? 'Confirm: discard the unsaved soul changes' : 'Cancel the soul edit',
        disabled: S.fetching,
      },
      el('span', { className: 'no', textContent: 'Cancel', 'aria-hidden': 'true' }),
      el('span', { className: 'yes', textContent: 'Discard changes?', 'aria-hidden': 'true' }),
    );
    b.addEventListener('click', () => profSoulDiscard(String(S.name ?? '')));
    return b;
  };
  /** The open soul editor under its card: the fresh read's loading line, then the textarea with
   *  its hint, Save (held while clean) and the guarded Cancel — or the read's typed error. */
  const profSoulEditor = (row) => {
    const name = String(row?.name ?? '');
    const S = profilesUI.soul;
    if (!S || S.name !== name) return null;
    if (S.fetching && S.content == null)
      return el(
        'div',
        { className: 'prof-editor prof-soul-run', role: 'status' },
        el('span', { className: 'prof-spin', 'aria-hidden': 'true' }),
        el('span', { textContent: 'Reading the soul file…' }),
      );
    if (S.content == null)
      return el(
        'div',
        { className: 'prof-editor' },
        cronErrLine(S.error, () => profSoulRead(name), 'prof-soul-retry'),
      );
    return el(
      'div',
      { className: 'prof-editor' },
      el(
        'span',
        { className: 'px field' },
        el('textarea', {
          className: 'prof-soul-input',
          value: String(S.draft ?? ''),
          dir: 'auto',
          rows: 6,
          'aria-label': `Soul file of ${name}`,
          'data-k': `prof-soul-input-${name}`,
          spellcheck: false,
          disabled: S.fetching,
          on: {
            input: (e) => {
              if (profilesUI.soul !== S) return;
              S.draft = String(e.target.value ?? '');
              S.dirty = S.draft !== String(S.content ?? '');
              S.arm = false;
              clearTimeout(profSoulArmTimer);
              // Keep Save in step without rebuilding the pane under the caret.
              const b = document.querySelector(
                `.pane [data-k="prof-soul-save-${CSS.escape(name)}"]`,
              );
              if (b) b.disabled = S.fetching || !S.dirty;
            },
          },
        }),
      ),
      el('p', {
        className: 'prof-hint',
        textContent:
          S.exists === false
            ? 'No SOUL.md yet — saving creates it.'
            : 'Saving an empty soul clears the file.',
      }),
      el(
        'div',
        { className: 'prof-acts' },
        btn(S.fetching ? 'Saving…' : 'Save', () => profSoulSave(name), {
          k: `prof-soul-save-${name}`,
          disabled: S.fetching || !S.dirty,
        }),
        profSoulCancelBtn(S),
      ),
      S.error ? cronErrLine(S.error, () => profSoulSave(name), 'prof-soul-save-retry') : null,
    );
  };
  /** The open rename editor under its card: the prefilled input, the rule hint, Save (held
   *  unchanged), Cancel, and the typed error with its Retry. */
  const profRenameEditor = (row) => {
    const name = String(row?.name ?? '');
    const R = profilesUI.rename;
    if (!R || R.name !== name) return null;
    const isDefault = !!row?.is_default;
    return el(
      'div',
      { className: 'prof-editor' },
      el(
        'div',
        { className: 'prof-input-row' },
        el(
          'span',
          { className: 'px field' },
          el('input', {
            type: 'text',
            className: 'prof-input',
            value: String(R.value ?? ''),
            dir: 'auto',
            placeholder: isDefault ? 'Display name' : 'Profile name',
            'aria-label': isDefault ? `Display name of ${name}` : `Rename ${name}`,
            'data-k': `prof-rename-input-${name}`,
            autocomplete: 'off',
            spellcheck: false,
            maxLength: 64,
            disabled: R.fetching,
            on: {
              input: (e) => {
                if (profilesUI.rename !== R) return;
                R.value = String(e.target.value ?? '');
                // Keep Save in step without rebuilding the pane under the caret.
                const b = document.querySelector(
                  `.pane [data-k="prof-rename-save-${CSS.escape(name)}"]`,
                );
                if (b) b.disabled = R.fetching || profRenameUnchanged(R);
              },
              keydown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  profRenameSave(name);
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  if (!profilesUI.rename?.fetching) {
                    profilesUI.rename = null;
                    render();
                  }
                }
              },
            },
          }),
        ),
        btn(R.fetching ? 'Saving…' : 'Save', () => profRenameSave(name), {
          k: `prof-rename-save-${name}`,
          disabled: R.fetching || profRenameUnchanged(R),
        }),
        link(
          'Cancel',
          () => {
            if (!profilesUI.rename?.fetching) {
              profilesUI.rename = null;
              render();
            }
          },
          { k: `prof-rename-cancel-${name}`, disabled: R.fetching },
        ),
      ),
      el('p', {
        className: 'prof-hint',
        textContent: isDefault
          ? 'Renaming the default profile sets a display name only — its id stays default. Up to 64 characters.'
          : 'Lowercase letters, numbers, hyphens and underscores, up to 64 — names are lowercased automatically.',
      }),
      R.error ? cronErrLine(R.error, () => profRenameSave(name), 'prof-rename-save-retry') : null,
    );
  };
  /** One roster card: the title, the badges and meta words, the description line, the actions —
   *  plus the armed delete's confirm, the open editor and a delete's failure under it. */
  const profCard = (row) => {
    const name = String(row?.name ?? '');
    const isDefault = !!row?.is_default;
    const answering = name !== '' && name === hermesProfileName();
    const busy = profBusy(name);
    const title = String(row?.display_name ?? '').trim() || name;
    const desc = String(row?.description ?? '');
    const words = [
      isDefault ? el('span', { className: 'prof-badge', textContent: 'default' }) : null,
      answering ? el('span', { className: 'prof-badge', textContent: 'answers the chat' }) : null,
      row?.description_auto ? el('span', { className: 'prof-badge', textContent: 'auto' }) : null,
      row?.gateway_running ? el('span', { textContent: 'gateway running' }) : null,
      row?.has_env ? el('span', { textContent: '.env' }) : null,
      row?.has_alias ? el('span', { textContent: 'alias' }) : null,
      row?.model ? el('span', { dir: 'auto', textContent: String(row.model) }) : null,
      row?.provider ? el('span', { dir: 'auto', textContent: String(row.provider) }) : null,
      Number.isFinite(row?.skill_count)
        ? el('span', {
            textContent: `${row.skill_count} skill${row.skill_count === 1 ? '' : 's'}`,
          })
        : null,
      row?.distribution_name
        ? el('span', {
            dir: 'auto',
            textContent: row?.distribution_version
              ? `${row.distribution_name}@${row.distribution_version}`
              : String(row.distribution_name),
          })
        : null,
    ].filter(Boolean);
    return el(
      'li',
      { className: 'prof-item', 'data-k': `prof-${name}` },
      el(
        'div',
        { className: 'prof-item-line' },
        el('span', { className: 'prof-name', dir: 'auto', textContent: title, title: name }),
      ),
      words.length
        ? el(
            'div',
            { className: 'prof-meta' },
            ...words.flatMap((w, i) =>
              i
                ? [
                    el('span', { className: 'prof-dot', textContent: '·', 'aria-hidden': 'true' }),
                    w,
                  ]
                : [w],
            ),
          )
        : null,
      desc.trim()
        ? el('p', { className: 'prof-desc', dir: 'auto', textContent: desc })
        : el('p', {
            className: 'prof-desc prof-desc-none',
            textContent: 'No description yet',
          }),
      el(
        'div',
        { className: 'prof-acts' },
        link('Description', () => profDescToggle(name), {
          k: `prof-desc-${name}`,
          disabled: busy,
        }),
        link('Soul', () => profSoulToggle(name), { k: `prof-soul-${name}`, disabled: busy }),
        link(isDefault ? 'Display name' : 'Rename', () => profRenameToggle(name), {
          k: `prof-rename-${name}`,
          disabled: busy,
        }),
        isDefault ? null : profDelBtn(row, busy),
      ),
      profilesUI.delAsk === name ? profDelConfirm(row) : null,
      profDescEditor(row),
      profSoulEditor(row),
      profRenameEditor(row),
      profilesUI.del?.name === name && profilesUI.del.error
        ? cronErrLine(profilesUI.del.error, () => profDelAsk(name), 'prof-del-retry')
        : null,
    );
  };
  /** The Model page's Profiles group: the gateway's roster — one card per profile with its
   *  badges, description and inline editors — plus the loading / empty / error states; never a
   *  dead group. */
  const profilesGroup = () => {
    const L = profilesUI.list;
    const rows = (Array.isArray(L?.profiles) ? L.profiles : []).filter(
      (p) => p && typeof p.name === 'string' && p.name,
    );
    const retryList = () => {
      profilesListSend(true);
      render();
    };
    const kids = [];
    if (!L || L.scheduled || (L.fetching && !rows.length))
      kids.push(el('p', { className: 'empty', textContent: 'Reading the profiles…' }));
    else if (L.error && !rows.length) kids.push(cronErrLine(L.error, retryList, 'prof-list-retry'));
    else {
      if (L?.error && rows.length) kids.push(cronErrLine(L.error, retryList, 'prof-list-retry'));
      if (rows.length) kids.push(el('ul', { className: 'prof-list' }, ...rows.map(profCard)));
      else
        kids.push(el('div', {}, el('p', { className: 'empty', textContent: 'No profiles yet.' })));
    }
    return group(
      'Profiles',
      "Every Hermes profile on this computer, as the gateway sees it. The pick above chooses which one answers the chat; a card here manages one profile's description, soul file, name, or its removal.",
      L?.fetched && !L?.error ? rows.length || null : null,
      ...kids,
    );
  };
  // ------------------------------------------------------ settings: the gateway's own config
  // The Model page's settings half: a curated five-field subset of the gateway's own config file,
  // read and written over the sidecar's /api/config composites (config.get / config.setField).
  // The read is a projection — the sidecar extracts only the allowlisted dotted paths, so the raw
  // (NOT redacted) config never reaches the panel — and the write is a single-leaf deep merge, one
  // field per save. Every ask carries its echo key; the list and the write wait one 20 s tier
  // (config_timeout), and a lapsed SAVE has an unknown outcome — the write may have landed after
  // the abort — so it forces a re-read either way. There is no gateway event for config saves, so
  // every successful write re-reads the list, and the re-read is the truth. The settings are
  // profile-scoped: they re-read when the pick moves, exactly like the env keys — never like the
  // global roster.
  const CFG_ECHOES = new Set(['gwcfg.get', 'gwcfg.set']);
  const CFG_TIMEOUT_MS = 20_000; // single tier: the sidecar composites ride the 5 s default REST + slack
  const cfgUI = {
    get: null, // {fields, profile, scheduled?, fetched?, fetching?, error?, timer, stale?} — the held fields + the pick
    set: null, // {key, draft, hint?, error?, fetching?, timer} — the one open editor / its write in flight
  };
  /** Sends one settings ask through the gateway bridge, with a give-up timer on its slot. The
   *  typed code is config_timeout for the single 20 s tier; a lapsed SAVE has an unknown outcome
   *  (the write may have landed after the abort), so it forces a re-read either way. */
  const cfgSend = (slot, method, params, echo, ms = CFG_TIMEOUT_MS, code = 'config_timeout') => {
    clearTimeout(slot.timer);
    slot.fetching = true;
    slot.error = null;
    slot.timer = setTimeout(() => {
      slot.fetching = false;
      slot.error = {
        code,
        message: `The gateway did not answer "${method}" within ${Math.round(ms / 1000)} s.`,
      };
      if (echo === 'gwcfg.set') cfgRefetch();
      render();
    }, ms);
    send({ type: 'hermes_gateway', method, params, echo });
  };
  /** The settings ask; `force` re-reads a held list (a write, a pick move, Retry). */
  const cfgAskList = (force = false) => {
    const L = cfgUI.get ?? (cfgUI.get = { fields: [] });
    if (L.fetching) return;
    if (!force && (L.error || L.fetched)) return;
    L.profile = hermesProfileName();
    cfgSend(L, 'config.get', { profile: L.profile }, 'gwcfg.get');
  };
  /** Re-read the held list after a write. A read already in flight predates the write, so it is
   *  marked stale and the re-read goes out when that answer lands (the env precedent) — the
   *  write's truth is never overwritten by an older read. */
  const cfgRefetch = () => {
    const L = cfgUI.get;
    if (L?.fetching) L.stale = true;
    cfgAskList(true);
  };
  /** The Model page's settings read that isn't held yet — called while the page draws. The
   *  opening pass carries the env ask alone and the roster ask follows it one tick later (the
   *  wire contracts the env and roster tests pin), so the settings read is scheduled one tick
   *  behind the roster's: tick 0 belongs to the roster ask, the settings ask to the tick after. */
  const ensureGatewaySettings = () => {
    const L = cfgUI.get;
    if (!L) {
      cfgUI.get = { fields: [], scheduled: true };
      setTimeout(() => {
        const C = cfgUI.get;
        if (!C?.scheduled) return;
        C.scheduled = false;
        cfgAskList(true);
      }, 1);
      return;
    }
    if (L.fetching || L.scheduled) return;
    if (L.profile !== hermesProfileName()) return cfgAskList(true); // the pick moved: re-read
    if (!L.error && (!L.fetched || L.stale)) cfgAskList();
  };
  /** True when this message belongs to the Model page: one of the config echoes. */
  const cfgHandles = (m) =>
    m.kind === 'agents' && m.view === 'gatewayRpc' && CFG_ECHOES.has(m.echo);
  /** A pick the gateway no longer knows (404): the re-read is the way back to the truth. */
  const cfgIsStale = (err) => err.code === 'not_found' || err.code === 'rest_not_found';
  /** Folds one settings answer into the Model page's state, then redraws. */
  function cfgOnMessage(m) {
    const err = m.error ?? null;
    if (m.echo === 'gwcfg.get') {
      const L = cfgUI.get;
      clearTimeout(L?.timer);
      if (L) {
        L.fetching = false;
        if (err) L.error = err;
        else {
          L.fields = Array.isArray(m.result?.fields) ? m.result.fields : [];
          L.fetched = true;
          L.error = null;
          // A write landed while this read was in flight: this answer predates it, so the
          // re-read it triggered goes out now.
          if (L.stale) {
            L.stale = false;
            cfgAskList(true);
          }
        }
      }
    } else if (m.echo === 'gwcfg.set') {
      const S = cfgUI.set;
      clearTimeout(S?.timer);
      if (S && S.fetching) {
        S.fetching = false;
        if (err) {
          S.error = err; // the write did not land: the editor keeps the typed text
          if (cfgIsStale(err)) cfgRefetch(); // a stale pick: the re-read says the truth
        } else {
          // No gateway event exists for config saves, so the re-read after the write is the
          // truth — the value and the chip update from the server, never an optimistic flip.
          cfgUI.set = null;
          note('Settings saved — the gateway reads them from disk.');
          cfgRefetch();
        }
      }
    }
    render();
  }
  /** The held fields' row for a key, if it is there. */
  const cfgField = (key) =>
    (Array.isArray(cfgUI.get?.fields) ? cfgUI.get.fields : []).find((f) => f?.key === key) ?? null;
  /** The field's current value as text — the editor's prefill and the dirty gate's baseline. */
  const cfgValueText = (row) => (row?.value == null ? '' : String(row.value));
  /** Opens (or closes) the inline editor for one field. The control is prefilled with the
   *  current value — config values are not secrets, so the env family's never-pre-fill rule
   *  does not apply here. One editor at a time (the env save-slot precedent). */
  const cfgEditToggle = (key) => {
    key = String(key ?? '');
    if (!key || cfgUI.set?.fetching) return; // the write in flight holds the section
    if (cfgUI.set?.key === key) {
      cfgUI.set = null;
      return render();
    }
    const row = cfgField(key);
    if (!row) return;
    cfgUI.set = { key, draft: cfgValueText(row), hint: null, error: null, timer: 0 };
    render();
  };
  /** The editor's Cancel: discards the draft and closes. Nothing in the set is destructive, so
   *  there is no two-step arm here. */
  const cfgEditCancel = (key) => {
    key = String(key ?? '');
    if (cfgUI.set?.fetching || cfgUI.set?.key !== key) return;
    cfgUI.set = null;
    render();
  };
  /** Saves one field's typed draft — a single leaf per save (the sidecar deep-merges it). The
   *  draft is validated by type before it goes out: a number that is not a whole number of 0 or
   *  more, or a select value outside its options, is refused locally with ZERO sends. An empty
   *  string is legal — it reverts the field to its default. */
  const cfgSaveAsk = (key) => {
    key = String(key ?? '');
    const S = cfgUI.set;
    if (!key || !S || S.key !== key || S.fetching) return; // one write at a time
    const row = cfgField(key);
    if (!row) return;
    const draft = String(S.draft ?? '');
    if (draft === cfgValueText(row)) return; // clean: the Save gate holds it; nothing to send
    const type = String(row?.type ?? 'string');
    let value;
    if (type === 'number') {
      const t = draft.trim();
      const n = t === '' ? NaN : Number(t);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
        S.hint = 'A whole number of 0 or more is required.';
        S.error = null;
        return render();
      }
      value = n;
    } else if (type === 'select') {
      const options = (Array.isArray(row.options) ? row.options : []).map(String);
      if (!options.includes(draft)) {
        S.hint = `Pick one of: ${options.join(', ')}.`;
        S.error = null;
        return render();
      }
      value = draft;
    } else {
      value = draft.trim(); // '' is legal — it reverts the field to its default
    }
    S.hint = null;
    cfgSend(S, 'config.setField', { key, value, profile: hermesProfileName() }, 'gwcfg.set');
    render();
  };
  /** The open editor under its row: the per-type control (text / select / number) prefilled with
   *  the current value, Save (held while the draft is clean), Cancel, the local refusal and the
   *  typed error with its Retry. */
  const cfgEditor = (row) => {
    const key = String(row?.key ?? '');
    const S = cfgUI.set;
    if (!S || S.key !== key) return null;
    const type = String(row?.type ?? 'string');
    const label = String(row?.label ?? key);
    const dirty = String(S.draft ?? '') !== cfgValueText(row);
    /** Keeps Save in step with the draft without rebuilding the pane under the caret (the soul
     *  editor's in-place sync). */
    const syncSave = () => {
      const b = document.querySelector(`.pane [data-k="cfg-save-${CSS.escape(key)}"]`);
      if (b) b.disabled = S.fetching || String(S.draft ?? '') === cfgValueText(row);
    };
    const control =
      type === 'select'
        ? el(
            'select',
            {
              className: 'cfg-input',
              'data-k': `cfg-input-${key}`,
              'aria-label': `New ${label.toLowerCase()}`,
              disabled: S.fetching,
              on: {
                change: (e) => {
                  if (cfgUI.set !== S) return;
                  S.draft = String(e.target.value ?? '');
                  S.hint = null;
                  syncSave();
                },
              },
            },
            ...(Array.isArray(row.options) ? row.options : []).map((o) =>
              el('option', {
                value: String(o),
                textContent: String(o),
                selected: String(o) === String(S.draft ?? ''),
              }),
            ),
          )
        : el('input', {
            type: type === 'number' ? 'number' : 'text',
            className: 'cfg-input',
            value: String(S.draft ?? ''),
            ...(type === 'string' ? { dir: 'auto' } : {}),
            ...(type === 'number' ? { min: '0', step: '1' } : {}),
            'data-k': `cfg-input-${key}`,
            'aria-label': `New ${label.toLowerCase()}`,
            autocomplete: 'off',
            spellcheck: false,
            disabled: S.fetching,
            on: {
              input: (e) => {
                if (cfgUI.set !== S) return;
                S.draft = String(e.target.value ?? '');
                S.hint = null;
                syncSave();
              },
              keydown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  cfgSaveAsk(key);
                } else if (e.key === 'Escape') {
                  e.stopPropagation();
                  cfgEditCancel(key);
                }
              },
            },
          });
    return el(
      'div',
      { className: 'cfg-editor' },
      el(
        'div',
        { className: 'cfg-input-row' },
        el('span', { className: type === 'select' ? 'px field select' : 'px field' }, control),
        btn(S.fetching ? 'Saving…' : 'Save', () => cfgSaveAsk(key), {
          k: `cfg-save-${key}`,
          disabled: S.fetching || !dirty,
        }),
        link('Cancel', () => cfgEditCancel(key), {
          k: `cfg-cancel-${key}`,
          disabled: S.fetching,
        }),
      ),
      S.hint
        ? el('p', { className: 'cfg-hint cfg-hint-bad', role: 'alert', textContent: S.hint })
        : null,
      S.error ? cronErrLine(S.error, () => cfgSaveAsk(key), 'cfg-save-retry') : null,
    );
  };
  /** One settings row: the label, the current value, the muted customized chip and the field's
   *  hint — plus the open editor under it. */
  const cfgRow = (row) => {
    const key = String(row?.key ?? '');
    const S = cfgUI.set;
    const busy = !!(S?.fetching && S.key === key);
    const value = row?.value;
    return el(
      'li',
      { className: 'cfg-item', 'data-k': `cfg-${key}` },
      el(
        'div',
        { className: 'cfg-item-line' },
        el('span', { className: 'cfg-label', textContent: String(row?.label ?? key) }),
        el('span', {
          className: 'cfg-value',
          dir: 'auto',
          textContent: value == null ? '—' : String(value),
        }),
        row?.customized ? el('span', { className: 'cfg-chip', textContent: 'customized' }) : null,
      ),
      row?.hint ? el('p', { className: 'cfg-hint', textContent: String(row.hint) }) : null,
      el(
        'div',
        { className: 'cfg-acts' },
        link('Edit', () => cfgEditToggle(key), { k: `cfg-edit-${key}`, disabled: busy }),
      ),
      S?.key === key ? cfgEditor(row) : null,
    );
  };
  /** The Model page's Gateway settings group: the curated fields of the gateway's own config
   *  file — one row per field with its value, the customized chip, the hint and the inline
   *  editor — plus the loading / error states and the restart-lag note at the foot; never a
   *  dead group. */
  const gatewaySettingsGroup = () => {
    const L = cfgUI.get;
    const fields = (Array.isArray(L?.fields) ? L.fields : []).filter(
      (f) => f && typeof f.key === 'string' && f.key,
    );
    const customized = fields.filter((f) => f.customized).length;
    const retryList = () => {
      cfgAskList(true);
      render();
    };
    const kids = [];
    if (!L || L.scheduled || (L.fetching && !fields.length))
      kids.push(el('p', { className: 'empty', textContent: 'Reading the gateway settings…' }));
    else if (L.error && !fields.length) kids.push(cronErrLine(L.error, retryList, 'cfg-retry'));
    else {
      if (L?.error && fields.length) kids.push(cronErrLine(L.error, retryList, 'cfg-retry'));
      if (fields.length) kids.push(el('ul', { className: 'cfg-list' }, ...fields.map(cfgRow)));
      else
        kids.push(
          el(
            'div',
            {},
            el('p', { className: 'empty', textContent: 'No editable gateway settings.' }),
          ),
        );
    }
    return group(
      'Gateway settings',
      "What the gateway itself is configured with, from its config file on the gateway computer. The profile and model picks above are this app's overrides.",
      L?.fetched && !L?.error ? customized || null : null,
      ...kids,
      el('p', {
        className: 'cfg-foot',
        textContent: 'Timezone, language and log level apply fully after the gateway restarts.',
      }),
    );
  };
  /** The What I remember tab: searchable, paged facts with Forget. */
  function factList() {
    const f = state.facts,
      q = ui.q.trim().toLowerCase();
    const hits = q ? f.filter((x) => x.text.toLowerCase().includes(q)) : f;
    const { box, nav } = paged(
      'facts',
      hits,
      (x) =>
        el(
          'li',
          { className: 'item mem' },
          el('span', { className: 'text', dir: 'auto', textContent: x.text, title: x.text }),
          el(
            'span',
            { className: 'row-btns icons' },
            iconArmed('x', 'Forget', `forget:${x.id}`, `forget:${x.id}`, `Forget: ${x.text}`),
          ),
        ),
      {
        label: 'What I remember',
        empty: q ? `No match for "${ui.q.trim()}".` : EMPTY,
        id: 'facts-box',
      },
    );
    // Search once there's more than a page: it looks through all of them, and the pages follow the matches.
    const search =
      f.length > (ui.per.facts ?? 8) || q
        ? el(
            'div',
            { className: 'find' },
            el(
              'span',
              { className: 'px field' },
              el('input', {
                type: 'search',
                id: 'find-facts',
                value: ui.q,
                placeholder: `Search ${f.length} memories`,
                'aria-label': 'Search what I remember',
                autocomplete: 'off',
                spellcheck: false,
                on: {
                  input: (e) => {
                    ui.q = e.target.value;
                    ui.pg.facts = 0;
                    refreshFacts();
                  },
                  keydown: (e) => {
                    if (e.key === 'Escape' && ui.q) {
                      e.preventDefault();
                      e.stopPropagation();
                      e.target.value = ui.q = '';
                      refreshFacts();
                    }
                  },
                },
              }),
            ),
          )
        : null;
    return [
      el(
        'div',
        {
          className: 'group paged',
          role: 'tabpanel',
          id: 'mem-panel',
          'aria-labelledby': 'tab-facts',
        },
        search,
        box,
      ),
      foot(
        f.length
          ? armed(
              'Forget everything',
              `Forget all ${f.length}`,
              'forget-all',
              'forgetall:yes',
              `Forget all ${f.length} things I remember`,
            )
          : null,
        nav,
        'facts-foot',
      ),
    ];
  }
  // Searching redraws just the list and its footer, so the search field keeps its focus and caret.
  /** Redraws just the facts list and footer, keeping the search field's focus and caret. */
  function refreshFacts() {
    const [panel, ft] = factList(),
      box = $('facts-box');
    if (!box) return render();
    box.replaceWith(panel.querySelector('#facts-box'));
    const old = $('facts-foot');
    if (old && ft) old.replaceWith(ft);
    else if (old) old.remove();
    else if (ft) $('mem-panel').after(ft);
    if (fit()) refreshFacts();
  }
  /** The Commitments tab: open commitments with Done and Drop. */
  function commitList() {
    const { box, nav } = paged(
      'commits',
      state.commitments,
      (x) =>
        el(
          'li',
          { className: 'item mem' },
          el(
            'span',
            { className: 'text', dir: 'auto', title: x.text },
            x.text,
            x.when
              ? el('small', {
                  className: x.overdue ? 'late' : '',
                  textContent: x.overdue ? `Overdue · ${x.when}` : x.when,
                })
              : null,
          ),
          el(
            'span',
            { className: 'row-btns icons' },
            iconArmed('tick', 'Done', `done:${x.id}`, `done:${x.id}`, `Done: ${x.text}`),
            iconArmed('x', 'Drop', `drop:${x.id}`, `drop:${x.id}`, `Drop: ${x.text}`),
          ),
        ),
      { label: 'Commitments' },
    );
    const n = state.commitments.length;
    return [
      el(
        'div',
        {
          className: 'group paged',
          role: 'tabpanel',
          id: 'mem-panel',
          'aria-labelledby': 'tab-commits',
        },
        box,
      ),
      foot(n ? el('p', { className: 'usage', textContent: `${n} open` }) : null, nav),
    ];
  }
  // A page arrow: the search field (if it has focus) is kept by redrawing only the list.
  /** A page arrow's redraw: the facts list alone while its search field has focus, else the page. */
  const refresh = (focusKey) =>
    tab === 'memory' && ui.mtab === 'facts' && document.activeElement?.id === 'find-facts'
      ? refreshFacts()
      : render(focusKey);

  // ---------------------------------------------------------------- Settings
  // A masked key field that opens in place. id: a provider, or a voice service ('fish', 'gemini'). kinds: the kinds of key it takes
  // (Kimi and Xiaomi: a plan key or a pay-per-token key), picked above the field; onsave gets the kind's id.
  /** A masked key field that opens in place, with an optional key-kind picker above it. */
  function keyForm(id, label, onsave, kinds = null) {
    const kind = kinds?.find((x) => x.id === ui.kind[id]) ?? kinds?.[0];
    const name = kind?.label ?? label;
    const input = el('input', {
      type: 'password',
      id: `key-${id}`,
      autocomplete: 'off',
      spellcheck: false,
      placeholder: `${name} key`,
      'aria-label': `${name} API key`,
      maxLength: 1000,
    });
    /** Saves the typed key and closes the field. */
    const save = () => {
      const v = input.value.trim();
      if (!v) return input.focus();
      onsave(v, kind?.id);
      input.value = '';
      closeKey();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save();
      else if (e.key === 'Escape') {
        e.stopPropagation();
        closeKey();
      }
    });
    const row = el(
      'div',
      { className: 'keyform', hidden: ui.key !== id, 'data-anim': `key-${id}` },
      el('span', { className: 'px field' }, input),
      btn('Save', save, { k: `save:${id}` }),
    );
    if (!kinds) return row;
    row.hidden = false;
    delete row.dataset.anim;
    return el(
      'div',
      { className: 'keykinds', hidden: ui.key !== id, 'data-anim': `key-${id}` },
      picks(
        `${label} key type`,
        kinds.map((x) => [x.id, x.label]),
        kind.id,
        (v) => {
          ui.kind[id] = v;
          render(`kind-${id}:${v}`);
        },
        `kind-${id}`,
        Object.fromEntries(kinds.map((x) => [x.id, x.billing])),
      ),
      row,
    );
  }

  /** A Sign in link for a provider, disabled while a sign-in runs. */
  const signIn = (p) =>
    link('Sign in', () => act(`login:${p.id}`), {
      k: `login:${p.id}`,
      aria: `Sign in to ${p.label}`,
      disabled: !!state.loggingIn,
    });
  /** A Connect link for a local server. */
  const connect = (s) =>
    link('Connect', () => act(`local:connect:${s.id}`), {
      k: `local:connect:${s.id}`,
      aria: `Connect ${s.label}`,
    });
  /** An Add key / Cancel link toggling the provider's key field. */
  const addKey = (p) =>
    link(ui.key === p.id ? 'Cancel' : 'Add key', () => toggleKey(p.id), {
      k: `addkey:${p.id}`,
      aria: `Add ${p.label} API key`,
    });

  // A connected account's key: replace it (saving under the same kind overwrites it), or add one next to a sign-in.
  /** A Change key / Add key / Cancel link for a connected account's key. */
  const changeKey = (p) =>
    link(
      ui.key === p.id ? 'Cancel' : p.keySaved ? 'Change key' : 'Add key',
      () => toggleKey(p.id),
      { k: `addkey:${p.id}`, aria: `${p.keySaved ? 'Change the' : 'Add a'} ${p.label} API key` },
    );

  // Settings, one page per concern.
  const SIZE_TIPS = {
    default: 'My full size.',
    small: 'Half my size, so I take less of your screen.',
    cursor: 'I become a little arrow pointer, like your cursor.',
  };
  // The runnable models, one optgroup per signed-in provider, values 'provider:modelId'; `current` is the selected one ('' for none).
  /** One optgroup per signed-in provider of runnable models, values 'provider:modelId'. */
  const modelOptgroups = (current) =>
    state.providers
      .filter((p) => p.on)
      .map((p) =>
        el(
          'optgroup',
          { label: p.label },
          p.models.map((m) =>
            el('option', {
              value: `${p.id}:${m.id}`,
              textContent: m.name,
              selected: `${p.id}:${m.id}` === current,
            }),
          ),
        ),
      );
  // The model a 'provider:modelId' names (undefined when it isn't listed), and its display name (the raw id when it isn't).
  /** The model a 'provider:modelId' names, undefined when it isn't listed. */
  const findModel = (v) => {
    const i = v.indexOf(':');
    return i < 0
      ? undefined
      : state.providers
          .find((p) => p.id === v.slice(0, i))
          ?.models.find((x) => x.id === v.slice(i + 1));
  };
  /** A model's display name, the raw value when it isn't listed. */
  const modelName = (v) => findModel(v)?.name ?? v;
  // A model select with a first option `first` (value ''), for the value `current`; onpick gets the select element.
  /** A model select with a first option, for the value current. */
  const modelSelect = (aria, k, current, first, onpick) =>
    el(
      'span',
      { className: 'px field select' },
      el(
        'select',
        { 'aria-label': aria, 'data-k': k, on: { change: (e) => onpick(e.target) } },
        el('option', { value: '', textContent: first, selected: !current }),
        modelOptgroups(current),
      ),
    );
  // Effort: how hard a model thinks before it answers. A model's `levels` are the thinking levels it supports (none: it
  // can't think). The stops are Off, then those levels; the automatic value ('') starts at the app default, 'low'.
  const EFFORT_NAMES = {
    off: 'Off',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra',
    max: 'Max',
    ultra: 'Ultra',
  };
  const EFFORT_HINT = 'Higher is smarter but slower.';
  /** The slider's stops for a model: Off plus its thinking levels, null when it can't think. */
  const effortStops = (m) =>
    m?.levels?.length ? ['off', ...m.levels.filter((x) => x !== 'off')] : null;
  // Where a slider starts: the slot's level when its model has it, else low, else the model's lowest level.
  /** The slider's starting index: the slot's level when the model has it, else low, else the lowest. */
  const effortStart = (stops, v) =>
    stops.indexOf(stops.includes(v) ? v : stops.includes('low') ? 'low' : stops[1]);
  // Max and Ultra can take a minute before the first word (GPT-6.2 Sol on Max: 37-52 s), so the hint says so.
  /** The slider hint: Max and Ultra warn that answers can take a minute. */
  const effortNote = (level) =>
    level === 'max' || level === 'ultra' ? 'Much slower: answers can take a minute.' : EFFORT_HINT;
  /** The standard effort hint paragraph. */
  const effortHint = () => el('p', { className: 'why wrap effort-hint', textContent: EFFORT_HINT });
  // The Effort slider for a slot ('default', a job kind, 'backup1' or 'backup2') running `value` ('provider:modelId').
  // Nothing when no model is chosen; a note when the model can't think. hint: show the explanation under it.
  /** The Effort slider for a slot running a model; null when none chosen, a note when it can't think. */
  function effortRow(slot, value, hint = false) {
    const m = findModel(value);
    if (!m) return null;
    const stops = effortStops(m);
    if (!stops)
      return el('p', { className: 'effort-none', textContent: "This model doesn't think." });
    const ticks = el(
      'div',
      { className: 'effort-ticks', 'aria-hidden': 'true' },
      stops.map((s, i) => {
        const t = el('span', { textContent: EFFORT_NAMES[s] ?? s });
        t.style.setProperty('--i', i);
        return t;
      }),
    );
    ticks.style.setProperty('--n', stops.length);
    // Moving the thumb (input) highlights its stop; letting go (change) sends it.
    const hintEl = hint ? effortHint() : null;
    /** Highlights stop i: its tick, the thumb position and the aria value. */
    const show = (i) => {
      if (hintEl) hintEl.textContent = effortNote(stops[i]);
      range.style.setProperty('--p', i / (stops.length - 1));
      range.setAttribute('aria-valuetext', EFFORT_NAMES[stops[i]] ?? stops[i]);
      [...ticks.children].forEach((t, j) => t.classList.toggle('on', j === i));
    };
    const range = el('input', {
      type: 'range',
      className: 'effort-range',
      min: 0,
      max: stops.length - 1,
      step: 1,
      value: effortStart(stops, state.efforts?.[slot] ?? ''),
      'data-k': `effort_${slot}`,
      'aria-label': `Effort for ${m.name}`,
      on: {
        input: (e) => show(Number(e.target.value)),
        change: (e) => act(`effort_${slot}:${stops[Number(e.target.value)]}`),
      },
    });
    show(Number(range.value));
    return el(
      'div',
      { className: 'effort' },
      el('p', { className: 'sub', textContent: 'Effort' }),
      range,
      ticks,
      hintEl,
    );
  }
  /** The Model page: the Hermes pick, the gateway's profile roster, the provider keys and the gateway's own settings. */
  function modelPage() {
    // The Model page is the Hermes pick, the roster behind it, the keys and the settings: which
    // profile answers the chat, which model it runs on inside that profile, every profile on the
    // gateway computer, the provider API keys that profile's gateway stores, and the few gateway
    // settings the app exposes from the gateway's config file. No tabs — this app is the Hermes
    // agent's interface, so there is one agent to configure, its models come from the catalog, and
    // its keys live in the profile's .env.
    ensureEnvKeys(); // read the provider keys only when the held list is not fresh for this profile
    ensureProfiles(); // read the roster only when the held list is not fresh (the roster is global)
    ensureGatewaySettings(); // read them only when the held list is not fresh (profile-scoped)
    return [hermesGroup(), profilesGroup(), envKeysGroup(), gatewaySettingsGroup()];
  }
  // The Hermes tab on the Model page: this app is the Hermes agent's interface — the profile it
  // answers as and the model it runs on, with the way back to the app's own models. Both lists
  // ride the detection snapshot: profiles from the CLI, models from its catalog cache.
  /** The Hermes tab: the profile pick, the model pick and the current-backend status line. */
  function hermesGroup() {
    const b = (state.agents ?? []).find((x) => x.id === 'hermes');
    const cur = state.chatBackend ?? null;
    const on = cur?.provider === 'hermes';
    if (!b) return group('Hermes agent', 'Detecting the agents on this computer…', null);
    const ready = b.found && b.modelStatus === 'ready';
    return group(
      'Hermes agent',
      "The app is this agent's interface: its profile and model answer the chat, the voice loop and the phone.",
      null,
      el(
        'div',
        { className: 'setting' },
        el(
          'span',
          {},
          b.label,
          el('small', {
            className: b.found && !ready ? 'late' : '',
            textContent: !b.found
              ? (b.hint ?? 'Not installed on this computer.')
              : ready
                ? [b.version ? `v${b.version}` : null, `${b.models.length} models`]
                    .filter(Boolean)
                    .join(' · ')
                : (b.modelNote ?? 'No models reported.'),
          }),
        ),
        on
          ? el('span', {
              className: 'led on',
              role: 'img',
              'aria-label': 'In use',
              'data-tip': 'The chat runs through Hermes',
            })
          : null,
      ),
      b.found
        ? el(
            'div',
            { className: 'setting' },
            el(
              'span',
              {},
              'Profile',
              el('small', { textContent: 'Which Hermes profile answers the chat.' }),
            ),
            el(
              'span',
              { className: 'px field select' },
              el(
                'select',
                {
                  'aria-label': 'Hermes profile',
                  'data-k': 'hermesprofile',
                  on: { change: (e) => act(`hermesprofile:${e.target.value}`) },
                },
                el('option', {
                  value: '',
                  textContent: "The CLI's active profile",
                  selected: !cur?.profile,
                }),
                ...(b.profiles ?? []).map((p) =>
                  el('option', {
                    value: p.name,
                    textContent: p.current ? `${p.name} (current)` : p.name,
                    selected: cur?.profile === p.name,
                  }),
                ),
              ),
            ),
          )
        : null,
      ready
        ? el(
            'div',
            { className: 'setting' },
            el(
              'span',
              {},
              'Model',
              el('small', { textContent: 'The model the chat runs on inside that profile.' }),
            ),
            el(
              'span',
              { className: 'px field select' },
              el(
                'select',
                {
                  'aria-label': 'Hermes model',
                  'data-k': 'hermesmodel',
                  on: { change: (e) => act(`agentbackend:hermes:${e.target.value}`) },
                },
                el('option', {
                  value: '',
                  textContent: "The profile's default",
                  selected: !cur?.model,
                }),
                ...b.models.map((m) =>
                  el('option', {
                    value: m.id,
                    textContent: m.name ?? m.id,
                    selected: cur?.model === m.id,
                  }),
                ),
              ),
            ),
          )
        : null,
      on
        ? link('Back to app models', () => act('agentbackend:app'), {
            k: 'hermes-app-models',
            aria: "Run the chat on the app's own models again",
          })
        : null,
      cur
        ? el('p', {
            className: 'why',
            role: 'status',
            textContent:
              cur.provider === 'app'
                ? "The chat runs on the app's own models."
                : `The chat runs through Hermes${cur.model ? ` on ${cur.model}` : ''}${
                    cur.profile ? ` as the ${cur.profile} profile` : ''
                  } now${cur.auto ? " — the default: this app is that agent's interface" : ''}.`,
          })
        : null,
    );
  }
  // Hybrid models: a fast default for chatting, and the jobs that switch to a model picked here, then back. Shown once
  // an account is signed in. Each job's value is '' (the default model) or 'provider:modelId'.
  /** The hybrid models group: a master switch and a model pick per job kind. */
  function hybridGroup() {
    const h = state.hybrid;
    if (!h || !state.providers.some((p) => p.on)) return null;
    // The master switch: off leaves only the title, description and switch; on shows the job rows as well.
    const on = !!h.on;
    return el(
      'div',
      { className: 'group' },
      el(
        'div',
        { className: 'ghead' },
        el('p', { className: 'wrap', textContent: 'A different model for each kind of job.' }),
        on && h.active
          ? el('p', {
              className: 'why',
              role: 'status',
              textContent: `Using ${modelName(h.active)} for this job`,
            })
          : null,
      ),
      toggle(
        'Use hybrid models',
        'Or name one: "use Opus for this".',
        on,
        () => act('hybrid'),
        'hybrid',
      ),
      on
        ? el(
            'div',
            { className: 'setting' },
            el('span', { id: 'lbl-heavyall' }, 'Set all jobs to'),
            modelSelect('Set all jobs to', 'heavyall', '', 'Choose…', (sel) => {
              if (sel.value) {
                act(`heavyall:${sel.value}`);
                sel.value = '';
              }
            }),
          )
        : null,
      on
        ? h.jobs.map((j) =>
            el(
              'div',
              { className: 'slot' },
              el(
                'div',
                { className: 'setting' },
                el('span', { id: `lbl-heavy-${j.kind}` }, j.label),
                modelSelect(
                  `${j.label} model`,
                  `heavy_${j.kind}`,
                  j.value,
                  'Default model',
                  (sel) => act(`heavy_${j.kind}:${sel.value}`),
                ),
              ),
              j.value ? effortRow(j.kind, j.value) : null,
            ),
          )
        : null,
    );
  }
  // If a limit is reached: up to two backup models, tried in order when a model hits its limit. Shown once an account
  // is signed in. state.fallbacks.slots are the first and second backup ('' or 'provider:modelId').
  /** The backup models group: up to two tried in order when a model hits its limit. */
  function fallbackGroup() {
    const f = state.fallbacks;
    if (!f || !state.providers.some((p) => p.on)) return null;
    // The master switch: off leaves only the title, description and switch; on shows the backups and their status.
    const on = !!f.on;
    const slots = f.slots ?? ['', ''];
    /** Status lines for the models at their limit. */
    const limits = (f.limited ?? []).map((x) =>
      el('p', {
        className: 'why',
        role: 'status',
        textContent: x.until
          ? `${x.label} is at its limit until ${new Date(x.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
          : `${x.label} is at its limit; I'll try it again soon`,
      }),
    );
    const chain =
      state.model && slots.some(Boolean)
        ? `Order: ${[state.model.name, ...slots.filter(Boolean).map(modelName)].join(' → ')}`
        : null;
    /** One backup slot: its model pick and effort slider. */
    const row = (i, label) =>
      el(
        'div',
        { className: 'slot' },
        el(
          'div',
          { className: 'setting' },
          el('span', { id: `lbl-fallback-${i}` }, label),
          modelSelect(label, `fallback_${i}`, slots[i - 1] ?? '', 'None', (sel) =>
            act(`fallback_${i}:${sel.value}`),
          ),
        ),
        slots[i - 1] ? effortRow(`backup${i}`, slots[i - 1]) : null,
      );
    return el(
      'div',
      { className: 'group' },
      el(
        'div',
        { className: 'ghead' },
        el('p', { className: 'wrap', textContent: 'Up to two, tried in order.' }),
        on ? limits : null,
        on && f.using
          ? el('p', {
              className: 'why',
              role: 'status',
              textContent: `Using ${modelName(f.using)} for now`,
            })
          : null,
      ),
      toggle(
        'Use backup models',
        'Switch when a model hits its limit.',
        on,
        () => act('backups'),
        'backups',
      ),
      on ? row(1, 'First backup') : null,
      on ? row(2, 'Second backup') : null,
      on && chain ? el('p', { className: 'why wrap', textContent: chain }) : null,
    );
  }
  // Subagents: specialists the chat hands background work to. Each runs on the model picked here; one with no model
  // follows the model hybrid models set for its kind of job (when those are on), else it is not on the crew.
  // The Codex (headless) engine for a subagent: its models, or one disabled option that says why it can't run here.
  /** The Codex (headless) engine optgroup, or one disabled option saying why it cannot run. */
  const codexOptgroup = (cx, current) =>
    el(
      'optgroup',
      { label: 'Codex (headless)' },
      cx?.ok
        ? cx.models.map((m) =>
            el('option', {
              value: `codex:${m.id}`,
              textContent: `${m.name} (Codex)`,
              selected: `codex:${m.id}` === current,
            }),
          )
        : [
            el('option', {
              value: '',
              disabled: true,
              textContent: `Codex unavailable: ${cx?.reason ?? 'not checked yet.'}`,
            }),
          ],
    );
  // A subagent's engine and model in one pick: a signed-in provider's model (API or Claude Code), or Codex.
  /** A subagent's engine and model pick: a provider's models plus Codex. */
  const crewSelect = (c, first, cx) => {
    const sel = modelSelect(`${c.label} engine and model`, `crew_${c.id}`, c.value, first, (x) =>
      act(`crew_${c.id}:${x.value}`),
    );
    sel.querySelector('select').append(codexOptgroup(cx, c.value));
    return sel;
  };
  /** The subagents group: master switch, hand-off mode and each specialist pick. */
  function subagentGroup() {
    const sa = state.subagents;
    if (!sa || (!state.providers.some((p) => p.on) && !sa.codex?.ok)) return null;
    const on = !!sa.on,
      hybridOn = !!(state.hybrid && state.hybrid.on);
    return el(
      'div',
      { className: 'group' },
      el(
        'div',
        { className: 'ghead' },
        el('p', { className: 'wrap', textContent: 'Specialists I hand background work to.' }),
      ),
      toggle(
        'Use subagents',
        'Up to three at once. They report back.',
        on,
        () => act('subagents'),
        'subagents',
      ),
      on
        ? el(
            'div',
            { className: 'setting' },
            el('span', { id: 'lbl-delegate' }, 'Hand off'),
            picks(
              'Hand off',
              [
                ['ask', 'When I ask'],
                ['auto', 'On its own too'],
              ],
              sa.delegate ?? 'ask',
              (x) => act(`delegate_${x}`),
              'delegate',
            ),
          )
        : null,
      on
        ? el('p', {
            className: 'why wrap',
            textContent:
              sa.delegate === 'auto'
                ? 'I also hand off long jobs myself.'
                : 'Only when you ask for an agent.',
          })
        : null,
      on
        ? sa.crew.map((c) =>
            el(
              'div',
              { className: 'slot' },
              el(
                'div',
                { className: 'setting' },
                el(
                  'span',
                  { id: `lbl-crew-${c.id}` },
                  c.label,
                  el('small', {
                    className: 'wrap',
                    textContent:
                      c.via === 'hybrid' ? `${c.hint} Uses ${modelName(c.uses)}.` : c.hint,
                  }),
                ),
                crewSelect(c, hybridOn ? 'Follow hybrid' : 'Off', sa.codex),
              ),
              c.value ? effortRow(`sub_${c.id}`, c.value) : null,
            ),
          )
        : null,
    );
  }
  // A local server: connected (a lit dot) or not, its address if it was added, and why its models aren't in the
  // Model menu (not running, or none can see images). Ollama and LM Studio disconnect; added ones are removed.
  /** A local server row: connection state, address tooltip, and Connect/Disconnect/Remove. */
  function serverRow(x) {
    const remove = armed(
      x.custom ? 'Remove' : 'Disconnect',
      'Confirm',
      `local:remove:${x.id}`,
      `local:remove:${x.id}`,
      `${x.custom ? 'Remove' : 'Disconnect'} ${x.label}`,
    );
    return el(
      'li',
      { className: 'acct' },
      el(
        'div',
        { className: 'setting' },
        // An added server's address is in its name's tooltip, so every row stays one line.
        el(
          'span',
          { className: 'acct-name' },
          el(
            'span',
            {
              className: 'acct-label',
              'data-tip': x.baseUrl ?? null,
              tabIndex: x.baseUrl ? 0 : null,
              'aria-describedby': x.baseUrl ? `addr-${x.id}` : null,
            },
            x.label,
            x.baseUrl
              ? el('span', { className: 'sr-only', id: `addr-${x.id}`, textContent: x.baseUrl })
              : null,
          ),
          x.on
            ? el('span', {
                className: 'led on',
                role: 'img',
                'aria-label': 'Connected',
                'data-tip': 'Connected',
              })
            : null,
        ),
        el(
          'span',
          { className: 'row-btns' },
          x.on
            ? remove
            : x.custom
              ? el('span', { className: 'links' }, connect(x), remove)
              : connect(x),
        ),
      ),
      x.note ? el('p', { className: 'empty note', textContent: x.note }) : null,
    );
  }
  // Any other OpenAI-compatible server (llama.cpp, vLLM, oMLX…): a name, its address, a key if it needs one, and
  // whether its models can see images (most servers don't say). Saved once it answers; the sidecar says if it didn't.
  const ADD = 'local-add';
  /** The Add a server row: name, address, optional key and images toggle, saved once it answers. */
  function addServerRow() {
    const a = ui.add,
      open = ui.key === ADD;
    /** A text input bound to the add-form's property. */
    const field = (id, prop, label, o = {}) =>
      el(
        'span',
        { className: 'px field' },
        el('input', {
          id,
          value: a[prop],
          'aria-label': label,
          placeholder: o.placeholder ?? label,
          type: o.type ?? 'text',
          autocomplete: 'off',
          spellcheck: false,
          maxLength: o.max ?? 200,
          on: {
            input: (e) => {
              a[prop] = e.target.value;
            },
            keydown: (e) => {
              if (e.key === 'Enter') save();
              else if (e.key === 'Escape') {
                e.stopPropagation();
                closeKey();
              }
            },
          },
        }),
      );
    /** Validates name and address, then sends the new server to the sidecar. */
    const save = () => {
      const label = a.label.trim(),
        url = a.url.trim();
      if (!label) return $(`${ADD}-name`)?.focus() ?? $(`key-${ADD}`)?.focus();
      if (!url) return $(`${ADD}-url`)?.focus();
      ui.addSent = (state.localServers ?? []).length;
      send({ type: 'panel_local_add', label, baseUrl: url, key: a.key.trim(), images: a.images });
    };
    return el(
      'li',
      { className: `acct${open ? ' open' : ''}` },
      el(
        'div',
        { className: 'setting' },
        el(
          'span',
          {
            className: 'acct-label',
            'data-tip': 'llama.cpp, vLLM, oMLX or any OpenAI-compatible server.',
          },
          'Another server',
        ),
        el(
          'span',
          { className: 'row-btns' },
          link(open ? 'Cancel' : 'Add server', () => toggleKey(ADD), {
            k: `addkey:${ADD}`,
            aria: open ? 'Cancel adding a server' : 'Add a server',
          }),
        ),
      ),
      open
        ? el(
            'div',
            { className: 'addserver', 'data-anim': `key-${ADD}` },
            el(
              'div',
              { className: 'keyform' },
              field(`key-${ADD}`, 'label', 'Server name', { placeholder: 'Name', max: 40 }),
              field(`${ADD}-url`, 'url', 'Server address', {
                placeholder: 'http://127.0.0.1:8080',
                max: 500,
              }),
            ),
            el(
              'div',
              { className: 'keyform' },
              field(`${ADD}-key`, 'key', 'API key (optional)', { type: 'password', max: 1000 }),
              btn('Save', save, { k: `save:${ADD}` }),
            ),
            toggle(
              'Its models can see images',
              "Most servers don't say, so tell me.",
              a.images,
              () => {
                a.images = !a.images;
                render(`img:${ADD}`);
              },
              `img:${ADD}`,
            ),
          )
        : null,
    );
  }
  /** The Appearance page: Look and Size tabs. */
  function appearancePage() {
    const tabs = [
        ['look', 'Look'],
        ['size', 'Size'],
      ],
      t = pageTab('appearance', tabs);
    const head = el(
      'div',
      { className: 'mhead' },
      tabRow('Appearance', 'look-panel', tabs, t, (id) => {
        ui.tabs.appearance = id;
      }),
    );
    return [
      head,
      tabPanel(
        'look-panel',
        t,
        t === 'look'
          ? group(null, 'Each look has its own name and voice.', null, lookTiles())
          : group(
              null,
              'How big I am on your screen.',
              null,
              picks('Size', state.sizes, state.size, (x) => act(`size:${x}`), 'size', SIZE_TIPS),
            ),
      ),
    ];
  }
  // The looks as live tiles: each one's character, playing, at the size picked below. Kept between renders (a state update mustn't restart
  // them); hovering or focusing one makes it wave; picking it makes it cheer.
  const tiles = new Map();
  /** The looks as live tiles, kept between renders; hover waves, click cheers and picks. */
  function lookTiles() {
    const g =
      tiles.get('_group') ??
      el('div', { className: 'looks', role: 'radiogroup', 'aria-label': 'Look' });
    tiles.set('_group', g);
    g.replaceChildren(
      ...state.looks.map(([id, name]) => {
        let t = tiles.get(id);
        if (!t) {
          const cv = el('canvas', { 'aria-hidden': 'true' });
          const b = el(
            'button',
            { className: 'px looktile', type: 'button', role: 'radio', 'data-k': `look:${id}` },
            cv,
            el('span', { className: 'name', textContent: name }),
          );
          const r = liveJarvis(cv, 104, 76, { look: id, y: 0.55, form: state.size });
          t = { b, r, waved: 0 };
          /** Waves the tile Jarvis, at most once every few seconds. */
          const wave = () => {
            if (r && Date.now() - t.waved > 3500) {
              t.waved = Date.now();
              r.act('wave');
            }
          };
          b.addEventListener('pointerenter', wave);
          b.addEventListener('focus', () => b.matches(':focus-visible') && wave());
          b.addEventListener('click', () => {
            if (state.look !== id) {
              r?.act('hype');
              act(`look:${id}`);
            }
          });
          tiles.set(id, t);
          r?.appear('crt');
        }
        t.r?.setForm(state.size);
        const on = state.look === id;
        t.b.setAttribute('aria-checked', String(on));
        t.b.tabIndex = on ? 0 : -1;
        t.b.dataset.tip = on
          ? `I'm ${name} now.`
          : `Switch me to ${name}, with ${name}'s own voice.`;
        return t.b;
      }),
    );
    return g;
  }
  const TTS_NAMES = {
    fish: 'Fish Audio',
    gemini: 'Gemini',
    voicestudio: 'VoiceStudio',
    neutts: 'NeuTTS',
  };
  /** The Speaking page: voice mode, replies, provider, voices, models and the key. */
  /** Reply volume: scales the PCM of every spoken reply, whichever service is speaking. 0-100%. */
  function volumeRow() {
    const v = state.speechVolume ?? 100;
    // The number tracks the thumb live while dragging (input); the value commits on release (change).
    // Without the input handler the label only moved after the server round-trip, so it lagged the drag.
    const label = el('p', { className: 'sub', textContent: `Volume — ${v}%` });
    const range = el('input', {
      type: 'range',
      className: 'effort-range',
      min: 0,
      max: 100,
      step: 5,
      value: v,
      'data-k': 'speechvolume',
      'aria-label': 'Reply volume',
      on: {
        input: (e) => {
          label.textContent = `Volume — ${e.target.value}%`;
        },
        change: (e) => act(`speechvolume:${e.target.value}`),
      },
    });
    return el('div', { className: 'effort' }, label, range);
  }
  /**
   * Clone-a-voice control (Fish Audio): pick an audio sample and it uploads, clones, and reports back.
   *
   * The file is read to a base64 data URL in the browser and sent as a voiceclone message; the sidecar
   * does the cloning and pushes the outcome back (ui kind 'voiceclone'), which __panel turns into a note
   * and this row's status line. Shown on the Speaking page for every provider — cloning needs a Fish key.
   *
   * Returns: the row element.
   */
  function cloneVoiceRow() {
    const st = ui.cloneState;
    // While a clone runs or has finished, show the outcome instead of the picker: re-rendering
    // after a sample is chosen would otherwise hand back an empty file input ("No file selected"),
    // which reads as if the choice never took.
    if (st) {
      const done = st.state === 'trained' || st.state === 'failed';
      return el(
        'div',
        {},
        el('p', { className: 'sub', textContent: 'Clone a voice' }),
        el('p', {
          className: 'sub',
          textContent:
            st.state === 'cloning'
              ? 'Cloning your voice from the sample…'
              : st.state === 'trained'
                ? "Cloned — I'll speak my replies in that voice. Choose Fish Audio as the voice provider to hear it."
                : st.detail || 'The clone failed.',
        }),
        done
          ? link(st.state === 'trained' ? 'Clone another voice' : 'Try again', () => {
              ui.cloneState = null;
              render();
            })
          : null,
      );
    }
    const input = el('input', {
      type: 'file',
      accept: 'audio/*,.wav,.mp3,.m4a,.opus',
      'aria-label': 'Audio sample to clone a voice from',
      on: {
        change: () => {
          const file = input.files && input.files[0];
          if (!file) return;
          if (file.size > 25 * 1024 * 1024)
            return note('That sample is too large — keep it under 25 MB.', true);
          const reader = new FileReader();
          reader.onload = () => {
            const url = String(reader.result);
            ui.cloneState = { state: 'cloning' };
            render();
            send({
              type: 'voiceclone',
              files: [{ name: file.name, data: url.slice(url.indexOf(',') + 1) }],
              title: 'Jarvis voice',
            });
          };
          reader.onerror = () => {
            ui.cloneState = null;
            note('That audio sample could not be read.', true);
            render();
          };
          reader.readAsDataURL(file);
        },
      },
    });
    return el(
      'div',
      {},
      el('p', { className: 'sub', textContent: 'Clone a voice' }),
      el('p', {
        className: 'sub',
        textContent:
          'Upload a clear 10–60 second sample of the voice you want me to speak in. I clone it with Fish Audio and use it for spoken replies. Needs a Fish Audio key.',
      }),
      input,
    );
  }

  // The one voice list across all three sources: pick any voice and Jarvis switches to that
  // provider and speaks with it. Fish offers the cloned voice (or the look's), Gemini its 30
  // presets, and VoiceStudio the voices saved in that app plus its engine default.
  function unifiedVoiceRow() {
    const tts = TTS_NAMES[state.tts] ? state.tts : 'fish',
      groups = [
        [
          'Fish Audio',
          [['voicepick:fish', state.fishClonedVoice ? 'Your cloned voice' : "The look's voice"]],
        ],
      ];
    const gemini = (state.geminiVoices ?? []).map((g) => [
      `voicepick:gemini:${g.id}`,
      `${g.id} · ${g.style}`,
    ]);
    if (gemini.length) groups.push(['Gemini', gemini]);
    const studio = [['voicepick:voicestudio:default', 'Engine default']];
    for (const v of state.studio?.voices ?? [])
      studio.push([`voicepick:voicestudio:${v.id}`, v.name ?? v.id]);
    groups.push(['VoiceStudio', studio]);
    groups.push(['NeuTTS', [['voicepick:neutts', 'NeuTTS (this computer)']]]);
    let current = '';
    if (tts === 'fish') current = 'voicepick:fish';
    else if (tts === 'gemini') current = `voicepick:gemini:${state.geminiVoice}`;
    else if (tts === 'voicestudio')
      current = state.studio?.voice
        ? `voicepick:voicestudio:${state.studio.voice}`
        : 'voicepick:voicestudio:default';
    else if (tts === 'neutts') current = 'voicepick:neutts';
    return el(
      'div',
      { className: 'reveal', 'data-anim': 'voicepick' },
      el('p', {
        className: 'sub',
        textContent: `Voice for ${hermesProfileName() || state.name}`,
      }),
      el(
        'span',
        { className: 'px field select' },
        el(
          'select',
          {
            'aria-label': 'Choose a voice',
            'data-k': 'voicepick',
            on: {
              change: (e) => {
                const value = e.target.value,
                  prov = value.split(':')[1];
                if (prov !== 'voicestudio' && prov !== 'neutts' && !state[`${prov}Key`]) {
                  ui.key = prov;
                  note(`Add a ${TTS_NAMES[prov]} key to use that voice.`);
                }
                act(value);
              },
            },
          },
          groups.map(([label, options]) =>
            el(
              'optgroup',
              { label },
              options.map(([val, text]) =>
                el('option', { value: val, textContent: text, selected: val === current }),
              ),
            ),
          ),
        ),
      ),
    );
  }

  function speakingPage() {
    // The service that speaks, each with its own key: Fish Audio's voice is the look's and it has models to pick
    // from; Gemini has a list of voices and two models; VoiceStudio runs on this computer and needs no key.
    const tts = TTS_NAMES[state.tts] ? state.tts : 'fish',
      T = TTS_NAMES[tts],
      local = tts === 'voicestudio' || tts === 'neutts',
      hasKey = local || !!state[`${tts}Key`];
    // Gemini can speak with the key the AI already has (the Model page), until the voice gets one of its own.
    const shared = tts === 'gemini' && hasKey && !!state.geminiShared;
    return [
      group(
        'Voice mode',
        'How I talk with you.',
        null,
        picks(
          'Voice mode',
          [
            ['classic', 'Classic'],
            ['live', 'Live'],
          ],
          state.voiceMode ?? 'classic',
          (x) => act(`voicemode_${x}`),
          'voicemode',
          {
            classic: 'I listen, think, then speak, one sentence at a time.',
            live: 'A hands-free Gemini Live call: talk over me any time.',
          },
        ),
      ),
      group(
        'Spoken replies',
        'Hear me as well as read me.',
        null,
        picks(
          'Replies',
          [
            ['text', 'Text only'],
            ['voice', 'Voice and text'],
          ],
          state.replies,
          (x) => {
            if (x === 'voice' && !hasKey) {
              ui.key = tts;
              render(`key-${tts}`);
              note(`Add a ${T} key to hear me talk.`);
              return;
            }
            act(`replies:${x}`);
          },
          'replies',
          {
            text: 'I answer in writing only.',
            voice: `I say my answers out loud too, in the voice below${hasKey ? '' : `. Needs a ${T} key`}.`,
          },
        ),
        unifiedVoiceRow(),
        volumeRow(),
        cloneVoiceRow(),
        tts === 'voicestudio'
          ? el(
              'div',
              { className: 'reveal', 'data-anim': 'studio-speak' },
              el('p', { className: 'sub', textContent: 'How much it speaks' }),
              picks(
                'How much it speaks',
                [
                  ['short', 'Short'],
                  ['medium', 'Medium'],
                  ['full', 'Everything'],
                ],
                state.voice?.studioSpeak ?? 'short',
                (x) => act(`studiospeak_${x}`),
                'studiospeak',
              ),
              el('p', {
                className: 'why wrap',
                textContent: 'VoiceStudio is slow. The full answer always shows as text.',
              }),
            )
          : null,
        tts === 'gemini' && hasKey && state.geminiModels?.length
          ? el(
              'div',
              { className: 'reveal', 'data-anim': 'gemini-model' },
              el('p', { className: 'sub', textContent: 'Voice model' }),
              picks(
                'Voice model',
                state.geminiModels.map((c) => [c.id, c.name]),
                state.geminiModel,
                (x) => act(`geminimodel:${x}`),
                'geminimodel',
                Object.fromEntries(
                  state.geminiModels.map((c) => [
                    c.id,
                    `${GEMINI_WHY_LONG[c.id] ?? ''} ${geminiPrice(c)}`.trim(),
                  ]),
                ),
              ),
              el('p', { className: 'why', textContent: GEMINI_WHY[state.geminiModel] ?? '' }),
            )
          : null,
        tts === 'fish' && state.replies === 'voice' && state.fishModels?.length
          ? el(
              'div',
              { className: 'reveal', 'data-anim': 'fish-model' },
              el('p', { className: 'sub', textContent: 'Voice model' }),
              picks(
                'Voice model',
                state.fishModels.map((c) => [c.id, c.name]),
                state.fishModel,
                (x) => act(`fishmodel:${x}`),
                'fishmodel',
                Object.fromEntries(
                  state.fishModels.map((c) => [c.id, `${WHY_LONG[c.id] ?? ''} ${price(c)}`.trim()]),
                ),
              ),
              el('p', {
                className: `why${state.fishFree ? ' late' : ''}`,
                textContent: state.fishFree
                  ? "No credit left, so it's on Fish's free tier"
                  : (WHY[state.fishModel] ?? ''),
              }),
            )
          : null,
        local
          ? null
          : el(
              'div',
              { className: 'setting' },
              el(
                'span',
                {},
                `${T} key`,
                el('small', {
                  textContent: shared
                    ? 'Shared with the Model page'
                    : hasKey
                      ? `Saved in ${where()}`
                      : 'Needed for spoken replies',
                }),
              ),
              el(
                'span',
                { className: 'row-btns' },
                link(
                  ui.key === tts ? 'Cancel' : shared ? 'Use another' : hasKey ? 'Change' : 'Add',
                  () => toggleKey(tts),
                  { k: `addkey:${tts}`, aria: hasKey ? `Change the ${T} key` : `Add a ${T} key` },
                ),
                hasKey && !shared && ui.key !== tts
                  ? armed(
                      'Remove',
                      'Confirm',
                      `${tts}key-remove`,
                      `${tts}key_remove`,
                      `Remove the ${T} key`,
                    )
                  : null,
              ),
            ),
        local ? null : keyForm(tts, T, (key) => send({ type: `panel_${tts}key`, key })),
      ),
    ];
  }
  // Which mic I listen on (from #59, by overspend1): automatic (the system's default, or on a Mac the built-in mic while
  // that's a Bluetooth headset, which would drop to call-quality sound), or one picked here, kept while it's unplugged.
  /** The microphone select: automatic or one picked, kept while unplugged. */
  function micPicker(v) {
    if (!v.mics?.length) return null;
    const gone = v.mic && !v.mics.some((m) => m.id === v.mic);
    return el(
      'div',
      { className: 'reveal', 'data-anim': 'mic' },
      el('p', { className: 'sub', textContent: 'Microphone' }),
      el(
        'span',
        { className: 'px field select' },
        el(
          'select',
          {
            'aria-label': 'Microphone',
            'data-k': 'mic',
            on: { change: (e) => act(`mic:${e.target.value}`) },
          },
          el('option', {
            value: '',
            textContent: v.micAuto ? `Automatic (${v.micAuto})` : 'Automatic',
            selected: !v.mic,
          }),
          v.mics.map((m) =>
            el('option', { value: m.id, textContent: m.name, selected: m.id === v.mic }),
          ),
          gone
            ? el('option', {
                value: v.mic,
                textContent: 'Picked mic (unplugged, using automatic)',
                selected: true,
              })
            : null,
        ),
      ),
    );
  }
  // The language I listen for (macOS). 'auto' follows the Mac's own languages; a locale id names one. langOnline: true when
  // Apple's servers recognise it (the audio leaves this Mac); null when unknown, which is what Arabic and Hebrew do today.
  const SPEAK_LANGS = [
    ['auto', "Automatic (my Mac's languages)"],
    ['en-US', 'English'],
    ['ar-SA', 'العربية · Arabic'],
    ['he-IL', 'עברית · Hebrew'],
    ['es-ES', 'Español · Spanish'],
    ['fr-FR', 'Français · French'],
    ['de-DE', 'Deutsch · German'],
    ['it-IT', 'Italiano · Italian'],
    ['pt-BR', 'Português · Portuguese'],
    ['ja-JP', '日本語 · Japanese'],
    ['ko-KR', '한국어 · Korean'],
    ['zh-CN', '中文 · Chinese'],
    ['hi-IN', 'हिन्दी · Hindi'],
  ];
  const SPEAK_ONLINE =
    "This language goes to Apple's servers. Add it under Dictation in System Settings to keep it on this Mac.";
  // The Speak in select, shown on a Mac while voice control is on, with the online hint under it when it applies.
  /** The Speak in language select (Mac), with the online hint when it applies. */
  function speakPicker(v) {
    const lang = v.lang ?? 'auto';
    const online =
      v.langOnline === true || (['ar-SA', 'he-IL'].includes(lang) && v.langOnline == null);
    return el(
      'div',
      { className: 'reveal', 'data-anim': 'speakin' },
      el('p', { className: 'sub', textContent: 'Speak in' }),
      el('p', { className: 'why wrap', textContent: 'The language you talk to me in.' }),
      el(
        'span',
        { className: 'px field select' },
        el(
          'select',
          {
            'aria-label': 'Language I speak',
            'data-k': 'speechlang',
            on: { change: (e) => act(`speechlang:${e.target.value}`) },
          },
          SPEAK_LANGS.map(([code, label]) =>
            el('option', { value: code, textContent: label, dir: 'auto', selected: code === lang }),
          ),
        ),
      ),
      online ? el('p', { className: 'why wrap', role: 'status', textContent: SPEAK_ONLINE }) : null,
    );
  }
  // Wayland: the commands to bind to keys in the desktop's settings (no app may hold its own shortcuts there).
  // A command shows only after copying it failed, so it can be copied by hand.
  const BIND_ROWS = [
    ['talk', 'Talk to me'],
    ['summon', 'Show or hide me'],
    ['ask', 'Ask me'],
    ['list', 'Your list'],
    ['panel', 'This panel'],
  ];
  // Talking to me, and when the mic opens without a key.
  /** The Listening page: Talking and Hands-free tabs. */
  function listeningPage() {
    const v = state.voice;
    if (!v) return [group('Listening', 'Voice input isn’t available on this computer.', null)];
    /** The hint says so when voice control is off. */
    const needs = (hint) => (v.on ? hint : 'Needs Voice control on');
    const tabs = [
        ['talking', 'Talking'],
        ['handsfree', 'Hands-free'],
      ],
      t = pageTab('listening', tabs);
    const head = el(
      'div',
      { className: 'mhead' },
      tabRow('Listening', 'listen-panel', tabs, t, (id) => {
        ui.tabs.listening = id;
      }),
    );
    return [
      head,
      tabPanel(
        'listen-panel',
        t,
        t === 'talking'
          ? group(
              null,
              'Speak instead of typing.',
              null,
              toggle(
                'Voice control',
                v.download
                  ? v.download.status === 'downloading'
                    ? `Downloading the voice model… ${v.download.pct}%`
                    : v.download.status === 'error'
                      ? 'The download failed'
                      : `Needs a ${v.download.size} download`
                  : v.keys
                    ? `Hold ${v.keys} to talk`
                    : 'Press your talk shortcut to talk',
                v.on,
                () => act('voice'),
                'voice',
              ),
              v.download && v.download.status !== 'downloading'
                ? el(
                    'div',
                    { className: 'links' },
                    link(
                      v.download.status === 'error'
                        ? 'Retry the download'
                        : `Download (${v.download.size})`,
                      () => act('voicedl'),
                      { k: 'voicedl' },
                    ),
                  )
                : null,
              micPicker(v),
              v.mac
                ? toggle(
                    'Mute Mac while talking',
                    'Other sounds go quiet while you talk',
                    v.mute,
                    () => act('mutetalk'),
                    'mutetalk',
                  )
                : null,
              v.mac && v.on ? speakPicker(v) : null,
            )
          : group(
              null,
              'When the mic opens without a key.',
              null,
              toggle(
                'Auto-listen',
                needs(
                  v.listenEvery
                    ? 'Mic opens after every spoken reply.'
                    : 'Mic opens when I ask you something.',
                ),
                v.autoListen,
                () => act('autolisten'),
                'autolisten',
              ),
              v.autoListen && v.listenChoices
                ? el(
                    'div',
                    { className: 'reveal', 'data-anim': 'listen-more' },
                    toggle(
                      'After every reply',
                      needs('Not just questions, so you can keep talking.'),
                      v.listenEvery,
                      () => act('listenevery'),
                      'listenevery',
                    ),
                    el('p', { className: 'sub', textContent: 'Mic waits for you' }),
                    picks(
                      'Mic waits for you',
                      v.listenChoices.map((s) => [String(s), `${s} s`]),
                      String(v.listenSecs),
                      (x) => act(`listensecs:${x}`),
                      'listensecs',
                    ),
                  )
                : null,
              toggle(
                'Listen after reminders',
                needs('Mic opens after a reminder, so you can say “snooze 10 minutes”.'),
                v.snoozeListen,
                () => act('snoozelisten'),
                'snoozelisten',
              ),
              v.wake
                ? toggle(
                    'Wake word',
                    needs(`Say “Hey ${v.wakeName || 'Jarvis'}” to talk. Mic stays on.`),
                    v.wakeWord,
                    () => act('wakeword'),
                    'wakeword',
                  )
                : null,
              v.wake
                ? el(
                    'div',
                    { className: 'setting' },
                    el(
                      'span',
                      {},
                      'Wake word name',
                      el('small', { textContent: `Hey ${v.wakeName || 'Jarvis'}` }),
                    ),
                    link('Change', () => act('wakename'), {
                      k: 'wakename',
                      aria: 'Change the wake word name',
                    }),
                  )
                : null,
            ),
      ),
    ];
  }
  // The keys that work from anywhere. On Wayland no app may hold its own, so it lists the commands to bind instead.
  const SHORTCUT_LABELS = {
    summon: 'Show or hide me',
    snap: 'Ask about an area',
    list: 'Your list',
  };
  /** The Shortcuts page: talk, highlight and type-to-ask keys, plus rebindable ones. */
  function shortcutsPage() {
    const b = state.bind,
      sc = state.shortcuts,
      w = state.writeKeys;
    if (b) {
      return [
        group(
          'Shortcuts',
          'Add these as custom shortcuts in your keyboard settings, with any keys you like.',
          null,
          BIND_ROWS.filter(([k]) => b[k]).map(([k, label]) =>
            el(
              'div',
              { className: 'setting' },
              el(
                'span',
                {},
                label,
                ui.bindShown.has(k) ? el('small', { className: 'cmd', textContent: b[k] }) : null,
              ),
              link('Copy', () => send({ type: 'copy_bind', which: k }), {
                k: `bind-${k}`,
                aria: `Copy the command for ${label.toLowerCase()}`,
              }),
            ),
          ),
        ),
      ];
    }
    if (!sc)
      return [
        group('Shortcuts', 'This computer doesn’t allow shortcuts that work from anywhere.', null),
      ];
    return [
      sc.talk
        ? group(
            'Talk',
            'Hold two keys to talk. Tap them to talk hands-free.',
            null,
            picks(
              'Talk keys',
              sc.talk.pairs,
              sc.talk.value,
              (x) => act(`talk:${x}`),
              'talk',
              Object.fromEntries(
                sc.talk.pairs.map(([id, keys]) => [
                  id,
                  `Hold ${keys} to talk. If they’re your typing keys, the two swap.`,
                ]),
              ),
            ),
          )
        : null,
      sc.highlight
        ? group(
            'Highlight',
            'Hold two keys and move the cursor round something to show me.',
            null,
            el(
              'div',
              { className: 'setting' },
              el(
                'span',
                {},
                sc.highlight.words ?? 'Off',
                el('small', { className: 'wrap', textContent: sc.highlight.note }),
              ),
            ),
          )
        : null,
      w
        ? group(
            'Type to me',
            'Tap two keys together to open a text box by the cursor.',
            null,
            picks(
              'Type-to-ask keys',
              [...w.pairs, ['off', 'Off']],
              w.value,
              (x) => act(`write:${x}`),
              'write',
              Object.fromEntries([
                ...w.pairs.map(([id, keys]) => [
                  id,
                  `Tap ${keys} together, anywhere, to type to me.`,
                ]),
                [
                  'off',
                  'No tap opens the text box, so the keys stay free for other apps. The Ask button on Home still opens it.',
                ],
              ]),
            ),
          )
        : null,
      group(
        'Other keys',
        'Press Change, then the new keys. Esc cancels.',
        null,
        sc.keys.map(({ id, words }) => {
          const rec = ui.rec === id,
            label = SHORTCUT_LABELS[id] ?? id;
          return el(
            'div',
            { className: `setting${rec ? ' recording' : ''}` },
            el(
              'span',
              {},
              label,
              el('small', {
                textContent: rec ? 'Press the new keys…' : words,
                'aria-live': rec ? 'polite' : null,
              }),
            ),
            link(
              rec ? 'Cancel' : 'Change',
              () => {
                ui.rec = rec ? null : id;
                render(`rec-${id}`);
              },
              {
                k: `rec-${id}`,
                aria: rec
                  ? `Stop changing the keys for ${label.toLowerCase()}`
                  : `Change the keys for ${label.toLowerCase()}`,
              },
            ),
          );
        }),
      ),
    ];
  }
  function generalPage() {
    return [
      group(
        'General',
        'What I may do, and when I start.',
        null,
        toggle('Sound effects', null, state.sound, () => act('sound'), 'sound'),
        state.notch != null
          ? group(
              'Where I appear',
              'Beside your cursor, or from the top of the screen.',
              null,
              picks(
                'Where I appear',
                [
                  ['off', 'Beside the cursor'],
                  ['drop', 'Capsule'],
                  ...(state.notchReal ? [['spread', 'Notch']] : []),
                ],
                state.notch,
                (x) => act(`notch_${x}`),
                'notch',
                {
                  off: 'Everything beside your cursor, as usual.',
                  spread: 'Everything in the notch, widening sideways.',
                  drop: state.notchReal
                    ? 'Everything in a capsule that drops from the notch.'
                    : 'Everything in a capsule at the top of the screen.',
                },
              ),
            )
          : null,
        state.gameMode != null
          ? toggle(
              'Game mode',
              'In a fullscreen game, I move to a panel at the edge of the screen.',
              state.gameMode,
              () => act('gamemode'),
              'gamemode',
            )
          : null,
        toggle(
          'Allow file edits and commands',
          'Change files and run commands',
          state.actions,
          () => act('actions'),
          'actions',
        ),
        state.actions
          ? toggle(
              'Skip Allow prompts',
              'Go ahead without asking first. Blocked steps stay blocked.',
              state.skipAllow,
              () => act('skipallow'),
              'skipallow',
            )
          : null,
        state.learnSkills != null
          ? toggle(
              'Learn skills',
              'After a long task that worked, I keep the how-to for next time.',
              state.learnSkills,
              () => act('learnskills'),
              'learnskills',
            )
          : null,
        state.login
          ? toggle('Open at login', null, state.login.on, () => act('login'), 'login')
          : null,
        state.sync
          ? el(
              'div',
              { className: 'setting' },
              el(
                'span',
                {},
                'Sync memory',
                el('small', {
                  title: state.sync.dir,
                  textContent: !state.sync.dir
                    ? 'Share reminders and memory with your other computer'
                    : state.sync.error
                      ? `Not syncing: ${state.sync.error}`
                      : `Via ${state.sync.dir.split(/[\\/]/).filter(Boolean).pop()}${state.sync.at ? ` · ${new Date(state.sync.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}`,
                }),
              ),
              state.sync.dir
                ? [
                    state.sync.paused
                      ? link('Sync anyway', () => act('syncallow'), {
                          k: 'syncallow',
                          danger: true,
                          aria: 'Sync anyway, removing those items on every computer',
                        })
                      : null,
                    link('Stop', () => act('syncstop'), {
                      k: 'syncstop',
                      aria: 'Stop syncing memory',
                    }),
                  ]
                : link('Set up', () => act('syncsetup'), {
                    k: 'syncsetup',
                    aria: 'Set up memory sync',
                  }),
            )
          : null,
      ),
      // Help (it was on the About page): the setup guide, the logs and a diagnostics file to send.
      group(
        'Help',
        null,
        null,
        el(
          'div',
          { className: 'links' },
          link('Setup guide', () => act('setup', true), { k: 'setup' }),
          link('Show logs', () => act('logs'), { k: 'logs' }),
          link('Save diagnostics', () => act('diagnostics'), {
            k: 'diagnostics',
            aria: 'Save a diagnostics file to send when something goes wrong',
          }),
          // Only once there is one: the latest error anyone saw, in full, for pasting into a report.
          state.problem ? link('Copy last error', copyProblem, { k: 'copy-problem' }) : null,
        ),
      ),
    ];
  }
  // ---------------------------------------------------------------- What's new
  // One change per row, from whatsnew.json (written with each commit): this update's first, lit, then the rest.
  // This update: everything since the version they updated from (whatsNewFrom), else this version's own.
  let news = null;
  fetch('whatsnew.json')
    .then((r) => r.json())
    .then((d) => {
      news = Array.isArray(d?.updates) ? d.updates : [];
    })
    .catch(() => {
      news = [];
    })
    .finally(() => {
      if (state && tab === 'whatsnew') render();
    });
  const KIND = { new: 'New', improved: 'Improved', fixed: 'Fixed', removed: 'Removed' };
  /** True when version a is newer than b (numeric, up to three parts). */
  const later = (a, b) => {
    const pa = String(a).split('.').map(Number),
      pb = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++)
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    return false;
  };
  /** The What's new page: this update's changes lit first, then the rest. */
  function whatsNewPage() {
    if (!news) return [];
    const from = state.whatsNewFrom,
      now = state.version;
    /** True when the update is part of this one (since whatsNewFrom, else this version). */
    const fresh = (u) =>
      u.version == null ||
      (from ? later(u.version, from) && !later(u.version, now) : u.version === now);
    const all = news.flatMap((u) =>
      (u.items ?? []).map((it) => ({ ...it, version: u.version, date: u.date, fresh: fresh(u) })),
    );
    all.sort((a, b) => b.fresh - a.fresh);
    const lit = all.filter((r) => r.fresh).length;
    /** A date string as a local '7 Nov 2026' label. */
    const day = (d) =>
      new Date(`${d}T12:00:00`).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      });
    const { box, nav } = paged(
      'whatsnew',
      all,
      (r) =>
        el(
          'li',
          { className: `item wn${r.fresh ? ' fresh' : ''}` },
          el(
            'div',
            { className: 'wn-top' },
            el('span', { className: 'wn-title', textContent: r.title }),
            el('span', { className: `wn-kind k-${r.kind}`, textContent: KIND[r.kind] ?? r.kind }),
          ),
          el('span', {
            className: 'wn-date',
            textContent: `${day(r.date)} · ${r.version ? `v${r.version}` : 'Not out yet'}`,
          }),
          el('p', { className: 'wn-text', textContent: r.text }),
          r.fresh ? el('span', { className: 'sr-only', textContent: 'In this update.' }) : null,
        ),
      { label: "What's new", empty: 'Nothing here yet.' },
    );
    return [
      el(
        'div',
        { className: 'group paged' },
        el(
          'div',
          { className: 'ghead' },
          el('h2', {}, "What's new", el('span', { className: 'n', textContent: `v${now}` })),
          el('p', {
            textContent: lit
              ? `The lit ${lit === 1 ? 'one is' : `${lit} are`} what's new in this update.`
              : 'Everything I changed lately, newest first.',
          }),
        ),
        box,
      ),
      foot(null, nav),
    ];
  }

  // ---------------------------------------------------------------- render
  const PANES = {
    home,
    memory,
    abilities: abilitiesPage,
    model: modelPage,
    appearance: appearancePage,
    speaking: speakingPage,
    listening: listeningPage,
    shortcuts: shortcutsPage,
    settings: generalPage,
    sessions: () => window.AgentsConsole?.page() ?? [],
    chat: () => window.AgentsConsole?.chatPage() ?? [],
    whatsnew: whatsNewPage,
  };
  // focusKey: what to focus after (a data-k, or an element id); otherwise whatever had focus keeps it.
  /** Draws the current tab into the pane, keeping focus, scroll and open blocks; animates on open. */
  function render(focusKey, animate = false) {
    if (!state) return;
    const active = document.activeElement;
    // Never rebuild under someone typing a key: catch up when they leave the field.
    if (!focusKey && !animate && active?.tagName === 'INPUT' && active.closest('.pane')) {
      deferred = true;
      return;
    }
    deferred = false;
    const keep =
      focusKey ?? active?.dataset?.k ?? (active?.id?.startsWith('key-') ? active.id : null);
    hideTip();
    const scroll = $('pane-' + tab).closest('.body').scrollTop;
    head();
    const pane = $(`pane-${tab}`);
    const same = render.tab === tab;
    render.tab = tab;
    const before = new Set(
      [...pane.querySelectorAll('[data-anim]')].filter(shown).map((n) => n.dataset.anim),
    );
    // A page with a list fits it to the room left and pages it; any other page scrolls.
    /** Replaces the pane's children with the page's elements. */
    const draw = () => {
      pane.replaceChildren(...PANES[tab]().flat().filter(Boolean));
      pane.classList.toggle('paged', !!pane.querySelector('.pagebox'));
      keepGone();
    };
    draw();
    // Lists show as many rows as fit: drawn once to measure, again if a different number fits.
    if (fit()) draw();
    pane.closest('.body').scrollTop = scroll;
    if (same && !animate)
      for (const n of pane.querySelectorAll('[data-anim]'))
        if (shown(n) && !before.has(n.dataset.anim)) grow(n, true);
    // Rows fill in one after another (a page's worth; the rest come with the last), only when it opens or
    // the tab changes, never on the updates that arrive while it's open.
    pane.classList.toggle('enter', animate);
    if (animate) {
      let i = 0;
      for (const n of pane.children) {
        n.style.setProperty('--i', Math.min(i++, 10));
        for (const li of n.querySelectorAll('.list > li'))
          li.style.setProperty('--i', Math.min(i++, 10));
      }
      clearTimeout(render.t);
      render.t = setTimeout(() => pane.classList.remove('enter'), 600);
    }
    if (keep)
      (
        document.querySelector(`.pane [data-k="${CSS.escape(keep)}"]`) ??
        document.getElementById(keep)
      )?.focus();
  }
  document.addEventListener('focusout', (e) => {
    if (deferred && e.target.tagName === 'INPUT') setTimeout(() => deferred && render(), 0);
  });
  // The window changes size with the screen it opens on: as many rows as fit there.
  let resizeTimer = 0;
  addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => state && render(), 120);
  });

  // copy: the app has the full error behind this line; Copy details puts it on the clipboard (and the note stays
  // up longer, to leave time to press it).
  /** Asks the app to copy the last error's full details. */
  const copyProblem = () => send({ type: 'copy_problem', from: 'panel' });
  let noteTimer = 0;
  /** Shows the note strip, auto-hiding sooner for plain notes than for errors. */
  function note(text, bad = false, copy = false) {
    const n = $('note');
    n.replaceChildren(
      el('span', { textContent: text, title: text }),
      ...(copy ? [link('Copy details', copyProblem, { k: 'note-copy' })] : []),
    );
    n.removeAttribute('title');
    n.className = `note${bad ? ' bad' : ''}`;
    n.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(
      () => {
        n.hidden = true;
      },
      copy ? 20000 : bad ? 9000 : 5000,
    );
  }

  // ---------------------------------------------------------------- sidebar and keys
  const TABS = Object.keys(PANES);
  /** The sidebar button for a tab. */
  const navi = (t) => $(`nav-${t}`);
  /** Switches the sidebar to a page (mapping retired names), redrawing when it changed. */
  function show(name, focus = false) {
    // Pages that became Abilities tabs (and Memory's old Skills tab) open that tab.
    if (ABILITY_TABS.some(([id]) => id === name)) {
      ui.tabs.abilities = name;
      name = 'abilities';
    }
    // Retired page names still arrive (sidecar state, ?tab= URLs): map them to the new page.
    const RENAMED_TABS = { agents: 'sessions', general: 'settings' };
    if (!PANES[name]) name = RENAMED_TABS[name] ?? 'home';
    const changed = name !== tab;
    if (!changed && !focus) return;
    tab = name;
    disarm();
    ui.key = null;
    ui.rec = null;
    for (const t of TABS) {
      if (t === name) navi(t).setAttribute('aria-current', 'page');
      else navi(t).removeAttribute('aria-current');
      $(`pane-${t}`).hidden = t !== name;
    }
    $('pane-' + name).closest('.body').scrollTop = 0;
    render(null, changed);
    const t = navi(name);
    if (changed) {
      t.classList.remove('ping');
      void t.offsetWidth;
      t.classList.add('ping');
    }
    if (focus) t.focus();
  }
  document
    .querySelector('.side')
    .addEventListener('animationend', (e) => e.target.classList.remove('ping'));
  for (const t of TABS) navi(t).addEventListener('click', () => show(t));
  // The agent console asks for the Chat tab when a session is picked in the Sessions list.
  window.__jarvisTab = show;
  // Up and down walk the sidebar (Home and End jump to its ends); Tab goes on into the page.
  document.querySelector('.side').addEventListener('keydown', (e) => {
    const i = TABS.indexOf(e.target.dataset?.page);
    if (i < 0) return;
    const n = TABS.length;
    const j =
      e.key === 'ArrowDown'
        ? (i + 1) % n
        : e.key === 'ArrowUp'
          ? (i + n - 1) % n
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? n - 1
              : -1;
    if (j >= 0) {
      e.preventDefault();
      show(TABS[j], true);
    }
  });
  // Changing a shortcut on the Shortcuts page: the next key with Control, Option (Alt) or Command (Win) is the new one.
  const KEY_CODE =
    /^(Key[A-Z]|Digit\d|F\d{1,2}|Space|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash)$/;
  document.addEventListener(
    'keydown',
    (e) => {
      const which = ui.rec;
      if (!which) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') {
        ui.rec = null;
        render(`rec-${which}`);
        return;
      }
      if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key) || !KEY_CODE.test(e.code)) return;
      const mods = [
        e.ctrlKey && 'Control',
        e.altKey && 'Alt',
        e.shiftKey && 'Shift',
        e.metaKey && 'Command',
      ].filter(Boolean);
      if (!mods.some((x) => x !== 'Shift')) {
        note(
          state.os === 'mac' ? 'Hold Control, Option or Command too.' : 'Hold Ctrl or Alt too.',
          true,
        );
        return;
      }
      ui.rec = null;
      act(`shortcut:${which}:${[...mods, e.code].join('+')}`);
      render(`rec-${which}`);
    },
    true,
  );
  // Radio groups: arrows move the choice, like the setup guide's.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && tipFor) {
      e.preventDefault();
      hideTip();
      return;
    }
    if (e.key === 'Escape' && !e.defaultPrevented) {
      const was = ui.arm;
      if (ui.key) closeKey();
      else if (disarm()) render(was ?? undefined);
      else hide();
      return;
    }
    const tl = e.target.closest?.('[role="tablist"]');
    if (tl && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      const all = [...tl.querySelectorAll('[role="tab"]')],
        i = all.indexOf(e.target);
      all[(i + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]?.click();
      return;
    }
    const g = e.target.closest?.('[role="radiogroup"]');
    if (!g || !['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const all = [...g.querySelectorAll('[role="radio"]')],
      i = all.indexOf(e.target);
    const next =
      all[
        (i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length
      ];
    next?.click();
    // Focus follows the choice (the group may be redrawn when the new state arrives).
    const k = next?.dataset.k;
    if (k) {
      next.focus();
      setTimeout(() => document.querySelector(`[data-k="${CSS.escape(k)}"]`)?.focus(), 200);
    }
  });
  // The recent list's "2m ago" stays true while it's open.
  setInterval(() => {
    if (tab === 'home' && !document.hidden) render();
  }, 30000);

  // Switching on and off. main.rs calls these as it shows the window and before it hides it. One listener, and it
  // only acts on the animation that's playing now: a close cut short (the window hides on the last frame, which
  // pauses it) must never finish later and blank the panel it just reopened.
  const body = $('frame');
  body.addEventListener('animationend', (e) => {
    if (e.target !== body) return;
    if (e.animationName === 'crt-on' && body.classList.contains('opening'))
      body.classList.remove('opening');
    else if (e.animationName === 'crt-off' && body.classList.contains('shutting')) {
      body.classList.remove('shutting');
      body.classList.add('shut');
    }
  });
  /** Called by main.rs as the window shows: plays the switch-on and reveals the page. */
  window.__panelOpen = (fromBottom = false) => {
    body.classList.remove('shut', 'shutting', 'opening');
    // Jarvis switches on with the panel, and waves if it's been a while.
    if (avatar) {
      avatar.kit.vanish(null, true);
      setTimeout(
        () => {
          avatar.appear();
          if (Date.now() - seen.opened > 10 * 60e3) setTimeout(() => avatar.act('wave'), 500);
          seen.opened = Date.now();
        },
        REDUCED.matches ? 0 : 120,
      );
    }
    body.classList.toggle('from-bottom', !!fromBottom);
    if (REDUCED.matches) return render(null, false);
    void body.offsetWidth;
    body.classList.add('opening');
    render(null, true);
  };
  /** Called by main.rs before the window hides: plays the switch-off and resets armed states. */
  window.__panelShut = () => {
    disarm();
    ui.key = null;
    unarmQuit();
    body.classList.remove('opening');
    if (REDUCED.matches) {
      body.classList.add('shut');
      return;
    }
    body.classList.add('shutting');
  };
  // A click anywhere else puts an armed Confirm back.
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!e.target.closest?.('#head-quit')) unarmQuit();
      if (ui.arm && !e.target.closest?.('.arm[aria-pressed="true"], .ibtn[aria-pressed="true"]')) {
        const text = document.querySelector('.pane .arm[aria-pressed="true"]');
        disarm();
        calmIcons();
        if (text) render(); // a tick or X goes back in place, so it can ease back
      }
    },
    true,
  );

  /** Handles a message from the app: state, note, second-brain check, or copy results. */
  window.__panel = (m) => {
    if (m.kind === 'state') {
      const first = !state;
      state = m.state;
      if (ui.arm && !document.querySelector(`[data-k="${CSS.escape(ui.arm)}"]`)) ui.arm = null;
      render(null, first);
      if (m.state.tab) show(m.state.tab, true); // opened for a reason (asked with nothing signed in: the Model page)
    } else if (m.kind === 'note') note(m.text, m.bad, m.copy);
    else if (m.kind === 'hermemem' && m.seq === ui.hmemSeq) {
      ui.hmem = m.error
        ? { profile: m.profile, error: m.error }
        : { profile: m.profile, text: m.text ?? '' };
      render();
    } else if (m.kind === 'abilities' && m.seq === ui.abSeq) {
      const held = ui.ab[m.view];
      if (held) {
        ui.ab = {
          ...ui.ab,
          [m.view]: m.error
            ? { profile: m.profile ?? held.profile, error: m.error }
            : { profile: m.profile ?? held.profile, ...m },
        };
        render();
      }
    } else if (cronHandles(m))
      cronOnMessage(m); // the Routines tab's own gateway traffic
    else if (mcpHandles(m))
      mcpOnMessage(m); // the Connections tab's MCP traffic
    else if (skillsHandles(m))
      skillsOnMessage(m); // the Skills tab's gateway traffic
    else if (envHandles(m))
      envOnMessage(m); // the Model page's provider-key traffic — never the console's
    else if (profilesHandles(m))
      profilesOnMessage(m); // the Model page's profiles traffic — never the console's
    else if (cfgHandles(m))
      cfgOnMessage(m); // the Model page's gateway-settings traffic — never the console's
    else if (m.kind === 'agents' || m.kind === 'hermes' || m.kind === 'lan')
      window.AgentsConsole?.onMessage(m);
    else if (m.kind === 'copied' && m.which === 'problem')
      note(
        m.ok
          ? 'Copied the error details. Paste them into your report.'
          : "Couldn't copy the error details. Try Save diagnostics.",
        !m.ok,
      );
    else if (m.kind === 'copied') {
      if (!m.ok && state?.bind?.[m.which]) {
        ui.bindShown.add(m.which);
        render(`bind-${m.which}`);
      }
      note(
        m.ok
          ? 'Copied. Paste it into a new custom shortcut.'
          : "Couldn't copy it. Select the command and copy it instead.",
        !m.ok,
      );
    } else if (m.kind === 'voiceclone') {
      ui.cloneState = m;
      render();
      if (m.state === 'trained')
        note(
          "Cloned — I'll speak my replies in that voice. Choose Fish Audio as the voice provider to hear it.",
        );
      else if (m.state === 'failed') note(m.detail || 'The voice clone failed.', true);
    }
  };
  send({ type: 'panel_open' });
  // The first show: the window was made hidden, so the switch-on is played here (main.rs's call may land
  // before this script has run).
  window.__panelOpen();

  // ---------------------------------------------------------------- browser preview
  /** Runs the panel in a plain browser with sample data and a fake sidecar. */
  function preview() {
    document.title = 'Jarvis panel (preview with sample data)';
    const at = Date.now(),
      q = new URLSearchParams(location.search);
    const CLAUDE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
    const s = {
      version: '0.9.0',
      os: /Win/.test(navigator.platform) ? 'win' : 'mac',
      status: { state: 'ready', text: 'Ready' },
      busy: false,
      canNew: true,
      model: {
        provider: 'anthropic',
        id: 'claude-haiku-5-5',
        name: 'Claude Haiku 5.5',
        providerLabel: 'Anthropic',
      },
      // The Model page's Hermes tab: a detection snapshot as the sidecar sends it.
      agents: [
        {
          id: 'hermes',
          label: 'Hermes Agent',
          found: true,
          version: '0.23.0',
          hint: null,
          models: [
            { id: 'openai/gpt-6.1-terra', name: 'openai/gpt-6.1-terra' },
            { id: 'openai/gpt-6.1-sol', name: 'openai/gpt-6.1-sol' },
          ],
          modelStatus: 'ready',
          modelNote: null,
          profiles: [
            { name: 'default', current: false },
            { name: 'edith', current: true },
          ],
        },
      ],
      chatBackend: { provider: 'hermes', model: null, profile: null, auto: true },
      hermesHome: {
        found: true,
        version: '0.23.0',
        gateway: { running: true, pid: 18520, heartbeat: '2m ago' },
        recent: [
          { id: 's1', title: 'Fix the login bug', profile: 'default', lastActive: '2h ago' },
          { id: 's2', title: 'Weekly report', profile: 'edith', lastActive: '1d ago' },
        ],
      },
      providers: [
        {
          id: 'anthropic',
          label: 'Anthropic',
          on: true,
          method: 'oauth',
          key: true,
          signedIn: true,
          models: [
            { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', levels: CLAUDE_LEVELS },
            { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', levels: CLAUDE_LEVELS },
          ],
        },
        { id: 'openai', label: 'OpenAI', on: false, method: 'oauth', key: true, models: [] },
        {
          id: 'gemini',
          label: 'Gemini',
          on: true,
          method: 'key',
          key: true,
          keySaved: true,
          models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', levels: ['high'] }],
        },
        {
          id: 'moonshot',
          label: 'Kimi (Moonshot)',
          on: false,
          method: 'key',
          models: [],
          kinds: [
            {
              id: 'kimi-code',
              label: 'Kimi Code',
              billing: 'Uses your Kimi Code plan. Create the key in the Kimi Code Console.',
            },
            {
              id: 'moonshot',
              label: 'Moonshot',
              billing: 'Pay-per-token from platform.moonshot.ai.',
            },
          ],
        },
        {
          id: 'local',
          label: 'Local models',
          on: q.has('local'),
          method: 'local',
          models: q.has('local')
            ? [{ id: 'local/ollama/qwen3-vl:8b', name: 'qwen3-vl:8b (Ollama)', levels: [] }]
            : [],
        },
        ...[
          'xAI',
          'GLM (Z.ai)',
          'MiniMax',
          'Xiaomi',
          'DeepSeek',
          'Sakana',
          'OpenRouter',
          'Hugging Face',
        ].map((label) => ({
          id: label.toLowerCase().replace(/\W/g, ''),
          label,
          on: false,
          method: 'key',
          models: [],
        })),
      ],
      // ?local: Ollama connected, LM Studio not running, and an added server whose models can't see images.
      localServers: [
        {
          id: 'ollama',
          label: 'Ollama',
          custom: false,
          baseUrl: null,
          on: q.has('local'),
          note: '',
        },
        {
          id: 'lmstudio',
          label: 'LM Studio',
          custom: false,
          baseUrl: null,
          on: q.has('local'),
          note: q.has('local') ? "LM Studio isn't running." : '',
        },
        ...(q.has('local')
          ? [
              {
                id: 'gpu-box',
                label: 'GPU box',
                custom: true,
                baseUrl: 'http://192.168.1.40:8000/v1',
                on: true,
                note: 'None marked as seeing images. Re-add to change.',
              },
            ]
          : []),
      ],
      loggingIn: null,
      recent: [
        { at: at - 20e3, kind: 'did', text: 'Saved to memory' },
        { at: at - 25e3, kind: 'did', text: 'Searched the web' },
        { at: at - 30e3, kind: 'ask', text: "what's a good name for the new release?" },
        { at: at - 9 * 60e3, kind: 'bad', text: "Couldn't finish: read budget.xlsx" },
        { at: at - 9.2 * 60e3, kind: 'did', text: 'Looked at your screen' },
        { at: at - 9.4 * 60e3, kind: 'ask', text: 'what does this error mean' },
      ],
      usage: { requests: 14, tokens: 31240 },
      facts: [
        { id: 'f1', text: 'Prefers short answers in the morning' },
        { id: 'f2', text: 'Working on the Jarvis 1.0 launch, due end of month' },
        { id: 'f3', text: 'Has a cat called Miso' },
      ],
      commitments: [
        { id: 'c1', text: 'Send the launch email', when: 'Fri 7 Nov, 10:00', overdue: false },
        { id: 'c2', text: 'Book the dentist', when: 'Mon 3 Nov, 09:00', overdue: true },
      ],
      jobs: [
        {
          id: 'j1a2b3c',
          title: 'Tech news',
          paused: false,
          next: 'Thu 6 Nov, 08:00',
          repeat: 'weekdays',
          last: 'Last: Summed up 6 stories on AI chips and a Mac update',
          bad: false,
        },
        {
          id: 'j4d5e6f',
          title: 'Tidy Downloads',
          paused: true,
          next: 'Paused',
          repeat: 'Fri',
          last: "Didn't run: Allow File Edits & Commands is off",
          bad: true,
        },
      ],
      skills: [
        {
          slug: 'export-figma-frames',
          name: 'Export Figma frames',
          description: 'When they want frames out of Figma as PNGs at 2x.',
        },
        {
          slug: 'weekly-invoice',
          name: 'Weekly invoice',
          description: 'When making the Friday invoice in Numbers from the hours sheet.',
        },
      ],
      learnSkills: true,
      connections: [
        {
          name: 'linear',
          remote: true,
          where: 'https://mcp.linear.app/mcp',
          enabled: true,
          state: 'connected',
          toolCount: 23,
          error: null,
        },
        {
          name: 'notion',
          remote: true,
          where: 'https://mcp.notion.com/mcp',
          enabled: true,
          state: 'needs-login',
          toolCount: 0,
          error: 'Requires login.',
        },
        {
          name: 'everything',
          remote: false,
          where: 'npx -y @modelcontextprotocol/server-everything',
          enabled: true,
          state: 'error',
          toolCount: 0,
          error: 'spawn npx ENOENT',
        },
        {
          name: 'files',
          remote: false,
          where: 'npx -y @modelcontextprotocol/server-filesystem ~/Desktop',
          enabled: false,
          state: 'off',
          toolCount: 0,
          error: null,
        },
      ],
      name: 'JARVIS',
      look: 'jarvis',
      looks: [
        ['jarvis', 'JARVIS'],
        ['glayos', 'GlayOS'],
        ['ultren', 'Ultren'],
        ['sarah', 'Sarah'],
        ['adrian', 'Adrian'],
        ['rita', 'Rita X'],
      ],
      size: 'default',
      sizes: [
        ['default', 'Default'],
        ['small', 'Small'],
        ['cursor', 'Cursor'],
      ],
      replies: 'voice',
      fishKey: true,
      fishModel: 'drama-3',
      fishFree: false,
      // ?tts=gemini: Gemini as the voice, its key saved.
      tts: new URLSearchParams(location.search).get('tts') === 'gemini' ? 'gemini' : 'fish',
      geminiKey: new URLSearchParams(location.search).get('tts') === 'gemini',
      geminiVoice: 'Kore',
      geminiVoices: [
        ['Zephyr', 'Bright'],
        ['Puck', 'Upbeat'],
        ['Charon', 'Informative'],
        ['Kore', 'Firm'],
      ].map(([id, style]) => ({ id, style })),
      // &shared: speaking with the AI's Gemini key, none saved for the voice.
      geminiShared: new URLSearchParams(location.search).has('shared'),
      geminiModel: 'gemini-3.8-flash-lite-tts',
      geminiModels: [
        { id: 'gemini-3.8-flash-lite-tts', name: 'Flash Lite', per10s: 0.0015 },
        { id: 'gemini-3.8-flash-tts', name: 'Flash', per10s: 0.00225 },
      ],
      fishModels: [
        {
          id: 'drama-3',
          name: 'Drama 3',
          perM: 50,
          promo: { perM: 10, until: '2026-12-01T08:00:00Z' },
        },
        { id: 's2.1-pro', name: 'S2.1 Pro', perM: 15 },
      ],
      // Hybrid models: a job on a model picked here (the sidecar sends these; active is the one a heavy job is on right now).
      hybrid: {
        on: true,
        jobs: [
          { kind: 'code', label: 'Coding and commands', value: '' },
          { kind: 'computer', label: 'Computer use', value: 'anthropic:claude-sonnet-5' },
          { kind: 'web', label: 'Web research', value: '' },
          { kind: 'draw', label: 'Drawing', value: '' },
          { kind: 'agents', label: 'Background agents', value: '' },
        ],
        active: '',
      },
      // Subagents: Scout has its own model, Builder follows hybrid's coding model (none set here, so it is off the crew).
      subagents: {
        on: true,
        delegate: 'auto',
        crew: [
          {
            id: 'scout',
            label: 'Scout',
            hint: 'Web research.',
            value: 'gemini:gemini-3.8-flash',
            via: 'own',
            uses: 'gemini:gemini-3.8-flash',
          },
          {
            id: 'builder',
            label: 'Builder',
            hint: 'Code, pages and scripts.',
            value: '',
            via: 'hybrid',
            uses: 'anthropic:claude-sonnet-5',
          },
          {
            id: 'writer',
            label: 'Writer',
            hint: 'Documents, slides and copy.',
            value: '',
            via: '',
            uses: '',
          },
        ],
      },
      // If a limit is reached: backups 1 and 2 (the Gemini model is free while Claude is at its limit, so it's in use).
      fallbacks: {
        on: true,
        slots: ['gemini:gemini-3.8-flash', ''],
        limited: [{ label: 'Claude', until: at + 40 * 60e3 }],
        using: 'gemini:gemini-3.8-flash',
      },
      // Effort per slot: '' is automatic (low); computer use is set to High, and backup 1 (Gemini, which only thinks at High) too.
      efforts: {
        default: '',
        computer: 'high',
        code: '',
        agents: '',
        draw: '',
        web: '',
        backup1: 'high',
        backup2: '',
      },
      voice: {
        on: true,
        keys: '⌃⌥',
        ready: true,
        mac: true,
        lang: 'auto',
        langOnline: null,
        studioSpeak: 'short',
        mute: true,
        autoListen: q.has('listen'),
        listenEvery: false,
        listenSecs: 8,
        listenChoices: [3, 5, 8, 10, 15],
        mics: [
          { id: 'BuiltIn', name: 'MacBook Pro Microphone' },
          { id: 'airpods', name: 'AirPods Pro' },
        ],
        mic: '',
        micAuto: 'MacBook Pro Microphone',
        wake: !q.has('nowake'),
        wakeWord: false,
        wakeName: 'Jarvis',
        download: null,
      },
      askKeys: '⌥⌘',
      brief: { on: true, todoist: false, canTodoist: true },
      focus: {
        until: null,
        task: '',
        list: ['YouTube', 'Reddit', 'X', 'Steam', 'Netflix'],
        custom: false,
      },
      sync: { dir: '', at: null, error: null, paused: false },
      shortcuts: {
        talk: {
          value: 'control+option',
          pairs: [
            ['control+option', 'Control+Option'],
            ['option+command', 'Option+Command'],
            ['control+command', 'Control+Command'],
            ['control+shift', 'Control+Shift'],
            ['option+shift', 'Option+Shift'],
          ],
        },
        keys: [
          { id: 'summon', words: 'Control+Option+S' },
          { id: 'snap', words: 'Control+Option+A' },
          { id: 'list', words: 'Control+Option+L' },
        ],
      },
      writeKeys: {
        value: 'option+command',
        pairs: [
          ['option+command', 'Option+Command'],
          ['control+command', 'Control+Command'],
          ['control+shift', 'Control+Shift'],
          ['option+shift', 'Option+Shift'],
        ],
      },
      sound: true,
      notch: q.has('notch') || q.has('capsule') ? 'drop' : null,
      notchReal: q.has('notch'),
      actions: false,
      skipAllow: false,
      login: { on: true },
      update: {
        available:
          new URLSearchParams(location.search).has('update') &&
          new URLSearchParams(location.search).get('update') !== 'failed'
            ? '0.9.1'
            : null,
        installing: false,
        checking: false,
        result: null,
      },
      intro: false,
    };
    if (q.has('busy'))
      Object.assign(s, { busy: true, status: { state: 'busy', text: 'Reading notes.md' } });
    if (q.has('empty'))
      Object.assign(s, {
        recent: [],
        facts: [],
        commitments: [],
        jobs: [],
        skills: [],
        connections: [],
        usage: null,
      });
    if (q.has('many')) {
      const things = [
        'Prefers short answers',
        'Drinks oat flat whites',
        'Works late on Thursdays',
        'Has a cat called Miso',
        'Training for a 10k in March',
        'Learning Japanese',
        'Uses Figma for design',
        'Ships on Fridays',
        'Allergic to peanuts',
        'Sister is called Ana',
      ];
      s.facts = Array.from({ length: 100 }, (_, i) => ({
        id: `f${i}`,
        text: `${things[i % things.length]}${i >= things.length ? ` (${Math.floor(i / things.length) + 1})` : ''}`,
      }));
      s.commitments = Array.from({ length: 14 }, (_, i) => ({
        id: `c${i}`,
        text: `Follow up on item ${i + 1}`,
        when: 'Fri 7 Nov, 10:00',
        overdue: i < 2,
      }));
      s.recent = Array.from({ length: 30 }, (_, i) => ({
        ...s.recent[i % s.recent.length],
        at: at - i * 70e3,
      }));
    }
    // ?problem: an error was shown earlier (General's Help gets Copy last error). ?note=bad: a failed save, with Copy details.
    // ?update=failed: the last check for updates failed (the button's tooltip says why).
    if (q.has('problem') || q.get('note') === 'bad') s.problem = { code: 'E30', at };
    if (q.get('note') === 'bad')
      setTimeout(
        () =>
          window.__panel({
            kind: 'note',
            text: "That key didn't save (E30). Try again.",
            bad: true,
            copy: true,
          }),
        400,
      );
    if (q.get('update') === 'failed')
      s.update.result = { ok: false, error: "Couldn't check for updates. Check your internet." };
    if (q.has('checking')) s.update.checking = true;
    // ?studio: VoiceStudio is the voice provider (?studio=off: it isn't running; ?studio=engine: its engine isn't ready; ?studio=empty: no saved voices).
    const STUDIO = {
      on: {
        ok: true,
        engine: 'OmniVoice',
        voices: [
          { id: 'a642d572', name: 'Ben' },
          { id: 'fa08aff1', name: 'British · Female · Young Adult · High' },
        ],
        voice: 'fa08aff1',
      },
      empty: { ok: true, engine: 'KittenTTS', voices: [], voice: null },
      off: { ok: false, reason: 'offline', message: 'Run VoiceStudio first.' },
      engine: {
        ok: false,
        reason: 'engine',
        message:
          "VoiceStudio's voice engine isn't ready (CosyVoice): not installed. Pick or install an engine in VoiceStudio, then press Check again.",
      },
    };
    if (q.has('studio'))
      Object.assign(s, { tts: 'voicestudio', studio: STUDIO[q.get('studio')] ?? STUDIO.on });
    if (q.has('uptodate')) s.update.result = { ok: true, at: Date.now() + 60e3 };
    // ?v=0.1.36&from=0.1.35: What's new as it looks just after updating from one version to the other.
    if (q.get('v')) s.version = q.get('v');
    if (q.get('from')) s.whatsNewFrom = q.get('from');
    if (q.get('tab'))
      setTimeout(() => {
        if (q.get('mtab')) ui.mtab = q.get('mtab');
        if (q.get('atab')) ui.tabs.abilities = q.get('atab');
        show(q.get('tab'));
      }, 0);
    setTimeout(() => window.__panel({ kind: 'state', state: s }), 0);
    return async (cmd, args) => {
      if (cmd === 'pick_folder') return '/Users/you/Documents/Notes';
      if (cmd !== 'sidecar_send') return null;
      console.log('[preview] would send', JSON.stringify(args.msg));
      // A look change comes back as new state, as from the sidecar, so Jarvis's reaction can be seen.
      if (args.msg?.type === 'copy_problem')
        setTimeout(
          () => window.__panel({ kind: 'copied', which: 'problem', ok: q.get('copy') !== 'fail' }),
          150,
        );
      const id = args.msg?.id ?? '';
      if (id.startsWith('size:')) {
        s.size = id.slice(5);
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (id.startsWith('tts:')) {
        s.tts = id.slice(4);
        s.studio = s.tts === 'voicestudio' ? (STUDIO[q.get('studio')] ?? STUDIO.on) : null;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (id.startsWith('studiovoice:') && s.studio) {
        s.studio.voice = id.slice(12) === 'default' ? null : id.slice(12);
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (id === 'lite') {
        s.lite = !s.lite;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (id === 'hybrid') {
        s.hybrid.on = !s.hybrid.on;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (id === 'backups') {
        s.fallbacks.on = !s.fallbacks.on;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (id.startsWith('effort_')) {
        const at = id.indexOf(':');
        s.efforts[id.slice(7, at)] = id.slice(at + 1);
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (s.voice && ['autolisten', 'listenevery'].includes(id)) {
        const k = id === 'autolisten' ? 'autoListen' : 'listenEvery';
        s.voice[k] = !s.voice[k];
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (s.voice && id.startsWith('speechlang:')) {
        s.voice.lang = id.slice(11);
        s.voice.langOnline = ['ar-SA', 'he-IL'].includes(s.voice.lang) ? true : null;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      if (s.voice && id.startsWith('listensecs:')) {
        s.voice.listenSecs = Number(id.slice(11));
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      // Removing a row (a skill, connection, job, fact or commitment) comes back as new state, as from the sidecar.
      const gone = [
        [/^skill:forget:(.+)$/, 'skills', (x, v) => x.slug === v],
        [/^mcp:remove:(.+)$/, 'connections', (x, v) => x.name === v],
        [/^job:remove:(.+)$/, 'jobs', (x, v) => x.id === v],
        [/^forget:(.+)$/, 'facts', (x, v) => x.id === v],
        [/^(?:done|drop):(.+)$/, 'commitments', (x, v) => x.id === v],
      ].find(([re]) => re.test(id));
      if (gone) {
        const v = id.match(gone[0])[1];
        s[gone[1]] = s[gone[1]].filter((x) => !gone[2](x, v));
        setTimeout(() => window.__panel({ kind: 'state', state: s }), Number(q.get('lag') ?? 120));
      }
      if (id.startsWith('look:')) {
        s.look = id.slice(5);
        s.name = s.looks.find(([v]) => v === s.look)?.[1] ?? s.name;
        setTimeout(() => window.__panel({ kind: 'state', state: s }), 120);
      }
      return null;
    };
  }
})();
