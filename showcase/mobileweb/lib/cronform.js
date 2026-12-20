// Pure form logic for the mobile write surfaces (spec §5.3, §6.3): the cron
// new/edit form's draft → preview → save state machine, the client mirror of the
// §2.3 field caps, the two-step confirm reducer (destructive verbs) and the
// optimistic-toggle-with-rollback reducer shared by the abilities rows. No DOM,
// no fetch — every function is deterministic and unit-testable in the house
// style (tests/cronform.test.js). The server remains the gate: these mirrors
// exist so the UI can fail fast and show inline errors, never to authorize.

/**
 * §2.3 field caps, mirrored client-side. The LAN edge enforces the same limits
 * (and drops unknown job keys via pickCronFields); the form validates against
 * these so an oversized draft is flagged before the dry-run round-trip.
 */
export const CRON_FIELD_CAPS = Object.freeze({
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

/** §2.3: job ids mirror the session routes — trimmed string, 1..200 chars, no slashes. */
export const CRON_ID_MAX = 200;

/**
 * The job fields the new/edit form carries: every §2.3-capped field — the §5.3
 * core (name/prompt/schedule/deliver/model) plus the other capped fields a
 * blueprint prefill may carry (provider/base_url/script/timezone). `profile` is
 * body-level, not a job field; unknown keys are dropped by validateCronJob,
 * mirroring the server's pickCronFields.
 */
const CRON_FORM_JOB_FIELDS = Object.keys(CRON_FIELD_CAPS);

/** The draft shape: the form's fields as strings ('' = unset), plus the row id when editing. */
function draftFromJob(job) {
  const src = job != null && typeof job === 'object' ? job : {};
  const draft = {};
  for (const field of CRON_FORM_JOB_FIELDS) {
    draft[field] = src[field] != null ? String(src[field]) : '';
  }
  draft.id = src.id != null ? String(src.id) : '';
  draft.profile = src.profile != null ? String(src.profile) : '';
  return draft;
}

/** Normalize anything throw-able into { code, message, status } — the api layer's contract. */
export function normalizeFormError(err) {
  if (err == null) return { code: 'unknown', message: 'Something went wrong.', status: null };
  const code = err.code != null ? String(err.code) : 'unknown';
  const message = err.message != null ? String(err.message) : code;
  const status = Number.isFinite(err.status) ? err.status : null;
  return { code, message, status };
}

/**
 * Validate + normalize a cron job draft against the §2.3 caps. Mirrors the
 * server's whitelist behavior: unknown keys are dropped, strings are trimmed,
 * empty strings drop out. An id that is absent (or blank) means CREATE; a
 * non-blank id means UPDATE — and schedule is only required on create.
 * Returns { job, errors } where errors is a list of { field, message } — the
 * same per-field shape the dry-run validate route answers with.
 */
export function validateCronJob(job) {
  const src = job != null && typeof job === 'object' ? job : {};
  const errors = [];
  const normalized = {};

  const rawId = src.id != null ? String(src.id).trim() : '';
  const isUpdate = rawId !== '';
  if (isUpdate) {
    if (rawId.length > CRON_ID_MAX) {
      errors.push({
        field: 'id',
        message: `The job id is too long (max ${CRON_ID_MAX} characters).`,
      });
    } else if (rawId.includes('/')) {
      errors.push({ field: 'id', message: 'The job id cannot contain slashes.' });
    } else {
      normalized.id = rawId;
    }
  }

  for (const [field, cap] of Object.entries(CRON_FIELD_CAPS)) {
    if (src[field] == null) continue;
    const value = String(src[field]).trim();
    if (value === '') continue; // empty drops out, mirroring pickCronFields
    if (value.length > cap) {
      errors.push({ field, message: `${field} is too long (max ${cap} characters).` });
      continue;
    }
    normalized[field] = value;
  }

  const scheduleEmpty = src.schedule == null || String(src.schedule).trim() === '';
  if (!isUpdate && scheduleEmpty) {
    errors.push({ field: 'schedule', message: 'A schedule is required.' });
  }
  return { job: normalized, errors };
}

/**
 * The cron new/edit form state machine (§5.3): fill → Preview (dry-run
 * validate) → Save. Phases:
 *   draft → previewing → preview → saving → saved
 *                              ↘ error (previewFail/saveFail; editing clears it)
 * Preview is the gate: saveStart is only honored from a clean preview phase,
 * and `busy` enforces one action at a time — a late answer can't hit the next
 * (the desktop rule, panel.js). `load`/`reset` rebuild the form from a job
 * record (edit mode) or blank (create mode).
 */
export function createCronForm(job = null) {
  return {
    phase: 'draft',
    draft: draftFromJob(job),
    preview: null, // { job, errors } from the dry-run validate route
    error: null, // typed { code, message, status } from a failed preview/save
    saved: null, // the stored job record after a successful save
    busy: false,
  };
}

export function cronFormReducer(state, action) {
  const base = state != null && typeof state === 'object' ? state : createCronForm();
  switch (action == null ? '' : action.type) {
    case 'setField': {
      if (base.busy === true) return base; // one action at a time (§5.2): a late edit can't hit an in-flight run
      const field = String(action.field ?? '');
      if (field === '') return base;
      const value = action.value == null ? '' : String(action.value);
      // Any edit invalidates a shown preview and clears a settled/failed outcome.
      return {
        ...base,
        draft: { ...base.draft, [field]: value },
        phase: 'draft',
        preview: null,
        error: null,
        saved: null,
      };
    }
    case 'load':
      return createCronForm(action.job ?? null);
    case 'reset':
      return createCronForm(null);
    case 'previewStart': {
      if (base.busy === true) return base; // one at a time
      return { ...base, phase: 'previewing', busy: true, error: null };
    }
    case 'previewDone': {
      if (base.phase !== 'previewing') return base;
      const body = action.body != null && typeof action.body === 'object' ? action.body : {};
      const errors = Array.isArray(body.errors) ? body.errors : [];
      return {
        ...base,
        phase: 'preview',
        busy: false,
        error: null,
        preview: { job: body.job ?? null, errors },
      };
    }
    case 'previewFail': {
      if (base.phase !== 'previewing') return base;
      return { ...base, phase: 'error', busy: false, error: normalizeFormError(action.error) };
    }
    case 'saveStart': {
      // Preview is the gate: no save without a clean dry run (§5.3).
      if (base.busy === true || base.phase !== 'preview') return base;
      const errors =
        base.preview != null && Array.isArray(base.preview.errors) ? base.preview.errors : [];
      if (errors.length > 0) return base;
      return { ...base, phase: 'saving', busy: true, error: null };
    }
    case 'saveDone': {
      if (base.phase !== 'saving') return base;
      const body = action.body != null && typeof action.body === 'object' ? action.body : {};
      return { ...base, phase: 'saved', busy: false, saved: body.job ?? null, preview: null };
    }
    case 'saveFail': {
      if (base.phase !== 'saving') return base;
      return { ...base, phase: 'error', busy: false, error: normalizeFormError(action.error) };
    }
    default:
      return base;
  }
}

/** True when the form may offer Save (clean preview, nothing in flight). */
export function cronFormCanSave(state) {
  if (state == null || state.phase !== 'preview') return false;
  if (state.busy === true) return false;
  const errors =
    state.preview != null && Array.isArray(state.preview.errors) ? state.preview.errors : [];
  return errors.length === 0;
}

/**
 * Build the save body from the form state: { job, profile } with blank fields
 * and a blank id dropped (id absent = create, id present = update, §2.3).
 * Unknown draft keys are dropped by validateCronJob, never forwarded.
 */
export function cronFormBody(state) {
  const draft = state != null && typeof state === 'object' ? (state.draft ?? {}) : {};
  const { job } = validateCronJob({
    ...draft,
    ...(String(draft.id ?? '').trim() !== '' ? { id: String(draft.id).trim() } : {}),
  });
  const profile = String(draft.profile ?? '').trim();
  return { job, profile: profile === '' ? null : profile };
}

/**
 * Verbs that get an inline two-step UI confirm before they run (§5.2): the
 * irreversibly destructive delete plus the verbs that start or stop real agent
 * work on the desktop. Only delete rides the server-side confirm flag — the
 * api layer adds it for delete automatically.
 */
export const CRON_CONFIRM_VERBS = Object.freeze(['delete', 'trigger', 'cancel', 'fire']);

export function cronNeedsConfirm(verb) {
  return CRON_CONFIRM_VERBS.includes(String(verb ?? ''));
}

/**
 * The two-step confirm reducer, shared by the cron actions and MCP delete.
 * State: { mode, asking, confirmed } — `asking` is the pending { kind, id,
 * label } the inline confirm names (mode 'asking'); the second tap moves to
 * 'confirmed' with the target handed back in `confirmed` so the view can fire
 * the write (with confirm:true for delete) and then `settle` back to idle.
 * One confirmation at a time: a new ask replaces the pending one, and a
 * confirm with nothing asking is a no-op — a late answer can't hit the next.
 */
export function createConfirmState() {
  return { mode: 'idle', asking: null, confirmed: null };
}

export function confirmReducer(state, action) {
  const base = state != null && typeof state === 'object' ? state : createConfirmState();
  switch (action == null ? '' : action.type) {
    case 'ask': {
      const asking = {
        kind: String(action.kind ?? ''),
        id: String(action.id ?? ''),
        label: String(action.label ?? ''),
      };
      return { ...base, mode: 'asking', asking, confirmed: null };
    }
    case 'cancel':
      return { ...base, mode: 'idle', asking: null };
    case 'confirm': {
      if (base.asking == null) return base; // nothing pending: no-op
      return { ...base, mode: 'confirmed', asking: null, confirmed: base.asking };
    }
    case 'settle':
      return { ...base, mode: 'idle', confirmed: null };
    default:
      return base;
  }
}

/** Row identity: `id` when the row carries one, else `name` (skills/MCP rows). */
function rowKey(row) {
  if (row == null || typeof row !== 'object') return '';
  return String(row.id ?? row.name ?? '');
}

/**
 * Initial abilities state: { rows, inFlight, errors }. `inFlight` maps a row
 * key to { field, previous } — the pre-flip value needed to roll back; it also
 * enforces one in-flight write per row (§6.2). `errors` maps a row key to the
 * typed { code, message, status } of its last failed write.
 */
export function createAbilitiesState(rows = []) {
  return {
    rows: Array.isArray(rows)
      ? rows.map((r) => (r != null && typeof r === 'object' ? { ...r } : r))
      : [],
    inFlight: {},
    errors: {},
  };
}

/**
 * The optimistic-toggle-with-rollback reducer shared by the abilities rows
 * (§6.3): skills enable/lock, MCP enable.
 *   toggle       — flip the row optimistically and record { field, previous }
 *                  as in flight (ignored while that row already has a write in
 *                  flight; an explicit `value` overrides the flip).
 *   toggled      — the write succeeded: drop the in-flight marker and keep the
 *                  flipped value; the view refetches next (there is no gateway
 *                  broadcast for these changes — the refetch is the truth).
 *   toggleFailed — a typed error: roll the row back to its pre-flip value and
 *                  surface the error on the row.
 *   rows         — the refetch landed: rows replace wholesale (the refetch is
 *                  the truth), clearing in-flight markers and errors.
 *   dismissError — drop one row's error note.
 */
export function abilitiesReducer(state, action) {
  const base = state != null && typeof state === 'object' ? state : createAbilitiesState();
  switch (action == null ? '' : action.type) {
    case 'rows':
      return createAbilitiesState(action.rows);
    case 'toggle': {
      const id = String(action.id ?? '');
      const field = action.field === 'locked' ? 'locked' : 'enabled';
      if (id === '' || base.inFlight[id] != null) return base; // one write per row at a time
      const at = base.rows.findIndex((r) => rowKey(r) === id);
      if (at < 0) return base;
      const row = { ...base.rows[at] };
      const previous = row[field];
      const value = action.value === undefined ? !row[field] : Boolean(action.value);
      row[field] = value;
      const rows = [...base.rows];
      rows[at] = row;
      return {
        ...base,
        rows,
        inFlight: { ...base.inFlight, [id]: { field, previous } },
        errors: { ...base.errors, [id]: null },
      };
    }
    case 'toggled': {
      const id = String(action.id ?? '');
      if (base.inFlight[id] == null) return base;
      const inFlight = { ...base.inFlight };
      delete inFlight[id];
      return { ...base, inFlight };
    }
    case 'toggleFailed': {
      const id = String(action.id ?? '');
      const flight = base.inFlight[id];
      if (flight == null) return base;
      const rows = base.rows.map((r) =>
        rowKey(r) === id ? { ...r, [flight.field]: flight.previous } : r,
      );
      const inFlight = { ...base.inFlight };
      delete inFlight[id];
      return {
        ...base,
        rows,
        inFlight,
        errors: { ...base.errors, [id]: normalizeFormError(action.error) },
      };
    }
    case 'dismissError': {
      const id = String(action.id ?? '');
      if (base.errors[id] == null) return base;
      const errors = { ...base.errors };
      delete errors[id];
      return { ...base, errors };
    }
    default:
      return base;
  }
}
