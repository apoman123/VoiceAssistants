// Tests for lib/cronform.js — the cron draft → preview → save state machine,
// the §2.3 field-cap mirror, the two-step confirm reducer and the
// optimistic-toggle-with-rollback reducer shared by the abilities rows
// (spec §9 item 26). Pure logic; no DOM, no fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CRON_CONFIRM_VERBS,
  CRON_FIELD_CAPS,
  CRON_ID_MAX,
  abilitiesReducer,
  confirmReducer,
  createAbilitiesState,
  createConfirmState,
  createCronForm,
  cronFormBody,
  cronFormCanSave,
  cronFormReducer,
  cronNeedsConfirm,
  normalizeFormError,
  validateCronJob,
} from '../lib/cronform.js';

// ── The frozen §2.3 caps ──────────────────────────────────────────────

test('the field caps mirror §2.3 exactly', () => {
  assert.deepEqual(CRON_FIELD_CAPS, {
    name: 120,
    prompt: 8000,
    schedule: 200,
    deliver: 120,
    model: 300,
    provider: 300,
    base_url: 300,
    script: 8000,
    timezone: 64,
  });
  assert.equal(CRON_ID_MAX, 200);
  assert.ok(Object.isFrozen(CRON_FIELD_CAPS));
  assert.throws(() => {
    CRON_FIELD_CAPS.name = 1;
  }, TypeError);
});

// ── validateCronJob: caps, trimming, whitelist ────────────────────────

test('a valid create draft normalizes with no errors', () => {
  const { job, errors } = validateCronJob({
    name: ' Daily brief ',
    schedule: '0 9 * * *',
    deliver: 'local',
  });
  assert.deepEqual(job, { name: 'Daily brief', schedule: '0 9 * * *', deliver: 'local' });
  assert.deepEqual(errors, []);
});

test('every capped field flags one error just over its cap and passes at the cap', () => {
  for (const [field, cap] of Object.entries(CRON_FIELD_CAPS)) {
    const base = field === 'schedule' ? {} : { schedule: 'daily' }; // schedule itself is the create-required field
    const over = validateCronJob({ ...base, [field]: 'x'.repeat(cap + 1) });
    assert.equal(over.errors.length, 1, `${field} over cap`);
    assert.equal(over.errors[0].field, field);
    assert.equal(over.job[field], undefined);
    const atCap = validateCronJob({ ...base, [field]: 'x'.repeat(cap) });
    assert.deepEqual(atCap.errors, [], `${field} at cap`);
    assert.equal(atCap.job[field].length, cap);
  }
});

test('an oversized schedule on create reports the cap error only once', () => {
  const { errors } = validateCronJob({ schedule: 'x'.repeat(201) });
  assert.deepEqual(
    errors.map((e) => e.field),
    ['schedule'], // not cap-error + required-error
  );
});

test('schedule is required on create but not on update', () => {
  const create = validateCronJob({ name: 'x' });
  assert.deepEqual(create.errors, [{ field: 'schedule', message: 'A schedule is required.' }]);
  const blank = validateCronJob({ name: 'x', schedule: '   ' });
  assert.equal(blank.errors.length, 1);
  const update = validateCronJob({ id: 'job-1', name: 'x' });
  assert.deepEqual(update.errors, []);
  assert.equal(update.job.id, 'job-1');
});

test('ids are trimmed, capped like sessions, and slash-free', () => {
  assert.equal(validateCronJob({ id: '  job-1  ', schedule: 'daily' }).job.id, 'job-1');
  const long = validateCronJob({ id: 'j'.repeat(CRON_ID_MAX + 1) });
  assert.deepEqual(
    long.errors.map((e) => e.field),
    ['id'],
  );
  const slashed = validateCronJob({ id: 'a/b' });
  assert.deepEqual(
    slashed.errors.map((e) => e.field),
    ['id'],
  );
  assert.equal(slashed.job.id, undefined);
  // A blank id means create, not update.
  assert.equal(validateCronJob({ id: '   ', schedule: 'daily' }).job.id, undefined);
});

test('unknown keys are dropped and empty strings never ride the job', () => {
  const { job } = validateCronJob({
    schedule: 'daily',
    name: '   ',
    bogus: 'x',
    state: 'scheduled', // a server-side record field, not a create field
  });
  assert.deepEqual(job, { schedule: 'daily' });
});

test('validateCronJob never throws on garbage input', () => {
  assert.doesNotThrow(() => validateCronJob(null));
  assert.doesNotThrow(() => validateCronJob('nope'));
  assert.deepEqual(validateCronJob(null).job, {});
});

// ── The draft → preview → save state machine (§5.3) ───────────────────

test('the form starts in draft, blank and idle', () => {
  const state = createCronForm();
  assert.equal(state.phase, 'draft');
  assert.equal(state.busy, false);
  assert.equal(state.draft.name, '');
  assert.equal(state.preview, null);
  assert.equal(state.error, null);
});

test('load populates the draft for edit mode; reset blanks it', () => {
  const job = { id: 'job-1', name: 'Brief', schedule: '0 9 * * *', profile: 'work' };
  const loaded = cronFormReducer(createCronForm(), { type: 'load', job });
  assert.equal(loaded.phase, 'draft');
  assert.equal(loaded.draft.id, 'job-1');
  assert.equal(loaded.draft.name, 'Brief');
  assert.equal(loaded.draft.profile, 'work');
  const reset = cronFormReducer(loaded, { type: 'reset' });
  assert.equal(reset.draft.name, '');
  assert.equal(reset.draft.id, '');
});

test('setField edits the draft; any edit invalidates a shown preview', () => {
  let state = createCronForm();
  state = cronFormReducer(state, { type: 'setField', field: 'name', value: 'Brief' });
  assert.equal(state.draft.name, 'Brief');
  // A clean preview, then an edit: back to draft, preview/error/saved cleared.
  state = cronFormReducer(state, { type: 'previewStart' });
  state = cronFormReducer(state, { type: 'previewDone', body: { job: {}, errors: [] } });
  assert.equal(state.phase, 'preview');
  state = cronFormReducer(state, { type: 'setField', field: 'schedule', value: 'daily' });
  assert.equal(state.phase, 'draft');
  assert.equal(state.preview, null);
  assert.equal(state.draft.schedule, 'daily');
});

test('preview walks draft → previewing → preview and back on failure', () => {
  let state = createCronForm();
  state = cronFormReducer(state, { type: 'previewStart' });
  assert.equal(state.phase, 'previewing');
  assert.equal(state.busy, true);
  state = cronFormReducer(state, {
    type: 'previewDone',
    body: { job: { schedule: 'daily' }, errors: [] },
  });
  assert.equal(state.phase, 'preview');
  assert.equal(state.busy, false);
  assert.deepEqual(state.preview.errors, []);

  let failing = cronFormReducer(createCronForm(), { type: 'previewStart' });
  failing = cronFormReducer(failing, {
    type: 'previewFail',
    error: { code: 'network', message: 'Down.', status: 0 },
  });
  assert.equal(failing.phase, 'error');
  assert.equal(failing.busy, false);
  assert.deepEqual(failing.error, { code: 'network', message: 'Down.', status: 0 });
});

test('save is gated on a clean preview and walks saving → saved', () => {
  // No save from draft.
  let state = cronFormReducer(createCronForm(), { type: 'saveStart' });
  assert.equal(state.phase, 'draft');
  // No save with preview errors.
  state = cronFormReducer(state, { type: 'previewStart' });
  state = cronFormReducer(state, {
    type: 'previewDone',
    body: { job: {}, errors: [{ field: 'schedule', message: 'required' }] },
  });
  state = cronFormReducer(state, { type: 'saveStart' });
  assert.equal(state.phase, 'preview');
  assert.equal(cronFormCanSave(state), false);
  // Clean preview saves.
  state = cronFormReducer(state, { type: 'setField', field: 'schedule', value: 'daily' });
  state = cronFormReducer(state, { type: 'previewStart' });
  state = cronFormReducer(state, {
    type: 'previewDone',
    body: { job: { schedule: 'daily' }, errors: [] },
  });
  assert.equal(cronFormCanSave(state), true);
  state = cronFormReducer(state, { type: 'saveStart' });
  assert.equal(state.phase, 'saving');
  assert.equal(state.busy, true);
  state = cronFormReducer(state, { type: 'saveDone', body: { ok: true, job: { id: 'job-1' } } });
  assert.equal(state.phase, 'saved');
  assert.deepEqual(state.saved, { id: 'job-1' });
  assert.equal(state.preview, null);
});

test('a failed save lands in error with the typed { code, message, status }', () => {
  let state = createCronForm();
  state = cronFormReducer(state, { type: 'previewStart' });
  state = cronFormReducer(state, { type: 'previewDone', body: { job: {}, errors: [] } });
  state = cronFormReducer(state, { type: 'saveStart' });
  state = cronFormReducer(state, {
    type: 'saveFail',
    error: { code: 'gateway_unavailable', message: 'Down.', status: 503 },
  });
  assert.equal(state.phase, 'error');
  assert.equal(state.busy, false);
  assert.deepEqual(state.error, {
    code: 'gateway_unavailable',
    message: 'Down.',
    status: 503,
  });
  // Editing recovers: the error clears and the form is draft again.
  state = cronFormReducer(state, { type: 'setField', field: 'name', value: 'x' });
  assert.equal(state.phase, 'draft');
  assert.equal(state.error, null);
});

test('one action at a time: busy blocks new runs, and late answers cannot hit the next', () => {
  let state = createCronForm();
  state = cronFormReducer(state, { type: 'previewStart' });
  // A second previewStart while busy is a no-op (same object).
  assert.equal(cronFormReducer(state, { type: 'previewStart' }), state);
  // A late previewDone from a previous run is ignored once the phase moved on.
  const stale = { ...state, phase: 'draft' };
  assert.equal(cronFormReducer(stale, { type: 'previewDone', body: {} }), stale);
  // Edits are locked while a run is in flight.
  assert.equal(cronFormReducer(state, { type: 'setField', field: 'name', value: 'x' }), state);
  // saveDone outside saving is ignored.
  const saving = cronFormReducer(createCronForm(), { type: 'saveStart' });
  assert.equal(cronFormReducer(saving, { type: 'saveDone', body: {} }), saving);
});

test('cronFormCanSave is false in every non-clean-preview phase', () => {
  assert.equal(cronFormCanSave(createCronForm()), false);
  assert.equal(cronFormCanSave(null), false);
  const previewing = cronFormReducer(createCronForm(), { type: 'previewStart' });
  assert.equal(cronFormCanSave(previewing), false); // busy
});

test('cronFormBody builds the save body: blank fields and profile dropped', () => {
  let state = createCronForm();
  state = cronFormReducer(state, { type: 'setField', field: 'name', value: ' Brief ' });
  state = cronFormReducer(state, { type: 'setField', field: 'schedule', value: 'daily' });
  assert.deepEqual(cronFormBody(state), {
    job: { name: 'Brief', schedule: 'daily' },
    profile: null,
  });
  state = cronFormReducer(state, { type: 'setField', field: 'profile', value: 'work' });
  state = cronFormReducer(state, { type: 'setField', field: 'id', value: '  job-1 ' });
  const { job, profile } = cronFormBody(state);
  assert.equal(job.id, 'job-1'); // update shape
  assert.equal(profile, 'work');
  // Unknown draft keys never ride the body.
  const polluted = { draft: { schedule: 'daily', bogus: 'x' } };
  assert.deepEqual(cronFormBody(polluted).job, { schedule: 'daily' });
});

// ── normalizeFormError ────────────────────────────────────────────────

test('normalizeFormError keeps the typed shape and defaults the rest', () => {
  assert.deepEqual(normalizeFormError({ code: 'rest_conflict', message: 'x', status: 409 }), {
    code: 'rest_conflict',
    message: 'x',
    status: 409,
  });
  assert.deepEqual(normalizeFormError(new Error('boom')), {
    code: 'unknown',
    message: 'boom',
    status: null,
  });
  assert.deepEqual(normalizeFormError(null), {
    code: 'unknown',
    message: 'Something went wrong.',
    status: null,
  });
});

// ── The two-step confirm reducer (§5.2) ───────────────────────────────

test('cronNeedsConfirm covers delete plus the verbs that start/stop real work', () => {
  assert.deepEqual([...CRON_CONFIRM_VERBS], ['delete', 'trigger', 'cancel', 'fire']);
  for (const verb of ['delete', 'trigger', 'cancel', 'fire']) {
    assert.equal(cronNeedsConfirm(verb), true, verb);
  }
  for (const verb of ['pause', 'resume', '', null, undefined]) {
    assert.equal(cronNeedsConfirm(verb), false, String(verb));
  }
});

test('the confirm reducer walks idle → asking → confirmed → idle', () => {
  let state = createConfirmState();
  assert.deepEqual(state, { mode: 'idle', asking: null, confirmed: null });
  state = confirmReducer(state, { type: 'ask', kind: 'cron', id: 'job-1', label: 'Daily brief' });
  assert.equal(state.mode, 'asking');
  assert.deepEqual(state.asking, { kind: 'cron', id: 'job-1', label: 'Daily brief' });
  state = confirmReducer(state, { type: 'confirm' });
  assert.equal(state.mode, 'confirmed');
  assert.equal(state.asking, null);
  assert.deepEqual(state.confirmed, { kind: 'cron', id: 'job-1', label: 'Daily brief' });
  state = confirmReducer(state, { type: 'settle' });
  assert.deepEqual(state, { mode: 'idle', asking: null, confirmed: null });
});

test('cancel drops the pending ask; a confirm with nothing asking is a no-op', () => {
  let state = confirmReducer(createConfirmState(), {
    type: 'ask',
    kind: 'mcp',
    id: 'files',
    label: 'files',
  });
  state = confirmReducer(state, { type: 'cancel' });
  assert.equal(state.mode, 'idle');
  assert.equal(state.asking, null);
  // Nothing asking: the same state object comes back — a late second tap cannot confirm.
  assert.equal(confirmReducer(state, { type: 'confirm' }), state);
});

test('a new ask replaces the pending one (one confirmation at a time)', () => {
  let state = confirmReducer(createConfirmState(), { type: 'ask', id: 'a', label: 'A' });
  state = confirmReducer(state, { type: 'ask', id: 'b', label: 'B' });
  assert.deepEqual(state.asking.id, 'b');
  assert.equal(state.mode, 'asking');
});

test('unknown actions are no-ops', () => {
  const state = createConfirmState();
  assert.equal(confirmReducer(state, { type: 'nope' }), state);
  assert.equal(confirmReducer(state, null), state);
  assert.equal(confirmReducer(null, { type: 'ask' }).mode, 'asking');
});

// ── Optimistic toggle with rollback (§6.3) ────────────────────────────

const skillRows = () => [
  { id: 'pdf', name: 'pdf-tools', enabled: true, locked: false },
  { name: 'github', enabled: false }, // identity falls back to name
];

test('createAbilitiesState copies the rows and starts clean', () => {
  const rows = skillRows();
  const state = createAbilitiesState(rows);
  assert.notEqual(state.rows, rows);
  assert.deepEqual(state.rows, rows);
  assert.deepEqual(state.inFlight, {});
  assert.deepEqual(state.errors, {});
  assert.deepEqual(createAbilitiesState(null).rows, []);
});

test('toggle flips the row optimistically and records the pre-flip value', () => {
  const state = abilitiesReducer(createAbilitiesState(skillRows()), { type: 'toggle', id: 'pdf' });
  assert.equal(state.rows[0].enabled, false); // flipped
  assert.deepEqual(state.inFlight.pdf, { field: 'enabled', previous: true });
  assert.equal(state.errors.pdf, null); // a stale error note clears on the new write
  // The input state was not mutated.
  const before = createAbilitiesState(skillRows());
  abilitiesReducer(before, { type: 'toggle', id: 'pdf' });
  assert.equal(before.rows[0].enabled, true);
});

test('toggle honours an explicit value and the locked field', () => {
  let state = abilitiesReducer(createAbilitiesState(skillRows()), {
    type: 'toggle',
    id: 'github',
    value: true,
  });
  assert.equal(state.rows[1].enabled, true);
  assert.deepEqual(state.inFlight.github, { field: 'enabled', previous: false });
  state = abilitiesReducer(state, { type: 'toggle', id: 'pdf', field: 'locked' });
  assert.equal(state.rows[0].locked, true);
  assert.deepEqual(state.inFlight.pdf, { field: 'locked', previous: false });
});

test('one write per row at a time: a second toggle while in flight is a no-op', () => {
  const state = abilitiesReducer(createAbilitiesState(skillRows()), { type: 'toggle', id: 'pdf' });
  assert.equal(abilitiesReducer(state, { type: 'toggle', id: 'pdf' }), state);
  // Other rows are unaffected by the lock.
  const other = abilitiesReducer(state, { type: 'toggle', id: 'github' });
  assert.equal(other.rows[1].enabled, true);
  // Unknown/blank ids are no-ops.
  assert.equal(abilitiesReducer(state, { type: 'toggle', id: 'ghost' }), state);
  assert.equal(abilitiesReducer(state, { type: 'toggle', id: '' }), state);
});

test('success keeps the flipped value and drops the marker; the refetch is the truth', () => {
  let state = abilitiesReducer(createAbilitiesState(skillRows()), { type: 'toggle', id: 'pdf' });
  state = abilitiesReducer(state, { type: 'toggled', id: 'pdf' });
  assert.deepEqual(state.inFlight, {});
  assert.equal(state.rows[0].enabled, false); // the optimistic value stands until the refetch
  // A late success with no write in flight is a no-op.
  assert.equal(abilitiesReducer(state, { type: 'toggled', id: 'pdf' }), state);
  // The refetch replaces rows wholesale, clearing markers and errors.
  const refetched = abilitiesReducer(state, {
    type: 'rows',
    rows: [{ id: 'pdf', name: 'pdf-tools', enabled: false, locked: false }],
  });
  assert.deepEqual(refetched.rows, [
    { id: 'pdf', name: 'pdf-tools', enabled: false, locked: false },
  ]);
  assert.deepEqual(refetched.inFlight, {});
});

test('a typed failure rolls the row back and surfaces the error on it', () => {
  let state = abilitiesReducer(createAbilitiesState(skillRows()), { type: 'toggle', id: 'pdf' });
  assert.equal(state.rows[0].enabled, false);
  state = abilitiesReducer(state, {
    type: 'toggleFailed',
    id: 'pdf',
    error: { code: 'gateway_unavailable', message: 'Down.', status: 503 },
  });
  assert.equal(state.rows[0].enabled, true); // rolled back to the pre-flip value
  assert.deepEqual(state.inFlight, {});
  assert.deepEqual(state.errors.pdf, {
    code: 'gateway_unavailable',
    message: 'Down.',
    status: 503,
  });
  // The row can be toggled again once the failure settled.
  const retry = abilitiesReducer(state, { type: 'toggle', id: 'pdf' });
  assert.equal(retry.rows[0].enabled, false);
  assert.equal(retry.errors.pdf, null);
});

test('toggleFailed with no write in flight is a no-op; dismissError clears one note', () => {
  const clean = createAbilitiesState(skillRows());
  assert.equal(abilitiesReducer(clean, { type: 'toggleFailed', id: 'pdf' }), clean);
  let state = abilitiesReducer(clean, { type: 'toggle', id: 'pdf' });
  state = abilitiesReducer(state, { type: 'toggleFailed', id: 'pdf', error: new Error('boom') });
  assert.equal(state.errors.pdf.code, 'unknown');
  state = abilitiesReducer(state, { type: 'dismissError', id: 'pdf' });
  assert.deepEqual(state.errors, {});
  assert.equal(abilitiesReducer(state, { type: 'dismissError', id: 'pdf' }), state);
});
