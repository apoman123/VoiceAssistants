// permission.mjs — the t3code-style permission modes in one pure module: the vocabulary both consoles'
// pickers share and the rules that decide WHEN the user is asked. A mode never relaxes the safety
// rules — safety.mjs stays the gatekeeper for every command; the modes only gate the approvals the
// consoles ask for themselves (agent-authored code runs, git write actions). Tests in
// test/permission.test.mjs.
/** The three modes, least to most permissive; the composer pickers offer them in this order. */
export const PERMISSION_MODES = ['supervised', 'auto', 'full'];

/** The mode a fresh conversation starts with: sandboxed code runs, git changes still confirm. */
export const DEFAULT_PERMISSION_MODE = 'auto';

/** The git write actions a mode can gate, least to most outward-facing. */
export const GIT_ACTIONS = ['commit', 'push', 'pr'];

/** Picker metadata: value, label and the one-line hint the composers show under it. */
export const PERMISSION_MODE_OPTIONS = [
  {
    value: 'supervised',
    label: 'Supervised',
    hint: 'Approve every code run and every git change.',
  },
  {
    value: 'auto',
    label: 'Auto',
    hint: 'Run sandboxed code automatically; confirm every git change.',
  },
  {
    value: 'full',
    label: 'Full access',
    hint: 'Commit without asking; pushes and pull requests still confirm.',
  },
];

/**
 * Normalizes any input to one of the three modes.
 *
 * Args: value — anything (a picker value, a stored string, null, undefined).
 * Returns: 'supervised' | 'auto' | 'full'; anything unrecognizable reads as the default.
 */
export function normalizeMode(value) {
  const m = String(value ?? '')
    .trim()
    .toLowerCase();
  return PERMISSION_MODES.includes(m) ? m : DEFAULT_PERMISSION_MODE;
}

/**
 * Whether an agent-authored code run needs the user's approval in this mode.
 *
 * Args: mode — any value normalizeMode accepts.
 * Returns: true only in supervised; the exec sandbox is closed (no DOM, no network), so auto and
 * full run a snippet without a prompt.
 */
export function execNeedsApproval(mode) {
  return normalizeMode(mode) === 'supervised';
}

/**
 * Whether a git write action needs an explicit confirmation in this mode.
 *
 * Args: mode — any value normalizeMode accepts; action — one of GIT_ACTIONS (anything else confirms,
 * so a new action is never silently automatic).
 * Returns: supervised and auto confirm every action; full confirms only the outward-facing ones
 * (push, pr) — a commit stays on this machine, a push does not.
 */
export function gitNeedsConfirm(mode, action) {
  const m = normalizeMode(mode);
  // An action outside GIT_ACTIONS always confirms: a new action is never silently automatic.
  if (!GIT_ACTIONS.includes(action)) return true;
  if (m === 'full') return action !== 'commit';
  return true;
}
