// The What's new page (#/whatsnew), aligned with the desktop's whatsNewPage() (showcase/panel/
// panel.js + whatsnew.json, served to the phone by /api/whatsnew with the app version from
// /api/status): one row per change — the kind chip (NEW / IMPROVED / FIXED / REMOVED), the
// date · version line and the text — with this update's changes lit first, and the '‹ 1 / N ›'
// pager at the bottom right exactly like the desktop's (its screenshot: '1 / 50').
//
// `param` is the optional 'from' version (the router's #/whatsnew/<version>): everything newer
// than it, and not newer than the app, counts as this update — the desktop reads the same
// thing from its ?from= query right after an update.
//
// Theme: the pager, the lit-row tint and the uppercase kind chips ride the styles.css
// rules added under the desktop-derived names (pager / pager-btn / pnum / pfoot /
// wn-row / wn-fresh / wn-date / wn-text / sr-only — THEME.md 'Additions'); nothing
// on this page carries an inline style anymore.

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

/** Rows per page — the desktop's paged() default (ui.per falls back to 8 until it measures). */
const PER_PAGE = 8;

/** The desktop's empty copy (panel.js paged(): empty: 'Nothing here yet.'). */
const EMPTY_COPY = 'Nothing here yet.';

/**
 * Module state (kept across visits, like the desktop's ui): the root node repaint() swaps in
 * place, the page counter, the route's 'from' version, the change log and the app version.
 */
let ui = null;

/**
 * The reads in flight (null when none). The router awaits render(), so a render that arrives
 * while a read is already running joins that request instead of firing a second one; once it
 * settles the slot clears, so the next navigation (or the retry button) refetches fresh.
 */
let inflight = null;

function createUI() {
  return { root: null, pg: 0, from: null, updates: [], version: null };
}

/** Drop every piece of module state (tests: a clean page between cases). */
export function __resetForTests() {
  ui = null;
  inflight = null;
}

// ── Pure logic (unit-tested) ────────────────────────────────────────────────────────────────

/** True when version a is newer than b (numeric, up to three parts — the desktop's later()). */
export function later(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

/**
 * True when the update is part of this one: everything since `from` (and not past the app's
 * version), else this version's own — the desktop's fresh(). An unversioned update ('Not out
 * yet') is always part of this one.
 */
export function isFresh(u, from, now) {
  return (
    u.version == null ||
    (from != null && from !== ''
      ? later(u.version, from) && !later(u.version, now)
      : u.version === now)
  );
}

/**
 * One row per change across every update: the item plus its update's version, date and the
 * fresh flag. Fresh rows sort first; the sort is stable, so the rest keep whatsnew.json's
 * newest-first order (the desktop's flatMap + sort).
 */
export function flattenUpdates(updates, from, now) {
  const rows = [];
  for (const u of Array.isArray(updates) ? updates : []) {
    const items = Array.isArray(u.items) ? u.items : [];
    for (const it of items) {
      rows.push({
        ...it,
        version: u.version ?? null,
        date: u.date ?? null,
        fresh: isFresh(u, from, now),
      });
    }
  }
  rows.sort((a, b) => (b.fresh ? 1 : 0) - (a.fresh ? 1 : 0));
  return rows;
}

/**
 * A date string as a local '7 Nov 2026' label (the desktop's day(): noon anchors it, so a
 * timezone behind UTC never slides the day back); '' for a missing or unparseable date.
 */
export function dayLabel(d) {
  if (d == null || d === '') return '';
  const at = new Date(`${d}T12:00:00`);
  if (Number.isNaN(at.getTime())) return '';
  return at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** The heading's subtitle: the lit count's sentence when this update lit rows, else the
 *  desktop's generic line ('The lit one is / The lit 3 are what's new in this update.'). */
export function litSubtitle(lit) {
  return lit > 0
    ? `The lit ${lit === 1 ? 'one is' : `${lit} are`} what's new in this update.`
    : 'Everything I changed lately, newest first.';
}

/** The page slice for rows at per per page, clamping the page index (the desktop's paged()). */
export function paginate(rows, pg, per) {
  const pages = Math.max(1, Math.ceil(rows.length / per));
  const n = Number(pg);
  const page = Math.min(Math.max(0, Number.isFinite(n) ? Math.trunc(n) : 0), pages - 1);
  return { pages, page, shown: rows.slice(page * per, page * per + per) };
}

/** The row's date · version line: '7 Nov 2026 · v0.4.0', 'Not out yet' without a version. */
export function dateLine(r) {
  return [dayLabel(r.date), r.version ? `v${r.version}` : 'Not out yet']
    .filter(Boolean)
    .join(' · ');
}

// ── Rendering ───────────────────────────────────────────────────────────────────────────────

/**
 * Render the What's new page: the heading (title + version pill + the lit subtitle), the
 * paged list of changes and the pager footer.
 * @param {string|undefined} param the optional 'from' version (the router's #/whatsnew/<v>).
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  if (ui == null) ui = createUI();
  ui.from = param != null && String(param) !== '' ? String(param) : null;
  const root = el('div', {}, loadingBlock());
  ui.root = root;
  /** Re-render this page in place, replacing the mounted root node (the retry's path). */
  const refresh = () => render(param).then((fresh) => root.replaceWith(fresh));
  if (inflight == null) {
    // One read at a time: a render that arrives while the read is running joins it instead of
    // firing a second request. The version read degrades on its own (null = no version pill,
    // generic subtitle); the change log itself fails the page, with a retry.
    inflight = Promise.all([api.whatsnew(), api.status().catch(() => null)]).finally(() => {
      inflight = null;
    });
  }
  try {
    const [newsBody, statusBody] = await inflight;
    ui.updates = Array.isArray(newsBody?.updates) ? newsBody.updates : [];
    ui.version = statusBody?.version ?? null;
    root.replaceChildren(...buildPage());
    return root;
  } catch (err) {
    root.replaceChildren(errorBlock(err, refresh));
    return root;
  }
}

/** Rebuild the mounted root from the current state (no refetch) — the house repaint. */
function repaint() {
  const root = ui?.root ?? null;
  if (root == null || root.isConnected !== true) return;
  root.replaceChildren(...buildPage());
}

/** The page body: the heading, the paged list, then the pager footer (null-free: the
 *  router feeds it straight to replaceChildren, which would stringify a null). */
function buildPage() {
  const rows = flattenUpdates(ui.updates, ui.from, ui.version);
  const lit = rows.filter((r) => r.fresh).length;
  const { pages, page, shown } = paginate(rows, ui.pg, PER_PAGE);
  ui.pg = page;
  return [
    el(
      'div',
      { class: 'view-heading' },
      el(
        'span',
        { class: 'view-heading-left' },
        el('h2', { text: "What's new" }),
        ui.version != null ? el('span', { class: 'count-pill', text: `v${ui.version}` }) : null,
      ),
    ),
    el('p', { class: 'view-note', text: litSubtitle(lit) }),
    shown.length > 0
      ? group(...shown.map(rowEl))
      : emptyBlock(EMPTY_COPY, 'What changed shows up here after the desktop app updates.'),
    footEl(pages > 1 ? pagerEl(page, pages) : null),
  ].filter((x) => x != null);
}

/** One change row: the title + kind chip, the date · version line, then the text — the
 *  desktop's .wn row in the mobileweb row house style; a fresh (lit) row gets the tint and
 *  the screen-reader 'In this update.' line. */
function rowEl(r) {
  const kind = KINDS[r.kind];
  const date = dateLine(r);
  return el(
    'div',
    { class: `row wn-row${r.fresh ? ' wn-fresh' : ''}` },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: r.title ?? '' }),
      date !== '' ? el('span', { class: 'wn-date', text: date }) : null,
      r.text ? el('span', { class: 'wn-text', text: r.text }) : null,
    ),
    el(
      'span',
      { class: 'row-side' },
      el('span', {
        class: 'chip',
        'data-tone': kind?.tone ?? null,
        text: kind?.label ?? String(r.kind ?? ''),
      }),
    ),
    r.fresh ? el('span', { class: 'sr-only', text: 'In this update.' }) : null,
  );
}

/**
 * The pager: '‹ 1 / N ›' at the bottom right (the desktop's foot(null, nav)) — the arrows
 * move the page counter and repaint.
 */
function pagerEl(page, pages) {
  /** Moves a page, clamped into range. */
  const go = (d) => {
    ui.pg = Math.min(Math.max(0, page + d), pages - 1);
    repaint();
  };
  const arrow = (glyph, d, disabled, aria) =>
    el('button', {
      class: 'pager-btn',
      type: 'button',
      text: glyph,
      'aria-label': aria,
      disabled: disabled || undefined,
      onclick: () => go(d),
    });
  return el(
    'div',
    {
      class: 'pager',
      role: 'group',
      'aria-label': `What's new: page ${page + 1} of ${pages}`,
    },
    arrow('‹', -1, page === 0, 'Previous page'),
    el('span', {
      class: 'pnum',
      text: `${page + 1} / ${pages}`,
      'aria-hidden': 'true',
    }),
    arrow('›', 1, page === pages - 1, 'Next page'),
  );
}

/** A page's footer: the arrows on the right (the desktop's foot passes no left content here);
 *  null when there is nothing to show. */
function footEl(nav) {
  if (nav == null) return null;
  return el('div', { class: 'pfoot' }, el('span', {}), nav);
}
