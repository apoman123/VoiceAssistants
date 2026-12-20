// Tests for views/more.js — the More hub: the mobile-only routes hub.
//
// Two layers, both offline:
//   1. PURE unit tests of the exported hub list (HUB_ITEMS): the four phone-only
//      destinations in the drawer's order, every view a known route.
//   2. Integration tests of render(): a minimal DOM shim stands in for the
//      document (the view builds everything through lib/ui.js el()); every row
//      is a hash link the router resolves through lib/state.js parseHash, so
//      "the links resolve" is asserted against the real router logic.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { HUB_ITEMS, render } from '../views/more.js';
import { VIEWS, parseHash } from '../lib/state.js';

// ── Minimal DOM shim ─────────────────────────────────────────────────────────
// Enough of the document/element surface for lib/ui.js el(): createElement,
// textContent, className, setAttribute, append.

class FakeEl {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attributes = {};
    this._text = undefined;
  }
  get className() {
    return this.attributes.class ?? '';
  }
  set className(v) {
    this.attributes.class = String(v);
  }
  get textContent() {
    const kidText = this.children.map((c) => c.textContent ?? '').join('');
    return this._text != null ? this._text + kidText : kidText;
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  addEventListener(type, fn) {
    (this.listeners ??= {})[type] = fn;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this._text = undefined;
    this.children = [...nodes];
  }
}

globalThis.document = {
  createElement: (tag) => new FakeEl(tag),
  createTextNode: (text) => ({ textContent: String(text) }),
};

/** Depth-first search over element children. */
function all(node, pred, out = []) {
  for (const c of node.children) {
    if (c instanceof FakeEl) {
      if (pred(c)) out.push(c);
      all(c, pred, out);
    }
  }
  return out;
}

const byClass = (node, cls) => all(node, (n) => n.className.split(/\s+/).includes(cls));

// ── 1. Pure logic: the hub list ──────────────────────────────────────────────

describe('pure logic', () => {
  test('HUB_ITEMS are the four phone-only routes in the drawer order', () => {
    assert.deepEqual(
      HUB_ITEMS.map((it) => it.view),
      ['profiles', 'cron', 'connect', 'status'],
    );
  });

  test('every hub view is a known route and every entry carries glyph, label and desc', () => {
    for (const it of HUB_ITEMS) {
      assert.ok(VIEWS.includes(it.view), `${it.view} is a known view`);
      assert.ok(it.glyph.length > 0, `${it.view} has a glyph`);
      assert.ok(it.label.length > 0, `${it.view} has a label`);
      assert.ok(it.desc.length > 0, `${it.view} has a description`);
    }
  });

  test('the hub keeps Profiles, Cron, Connect and Status reachable', () => {
    const views = HUB_ITEMS.map((it) => it.view);
    for (const required of ['profiles', 'cron', 'connect', 'status'])
      assert.ok(views.includes(required), `${required} stays reachable`);
  });
});

// ── 2. Integration: render() ─────────────────────────────────────────────────

describe('render', () => {
  test('renders the This phone heading and one linked row per hub item', async () => {
    const node = await render();
    assert.equal(node.tagName, 'div');
    const h2 = all(node, (n) => n.tagName === 'h2');
    assert.equal(h2.length, 1);
    assert.equal(h2[0].textContent, 'This phone');
    assert.ok(byClass(node, 'view-heading-left').length === 1);

    const rows = byClass(node, 'row');
    assert.equal(rows.length, 4);
    assert.ok(
      rows.every((r) => r.tagName === 'a'),
      'every row is a link',
    );
  });

  test('every row links through a hash href the router resolves to a known view', async () => {
    const node = await render();
    const rows = byClass(node, 'row');
    assert.deepEqual(
      rows.map((r) => r.attributes.href),
      ['#/profiles', '#/cron', '#/connect', '#/status'],
    );
    for (const row of rows) {
      const parsed = parseHash(row.attributes.href);
      assert.ok(parsed, `${row.attributes.href} parses`);
      assert.ok(VIEWS.includes(parsed.view), `${parsed.view} is a known view`);
    }
  });

  test('every row shows the glyph, the label and the description', async () => {
    const node = await render();
    const rows = byClass(node, 'row');
    rows.forEach((row, i) => {
      const it = HUB_ITEMS[i];
      const glyph = byClass(row, 'tab-glyph')[0];
      assert.equal(glyph.textContent, it.glyph);
      assert.equal(glyph.attributes['aria-hidden'], 'true');
      const titles = byClass(row, 'row-title');
      assert.equal(titles[0].textContent, it.label);
      const metas = byClass(row, 'row-meta');
      assert.equal(metas[0].textContent, it.desc);
    });
  });

  test('the router param is accepted and unused (the hub has no sub-routes)', async () => {
    const a = await render();
    const b = await render('anything');
    const c = await render(undefined);
    assert.equal(byClass(b, 'row').length, 4);
    assert.equal(byClass(c, 'row').length, 4);
    assert.equal(byClass(a, 'row').length, 4);
  });
});
