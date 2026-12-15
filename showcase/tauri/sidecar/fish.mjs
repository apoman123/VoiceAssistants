// Spoken replies through Fish Audio's live text-to-speech socket (wss://api.fish.audio/v1/tts/live, MessagePack).
// One socket per reply, opened as soon as the request starts so it's ready by the first sentence (opening
// costs 0.4–1.4 s; text to first audio on an open socket is ~0.4 s). Sentences are sent as they're ready, each
// flushed so it's spoken straight away. Raw 16-bit mono PCM comes back in chunks for the overlay to play.
import { encode, decode } from './msgpack.mjs';

export const FISH_API = 'https://api.fish.audio';
export const FISH_LIVE = 'wss://api.fish.audio/v1/tts/live';
// Drama 3 acts out the voice cues far more than S2.1 Pro (measured on all four voices); S2.1 Pro is the paid
// fallback and the free tier the last one, for an account with no credit.
export const FISH_MODELS = ['drama-3', 's2.1-pro', 's2.1-pro-free'];
export const FREE_MODEL = FISH_MODELS[FISH_MODELS.length - 1];
// The two the user picks between (Settings > Voice in the panel), most expressive first. perM: USD per million
// UTF-8 bytes of text sent, from docs.fish.audio Pricing & Rate Limits (Nov 2026); promo: Drama 3's launch price.
export const FISH_CHOICES = [
  { id: 'drama-3', name: 'Drama 3', perM: 50, promo: { perM: 10, until: '2026-12-01T08:00:00Z' } },
  { id: 's2.1-pro', name: 'S2.1 Pro', perM: 15 },
];
// Jarvis's own voice (the default look); JARVIS's is in sidekick.mjs LOOKS.
export const DEFAULT_VOICE = '2680da81de8348a68e1f4dbaa79272f1';
export const RATE = 44100;

// The voice's settings: balanced latency measured as fast as "low" (~0.4 s) with better quality. Loudness isn't
// normalized: that flattened a whisper and a shout to the same level (1-8 dB apart; 10-28 dB without it, no clipping).
/** The settings that start a live TTS session for a voice. */
export const startRequest = (voice, rate = RATE) => ({
  text: '',
  reference_id: voice,
  format: 'pcm',
  sample_rate: rate,
  latency: 'balanced',
  temperature: 0.7,
  top_p: 0.7,
  chunk_length: 100,
  normalize: true,
  condition_on_previous_chunks: true,
  prosody: { speed: 1, volume: 0, normalize_loudness: false },
});

/** Is the key good, and is there credit for the production model? Never throws. */
export async function fishAccount(key, { fetchImpl = fetch, timeout = 6000 } = {}) {
  try {
    const r = await fetchImpl(`${FISH_API}/wallet/self/api-credit`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeout),
    });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'key' };
    if (!r.ok) return { ok: false, reason: 'network' };
    const j = await r.json().catch(() => ({}));
    const credit = Number.parseFloat(j.credit);
    return { ok: true, credit: Number.isFinite(credit) ? credit : null };
  } catch {
    return { ok: false, reason: 'network' };
  }
}

/**
 * Clone a voice: upload reference samples to Fish Audio and get back a reusable voice id.
 *
 * POST /model (multipart/form-data — it uploads files). The returned id is a `reference_id` like
 * any preset voice, so TTS speaks in it with no other change. `train_mode: "fast"` has the model
 * trained within seconds, so the caller can usually use the id right away (see fishModelState).
 * Fish runs ASR on the samples when no transcript is given, so a transcript is optional.
 *
 * Args:
 *   key: the Fish Audio API key. opts.title: the model's name. opts.files: [{ name, bytes }] audio
 *     samples (.wav/.mp3/.m4a/.opus, 1-20). opts.fetchImpl/timeout: injection for tests.
 *
 * Returns: { id, state } — state is "created", "training", "trained" or "failed".
 * Raises: Error carrying the API's own reason on a non-2xx (a bad key, no credit, or a poor sample).
 */
export async function createFishVoice(
  key,
  { title = 'Jarvis voice', files = [], fetchImpl = fetch, timeout = 120000 } = {},
) {
  if (!Array.isArray(files) || !files.length)
    throw new Error('At least one audio sample is required.');
  const fd = new FormData();
  fd.append('type', 'tts');
  fd.append('title', title);
  fd.append('train_mode', 'fast');
  fd.append('visibility', 'private');
  fd.append('enhance_audio_quality', 'true');
  for (const f of files) fd.append('voices', new Blob([f.bytes]), f.name || 'sample.wav');
  const r = await fetchImpl(`${FISH_API}/model`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: fd,
    signal: AbortSignal.timeout(timeout),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok)
    throw new Error(
      typeof j?.detail === 'string'
        ? j.detail
        : j?.message || `Fish Audio rejected the clone (HTTP ${r.status}).`,
    );
  return { id: j._id, state: j.state };
}

/**
 * A cloned model's training state: "created"/"training" until it is "trained" (usable) or "failed".
 * Fast-mode clones are usually trained by the time createFishVoice returns, so this is a poll the
 * caller runs only when the create did not already report "trained". Null when the model is gone.
 *
 * Args: key, the model id from createFishVoice; opts.fetchImpl/timeout for tests.
 * Returns: the state string, or null when the fetch fails or the model no longer exists.
 */
export async function fishModelState(key, id, { fetchImpl = fetch, timeout = 15000 } = {}) {
  const r = await fetchImpl(`${FISH_API}/model/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(timeout),
  });
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  return j.state ?? null;
}

/**
 * One reply's voice. say() as many times as needed, then end(). abort() stops at once, silently.
 * onAudio(Uint8Array) gets PCM (whole 16-bit samples); onEnd() once after the last audio; onError(err) instead
 * of onEnd when it fails (heard = whether any audio had arrived, so a caller can retry on another model).
 */
export class FishVoice {
  /** One reply's voice, configured for a key, voice, model and callbacks. */
  constructor({
    key,
    voice = DEFAULT_VOICE,
    model = FISH_MODELS[0],
    rate = RATE,
    WebSocketImpl = globalThis.WebSocket,
    onAudio,
    onEnd,
    onError,
    openTimeout = 6000,
    audioTimeout = 8000,
  }) {
    Object.assign(this, {
      key,
      voice,
      model,
      rate,
      WebSocketImpl,
      onAudio,
      onEnd,
      onError,
      openTimeout,
      audioTimeout,
    });
    this.queue = []; // encoded messages waiting for the socket to open
    this.state = 'new'; // new → opening → open → ending → done
    this.heard = false;
    this.said = 0;
    this.odd = null; // a byte left over from a chunk with an odd length
    this.timer = null;
  }

  /** Opens the live socket and sends the start request plus any queued messages. */
  open() {
    if (this.state !== 'new') return this;
    this.state = 'opening';
    let ws;
    try {
      ws = new this.WebSocketImpl(FISH_LIVE, {
        headers: { Authorization: `Bearer ${this.key}`, model: this.model },
      });
    } catch (e) {
      return (this.fail(e), this);
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    this.arm(this.openTimeout, 'Fish Audio took too long to connect');
    ws.onopen = () => {
      if (this.state === 'done') return;
      this.state = this.state === 'ending' ? 'ending' : 'open';
      this.clear();
      ws.send(encode({ event: 'start', request: startRequest(this.voice, this.rate) }));
      for (const m of this.queue.splice(0)) ws.send(m);
      if (this.said) this.arm(this.audioTimeout, 'Fish Audio stopped sending audio');
    };
    ws.onmessage = (e) => {
      if (this.state === 'done') return;
      let m;
      try {
        m = decode(new Uint8Array(e.data));
      } catch {
        return;
      }
      if (m.event === 'audio' && m.audio?.length) {
        this.heard = true;
        // Audio is flowing: after the last sentence, keep watching until it finishes; before that, the gap until
        // the next sentence is the model thinking (or a tool running), which can be long and is fine.
        if (this.state === 'ending')
          this.arm(this.audioTimeout, 'Fish Audio stopped sending audio');
        else this.clear();
        this.onAudio?.(this.whole(m.audio));
      } else if (m.event === 'finish') {
        if (m.reason === 'error')
          return this.fail(new Error('Fish Audio could not finish speaking'));
        this.finish();
      } else if (m.event === 'error') this.fail(new Error(`Fish Audio: ${m.error ?? 'error'}`));
    };
    ws.onerror = () =>
      this.fail(
        new Error(this.heard ? 'Fish Audio connection dropped' : 'Could not reach Fish Audio'),
      );
    ws.onclose = () => {
      if (this.state !== 'done') this.fail(new Error('Fish Audio closed the connection'));
    };
    return this;
  }

  /** Encodes and sends a message, or queues it until the socket is open. */
  send(msg) {
    const m = encode(msg);
    if (this.state === 'open' || (this.state === 'ending' && this.ws?.readyState === 1))
      this.ws.send(m);
    else this.queue.push(m);
  }

  /** Sends a sentence and flushes it so it's spoken straight away. */
  say(text) {
    if (this.state === 'done' || this.state === 'ending' || !text) return;
    if (this.state === 'new') this.open();
    this.said++;
    this.send({ event: 'text', text: `${text} ` });
    this.send({ event: 'flush' });
    if (this.state !== 'opening' && !this.timer)
      this.arm(this.audioTimeout, 'Fish Audio stopped sending audio');
  }

  /** Asks Fish Audio to stop after the last sentence. */
  end() {
    if (this.state === 'done' || this.state === 'ending') return;
    if (!this.said) return (this.close(), this.onEnd?.());
    this.send({ event: 'stop' });
    this.state = 'ending';
    if (!this.timer) this.arm(this.audioTimeout, 'Fish Audio stopped sending audio');
  }

  /** Stops at once, silently closing the socket. */
  abort() {
    this.close();
  }

  // A socket opened before its reply (speaker.prewarm, while the user is still talking) takes the reply's callbacks
  // in place of the placeholders it was made with. False once it has closed: then it can't be used.
  /** Swaps in the reply's callbacks; false once the socket has closed. */
  rebind({ onAudio, onEnd, onError }) {
    if (this.state === 'done') return false;
    Object.assign(this, { onAudio, onEnd, onError });
    return true;
  }

  // PCM samples are 2 bytes; a chunk can end mid-sample, so carry the odd byte into the next one.
  /** Joins carried-over odd bytes so the result is whole 16-bit samples. */
  whole(bytes) {
    let b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (this.odd != null) {
      const c = new Uint8Array(b.length + 1);
      c[0] = this.odd;
      c.set(b, 1);
      b = c;
      this.odd = null;
    }
    if (b.length % 2) {
      this.odd = b[b.length - 1];
      b = b.subarray(0, b.length - 1);
    }
    return b;
  }

  /** Starts the timer that fails with the given message after ms. */
  arm(ms, why) {
    this.clear();
    this.timer = setTimeout(() => this.fail(new Error(why)), ms);
  }
  /** Cancels the pending timeout. */
  clear() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  /** Ends the stream for good, closing the socket. */
  close() {
    if (this.state === 'done') return;
    this.state = 'done';
    this.clear();
    this.queue.length = 0;
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
  }

  /** Closes and reports the reply as done. */
  finish() {
    if (this.state === 'done') return;
    this.close();
    this.onEnd?.();
  }

  /** Reports the error and closes, tagging it with how much was heard. */
  fail(err) {
    if (this.state === 'done') return;
    this.close();
    err.heard = this.heard;
    this.onError?.(err);
  }
}
