// The More hub: the mobile-only routes — the drawer's "This phone" group
// (index.html). The desktop-parity pages (Memory, Model, Abilities, Settings,
// What's new…) live in the nav drawer and Home's quick links now; this hub keeps
// the four phone-only destinations one tap away.
//
// CONTRACT (stable while the shell nav is rebuilt around it — F1 owns app.js and
// the drawer): render(param) → node; every row is an <a class="row" href="#/<view>">
// hash link the router renders when it is tapped. The hub has no sub-routes, so
// `param` is accepted and unused.
import { el, group } from '../lib/ui.js';

/** The phone-only destinations, in the drawer's "This phone" order. */
export const HUB_ITEMS = [
  { view: 'profiles', glyph: '👥', label: 'Profiles', desc: 'Profiles created on the desktop' },
  { view: 'cron', glyph: '⏱', label: 'Cron', desc: 'Scheduled jobs and next runs' },
  { view: 'connect', glyph: '🔗', label: 'Connect', desc: 'Pair this phone with the desktop' },
  { view: 'status', glyph: '⚡', label: 'Status', desc: 'Desktop server and Hermes health' },
];

/**
 * Render the hub: one linked row per mobile-only route.
 * @param {string|undefined} param the router's param (unused: no sub-routes here)
 * @returns {Promise<HTMLElement>} the linked list of routes
 */
export async function render(param) {
  return el(
    'div',
    {},
    el(
      'div',
      { class: 'view-heading' },
      el('span', { class: 'view-heading-left' }, el('h2', { text: 'This phone' })),
    ),
    group(
      ...HUB_ITEMS.map((it) =>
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
    ),
  );
}
