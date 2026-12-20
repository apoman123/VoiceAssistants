// The Memory page (#/memory), aligned with the desktop Memory page (showcase/panel/panel.js:
// memory() + factList() + commitList() + hermesMemTab()): three tabs — What I remember,
// Commitments and Agent memory — one at a time, each list paged '‹ 1 / N ›' like the desktop.
//
// Use cases mirrored from the desktop:
//   Facts       search once there is more than a page (it looks through all of them, the pages
//               follow the matches, Escape clears), Forget on every row and Forget everything
//               in the footer. Every write asks first: the desktop arms an in-place Confirm,
//               the mobile twin uses the house two-step confirm block (lib/cronform.js).
//   Commitments Done and Drop per row (each asking first, like the desktop's armed icons), the
//               'Overdue ·' styling and the repeat suffix on the when label, 'N open' in the
//               footer.
//   Agent memory the profile pick (filter chips — the mobileweb twin of the desktop's select)
//               over the picked profile's MEMORY.md, read when the tab opens (desktop:
//               ensureHermesMem, with the hmemSeq stale-reply guard) and degrading per-section.
//
// Writes: the desktop performs Forget / Forget everything / Done / Drop over the panel's
// websocket (sidekick.mjs ids 'forget:<id>', 'forgetall:yes', 'done:<id>', 'drop:<id>'). The LAN
// REST API has no memory routes yet and lib/api.js is owned elsewhere, so this view carries ONE
// clearly-marked adapter (memoryWrite + WRITE_ROUTES below) that posts to the routes the LAN
// server is expected to grow. Swap it for the lib/api.js helper when that lands — nothing else
// in the view changes.
//
// Theme: the tab strip, pager, footer, MEMORY.md pre and the overdue tint ride the
// styles.css rules added under the desktop-derived names (mem-tabs / mem-tab /
// mem-file / pfoot / pager / pager-btn / pnum / usage / row-late — THEME.md
// 'Additions'). Only the row-text wrap overrides stay inline (layout, the
// settings.js precedent).

import { confirmReducer, createConfirmState, normalizeFormError } from '../lib/cronform.js';
import { createApi } from '../lib/api.js';
import { el, emptyBlock, errorBlock, group, loadingBlock } from '../lib/ui.js';

const api = createApi();

/** The three tabs, in the desktop's order and labels (panel.js memory()). */
const TABS = [
  ['facts', 'What I remember'],
  ['commits', 'Commitments'],
  ['hermes', 'Agent memory'],
];

/** Rows per page — the desktop's paged() default (ui.per falls back to 8 until it measures). */
const PER_PAGE = 8;

/** What each list says when it has nothing to show yet (the desktop's EMPTY is 'Nothing yet…'). */
const EMPTY_MESSAGES = {
  facts: 'Tell the agent something about yourself and it learns it here.',
  commits: 'Ask the agent to remember a task and the open commitment shows up here.',
};

/** The confirm verbs, one per write kind (the desktop's armed labels). */
const CONFIRM_VERBS = {
  forget: 'Forget',
  'forget-all': 'Forget everything',
  done: 'Done',
  drop: 'Drop',
};

/** The server caps MEMORY.md at 200 KB (it slices the text); say so when the cap bit. */
const MEMORY_TRUNCATION_LIMIT = 200_000;

/** Long-form row text wraps instead of ellipsizing (the desktop's list rows wrap too).
 *  Layout-only, so it rides inline like the settings page's hints (§4.1); everything
 *  else the page drew inline (tabs, pager, footer, the MEMORY.md pre, the overdue
 *  tint) lives in styles.css now — THEME.md 'Additions'. */
const WRAP_STYLE = 'white-space: normal; overflow: visible; text-overflow: clip;';

/**
 * Module state, created on the first render and kept across visits (like the desktop's ui):
 * the picked tab, the facts search + page counters, the two-step confirm, the outcome note,
 * the last page read, the Agent memory cache and the root node repaint() swaps in place.
 */
let ui = null;

/**
 * The profile picked in the Agent memory tab, or null to auto-pick: the profile the CLI
 * marks current, else the first. Module state, so the pick survives the in-place re-renders
 * (and a later visit to the page) and falls back to auto-pick when the profile goes away.
 */
let pickedProfile = null;

/**
 * The page read in flight (null when none). The router awaits render(), so a render that
 * arrives while a read is already running joins that request instead of firing a second one;
 * once it settles the slot clears, so the next navigation (or the retry button) refetches fresh.
 */
let inflight = null;

/** A fresh Agent memory cache slot (nothing read yet). */
function freshHermes() {
  return { profile: null, text: null, error: null, fetching: false, settled: false };
}

function createUI() {
  return {
    root: null,
    refresh: null, // the mounted root's full re-render (the section retries' path)
    param: undefined,
    tab: 'facts',
    q: '',
    pg: { facts: 0, commits: 0 },
    confirm: createConfirmState(),
    note: null, // { text, tone } — the write outcome note (the abilities house pattern)
    busy: null, // the write in flight: the asking { kind, id, label } | null
    facts: [],
    commitments: [],
    profiles: [],
    profilesError: null,
    hermes: freshHermes(),
    hermesSeq: 0, // request counter for the MEMORY.md read (stale replies are dropped)
    refs: null, // { listBox, footBox } — the facts list's swap targets (search keeps focus)
  };
}

/** Drop every piece of module state (tests: a clean page between cases). */
export function __resetForTests() {
  ui = null;
  pickedProfile = null;
  inflight = null;
}

// ── Pure logic (unit-tested) ────────────────────────────────────────────────────────────────

/** The facts a search query hits (case-insensitive substring; '' shows everything). */
export function filterFacts(facts, q) {
  const query = String(q ?? '')
    .trim()
    .toLowerCase();
  if (query === '') return facts.slice();
  return facts.filter((x) =>
    String(x.text ?? '')
      .toLowerCase()
      .includes(query),
  );
}

/** The page count for count rows at per per page (never below 1 — the desktop's paged()). */
export function pageCount(count, per) {
  return Math.max(1, Math.ceil(count / per));
}

/** Clamp a page index into 0..pages-1 (a stale index after a refetch lands on the last page). */
export function clampPage(pg, pages) {
  const n = Number(pg);
  if (!Number.isFinite(n)) return 0;
  return Math.min(Math.max(0, Math.trunc(n)), Math.max(0, pages - 1));
}

/**
 * The commitment's when label, as the desktop builds it (sidekick fmtWhen + repeatLabel): the
 * due as a local 'Sat, 20 Dec 10:30 AM' (seconds only when the due carries them), the repeat
 * rule after ' · repeats ', '' when there is no due. Overdue is the row's business, not the
 * label's — the row prefixes 'Overdue · ' and styles it red, like the desktop's small.late.
 */
export function whenLabel(due, repeat) {
  const ms = Number(due);
  if (due == null || due === '' || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const when = d.toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    ...(d.getSeconds() ? { second: '2-digit' } : {}),
  });
  const rep = repeatSuffix(repeat);
  return rep === '' ? when : `${when}${rep}`;
}

/**
 * ' · repeats <rule>' for a repeat rule, '' without one. A day list ('mon,wed,fri') is title
 * -cased like the desktop's repeatLabel; any other rule shows as it is stored.
 */
export function repeatSuffix(repeat) {
  if (repeat == null) return '';
  const raw = String(repeat).trim();
  if (raw === '') return '';
  const days = raw
    .toLowerCase()
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  if (days.length > 0 && days.every((d) => DAYS.includes(d))) {
    return ` · repeats ${days.map((d) => d[0].toUpperCase() + d.slice(1)).join(', ')}`;
  }
  return ` · repeats ${raw}`;
}

/** True when an open commitment's due has passed (the desktop's x.overdue). */
export function isOverdue(c) {
  const ms = Number(c?.due);
  return c?.due != null && c.due !== '' && Number.isFinite(ms) && ms < Date.now();
}

/**
 * The profile the Agent memory tab reads: the user's pick while it still exists in the
 * list, else the profile marked current, else the first one; null when there are none.
 */
export function resolveProfile(profiles) {
  if (profiles.length === 0) return null;
  if (pickedProfile != null && profiles.some((p) => p.name === pickedProfile)) return pickedProfile;
  const auto = profiles.find((p) => p.current) ?? profiles[0];
  return auto?.name ?? null;
}

/** The outcome note for a finished write — the desktop's spoken confirmation, as a note. */
export function writeNote(kind, label, count) {
  const named = label == null || String(label) === '' ? '' : ` "${label}"`;
  switch (kind) {
    case 'forget':
      return `Forgot${named}.`;
    case 'forget-all': {
      const n = Number.isFinite(Number(count)) ? Number(count) : 0;
      return `Forgot ${n} thing${n === 1 ? '' : 's'}.`;
    }
    case 'done':
      return `Done${named}.`;
    case 'drop':
      return `Dropped${named}.`;
    default:
      return 'Done.';
  }
}

// ── The write adapter (V7a) — the LAN API has no memory writes yet ─────────────────────────
// The desktop performs these four writes over the panel websocket (sidekick.mjs). lan.mjs
// exposes only the two reads and lib/api.js is owned elsewhere, so the view carries one
// clearly-marked adapter: it posts, with the api client's Bearer token, to the verb-suffixed
// routes the LAN server is expected to grow (the /api/hermes/sessions/<id>/delete shape).
// Replace this one function with the lib/api.js helper when that lands.
const WRITE_ROUTES = {
  forget: (id) => `/memory/facts/${encodeURIComponent(String(id))}/forget`,
  'forget-all': () => '/memory/forget-all',
  done: (id) => `/memory/commitments/${encodeURIComponent(String(id))}/done`,
  drop: (id) => `/memory/commitments/${encodeURIComponent(String(id))}/drop`,
};

/** POST one memory write through the adapter; rejects with the { code, message, status } shape. */
async function memoryWrite(kind, id) {
  const route = WRITE_ROUTES[kind];
  if (route == null) throw new Error(`Unknown memory write "${kind}".`);
  const stored = api.getDesktopUrl();
  const base =
    stored ?? (typeof location !== 'undefined' ? String(location.origin) : 'http://localhost');
  const headers = { Accept: 'application/json' };
  const token = api.getToken();
  if (token != null) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(`${String(base).replace(/\/+$/, '')}/api${route(id)}`, {
      method: 'POST',
      headers,
    });
  } catch {
    const e = new Error('Could not reach the desktop server.');
    e.code = 'network';
    e.status = 0;
    throw e;
  }
  const text = await res.text().catch(() => '');
  let body = null;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    body = null; // an unparseable answer on a 2xx is fine: the refetch below is the truth
  }
  if (!res.ok) {
    const serverError =
      body != null && typeof body === 'object' && body.error != null ? body.error : null;
    const e = new Error(
      serverError != null && serverError.message != null
        ? String(serverError.message)
        : `Request failed (${res.status}).`,
    );
    e.code =
      serverError != null && serverError.code != null
        ? String(serverError.code)
        : `http_${res.status}`;
    e.status = res.status;
    throw e;
  }
  return body;
}

// ── Data ────────────────────────────────────────────────────────────────────────────────────

/**
 * Fetch everything the page shows. A facts/commitments failure fails the whole page (the
 * desktop's pushed state simply would not have arrived); the profiles read is captured per
 * -section instead, so the Agent memory tab can degrade on its own — a desktop without Hermes
 * still shows its facts. Facts come back newest-first, as the desktop shows them (the LAN
 * route answers in store order; panel.js reverses).
 */
async function loadPageData() {
  const profilesPromise = api.profiles().then(
    (body) => ({ profiles: Array.isArray(body?.profiles) ? body.profiles : [] }),
    (error) => ({ error }),
  );
  const [factsBody, commitmentsBody, profilesRes] = await Promise.all([
    api.memoryFacts(),
    api.memoryCommitments(),
    profilesPromise,
  ]);
  return {
    facts: (Array.isArray(factsBody?.facts) ? factsBody.facts : []).slice().reverse(),
    commitments: Array.isArray(commitmentsBody?.commitments) ? commitmentsBody.commitments : [],
    profiles: profilesRes.error != null ? [] : profilesRes.profiles,
    profilesError: profilesRes.error ?? null,
  };
}

/** Adopt one page read into the state (the initial load and the post-write refetch share it). */
function adoptPageData(data) {
  ui.facts = data.facts;
  ui.commitments = data.commitments;
  ui.profiles = data.profiles;
  ui.profilesError = data.profilesError;
}

/** Refetch the page's lists after a write and repaint (a failure lands as the note). */
async function reloadPageData() {
  try {
    adoptPageData(await loadPageData());
  } catch (err) {
    ui.note = { text: normalizeFormError(err).message, tone: 'error' };
  }
  repaint();
}

// ── Rendering ───────────────────────────────────────────────────────────────────────────────

/**
 * Render the Memory page: the tab strip over the picked tab's panel. The root node is built
 * up front so the tab picks, the search and the error retry can swap it for a fresh render in
 * place (the root.replaceWith(await render(param)) pattern).
 * @param {string|undefined} param unused (no detail pages yet); kept for the router contract.
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  if (ui == null) ui = createUI();
  ui.param = param;
  const root = el('div', {}, loadingBlock());
  ui.root = root;
  /** Re-render this page in place, replacing the mounted root node. */
  const refresh = () => render(param).then((fresh) => root.replaceWith(fresh));
  ui.refresh = refresh;
  if (inflight == null) {
    inflight = loadPageData().finally(() => {
      inflight = null;
    });
  }
  try {
    adoptPageData(await inflight);
    root.replaceChildren(...buildPage());
    return root;
  } catch (err) {
    // Retry re-runs render and swaps this root for the fresh one, so the error panel's button
    // works from inside the page.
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

/** The page body: the tab strip, then the picked tab's panel (one at a time, as the desktop). */
function buildPage() {
  return [tabStrip(), tabPanel()];
}

/** The tab strip: the desktop's tabRow, touch-adapted — a scrollable chip row, one tab lit. */
function tabStrip() {
  return el(
    'div',
    { class: 'mem-tabs', role: 'tablist', 'aria-label': 'Memory' },
    ...TABS.map(([id, label]) =>
      el('button', {
        class: 'mem-tab',
        type: 'button',
        role: 'tab',
        id: `tab-${id}`,
        'aria-selected': String(ui.tab === id),
        'aria-controls': 'mem-panel',
        text: label,
        onclick: () => pickTab(id),
      }),
    ),
  );
}

/** Pick a tab (the desktop's tabRow pick): the pending confirm belongs to the old tab's rows. */
function pickTab(id) {
  if (ui.tab === id) return;
  ui.tab = id;
  ui.confirm = createConfirmState();
  ui.note = null;
  ui.refs = null;
  repaint();
}

/** The picked tab's panel. */
function tabPanel() {
  if (ui.tab === 'commits') return commitPanel();
  if (ui.tab === 'hermes') return hermesPanel();
  return factPanel();
}

/** The panel wrapper every tab's content sits in (the desktop's #mem-panel tabpanel). */
function panelShell(...children) {
  return el(
    'div',
    {
      class: 'mem-panel',
      id: 'mem-panel',
      role: 'tabpanel',
      'aria-labelledby': `tab-${ui.tab}`,
    },
    ...children,
  );
}

// ── What I remember (facts) ─────────────────────────────────────────────────────────────────

/**
 * The facts tab: the search (once there is more than a page — it looks through all of them,
 * and the pages follow the matches), the paged list with Forget on every row, then the footer
 * — Forget everything on the left, the pager on the right (the desktop's factList + foot).
 */
function factPanel() {
  const hits = filterFacts(ui.facts, ui.q);
  const pages = pageCount(hits.length, PER_PAGE);
  const pg = clampPage(ui.pg.facts, pages);
  ui.pg.facts = pg;
  const search = ui.facts.length > PER_PAGE || ui.q.trim() !== '' ? factSearchField() : null;
  const listBox = el('div', { class: 'group', id: 'facts-box' }, ...factsListInner(hits, pg));
  const footBox = el('div', { id: 'facts-foot' }, ...toArray(factFootInner(pages)));
  ui.refs = { listBox, footBox };
  return panelShell(
    search,
    listBox,
    footBox,
    ui.note != null ? noteEl() : null,
    (ui.confirm.mode === 'asking' && ui.confirm.asking?.kind === 'forget-all') ||
      busyAsking('forget-all', '')
      ? writeConfirmEl()
      : null,
  );
}

/** The list's rows for one page (or the empty panel) — rebuilt around the search field. */
function factsListInner(hits, pg) {
  if (hits.length === 0) {
    const q = ui.q.trim();
    return q === ''
      ? [emptyBlock('Nothing yet', EMPTY_MESSAGES.facts)]
      : [emptyBlock('No match', `No match for "${q}".`)];
  }
  const shown = hits.slice(pg * PER_PAGE, pg * PER_PAGE + PER_PAGE);
  return shown.map(factRow);
}

/** The footer's content: Forget everything (when there is something to forget) + the pager. */
function factFootInner(pages) {
  const left =
    ui.facts.length > 0
      ? el('button', {
          class: 'ability-btn ability-btn-danger',
          type: 'button',
          text: 'Forget everything',
          'aria-label': `Forget all ${ui.facts.length} things I remember`,
          disabled: ui.busy != null || undefined,
          onclick: () => askWrite('forget-all', '', ''),
        })
      : null;
  const nav = pages > 1 ? pagerEl('facts', ui.pg.facts, pages, 'What I remember') : null;
  return footEl(left, nav);
}

/**
 * Redraws just the facts list and its footer, so the search field keeps its focus and caret
 * (the desktop's refreshFacts). A stale reference falls back to the full repaint.
 */
function refreshFactsList() {
  const refs = ui?.refs ?? null;
  if (refs == null || refs.listBox == null || refs.listBox.isConnected !== true) {
    repaint();
    return;
  }
  const hits = filterFacts(ui.facts, ui.q);
  const pages = pageCount(hits.length, PER_PAGE);
  const pg = clampPage(ui.pg.facts, pages);
  ui.pg.facts = pg;
  refs.listBox.replaceChildren(...factsListInner(hits, pg));
  refs.footBox.replaceChildren(...toArray(factFootInner(pages)));
}

/**
 * The facts search field (the desktop's #find-facts): data-k so the router's focus restore
 * finds it after a navigation re-render; Escape clears the query, like the desktop's.
 */
function factSearchField() {
  return el('input', {
    class: 'search-field',
    type: 'search',
    id: 'find-facts',
    'data-k': 'find-facts',
    value: ui.q,
    placeholder: `Search ${ui.facts.length} memories`,
    'aria-label': 'Search what I remember',
    autocomplete: 'off',
    spellcheck: 'false',
    oninput: (e) => {
      ui.q = e.target.value;
      ui.pg.facts = 0;
      refreshFactsList();
    },
    onkeydown: (e) => {
      if (e.key === 'Escape' && ui.q !== '') {
        e.preventDefault();
        ui.q = '';
        e.target.value = '';
        ui.pg.facts = 0;
        refreshFactsList();
      }
    },
  });
}

/** One fact row: the text and Forget (the desktop's row + armed 'x'; mobile asks first). */
function factRow(f) {
  return el(
    'div',
    { class: 'mem-row' },
    el(
      'div',
      { class: 'row' },
      el(
        'span',
        { class: 'row-main' },
        el('span', {
          class: 'row-title',
          text: f.text ?? '',
          title: f.text ?? '',
          style: WRAP_STYLE,
        }),
      ),
      el(
        'span',
        { class: 'row-side' },
        el('button', {
          class: 'ability-btn ability-btn-danger',
          type: 'button',
          text: 'Forget',
          'aria-label': `Forget: ${f.text ?? ''}`,
          disabled: ui.busy != null || undefined,
          onclick: () => askWrite('forget', String(f.id ?? ''), f.text ?? ''),
        }),
      ),
    ),
    confirmAsking('forget', f.id) || busyAsking('forget', f.id) ? writeConfirmEl() : null,
  );
}

// ── Commitments ─────────────────────────────────────────────────────────────────────────────

/**
 * The Commitments tab: the paged list with Done and Drop per row, then the footer — 'N open'
 * on the left, the pager on the right (the desktop's commitList + foot).
 */
function commitPanel() {
  const items = ui.commitments;
  const pages = pageCount(items.length, PER_PAGE);
  const pg = clampPage(ui.pg.commits, pages);
  ui.pg.commits = pg;
  const shown = items.slice(pg * PER_PAGE, pg * PER_PAGE + PER_PAGE);
  return panelShell(
    shown.length > 0
      ? group(...shown.map(commitRow))
      : emptyBlock('Nothing yet', EMPTY_MESSAGES.commits),
    footEl(
      items.length > 0 ? el('p', { class: 'usage', text: `${items.length} open` }) : null,
      pages > 1 ? pagerEl('commits', pg, pages, 'Commitments') : null,
    ),
    ui.note != null ? noteEl() : null,
  );
}

/** One commitment row: the text with its when label ('Overdue ·' red when the due has
 *  passed, as the desktop styles it), then Done and Drop — each asking first. */
function commitRow(c) {
  const overdue = isOverdue(c);
  const when = whenLabel(c.due, c.repeat);
  return el(
    'div',
    { class: 'mem-row' },
    el(
      'div',
      { class: 'row' },
      el(
        'span',
        { class: 'row-main' },
        el('span', {
          class: 'row-title',
          text: c.text ?? '',
          title: c.text ?? '',
          style: WRAP_STYLE,
        }),
        when !== ''
          ? el('span', {
              // The overdue tint rides .row-late (the desktop's small.late) — a token
              // class, never an inline color (§4.1).
              class: overdue ? 'row-meta row-late' : 'row-meta',
              text: overdue ? `Overdue · ${when}` : when,
              style: WRAP_STYLE,
            })
          : null,
      ),
      el(
        'span',
        { class: 'row-side' },
        el('button', {
          class: 'ability-btn',
          type: 'button',
          text: 'Done',
          'aria-label': `Done: ${c.text ?? ''}`,
          disabled: ui.busy != null || undefined,
          onclick: () => askWrite('done', String(c.id ?? ''), c.text ?? ''),
        }),
        el('button', {
          class: 'ability-btn ability-btn-danger',
          type: 'button',
          text: 'Drop',
          'aria-label': `Drop: ${c.text ?? ''}`,
          disabled: ui.busy != null || undefined,
          onclick: () => askWrite('drop', String(c.id ?? ''), c.text ?? ''),
        }),
      ),
    ),
    confirmAsking('done', c.id) ||
      confirmAsking('drop', c.id) ||
      busyAsking('done', c.id) ||
      busyAsking('drop', c.id)
      ? writeConfirmEl()
      : null,
  );
}

// ── Agent memory (the desktop's hermesMemTab) ───────────────────────────────────────────────

/**
 * Request the picked profile's MEMORY.md; a no-op while that profile is already held (reading
 * or settled). The desktop's ensureHermesMem: the pick defaults to the profile the CLI marks
 * current, and the file is read when the tab opens — never on every page load.
 */
function ensureHermes(profile) {
  const want = profile ?? resolveProfile(ui.profiles) ?? '';
  if (want === '') return;
  const held = ui.hermes;
  if (held.profile === want && (held.fetching || held.settled)) return;
  ui.hermesSeq += 1;
  const seq = ui.hermesSeq;
  ui.hermes = { profile: want, text: null, error: null, fetching: true, settled: false };
  api.hermesMemory(want).then(
    (body) => {
      // A stale reply (another profile was picked meanwhile) is dropped — the desktop's hmemSeq.
      if (ui == null || seq !== ui.hermesSeq) return;
      ui.hermes = {
        profile: want,
        text: typeof body?.text === 'string' ? body.text : '',
        error: null,
        fetching: false,
        settled: true,
      };
      repaint();
    },
    (error) => {
      if (ui == null || seq !== ui.hermesSeq) return;
      ui.hermes = { profile: want, text: null, error, fetching: false, settled: true };
      repaint();
    },
  );
}

/** The Agent memory tab's retry: drop the held slot and read the picked profile again. */
function retryHermes() {
  ui.hermes = freshHermes();
  ensureHermes();
  repaint();
}

/**
 * The Agent memory tab: the heading and the desktop's subtitle, the profile pick (filter
 * chips — one tap each, the picked one aria-pressed) and the picked profile's MEMORY.md in a
 * scrollable pre. Degrades on its own: a failed profiles or memory read renders an errorBlock
 * (with retry) inside the tab instead of failing the whole page.
 */
function hermesPanel() {
  ensureHermes(); // fires the read when the cache does not match the pick; a no-op otherwise
  const chips =
    ui.profilesError == null && ui.profiles.length > 0
      ? el(
          'div',
          { class: 'filter-chips' },
          ...ui.profiles.map((p) =>
            el('button', {
              class: 'filter-chip',
              type: 'button',
              // el() skips boolean props, so the pressed state rides as a string for the CSS
              // selector .filter-chip[aria-pressed='true'].
              'aria-pressed': String(p.name === resolveProfile(ui.profiles)),
              text: p.current ? `${p.name} · current` : p.name,
              onclick: () => {
                if (p.name === resolveProfile(ui.profiles)) return;
                pickedProfile = p.name;
                ensureHermes(p.name);
                repaint();
              },
            }),
          ),
        )
      : null;

  let content;
  if (ui.profilesError != null) {
    content = errorBlock(ui.profilesError, () => ui.refresh());
  } else if (ui.profiles.length === 0) {
    content = emptyBlock('No profiles', 'No Hermes profiles on this computer yet.');
  } else if (ui.hermes.error != null) {
    content = errorBlock(ui.hermes.error, retryHermes);
  } else if (ui.hermes.fetching || ui.hermes.text == null) {
    content = el('p', { class: 'view-note', text: 'Reading the memory file…' });
  } else if (ui.hermes.text === '') {
    // The profile has no MEMORY.md on this computer (the server answers empty text).
    content = emptyBlock(
      'No MEMORY.md yet',
      'The agent has not written a memory file for this profile. Ask it to remember something and it shows up here.',
    );
  } else {
    content = el(
      'div',
      {},
      el('pre', { class: 'group mem-file', text: ui.hermes.text }),
      ui.hermes.text.length >= MEMORY_TRUNCATION_LIMIT
        ? el('div', {
            class: 'refresh-note',
            text: 'Truncated to the first 200 KB of the file.',
          })
        : null,
    );
  }

  return panelShell(
    el(
      'div',
      { class: 'view-heading' },
      el('span', { class: 'view-heading-left' }, el('h2', { text: 'Agent memory' })),
    ),
    el('p', {
      class: 'view-note',
      text: 'What the Hermes agent remembers. Pick a profile to read its MEMORY.md.',
    }),
    chips,
    content,
  );
}

// ── Shared chrome: writes, notes, pager, footer ─────────────────────────────────────────────

/** True when the two-step confirm is asking about this write (the house confirm state). */
function confirmAsking(kind, id) {
  return (
    ui.confirm.mode === 'asking' &&
    ui.confirm.asking != null &&
    ui.confirm.asking.kind === kind &&
    ui.confirm.asking.id === String(id ?? '')
  );
}

/**
 * True when this write is the one in flight. The confirm state machine drops the asking item
 * when it turns to 'confirmed', so the busy write keeps its confirm block up (reading
 * 'Working…') from ui.busy instead.
 */
function busyAsking(kind, id) {
  return ui.busy != null && ui.busy.kind === kind && ui.busy.id === String(id ?? '');
}

/** Ask the two-step confirm for one write — the confirm names the item (desktop: armed asks). */
function askWrite(kind, id, label) {
  if (ui.busy != null) return;
  ui.confirm = confirmReducer(ui.confirm, { type: 'ask', kind, id, label });
  ui.note = null;
  repaint();
}

/** The inline confirm for the asking write (the house cron-confirm block, desktop: the armed
 *  'Confirm' in place): names the item and says the change cannot be undone. While the write
 *  is in flight (ui.busy) it stays up, reading 'Working…' with everything disabled. */
function writeConfirmEl() {
  const asking = ui.busy ?? ui.confirm.asking;
  const verb = CONFIRM_VERBS[asking.kind] ?? 'Confirm';
  const text =
    asking.kind === 'forget-all'
      ? `Forget all ${ui.facts.length} thing${ui.facts.length === 1 ? '' : 's'} the agent remembers? This cannot be undone.`
      : `${verb} "${asking.label}"? This cannot be undone.`;
  return el(
    'div',
    { class: 'cron-confirm mem-confirm', role: 'alert' },
    el('p', { class: 'cron-confirm-text', text }),
    el(
      'div',
      { class: 'cron-confirm-buttons' },
      el('button', {
        class: 'ability-btn ability-btn-danger',
        type: 'button',
        text: ui.busy != null ? 'Working…' : verb,
        disabled: ui.busy != null || undefined,
        onclick: () => void runWrite(),
      }),
      el('button', {
        class: 'ability-btn',
        type: 'button',
        text: 'Keep',
        disabled: ui.busy != null || undefined,
        onclick: () => {
          ui.confirm = confirmReducer(ui.confirm, { type: 'cancel' });
          repaint();
        },
      }),
    ),
  );
}

/**
 * The confirm's second tap: perform the write through the adapter, then refetch the page —
 * the desktop's store is the truth (the desktop refreshes its pushed state after every write).
 */
async function runWrite() {
  const asking = ui.confirm.asking;
  if (asking == null || ui.busy != null) return;
  const count = ui.facts.length; // the forget-all note counts what was there before the write
  ui.busy = asking;
  ui.note = null;
  ui.confirm = confirmReducer(ui.confirm, { type: 'confirm' });
  repaint();
  try {
    await memoryWrite(asking.kind, asking.id);
    ui.busy = null;
    ui.confirm = createConfirmState();
    ui.note = { text: writeNote(asking.kind, asking.label, count), tone: 'ok' };
    await reloadPageData();
  } catch (err) {
    ui.busy = null;
    ui.confirm = createConfirmState();
    ui.note = { text: normalizeFormError(err).message, tone: 'error' };
    repaint();
  }
}

/** The outcome note (the abilities house pattern: .ability-note with its tone). */
function noteEl() {
  return el('div', {
    class: 'ability-note',
    'data-tone': ui.note.tone ?? 'info',
    text: ui.note.text,
  });
}

/**
 * The prev/next arrows and the '1 / N' page number (the desktop's pager, touch-sized). Facts
 * pages repaint around the search field so its focus and caret survive; the rest repaint.
 */
function pagerEl(key, pg, pages, label) {
  /** Moves a page, clamped into range. */
  const go = (d) => {
    ui.pg[key] = clampPage(pg + d, pages);
    if (key === 'facts') refreshFactsList();
    else repaint();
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
      'aria-label': `${label}: page ${pg + 1} of ${pages}`,
    },
    arrow('‹', -1, pg === 0, 'Previous page'),
    el('span', {
      class: 'pnum',
      text: `${pg + 1} / ${pages}`,
      'aria-hidden': 'true',
    }),
    arrow('›', 1, pg === pages - 1, 'Next page'),
  );
}

/** A page's footer: something about the whole list on the left, the arrows on the right;
 *  null when both are empty (the desktop's foot). */
function footEl(left, nav) {
  if (left == null && nav == null) return null;
  return el('div', { class: 'pfoot' }, left ?? el('span', {}), nav);
}

/** Wrap a possibly-null footer child for replaceChildren/spread. */
function toArray(x) {
  return x == null ? [] : [x];
}
