// The Memory page: what the app has learned — its facts and the open commitments it is holding
// for you (the desktop's memory store, served by /api/memory/facts and /api/memory/commitments)
// — plus the agent's own memory: the picked profile's MEMORY.md (/api/hermes/memory), read on
// demand with a profile pick that defaults to the profile the CLI marks current (api.profiles()).
//
// Three stacked sections, each a heading over its content. Facts and Commitments keep their
// heading + group rows; Agent memory mirrors the desktop Memory page's third tab — a
// filter-chip profile pick (tap-sized, aria-pressed) over a scrollable pre of the file. The
// profiles/memory reads degrade per-section (an errorBlock with retry inside the section), so a
// desktop without Hermes still shows its facts and commitments.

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

/**
 * The profile picked in the Agent memory section, or null to auto-pick: the profile the CLI
 * marks current, else the first. Module state, so the pick survives the in-place re-renders
 * (and a later visit to the page) and falls back to auto-pick when the profile goes away.
 */
let pickedProfile = null;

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
 * The profile the Agent memory section reads: the user's pick while it still exists in the
 * list, else the profile marked current, else the first one; null when there are none.
 */
function resolveProfile(profiles) {
  if (profiles.length === 0) return null;
  if (pickedProfile != null && profiles.some((p) => p.name === pickedProfile)) return pickedProfile;
  const auto = profiles.find((p) => p.current) ?? profiles[0];
  return auto?.name ?? null;
}

/**
 * Fetch everything the page shows. A facts/commitments failure fails the whole page (as
 * before); the profiles and MEMORY.md reads are captured per-section instead, so the Agent
 * memory section can degrade on its own — a desktop without Hermes still shows its facts.
 */
async function loadPage() {
  const profilesPromise = api.profiles().then(
    (body) => ({ profiles: Array.isArray(body?.profiles) ? body.profiles : [] }),
    (error) => ({ error }),
  );
  const [factsBody, commitmentsBody, profilesRes] = await Promise.all([
    api.memoryFacts(),
    api.memoryCommitments(),
    profilesPromise,
  ]);
  const profiles = profilesRes.error != null ? [] : profilesRes.profiles;
  const picked = resolveProfile(profiles);

  // The server answers 404 (profile without a path) and 502 (a failing profile show); the
  // section shows the error with a retry rather than sinking the whole page.
  let memoryText = null;
  let memoryError = null;
  if (picked != null) {
    try {
      const body = await api.hermesMemory(picked);
      memoryText = typeof body?.text === 'string' ? body.text : '';
    } catch (err) {
      memoryError = err;
    }
  }

  return {
    facts: Array.isArray(factsBody?.facts) ? factsBody.facts : [],
    commitments: Array.isArray(commitmentsBody?.commitments)
      ? commitmentsBody.commitments
      : [],
    profiles,
    profilesError: profilesRes.error ?? null,
    picked,
    memoryText,
    memoryError,
  };
}

/** The MEMORY.md view's styling: the file as it is, scrollable, in a mono face — the mobile
 *  twin of the desktop's .hmem-text (mobileweb has no such class, so it rides inline). */
const MEMORY_PRE_STYLE =
  'margin: 0; padding: 0.875rem; max-height: 50vh; overflow: auto; white-space: pre-wrap; ' +
  'word-break: break-word; font-family: ui-monospace, "Cascadia Mono", Menlo, Consolas, ' +
  'monospace; font-size: 0.75rem; line-height: 1.5;';

/** The server caps MEMORY.md at 200 KB (it slices the text); say so when the cap bit. */
const MEMORY_TRUNCATION_LIMIT = 200_000;

/**
 * The Agent memory section: the heading, the profile pick (filter chips — one tap each, the
 * picked one aria-pressed) and the picked profile's MEMORY.md in a scrollable pre. Degrades on
 * its own: a failed profiles or memory read renders an errorBlock (with retry) inside the
 * section instead of failing the whole page.
 */
function agentMemorySection(data, refresh) {
  const heading = el(
    'div',
    { class: 'view-heading' },
    el('span', { class: 'view-heading-left' }, el('h2', { text: 'Agent memory' })),
  );

  const chips =
    data.profilesError == null && data.profiles.length > 0
      ? el(
          'div',
          { class: 'filter-chips' },
          ...data.profiles.map((p) =>
            el('button', {
              class: 'filter-chip',
              type: 'button',
              // el() skips boolean props, so the pressed state rides as a string for the CSS
              // selector .filter-chip[aria-pressed='true'].
              'aria-pressed': String(p.name === data.picked),
              text: p.current ? `${p.name} · current` : p.name,
              onclick: () => {
                if (p.name === data.picked) return;
                pickedProfile = p.name;
                refresh();
              },
            }),
          ),
        )
      : null;

  let content;
  if (data.profilesError != null) {
    content = errorBlock(data.profilesError, refresh);
  } else if (data.profiles.length === 0) {
    content = emptyBlock(
      'No profiles',
      'Hermes profiles created on the desktop will appear here.',
    );
  } else if (data.memoryError != null) {
    content = errorBlock(data.memoryError, refresh);
  } else if (!data.memoryText) {
    // '' — the profile has no MEMORY.md on this computer (the server answers empty text).
    content = emptyBlock(
      'No MEMORY.md yet',
      'The agent has not written a memory file for this profile. Ask it to remember something and it shows up here.',
    );
  } else {
    content = el(
      'div',
      {},
      el('pre', { class: 'group', style: MEMORY_PRE_STYLE, text: data.memoryText }),
      data.memoryText.length >= MEMORY_TRUNCATION_LIMIT
        ? el('div', {
            class: 'refresh-note',
            text: 'Truncated to the first 200 KB of the file.',
          })
        : null,
    );
  }

  return el('div', {}, heading, chips, content);
}

/**
 * Render the Memory page: the learned facts, the open commitments and the agent's own memory,
 * stacked. The root node is built up front so the profile pick and the error retry can swap it
 * for a fresh render in place (the root.replaceWith(await render(param)) pattern).
 * @param {string|undefined} param unused (no detail pages yet); kept for the router contract.
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  if (inflight != null) {
    // A fetch is already running (double navigation, or a profile tap during a load): show the
    // loading panel now and swap in a fresh render once the running fetch settles — the guard
    // exists to avoid a second request, not to wedge the page on a spinner.
    const loading = loadingBlock();
    const settle = () => render(param).then((fresh) => loading.replaceWith(fresh));
    inflight.then(settle, settle);
    return loading;
  }

  const root = el('div', {}, loadingBlock());
  /** Re-render this page in place, replacing the mounted root node. */
  const refresh = () => render(param).then((fresh) => root.replaceWith(fresh));

  inflight = loadPage().finally(() => {
    inflight = null;
  });
  try {
    const data = await inflight;
    root.replaceChildren(
      section(
        'Facts',
        data.facts.map((f) =>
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
        data.commitments.map((c) =>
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
      agentMemorySection(data, refresh),
    );
    return root;
  } catch (err) {
    // Retry re-runs render and swaps this root for the fresh one, so the error panel's button
    // works from inside the page.
    root.replaceChildren(errorBlock(err, refresh));
    return root;
  }
}