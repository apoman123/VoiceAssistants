// lib/scrollpill.js — the jump-to-bottom pill (hermes desktop parity): it counts the
// messages that arrive while the reader is scrolled up, floats above the sticky composer
// dock, sticks to the bottom while the reader is there, and glides down on tap.
import { el } from './ui.js';

/** How close to the bottom (px) still counts as "at the bottom". */
export const BOTTOM_EPSILON = 24;

/**
 * The pill's pure core.
 *
 * Args: atBottom — the reader sits at (or sticks to) the bottom; total — the current bubble
 *   count; baseline — the bubble count when the reader was last at the bottom.
 * Returns: { visible, count } — messages added since the baseline; never visible at bottom.
 */
export function pillState({ atBottom, total, baseline }) {
  if (atBottom) return { visible: false, count: 0 };
  const count = Math.max(0, (total ?? 0) - (baseline ?? 0));
  return { visible: count > 0, count };
}

/**
 * The element that actually scrolls: the nearest ancestor whose vertical overflow is
 * auto/scroll and whose content overflows. Null when nothing in the chain scrolls — the
 * caller then tracks the page scroll on the window instead.
 *
 * Args: node — the element to walk up from; getComputedStyle — injectable for tests.
 * Returns: the scrolling element, or null.
 */
export function findScroller(node, getComputedStyle = globalThis.getComputedStyle) {
  let cur = node;
  while (cur != null && cur.nodeType === 1) {
    const style = getComputedStyle(cur);
    const oy = style?.overflowY ?? style?.overflow ?? '';
    if ((oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight) return cur;
    cur = cur.parentNode ?? null;
  }
  return null;
}

/**
 * Mounts the pill on one chat surface.
 *
 * The pill lives inside the composer dock (always sticky at the content bottom) and floats
 * just above it, centered. While the reader sits at the bottom the view sticks to new
 * content and no pill shows; scrolled up, every arriving bubble counts and the pill offers
 * the glide down.
 *
 * Args: thread — the .thread node holding the bubbles; dock — the .composer-dock node;
 *   env — { window, document, MutationObserver, getComputedStyle, el } overrides for tests,
 *   defaulting to the real globals.
 * Returns: { destroy() } — idempotent; removes the pill, the observer and every listener.
 */
export function attachScrollPill(thread, dock, env = {}) {
  const win = env.window ?? globalThis.window;
  const doc = env.document ?? globalThis.document;
  const MO = env.MutationObserver ?? globalThis.MutationObserver;
  const gcs = env.getComputedStyle ?? globalThis.getComputedStyle;
  const makeEl = env.el ?? el;
  const scroller = findScroller(thread, gcs);

  const countBubbles = () => thread?.querySelectorAll?.('.bubble')?.length ?? 0;
  let baseline = countBubbles();
  let destroyed = false;

  const label = makeEl('span', { class: 'scroll-pill-label', text: '' });
  const pill = makeEl('button', {
    class: 'scroll-pill',
    type: 'button',
    'aria-label': 'Jump to the newest messages',
    onclick: () => jumpToBottom(),
  });
  pill.appendChild?.(makeEl('span', { class: 'scroll-pill-arrow', text: '⌄' }));
  pill.appendChild?.(label);
  dock?.appendChild?.(pill);

  const geometry = () => {
    if (scroller != null) {
      return {
        top: scroller.scrollTop,
        view: scroller.clientHeight,
        content: scroller.scrollHeight,
      };
    }
    const se = doc?.scrollingElement ?? doc?.documentElement;
    return {
      top: win?.scrollY ?? se?.scrollTop ?? 0,
      view: win?.innerHeight ?? se?.clientHeight ?? 0,
      content: se?.scrollHeight ?? 0,
    };
  };
  const atBottom = () => {
    const g = geometry();
    return g.content - g.top - g.view <= BOTTOM_EPSILON;
  };
  const jumpToBottom = () => {
    if (scroller != null) scroller.scrollTo?.({ top: scroller.scrollHeight, behavior: 'smooth' });
    else win?.scrollTo?.(0, doc?.scrollingElement?.scrollHeight ?? 0);
  };
  const sync = () => {
    if (destroyed) return;
    const total = countBubbles();
    const bottom = atBottom();
    if (bottom) baseline = total; // the reader follows along; nothing to jump to
    const { visible, count } = pillState({ atBottom: bottom, total, baseline });
    label.textContent = `${count} new message${count === 1 ? '' : 's'}`;
    pill.className = visible ? 'scroll-pill on' : 'scroll-pill';
  };

  const onScroll = () => sync();
  const onMutation = () => {
    if (!destroyed && atBottom()) {
      // Stick while the reader is at the bottom: new content pulls the view along.
      if (scroller != null) scroller.scrollTop = scroller.scrollHeight;
      else win?.scrollTo?.(0, doc?.scrollingElement?.scrollHeight ?? 0);
    }
    sync();
  };

  const target = scroller ?? win;
  target?.addEventListener?.('scroll', onScroll, { passive: true });
  const observer = new MO(onMutation);
  observer?.observe?.(thread, { childList: true, subtree: true, characterData: true });
  sync();

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      target?.removeEventListener?.('scroll', onScroll);
      observer?.disconnect?.();
      pill.remove?.();
    },
  };
}
