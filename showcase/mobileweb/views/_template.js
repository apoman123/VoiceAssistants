// Template for a new view module.
//
// A view module is an ES module under views/ that the router can call. It
// may import:
//   - ../lib/ui.js      — shared DOM helpers (el, group, kvRow, stateBlock,
//                         errorBlock, emptyBlock, loadingBlock, isUnauthorized)
//   - ../lib/api.js     — API client for the desktop server
//   - ../lib/state.js   — shared client state
//   - ../lib/format.js  — pure formatting helpers
//
// Conventions:
//   - Export `async function render(param)` and RETURN a DOM node; the router
//     appends whatever it returns into the page.
//   - Normalize errors through the helpers: show `loadingBlock()` while
//     fetching, `errorBlock(err, retry)` on failure (retry is a function that
//     re-runs render), `emptyBlock(title, message)` when there is nothing to
//     show, and `group(...)` / `kvRow(...)` for content.
//   - No direct DOM globals beyond what `el` needs: build everything with
//     `el`, never with document.body/innerHTML hacks.
//   - Keep view state local to the module (or in ../lib/state.js if it must
//     survive navigation); the router only calls render() and swaps the node.

import { el, emptyBlock, errorBlock, group, kvRow, loadingBlock } from '../lib/ui.js';

/**
 * Render the view. `param` is whatever the router passes (e.g. a list id or
 * a filter); it may be undefined.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  // Placeholder body: replace with real data fetching + layout.
  //
  // Example shape of a real view:
  //   try {
  //     const data = await api.getSomething();
  //     if (!data.length) return emptyBlock('Nothing here', 'Add one first.');
  //     return el('div', {}, ...data.map(item => group(kvRow(item.label, item.value))));
  //   } catch (err) {
  //     return errorBlock(err, () => render(param));
  //   }
  return el(
    'div',
    {},
    loadingBlock(),
    emptyBlock('Template view', 'Copy this file to start a new view.'),
  );
}
