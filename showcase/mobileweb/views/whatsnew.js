// The What's new page: the desktop's change log (/api/whatsnew), newest release first — one
// group per update with a version + date header row, then one row per item (new, improved,
// fixed or removed).

import { createApi } from '../lib/api.js';
import { el, emptyBlock, errorBlock, group, loadingBlock } from '../lib/ui.js';

const api = createApi();

/** kind → chip label and tone (the desktop validates kind against exactly these four). */
const KINDS = {
  new: { label: 'New', tone: 'accent' },
  improved: { label: 'Improved', tone: 'yellow' },
  fixed: { label: 'Fixed', tone: 'green' },
  removed: { label: 'Removed', tone: 'red' },
};

/**
 * The fetch in flight (null when none). The router awaits render(), so a render that arrives
 * while a fetch is already running shows the loading panel instead of firing a second request;
 * once it settles the slot clears, so the next navigation (or the retry button) refetches fresh.
 */
let inflight = null;

/** One release's group: a header row (version + date), then one row per item. */
function updateGroup(update) {
  const items = Array.isArray(update.items) ? update.items : [];
  return group(
    el(
      'div',
      { class: 'row' },
      el(
        'span',
        { class: 'row-main' },
        el('span', {
          class: 'row-title',
          text: update.version != null ? `v${update.version}` : 'Unreleased',
        }),
        update.date ? el('span', { class: 'row-meta', text: String(update.date) }) : null,
      ),
    ),
    ...items.map((item) => {
      const kind = KINDS[item.kind];
      return el(
        'div',
        { class: 'row' },
        el(
          'span',
          { class: 'row-main' },
          el('span', { class: 'row-title', text: item.title ?? '' }),
          item.text ? el('span', { class: 'row-meta', text: item.text }) : null,
        ),
        el(
          'span',
          { class: 'row-side' },
          el('span', {
            class: 'chip',
            'data-tone': kind?.tone ?? null,
            text: kind?.label ?? String(item.kind ?? ''),
          }),
        ),
      );
    }),
  );
}

/**
 * Render the What's new page: one group per release, each item a row with its kind chip.
 * @param {string|undefined} param unused; kept for the router contract.
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  if (inflight != null) return loadingBlock(); // a fetch is already running (double navigation)
  inflight = api.whatsnew().finally(() => {
    inflight = null;
  });
  try {
    const body = await inflight;
    const updates = Array.isArray(body?.updates) ? body.updates : [];
    if (updates.length === 0) {
      return emptyBlock('Nothing yet', 'What changed shows up here after the desktop app updates.');
    }
    return el('div', {}, ...updates.map(updateGroup));
  } catch (err) {
    return errorBlock(err, () => render(param));
  }
}
