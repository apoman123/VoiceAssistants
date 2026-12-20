// View tests for views/whatsnew.js — unit (the pure logic: version comparison, the fresh
// rule, flattening, date labels, the lit subtitle, page math) + integration (render() over a
// fake fetch on a minimal DOM stub: the heading + version pill, the kind chips, the date ·
// version lines, the lit rows, the pager and every degraded state). Run with:
// node --test tests/whatsnew.test.js
//
// The DOM stub is inlined here (and in memory.test.js) because the shared test helpers are
// owned by another task: the view builds its whole tree through el() from lib/ui.js, so
// node --test only needs document.createElement/createTextNode plus the node operations the
// view uses.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// ── Minimal DOM stub ───────────────────────────────────────────────────────────────────────

class StubNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = '';
    this.attributes = {};
    this.listeners = {};
    this.children = [];
    this.parentNode = null;
    this.value = undefined;
    this.__text = null;
    this.__mounted = false;
  }
  get isConnected() {
    for (let n = this; n != null; n = n.parentNode) {
      if (n.__mounted === true) return true;
    }
    return false;
  }
  get textContent() {
    const kids = this.children.map((c) => (c.nodeType === 3 ? c.text : c.textContent)).join('');
    return `${this.__text ?? ''}${kids}`;
  }
  set textContent(v) {
    this.__text = String(v);
    this.children = [];
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  append(...nodes) {
    for (const n of nodes) {
      n.parentNode = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.__text = null;
    this.append(...nodes);
  }
  replaceWith(node) {
    const p = this.parentNode;
    if (p == null) return;
    const i = p.children.indexOf(this);
    if (i >= 0) p.children[i] = node;
    node.parentNode = p;
    this.parentNode = null;
  }
}

function installDom() {
  const store = new Map();
  const sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.document = {
    createElement: (tag) => new StubNode(tag),
    createTextNode: (t) => ({ nodeType: 3, text: String(t), parentNode: null }),
  };
  globalThis.window = { sessionStorage };
  return { store };
}

installDom();

// ── Fake fetch ─────────────────────────────────────────────────────────────────────────────

function jsonResponse(status, body) {
  const text = body == null ? '' : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function installFetch(routeMap) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? 'GET';
    calls.push({ url: String(url), path: u.pathname, method, headers: init.headers ?? {} });
    const route = routeMap[`${method} ${u.pathname}`] ?? routeMap[u.pathname];
    if (route == null) {
      return jsonResponse(404, {
        error: { code: 'not_found', message: `No route for ${method} ${u.pathname}.` },
      });
    }
    return typeof route === 'function' ? await route({ url: u, init, calls }) : route;
  };
  return { calls };
}

// ── Fixtures ───────────────────────────────────────────────────────────────────────────────

/** The change log the fixture server answers: two releases, four items, newest first. */
function fixtureUpdates() {
  return [
    {
      version: '0.4.0',
      date: '2026-12-14',
      items: [
        {
          kind: 'new',
          title: 'Memory tabs',
          text: 'Facts, commitments and the agent memory, one tab each.',
        },
        {
          kind: 'fixed',
          title: 'Pager keeps its place',
          text: 'Paging through a long list no longer jumps back to the first page.',
        },
      ],
    },
    {
      version: '0.3.0',
      date: '2026-11-27',
      items: [
        { kind: 'improved', title: 'Faster pairing', text: 'The Connect screen validates sooner.' },
        { kind: 'removed', title: 'Old connect screen', text: 'It is gone for good.' },
      ],
    },
  ];
}

let wn;

/** Render the page over the fixture change log; the host node stands in for the mount. */
async function openWhatsnew(param = undefined, routeOver = {}, dbOver = {}) {
  wn.__resetForTests();
  const db = {
    updates: fixtureUpdates(),
    version: '0.4.0',
    failNews: false,
    failStatus: false,
    ...dbOver,
  };
  const routeMap = {
    'GET /api/whatsnew': () =>
      db.failNews
        ? jsonResponse(500, { error: { code: 'server_error', message: 'Log is unreadable.' } })
        : jsonResponse(200, { updates: db.updates }),
    'GET /api/status': () =>
      db.failStatus
        ? jsonResponse(500, { error: { code: 'server_error', message: 'Status is down.' } })
        : jsonResponse(200, { ok: true, version: db.version, hermes: { found: true } }),
    ...routeOver,
  };
  const fake = installFetch(routeMap);
  const host = globalThis.document.createElement('div');
  host.__mounted = true;
  host.append(await wn.render(param));
  await flush();
  return { host, db, calls: fake.calls };
}

const flush = async (n = 4) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const findAll = (root, pred) => {
  const out = [];
  const walk = (n) => {
    for (const c of n.children) {
      if (c.nodeType === 3) continue;
      walk(c);
      if (pred(c)) out.push(c);
    }
  };
  walk(root);
  return out;
};
const byClass = (root, cls) => findAll(root, (n) => n.className.split(/\s+/).includes(cls));
// Exact-text leaves only: a single-child wrapper carries the same textContent as its child.
const byText = (root, text) =>
  findAll(root, (n) => n.textContent === text && !n.children.some((c) => c.nodeType !== 3));
const fire = (node, type, event = {}) => {
  const e = { target: node, preventDefault() {}, stopPropagation() {}, ...event };
  for (const fn of node.listeners[type] ?? []) fn(e);
};
const clickNode = (node) => fire(node, 'click');

beforeEach(() => {
  wn.__resetForTests();
});

// The view module imports once the DOM stub is in place.
wn = await import('../views/whatsnew.js');

// ── Unit: pure logic ───────────────────────────────────────────────────────────────────────

test('later: numeric version compare, up to three parts (the desktop rule)', () => {
  const { later } = wn;
  assert.equal(later('0.4.1', '0.4.0'), true);
  assert.equal(later('0.4.0', '0.4.1'), false);
  assert.equal(later('0.4.0', '0.4.0'), false);
  assert.equal(later('1.2', '1.2.0'), false, 'missing parts count as 0');
  assert.equal(later('1.2.1', '1.2'), true);
  assert.equal(later('2', '1.9.9'), true);
  assert.equal(later('1.0.0.9', '1.0.0'), false, 'only three parts compare');
  assert.equal(later('0.10.0', '0.9.0'), true, 'numeric, not lexicographic');
  assert.equal(later('x', '0'), false, 'garbage counts as 0, never throws');
  assert.equal(later(null, '0.0.1'), false);
});

test('isFresh: this version, or everything since `from` up to `now`', () => {
  const { isFresh } = wn;
  // An unversioned update ('Not out yet') is always part of this one.
  assert.equal(isFresh({ version: null }, null, '0.4.0'), true);
  assert.equal(isFresh({ version: null }, '0.1.0', '0.4.0'), true);
  // Without `from`: exactly this version.
  assert.equal(isFresh({ version: '0.4.0' }, null, '0.4.0'), true);
  assert.equal(isFresh({ version: '0.3.0' }, null, '0.4.0'), false);
  // With `from`: newer than it, and not newer than the app.
  assert.equal(isFresh({ version: '0.4.0' }, '0.3.0', '0.4.0'), true);
  assert.equal(isFresh({ version: '0.3.5' }, '0.3.0', '0.4.0'), true);
  assert.equal(isFresh({ version: '0.3.0' }, '0.3.0', '0.4.0'), false, 'from itself is not newer');
  assert.equal(isFresh({ version: '0.5.0' }, '0.3.0', '0.4.0'), false, 'past the app is not fresh');
  assert.equal(isFresh({ version: '0.2.0' }, '0.3.0', '0.4.0'), false);
  // An empty `from` counts as absent.
  assert.equal(isFresh({ version: '0.4.0' }, '', '0.4.0'), true);
});

test('flattenUpdates: one row per item, fresh first, the rest keep the log order', () => {
  const { flattenUpdates } = wn;
  const updates = [
    { version: '0.4.0', date: '2026-12-14', items: [{ kind: 'new', title: 'A' }] },
    { version: '0.3.0', date: '2026-11-27', items: [{ kind: 'fixed', title: 'B' }] },
    { version: '0.2.0', date: '2026-10-01' }, // no items: contributes nothing
    { version: '0.1.0', date: '2026-09-01', items: null }, // junk items: contributes nothing
  ];
  const rows = flattenUpdates(updates, '0.3.0', '0.4.0');
  assert.deepEqual(
    rows.map((r) => r.title),
    ['A', 'B'],
    'fresh (0.4.0) leads; 0.3.0 is not newer than from',
  );
  assert.equal(rows[0].version, '0.4.0');
  assert.equal(rows[0].date, '2026-12-14');
  assert.equal(rows[0].fresh, true);
  assert.equal(rows[1].fresh, false);
  assert.deepEqual(flattenUpdates(null, null, null), []);
  assert.deepEqual(flattenUpdates([], '0.1.0', '0.2.0'), []);
  // Stable within the rest: the json order survives.
  const two = flattenUpdates(
    [
      { version: '0.4.0', items: [{ title: 'x' }, { title: 'y' }] },
      { version: '0.3.0', items: [{ title: 'z' }] },
    ],
    null,
    '0.4.0',
  );
  assert.deepEqual(
    two.map((r) => r.title),
    ['x', 'y', 'z'],
  );
});

test('dayLabel: noon-anchored local date; empty for missing or unparseable', () => {
  const { dayLabel } = wn;
  assert.equal(dayLabel(null), '');
  assert.equal(dayLabel(''), '');
  assert.equal(dayLabel('not-a-date'), '');
  const label = dayLabel('2026-11-27');
  assert.ok(label.includes('2026'), `the year survives: ${label}`);
  // The same day whatever the zone: noon anchors it (the desktop's day() rule).
  assert.equal(label, dayLabel('2026-11-27'));
});

test('litSubtitle: the desktop sentence for 0, 1 and many lit rows', () => {
  const { litSubtitle } = wn;
  assert.equal(litSubtitle(0), 'Everything I changed lately, newest first.');
  assert.equal(litSubtitle(1), "The lit one is what's new in this update.");
  assert.equal(litSubtitle(3), "The lit 3 are what's new in this update.");
});

test('paginate: pages, clamping and the slice', () => {
  const { paginate } = wn;
  const rows = Array.from({ length: 20 }, (_, i) => ({ i }));
  let p = paginate(rows, 0, 8);
  assert.equal(p.pages, 3);
  assert.equal(p.page, 0);
  assert.equal(p.shown.length, 8);
  p = paginate(rows, 2, 8);
  assert.deepEqual(
    p.shown.map((r) => r.i),
    [16, 17, 18, 19],
  );
  assert.equal(paginate(rows, 999, 8).page, 2, 'clamped to the last page');
  assert.equal(paginate(rows, -3, 8).page, 0, 'clamped to the first page');
  assert.equal(paginate([], 0, 8).pages, 1);
  assert.equal(paginate(rows, 'x', 8).page, 0);
});

test('dateLine: date · version, "Not out yet" without one', () => {
  const { dateLine } = wn;
  const line = dateLine({ date: '2026-12-14', version: '0.4.0' });
  assert.ok(line.endsWith(' · v0.4.0'), line);
  assert.ok(line.includes('2026'), line);
  assert.ok(dateLine({ date: '2026-12-14', version: null }).endsWith(' · Not out yet'));
  assert.equal(dateLine({ date: null, version: '0.4.0' }), 'v0.4.0');
  assert.equal(dateLine({ date: null, version: null }), 'Not out yet');
});

// ── Integration: the page assembles ────────────────────────────────────────────────────────

test('render reads the log and the version, and lights this update first', async () => {
  const { host, calls } = await openWhatsnew();
  const paths = calls.map((c) => `${c.method} ${c.path}`);
  assert.ok(paths.includes('GET /api/whatsnew'));
  assert.ok(paths.includes('GET /api/status'));
  // The heading: the desktop's title + the version pill.
  assert.ok(byText(host, "What's new").length >= 1);
  assert.equal(byClass(host, 'count-pill')[0].textContent, 'v0.4.0');
  // The subtitle counts the lit rows: 0.4.0 is this version → its 2 items are fresh.
  assert.ok(host.textContent.includes("The lit 2 are what's new in this update."));
  // Fresh rows lead, tinted, with the screen-reader line; the rest follow in log order.
  const rows = byClass(host, 'wn-row');
  assert.equal(rows.length, 4);
  assert.equal(rows.filter((r) => r.className.includes('wn-fresh')).length, 2);
  assert.ok(rows[0].textContent.includes('Memory tabs'));
  assert.ok(rows[1].textContent.includes('Pager keeps its place'));
  assert.ok(rows[2].textContent.includes('Faster pairing'));
  assert.ok(rows[3].textContent.includes('Old connect screen'));
  assert.equal(byText(host, 'In this update.').length, 2, 'one sr-only line per fresh row');
});

test('every kind gets its chip: label, tone and the uppercase treatment', async () => {
  const { host } = await openWhatsnew();
  const chips = byClass(host, 'chip');
  assert.equal(chips.length, 4);
  const expect = [
    ['New', 'accent'],
    ['Fixed', 'green'],
    ['Improved', 'yellow'],
    ['Removed', 'red'],
  ];
  chips.forEach((chip, i) => {
    assert.equal(chip.textContent, expect[i][0]);
    assert.equal(chip.getAttribute('data-tone'), expect[i][1]);
    // The uppercase treatment rides the .wn-row .chip rule in styles.css (W1 theme
    // reconciliation) — the chip carries no inline style anymore.
    assert.equal(chip.getAttribute('style'), null);
  });
});

test('rows carry the date · version line and the text', async () => {
  const { host } = await openWhatsnew();
  const dates = byClass(host, 'wn-date');
  assert.equal(dates.length, 4);
  assert.ok(dates[0].textContent.endsWith(' · v0.4.0'));
  assert.ok(dates[0].textContent.includes('2026'));
  assert.ok(dates[2].textContent.endsWith(' · v0.3.0'));
  const texts = byClass(host, 'wn-text');
  assert.equal(texts.length, 4);
  assert.ok(texts[0].textContent.includes('one tab each'));
});

test('the from param lights everything since it (the desktop ?from= twin)', async () => {
  // from 0.3.0: 0.4.0 is fresh, 0.3.0 itself is not (not newer than from).
  const a = await openWhatsnew('0.3.0');
  assert.ok(a.host.textContent.includes("The lit 2 are what's new in this update."));
  assert.equal(byClass(a.host, 'wn-fresh').length, 2);
  // from 0.2.0: both releases light.
  const b = await openWhatsnew('0.2.0');
  assert.ok(b.host.textContent.includes("The lit 4 are what's new in this update."));
  assert.equal(byClass(b.host, 'wn-fresh').length, 4);
  // A param that is not a version lights nothing but the unversioned ones.
  const c = await openWhatsnew('9.9.9');
  assert.ok(c.host.textContent.includes('Everything I changed lately, newest first.'));
});

test('an unversioned update is always fresh and reads "Not out yet"', async () => {
  const { host } = await openWhatsnew(
    undefined,
    {},
    {
      updates: [
        { version: null, date: '2026-12-14', items: [{ kind: 'new', title: 'Soon', text: 'x' }] },
        {
          version: '0.4.0',
          date: '2026-12-01',
          items: [{ kind: 'fixed', title: 'Out', text: 'y' }],
        },
      ],
      version: '0.4.0',
    },
  );
  assert.ok(host.textContent.includes('Not out yet'));
  assert.equal(byClass(host, 'wn-fresh').length, 2, 'both light: unversioned + this version');
});

test('an unknown kind shows its raw name without a tone', async () => {
  const { host } = await openWhatsnew(
    undefined,
    {},
    {
      updates: [
        { version: '0.4.0', date: '2026-12-14', items: [{ kind: 'weird', title: 'T', text: 'x' }] },
      ],
    },
  );
  const chip = byClass(host, 'chip')[0];
  assert.equal(chip.textContent, 'weird');
  assert.equal(chip.getAttribute('data-tone'), null);
});

test('pagination: the pager pages through, arrows disable at the ends', async () => {
  const updates = [
    {
      version: '0.4.0',
      date: '2026-12-14',
      items: Array.from({ length: 20 }, (_, i) => ({
        kind: 'fixed',
        title: `Fix ${i}`,
        text: 'x',
      })),
    },
  ];
  const { host } = await openWhatsnew(undefined, {}, { updates });
  let pnum = byClass(host, 'pnum')[0];
  assert.equal(pnum.textContent, '1 / 3');
  assert.equal(byClass(host, 'wn-row').length, 8);
  const pager = byClass(host, 'pager')[0];
  assert.equal(pager.getAttribute('aria-label'), "What's new: page 1 of 3");
  const [prev, next] = byClass(host, 'pager-btn');
  assert.equal(prev.getAttribute('disabled'), '');
  clickNode(next);
  await flush();
  pnum = byClass(host, 'pnum')[0];
  assert.equal(pnum.textContent, '2 / 3');
  assert.ok(host.textContent.includes('Fix 11'), 'page 2 shows rows 8..15');
  clickNode(byClass(host, 'pager-btn')[1]);
  await flush();
  pnum = byClass(host, 'pnum')[0];
  assert.equal(pnum.textContent, '3 / 3');
  const [, next3] = byClass(host, 'pager-btn');
  assert.equal(next3.getAttribute('disabled'), '', 'next ends disabled');
  assert.ok(host.textContent.includes('Fix 19'), 'the last page shows the tail');
  clickNode(byClass(host, 'pager-btn')[0]);
  await flush();
  assert.equal(byClass(host, 'pnum')[0].textContent, '2 / 3');
});

test('the page counter survives a re-render but clamps into range', async () => {
  const updates = [
    {
      version: '0.4.0',
      date: '2026-12-14',
      items: Array.from({ length: 12 }, (_, i) => ({ kind: 'fixed', title: `Fix ${i}` })),
    },
  ];
  const a = await openWhatsnew(undefined, {}, { updates });
  clickNode(byClass(a.host, 'pager-btn')[1]); // page 2 of 2
  await flush();
  assert.equal(byClass(a.host, 'pnum')[0].textContent, '2 / 2');
  // A re-render (a navigation) keeps the module state: the same log still shows page 2.
  installFetch({
    'GET /api/whatsnew': () => jsonResponse(200, { updates }),
    'GET /api/status': () => jsonResponse(200, { ok: true, version: '0.4.0' }),
  });
  const host2 = globalThis.document.createElement('div');
  host2.__mounted = true;
  host2.append(await wn.render());
  await flush(4);
  assert.equal(byClass(host2, 'pnum')[0].textContent, '2 / 2');
  // A log that shrinks below the page clamps the index instead of showing nothing.
  installFetch({
    'GET /api/whatsnew': () =>
      jsonResponse(200, {
        updates: [
          { version: '0.4.0', date: '2026-12-14', items: [{ kind: 'new', title: 'Only one' }] },
        ],
      }),
    'GET /api/status': () => jsonResponse(200, { ok: true, version: '0.4.0' }),
  });
  const host3 = globalThis.document.createElement('div');
  host3.__mounted = true;
  host3.append(await wn.render());
  await flush(4);
  assert.equal(byClass(host3, 'pager').length, 0, 'one page: no pager');
  assert.equal(byClass(host3, 'wn-row').length, 1);
});

test('empty log: the empty panel, the generic subtitle, no pager', async () => {
  const { host } = await openWhatsnew(undefined, {}, { updates: [] });
  assert.ok(host.textContent.includes('Nothing here yet.'));
  assert.ok(host.textContent.includes('What changed shows up here after the desktop app updates.'));
  assert.ok(host.textContent.includes('Everything I changed lately, newest first.'));
  assert.equal(byClass(host, 'pager').length, 0);
  assert.equal(byClass(host, 'wn-row').length, 0);
  // A body without the updates array reads as empty too.
  const b = await openWhatsnew(undefined, { 'GET /api/whatsnew': () => jsonResponse(200, {}) });
  assert.ok(b.host.textContent.includes('Nothing here yet.'));
});

test('a failed version read degrades: no pill, the generic subtitle', async () => {
  const { host } = await openWhatsnew(undefined, {}, { failStatus: true });
  assert.equal(byClass(host, 'count-pill').length, 0);
  assert.ok(host.textContent.includes('Everything I changed lately, newest first.'));
  // The rows still render, dated and versioned from the log itself.
  assert.equal(byClass(host, 'wn-row').length, 4);
});

test('a failed log read shows the error block; Try again refetches', async () => {
  wn.__resetForTests();
  const db = { failNews: true, updates: fixtureUpdates(), version: '0.4.0' };
  installFetch({
    'GET /api/whatsnew': () =>
      db.failNews
        ? jsonResponse(500, { error: { code: 'server_error', message: 'Log is unreadable.' } })
        : jsonResponse(200, { updates: db.updates }),
    'GET /api/status': () => jsonResponse(200, { ok: true, version: db.version }),
  });
  const host = globalThis.document.createElement('div');
  host.__mounted = true;
  host.append(await wn.render());
  await flush();
  assert.equal(byClass(host, 'state')[0].getAttribute('data-kind'), 'error');
  assert.ok(host.textContent.includes('Log is unreadable.'));
  db.failNews = false;
  clickNode(byText(host, 'Try again')[0]);
  await flush(6);
  const fresh = host.children[0];
  assert.equal(byClass(fresh, 'wn-row').length, 4, 'the retry swapped in the live page');
  assert.equal(byClass(fresh, 'count-pill')[0].textContent, 'v0.4.0');
});

test('a concurrent render joins the running read instead of firing a second one', async () => {
  wn.__resetForTests();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const fake = installFetch({
    'GET /api/whatsnew': async () => {
      await gate;
      return jsonResponse(200, { updates: fixtureUpdates() });
    },
    'GET /api/status': () => jsonResponse(200, { ok: true, version: '0.4.0' }),
  });
  const first = wn.render();
  const second = wn.render(); // joins the in-flight read
  release();
  const [a, b] = await Promise.all([first, second]);
  await flush(4);
  assert.equal(fake.calls.filter((c) => c.path === '/api/whatsnew').length, 1);
  assert.equal(fake.calls.filter((c) => c.path === '/api/status').length, 1);
  assert.equal(byClass(a, 'wn-row').length, 4);
  assert.equal(byClass(b, 'wn-row').length, 4);
  // Once it settled, a fresh render refetches.
  const host = globalThis.document.createElement('div');
  host.__mounted = true;
  host.append(await wn.render());
  await flush(4);
  assert.equal(fake.calls.filter((c) => c.path === '/api/whatsnew').length, 2);
});

test('items without text render without the text line', async () => {
  const { host } = await openWhatsnew(
    undefined,
    {},
    {
      updates: [
        { version: '0.4.0', date: '2026-12-14', items: [{ kind: 'new', title: 'No text here' }] },
      ],
    },
  );
  assert.ok(host.textContent.includes('No text here'));
  assert.equal(byClass(host, 'wn-text').length, 0);
  assert.equal(byClass(host, 'wn-row').length, 1);
});

test('an empty param reads as absent (the same as no from at all)', async () => {
  const a = await openWhatsnew('');
  assert.ok(a.host.textContent.includes("The lit 2 are what's new in this update."));
  assert.equal(byClass(a.host, 'wn-fresh').length, 2);
});

test('a pager tap before the page mounts only repaints once it is connected', async () => {
  wn.__resetForTests();
  installFetch({
    'GET /api/whatsnew': () =>
      jsonResponse(200, {
        updates: [
          {
            version: '0.4.0',
            date: '2026-12-14',
            items: Array.from({ length: 12 }, (_, i) => ({ kind: 'fixed', title: `Fix ${i}` })),
          },
        ],
      }),
    'GET /api/status': () => jsonResponse(200, { ok: true, version: '0.4.0' }),
  });
  const root = await wn.render(); // the router has not taken it yet: not connected
  clickNode(byClass(root, 'pager-btn')[1]); // the repaint hits the disconnected guard (no-op)
  await flush();
  assert.equal(byClass(root, 'pnum')[0].textContent, '1 / 2');
  const host = globalThis.document.createElement('div');
  host.__mounted = true;
  host.append(root);
  clickNode(byClass(root, 'pager-btn')[1]);
  await flush();
  assert.equal(byClass(root, 'pnum')[0].textContent, '2 / 2');
});
