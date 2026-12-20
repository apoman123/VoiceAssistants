// View tests for views/memory.js — unit (the pure logic: search filter, page math, when
// labels, profile resolution, write notes) + integration (render() over a fake fetch on a
// minimal DOM stub: the tabs, the lists, the writes through the adapter, the pager and every
// degraded state). Run with: node --test tests/memory.test.js
//
// The DOM stub is inlined here (and in whatsnew.test.js) because the shared test helpers are
// owned by another task: the views build their whole tree through el() from lib/ui.js, so
// node --test only needs document.createElement/createTextNode plus the node operations the
// views use. The fake fetch is installed on globalThis before the view module imports, which
// is also where the api client picks its storage — a sessionStorage stub lets a test seed the
// pairing token the write adapter sends.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { TOKEN_STORAGE_KEY } from '../lib/api.js';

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

const dom = installDom();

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
    calls.push({
      url: String(url),
      path: u.pathname,
      search: u.search,
      method,
      headers: init.headers ?? {},
      body: init.body ?? null,
    });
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

const NOW = Date.now();

function fixtureDb() {
  return {
    // Store order (oldest first), as /api/memory/facts answers; the page shows newest first.
    facts: [
      { id: 'f1', text: 'Likes deep coffee', createdAt: NOW - 5000 },
      { id: 'f2', text: 'Lives in Taipei', createdAt: NOW - 4000 },
      { id: 'f3', text: 'Ships with Rust', createdAt: NOW - 3000 },
    ],
    commitments: [
      { id: 'c1', text: 'Water the plants', due: NOW + 3 * 3600_000, status: 'open' },
      { id: 'c2', text: 'File the report', due: NOW - 3600_000, status: 'open' },
      { id: 'c3', text: 'Call the bank', due: null, status: 'open' },
    ],
    profiles: [{ name: 'work', current: true }, { name: 'personal' }],
    memoryText: { work: '# work\nLikes deep coffee.', personal: '# personal' },
    failFacts: false,
    failProfiles: false,
    failMemory: false,
  };
}

let mem;

/** Render the page over the fixture db; the host node stands in for the router's mount. */
async function openMemory(routeOver = {}, dbOver = {}) {
  mem.__resetForTests();
  const db = { ...fixtureDb(), ...dbOver };
  const routeMap = {
    'GET /api/memory/facts': () =>
      db.failFacts
        ? jsonResponse(500, { error: { code: 'server_error', message: 'Facts store is locked.' } })
        : jsonResponse(200, { facts: db.facts }),
    'GET /api/memory/commitments': () => jsonResponse(200, { commitments: db.commitments }),
    'GET /api/hermes/profiles': () =>
      db.failProfiles
        ? jsonResponse(502, { error: { code: 'bad_gateway', message: 'Hermes is not answering.' } })
        : jsonResponse(200, { profiles: db.profiles }),
    'GET /api/hermes/memory': ({ url }) => {
      const profile = url.searchParams.get('profile');
      if (db.failMemory) {
        return jsonResponse(502, {
          error: { code: 'bad_gateway', message: 'Profile show failed.' },
        });
      }
      return jsonResponse(200, { profile, text: db.memoryText[profile] ?? '' });
    },
    ...routeOver,
  };
  const fake = installFetch(routeMap);
  const host = globalThis.document.createElement('div');
  host.__mounted = true;
  host.append(await mem.render());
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
// Exact-text leaves only: a single-child wrapper (row-side around one button) carries the
// same textContent as its child and would double every match.
const byText = (root, text) =>
  findAll(root, (n) => n.textContent === text && !n.children.some((c) => c.nodeType !== 3));
const fire = (node, type, event = {}) => {
  const e = { target: node, preventDefault() {}, stopPropagation() {}, ...event };
  for (const fn of node.listeners[type] ?? []) fn(e);
};
const clickNode = (node) => fire(node, 'click');

/** Seed the pairing token the write adapter sends. */
function seedToken(token = 'tok123') {
  dom.store.set(TOKEN_STORAGE_KEY, token);
}

beforeEach(() => {
  mem.__resetForTests();
  dom.store.clear();
});

// The view module imports once the DOM + storage stubs are in place.
mem = await import('../views/memory.js');

// ── Unit: pure logic ───────────────────────────────────────────────────────────────────────

test('filterFacts: empty query copies everything; substring match is case-insensitive', () => {
  const facts = [
    { id: 'a', text: 'Likes deep coffee' },
    { id: 'b', text: 'Lives in Taipei' },
    { id: 'c' }, // no text: never matches a query, survives the empty one
  ];
  assert.deepEqual(filterExport().filterFacts(facts, ''), facts);
  assert.notEqual(filterExport().filterFacts(facts, ''), facts, 'a copy, never the same array');
  assert.deepEqual(
    filterExport()
      .filterFacts(facts, 'DEEP')
      .map((x) => x.id),
    ['a'],
  );
  assert.deepEqual(
    filterExport()
      .filterFacts(facts, '  ')
      .map((x) => x.id),
    ['a', 'b', 'c'],
  );
  assert.deepEqual(
    filterExport()
      .filterFacts(facts, 'taipei')
      .map((x) => x.id),
    ['b'],
  );
  assert.deepEqual(filterExport().filterFacts(facts, 'zzz'), []);
  assert.deepEqual(
    filterExport()
      .filterFacts(facts, null)
      .map((x) => x.id),
    ['a', 'b', 'c'],
  );
});

test('pageCount and clampPage mirror the desktop paged() math', () => {
  const { pageCount, clampPage } = mem;
  assert.equal(pageCount(0, 8), 1);
  assert.equal(pageCount(8, 8), 1);
  assert.equal(pageCount(9, 8), 2);
  assert.equal(pageCount(16, 8), 2);
  assert.equal(pageCount(17, 8), 3);
  assert.equal(clampPage(-1, 3), 0);
  assert.equal(clampPage(5, 3), 2);
  assert.equal(clampPage(1, 3), 1);
  assert.equal(clampPage('x', 3), 0);
  assert.equal(clampPage(1.7, 3), 1);
  assert.equal(clampPage(0, 1), 0);
});

test('whenLabel: no due is empty; the due formats like the desktop fmtWhen; repeats join', () => {
  const { whenLabel } = mem;
  assert.equal(whenLabel(null), '');
  assert.equal(whenLabel(''), '');
  assert.equal(whenLabel('not-a-date'), '');
  const ms = Math.floor((NOW + 2 * 3600_000) / 60_000) * 60_000; // zero seconds
  const d = new Date(ms);
  const expected = d.toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
  assert.equal(whenLabel(ms), expected);
  // Seconds only when the due carries them (the desktop's fmtWhen rule).
  const withSeconds = ms + 1_250; // one whole second past the minute
  const expectedWith = new Date(withSeconds).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
  assert.notEqual(whenLabel(withSeconds), expected);
  assert.equal(whenLabel(withSeconds), expectedWith);
  assert.ok(whenLabel(ms, 'daily').endsWith(' · repeats daily'));
  assert.equal(whenLabel(null, 'daily'), '');
});

test('repeatSuffix: day lists are title-cased; any other rule shows as stored', () => {
  const { repeatSuffix } = mem;
  assert.equal(repeatSuffix(null), '');
  assert.equal(repeatSuffix(''), '');
  assert.equal(repeatSuffix('   '), '');
  assert.equal(repeatSuffix('daily'), ' · repeats daily');
  assert.equal(repeatSuffix('every 2 hours'), ' · repeats every 2 hours');
  assert.equal(repeatSuffix('mon,wed,fri'), ' · repeats Mon, Wed, Fri');
  assert.equal(repeatSuffix('MON, WED'), ' · repeats Mon, Wed');
  assert.equal(repeatSuffix('mon, x'), ' · repeats mon, x');
});

test('isOverdue: only an open commitment whose due has passed', () => {
  const { isOverdue } = mem;
  assert.equal(isOverdue({ due: NOW - 1000 }), true);
  assert.equal(isOverdue({ due: NOW + 10_000 }), false);
  assert.equal(isOverdue({ due: null }), false);
  assert.equal(isOverdue({ due: '' }), false);
  assert.equal(isOverdue({ due: 'x' }), false);
  assert.equal(isOverdue(null), false);
});

test('resolveProfile: current wins, then the first; none answers null', () => {
  const { resolveProfile } = mem;
  assert.equal(resolveProfile([]), null);
  assert.equal(resolveProfile([{ name: 'work', current: true }, { name: 'personal' }]), 'work');
  assert.equal(resolveProfile([{ name: 'a' }, { name: 'b' }]), 'a');
  assert.equal(resolveProfile([{ current: true }]), null, 'a profile without a name reads as none');
});

test('writeNote: the outcome note names the item and counts forget-alls', () => {
  const { writeNote } = mem;
  assert.equal(writeNote('forget', 'Loves Rust'), 'Forgot "Loves Rust".');
  assert.equal(writeNote('forget', ''), 'Forgot.');
  assert.equal(writeNote('forget', null), 'Forgot.');
  assert.equal(writeNote('forget-all', '', 1), 'Forgot 1 thing.');
  assert.equal(writeNote('forget-all', '', 3), 'Forgot 3 things.');
  assert.equal(writeNote('forget-all', '', undefined), 'Forgot 0 things.');
  assert.equal(writeNote('done', 'Water plants'), 'Done "Water plants".');
  assert.equal(writeNote('drop', 'File report'), 'Dropped "File report".');
  assert.equal(writeNote('mystery', 'x'), 'Done.');
});

// A tiny alias so the filterFacts test above reads cleanly.
function filterExport() {
  return mem;
}

// ── Integration: the page assembles ────────────────────────────────────────────────────────

test('render reads the three endpoints and shows the facts tab newest-first', async () => {
  const { host, calls } = await openMemory();
  const paths = calls.map((c) => `${c.method} ${c.path}`);
  assert.ok(paths.includes('GET /api/memory/facts'));
  assert.ok(paths.includes('GET /api/memory/commitments'));
  assert.ok(paths.includes('GET /api/hermes/profiles'));
  // The tab strip: the desktop's three tabs, facts lit.
  const tabs = byClass(host, 'mem-tab');
  assert.equal(tabs.length, 3);
  assert.deepEqual(
    tabs.map((t) => t.textContent),
    ['What I remember', 'Commitments', 'Agent memory'],
  );
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
  assert.equal(tabs[1].getAttribute('aria-selected'), 'false');
  assert.equal(byClass(host, 'mem-panel')[0].getAttribute('role'), 'tabpanel');
  // The facts list: newest first (the store answers oldest first), a Forget on every row.
  const rows = byClass(host, 'mem-row');
  assert.equal(rows.length, 3);
  const text = host.textContent;
  assert.ok(text.indexOf('Ships with Rust') < text.indexOf('Lives in Taipei'));
  assert.ok(text.indexOf('Lives in Taipei') < text.indexOf('Likes deep coffee'));
  assert.equal(byText(host, 'Forget').length, 3);
  // The footer: Forget everything, no pager (one page), no search (≤ one page, no query).
  assert.equal(byText(host, 'Forget everything').length, 1);
  assert.equal(byClass(host, 'pager').length, 0);
  assert.equal(byClass(host, 'search-field').length, 0);
});

test('empty facts show the empty panel and no footer controls', async () => {
  const { host } = await openMemory({}, { facts: [] });
  assert.ok(host.textContent.includes('Nothing yet'));
  assert.ok(host.textContent.includes('Tell the agent something about yourself'));
  assert.equal(byText(host, 'Forget everything').length, 0);
  assert.equal(byClass(host, 'pager').length, 0);
  assert.equal(byClass(host, 'mem-row').length, 0);
});

test('more than a page: search appears, the pager pages, arrows disable at the ends', async () => {
  const many = Array.from({ length: 10 }, (_, i) => ({
    id: `f${i}`,
    text: `Fact number ${i}`,
    createdAt: NOW + i,
  }));
  const { host } = await openMemory({}, { facts: many });
  const search = byClass(host, 'search-field')[0];
  assert.ok(search != null, 'the search appears once there is more than a page');
  assert.equal(search.getAttribute('placeholder'), 'Search 10 memories');
  assert.equal(search.getAttribute('data-k'), 'find-facts');
  let pnum = byClass(host, 'pnum')[0];
  assert.equal(pnum.textContent, '1 / 2');
  const pager = byClass(host, 'pager')[0];
  assert.equal(pager.getAttribute('aria-label'), 'What I remember: page 1 of 2');
  const [prev, next] = byClass(host, 'pager-btn');
  assert.equal(prev.getAttribute('disabled'), '', 'prev starts disabled');
  assert.equal(next.getAttribute('disabled'), null);
  assert.ok(host.textContent.includes('Fact number 9'), 'newest first: 9 leads page 1');
  clickNode(next);
  await flush();
  pnum = byClass(host, 'pnum')[0];
  assert.equal(pnum.textContent, '2 / 2');
  const [prev2, next2] = byClass(host, 'pager-btn');
  assert.equal(prev2.getAttribute('disabled'), null);
  assert.equal(next2.getAttribute('disabled'), '', 'next ends disabled');
  assert.ok(!host.textContent.includes('Fact number 9'), 'page 2 shows the oldest facts');
  assert.ok(host.textContent.includes('Fact number 0'));
  clickNode(prev2);
  await flush();
  assert.equal(byClass(host, 'pnum')[0].textContent, '1 / 2');
});

test('search filters every fact, resets the page, and Escape clears it', async () => {
  const many = Array.from({ length: 10 }, (_, i) => ({
    id: `f${i}`,
    text: i % 2 === 0 ? `Even fact ${i}` : `Odd fact ${i}`,
    createdAt: NOW + i,
  }));
  const { host } = await openMemory({}, { facts: many });
  const search = byClass(host, 'search-field')[0];
  search.value = 'odd';
  fire(search, 'input');
  await flush();
  // The pages follow the matches: 5 odd facts, one page, pager gone.
  assert.equal(byClass(host, 'mem-row').length, 5);
  assert.ok(host.textContent.includes('Odd fact 9'));
  assert.ok(!host.textContent.includes('Even fact'));
  assert.equal(byClass(host, 'pager').length, 0);
  // A query with no match says so, in the desktop's words.
  search.value = 'zzz';
  fire(search, 'input');
  await flush();
  assert.ok(host.textContent.includes('No match for "zzz".'));
  // Escape clears the field and the query.
  fire(search, 'keydown', { key: 'Escape' });
  await flush();
  assert.equal(search.value, '');
  assert.equal(byClass(host, 'mem-row').length, 8, 'page 1 of the unfiltered list returns');
});

test('search stays put while the list swaps around it (stale refs fall back to repaint)', async () => {
  const many = Array.from({ length: 10 }, (_, i) => ({ id: `f${i}`, text: `Fact ${i}` }));
  const { host } = await openMemory({}, { facts: many });
  const search = byClass(host, 'search-field')[0];
  // Leave the facts tab: the list refs go away with them.
  clickNode(byClass(host, 'mem-tab')[1]);
  await flush();
  // A late input event on the detached field must not throw — it falls back to the repaint.
  search.value = 'Fact 3';
  fire(search, 'input');
  await flush();
  assert.ok(host.textContent.includes('Commitments') || byClass(host, 'mem-tab').length === 3);
});

test('forget: asks first, Keep steps aside, the confirm posts and refetches', async () => {
  seedToken();
  const { host, db, calls } = await openMemory({
    'POST /api/memory/facts/f2/forget': () => {
      db.facts = db.facts.filter((f) => f.id !== 'f2');
      return jsonResponse(200, { ok: true, id: 'f2' });
    },
  });
  const row = byClass(host, 'mem-row').find((r) => r.textContent.includes('Lives in Taipei'));
  const forgetBtn = byClass(row, 'ability-btn')[0];
  clickNode(forgetBtn);
  await flush();
  // The two-step confirm names the fact (the desktop's armed 'Confirm', as the house block).
  const confirm = byClass(host, 'mem-confirm')[0];
  assert.ok(confirm != null);
  assert.ok(confirm.textContent.includes('Forget "Lives in Taipei"?'));
  assert.ok(confirm.textContent.includes('This cannot be undone.'));
  // Keep steps aside.
  clickNode(byText(confirm, 'Keep')[0]);
  await flush();
  assert.equal(byClass(host, 'mem-confirm').length, 0);
  // Ask again and confirm: the adapter POSTs with the Bearer token, the page refetches.
  clickNode(byClass(row, 'ability-btn')[0]);
  await flush();
  clickNode(byText(byClass(host, 'mem-confirm')[0], 'Forget')[0]);
  await flush(6);
  const post = calls.find((c) => c.method === 'POST');
  assert.equal(post.path, '/api/memory/facts/f2/forget');
  assert.equal(post.headers.Authorization, 'Bearer tok123');
  assert.ok(
    calls.filter((c) => c.path === '/api/memory/facts' && c.method === 'GET').length >= 2,
    'the page refetched after the write',
  );
  // The note confirms, and the fact is gone from the refetched list (the note itself quotes
  // the name, so the absence check is row-scoped).
  const note = byClass(host, 'ability-note')[0];
  assert.equal(note.textContent, 'Forgot "Lives in Taipei".');
  assert.equal(note.getAttribute('data-tone'), 'ok');
  assert.ok(
    !byClass(host, 'mem-row').some((r) => r.textContent.includes('Lives in Taipei')),
    'the row is gone',
  );
  assert.equal(byClass(host, 'mem-row').length, 2);
});

test('forget-all: the confirm counts, the post empties the list', async () => {
  const { host, db } = await openMemory({
    'POST /api/memory/forget-all': () => {
      db.facts = [];
      return jsonResponse(200, { ok: true, forgot: 3 });
    },
  });
  clickNode(byText(host, 'Forget everything')[0]);
  await flush();
  const confirm = byClass(host, 'mem-confirm')[0];
  assert.ok(confirm.textContent.includes('Forget all 3 things the agent remembers?'));
  clickNode(byText(confirm, 'Forget everything')[0]);
  await flush(6);
  assert.equal(byClass(host, 'ability-note')[0].textContent, 'Forgot 3 things.');
  assert.ok(host.textContent.includes('Nothing yet'));
  assert.equal(byText(host, 'Forget everything').length, 0, 'nothing left to forget');
});

test('a failed write lands as an error note and keeps the list', async () => {
  const { host, calls } = await openMemory({
    'POST /api/memory/facts/f2/forget': () =>
      jsonResponse(500, { error: { code: 'boom', message: 'Desktop said no.' } }),
  });
  const row = byClass(host, 'mem-row').find((r) => r.textContent.includes('Lives in Taipei'));
  clickNode(byClass(row, 'ability-btn')[0]);
  await flush();
  clickNode(byText(byClass(host, 'mem-confirm')[0], 'Forget')[0]);
  await flush(6);
  const note = byClass(host, 'ability-note')[0];
  assert.equal(note.textContent, 'Desktop said no.');
  assert.equal(note.getAttribute('data-tone'), 'error');
  assert.ok(host.textContent.includes('Lives in Taipei'), 'the row survived');
  assert.equal(
    calls.filter((c) => c.path === '/api/memory/facts' && c.method === 'GET').length,
    1,
    'no refetch after a failed write',
  );
});

test('adapter errors normalize: http_404 without JSON, network unreachable, junk 2xx body', async () => {
  // No JSON on a 404: the note reads the status.
  let ctx = await openMemory({
    'POST /api/memory/forget-all': () => ({ ok: false, status: 404, text: async () => '' }),
  });
  clickNode(byText(ctx.host, 'Forget everything')[0]);
  await flush();
  clickNode(byText(byClass(ctx.host, 'mem-confirm')[0], 'Forget everything')[0]);
  await flush(6);
  assert.equal(byClass(ctx.host, 'ability-note')[0].textContent, 'Request failed (404).');

  // The fetch itself throwing: the network note.
  ctx = await openMemory({
    'POST /api/memory/forget-all': () => {
      throw new TypeError('fetch failed');
    },
  });
  clickNode(byText(ctx.host, 'Forget everything')[0]);
  await flush();
  clickNode(byText(byClass(ctx.host, 'mem-confirm')[0], 'Forget everything')[0]);
  await flush(6);
  assert.equal(
    byClass(ctx.host, 'ability-note')[0].textContent,
    'Could not reach the desktop server.',
  );

  // A 2xx with an unparseable body is fine: the refetch below is the truth.
  ctx = await openMemory({
    'POST /api/memory/forget-all': () => ({ ok: true, status: 200, text: async () => 'not json' }),
  });
  clickNode(byText(ctx.host, 'Forget everything')[0]);
  await flush();
  clickNode(byText(byClass(ctx.host, 'mem-confirm')[0], 'Forget everything')[0]);
  await flush(6);
  assert.equal(byClass(ctx.host, 'ability-note')[0].getAttribute('data-tone'), 'ok');

  // A body that cannot even be read: the empty text stands in, the write still counts.
  ctx = await openMemory({
    'POST /api/memory/forget-all': () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw new Error('body exploded');
      },
    }),
  });
  clickNode(byText(ctx.host, 'Forget everything')[0]);
  await flush();
  clickNode(byText(byClass(ctx.host, 'mem-confirm')[0], 'Forget everything')[0]);
  await flush(6);
  assert.equal(byClass(ctx.host, 'ability-note')[0].getAttribute('data-tone'), 'ok');
});

test('a refetch that fails after a successful write lands as an error note', async () => {
  const { host, db } = await openMemory({
    'POST /api/memory/facts/f2/forget': () => {
      db.facts = db.facts.filter((f) => f.id !== 'f2');
      db.failFacts = true; // the write worked; the refetch that follows it does not
      return jsonResponse(200, { ok: true });
    },
  });
  const row = byClass(host, 'mem-row').find((r) => r.textContent.includes('Lives in Taipei'));
  clickNode(byClass(row, 'ability-btn')[0]);
  await flush();
  clickNode(byText(byClass(host, 'mem-confirm')[0], 'Forget')[0]);
  await flush(8);
  const note = byClass(host, 'ability-note')[0];
  assert.equal(note.getAttribute('data-tone'), 'error');
  assert.equal(note.textContent, 'Facts store is locked.');
});

test('the write targets the stored desktop URL and skips the token when unpaired', async () => {
  dom.store.set('hermes.mobile.desktopUrl', 'http://desktop.local:8742');
  const { host, calls } = await openMemory({
    'POST /api/memory/forget-all': () => jsonResponse(200, {}),
  });
  clickNode(byText(host, 'Forget everything')[0]);
  await flush();
  clickNode(byText(byClass(host, 'mem-confirm')[0], 'Forget everything')[0]);
  await flush(6);
  const post = calls.find((c) => c.method === 'POST');
  assert.ok(
    post.url.startsWith('http://desktop.local:8742/api/memory/forget-all'),
    `the stored desktop URL routes the write: ${post.url}`,
  );
  assert.equal(post.headers.Authorization, undefined, 'no token was seeded: no Bearer header');
});

test('busy disables the row buttons and the confirm shows Working…', async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const { host } = await openMemory({
    'POST /api/memory/forget-all': async () => {
      await gate;
      return jsonResponse(200, {});
    },
  });
  clickNode(byText(host, 'Forget everything')[0]);
  await flush();
  const confirm = byClass(host, 'mem-confirm')[0];
  clickNode(byText(confirm, 'Forget everything')[0]);
  await flush(2);
  // While the write is in flight the confirm reads Working… and everything is disabled.
  assert.ok(byText(host, 'Working…').length >= 1);
  assert.equal(byClass(host, 'pager-btn').length, 0);
  release();
  await flush(6);
  assert.equal(byClass(host, 'ability-note')[0].getAttribute('data-tone'), 'ok');
});

test('commitments tab: rows with Done/Drop, overdue styling, the N-open footer', async () => {
  const { host } = await openMemory();
  clickNode(byClass(host, 'mem-tab')[1]);
  await flush();
  const tabs = byClass(host, 'mem-tab');
  assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
  const rows = byClass(host, 'mem-row');
  assert.equal(rows.length, 3);
  assert.equal(byText(host, 'Done').length, 3);
  assert.equal(byText(host, 'Drop').length, 3);
  // The overdue row prefixes 'Overdue ·' and rides .row-late for the red (the desktop's
  // small.late); the tint comes from styles.css, never an inline color (THEME.md §4.1).
  const overdueRow = rows.find((r) => r.textContent.includes('File the report'));
  const meta = overdueRow.children[0].children[0].children.find((c) =>
    c.className.split(/\s+/).includes('row-meta'),
  );
  assert.ok(meta.textContent.startsWith('Overdue · '));
  assert.ok(meta.className.split(/\s+/).includes('row-late'));
  assert.ok(!meta.getAttribute('style').includes('color'));
  // The future row carries the when label without the prefix; the undated row has no label.
  const futureRow = rows.find((r) => r.textContent.includes('Water the plants'));
  assert.ok(!futureRow.textContent.includes('Overdue'));
  const undatedRow = rows.find((r) => r.textContent.includes('Call the bank'));
  assert.ok(!undatedRow.textContent.includes(' · '));
  // The footer: '3 open', no pager (one page).
  assert.ok(host.textContent.includes('3 open'));
  assert.equal(byClass(host, 'pager').length, 0);
});

test('done and drop each post their route and refetch', async () => {
  const { host, db } = await openMemory({
    'POST /api/memory/commitments/c1/done': () => {
      db.commitments = db.commitments.filter((c) => c.id !== 'c1');
      return jsonResponse(200, { ok: true });
    },
    'POST /api/memory/commitments/c2/drop': () => {
      db.commitments = db.commitments.filter((c) => c.id !== 'c2');
      return jsonResponse(200, { ok: true });
    },
  });
  clickNode(byClass(host, 'mem-tab')[1]);
  await flush();
  const doneRow = byClass(host, 'mem-row').find((r) => r.textContent.includes('Water the plants'));
  clickNode(byText(doneRow, 'Done')[0]);
  await flush();
  let confirm = byClass(host, 'mem-confirm')[0];
  assert.ok(confirm.textContent.includes('Done "Water the plants"?'));
  clickNode(byText(confirm, 'Done')[0]);
  await flush(6);
  assert.equal(byClass(host, 'ability-note')[0].textContent, 'Done "Water the plants".');
  assert.ok(
    !byClass(host, 'mem-row').some((r) => r.textContent.includes('Water the plants')),
    'the row is gone (the note quotes the name, so this check is row-scoped)',
  );

  const dropRow = byClass(host, 'mem-row').find((r) => r.textContent.includes('File the report'));
  clickNode(byText(dropRow, 'Drop')[0]);
  await flush();
  confirm = byClass(host, 'mem-confirm')[0];
  assert.ok(confirm.textContent.includes('Drop "File the report"?'));
  clickNode(byText(confirm, 'Drop')[0]);
  await flush(6);
  assert.equal(byClass(host, 'ability-note')[0].textContent, 'Dropped "File the report".');
  assert.equal(byClass(host, 'mem-row').length, 1);
  assert.ok(host.textContent.includes('1 open'));
});

test('commitments page like the facts list', async () => {
  const many = Array.from({ length: 10 }, (_, i) => ({
    id: `c${i}`,
    text: `Commitment ${i}`,
    due: null,
    status: 'open',
  }));
  const { host } = await openMemory({}, { commitments: many });
  clickNode(byClass(host, 'mem-tab')[1]);
  await flush();
  assert.equal(byClass(host, 'pnum')[0].textContent, '1 / 2');
  assert.equal(byClass(host, 'mem-row').length, 8);
  clickNode(byClass(host, 'pager-btn')[1]);
  await flush();
  assert.equal(byClass(host, 'pnum')[0].textContent, '2 / 2');
  assert.equal(byClass(host, 'mem-row').length, 2);
});

test('empty commitments show the empty panel and no footer', async () => {
  const { host } = await openMemory({}, { commitments: [] });
  clickNode(byClass(host, 'mem-tab')[1]);
  await flush();
  assert.ok(host.textContent.includes('Nothing yet'));
  assert.ok(host.textContent.includes('Ask the agent to remember a task'));
  assert.equal(byClass(host, 'usage').length, 0);
  assert.equal(byClass(host, 'pager').length, 0);
});

test('agent memory tab: reads the current profile when the tab opens, chips pick others', async () => {
  const { host, calls } = await openMemory();
  assert.ok(
    !calls.some((c) => c.path === '/api/hermes/memory'),
    'the MEMORY.md read waits for the tab (desktop: on demand)',
  );
  clickNode(byClass(host, 'mem-tab')[2]);
  await flush(6);
  const read = calls.find((c) => c.path === '/api/hermes/memory');
  assert.equal(read.search, '?profile=work');
  const chips = byClass(host, 'filter-chip');
  assert.equal(chips.length, 2);
  assert.equal(chips[0].textContent, 'work · current');
  assert.equal(chips[0].getAttribute('aria-pressed'), 'true');
  assert.equal(chips[1].getAttribute('aria-pressed'), 'false');
  const pre = byClass(host, 'group').find((n) => n.tagName === 'PRE');
  assert.equal(pre.textContent, '# work\nLikes deep coffee.');
  // Picking another profile re-reads and re-lights the chips; the pick survives the repaint.
  clickNode(chips[1]);
  await flush(6);
  const read2 = calls.filter((c) => c.path === '/api/hermes/memory').at(-1);
  assert.equal(read2.search, '?profile=personal');
  const chips2 = byClass(host, 'filter-chip');
  assert.equal(chips2[0].getAttribute('aria-pressed'), 'false');
  assert.equal(chips2[1].getAttribute('aria-pressed'), 'true');
  assert.equal(byClass(host, 'group').find((n) => n.tagName === 'PRE').textContent, '# personal');
  // Tapping the lit chip again is a no-op (no second read).
  const before = calls.filter((c) => c.path === '/api/hermes/memory').length;
  clickNode(byClass(host, 'filter-chip')[1]);
  await flush();
  assert.equal(calls.filter((c) => c.path === '/api/hermes/memory').length, before);
});

test('agent memory: reading state, empty file and the truncation note', async () => {
  // Reading: the held slot shows the desktop's line until the reply lands.
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let ctx = await openMemory({
    'GET /api/hermes/memory': async () => {
      await gate;
      return jsonResponse(200, { text: 'late reply' });
    },
  });
  clickNode(byClass(ctx.host, 'mem-tab')[2]);
  await flush(2);
  assert.ok(ctx.host.textContent.includes('Reading the memory file…'));
  release();
  await flush(6);
  assert.ok(ctx.host.textContent.includes('late reply'));

  // An empty file: the profile has no MEMORY.md yet.
  ctx = await openMemory({}, { memoryText: { work: '', personal: '' } });
  clickNode(byClass(ctx.host, 'mem-tab')[2]);
  await flush(6);
  assert.ok(ctx.host.textContent.includes('No MEMORY.md yet'));

  // The 200 KB cap: the server slices the text, the page says so.
  ctx = await openMemory({}, { memoryText: { work: 'x'.repeat(200_000), personal: '' } });
  clickNode(byClass(ctx.host, 'mem-tab')[2]);
  await flush(6);
  assert.ok(ctx.host.textContent.includes('Truncated to the first 200 KB of the file.'));
});

test('agent memory degrades per-section: a failed read shows an error block that retries', async () => {
  const { host, db } = await openMemory({}, { failMemory: true });
  clickNode(byClass(host, 'mem-tab')[2]);
  await flush(6);
  const err = byClass(host, 'state')[0];
  assert.equal(err.getAttribute('data-kind'), 'error');
  assert.ok(host.textContent.includes('Profile show failed.'));
  // The retry re-reads; while the failure holds, the error stays.
  clickNode(byText(host, 'Try again')[0]);
  await flush(6);
  assert.ok(host.textContent.includes('Profile show failed.'));
  // With the failure cleared, the retry reads the file.
  db.failMemory = false;
  clickNode(byText(host, 'Try again')[0]);
  await flush(6);
  assert.ok(host.textContent.includes('# work'));
  assert.equal(byClass(host, 'state').length, 0);
});

test('agent memory degrades on its own: profiles failure keeps the facts tab alive', async () => {
  const { host, db } = await openMemory({}, { failProfiles: true });
  // The facts tab renders fine despite the profiles read failing.
  assert.equal(byClass(host, 'mem-row').length, 3);
  clickNode(byClass(host, 'mem-tab')[2]);
  await flush(6);
  assert.equal(byClass(host, 'state')[0].getAttribute('data-kind'), 'error');
  assert.ok(host.textContent.includes('Hermes is not answering.'));
  assert.equal(byClass(host, 'filter-chip').length, 0, 'no chips without a profile list');
  // The section retry re-renders the page: with the failure cleared, the chips arrive.
  db.failProfiles = false;
  clickNode(byText(host, 'Try again')[0]);
  await flush(8);
  assert.equal(byClass(host, 'filter-chip').length, 2);
  assert.ok(host.textContent.includes('work · current'));
});

test('no profiles: the tab says so', async () => {
  const { host } = await openMemory({}, { profiles: [] });
  clickNode(byClass(host, 'mem-tab')[2]);
  await flush(6);
  assert.ok(host.textContent.includes('No profiles'));
  assert.ok(host.textContent.includes('No Hermes profiles on this computer yet.'));
  assert.equal(byClass(host, 'filter-chip').length, 0);
});

test('a stale MEMORY.md reply is dropped when another profile was picked meanwhile', async () => {
  const gates = { work: null, personal: null };
  const { host } = await openMemory({
    'GET /api/hermes/memory': ({ url }) => {
      const profile = url.searchParams.get('profile');
      return new Promise((resolve) => {
        gates[profile] = () => resolve(jsonResponse(200, { text: `TEXT-${profile}` }));
      });
    },
  });
  clickNode(byClass(host, 'mem-tab')[2]); // fires the 'work' read (held pending)
  await flush(2);
  const personalChip = byClass(host, 'filter-chip')[1];
  clickNode(personalChip); // fires the 'personal' read (seq 2)
  await flush(2);
  gates.personal(); // the newer reply lands first
  await flush(4);
  gates.work(); // the stale reply lands after — dropped (the desktop's hmemSeq)
  await flush(4);
  const pre = byClass(host, 'group').find((n) => n.tagName === 'PRE');
  assert.equal(pre.textContent, 'TEXT-personal');
});

test('a page-read failure shows the error block; Try again refetches', async () => {
  mem.__resetForTests();
  const db = fixtureDb();
  db.failFacts = true;
  installFetch({
    'GET /api/memory/facts': () =>
      db.failFacts
        ? jsonResponse(500, { error: { code: 'server_error', message: 'Facts store is locked.' } })
        : jsonResponse(200, { facts: db.facts }),
    'GET /api/memory/commitments': () => jsonResponse(200, { commitments: db.commitments }),
    'GET /api/hermes/profiles': () => jsonResponse(200, { profiles: db.profiles }),
  });
  const host = globalThis.document.createElement('div');
  host.__mounted = true;
  host.append(await mem.render());
  await flush();
  assert.equal(byClass(host, 'state')[0].getAttribute('data-kind'), 'error');
  assert.ok(host.textContent.includes('Facts store is locked.'));
  db.failFacts = false;
  clickNode(byText(host, 'Try again')[0]);
  await flush(6);
  const fresh = host.children[0];
  assert.equal(byClass(fresh, 'mem-row').length, 3, 'the retry swapped in the live page');
});

test('a concurrent render joins the running read instead of firing a second one', async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const fake = installFetch({
    'GET /api/memory/facts': async () => {
      await gate;
      return jsonResponse(200, { facts: fixtureDb().facts });
    },
    'GET /api/memory/commitments': () => jsonResponse(200, { commitments: [] }),
    'GET /api/hermes/profiles': () => jsonResponse(200, { profiles: [] }),
  });
  const first = mem.render();
  const second = mem.render(); // joins the in-flight read
  release();
  const [a, b] = await Promise.all([first, second]);
  await flush(4);
  assert.equal(
    fake.calls.filter((c) => c.path === '/api/memory/facts').length,
    1,
    'one read for two renders',
  );
  assert.equal(byClass(a, 'mem-tab').length, 3);
  assert.equal(byClass(b, 'mem-tab').length, 3);
  // Once it settled, a fresh render refetches.
  const host = globalThis.document.createElement('div');
  host.__mounted = true;
  host.append(await mem.render());
  await flush(4);
  assert.equal(fake.calls.filter((c) => c.path === '/api/memory/facts').length, 2);
});

test('the desktop URL routes the reads too, and the tab pick survives a re-render', async () => {
  dom.store.set('hermes.mobile.desktopUrl', 'http://desktop.local:8742/');
  const { host, calls } = await openMemory();
  assert.ok(calls[0].url.startsWith('http://desktop.local:8742/api'));
  // Pick a tab, re-render (a navigation): the module state keeps the tab.
  clickNode(byClass(host, 'mem-tab')[1]);
  await flush();
  const host2 = globalThis.document.createElement('div');
  host2.__mounted = true;
  host2.append(await mem.render());
  await flush(4);
  assert.equal(byClass(host2, 'mem-tab')[1].getAttribute('aria-selected'), 'true');
  assert.ok(host2.textContent.includes('3 open'));
});

test('a tab picked before the page mounts only repaints once it is connected', async () => {
  mem.__resetForTests();
  installFetch({
    'GET /api/memory/facts': () => jsonResponse(200, { facts: fixtureDb().facts }),
    'GET /api/memory/commitments': () =>
      jsonResponse(200, { commitments: fixtureDb().commitments }),
    'GET /api/hermes/profiles': () => jsonResponse(200, { profiles: fixtureDb().profiles }),
  });
  const root = await mem.render(); // the router has not taken it yet: not connected
  clickNode(byClass(root, 'mem-tab')[1]); // the repaint hits the disconnected guard (no-op)
  await flush();
  assert.equal(
    byClass(root, 'mem-tab')[1].getAttribute('aria-selected'),
    'false',
    'the strip only redraws once the root is connected',
  );
  const host = globalThis.document.createElement('div');
  host.__mounted = true;
  host.append(root);
  clickNode(byClass(root, 'mem-tab')[2]);
  await flush();
  assert.equal(byClass(root, 'mem-tab')[2].getAttribute('aria-selected'), 'true');
  assert.equal(byClass(root, 'mem-tab')[1].getAttribute('aria-selected'), 'false');
});

test('a MEMORY.md reply that lands after a state reset is dropped', async () => {
  mem.__resetForTests();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  installFetch({
    'GET /api/memory/facts': () => jsonResponse(200, { facts: fixtureDb().facts }),
    'GET /api/memory/commitments': () => jsonResponse(200, { commitments: [] }),
    'GET /api/hermes/profiles': () => jsonResponse(200, { profiles: fixtureDb().profiles }),
    'GET /api/hermes/memory': async () => {
      await gate;
      return jsonResponse(200, { text: 'late' });
    },
  });
  const root = await mem.render();
  const host = globalThis.document.createElement('div');
  host.__mounted = true;
  host.append(root);
  clickNode(byClass(root, 'mem-tab')[2]); // fires the gated read
  await flush(2);
  mem.__resetForTests(); // the page went away mid-read
  release();
  await flush(6); // the stale reply lands on a null ui: dropped, no crash
  const root2 = await mem.render(); // a fresh visit still works
  await flush(4);
  assert.equal(byClass(root2, 'mem-tab').length, 3);
});

test('malformed bodies read as empty lists, never a crash', async () => {
  const { host } = await openMemory({
    'GET /api/memory/facts': () => jsonResponse(200, {}),
    'GET /api/memory/commitments': () => jsonResponse(200, {}),
    'GET /api/hermes/profiles': () => jsonResponse(200, {}),
  });
  assert.ok(host.textContent.includes('Nothing yet'));
  clickNode(byClass(host, 'mem-tab')[2]);
  await flush(6);
  assert.ok(host.textContent.includes('No profiles'));
});

test('the search field ignores other keys and an Escape with nothing to clear', async () => {
  const many = Array.from({ length: 10 }, (_, i) => ({ id: `f${i}`, text: `Fact ${i}` }));
  const { host } = await openMemory({}, { facts: many });
  const search = byClass(host, 'search-field')[0];
  fire(search, 'keydown', { key: 'a' });
  await flush();
  assert.equal(byClass(host, 'mem-row').length, 8, 'ordinary keys leave the list alone');
  fire(search, 'keydown', { key: 'Escape' }); // nothing typed: no-op
  await flush();
  assert.equal(byClass(host, 'mem-row').length, 8);
});
