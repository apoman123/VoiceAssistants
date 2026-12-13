// The permission-mode vocabulary for the phone console, mirrored from the sidecar's
// permission.mjs (same contract): the composer picker offers these modes in this order, and the
// run gate follows the same rule — only Supervised makes the phone ask before executing
// agent-authored code. A mode never relaxes the desktop's safety rules; it only decides what this
// phone confirms for itself.

/** The three permission modes, in picker order. */
export const PERMISSION_MODES = ['supervised', 'auto', 'full'];

/** The mode a fresh session starts with: sandboxed code runs, git changes still confirm. */
export const DEFAULT_PERMISSION_MODE = 'auto';

/** Picker options: value/label/hint triples in picker order. */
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
 * Normalizes a mode string (case- and whitespace-tolerant); anything unknown falls back to the
 * default so a corrupted setting never widens what runs unconfirmed.
 *
 * Args:
 *   mode: the stored or received value (string or anything else).
 *
 * Returns: one of PERMISSION_MODES.
 */
export function normalizeMode(mode) {
  const value = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  return PERMISSION_MODES.includes(value) ? value : DEFAULT_PERMISSION_MODE;
}

/**
 * Whether executing agent-authored code needs the user's approval in this mode: only Supervised
 * asks; Auto and Full run the sandbox without prompting.
 *
 * Args:
 *   mode: the current permission mode (normalized inside).
 *
 * Returns: true when the phone must confirm before a run.
 */
export function execNeedsApproval(mode) {
  return normalizeMode(mode) === 'supervised';
}
