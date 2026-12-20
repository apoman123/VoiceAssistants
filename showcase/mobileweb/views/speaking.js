// Speaking page (#/speaking): the desktop panel's Speaking page ported to the phone —
// voice mode (Classic/Live), spoken replies (Text only / Voice and text), the voice
// picker ("The look's voice" default, per-look Gemini/VoiceStudio voices), the reply
// volume slider, the Fish Audio clone-a-voice flow and the VoiceStudio speech amount.
//
// Data comes from GET /api/settings (the same read the Settings page uses) and every
// control writes through POST /api/settings. Two desktop controls have no LAN route
// yet — the reply volume and voice cloning — so each sits behind one clearly-marked
// adapter below documenting the intended endpoint/shape; the gaps are reported, not
// papered over. TTS keys follow the app's redaction convention: presence booleans
// only (hasFishKey/hasGeminiKey/geminiShared), never the key value, and no key form —
// keys are added on the computer (the LAN write allowlist omits them on purpose).
//
// Theme: the rows ride the THEME.md house vocabulary (row/row-main/filter-chip/...);
// the voice select, volume range and clone file input keep one-off layout inline
// (§4.1) — the select's width:100% + min-width:0 is the parity-spec §6.2 fix for
// its longest option (the desktop's known horizontal overflow).

import { createApi } from '../lib/api.js';
import { el, errorBlock, group, loadingBlock } from '../lib/ui.js';
import { hasSpeech, speakText } from '../lib/voice.js';

const defaultApi = createApi();

/** Provider display names — mirrors the desktop panel's TTS_NAMES. NeuTTS is absent on
 *  purpose: the LAN write allowlist accepts only fish/gemini/voicestudio (lan.mjs). */
const TTS_NAMES = { fish: 'Fish Audio', gemini: 'Gemini', voicestudio: 'VoiceStudio' };

/** The desktop cloneVoiceRow cap: a sample over 25 MB is refused before it is read. */
const MAX_SAMPLE_BYTES = 25 * 1024 * 1024;

/** The line the Preview button reads aloud through the phone's own speechSynthesis. */
const PREVIEW_PHRASE = 'This is roughly how your replies will sound.';

/** What the clone adapter reports until the LAN server grows a /voice/clone route. */
const CLONE_UNAVAILABLE =
  'Voice cloning is not available from the phone yet — clone from the desktop computer.';

// ── Pure view logic (no DOM) ─────────────────────────────────────────────────

/**
 * Mirror of the desktop sidecar's volume clamp (sidekick.mjs 'speechvolume:'):
 * round to a whole percent and keep it inside 0-100; garbage becomes 0.
 */
export function clampVolume(v) {
  const n = Math.round(Number(v)) || 0;
  return Math.max(0, Math.min(100, n));
}

/**
 * Derive everything the page renders from one GET /api/settings body, with the same
 * defaults the desktop applies (voiceMode 'classic', replies 'text', tts 'fish',
 * volume 100, studioSpeak 'short'). Key fields stay presence booleans only.
 */
export function speakingModel(s = {}) {
  const src = s != null && typeof s === 'object' ? s : {};
  const tts = TTS_NAMES[src.tts] ? src.tts : 'fish';
  const local = tts === 'voicestudio';
  const geminiShared = src.geminiShared === true;
  const hasFishKey = src.hasFishKey === true;
  const hasGeminiKey = src.hasGeminiKey === true;
  // Gemini can speak with the shared AI key until it gets one of its own; VoiceStudio
  // runs on the computer and needs no key at all.
  const hasKey = local || (tts === 'gemini' ? hasGeminiKey || geminiShared : hasFishKey);
  return {
    tts,
    T: TTS_NAMES[tts],
    local,
    geminiShared,
    hasFishKey,
    hasGeminiKey,
    hasKey,
    voiceMode: src.voiceMode === 'live' ? 'live' : 'classic',
    replies: src.replies === 'voice' ? 'voice' : 'text',
    volume: clampVolume(src.speechVolume ?? 100),
    studioSpeak: ['short', 'medium', 'full'].includes(src.studioSpeak) ? src.studioSpeak : 'short',
    geminiVoice: src.geminiVoice ?? '',
    fishModel: src.fishModel ?? '',
    geminiModel: src.geminiModel ?? '',
    geminiVoices: Array.isArray(src.geminiVoices) ? src.geminiVoices : [],
    fishModels: Array.isArray(src.fishModels) ? src.fishModels : [],
    geminiModels: Array.isArray(src.geminiModels) ? src.geminiModels : [],
    fishClonedVoice: src.fishClonedVoice ?? null,
    studio: src.studio != null && typeof src.studio === 'object' ? src.studio : {},
  };
}

/**
 * The unified voice list (desktop unifiedVoiceRow): pick any voice and the provider
 * switches to it. Fish offers the cloned voice (or the look's), Gemini its presets,
 * VoiceStudio the voices saved in that app plus its engine default. NeuTTS is
 * desktop-only (the LAN allowlist rejects it), so it is not offered here.
 * Returns: [[groupLabel, [[value, text]]]].
 */
export function voiceOptionGroups(m) {
  const groups = [
    ['Fish Audio', [['fish', m.fishClonedVoice ? 'Your cloned voice' : "The look's voice"]]],
  ];
  if (m.geminiVoices.length)
    groups.push(['Gemini', m.geminiVoices.map((g) => [`gemini:${g.id}`, `${g.id} · ${g.style}`])]);
  const studio = [['voicestudio:default', 'Engine default']];
  for (const v of Array.isArray(m.studio.voices) ? m.studio.voices : [])
    studio.push([`voicestudio:${v.id}`, v.name ?? v.id]);
  groups.push(['VoiceStudio', studio]);
  return groups;
}

/** The option value the picker opens on, mirroring the desktop's current-value logic. */
export function currentVoiceValue(m) {
  if (m.tts === 'gemini') return `gemini:${m.geminiVoice}`;
  if (m.tts === 'voicestudio') return `voicestudio:${m.studio.voice || 'default'}`;
  return 'fish';
}

/**
 * Translate one picker value ('<prov>[:<voiceId>]', the desktop's voicepick shape
 * minus the redundant prefix) into the settings patch that applies it: the LAN write
 * takes tts plus the provider's per-look voice in one POST (sidekick setSettings
 * applies tts first, then the voice). Null for a value no option carries.
 */
export function voicePickPatch(value) {
  const [prov, voiceId] = String(value ?? '').split(':');
  if (prov === 'fish') return { tts: 'fish' };
  if (prov === 'gemini' && voiceId) return { tts: 'gemini', geminiVoice: voiceId };
  if (prov === 'voicestudio') return { tts: 'voicestudio', studioVoice: voiceId || 'default' };
  return null;
}

/**
 * The desktop's advisory when a picked voice needs a provider key the computer has
 * not saved (desktop: note + open the key form). The phone cannot write keys, so it
 * points at the computer instead — the write still goes through, like the desktop.
 */
export function voicePickKeyNote(value, m) {
  const prov = String(value ?? '').split(':')[0];
  if (prov === 'fish' && !m.hasFishKey)
    return `Add a ${TTS_NAMES.fish} key on the computer to use that voice.`;
  if (prov === 'gemini' && !(m.hasGeminiKey || m.geminiShared))
    return `Add a ${TTS_NAMES.gemini} key on the computer to use that voice.`;
  return null;
}

/** The hint under the voice-mode chips (desktop picks' why text, verbatim). */
export function voiceModeHint(mode) {
  return mode === 'live'
    ? 'A hands-free Gemini Live call: talk over me any time.'
    : 'I listen, think, then speak, one sentence at a time.';
}

/** The hint under the replies chips (desktop wording, key-aware like the desktop). */
export function repliesHint(m) {
  return m.replies === 'voice'
    ? `I say my answers out loud too, in the voice below${m.hasKey ? '' : `. Needs a ${m.T} key`}.`
    : 'I answer in writing only.';
}

// ── Clone-a-voice helpers (pure where possible) ──────────────────────────────

/** The desktop's pre-read guard: over 25 MB is refused; a missing file is a no-op. */
export function sampleError(file) {
  if (file == null) return null;
  if (file.size > MAX_SAMPLE_BYTES) return 'That sample is too large — keep it under 25 MB.';
  return null;
}

/** Strip the data-URL header: 'data:audio/wav;base64,AAAA' -> 'AAAA' (no comma -> as-is). */
export function dataUrlToBase64(dataUrl) {
  const s = String(dataUrl ?? '');
  return s.slice(s.indexOf(',') + 1);
}

/** The sidecar 'voiceclone' message body (sidekick.mjs cloneFishVoice), phone-shaped. */
export function buildClonePayload(fileName, dataUrl) {
  return {
    files: [{ name: String(fileName ?? ''), data: dataUrlToBase64(dataUrl) }],
    title: 'Jarvis voice',
  };
}

/**
 * Read one sample file to a data URL. Injectable FileReader constructor for tests;
 * every failure mode (missing constructor, throwing start, onerror) resolves with
 * { ok:false, detail } — the desktop's 'could not be read' note — never throws.
 */
export function readSampleFile(file, { FileReaderCtor } = {}) {
  const Ctor = FileReaderCtor ?? globalThis.FileReader;
  const failure = { ok: false, detail: 'That audio sample could not be read.' };
  if (typeof Ctor !== 'function') return Promise.resolve(failure);
  return new Promise((resolve) => {
    let reader;
    try {
      reader = new Ctor();
      reader.onload = () => resolve({ ok: true, dataUrl: String(reader.result ?? '') });
      reader.onerror = () => resolve(failure);
      reader.readAsDataURL(file);
    } catch {
      resolve(failure);
    }
  });
}

/** The clone row's status line, mirroring the desktop cloneVoiceRow wording. */
export function cloneStateText(st) {
  if (st == null) return null;
  if (st.state === 'cloning') return 'Cloning your voice from the sample…';
  if (st.state === 'trained')
    return "Cloned — I'll speak my replies in that voice. Choose Fish Audio as the voice provider to hear it.";
  return st.detail || 'The clone failed.';
}

/** The clone row's action button label ('Clone another voice'/'Try again'), or null. */
export function cloneActionLabel(st) {
  if (st == null) return null;
  if (st.state === 'trained') return 'Clone another voice';
  if (st.state === 'failed') return 'Try again';
  return null;
}

// ── Adapters for the two desktop controls the LAN server does not expose yet ──
// (lib/api.js is owned by another agent — these live here, clearly marked, and the
// gaps are reported. Neither adapter is editable from the Settings page's allowlist.)

/**
 * ADAPTER (gap: reply volume). The desktop writes the volume over the sidecar
 * WebSocket ('speechvolume:<0-100>', sidekick.mjs onMenu). The LAN write allowlist
 * (lan.mjs SETTINGS_VALIDATORS) does not accept `speechVolume` yet and readSettings()
 * does not expose it, so today the slider reads the desktop default (100) and the
 * write below answers 400, which the row shows inline. Intended fix, server side:
 * accept `speechVolume` (int 0-100, clamped like the sidecar) in POST /api/settings
 * and echo it from GET /api/settings. The view needs no change once that lands.
 */
export async function setSpeechVolume(api, value) {
  return api.setSettings({ speechVolume: clampVolume(value) });
}

/** Resolve the API base the same way createApi does (stored desktop URL, else origin). */
function apiBase(api) {
  const stored = typeof api.getDesktopUrl === 'function' ? api.getDesktopUrl() : null;
  const origin = typeof location !== 'undefined' ? location.origin : 'http://localhost';
  return `${String(stored ?? origin).replace(/\/+$/, '')}/api`;
}

/**
 * ADAPTER (gap: voice cloning). The desktop clones over the sidecar WebSocket: a
 * 'voiceclone' message { files: [{ name, data(base64) }], title } (sidekick.mjs
 * cloneFishVoice, handler ~:7628) and the sidecar pushes the outcome back. The LAN
 * server has no clone route yet. Intended endpoint, mirroring that message:
 *   POST /api/voice/clone  { files: [{ name, data }], title }
 *   -> 200 { state: 'trained', id } | { state: 'failed', detail }
 * The sidecar polls Fish Audio for up to ~30 s before answering; the LAN route
 * should do the same synchronously (or answer 202 and let the phone poll). Until
 * the route exists the request 404s and this adapter reports cloning as unavailable
 * from the phone instead of failing silently.
 */
export async function requestVoiceClone({
  api,
  payload,
  fetchImpl = null,
  baseUrl = null,
  token = null,
}) {
  const doFetch = fetchImpl ?? ((...a) => globalThis.fetch(...a));
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  const tok = token ?? (typeof api.getToken === 'function' ? api.getToken() : null);
  if (tok != null && tok !== '') headers.Authorization = `Bearer ${tok}`;
  let res;
  const base = String(baseUrl ?? apiBase(api)).replace(/\/+$/, '');
  try {
    res = await doFetch(`${base}/voice/clone`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
  } catch {
    return { state: 'failed', detail: 'Could not reach the desktop server.' };
  }
  if (res.status === 404) return { state: 'failed', detail: CLONE_UNAVAILABLE };
  let body = null;
  try {
    body = JSON.parse(await res.text());
  } catch {
    body = null;
  }
  if (!res.ok) {
    return {
      state: 'failed',
      detail: body?.error?.message ?? `The clone failed (${res.status}).`,
    };
  }
  if (body?.state === 'trained')
    return body.id != null ? { state: 'trained', id: body.id } : { state: 'trained' };
  if (body?.state === 'failed')
    return { state: 'failed', detail: body.detail ?? 'The clone failed.' };
  return { state: 'failed', detail: 'The clone failed.' };
}

// ── Voice preview (lib/voice.js) ─────────────────────────────────────────────

/** Whether this browser can read the preview aloud. */
export function canPreview(win = globalThis) {
  return hasSpeech(win);
}

/** Read the preview line through the phone's speechSynthesis (lib/voice.js). */
export function speakPreview({ synth = null, lang = 'en-US' } = {}) {
  return speakText(PREVIEW_PHRASE, { synth: synth ?? globalThis.speechSynthesis, lang });
}

// ── DOM assembly ─────────────────────────────────────────────────────────────

/** Module-level clone outcome: it must survive re-renders while it is showing
 *  (the desktop keeps it in ui.cloneState); the action button resets it. */
let cloneState = null;

/** A pending key advisory (desktop: note() when a picked voice needs a key the
 *  computer has not saved). The phone cannot write keys, so the note rides the
 *  next render instead of being lost to it; voiceRow consumes it once. */
let keyAdvisory = null;

/** Forget the clone outcome and any pending advisory (the row's action button
 *  and the tests use this). */
export function resetSpeakingState() {
  cloneState = null;
  keyAdvisory = null;
}

/** A section heading with a subtitle, matching the app's list views. */
function heading(text, sub) {
  return el(
    'div',
    { class: 'view-heading' },
    el(
      'span',
      { class: 'view-heading-left' },
      el('h2', { text }),
      el('span', { class: 'row-meta', text: sub }),
    ),
  );
}

/** A hidden inline error slot; a failed write puts the server's message in it. */
function errorSlot() {
  return el('div', { class: 'chat-error', style: 'margin: 0.5rem 0.875rem', hidden: true });
}

/** Reveal a row's error slot with the message from a failed write. */
function showRowError(slot, err) {
  slot.hidden = false;
  slot.textContent = err?.message ?? 'The change failed. Try again.';
}

/** A hidden inline note slot; advisories (a missing key) go there, not the error. */
function noteSlot() {
  return el('div', { class: 'warn-note', style: 'margin: 0.5rem 0.875rem', hidden: true });
}

/** Reveal a row's note slot with an advisory message. */
function showNote(slot, text) {
  slot.hidden = false;
  slot.textContent = text;
}

/**
 * One segmented-picker row: the label above wrapping filter chips (one per option,
 * the current one pressed); a chip writes { key: value } and shows the server's
 * error inline. `guard(value)` can veto the write with a note (the desktop's
 * missing-key redirect). Returns [row, errorSlot, noteSlot] for the group.
 */
function pickRow({
  api,
  rerender,
  label,
  key,
  options,
  current,
  hint = null,
  note = null,
  guard = null,
}) {
  const err = errorSlot();
  const noteN = noteSlot();
  const chips = options.map(([value, text]) =>
    el('button', {
      class: 'filter-chip',
      type: 'button',
      'aria-pressed': String(String(value) === String(current)),
      'aria-label': `${label}: ${text}`,
      text,
      onclick: async (event) => {
        if (String(value) === String(current)) return; // already selected: no write
        const blocked = guard ? guard(value) : null;
        if (blocked != null) {
          showNote(noteN, blocked);
          return;
        }
        const button = event.currentTarget;
        button.disabled = true; // one write per tap; the re-render replaces the row
        try {
          await api.setSettings({ [key]: value });
          await rerender();
        } catch (e) {
          showRowError(err, e);
          button.disabled = false;
        }
      },
    }),
  );
  const row = el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: label }),
      hint ? el('span', { class: 'row-meta', text: hint }) : null,
      el('span', { class: 'filter-chips', style: 'margin: 0.375rem 0 0' }, ...chips),
      note ? el('span', { class: 'row-meta', text: note }) : null,
    ),
  );
  return [row, err, noteN];
}

/**
 * The voice picker row: a grouped <select> of every provider's voices (desktop
 * unifiedVoiceRow) plus a Preview button that reads one line through the phone's
 * own speechSynthesis — labelled as a device preview, since the provider's voice
 * plays on the desktop's replies.
 */
function voiceRow(m, api, rerender) {
  const err = errorSlot();
  const noteN = noteSlot();
  // Consume a pending advisory (set by a previous pick's successful write) so it
  // survives the re-render that follows it, then shows exactly once.
  const advisory = keyAdvisory;
  keyAdvisory = null;
  if (advisory != null) {
    noteN.hidden = false;
    noteN.textContent = advisory;
  }
  const current = currentVoiceValue(m);
  const previewable = canPreview();
  const select = el(
    'select',
    {
      class: 'chat-profile-select',
      style: 'width: 100%; min-width: 0; margin-top: 0.375rem',
      'aria-label': 'Choose a voice',
      onchange: async (event) => {
        const value = event.target.value;
        const patch = voicePickPatch(value);
        if (patch == null) return; // no option carries this value: nothing to write
        select.disabled = true;
        try {
          keyAdvisory = voicePickKeyNote(value, m);
          await api.setSettings(patch);
          await rerender();
        } catch (e) {
          keyAdvisory = null; // the error slot below is the feedback instead
          showRowError(err, e);
          select.disabled = false;
        }
      },
    },
    ...voiceOptionGroups(m).map(([groupLabel, options]) =>
      el(
        'optgroup',
        { label: groupLabel },
        ...options.map(([value, text]) =>
          el('option', { value, text, selected: value === current }),
        ),
      ),
    ),
  );
  const side = previewable
    ? el('button', {
        class: 'filter-chip',
        type: 'button',
        text: 'Preview',
        'aria-label': 'Preview the voice on this phone',
        onclick: () => {
          speakPreview();
        },
      })
    : null;
  const row = el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Voice' }),
      el('span', {
        class: 'row-meta',
        text: `Spoken with ${m.T}${previewable ? ' · Preview uses this phone' : ''}`,
      }),
      select,
    ),
    side ? el('span', { class: 'row-side' }, side) : null,
  );
  return [row, err, noteN];
}

/**
 * The volume row (desktop volumeRow): the label tracks the thumb live while
 * dragging (input); the value commits on release (change) through the volume
 * adapter — the LAN gap is documented at setSpeechVolume.
 */
function volumeRow(m, api, rerender) {
  const err = errorSlot();
  const label = el('span', { class: 'row-title', text: `Volume — ${m.volume}%` });
  const range = el('input', {
    type: 'range',
    min: 0,
    max: 100,
    step: 5,
    value: String(m.volume),
    'aria-label': 'Reply volume',
    style: 'width: 100%; min-height: var(--touch-target); margin-top: 0.375rem',
    oninput: (e) => {
      label.textContent = `Volume — ${e.target.value}%`;
    },
    onchange: async (e) => {
      range.disabled = true;
      try {
        await setSpeechVolume(api, e.target.value);
        await rerender();
      } catch (er) {
        showRowError(err, er);
        range.disabled = false;
      }
    },
  });
  const row = el('div', { class: 'row' }, el('span', { class: 'row-main' }, label, range));
  return [row, err];
}

/**
 * The clone row (desktop cloneVoiceRow): description + sample picker, or the
 * outcome (cloning/trained/failed) with its action button while one is showing.
 * The Fish key is presence-only: without one, the row says to add it on the
 * computer (the phone never writes or sees key values).
 */
function cloneRow(m, api, rerender) {
  const err = errorSlot();
  if (cloneState != null) {
    const action = cloneActionLabel(cloneState);
    const row = el(
      'div',
      { class: 'row' },
      el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'row-title', text: 'Clone a voice' }),
        el('span', { class: 'row-meta', text: cloneStateText(cloneState) }),
        action
          ? el('button', {
              class: 'filter-chip',
              type: 'button',
              text: action,
              'aria-label': action,
              style: 'margin-top: 0.375rem',
              onclick: () => {
                resetSpeakingState();
                void rerender();
              },
            })
          : null,
      ),
    );
    return [row, err];
  }
  const input = el('input', {
    type: 'file',
    accept: 'audio/*,.wav,.mp3,.m4a,.opus',
    'aria-label': 'Audio sample to clone a voice from',
    style: 'width: 100%; min-height: var(--touch-target); margin-top: 0.375rem',
    onchange: async () => {
      const file = input.files && input.files[0];
      if (file == null) return; // the picker was cleared: nothing to do
      const tooLarge = sampleError(file);
      if (tooLarge != null) {
        showRowError(err, { message: tooLarge });
        return;
      }
      const read = await readSampleFile(file);
      if (!read.ok) {
        showRowError(err, { message: read.detail });
        return;
      }
      cloneState = { state: 'cloning' };
      await rerender();
      cloneState = await requestVoiceClone({
        api,
        payload: buildClonePayload(file.name, read.dataUrl),
      });
      await rerender();
    },
  });
  const row = el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Clone a voice' }),
      el('span', {
        class: 'row-meta',
        text: 'Upload a clear 10–60 second sample of the voice you want me to speak in. I clone it with Fish Audio and use it for spoken replies. Needs a Fish Audio key.',
      }),
      m.hasFishKey
        ? null
        : el('span', {
            class: 'row-meta',
            text: 'Add a Fish Audio key on the computer first.',
          }),
      input,
    ),
  );
  return [row, err];
}

/**
 * The provider key row: presence only (the LAN server hides TTS key values on
 * purpose — mobile shows booleans, never keys, and there is no key form here).
 * Null for a local provider (VoiceStudio needs no key).
 */
function keyRow(m) {
  if (m.local) return null;
  const meta = m.geminiShared
    ? 'Shared with the Model page'
    : m.hasKey
      ? 'Saved on the computer'
      : 'Needed for spoken replies';
  return el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: `${m.T} key` }),
      el('span', { class: 'row-meta', text: meta }),
    ),
  );
}

/** The whole page body for one speaking model. */
function pageBody(m, api, rerender) {
  const mode = pickRow({
    api,
    rerender,
    label: 'Voice mode',
    key: 'voiceMode',
    options: [
      ['classic', 'Classic'],
      ['live', 'Live'],
    ],
    current: m.voiceMode,
    hint: voiceModeHint(m.voiceMode),
  });
  const replies = pickRow({
    api,
    rerender,
    label: 'Replies',
    key: 'replies',
    options: [
      ['text', 'Text only'],
      ['voice', 'Voice and text'],
    ],
    current: m.replies,
    hint: repliesHint(m),
    // Desktop: 'voice' without a key opens the key prompt instead of writing.
    // Phone: point at the computer (it owns the keys) and do not write.
    guard: (v) =>
      v === 'voice' && !m.hasKey ? `Add a ${m.T} key on the computer to hear me talk.` : null,
  });
  const voice = voiceRow(m, api, rerender);
  const volume = volumeRow(m, api, rerender);
  const clone = cloneRow(m, api, rerender);
  const speaking = [...replies, ...voice, ...volume, ...clone];
  if (m.tts === 'voicestudio')
    speaking.push(
      ...pickRow({
        api,
        rerender,
        label: 'How much it speaks',
        key: 'studioSpeak',
        options: [
          ['short', 'Short'],
          ['medium', 'Medium'],
          ['full', 'Everything'],
        ],
        current: m.studioSpeak,
        note: 'VoiceStudio is slow. The full answer always shows as text.',
      }),
    );
  if (m.tts === 'gemini' && m.hasKey && m.geminiModels.length)
    speaking.push(
      ...pickRow({
        api,
        rerender,
        label: 'Voice model',
        key: 'geminiModel',
        options: m.geminiModels.map((c) => [c.id, c.name]),
        current: m.geminiModel,
      }),
    );
  if (m.tts === 'fish' && m.replies === 'voice' && m.fishModels.length)
    speaking.push(
      ...pickRow({
        api,
        rerender,
        label: 'Voice model',
        key: 'fishModel',
        options: m.fishModels.map((c) => [c.id, c.name]),
        current: m.fishModel,
      }),
    );
  const key = keyRow(m);
  if (key) speaking.push(key);
  return el(
    'div',
    {},
    heading('Voice mode', 'How I talk with you.'),
    group(...mode),
    heading('Spoken replies', 'Hear me as well as read me.'),
    group(...speaking),
  );
}

async function buildView(api) {
  const root = el('div', {}, loadingBlock());
  // `current` tracks the live node: the clone flow re-renders twice from one
  // handler, and replaceWith on a node the DOM already detached is a no-op —
  // so each rerender swaps whatever is mounted now and re-points at the fresh
  // tree (whose own handlers carry their own `current`).
  let current = root;
  const rerender = async () => {
    const fresh = await buildView(api);
    current.replaceWith(fresh);
    current = fresh;
  };
  try {
    const s = (await api.settings()) ?? {};
    root.replaceChildren(pageBody(speakingModel(s), api, rerender));
  } catch (err) {
    // Retry re-runs the build and swaps this root for the fresh one, so the error
    // panel's button works from inside the page.
    root.replaceChildren(errorBlock(err, rerender));
  }
  return root;
}

/**
 * Render the Speaking view. `param` is whatever the router passes; the page has no
 * detail routes, so it is accepted for the view contract and otherwise unused.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  void param; // router contract: the Speaking page has no param-driven detail.
  return buildView(defaultApi);
}

/** Same page against an injected api client (tests); `param` unused like render(). */
export async function renderWith(param, api) {
  void param;
  return buildView(api);
}
