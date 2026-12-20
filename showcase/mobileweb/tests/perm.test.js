// Tests for lib/perm.js — the mirrored permission vocabulary, the run gate and the camera
// error mapping. Pure; no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CAMERA_ERROR_CODES,
  classifyCameraError,
  DEFAULT_PERMISSION_MODE,
  execNeedsApproval,
  hasCameraApi,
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

test('the camera error codes cover every actionable outcome', () => {
  assert.deepEqual(CAMERA_ERROR_CODES, ['denied', 'no-camera', 'busy', 'unavailable']);
});

test('classifyCameraError maps DOMException names to codes', () => {
  assert.equal(classifyCameraError(new DOMException('no', 'NotAllowedError')), 'denied');
  assert.equal(classifyCameraError({ name: 'SecurityError' }), 'denied');
  assert.equal(classifyCameraError({ name: 'NotFoundError' }), 'no-camera');
  assert.equal(classifyCameraError({ name: 'DevicesNotFoundError' }), 'no-camera');
  assert.equal(classifyCameraError({ name: 'OverconstrainedError' }), 'no-camera');
  assert.equal(classifyCameraError({ name: 'ConstraintNotSatisfiedError' }), 'no-camera');
  assert.equal(classifyCameraError({ name: 'NotReadableError' }), 'busy');
  assert.equal(classifyCameraError({ name: 'TrackStartError' }), 'busy');
});

test('classifyCameraError falls back to unavailable for anything else', () => {
  assert.equal(classifyCameraError({ name: 'AbortError' }), 'unavailable');
  assert.equal(classifyCameraError({ name: 'WeirdError' }), 'unavailable');
  assert.equal(classifyCameraError({}), 'unavailable');
  assert.equal(classifyCameraError({ name: 42 }), 'unavailable');
  assert.equal(classifyCameraError(null), 'unavailable');
  assert.equal(classifyCameraError(undefined), 'unavailable');
  assert.equal(
    classifyCameraError('NotAllowedError'),
    'unavailable',
    'a bare string carries no DOMException name',
  );
});

test('hasCameraApi probes the window for getUserMedia', () => {
  assert.equal(hasCameraApi({ navigator: { mediaDevices: { getUserMedia() {} } } }), true);
  assert.equal(hasCameraApi({ navigator: { mediaDevices: {} } }), false);
  assert.equal(hasCameraApi({ navigator: {} }), false);
  assert.equal(hasCameraApi({}), false);
  assert.equal(hasCameraApi(null), false);
  assert.equal(hasCameraApi(undefined), false);
});
