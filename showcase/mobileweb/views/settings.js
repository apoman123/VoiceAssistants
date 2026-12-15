// General (Settings) page (#/settings): the phone-writable toggles (sound, allowActions,
// skipAllow, learnSkills, lite) over /api/settings, plus a read-only "On this computer"
// summary of the settings only the desktop can change.

import { createApi } from '../lib/api.js';
import { el, errorBlock, group, kvRow, loadingBlock } from '../lib/ui.js';

const api = createApi();

/** The phone-writable settings in display order: [settings key, row label]. */
const TOGGLES = [
  ['sound', 'Sound effects'],
  ['allowActions', 'Allow file edits and commands'],
  ['skipAllow', 'Skip Allow prompts'],
  ['learnSkills', 'Learn skills'],
  ['lite', 'Lite mode'],
];

/**
 * One toggle row: the label on the left, an On/Off button on the right that writes the
 * flipped value, then re-renders this view by replacing its own root node.
 */
function toggleRow(key, label, current, param, root) {
  const button = el('button', {
    class: 'filter-chip',
    type: 'button',
    'aria-pressed': String(current),
    'aria-label': `${label}: ${current ? 'on' : 'off'}`,
    text: current ? 'On' : 'Off',
    onclick: async () => {
      button.disabled = true; // one write per tap; the re-render replaces the row anyway
      try {
        await api.setSettings({ [key]: !current });
      } catch {
        // The write failed; the re-render below shows the server's truth either way.
      }
      const fresh = await render(param);
      root.replaceWith(fresh);
    },
  });
  return el(
    'div',
    { class: 'row' },
    el('span', { class: 'row-main' }, el('span', { class: 'row-title', text: label })),
    el('span', { class: 'row-side' }, button),
  );
}

/** The read-only "On this computer" summary: display only, no controls (desktop-bound). */
function machineGroup(s) {
  return el(
    'div',
    { class: 'group', style: 'padding: 0.875rem' },
    el(
      'dl',
      { class: 'kv' },
      ...[
        kvRow('Where I appear', s.notch),
        kvRow('Game mode', s.gameMode == null ? 'not available' : s.gameMode ? 'on' : 'off'),
        kvRow('Open at login', s.login ? (s.login.on ? 'on' : 'off') : 'not supported'),
        kvRow('Sync', s.sync?.dir || 'not set up'),
      ].flat(),
    ),
  );
}

/** The whole page for one /api/settings body. */
function settingsBody(s, param, root) {
  return el(
    'div',
    {},
    group(...TOGGLES.map(([key, label]) => toggleRow(key, label, s[key] === true, param, root))),
    el('div', { class: 'view-heading' }, el('h2', { text: 'On this computer' })),
    machineGroup(s),
  );
}

/**
 * Render the General (Settings) view: loadingBlock() while the fetch is in flight, the
 * toggle group plus the read-only summary on success, errorBlock with retry on failure.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  const fill = async () => {
    try {
      const s = (await api.settings()) ?? {};
      root.replaceChildren(settingsBody(s, param, root));
    } catch (err) {
      // Retry re-runs render and swaps this root for the fresh one, so the error
      // panel's button works from inside the page.
      root.replaceChildren(errorBlock(err, async () => root.replaceWith(await render(param))));
    }
  };
  void fill();
  return root;
}