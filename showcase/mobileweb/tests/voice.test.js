// Tests for lib/voice.js — dictation and read-aloud wrappers with injected fakes. Pure; no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDictation, hasDictation, hasSpeech, speakText } from '../lib/voice.js';

/** A fake SpeechRecognition: records instances, lets the test fire its callbacks. */
function fakeRecognition() {
  const instances = [];
  class Recognition {
    constructor() {
      this.started = 0;
      this.stopped = 0;
      instances.push(this);
    }
    start() {
      this.started += 1;
    }
    stop() {
      this.stopped += 1;
    }
  }
  return { Recognition, instances };
}

test('hasDictation / hasSpeech probe the browser surface', () => {
  assert.equal(hasDictation({ webkitSpeechRecognition: function R() {} }), true);
  assert.equal(hasDictation({}), false);
  assert.equal(hasDictation(null), false);
  assert.equal(hasSpeech({ speechSynthesis: { speak() {} } }), true);
  assert.equal(hasSpeech({ speechSynthesis: {} }), false);
});

test('dictation joins final transcripts and reports the end', () => {
  const { Recognition, instances } = fakeRecognition();
  const results = [];
  const ends = [];
  const d = createDictation({
    Recognition,
    lang: 'zh-TW',
    onResult: (t) => results.push(t),
    onEnd: () => ends.push(true),
  });
  assert.equal(d.listening, false);
  assert.equal(d.start(), true);
  assert.equal(d.listening, true);
  assert.equal(d.start(), false, 'a second start while listening is ignored');
  assert.equal(instances.length, 1);
  assert.equal(instances[0].lang, 'zh-TW');

  // One event with an interim and a final result: only the final one counts.
  instances[0].onresult({
    resultIndex: 0,
    results: [
      { isFinal: false, 0: { transcript: 'hola' } },
      { isFinal: true, 0: { transcript: 'mundo' } },
    ],
  });
  assert.deepEqual(results, ['mundo']);

  // A later event appends another final transcript (space-joined by the app, not the lib).
  instances[0].onresult({
    resultIndex: 0,
    results: [{ isFinal: true, 0: { transcript: 'adiós' } }],
  });
  assert.deepEqual(results, ['mundo', 'adiós']);

  instances[0].onend();
  assert.equal(d.listening, false);
  assert.deepEqual(ends, [true]);
});

test('dictation errors and start failures are reported, never thrown', () => {
  const { Recognition, instances } = fakeRecognition();
  const errors = [];
  const d = createDictation({ Recognition, onError: (r) => errors.push(r) });
  d.start();
  instances[0].onerror({ error: 'not-allowed' });
  assert.deepEqual(errors, ['not-allowed']);

  class Throwing extends Error {}
  class BadRecognition {
    start() {
      throw new Throwing('no mic');
    }
  }
  const d2 = createDictation({ Recognition: BadRecognition, onError: (r) => errors.push(r) });
  assert.equal(d2.start(), false);
  assert.equal(d2.listening, false);
  assert.equal(errors.at(-1), 'dictation_start_failed');

  const d3 = createDictation({ Recognition: undefined });
  assert.equal(d3.start(), false, 'a missing constructor cannot start');
  d3.stop(); // stopping an idle dictation is safe
});

test('speakText hands a configured utterance to the synth', () => {
  const spoken = [];
  const synth = { speak: (u) => spoken.push(u) };
  const ends = [];
  const ok = speakText('Hello there.', {
    synth,
    lang: 'de-DE',
    makeUtterance: (text) => ({ text }),
    onEnd: () => ends.push(true),
  });
  assert.equal(ok, true);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, 'Hello there.');
  assert.equal(spoken[0].lang, 'de-DE');
  assert.equal(typeof spoken[0].onend, 'function');
  spoken[0].onend();
  assert.deepEqual(ends, [true]);

  assert.equal(speakText('   ', { synth }), false, 'blank text is not spoken');
  assert.equal(speakText(null, { synth }), false);
  assert.equal(speakText('hi', { synth: undefined }), false, 'a missing synth cannot speak');
  assert.equal(
    speakText('hi', {
      synth,
      makeUtterance: () => {
        throw new Error('boom');
      },
    }),
    false,
    'a throwing utterance factory degrades to false',
  );
});
