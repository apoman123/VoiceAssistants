// Tests for lib/qscan.js — the camera QR scanner: lifecycle, decode injection, the decoder
// preference chain (BarcodeDetector vs vendored jsQR) and the error paths. Offline only:
// fake win/video/stream fakes, no camera, no DOM, no network. The jsQR round-trip decodes a
// REAL QR matrix fixture — generated in a scratch dir with qrcode-generator (the same
// encoder and EC level as the desktop's pairing QR, see lib/vendor/README.md) — expanded to
// RGBA below, so the vendored decoder is exercised end to end through onResult.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createQrScanner } from '../lib/qscan.js';

/** The pair URL the fixture QR encodes. The token is deliberately, obviously fake. */
const PAIR_URL = 'http://192.168.1.50:8742/m/#token=not-a-real-token';

/**
 * The 33×33 QR module matrix ('1' = dark) encoding PAIR_URL, generated with
 * qrcode-generator(0, 'M') — the desktop's pairingQr() uses the same encoder at the same
 * EC level. expandToRgba() adds the 4-module quiet zone and scales the modules, mirroring
 * that renderer, so the vendored jsQR sees pixel data a real camera frame would produce.
 */
const QR_MODULES = [
  '111111100001001000001000101111111',
  '100000101010011001000010101000001',
  '101110101010110111100111001011101',
  '101110101110000000010100101011101',
  '101110100101010100100011101011101',
  '100000100101011011001000101000001',
  '111111101010101010101010101111111',
  '000000001010101000000000000000000',
  '100000101101011111101001011001110',
  '000111001001101100011011110011110',
  '111001110000000110100110000010100',
  '000111010110001100010000110111101',
  '101111101111011111101001111100000',
  '011000001110001010001101001101011',
  '010011100000111000010010000001110',
  '000110010010111100110010111101101',
  '100010111101101001111000000110001',
  '111110011000101101010111111001101',
  '000000101001101100011001100001101',
  '111000011011111111100011010111110',
  '101100100010110010000011110111010',
  '100110011000101010101011010011000',
  '101001110010100111100100001100010',
  '101110000000011000111010010101101',
  '111110101001011110100011111111011',
  '000000001111111100110100100010101',
  '111111100001101110101001101010110',
  '100000100100110000000000100010110',
  '101110100011001000100010111111001',
  '101110100101010011011100000011011',
  '101110100101111010010001100110011',
  '100000100101101110001000000011100',
  '111111101011000001001001101111010',
];

/** Expand the module matrix to RGBA (quiet zone + scale; dark #111 like the desktop QR). */
function expandToRgba(modules = QR_MODULES, scale = 4, quiet = 4) {
  const count = modules.length;
  const w = (count + quiet * 2) * scale;
  const data = new Uint8ClampedArray(w * w * 4).fill(255);
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (modules[r][c] !== '1') continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const px = ((r + quiet) * scale + dy) * w * 4 + ((c + quiet) * scale + dx) * 4;
          data[px] = 17;
          data[px + 1] = 17;
          data[px + 2] = 17;
          data[px + 3] = 255;
        }
      }
    }
  }
  return { data, width: w, height: w };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until predicate() is true; throws when the deadline passes (a hung loop). */
async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition never became true');
    await sleep(20);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeTrack(over = {}) {
  return {
    stops: 0,
    stop() {
      this.stops += 1;
    },
    ...over,
  };
}

function fakeStream(tracks = [fakeTrack()]) {
  return { getTracks: () => tracks };
}

function fakeVideo(over = {}) {
  return {
    srcObject: null,
    videoWidth: 640,
    videoHeight: 480,
    readyState: 4, // HAVE_CURRENT_DATA
    plays: 0,
    play() {
      this.plays += 1;
      return Promise.resolve();
    },
    ...over,
  };
}

/**
 * A fake document whose only element is a canvas: `frame` is the RGBA the 2d context reads
 * back (null = a blank white frame, which jsQR decodes to nothing). Counts drawImage calls.
 */
function fakeDoc(frame = null) {
  const state = { draws: 0 };
  return {
    state,
    createElement(tag) {
      assert.equal(tag, 'canvas', 'the scanner only ever creates canvases');
      return {
        width: 0,
        height: 0,
        getContext(kind, opts) {
          assert.equal(kind, '2d');
          assert.equal(opts.willReadFrequently, true, 'the canvas asks for frequent reads');
          return {
            drawImage() {
              state.draws += 1;
            },
            getImageData(x, y, w, h) {
              if (frame != null) return frame;
              return { data: new Uint8ClampedArray(w * h * 4).fill(255), width: w, height: h };
            },
          };
        },
      };
    },
  };
}

function fakeWin({ getUserMedia = async () => fakeStream(), document = fakeDoc(), ...over } = {}) {
  return {
    navigator: { mediaDevices: { getUserMedia } },
    document,
    ...over,
  };
}

test('start() reports unavailable when there is no video element', async () => {
  let err = null;
  const scanner = createQrScanner({ win: fakeWin(), onError: (e) => (err = e) });
  assert.equal(await scanner.start(), false);
  assert.equal(err?.code, 'unavailable');
  assert.ok(err?.message.length > 0, 'the error carries an actionable message');
});

test('start() works without any callbacks and never throws', async () => {
  // No video, no onResult, no onError: every optional callback path is a no-op.
  const scanner = createQrScanner({});
  assert.equal(await scanner.start(), false);
  scanner.stop();
});

test('start() reports unavailable when the window has no camera API', async () => {
  let err = null;
  const scanner = createQrScanner({
    video: fakeVideo(),
    win: fakeWin({ navigator: {} }),
    onError: (e) => (err = e),
  });
  assert.equal(await scanner.start(), false);
  assert.equal(err?.code, 'unavailable');
});

test('start() defaults to globalThis, which has no camera API in node', async () => {
  // No `win` passed: the scanner probes globalThis — window in the app, but node has no
  // mediaDevices, so the honest outcome is 'unavailable' rather than a crash.
  let err = null;
  const scanner = createQrScanner({ video: fakeVideo(), onError: (e) => (err = e) });
  assert.equal(await scanner.start(), false);
  assert.equal(err?.code, 'unavailable');
});

test('getUserMedia rejections map to actionable codes and ask for the rear camera', async () => {
  const cases = [
    ['NotAllowedError', 'denied'],
    ['SecurityError', 'denied'],
    ['NotFoundError', 'no-camera'],
    ['DevicesNotFoundError', 'no-camera'],
    ['OverconstrainedError', 'no-camera'],
    ['ConstraintNotSatisfiedError', 'no-camera'],
    ['NotReadableError', 'busy'],
    ['TrackStartError', 'busy'],
    ['AbortError', 'unavailable'],
  ];
  for (const [name, code] of cases) {
    const gumArgs = [];
    const win = fakeWin({
      getUserMedia: async (args) => {
        gumArgs.push(args);
        throw new DOMException(name, name);
      },
    });
    let err = null;
    const scanner = createQrScanner({ video: fakeVideo(), win, onError: (e) => (err = e) });
    assert.equal(await scanner.start(), false, name);
    assert.equal(err?.code, code, `${name} maps to ${code}`);
    assert.ok(err?.message.length > 0, `${name} carries a message`);
    assert.deepEqual(gumArgs, [{ video: { facingMode: 'environment' } }], 'rear-camera ask');
  }
});

test('a second start() while one is in flight is ignored', async () => {
  const d = deferred();
  const scanner = createQrScanner({
    video: fakeVideo(),
    win: fakeWin({ getUserMedia: () => d.promise }),
    decodeImpl: async () => null,
  });
  const first = scanner.start();
  assert.equal(await scanner.start(), false, 'the duplicate start is ignored');
  d.resolve(fakeStream());
  assert.equal(await first, true);
  scanner.stop();
});

test('stop() while the camera is opening releases the stream and starts nothing', async () => {
  const d = deferred();
  const track = fakeTrack();
  const video = fakeVideo();
  const scanner = createQrScanner({
    video,
    win: fakeWin({ getUserMedia: () => d.promise }),
    decodeImpl: async () => null,
  });
  const pending = scanner.start();
  scanner.stop(); // lands while getUserMedia is still pending
  d.resolve(fakeStream([track]));
  assert.equal(await pending, false);
  assert.equal(track.stops, 1, 'the late stream was released immediately');
  assert.equal(video.srcObject, null);
});

test('decodes through decodeImpl, reports once, then stops and releases', async () => {
  const track = fakeTrack();
  const video = fakeVideo();
  const results = [];
  let calls = 0;
  const scanner = createQrScanner({
    video,
    win: fakeWin({ getUserMedia: async () => fakeStream([track]) }),
    onResult: (t) => results.push(t),
    decodeImpl: () => {
      calls += 1;
      return calls === 1 ? null : PAIR_URL;
    },
  });
  assert.equal(await scanner.start(), true);
  assert.ok(video.srcObject != null, 'the stream is mounted on the video element');
  await waitFor(() => results.length === 1);
  assert.deepEqual(results, [PAIR_URL], 'onResult received the exact decoded string');
  assert.equal(calls, 2);
  assert.equal(track.stops, 1, 'the track was released after the result');
  assert.equal(video.srcObject, null, 'the stream was unmounted');
  const seen = calls;
  await sleep(250);
  assert.equal(calls, seen, 'the decode loop stopped after the result');
});

test('restarts after a result with a fresh stream', async () => {
  const tracks = [fakeTrack(), fakeTrack()];
  const results = [];
  let gumCalls = 0;
  const scanner = createQrScanner({
    video: fakeVideo(),
    win: fakeWin({
      getUserMedia: async () => {
        gumCalls += 1;
        return fakeStream([tracks[gumCalls - 1]]);
      },
    }),
    onResult: (t) => results.push(t),
    decodeImpl: () => PAIR_URL,
  });
  assert.equal(await scanner.start(), true);
  await waitFor(() => results.length === 1);
  assert.equal(await scanner.start(), true, 'start() works again after the auto-stop');
  await waitFor(() => results.length === 2);
  assert.equal(gumCalls, 2);
  assert.deepEqual(results, [PAIR_URL, PAIR_URL]);
  assert.equal(tracks[0].stops, 1);
  assert.equal(tracks[1].stops, 1);
  scanner.stop();
});

test('keeps the loop alive when decodeImpl throws', async () => {
  const results = [];
  let calls = 0;
  const scanner = createQrScanner({
    video: fakeVideo(),
    win: fakeWin(),
    onResult: (t) => results.push(t),
    decodeImpl: () => {
      calls += 1;
      if (calls === 1) throw new Error('decoder hiccup');
      return PAIR_URL;
    },
  });
  assert.equal(await scanner.start(), true);
  await waitFor(() => results.length === 1);
  assert.deepEqual(results, [PAIR_URL], 'the throw did not kill the loop');
  scanner.stop();
});

test('stop() during an in-flight decode drops the late result', async () => {
  const d = deferred();
  const results = [];
  let calls = 0;
  const scanner = createQrScanner({
    video: fakeVideo(),
    win: fakeWin(),
    onResult: (t) => results.push(t),
    decodeImpl: () => {
      calls += 1;
      return d.promise;
    },
  });
  assert.equal(await scanner.start(), true);
  await waitFor(() => calls === 1);
  scanner.stop();
  d.resolve(PAIR_URL);
  await sleep(250);
  assert.deepEqual(results, [], 'a result landing after stop() is dropped');
});

test('a decode rejection after stop() does not reschedule the loop', async () => {
  const d = deferred();
  let calls = 0;
  const scanner = createQrScanner({
    video: fakeVideo(),
    win: fakeWin(),
    decodeImpl: () => {
      calls += 1;
      return d.promise;
    },
  });
  assert.equal(await scanner.start(), true);
  await waitFor(() => calls === 1);
  scanner.stop();
  d.reject(new Error('boom'));
  await sleep(250);
  assert.equal(calls, 1, 'the rejected decode did not schedule another tick');
});

test('prefers BarcodeDetector when it supports qr_code', async () => {
  const bdState = {};
  class FakeBD {
    constructor(opts) {
      bdState.opts = opts;
    }
    static async getSupportedFormats() {
      bdState.probed = true;
      return ['qr_code', 'aztec'];
    }
    async detect(el) {
      bdState.detects = (bdState.detects ?? 0) + 1;
      bdState.lastVideo = el;
      if (bdState.detects === 1) {
        // Non-QR format, empty and non-string raw values: all filtered out.
        return [
          { format: 'aztec', rawValue: 'not-our-format' },
          { format: 'qr_code', rawValue: '' },
          { format: 'qr_code', rawValue: 42 },
        ];
      }
      return [{ format: 'qr_code', rawValue: PAIR_URL }];
    }
  }
  const video = fakeVideo();
  const results = [];
  const scanner = createQrScanner({
    video,
    win: fakeWin({ BarcodeDetector: FakeBD }),
    onResult: (t) => results.push(t),
  });
  assert.equal(await scanner.start(), true);
  assert.equal(bdState.probed, true, 'supported formats were checked first');
  assert.deepEqual(bdState.opts, { formats: ['qr_code'] }, 'constructed for QR only');
  await waitFor(() => results.length === 1);
  assert.deepEqual(results, [PAIR_URL]);
  assert.equal(bdState.lastVideo, video, 'detect() reads from the video element');
  scanner.stop();
});

test('falls back to jsQR when BarcodeDetector lacks qr_code', async () => {
  class FakeBD {
    static async getSupportedFormats() {
      return ['aztec'];
    }
  }
  const frame = expandToRgba();
  const video = fakeVideo({ videoWidth: frame.width, videoHeight: frame.height });
  const results = [];
  const scanner = createQrScanner({
    video,
    win: fakeWin({ document: fakeDoc(frame), BarcodeDetector: FakeBD }),
    onResult: (t) => results.push(t),
  });
  assert.equal(await scanner.start(), true);
  await waitFor(() => results.length === 1);
  assert.deepEqual(results, [PAIR_URL], 'the vendored jsQR decoded the frame instead');
  scanner.stop();
});

test('falls back to jsQR when format probing throws', async () => {
  class FakeBD {
    static getSupportedFormats() {
      throw new Error('probe unavailable');
    }
  }
  const frame = expandToRgba();
  const video = fakeVideo({ videoWidth: frame.width, videoHeight: frame.height });
  const results = [];
  const scanner = createQrScanner({
    video,
    win: fakeWin({ document: fakeDoc(frame), BarcodeDetector: FakeBD }),
    onResult: (t) => results.push(t),
  });
  assert.equal(await scanner.start(), true);
  await waitFor(() => results.length === 1);
  assert.deepEqual(results, [PAIR_URL]);
  scanner.stop();
});

test('jsQR round-trip: the vendored decoder reads the real pairing QR matrix', async () => {
  // Integration: the fixture matrix (generated with a scratch-dir-only npm encoder, same
  // parameters as the desktop pairing QR) is what a camera frame of the desktop's QR would
  // look like; the vendored jsQR must hand the EXACT pair URL back through onResult.
  const frame = expandToRgba();
  const doc = fakeDoc(frame);
  const video = fakeVideo({ videoWidth: frame.width, videoHeight: frame.height });
  const results = [];
  const scanner = createQrScanner({
    video,
    win: fakeWin({ document: doc }), // no BarcodeDetector: the jsQR path
    onResult: (t) => results.push(t),
  });
  assert.equal(await scanner.start(), true);
  await waitFor(() => results.length === 1);
  assert.deepEqual(results, [PAIR_URL]);
  assert.ok(doc.state.draws >= 1, 'the frame was drawn to the working canvas');
  scanner.stop();
});

test('waits for frame data and dimensions before drawing', async () => {
  const frame = expandToRgba();
  const doc = fakeDoc(frame);
  const video = fakeVideo({ readyState: 0, videoWidth: 0, videoHeight: 0 });
  const results = [];
  const scanner = createQrScanner({
    video,
    win: fakeWin({ document: doc }),
    onResult: (t) => results.push(t),
  });
  assert.equal(await scanner.start(), true);
  await sleep(250);
  assert.equal(doc.state.draws, 0, 'no frame data yet (readyState 0)');
  video.readyState = 4;
  await sleep(250);
  assert.equal(doc.state.draws, 0, 'zero width: nothing drawn');
  video.videoWidth = frame.width;
  await sleep(250);
  assert.equal(doc.state.draws, 0, 'zero height: nothing drawn');
  video.videoHeight = frame.height;
  await waitFor(() => results.length === 1);
  assert.deepEqual(results, [PAIR_URL]);
  assert.ok(doc.state.draws >= 1);
  scanner.stop();
});

test('keeps scanning when no code is in view', async () => {
  const doc = fakeDoc(); // blank frames: jsQR finds nothing, the loop must survive
  const results = [];
  const scanner = createQrScanner({
    video: fakeVideo(),
    win: fakeWin({ document: doc }),
    onResult: (t) => results.push(t),
  });
  assert.equal(await scanner.start(), true);
  await sleep(350);
  assert.ok(doc.state.draws >= 2, 'ticks kept coming');
  assert.deepEqual(results, []);
  scanner.stop();
  const seen = doc.state.draws;
  await sleep(250);
  assert.equal(doc.state.draws, seen, 'stop() ended the loop');
});

test('a play() rejection does not stop the scan', async () => {
  const video = fakeVideo();
  video.play = () => Promise.reject(new Error('gesture required'));
  const results = [];
  const scanner = createQrScanner({
    video,
    win: fakeWin(),
    onResult: (t) => results.push(t),
    decodeImpl: () => PAIR_URL,
  });
  assert.equal(await scanner.start(), true);
  await waitFor(() => results.length === 1);
  assert.deepEqual(results, [PAIR_URL]);
  scanner.stop();
});

test('stop() while play() is pending releases everything', async () => {
  const d = deferred();
  const track = fakeTrack();
  const video = fakeVideo();
  video.play = () => d.promise;
  const scanner = createQrScanner({
    video,
    win: fakeWin({ getUserMedia: async () => fakeStream([track]) }),
    decodeImpl: () => PAIR_URL,
  });
  const pending = scanner.start();
  await waitFor(() => video.srcObject != null);
  scanner.stop();
  d.resolve();
  assert.equal(await pending, false);
  assert.equal(track.stops, 1);
  assert.equal(video.srcObject, null);
});

test('stop() while the decoder is being picked releases everything', async () => {
  const d = deferred();
  const bdState = {};
  class FakeBD {
    static getSupportedFormats() {
      bdState.called = true;
      return d.promise;
    }
  }
  const track = fakeTrack();
  const scanner = createQrScanner({
    video: fakeVideo(),
    win: fakeWin({ getUserMedia: async () => fakeStream([track]), BarcodeDetector: FakeBD }),
    decodeImpl: null,
  });
  const pending = scanner.start();
  await waitFor(() => bdState.called === true);
  scanner.stop();
  d.resolve(['qr_code']);
  assert.equal(await pending, false);
  assert.equal(track.stops, 1);
});

test('stop() before start() is a safe no-op', () => {
  const scanner = createQrScanner({ video: fakeVideo(), win: fakeWin() });
  scanner.stop();
  scanner.stop();
});

test('a track whose stop() throws does not break release', async () => {
  const track = {
    stops: 0,
    stop() {
      this.stops += 1;
      throw new Error('already gone');
    },
  };
  const results = [];
  const scanner = createQrScanner({
    video: fakeVideo(),
    win: fakeWin({ getUserMedia: async () => fakeStream([track]) }),
    onResult: (t) => results.push(t),
    decodeImpl: () => PAIR_URL,
  });
  assert.equal(await scanner.start(), true);
  await waitFor(() => results.length === 1);
  assert.deepEqual(results, [PAIR_URL], 'the result still landed despite the throwing track');
  assert.equal(track.stops, 1);
});
