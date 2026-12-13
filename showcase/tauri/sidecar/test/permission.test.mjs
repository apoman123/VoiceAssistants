// permission.mjs: the mode vocabulary normalizes, and the gates ask exactly when the modes promise.
// Run: npm test
import assert from 'node:assert/strict';
import {
  DEFAULT_PERMISSION_MODE,
  GIT_ACTIONS,
  PERMISSION_MODES,
  PERMISSION_MODE_OPTIONS,
  execNeedsApproval,
  gitNeedsConfirm,
  normalizeMode,
} from '../permission.mjs';

// ---------- vocabulary ----------
assert.deepEqual(PERMISSION_MODES, ['supervised', 'auto', 'full']);
assert.equal(DEFAULT_PERMISSION_MODE, 'auto');
assert.deepEqual(
  PERMISSION_MODE_OPTIONS.map((o) => o.value),
  PERMISSION_MODES,
  'the pickers offer every mode, in order',
);
assert.ok(
  PERMISSION_MODE_OPTIONS.every((o) => o.label && o.hint),
  'every picker option carries a label and a hint',
);

// ---------- normalize ----------
assert.equal(normalizeMode('Supervised'), 'supervised');
assert.equal(normalizeMode(' full '), 'full');
assert.equal(normalizeMode('auto'), 'auto');
assert.equal(normalizeMode('yolo'), DEFAULT_PERMISSION_MODE);
assert.equal(normalizeMode(null), DEFAULT_PERMISSION_MODE);
assert.equal(normalizeMode(undefined), DEFAULT_PERMISSION_MODE);
assert.equal(normalizeMode(42), DEFAULT_PERMISSION_MODE);

// ---------- exec approval ----------
assert.equal(execNeedsApproval('supervised'), true);
assert.equal(execNeedsApproval('auto'), false, 'the closed sandbox runs without a prompt');
assert.equal(execNeedsApproval('full'), false);

// ---------- git confirmations ----------
for (const action of GIT_ACTIONS) {
  assert.equal(gitNeedsConfirm('supervised', action), true, `supervised confirms ${action}`);
  assert.equal(gitNeedsConfirm('auto', action), true, `auto confirms ${action}`);
}
assert.equal(gitNeedsConfirm('full', 'commit'), false, 'full commits without asking');
assert.equal(gitNeedsConfirm('full', 'push'), true, 'a push is outward: full still confirms');
assert.equal(gitNeedsConfirm('full', 'pr'), true, 'a PR is outward: full still confirms');
assert.equal(gitNeedsConfirm('full', 'rebase'), true, 'an unknown action never runs automatically');

console.log('permission tests: passed');
