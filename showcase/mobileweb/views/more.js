// The More hub: the views that do not fit in the bottom tab bar (Cron and Status live here too).
// Each row is a hash link to its view; the router renders the target view when it is tapped.
import { el, group } from '../lib/ui.js';

const ITEMS = [
  { view: 'cron', glyph: '⏱', label: 'Cron', desc: 'Scheduled jobs and next runs' },
  { view: 'status', glyph: '⚡', label: 'Status', desc: 'Desktop server and Hermes health' },
  { view: 'memory', glyph: '🧠', label: 'Memory', desc: 'Facts and commitments' },
  { view: 'model', glyph: '🎛️', label: 'Model', desc: 'Backend, profile and model' },
  { view: 'abilities', glyph: '🔌', label: 'Abilities', desc: 'MCP servers and connectors' },
  { view: 'settings', glyph: '⚙️', label: 'Settings', desc: 'General preferences' },
  { view: 'whatsnew', glyph: '✨', label: "What's new", desc: 'Recent changes' },
];

/**
 * Render the hub: one linked row per desktop-parity view.
 * @returns {Promise<HTMLElement>} the linked list of views
 */
export async function render() {
  return el(
    'div',
    {},
    group(
      ...ITEMS.map((it) =>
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
