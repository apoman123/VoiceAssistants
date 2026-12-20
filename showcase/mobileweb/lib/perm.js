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

/**
 * The camera failure codes lib/qscan.js reports through onError (as Error.code): the QR
 * pairing scan is the app's only camera user, and every failure it can hit has an
 * actionable message next to its code there.
 */
export const CAMERA_ERROR_CODES = ['denied', 'no-camera', 'busy', 'unavailable'];

/**
 * Maps a camera-access failure to one of CAMERA_ERROR_CODES: the DOMException name
 * getUserMedia rejects with decides — NotAllowedError/SecurityError mean the permission was
 * denied, the NotFound family and OverconstrainedError mean there is no (matching) camera,
 * NotReadableError and TrackStartError mean the camera is busy with another app. Anything
 * else (no name, an unknown name, a non-error) reports unavailable. Pure; never throws.
 *
 * Args:
 *   err: whatever getUserMedia rejected with (DOMException, Error, or anything else).
 *
 * Returns: one of CAMERA_ERROR_CODES.
 */
export function classifyCameraError(err) {
  const name = typeof err?.name === 'string' ? err.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'denied';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return 'no-camera';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'busy';
    default:
      return 'unavailable';
  }
}

/**
 * Whether this window can attempt camera access at all (getUserMedia present). Modern
 * browsers and the Tauri webviews have it; an insecure-context LAN page or an old webview
 * may not — the scanner then reports 'unavailable' instead of failing obscurely.
 *
 * Args:
 *   win: the global object to probe (window in the app, a fake in tests).
 *
 * Returns: true when navigator.mediaDevices.getUserMedia is a function.
 */
export function hasCameraApi(win) {
  return typeof win?.navigator?.mediaDevices?.getUserMedia === 'function';
}
