// Static source guards (spec §9 item 27) — no runtime behavior under test:
//  1. Zero window.prompt/confirm/alert call sites in app.js and views/*.js —
//     the mobileweb WKWebView rule (native dialogs do not reliably show there;
//     every confirm/prompt flow renders inline). Comments may NAME the APIs;
//     only call sites (a `(` after the name) are violations.
//  2. Zero occurrences of the two forbidden fence-key strings in ANY mobileweb
//     file — they must never be built client-side for this surface (the gateway
//     schema is extra=forbid; the server rejects them, §4.3). The needles are
//     assembled at runtime so this guard file itself stays clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const testsDir = dirname(fileURLToPath(import.meta.url));
const root = join(testsDir, '..'); // showcase/mobileweb

// ── Helpers ───────────────────────────────────────────────────────────

/** Every file under `dir`, recursively; node_modules/.git/dist skipped. */
function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const rel = (p) => relative(root, p).split(sep).join('/');

/** Call-site patterns: the dialog name followed by an opening paren. */
const WINDOW_DIALOG_CALL = /\bwindow\s*\.\s*(prompt|confirm|alert)\s*\(/;
// Bare global call (module-scope `confirm(...)` is the same native dialog);
// a dot or word char before the name means a method/identifier, not a global.
const BARE_DIALOG_CALL = /(^|[^.\w])(prompt|confirm|alert)\s*\(/;

// ── 1. No native-dialog call sites in the UI layer ────────────────────

const uiFiles = [
  join(root, 'app.js'),
  ...readdirSync(join(root, 'views'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => join(root, 'views', f)),
];

test('app.js and views/*.js contain zero window.prompt/confirm/alert call sites', () => {
  const violations = [];
  for (const file of uiFiles) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (WINDOW_DIALOG_CALL.test(line)) violations.push(`${rel(file)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(
    violations,
    [],
    `WKWebView rule: native dialogs never render reliably — use inline UI.\n${violations.join('\n')}`,
  );
});

test('app.js and views/*.js contain zero bare prompt/confirm/alert call sites', () => {
  const violations = [];
  for (const file of uiFiles) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      // The window-qualified check above owns `window.X(`; skip those here so
      // each violation is reported once, by its precise rule.
      if (BARE_DIALOG_CALL.test(line) && !WINDOW_DIALOG_CALL.test(line)) {
        violations.push(`${rel(file)}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(
    violations,
    [],
    `A bare confirm(...)/alert(...)/prompt(...) is the same native dialog.\n${violations.join('\n')}`,
  );
});

// ── 2. The forbidden fence keys appear nowhere in mobileweb ───────────

// Assembled at runtime: the contiguous literals must not exist in ANY file of
// this tree — including this one — so the guard cannot trip on its own source.
const FORBIDDEN = [['prompt', '_id'].join(''), ['execution', '_generation'].join('')];

test('no mobileweb file contains the forbidden fence-key strings', () => {
  const files = walk(root);
  const violations = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    for (const needle of FORBIDDEN) {
      if (content.includes(needle)) violations.push(`${rel(file)}: contains a fence key`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Fence keys are server-side only (the gateway schema is extra=forbid).\n${violations.join('\n')}`,
  );
});

// ── Sanity: the guards are not vacuous ────────────────────────────────

test('the guard walk sees the real tree (non-vacuous)', () => {
  const files = walk(root);
  const names = files.map(rel);
  for (const expected of [
    'app.js',
    'index.html',
    'lib/api.js',
    'lib/stream.js',
    'lib/cronform.js',
    'views/abilities.js',
  ]) {
    assert.ok(names.includes(expected), `missing ${expected} — the guard would pass vacuously`);
  }
  assert.ok(uiFiles.length >= 9, `expected app.js + 8 view files, saw ${uiFiles.length}`);
  assert.ok(files.length >= uiFiles.length, 'the fence-key walk must cover at least the UI layer');
});

test('the dialog patterns match real call sites and spare comments', () => {
  // Call sites ARE caught (both forms).
  assert.match('window.confirm("sure?")', WINDOW_DIALOG_CALL);
  assert.match('window . alert ( "x" )', WINDOW_DIALOG_CALL);
  assert.match('if (ok) confirm("sure?")', BARE_DIALOG_CALL);
  assert.match('alert(`boom`)', BARE_DIALOG_CALL);
  // Comments naming the APIs are NOT call sites.
  assert.doesNotMatch('* WKWebView has no window.prompt and', WINDOW_DIALOG_CALL);
  assert.doesNotMatch('* instead of using window.confirm.', WINDOW_DIALOG_CALL);
  // Method calls and identifiers are not global dialogs.
  assert.doesNotMatch('hub.confirmRequest(id)', BARE_DIALOG_CALL);
  assert.doesNotMatch('reconfirm(', BARE_DIALOG_CALL);
  assert.doesNotMatch('const confirmState = {};', BARE_DIALOG_CALL);
});
