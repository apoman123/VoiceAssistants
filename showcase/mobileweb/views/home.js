// Home dashboard (#/home): the desktop panel's Home page — showcase/panel/panel.js's home()
// plus hermesHomeGroup() — touch-adapted for the phone over the desktop's LAN API: the action
// button row, the Hermes agent status line (version · gateway · heartbeat), the profile
// picker the chat answers as, and the recent sessions across every profile.
//
// Desktop-only actions adapt as follows (V5 report): 'Ask about an area' is a mouse-driven
// screen-area pick with no phone equivalent, so it is not rendered; 'Show <profile>' summons
// the desktop's avatar overlay, which a phone does not have — the profile it would name is
// already on this page in the picker and the 'answers as' line. 'Ask' and 'New chat' both
// open #/chat: a phone has one chat surface (the composer, with its dictation mic).

import { createApi } from '../lib/api.js';
import { relativeTime } from '../lib/format.js';
import { buildHash } from '../lib/state.js';
import { el, emptyBlock, errorBlock, group, loadingBlock } from '../lib/ui.js';

const api = createApi();

// Quick links to the desktop-parity views, in the same house style as views/more.js
// (row / tab-glyph / row-main / row-title / row-meta). Mobile-only navigation kept from the
// previous Home: the desktop reaches these pages from its sidebar instead.
const QUICK_LINKS = [
  { view: 'memory', glyph: '🧠', label: 'Memory', desc: 'Facts and commitments' },
  { view: 'model', glyph: '🎛️', label: 'Model', desc: 'Backend, profile and model' },
  { view: 'abilities', glyph: '🔌', label: 'Abilities', desc: 'MCP servers and connectors' },
  { view: 'settings', glyph: '⚙️', label: 'Settings', desc: 'General preferences' },
  { view: 'whatsnew', glyph: '✨', label: "What's new", desc: 'Recent changes' },
];

/**
 * The desktop Home card's status line: the version, the gateway's liveness with its pid and
 * the ticker heartbeat — 'v0.23.0 · Gateway running (pid 4242) · 3s ago'. The wording mirrors
 * the desktop (panel.js hermesHomeGroup) exactly, including the stopped/unavailable lines.
 */
export function statusLine(home) {
  const gateway = home.gateway;
  if (gateway == null) return 'Gateway status unavailable — turns still work.';
  if (!gateway.running) return 'Gateway stopped — turns still work; scheduled jobs wait for it.';
  return [
    home.version ? `v${home.version}` : null,
    `Gateway running${gateway.pid ? ` (pid ${gateway.pid})` : ''}`,
    gateway.heartbeat,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * The desktop's "answers as" line under the profile picker: who the chat answers as, on
 * which model. Null when there is no backend to describe (the desktop shows nothing then);
 * the LAN readBackend maps a legacy 'app' pick to null, but the desktop's app line is kept
 * for parity in case that ever changes.
 */
export function answersLine(backend) {
  if (backend == null) return null;
  if (backend.provider === 'hermes') {
    const who = backend.profile ?? "the CLI's active profile";
    return `The chat answers as ${who}${backend.model ? ` on ${backend.model}` : ''}.`;
  }
  if (backend.provider === 'app') return "The chat runs on the app's own models.";
  return null;
}

/**
 * One recent-session row's meta line: the profile and when it was last active. The CLI hands
 * lastActive over as ready-made text ('2m ago'), which relativeTime cannot parse — keep the
 * parsed relative form when there is one (an ISO timestamp), else the server's text.
 */
export function recentMeta(session) {
  const when = relativeTime(session.lastActive) || session.lastActive || null;
  return [session.profile ?? null, when].filter(Boolean).join(' · ');
}

/** One action button of the Home grid: a hash-navigation button (desktop-parity data-k). */
function actionButton(k, label, hash, { primary = false, aria = null } = {}) {
  return el('button', {
    class: primary ? 'state-action cron-primary' : 'state-action',
    type: 'button',
    'data-k': k,
    style: 'margin-top: 0',
    text: label,
    'aria-label': aria,
    onclick: () => {
      window.location.hash = hash;
    },
  });
}

/**
 * The action grid — the desktop Home's button row (panel.css .actions: two columns), adapted
 * to touch: every button navigates the hash router. The desktop's 'Ask about an area' (a
 * mouse-driven screen-area pick) and 'Show <profile>' (summons the desktop's avatar overlay)
 * have no phone equivalent and are not rendered — see the V5 report.
 */
function actionsGroup() {
  return el(
    'div',
    {
      class: 'group',
      role: 'group',
      'aria-label': 'Actions',
      style:
        'padding: 0.875rem; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.5rem',
    },
    actionButton('ask', 'Ask', buildHash('chat'), { primary: true }),
    actionButton('list', 'Show list', buildHash('sessions')),
    actionButton('new', 'New chat', buildHash('chat'), { aria: 'Start a new conversation' }),
  );
}

/**
 * The Home card's profile picker (desktop: panel.js hermesHomeGroup): the profile the chat
 * answers as, the current one marked '(current)'. Picking one writes the desktop backend
 * (api.setBackendProfile → POST /api/backend/profile) and re-renders — the same write the
 * Model page uses. '' keeps 'The CLI's active profile'.
 */
function profilePicker(backend, profiles, pickProfile) {
  return el(
    'div',
    { style: 'display: grid; gap: 0.375rem' },
    el(
      'div',
      { style: 'display: flex; flex-direction: column; gap: 0.25rem' },
      // 'Profile' + description on separate lines: the desktop's panel.css makes the
      // small block-level inside its span; mobileweb has no such rule (F1's file), so
      // the flex column carries the break and .chat-profile-label the label styling.
      el('span', { class: 'chat-profile-label', text: 'Profile' }),
      el('small', { text: 'Which Hermes profile answers the chat.' }),
    ),
    el(
      'select',
      {
        class: 'chat-profile-select',
        'aria-label': 'Hermes profile',
        'data-k': 'home-hermesprofile',
        onchange: (e) => pickProfile(e.target.value),
      },
      el('option', {
        value: '',
        text: "The CLI's active profile",
        selected: !backend?.profile,
      }),
      ...profiles.map((p) =>
        el('option', {
          value: p.name,
          text: p.current ? `${p.name} (current)` : p.name,
          selected: backend?.profile === p.name,
        }),
      ),
    ),
  );
}

/**
 * The recent-sessions list: title plus the profile/last-active meta line. Touch adaptation:
 * a row with an id is a link that opens the session's transcript (the desktop's Home list is
 * informational; the phone's rows are tappable everywhere else). No id → a plain row.
 */
function recentGroup(recent) {
  if (recent.length === 0) {
    return emptyBlock('No sessions yet', 'Ask it something.');
  }
  return group(
    ...recent.map((s) => {
      const meta = recentMeta(s);
      const body = el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'row-title', text: s.title ?? '(untitled)' }),
        meta ? el('span', { class: 'row-meta', text: meta }) : null,
      );
      return s.id
        ? el('a', { class: 'row', href: buildHash('sessions', s.id) }, body)
        : el('div', { class: 'row' }, body);
    }),
  );
}

/** The quick-links hub: one tap row per desktop-parity view (same style as More). */
function quickLinksGroup() {
  return group(
    ...QUICK_LINKS.map((it) =>
      el(
        'a',
        { class: 'row', href: `#/${it.view}` },
        el('span', { class: 'tab-glyph', text: it.glyph, 'aria-hidden': 'true' }),
        el(
          'span',
          { class: 'row-main' },
          el('span', { class: 'row-title', text: it.label }),
          el('span', { class: 'row-meta', text: it.desc }),
        ),
      ),
    ),
  );
}

/**
 * The Home page's content for one /api/hermes/home body, one /api/backend body and the
 * profile list — the desktop Home's structure (actions, Hermes card, recent sessions) in the
 * phone's row anatomy, plus the mobile-only quick-links hub kept from the previous Home.
 */
function homeBody(home, backend, profiles, pickProfile) {
  const actions = actionsGroup();
  if (home?.found !== true) {
    return el(
      'div',
      {},
      actions,
      emptyBlock(
        'Hermes not detected',
        'Install Hermes on this computer (hermes-agent.nousresearch.com/docs), then refresh this page.',
      ),
    );
  }
  const recent = Array.isArray(home.recent) ? home.recent : [];
  const answer = answersLine(backend);
  return el(
    'div',
    {},
    actions,
    el('div', { class: 'view-heading' }, el('h2', { text: 'Hermes agent' })),
    el(
      'div',
      { class: 'group', style: 'padding: 0.875rem; display: grid; gap: 0.75rem' },
      el('p', {
        class: 'view-note',
        'data-k': 'home-status',
        style: 'margin: 0',
        text: statusLine(home),
      }),
      profiles.length > 0 ? profilePicker(backend, profiles, pickProfile) : null,
      answer != null
        ? el('p', { class: 'view-note', role: 'status', style: 'margin: 0', text: answer })
        : null,
    ),
    el('div', { class: 'view-heading' }, el('h2', { text: 'Recent sessions' })),
    recentGroup(recent),
    el('div', { class: 'view-heading' }, el('h2', { text: 'Quick links' })),
    quickLinksGroup(),
  );
}

/**
 * Render the Home view: loadingBlock() while the reads are in flight, the desktop-aligned
 * Home body on success, errorBlock with retry on failure. The backend and profile reads
 * degrade independently (a failed read hides its row — the desktop's card does the same);
 * the home read is the card itself. A profile pick writes the desktop backend and refreshes
 * into the same root, so the picker and the 'answers as' line always reflect it afterwards.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  /** Re-render this page in place: the error retry, and the refresh after a profile write. */
  const refresh = async () => {
    try {
      const [home, backend, profilesBody] = await Promise.all([
        api.home(),
        api.backend().catch(() => null),
        api.profiles().catch(() => null),
      ]);
      const profiles = Array.isArray(profilesBody?.profiles) ? profilesBody.profiles : [];
      root.replaceChildren(homeBody(home, backend, profiles, pickProfile));
    } catch (err) {
      root.replaceChildren(errorBlock(err, refresh));
    }
  };
  /** Point the desktop chat at a profile ('' = the CLI's active one), then re-render. */
  const pickProfile = async (value) => {
    try {
      await api.setBackendProfile(value || null);
      await refresh();
    } catch (err) {
      root.replaceChildren(errorBlock(err, refresh));
    }
  };
  void refresh();
  return root;
}
