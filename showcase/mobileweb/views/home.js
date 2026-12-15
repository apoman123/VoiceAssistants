// Home dashboard (#/home): the Hermes card — presence, version, gateway state and the
// recent sessions across every profile — assembled by the desktop's /api/hermes/home route.

import { createApi } from '../lib/api.js';
import { relativeTime } from '../lib/format.js';
import { el, emptyBlock, errorBlock, group, kvRow, loadingBlock } from '../lib/ui.js';

const api = createApi();

/** One-line gateway status, mirroring the desktop Home card's wording. */
function gatewayLine(gateway) {
  if (gateway == null) return 'Gateway status unavailable — turns still work.';
  if (!gateway.running) return 'Gateway stopped — turns still work; scheduled jobs wait for it.';
  return ['Gateway running', gateway.pid ? `pid ${gateway.pid}` : null, gateway.heartbeat]
    .filter(Boolean)
    .join(' · ');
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

/** The Home page's content for one /api/hermes/home body. */
function homeBody(home) {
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
        ].flat(),
      ),
    ),
    el('div', { class: 'view-heading' }, el('h2', { text: 'Recent sessions' })),
    recentGroup(recent),
  );
}

/**
 * Render the Home view: loadingBlock() while the fetch is in flight, the Hermes card
 * (or the not-detected hint) on success, errorBlock with retry on failure.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  const fill = async () => {
    try {
      const home = await api.home();
      root.replaceChildren(homeBody(home));
    } catch (err) {
      // Retry re-runs render and swaps this root for the fresh one (same trick the
      // Settings toggles use), so the error panel's button works from inside the page.
      root.replaceChildren(errorBlock(err, async () => root.replaceWith(await render(param))));
    }
  };
  void fill();
  return root;
}