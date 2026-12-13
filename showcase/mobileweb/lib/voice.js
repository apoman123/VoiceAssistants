// Phone voice I/O: dictation into the composer and read-aloud of replies, on the phone's own
// speech APIs (Web Speech). Both wrappers take the browser objects as parameters so tests inject
// fakes; nothing here touches the network or the desktop.

/**
 * Whether this browser can dictate (SpeechRecognition or its webkit-prefixed twin).
 *
 * Args:
 *   win: the global object to probe (window in the app, a fake in tests).
 *
 * Returns: true when a Recognition constructor exists.
 */
export function hasDictation(win) {
  return Boolean(win?.SpeechRecognition || win?.webkitSpeechRecognition);
}

/**
 * Whether this browser can speak (the speechSynthesis singleton).
 *
 * Args:
 *   win: the global object to probe.
 *
 * Returns: true when a synth object with speak() exists.
 */
export function hasSpeech(win) {
  return Boolean(win?.speechSynthesis?.speak);
}

/**
 * One dictation session: start() opens the mic, final transcripts ride to onResult, failures to
 * onError (a reason string), the close to onEnd. A second start() while listening is ignored, and
 * a missing/!function Recognition makes start() return false instead of throwing.
 *
 * Args:
 *   Recognition: the browser's SpeechRecognition constructor (injected; may be undefined).
 *   lang: the BCP-47 tag for recognition (default 'en-US').
 *   onResult/onError/onEnd: callbacks; each is optional.
 *
 * Returns: { listening (getter), start(), stop() }.
 */
export function createDictation({ Recognition, lang = 'en-US', onResult, onError, onEnd }) {
  let rec = null;
  let listening = false;
  return {
    get listening() {
      return listening;
    },
    /** Opens the mic; returns false when it cannot start (no constructor, or start threw). */
    start() {
      if (listening || typeof Recognition !== 'function') return false;
      rec = new Recognition();
      rec.lang = lang;
      rec.continuous = false;
      rec.interimResults = false;
      rec.onresult = (ev) => {
        // Concatenate the final results of this event into one transcript.
        let text = '';
        const results = ev?.results ?? [];
        for (let i = ev?.resultIndex ?? 0; i < results.length; i += 1) {
          const r = results[i];
          if (r?.isFinal) text += (text ? ' ' : '') + String(r[0]?.transcript ?? '');
        }
        if (text.trim() !== '') onResult?.(text.trim());
      };
      rec.onerror = (ev) => {
        onError?.(String(ev?.error ?? 'dictation_failed'));
      };
      rec.onend = () => {
        listening = false;
        rec = null;
        onEnd?.();
      };
      try {
        rec.start();
        listening = true;
        return true;
      } catch {
        listening = false;
        rec = null;
        onError?.('dictation_start_failed');
        return false;
      }
    },
    /** Closes the mic if it is open; safe to call when nothing is listening. */
    stop() {
      if (!rec) return;
      try {
        rec.stop();
      } catch {
        // The recognition may have closed itself already; onend owns the state.
      }
    },
  };
}

/**
 * Speaks one text through speechSynthesis; returns false when the text is empty or the synth is
 * missing. onEnd (optional) fires when the utterance finishes or fails — best effort.
 *
 * Args:
 *   text: what to say.
 *   synth: the browser's speechSynthesis object (injected; may be undefined).
 *   lang: the BCP-47 tag for the utterance (default 'en-US').
 *   makeUtterance: builds the utterance (defaults to globalThis.SpeechSynthesisUtterance).
 *   onEnd: optional completion callback.
 *
 * Returns: true when the utterance was handed to the synth.
 */
export function speakText(text, { synth, lang = 'en-US', makeUtterance, onEnd }) {
  const t = typeof text === 'string' ? text.trim() : '';
  if (t === '' || typeof synth?.speak !== 'function') return false;
  const make =
    makeUtterance ??
    ((s) => {
      const Ctor = globalThis.SpeechSynthesisUtterance;
      return typeof Ctor === 'function' ? new Ctor(s) : { text: s };
    });
  try {
    const u = make(t);
    if (u) u.lang = lang;
    if (onEnd && u) {
      u.onend = onEnd;
      u.onerror = onEnd;
    }
    synth.speak(u);
    return true;
  } catch {
    return false;
  }
}
