// Home dashboard (#/home): the Hermes card — presence, version, gateway state, the active
// profile/model — plus the recent sessions across every profile (assembled by the desktop's
// /api/hermes/home route) and quick links to the desktop-parity views.

import { createApi } from '../lib/api.js';
import { relativeTime } from '../lib/format.js';
import { el, emptyBlock, errorBlock, group, kvRow, loadingBlock } from '../lib/ui.js';

const api = createApi();

// Quick links to the desktop-parity views, in the same house style as views/more.js
// (row / tab-glyph / row-main / row-title / row-meta).
const QUICK_LINKS = [
  { view: 'memory', glyph: '🧠', label: 'Memory', desc: 'Facts and commitments' },
  { view: 'model', glyph: '🎛️', label: 'Model', desc: 'Backend, profile and model' },
  { view: 'abilities', glyph: '🔌', label: 'Abilities', desc: 'MCP servers and connectors' },
  { view: 'settings', glyph: '⚙️', label: 'Settings', desc: 'General preferences' },
  { view: 'whatsnew', glyph: '✨', label: "What's new", desc: 'Recent changes' },
];

/** One-line gateway status, mirroring the desktop Home card's wording. */
function gatewayLine(gateway) {
  if (gateway == null) return 'Gateway status unavailable — turns still work.';
  if (!gateway.running) return 'Gateway stopped — turns still work; scheduled jobs wait for it.';
  return ['Gateway running', gateway.pid ? `pid ${gateway.pid}` : null, gateway.heartbeat]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Profile/model rows for the Hermes card, mirroring the desktop Home card's wording:
 * a hermes provider answers as a profile on a model; 'app' (or no backend) gets a
 * sensible fallback instead of blank cells.
 */
function backendRows(backend) {
  if (backend == null || typeof backend !== 'object') {
    return [kvRow('Backend', 'Unavailable — see the Model page.')];
  }
  if (backend.provider === 'app') {
    return [kvRow('Backend', "The app's own models")];
  }
  return [
    kvRow('Backend', backend.provider ?? 'unknown'),
    kvRow('Profile', backend.profile ?? "The CLI's active profile"),
    kvRow('Model', backend.model ?? 'the profile default'),
  ];
}

/** The recent-sessions list: title, profile and "3m ago"-style last activity. */
function recentGroup(recent) {
  if (recent.length === 0) {
    return emptyBlock('No sessions yet', 'Start a chat on your desktop and it shows up here.');
  }
  return group(
    ...recent.map((s) =>
      el(
        'div',
        { class: 'row' },
        el(
          'span',
          { class: 'row-main' },
          el('span', { class: 'row-title', text: s.title ?? '(untitled)' }),
          el('span', {
            class: 'row-meta',
            text: [s.profile, s.lastActive ? relativeTime(s.lastActive) : null]
              .filter(Boolean)
              .join(' · '),
          }),
        ),
      ),
    ),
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

/** The Home page's content for one /api/hermes/home body and one /api/backend body. */
function homeBody(home, backend) {
  if (home?.found !== true) {
    return emptyBlock(
      'Hermes not detected',
      'Install Hermes on this computer (hermes-agent.nousresearch.com/docs), then refresh this page.',
    );
  }
  const recent = Array.isArray(home.recent) ? home.recent : [];
  return el(
    'div',
    {},
    el('div', { class: 'view-heading' }, el('h2', { text: 'Hermes' })),
    el(
      'div',
      { class: 'group', style: 'padding: 0.875rem' },
      el(
        'dl',
        { class: 'kv' },
        ...[
          kvRow('Version', home.version ? `v${home.version}` : 'unknown'),
          kvRow('Gateway', gatewayLine(home.gateway)),
          ...backendRows(backend),
        ].flat(),
      ),
    ),
    el('div', { class: 'view-heading' }, el('h2', { text: 'Recent sessions' })),
    recentGroup(recent),
    el('div', { class: 'view-heading' }, el('h2', { text: 'Quick links' })),
    quickLinksGroup(),
  );
}

/**
 * Render the Home view: loadingBlock() while the fetches are in flight, the Hermes card
 * (with the active profile/model and the quick links) or the not-detected hint on success,
 * errorBlock with retry on failure. A failed /api/backend read degrades to an "unavailable"
 * row instead of blanking the whole card.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  const fill = async () => {
    try {
      // Both reads in parallel; the backend read is optional, the home read is the card itself.
      const [home, backend] = await Promise.all([api.home(), api.backend().catch(() => null)]);
      root.replaceChildren(homeBody(home, backend));
    } catch (err) {
      // Retry re-runs render and swaps this root for the fresh one (same trick the
      // Settings toggles use), so the error panel's button works from inside the page.
      root.replaceChildren(errorBlock(err, async () => root.replaceWith(await render(param))));
    }
  };
  void fill();
  return root;
}
