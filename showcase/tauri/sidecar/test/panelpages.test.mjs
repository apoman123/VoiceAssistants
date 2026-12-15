// The panel's pages: every sidebar button has its pane and its render function, the About page is gone (nothing
// links to it, and an old request for it opens Home), and the Second brain page is gone too (the app is the
// Hermes agent's interface — the agent's pieces live in the Hermes tabs). Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const html = read('../../../panel/index.html'),
  js = read('../../../panel/panel.js');
const navPages = [...html.matchAll(/data-page="([a-z]+)"/g)].map((x) => x[1]);
const panes = [...html.matchAll(/id="pane-([a-z]+)"/g)].map((x) => x[1]);
const PANES = js
  .match(/const PANES = \{([^}]+)\}/)[1]
  .split(',')
  .map((x) => x.trim().split(':')[0].trim())
  .filter(Boolean);
assert.deepEqual(navPages, panes, 'a pane per sidebar button, in order');
assert.deepEqual(PANES, navPages, 'a render function per page, in order');
// Second brain: no button, pane, render code or manual mention left (the app has no agent pieces of its own).
assert.ok(!navPages.includes('secondbrain') && !/nav-secondbrain|pane-secondbrain/.test(html));
assert.ok(!/secondBrainPage|function sbInit|onBrain/.test(js), 'no Second brain render code');
assert.ok(!/>\s*Second brain\s*</.test(html), 'no Second brain button');

// About: no button, pane, render code or link left.
assert.ok(!navPages.includes('about') && !/nav-about|pane-about/.test(html));
assert.ok(!/aboutPage|function maker|const KEN\b|show\('about'/.test(js), 'no About render code');
for (const f of [
  '../sidekick.mjs',
  '../../src-tauri/src/main.rs',
  '../../../voiceassistants/host.js',
  '../../../onboarding/onboarding.js',
]) {
  let t = '';
  try {
    t = read(f);
  } catch {
    continue;
  }
  assert.ok(
    !/openPanel\('about'\)|tab: 'about'|"about"\)|page=about/.test(t),
    `${f} opens no About page`,
  );
}
// Its help links moved to General, and the manual says so.
assert.match(js, /group\(\s*'Help',\s*null,\s*null,[^]*Save diagnostics/);
const { aboutVoiceAssistants } = await import('../about.mjs');
const man = aboutVoiceAssistants({
  name: 'R',
  looks: ['A', 'B'],
  mac: true,
  linux: false,
  snap: true,
  pointer: true,
  voice: true,
  hotkeys: true,
  wake: true,
});
assert.ok(!/and About \(|in About/.test(man), 'the manual has no About page');
assert.ok(!/Second brain/.test(man), 'the manual has no Second brain page');

// A request for a page that's gone (an old 'about') falls back to Home instead of throwing, and a
// retired name (agents, general) opens the page it became: run show()'s guard.
const guard = js.match(/const RENAMED_TABS = \{[^}]+\};\s*if \(!PANES\[name\]\) name = [^;]+;/)[0];
const show = vm.runInNewContext(`(name) => { ${guard} return name; }`, {
  PANES: Object.fromEntries(PANES.map((k) => [k, 1])),
});
assert.equal(show('about'), 'home');
assert.equal(show('agents'), 'sessions', 'the retired agents name opens Sessions');
assert.equal(show('general'), 'settings', 'the retired general name opens Settings');
assert.equal(show('settings'), 'settings', 'settings is a page now, not a redirect to model');
assert.equal(show('secondbrain'), 'home', 'a request for the removed page falls back to Home');
console.log('panel pages tests: passed');
