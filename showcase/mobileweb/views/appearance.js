// Appearance (#/appearance) — the phone mirror of the desktop panel's Appearance
// page (showcase/panel/panel.js ~4859, `appearancePage`): a **Look** tab with the
// avatar grid of every look (JARVIS, GlayOS, Ultren, Sarah, Adrian, Rita X) under
// the desktop's note "Each look has its own name and voice.", and a **Size** tab
// (Default / Small / Cursor) carrying the desktop's SIZE_TIPS.
//
// Desktop vs phone:
// - The desktop draws each tile as a live canvas Jarvis (Jarvis.ditherKit, which
//   mobileweb does not vendor) that waves on hover and cheers on pick. The phone
//   mirror carries a static glyph per look (LOOK_GLYPHS) and has no hover: the
//   tile tips render as a visible status line plus aria-labels instead.
// - The desktop reads `look`/`looks`/`size`/`sizes` from the sidecar state push
//   and writes menu actions `look:<id>` / `size:<id>`. The phone reads
//   GET /api/settings and writes POST /api/settings (lib/api.js setSettings).
// - Look selection persists server-side exactly like the desktop's (the sidecar
//   saves config.look and switches to the look's own voice); after a write this
//   view re-reads /api/settings so the server stays the single truth.
// - Touch: every tile/chip/tab is ≥ 44px (--touch-target); nothing is hover-only.

import { createApi } from '../lib/api.js';
import { el, emptyBlock, errorBlock, loadingBlock } from '../lib/ui.js';

// ─── ADAPTER — API GAP: the LAN server does not expose overlay size yet ───────
// The desktop's Size tab reads `size` + `sizes` from the sidecar state push and
// writes the menu action `size:<id>` (sidekick.mjs ~6452: config.size, saved).
// The phone's /api/settings does not carry them: readSettings (sidekick.mjs
// ~7294) omits size/sizes and SETTINGS_VALIDATORS (lan.mjs ~187) rejects `size`
// — its comment calls overlay size deliberately desktop-bound. Intended shape
// once the sidecar exposes it (gap reported to the parent agent; lib/api.js is
// not edited from here):
//   GET  /api/settings → { …, size: 'default'|'small'|'cursor',
//                          sizes: [['default','Default'], ['small','Small'], …] }
//   POST /api/settings { size: <id> } → 200 with the fresh settings
// Until then: reads fall back to the desktop's static SIZES (sidekick.mjs ~544)
// and a write surfaces the server's 400 inline in the Size tab.
function setSize(api, size) {
  return api.setSettings({ size });
}

/** The desktop's static size list (sidekick.mjs SIZES) — the read fallback. */
const FALLBACK_SIZES = [
  ['default', 'Default'],
  ['small', 'Small'],
  ['cursor', 'Cursor'],
];

/** The desktop's SIZE_TIPS (panel.js ~4719), verbatim. */
const SIZE_TIPS = {
  default: 'My full size.',
  small: 'Half my size, so I take less of your screen.',
  cursor: 'I become a little arrow pointer, like your cursor.',
};

/**
 * A decorative glyph per look id — the static mirror of the desktop's live
 * canvas tiles (LOOK_BODY: a glowing sphere, a pixel robot head, …). Looks the
 * server adds later fall back to the label's first letter.
 */
const LOOK_GLYPHS = {
  jarvis: '🌐',
  glayos: '🤖',
  ultren: '🦾',
  sarah: '👩',
  adrian: '👨',
  rita: '👩‍💼',
};

const LOOK_NOTE = 'Each look has its own name and voice.';
const SIZE_NOTE = 'How big I am on your screen.';

/** Inline layout only (THEME.md rule 1): the desktop .looks grid geometry. */
const LOOKS_GRID_STYLE =
  'display: grid; grid-template-columns: repeat(auto-fill, minmax(6.5rem, 1fr)); ' +
  'gap: 0.5rem; margin-top: 0.625rem;';
/** Inline layout only: a tile as a grid cell (the .filter-chip carries the looks). */
const LOOKTILE_STYLE =
  'display: grid; justify-items: center; align-content: center; gap: 0.25rem; ' +
  'width: 100%; min-height: var(--touch-target); padding: 0.5rem 0.375rem;';

/** Keep only well-formed [id, label] string pairs (looks and sizes share the shape). */
export function normalizeLooks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (x) =>
        Array.isArray(x) &&
        x.length >= 2 &&
        typeof x[0] === 'string' &&
        x[0] !== '' &&
        typeof x[1] === 'string',
    )
    .map(([id, label]) => [id, label]);
}

/** The server's size list when usable, else the desktop's static fallback. */
export function normalizeSizes(raw) {
  const sizes = normalizeLooks(raw);
  return sizes.length > 0 ? sizes : FALLBACK_SIZES;
}

/** Everything the page renders, derived from one /api/settings body. */
export function appearanceModel(settings) {
  const s = settings ?? {};
  const looks = normalizeLooks(s.looks);
  const look = typeof s.look === 'string' ? s.look : '';
  const sizes = normalizeSizes(s.sizes);
  // A saved size that is gone becomes 'default' — the desktop's sizeNow().
  const size = sizes.some(([x]) => x === s.size) ? s.size : 'default';
  const lookName = looks.find(([x]) => x === look)?.[1] ?? look;
  return {
    looks,
    look,
    lookName,
    sizes,
    size,
    sizeName: sizeLabel(sizes, size),
    sizeTipText: sizeTip(size),
  };
}

/** The label for one size id, falling back to the id itself. */
export function sizeLabel(sizes, id) {
  return sizes.find(([x]) => x === id)?.[1] ?? String(id);
}

/** The desktop tip for one size id ('' when unknown). */
export function sizeTip(id) {
  return SIZE_TIPS[id] ?? '';
}

/** Which tab to show: an explicit param wins, else the kept one, else Look. */
export function resolveTab(param, kept) {
  if (param === 'look' || param === 'size') return param;
  return kept === 'size' ? 'size' : 'look';
}

/** The glyph for one look: the static map, else the label's first letter. */
export function lookGlyph(id, label) {
  const first = String(label ?? '')
    .trim()
    .charAt(0)
    .toUpperCase();
  return LOOK_GLYPHS[id] ?? (first === '' ? '◉' : first);
}

/** The desktop tile tip (panel.js ~4933): what this tile says about the pick. */
export function lookTip(name, selected) {
  return selected ? `I'm ${name} now.` : `Switch me to ${name}, with ${name}'s own voice.`;
}

/** Reveal an inline error slot with the server's message from a failed write. */
export function showErr(slot, err) {
  slot.hidden = false;
  slot.textContent = err?.message ?? 'The change failed. Try again.';
}

/** Re-read /api/settings and rebuild the page; a failure swaps in the error panel. */
async function fill(ctx) {
  try {
    ctx.model = appearanceModel(await ctx.api.settings());
    ctx.root.replaceChildren(buildPage(ctx));
  } catch (err) {
    ctx.root.replaceChildren(errorBlock(err, () => fill(ctx)));
  }
}

/** The whole page: heading, tab row, then the picked tab's panel. */
function buildPage(ctx) {
  return el(
    'div',
    {},
    el('div', { class: 'view-heading' }, el('h2', { text: 'Appearance' })),
    tabBar(ctx),
    el(
      'div',
      { role: 'tabpanel', id: 'look-panel', 'aria-labelledby': `tab-${ctx.tab}` },
      ctx.tab === 'look' ? lookPanel(ctx) : sizePanel(ctx),
    ),
  );
}

/** The Look/Size tab row (the desktop's tabRow, mode-btn styling per THEME.md). */
function tabBar(ctx) {
  const tab = (id, label) =>
    el('button', {
      class: ctx.tab === id ? 'mode-btn active' : 'mode-btn',
      type: 'button',
      role: 'tab',
      id: `tab-${id}`,
      'aria-selected': String(ctx.tab === id),
      'aria-controls': 'look-panel',
      style: 'min-height: var(--touch-target);',
      text: label,
      onclick: () => ctx.pickTab(id),
    });
  return el(
    'div',
    {
      role: 'tablist',
      'aria-label': 'Appearance',
      style: 'display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 0.75rem;',
    },
    tab('look', 'Look'),
    tab('size', 'Size'),
  );
}

/** The Look tab: the note, the tile grid, the status line, an error slot. */
function lookPanel(ctx) {
  const model = ctx.model;
  if (model.looks.length === 0) {
    return emptyBlock('No looks', 'The desktop did not list any looks.');
  }
  const err = el('div', { class: 'chat-error', style: 'margin-top: 0.625rem', hidden: true });
  const grid = el(
    'div',
    { class: 'looks', role: 'group', 'aria-label': 'Look', style: LOOKS_GRID_STYLE },
    ...model.looks.map(([id, name]) => lookTile(ctx, model, id, name, err)),
  );
  return el(
    'div',
    { class: 'group', style: 'padding: 0.875rem' },
    el('p', { class: 'row-meta', style: 'margin: 0', text: LOOK_NOTE }),
    grid,
    el('p', {
      class: 'row-meta',
      style: 'margin: 0.625rem 0 0',
      text: model.lookName ? lookTip(model.lookName, true) : 'Pick a look.',
    }),
    err,
  );
}

/** One look tile: glyph + name, aria-pressed = selected, ≥ 44px, tip as label. */
function lookTile(ctx, model, id, name, err) {
  const selected = model.look === id;
  const tile = el(
    'button',
    {
      class: 'filter-chip looktile',
      type: 'button',
      'data-look': id,
      'aria-pressed': String(selected),
      'aria-label': lookTip(name, selected),
      style: LOOKTILE_STYLE,
      onclick: () => pickLook(ctx, id, tile, err),
    },
    el('span', { class: 'tab-glyph', 'aria-hidden': 'true', text: lookGlyph(id, name) }),
    el('span', { class: 'row-title', text: name }),
  );
  return tile;
}

/** One size chip: the label, the tip in the aria-label, pressed = selected. */
function sizeChip(ctx, model, id, label, err) {
  const selected = model.size === id;
  const tip = sizeTip(id);
  const chip = el('button', {
    class: 'filter-chip',
    type: 'button',
    'data-size': id,
    'aria-pressed': String(selected),
    'aria-label': tip === '' ? label : `${label}. ${tip}`,
    text: label,
    onclick: () => pickSize(ctx, id, chip, err),
  });
  return chip;
}

/** The Size tab: the note, the chips, the selected size's tip, an error slot. */
function sizePanel(ctx) {
  const model = ctx.model;
  const err = el('div', { class: 'chat-error', style: 'margin-top: 0.625rem', hidden: true });
  const chips = model.sizes.map(([id, label]) => sizeChip(ctx, model, id, label, err));
  return el(
    'div',
    { class: 'group', style: 'padding: 0.875rem' },
    el('p', { class: 'row-meta', style: 'margin: 0', text: SIZE_NOTE }),
    el(
      'div',
      { class: 'filter-chips', role: 'group', 'aria-label': 'Size', style: 'margin: 0.625rem 0 0' },
      ...chips,
    ),
    el('p', {
      class: 'row-meta',
      style: 'margin: 0.625rem 0 0',
      text: model.sizeTipText || model.sizeName,
    }),
    err,
  );
}

/** Pick a look: no-op on the current one, else write + re-read (desktop parity). */
async function pickLook(ctx, id, tile, err) {
  if (ctx.model.look === id) return;
  tile.disabled = true;
  try {
    await ctx.api.setSettings({ look: id });
    await fill(ctx); // re-read: the server is the truth, like the desktop's state push
  } catch (e) {
    showErr(err, e);
    tile.disabled = false;
  }
}

/** Pick a size: no-op on the current one, else write through the adapter + re-read. */
async function pickSize(ctx, id, chip, err) {
  if (ctx.model.size === id) return;
  chip.disabled = true;
  try {
    await setSize(ctx.api, id);
    await fill(ctx);
  } catch (e) {
    showErr(err, e);
    chip.disabled = false;
  }
}

/**
 * Build one Appearance view instance. `api` is injectable for tests; the module
 * below wires the singleton the router calls.
 * @param {{ api?: object }} [deps]
 */
export function createAppearance({ api: client = createApi() } = {}) {
  let keptTab = 'look'; // the desktop keeps ui.tabs.appearance between renders
  return {
    /**
     * Render the view. `param` may name the opening tab ('look' | 'size').
     * @param {string|undefined} param
     * @returns {Promise<HTMLElement>} a DOM node for the router to mount
     */
    async render(param) {
      const root = el('div', {}, loadingBlock());
      const ctx = { root, api: client, tab: resolveTab(param, keptTab), model: null };
      ctx.pickTab = (id) => {
        keptTab = id;
        ctx.tab = id;
        root.replaceChildren(buildPage(ctx));
      };
      void fill(ctx);
      return root;
    },
  };
}

const instance = createAppearance();

/**
 * Render the Appearance view (the router's entry point).
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  return instance.render(param);
}
