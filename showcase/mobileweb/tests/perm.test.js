// Tests for lib/perm.js — the mirrored permission vocabulary and the run gate. Pure; no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PERMISSION_MODE,
  execNeedsApproval,
  normalizeMode,
  PERMISSION_MODE_OPTIONS,
  PERMISSION_MODES,
} from '../lib/perm.js';

test('the vocabulary matches the sidecar contract', () => {
  assert.deepEqual(PERMISSION_MODES, ['supervised', 'auto', 'full']);
  assert.equal(DEFAULT_PERMISSION_MODE, 'auto');
  assert.deepEqual(
    PERMISSION_MODE_OPTIONS.map((o) => o.value),
    PERMISSION_MODES,
    'options cover every mode, in picker order',
  );
  for (const o of PERMISSION_MODE_OPTIONS) {
    assert.ok(o.label && o.hint, `${o.value} carries a label and a hint`);
  }
});

test('normalizeMode is case/whitespace tolerant and falls back safely', () => {
  assert.equal(normalizeMode('Supervised'), 'supervised');
  assert.equal(normalizeMode(' full '), 'full');
  assert.equal(normalizeMode('auto'), 'auto');
  assert.equal(normalizeMode('yolo'), DEFAULT_PERMISSION_MODE);
  assert.equal(normalizeMode(null), DEFAULT_PERMISSION_MODE);
  assert.equal(normalizeMode(undefined), DEFAULT_PERMISSION_MODE);
  assert.equal(normalizeMode(42), DEFAULT_PERMISSION_MODE);
});

test('execNeedsApproval asks only in Supervised mode', () => {
  assert.equal(execNeedsApproval('supervised'), true);
  assert.equal(execNeedsApproval('auto'), false);
  assert.equal(execNeedsApproval('full'), false);
  assert.equal(execNeedsApproval('nonsense'), false, 'an unknown mode falls back to auto');
  assert.equal(execNeedsApproval(null), false);
});
