// The Memory page: what the app has learned — its facts and the open commitments it is holding
// for you (the desktop's memory store, served by /api/memory/facts and /api/memory/commitments).
// The per-profile MEMORY.md tab (api.hermesMemory) needs a profile picker, so it waits for v2.

import { createApi } from '../lib/api.js';
import { relativeTime } from '../lib/format.js';
import { el, emptyBlock, errorBlock, group, loadingBlock } from '../lib/ui.js';

const api = createApi();

/** What each section says when it has nothing to show yet. */
const EMPTY_MESSAGES = {
  Facts: 'Tell the agent something about yourself and it learns it here.',
  Commitments: 'Ask the agent to remember a task and the open commitment shows up here.',
};

/**
 * The fetch in flight (null when none). The router awaits render(), so a render that arrives
 * while a fetch is already running shows the loading panel instead of firing a second request;
 * once it settles the slot clears, so the next navigation (or the retry button) refetches fresh.
 */
let inflight = null;

/** "due in 3h" / "overdue" for a commitment's due timestamp; '' when there is none. */
function dueLabel(due) {
  const ms = Number(due);
  if (due == null || !Number.isFinite(ms)) return '';
  const delta = ms - Date.now();
  if (delta <= 0) return 'overdue';
  const minutes = Math.round(delta / 60000);
  if (minutes < 60) return `due in ${minutes}m`;
  const hours = Math.round(delta / 3600000);
  if (hours < 24) return `due in ${hours}h`;
  return `due ${new Date(ms).toLocaleDateString()}`;
}

/** One heading + group section: the heading with its count, then the rows (or the empty panel). */
function section(title, rows) {
  const body =
    rows.length > 0
      ? rows
      : [emptyBlock(`No ${title.toLowerCase()} yet`, EMPTY_MESSAGES[title])];
  return el(
    'div',
    {},
    el(
      'div',
      { class: 'view-heading' },
      el(
        'span',
        { class: 'view-heading-left' },
        el('h2', { text: title }),
        el('span', { class: 'count-pill', text: String(rows.length) }),
      ),
    ),
    group(...body),
  );
}

/**
 * Render the Memory page: the learned facts and the open commitments, each its own group.
 * @param {string|undefined} param unused (no detail pages yet); kept for the router contract.
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  if (inflight != null) return loadingBlock(); // a fetch is already running (double navigation)
  inflight = Promise.all([api.memoryFacts(), api.memoryCommitments()]).finally(() => {
    inflight = null;
  });
  try {
    const [factsBody, commitmentsBody] = await inflight;
    const facts = Array.isArray(factsBody?.facts) ? factsBody.facts : [];
    const commitments = Array.isArray(commitmentsBody?.commitments)
      ? commitmentsBody.commitments
      : [];
    return el(
      'div',
      {},
      section(
        'Facts',
        facts.map((f) =>
          el(
            'div',
            { class: 'row' },
            el(
              'span',
              { class: 'row-main' },
              el('span', { class: 'row-title', text: f.text ?? '' }),
              f.createdAt != null
                ? el('span', { class: 'row-meta', text: relativeTime(f.createdAt) })
                : null,
            ),
          ),
        ),
      ),
      section(
        'Commitments',
        commitments.map((c) =>
          el(
            'div',
            { class: 'row' },
            el(
              'span',
              { class: 'row-main' },
              el('span', { class: 'row-title', text: c.text ?? '' }),
              el('span', {
                class: 'row-meta',
                text: [c.kind === 'reminder' ? 'reminder' : 'commitment', dueLabel(c.due)]
                  .filter(Boolean)
                  .join(' · '),
              }),
            ),
          ),
        ),
      ),
    );
  } catch (err) {
    return errorBlock(err, () => render(param));
  }
}