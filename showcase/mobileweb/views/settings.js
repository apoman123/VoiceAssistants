// Settings (#/settings): the phone's desktop-parity settings page over /api/settings —
// Appearance (the look), Speaking (voice mode, replies, provider and its pickers),
// Listening (voice control and the mic's hands-free behaviour), then the
// phone-writable General toggles (sound, allowActions, skipAllow, learnSkills, lite)
// and the read-only "On this computer" summary of the settings only the desktop can change.

import { createApi } from '../lib/api.js';
import { el, errorBlock, group, kvRow, loadingBlock } from '../lib/ui.js';

const api = createApi();

/** The phone-writable settings in display order: [settings key, row label]. */
const TOGGLES = [
  ['sound', 'Sound effects'],
  ['allowActions', 'Allow file edits and commands'],
  ['skipAllow', 'Skip Allow prompts'],
  ['learnSkills', 'Learn skills'],
  ['lite', 'Lite mode'],
];

/**
 * One toggle row: the label on the left, an On/Off button on the right that writes the
 * flipped value, then re-renders this view by replacing its own root node.
 */
function toggleRow(key, label, current, param, root) {
  const button = el('button', {
    class: 'filter-chip',
    type: 'button',
    'aria-pressed': String(current),
    'aria-label': `${label}: ${current ? 'on' : 'off'}`,
    text: current ? 'On' : 'Off',
    onclick: async () => {
      button.disabled = true; // one write per tap; the re-render replaces the row anyway
      try {
        await api.setSettings({ [key]: !current });
      } catch {
        // The write failed; the re-render below shows the server's truth either way.
      }
      const fresh = await render(param);
      root.replaceWith(fresh);
    },
  });
  return el(
    'div',
    { class: 'row' },
    el('span', { class: 'row-main' }, el('span', { class: 'row-title', text: label })),
    el('span', { class: 'row-side' }, button),
  );
}

/** The read-only "On this computer" summary: display only, no controls (desktop-bound). */
function machineGroup(s) {
  return el(
    'div',
    { class: 'group', style: 'padding: 0.875rem' },
    el(
      'dl',
      { class: 'kv' },
      ...[
        kvRow('Where I appear', s.notch),
        kvRow('Game mode', s.gameMode == null ? 'not available' : s.gameMode ? 'on' : 'off'),
        kvRow('Open at login', s.login ? (s.login.on ? 'on' : 'off') : 'not supported'),
        kvRow('Sync', s.sync?.dir || 'not set up'),
      ].flat(),
    ),
  );
}

/** A section heading: the uppercase small label above a group. */
function heading(text) {
  return el('div', { class: 'view-heading' }, el('h2', { text }));
}

/** A hidden inline error slot; a failed write puts the server's message in it. */
function errorSlot() {
  return el('div', { class: 'chat-error', style: 'margin: 0.5rem 0.875rem', hidden: true });
}

/** Reveal a row's error slot with the server's message from a failed write. */
function showRowError(slot, err) {
  slot.hidden = false;
  slot.textContent = err?.message ?? 'The change failed. Try again.';
}

/**
 * One look row (Appearance): the whole row is a button that writes { look: id }; the
 * selected look carries a "Selected" chip. On failure the server's message shows inline.
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function lookRow(id, label, selected, param, root) {
  const err = errorSlot();
  const row = el(
    'button',
    {
      class: 'row',
      type: 'button',
      'aria-pressed': String(selected),
      'aria-label': `Look: ${label}`,
      onclick: async () => {
        row.disabled = true;
        try {
          await api.setSettings({ look: id });
          root.replaceWith(await render(param));
        } catch (e) {
          showRowError(err, e);
          row.disabled = false;
        }
      },
    },
    el('span', { class: 'row-main' }, el('span', { class: 'row-title', text: label })),
    selected
      ? el(
          'span',
          { class: 'row-side' },
          el('span', { class: 'chip', 'data-tone': 'accent', text: 'Selected' }),
        )
      : null,
  );
  return [row, err];
}

/**
 * One segmented-picker row: the label above wrapping filter chips (one per option, the
 * current one pressed); a chip writes { key: value } and shows the server's error inline.
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function pickRow(label, key, options, current, param, root) {
  const err = errorSlot();
  const chips = options.map(([value, text]) =>
    el('button', {
      class: 'filter-chip',
      type: 'button',
      'aria-pressed': String(String(value) === String(current)),
      'aria-label': `${label}: ${text}`,
      text,
      onclick: async (event) => {
        if (String(value) === String(current)) return; // already selected: no write
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await api.setSettings({ [key]: value });
          root.replaceWith(await render(param));
        } catch (e) {
          showRowError(err, e); // e.g. 'voice' replies without a provider key (400)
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
      el('span', { class: 'filter-chips', style: 'margin: 0.375rem 0 0' }, ...chips),
    ),
  );
  return [row, err];
}

/**
 * One select row: the label above a <select> of { value, label } options; changing it
 * writes { key: value } and shows the server's error inline.
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function selectRow(label, key, options, current, param, root) {
  const err = errorSlot();
  const select = el(
    'select',
    {
      class: 'chat-profile-select',
      style: 'width: 100%; margin-top: 0.375rem',
      'aria-label': label,
      onchange: async (event) => {
        select.disabled = true;
        try {
          await api.setSettings({ [key]: event.target.value });
          root.replaceWith(await render(param));
        } catch (e) {
          showRowError(err, e);
          select.disabled = false;
        }
      },
    },
    ...options.map((o) =>
      el('option', {
        value: o.value,
        text: o.label,
        selected: String(o.value) === String(current),
      }),
    ),
  );
  const row = el(
    'div',
    { class: 'row' },
    el('span', { class: 'row-main' }, el('span', { class: 'row-title', text: label }), select),
  );
  return [row, err];
}

/**
 * The wake-word name row: a text field plus Save that writes { wakeName: value }; the
 * server validates it, so a 400 shows its message inline instead of re-rendering.
 * @returns {Array} [row, errorSlot] nodes for the surrounding group
 */
function wakeNameRow(current, param, root) {
  const err = errorSlot();
  const input = el('input', {
    class: 'composer-input',
    type: 'text',
    'aria-label': 'Wake word name',
    value: String(current ?? ''),
    autocomplete: 'off',
  });
  const save = el('button', {
    class: 'composer-send',
    type: 'button',
    text: 'Save',
    onclick: async () => {
      save.disabled = true;
      input.disabled = true;
      try {
        await api.setSettings({ wakeName: input.value.trim() });
        root.replaceWith(await render(param));
      } catch (e) {
        showRowError(err, e);
        save.disabled = false;
        input.disabled = false;
      }
    },
  });
  const row = el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: 'Wake word name' }),
      el('span', { class: 'row-meta', text: `Say "Hey ${current || 'Jarvis'}" to talk.` }),
      el('span', { style: 'display: flex; gap: 0.5rem; margin-top: 0.375rem' }, input, save),
    ),
  );
  return [row, err];
}

/** The Appearance section: one row per available look; nothing when the desktop lists none. */
function appearanceSection(s, param, root) {
  const looks = Array.isArray(s.looks) ? s.looks : [];
  if (!looks.length) return [];
  return [
    heading('Appearance'),
    group(...looks.flatMap(([id, label]) => lookRow(id, label, s.look === id, param, root))),
  ];
}

/**
 * The Speaking section: voice mode, replies and provider pickers, then the
 * provider-specific rows (Fish/Gemini models and voices, VoiceStudio speak + voice),
 * each shown only when it can actually work.
 */
function speakingSection(s, param, root) {
  const tts = s.tts ?? 'fish';
  const rows = [
    ...pickRow(
      'Voice mode',
      'voiceMode',
      [
        ['classic', 'Classic'],
        ['live', 'Live'],
      ],
      s.voiceMode ?? 'classic',
      param,
      root,
    ),
    ...pickRow(
      'Replies',
      'replies',
      [
        ['text', 'Text only'],
        ['voice', 'Voice and text'],
      ],
      s.replies ?? 'text',
      param,
      root,
    ),
    ...pickRow(
      'Voice provider',
      'tts',
      [
        ['fish', 'Fish Audio'],
        ['gemini', 'Gemini'],
        ['voicestudio', 'VoiceStudio'],
      ],
      tts,
      param,
      root,
    ),
  ];
  if (tts === 'voicestudio') {
    rows.push(
      ...pickRow(
        'How much it speaks',
        'studioSpeak',
        [
          ['short', 'Short'],
          ['medium', 'Medium'],
          ['full', 'Everything'],
        ],
        s.studioSpeak ?? 'short',
        param,
        root,
      ),
    );
    if (s.studio?.ok && s.studio.voices?.length) {
      rows.push(
        ...selectRow(
          'Studio voice',
          'studioVoice',
          [
            { value: 'default', label: 'Engine default' },
            ...s.studio.voices.map((v) => ({ value: v.id, label: v.name })),
          ],
          s.studio.voice || 'default',
          param,
          root,
        ),
      );
    }
  }
  if (tts === 'gemini') {
    // Key presence only (never the key itself): the pickers need hasGeminiKey; without
    // a key the shared AI key can still speak, otherwise point at adding one on desktop.
    if (!s.hasGeminiKey) {
      rows.push(
        el(
          'div',
          { class: 'row' },
          el(
            'span',
            { class: 'row-main' },
            el('span', { class: 'row-title', text: 'Gemini key' }),
            el('span', {
              class: 'row-meta',
              text: s.geminiShared
                ? 'Speaking with the shared AI key'
                : 'Add a Gemini key on the computer',
            }),
          ),
        ),
      );
    }
    if (s.hasGeminiKey && s.geminiVoices?.length) {
      rows.push(
        ...selectRow(
          'Gemini voice',
          'geminiVoice',
          s.geminiVoices.map((g) => ({ value: g.id, label: `${g.id} · ${g.style}` })),
          s.geminiVoice,
          param,
          root,
        ),
      );
    }
    if (s.hasGeminiKey && s.geminiModels?.length) {
      rows.push(
        ...pickRow(
          'Gemini voice model',
          'geminiModel',
          s.geminiModels.map((m) => [m.id, m.name]),
          s.geminiModel,
          param,
          root,
        ),
      );
    }
  }
  if (tts === 'fish' && s.replies === 'voice' && s.fishModels?.length) {
    rows.push(
      ...pickRow(
        'Fish voice model',
        'fishModel',
        s.fishModels.map((m) => [m.id, m.name]),
        s.fishModel,
        param,
        root,
      ),
    );
  }
  return [heading('Speaking'), group(...rows)];
}

/**
 * The Listening section: the Voice control master, the mic picker (when the desktop
 * lists mics), the hands-free toggles and the wake word. A null voice object means the
 * desktop has no voice input: the section collapses to a one-line note.
 */
function listeningSection(s, param, root) {
  const v = s.voice;
  if (v == null || typeof v !== 'object') {
    return [
      heading('Listening'),
      el('p', { class: 'warn-note', text: "Voice input isn't available on the desktop." }),
    ];
  }
  const rows = [toggleRow('voice', 'Voice control', v.on === true, param, root)];
  if (Array.isArray(v.mics) && v.mics.length) {
    rows.push(
      ...selectRow(
        'Microphone',
        'mic',
        [
          { value: '', label: 'Automatic' },
          ...v.mics.map((m) =>
            typeof m === 'string' ? { value: m, label: m } : { value: m.id, label: m.name },
          ),
        ],
        v.mic ?? '',
        param,
        root,
      ),
    );
  }
  if (v.autoListen === true && Array.isArray(v.listenChoices) && v.listenChoices.length) {
    rows.push(toggleRow('listenEvery', 'After every reply', v.listenEvery === true, param, root));
    rows.push(
      ...pickRow(
        'Mic waits for you',
        'listenSecs',
        // listenSecs is validated as a whole number at the LAN edge, so the chips carry the
        // number itself — a stringified "8" would be rejected with a 400.
        v.listenChoices.map((secs) => [secs, `${secs} s`]),
        v.listenSecs,
        param,
        root,
      ),
    );
  }
  rows.push(
    toggleRow('snoozeListen', 'Listen after reminders', v.snoozeListen === true, param, root),
  );
  if (v.wake === true) {
    rows.push(toggleRow('wakeWord', 'Wake word', v.wakeWord === true, param, root));
    rows.push(...wakeNameRow(v.wakeName, param, root));
  }
  return [heading('Listening'), group(...rows)];
}

/** The whole page for one /api/settings body. */
function settingsBody(s, param, root) {
  return el(
    'div',
    {},
    ...appearanceSection(s, param, root),
    ...speakingSection(s, param, root),
    ...listeningSection(s, param, root),
    group(...TOGGLES.map(([key, label]) => toggleRow(key, label, s[key] === true, param, root))),
    el('div', { class: 'view-heading' }, el('h2', { text: 'On this computer' })),
    machineGroup(s),
  );
}

/**
 * Render the Settings view: loadingBlock() while the fetch is in flight, the
 * Appearance/Speaking/Listening/General sections plus the read-only summary on success,
 * errorBlock with retry on failure.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  const fill = async () => {
    try {
      const s = (await api.settings()) ?? {};
      root.replaceChildren(settingsBody(s, param, root));
    } catch (err) {
      // Retry re-runs render and swaps this root for the fresh one, so the error
      // panel's button works from inside the page.
      root.replaceChildren(errorBlock(err, async () => root.replaceWith(await render(param))));
    }
  };
  void fill();
  return root;
}
