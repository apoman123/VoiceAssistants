// Tests for lib/scrollpill.js — the pure pill core, the scroller search, and the mount
// against a hand-built fake DOM (no browser, no network). Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BOTTOM_EPSILON, attachScrollPill, findScroller, pillState } from '../lib/scrollpill.js';

// ── the pure core ──────────────────────────────────────────────────────

test('pillState is hidden at the bottom and counts arrivals above it', () => {
  assert.deepEqual(pillState({ atBottom: true, total: 5, baseline: 3 }), {
    visible: false,
    count: 0,
  });
  assert.deepEqual(pillState({ atBottom: false, total: 5, baseline: 3 }), {
    visible: true,
    count: 2,
  });
  assert.deepEqual(pillState({ atBottom: false, total: 3, baseline: 3 }), {
    visible: false,
    count: 0,
  });
  // A shrunken list clamps to zero, never a negative count.
  assert.deepEqual(pillState({ atBottom: false, total: 1, baseline: 5 }), {
    visible: false,
    count: 0,
  });
  assert.deepEqual(pillState({}), { visible: false, count: 0 });
});

test('BOTTOM_EPSILON is a small pixel band', () => {
  assert.ok(BOTTOM_EPSILON > 0 && BOTTOM_EPSILON <= 64, 'a sane threshold');
});

test('findScroller walks up to the nearest overflowing ancestor, else null', () => {
  const top = { nodeType: 1, parentNode: null, scrollHeight: 500, clientHeight: 100 };
  const mid = { nodeType: 1, parentNode: top, scrollHeight: 100, clientHeight: 100 };
  const leaf = { nodeType: 1, parentNode: mid, scrollHeight: 10, clientHeight: 10 };
  const gcs = (n) => ({ overflowY: n === top ? 'auto' : 'visible' });
  assert.equal(findScroller(leaf, gcs), top);
  assert.equal(findScroller(top, gcs), top, 'the chain root itself qualifies');
  const plain = { nodeType: 1, parentNode: null, scrollHeight: 10, clientHeight: 10 };
  assert.equal(
    findScroller(plain, () => ({ overflowY: 'visible' })),
    null,
  );
});

// ── the mount against a fake DOM ───────────────────────────────────────

/** A minimal element: children, listeners, class, text — enough for the pill. */
function fakeElNode(tag) {
  return {
    nodeType: 1,
    tagName: tag,
    children: [],
    parentNode: null,
    listeners: {},
    className: '',
    textContent: '',
    appendChild(c) {
      c.parentNode = this;
      this.children.push(c);
      return c;
    },
    remove() {
      const i = this.parentNode?.children?.indexOf(this) ?? -1;
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    },
    addEventListener(t, fn) {
      (this.listeners[t] ??= []).push(fn);
    },
    removeEventListener(t, fn) {
      this.listeners[t] = (this.listeners[t] ?? []).filter((f) => f !== fn);
    },
  };
}

/** A factory standing in for lib/ui.js's el(): props map onto the fake node. */
const fakeEl = (tag, props = {}, ...children) => {
  const n = fakeElNode(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = String(v);
    else if (k === 'text') n.textContent = String(v);
    else if (k === 'onclick') n.listeners.click = [v];
    else n[k] = v;
  }
  for (const c of children) n.appendChild(c);
  return n;
};

/** A page-scroll environment: window + document + observer registry + scroll log. */
function fakeEnv({ bubbles = 0, scrollY = 0, innerHeight = 100, scrollHeight = 1000 } = {}) {
  const observers = [];
  const scrolls = [];
  const win = fakeElNode('#window');
  win.scrollY = scrollY;
  win.innerHeight = innerHeight;
  win.scrollTo = (x, y) => scrolls.push([x, y]);
  const doc = {
    nodeType: 9,
    scrollingElement: { scrollTop: 0, scrollHeight, clientHeight: innerHeight },
    documentElement: null,
  };
  const thread = fakeElNode('div');
  thread.className = 'thread';
  thread.bubbleCount = bubbles;
  thread.querySelectorAll = (sel) => (sel === '.bubble' ? { length: thread.bubbleCount } : []);
  const dock = fakeElNode('div');
  dock.className = 'composer-dock';
  return {
    env: {
      window: win,
      document: doc,
      MutationObserver: class {
        constructor(cb) {
          this.cb = cb;
          observers.push(this);
        }
        observe() {}
        disconnect() {
          this.disconnected = true;
        }
      },
      getComputedStyle: () => ({ overflowY: 'visible' }),
      el: fakeEl,
    },
    win,
    doc,
    thread,
    dock,
    observers,
    scrolls,
  };
}

test('the mount floats the pill in the dock; destroy is idempotent and removes it', () => {
  const f = fakeEnv({ bubbles: 3, scrollY: 900 }); // at the bottom: 1000-900-100 = 0
  const handle = attachScrollPill(f.thread, f.dock, f.env);
  const pill = f.dock.children[0];
  assert.equal(pill.className, 'scroll-pill', 'hidden while at the bottom');
  assert.equal(pill.listeners.click.length, 1);
  assert.equal(f.observers.length, 1);
  assert.equal(f.win.listeners.scroll.length, 1, 'the page scroll is watched');
  handle.destroy();
  assert.equal(f.observers[0].disconnected, true);
  assert.equal(f.dock.children.length, 0, 'destroy removes the pill');
  assert.equal(f.win.listeners.scroll.length, 0, 'destroy removes the listener');
  handle.destroy();
});

test('arrivals above the bottom light the pill with the count; a tap glides down', () => {
  const f = fakeEnv({ bubbles: 2, scrollY: 0 }); // far from the bottom
  attachScrollPill(f.thread, f.dock, f.env);
  const pill = f.dock.children[0];
  assert.equal(pill.className, 'scroll-pill', 'no arrivals yet: hidden');
  f.thread.bubbleCount = 4; // two messages arrive while the reader is up here
  f.observers[0].cb();
  assert.equal(pill.className, 'scroll-pill on');
  assert.equal(pill.children[1].textContent, '2 new messages');
  pill.listeners.click[0]();
  assert.deepEqual(f.scrolls.at(-1), [0, 1000], 'the window scrolls to the document end');
});

test('scrolling to the bottom re-baselines, hides the pill, and later arrivals stay quiet', () => {
  const f = fakeEnv({ bubbles: 2, scrollY: 0 });
  attachScrollPill(f.thread, f.dock, f.env);
  const pill = f.dock.children[0];
  f.thread.bubbleCount = 3;
  f.observers[0].cb();
  assert.equal(pill.className, 'scroll-pill on');
  f.win.scrollY = 900; // the reader glides down
  f.win.listeners.scroll[0]();
  assert.equal(pill.className, 'scroll-pill', 'at the bottom: hidden');
  f.thread.bubbleCount = 4;
  f.observers[0].cb();
  assert.equal(pill.className, 'scroll-pill', 'arrivals at the bottom do not summon it');
});

test('a mutation while at the bottom sticks the view to the new content', () => {
  const f = fakeEnv({ bubbles: 1, scrollY: 900 });
  attachScrollPill(f.thread, f.dock, f.env);
  f.thread.bubbleCount = 2;
  f.observers[0].cb();
  assert.deepEqual(f.scrolls.at(-1), [0, 1000], 'the view follows new content at the bottom');
});

test('an inner scroller wins over the page when one overflows', () => {
  const inner = {
    nodeType: 1,
    parentNode: null,
    scrollTop: 0,
    clientHeight: 100,
    scrollHeight: 400,
    listeners: {},
    addEventListener(t, fn) {
      (this.listeners[t] ??= []).push(fn);
    },
    removeEventListener(t, fn) {
      this.listeners[t] = (this.listeners[t] ?? []).filter((f) => f !== fn);
    },
    scrollTo(o) {
      this.jumped = o;
    },
  };
  let n = 2;
  const thread = { nodeType: 1, parentNode: inner, querySelectorAll: () => ({ length: n }) };
  const dock = fakeElNode('div');
  const f = fakeEnv({ bubbles: n });
  attachScrollPill(thread, dock, {
    ...f.env,
    getComputedStyle: (x) => ({ overflowY: x === inner ? 'auto' : 'visible' }),
  });
  const pill = dock.children[0];
  assert.equal(inner.listeners.scroll.length, 1, 'the inner scroller is watched');
  n = 4;
  f.observers[0].cb();
  assert.equal(pill.className, 'scroll-pill on');
  pill.listeners.click[0]();
  assert.deepEqual(inner.jumped, { top: 400, behavior: 'smooth' }, 'the inner scroller jumps');
});
