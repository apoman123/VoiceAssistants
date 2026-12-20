// Camera QR scanning for pairing: opens the rear camera, decodes QR frames at ~10 fps and
// hands the first decoded string — a pair URL like http://<host>:8742/m/#token=<token> —
// to onResult, then stops itself. Decoder preference: window.BarcodeDetector (Android
// Chromium webview) when it supports qr_code, else the vendored jsQR on canvas frames
// (iOS WKWebView has no BarcodeDetector, so jsQR is the decode path there). Everything the
// module touches is injectable, so the node tests drive it with fakes: no camera, no DOM,
// no network. Native plumbing (the Android CAMERA manifest permission, the iOS
// NSCameraUsageDescription) lives in .github/scripts/patch-android-manifest.sh and
// patch-ios-plist.sh — getUserMedia alone is not enough in a native shell.

import jsQR from './vendor/jsQR.esm.js';
import { classifyCameraError, hasCameraApi } from './perm.js';

/** Decode-loop cadence: one frame every 100 ms (~10 fps). */
const FRAME_INTERVAL_MS = 100;

/** The only barcode format this scanner cares about. */
const QR_FORMAT = 'qr_code';

/** The user-facing message for each error code (lib/perm.js's CAMERA_ERROR_CODES). */
const ERROR_MESSAGES = {
  denied: 'Camera access is blocked. Allow the camera for this app, then scan again.',
  'no-camera': 'No camera was found on this device.',
  busy: 'The camera is in use by another app. Close it and scan again.',
  unavailable: 'Camera scanning is not available here. Use the address and token fields instead.',
};

/**
 * Create one QR scanner bound to a <video> element.
 *
 * start() resolves true once the decode loop is running, and false when it could not start —
 * every failure is ALSO reported once through onError as an Error carrying `.code` (one of
 * lib/perm.js's CAMERA_ERROR_CODES) and an actionable `.message`. A second start() while one
 * is in flight or running is ignored (returns false, like lib/voice.js). The first decoded
 * string goes to onResult(text) exactly once and the scanner then stops itself (every track
 * released); call start() again to scan another code. stop() is safe at any point —
 * including while the camera is still opening or a decode is in flight — and always
 * releases every track. The decoded string is passed through raw: turning a pair URL into
 * a token + desktop URL is the caller's job (lib/api.js's extractTokenFromHash).
 *
 * Args:
 *   video: the <video> element to mount the stream on and read frames from (required).
 *   onResult: callback(text) — the first decoded string; the scanner stops after it.
 *   onError: callback(err) — Error with .code/.message when the scanner cannot run.
 *   decodeImpl: optional (video) => text|null|Promise — replaces the whole decode step
 *     (tests); the real BarcodeDetector/jsQR paths are then skipped entirely.
 *   win: optional global object to probe (defaults to globalThis — window in the app, a
 *     fake in tests). Supplies navigator.mediaDevices, BarcodeDetector and document.
 *
 * Returns: { start(), stop() }.
 */
export function createQrScanner({ video, onResult, onError, decodeImpl = null, win = null } = {}) {
  const g = win ?? globalThis;
  let active = false; // start() was called and not stopped since
  let scanning = false; // the decode loop is armed
  let streamRef = null; // the live MediaStream (null once released)
  let decoder = null; // { kind: 'impl' | 'detector' | 'jsqr', ... }
  let canvas = null; // lazily created working canvas (jsQR path)
  let ctx = null; // lazily created 2d context
  let timer = null; // the decode loop's pending setTimeout

  function report(code) {
    const e = new Error(ERROR_MESSAGES[code]);
    e.code = code;
    onError?.(e);
  }

  function stopTracks(stream) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        /* the track may already be stopped */
      }
    }
  }

  /** Cancel the loop, stop every track and unmount the stream; safe when idle. */
  function release() {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
    if (streamRef != null) {
      stopTracks(streamRef);
      streamRef = null;
      video.srcObject = null;
    }
    canvas = null;
    ctx = null;
    decoder = null;
  }

  /**
   * Pick the decode strategy once the stream is live: the injected impl first, then
   * BarcodeDetector when its supported formats include qr_code, else the vendored jsQR.
   */
  async function pickDecoder() {
    if (decodeImpl != null) return { kind: 'impl' };
    const BD = g.BarcodeDetector;
    if (typeof BD === 'function' && typeof BD.getSupportedFormats === 'function') {
      try {
        const formats = await BD.getSupportedFormats();
        if (formats.includes(QR_FORMAT)) {
          return { kind: 'detector', detector: new BD({ formats: [QR_FORMAT] }) };
        }
      } catch {
        /* format probing failed here: fall through to jsQR */
      }
    }
    return { kind: 'jsqr', fn: jsQR };
  }

  /** One decode attempt; resolves with the decoded text, or null to keep scanning. */
  async function decodeFrame() {
    if (decoder.kind === 'impl') return await decodeImpl(video);
    if (video.readyState < 2) return null; // no frame data yet
    if (decoder.kind === 'detector') {
      const codes = await decoder.detector.detect(video);
      for (const code of codes) {
        if (
          code.format === QR_FORMAT &&
          typeof code.rawValue === 'string' &&
          code.rawValue !== ''
        ) {
          return code.rawValue;
        }
      }
      return null;
    }
    // jsQR on a canvas snapshot of the current video frame.
    const w = video.videoWidth | 0;
    const h = video.videoHeight | 0;
    if (w <= 0 || h <= 0) return null; // frame metadata not laid out yet
    canvas ??= g.document.createElement('canvas');
    ctx ??= canvas.getContext('2d', { willReadFrequently: true });
    canvas.width = w;
    canvas.height = h;
    ctx.drawImage(video, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const result = decoder.fn(img.data, img.width, img.height);
    return result?.data ?? null;
  }

  function schedule() {
    timer = setTimeout(tick, FRAME_INTERVAL_MS);
  }

  function tick() {
    timer = null;
    decodeFrame()
      .then((text) => {
        if (!scanning) return; // stop() landed mid-decode
        if (typeof text === 'string' && text !== '') {
          // One result, then stop: release first so the tracks go down even if the
          // caller's onResult throws, and report afterwards.
          scanning = false;
          active = false;
          release();
          onResult?.(text);
          return;
        }
        schedule();
      })
      .catch(() => {
        // A decode hiccup is not fatal: keep the loop alive.
        if (scanning) schedule();
      });
  }

  async function start() {
    if (active) return false;
    active = true;
    if (!video || !hasCameraApi(g)) {
      active = false;
      report('unavailable');
      return false;
    }
    let stream;
    try {
      stream = await g.navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
    } catch (err) {
      active = false;
      report(classifyCameraError(err));
      return false;
    }
    if (!active) {
      stopTracks(stream); // stop() landed while the camera was opening
      return false;
    }
    streamRef = stream;
    video.srcObject = stream;
    try {
      await video.play();
    } catch {
      /* play() rejected (gesture/autoplay policy): the loop waits for frame data */
    }
    if (!active) {
      release();
      return false;
    }
    decoder = await pickDecoder();
    if (!active) {
      release();
      return false;
    }
    scanning = true;
    schedule();
    return true;
  }

  function stop() {
    active = false;
    scanning = false;
    release();
  }

  return { start, stop };
}
