// Chat view (#/chat) + the chat machinery, extracted verbatim from app.js (F1, wave 1):
// the new-chat screen, the composer dock (permission picker, run target, dictation),
// streaming send + dead-stream handling, the gateway clarify/approval prompt cards and
// the phone-exec rounds. Mechanical move: shell references arrive through attachShell(),
// DOM goes through lib/ui.js; behavior is unchanged. The Sessions detail
// (views/sessions.js) imports the composer + note builders from here.
//
// V8 alignment (parity spec §4.11, agents-console.js chatPage()/composerDock()):
// the new-chat head keeps the mobile detail-head contract, the composer dock gains the
// desktop's Voice-conversation toggle ('🔊 Voice'/'🔊 Voice on', aria-pressed, the same
// title) inside the Run-target group, the profile picker marks the current profile with
// the desktop's '◆ ' prefix, the first-message note and the read-aloud cap (SPEAK_LIMIT)
// are the desktop's verbatim, and a failed turn ends the voice loop like the desktop's.
// Phone adaptations kept: the single-line composer field (the dock CSS is input-shaped),
// the Web Speech dictation mic labels, and the voice loop re-arms the mic through the
// shell's dictation session (its transcript lands in the composer draft — app.js owns
// that wiring); the desktop auto-sends it, which the read-only shell wiring cannot do.
//
// S2 desktop-parity pass (parity spec §4.11/§5.13, agents-console.js attachMenu/attachTray
// :1629-1730 and gatewayTaskStrip :2778): the composer dock gains the desktop's + attach
// menu (photo/file through the native picker, clipboard paste, link — folder drops per
// §5.13), the removable attachment tray, and the activity/task strip above the composer
// (todo progress + background processes + subagents of the open session, read from
// GET /api/hermes/activity). Staged attachments ride the send's attachments array and the
// tray clears like the desktop's; the strip refreshes on mount/send/settle (the desktop's
// 5 s poll, event-driven here — no timer to leak across views).
//
// View contract (views/_template.js): export `async function render(param)` and return a
// DOM node; the router appends it. `param` is unused on this route (kept for the contract).

import { truncate } from '../lib/format.js';
import { applyChatReply, buildHash, normalizeError } from '../lib/state.js';
import { extractPhoneRunBlocks, formatExecFeedback, runPhoneSandbox } from '../lib/phoneexec.js';
import { execNeedsApproval, normalizeMode, PERMISSION_MODE_OPTIONS } from '../lib/perm.js';
import { hasDictation, speakText } from '../lib/voice.js';
import { backButton, el, emptyBlock } from '../lib/ui.js';

// ── Shell bindings ─────────────────────────────────────────────────────
// Assigned by the attachShell() call in app.js before boot(); the moved code below
// keeps its original identifiers (the shell's render() is bound as shellRender()).

/** Mutable app state (app.js): route, chat send state, prompts, exec mode. */
let state = null;
/** The token-aware LAN API client (app.js). */
let api = null;
/** The shell's render(): re-renders the current route (app.js). */
let shellRender = null;
/** The phone notifier: replies landing in a hidden tab phone the device (app.js). */
let notifier = null;
/** The one dictation session; its transcript lands in the composer draft (app.js). */
let dictation = null;
/** Persists the run-target choice (app.js). */
let saveExecMode = null;
/** Persists the permission-mode pick (app.js). */
let savePermMode = null;

/**
 * Receive the shell references. app.js calls this once at startup, before boot().
 * @param {object} ctx { state, api, render, notifier, dictation, saveExecMode, savePermMode }
 */
export function attachShell(ctx) {
  state = ctx.state;
  api = ctx.api;
  shellRender = ctx.render;
  notifier = ctx.notifier;
  dictation = ctx.dictation;
  saveExecMode = ctx.saveExecMode;
  savePermMode = ctx.savePermMode;
}

/**
 * The composer input currently on screen, so the shell's dictation can append its
 * transcript. chatBar() sets it on every build; app.js reads it via getComposerInput().
 */
let composerInput = null;

/**
 * The live streaming bubble's body node, captured at render-commit time so delta frames
 * can update it in place (§3.3) — a full pane rebuild per chunk is what made desktop
 * streaming jank. The shell render() captures it through setStreamBodyNode(); null
 * whenever the committed view holds no pending bubble.
 */
let streamBodyNode = null;

/** The shell's render() captures the pending bubble's body node into this module. */
export function setStreamBodyNode(node) {
  streamBodyNode = node;
}

/** The composer input currently on screen (null when no composer is mounted). */
export function getComposerInput() {
  return composerInput;
}

// ── Voice-conversation loop (desktop parity, agents-console.js voiceToggle) ────

/** The desktop's read-aloud cap: the longest reply handed to the speaker in one read (§4.11). */
export const SPEAK_LIMIT = 4000;

/**
 * The voice-conversation mode (desktop `voiceMode`): every reply is spoken and the mic
 * re-arms itself, so the conversation continues by voice. Module state like the desktop's
 * (a reload clears it — the desktop does not persist it either).
 */
let voiceMode = false;

/** The read-aloud failure note (desktop `chat.speakNote`), null when nothing failed. */
let voiceSpeakNote = null;

/** Reads the voice-conversation mode (tests and the shell may inspect it). */
export function isVoiceMode() {
  return voiceMode;
}

/** Sets the voice-conversation mode (the toggle button flips it; tests reset it). */
export function setVoiceMode(on) {
  voiceMode = Boolean(on);
  if (!voiceMode) voiceSpeakNote = null;
}

/**
 * The read-aloud note beside the other chat notes: a reply the phone could not speak
 * (no speech synthesis). Desktop parity: `chat.speakNote` rides the same notes row.
 */
export function chatSpeakNote() {
  if (voiceSpeakNote == null) return null;
  return el('div', { class: 'warn-note', text: voiceSpeakNote });
}

/** A failed turn ends the voice loop instead of spinning (desktop precedent). */
function endVoiceLoopOnError() {
  voiceMode = false;
}

/**
 * One voice-loop beat (desktop: speak RPC + startDictation): say the reply (capped at the
 * desktop's SPEAK_LIMIT) and re-arm the mic so the next turn can be dictated. A reply the
 * phone cannot speak (or a mic that will not open) is reported honestly, never silently.
 */
function loopVoiceReply(reply) {
  const spoken = speakText(String(reply).slice(0, SPEAK_LIMIT), {
    synth: window.speechSynthesis,
  });
  voiceSpeakNote = spoken ? null : 'The reply could not be spoken.';
  if (dictation != null && !state.voice.listening) {
    if (dictation.start()) state.voice.listening = true;
    else state.voice.error = 'dictation_unavailable';
  }
}

// ── Attachments (S2 parity, desktop attachMenu/attachTray agents-console :1629-1730) ───────

/** The desktop's file-extension test for "is this an image" (agents-console IMAGE_EXT). */
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?|svg|ico)$/i;
/** The edge's per-message attachment cap (lan.mjs ATTACH_MAX) — the tray mirrors it. */
const ATTACH_MAX = 8;

/**
 * The attachments staged for the next message (desktop `attachments`): [{kind, path?, url?,
 * name?}]. The phone stages what the parity spec §5.13 allows it: a native file pick (image/
 * file by extension, carrying its name — the computer-side path bridge lands with the
 * follow-up wiring), a clipboard paste, or a link. The desktop's folder kind drops (§5.13).
 */
let stagedAttachments = [];
/** The + menu's and the link form's open state (desktop attachOpen/linkOpen/linkDraft). */
let attachOpen = false;
let linkOpen = false;
let linkDraft = '';
/** The menu's inline validation note (a bad link, a full tray), null when nothing to say. */
let attachError = null;

/** The staged attachments (tests and the shell may inspect the tray). */
export function getStagedAttachments() {
  return stagedAttachments;
}

/** Clears the attachment tray + menu state (tests reset between mounts; sendChat clears it). */
export function resetAttachments() {
  stagedAttachments = [];
  attachOpen = false;
  linkOpen = false;
  linkDraft = '';
  attachError = null;
}

/** Stages one attachment when the tray is not full; the refusal is the menu's inline note. */
function stageAttachment(a) {
  if (stagedAttachments.length >= ATTACH_MAX) {
    attachError = `At most ${ATTACH_MAX} attachments per message.`;
    return false;
  }
  stagedAttachments.push(a);
  return true;
}

/** The trailing path segment of a path, used as a chip's label fallback (desktop baseName). */
const baseName = (p) => String(p).split(/[\\/]/).pop() || String(p);

/** Adds the typed link from the inline form; a non-http(s) URL is the menu's inline note. */
function addLink() {
  const url = String(linkDraft ?? '').trim();
  if (!/^https?:\/\//i.test(url)) {
    attachError = 'Enter a link starting with http:// or https://.';
    shellRender();
    return;
  }
  if (stageAttachment({ kind: 'url', url })) {
    attachOpen = false;
    linkOpen = false;
    linkDraft = '';
    attachError = null;
  }
  shellRender();
}

/**
 * The + menu above the composer (desktop attachMenu :1663, phone-adapted per §5.13): stage a
 * photo/file through the native picker, a clipboard paste, or a link. Null when closed. The
 * gateway-down note the desktop shows has no phone equivalent — the LAN edge answers an
 * attachment turn without the gateway with its own honest refusal, which the send surfaces.
 */
function attachMenuNode(fileInput) {
  const opt = (text, onclick) =>
    el('button', {
      class: 'row',
      type: 'button',
      style: 'justify-content: flex-start',
      text,
      onclick,
    });
  return el(
    'div',
    {
      class: 'group attach-menu',
      role: 'group',
      'aria-label': 'Attach',
      style: 'margin-bottom: 0.5rem',
    },
    opt('Photo or file', () => fileInput.click()),
    opt('Paste image', () => {
      if (stageAttachment({ kind: 'paste', name: 'clipboard image' })) {
        attachOpen = false;
        attachError = null;
      }
      shellRender();
    }),
    opt('Link', () => {
      linkOpen = !linkOpen;
      shellRender();
    }),
    linkOpen
      ? el(
          'div',
          { style: 'display: flex; gap: 0.5rem; padding: 0.5rem 0.875rem' },
          el('input', {
            class: 'search-field',
            type: 'text',
            placeholder: 'https://',
            'aria-label': 'Link URL',
            value: linkDraft,
            oninput: (e) => {
              linkDraft = e.target.value;
            },
            onkeydown: (e) => {
              if (e.key === 'Enter' && !e.isComposing) {
                e.preventDefault();
                addLink();
              }
            },
          }),
          el('button', {
            class: 'ability-btn',
            type: 'button',
            text: 'Add',
            onclick: () => addLink(),
          }),
        )
      : null,
    attachError != null
      ? el('div', { class: 'warn-note', style: 'margin: 0.5rem 0.875rem', text: attachError })
      : null,
  );
}

/**
 * The attachment tray above the composer (desktop attachTray :1629): one removable chip per
 * staged attachment. Null when nothing is staged, so the composer stays compact. The chips
 * are labels only — sendChat rides each one on the next message.
 */
function attachTrayNode() {
  if (stagedAttachments.length === 0) return null;
  const label = (a) =>
    a.kind === 'url'
      ? a.url
      : a.kind === 'paste'
        ? 'clipboard image'
        : (a.name ?? baseName(a.path ?? ''));
  return el(
    'div',
    {
      class: 'attach-tray',
      'aria-label': 'Attachments',
      style: 'display: flex; gap: 0.375rem; flex-wrap: wrap; padding: 0.375rem 0',
    },
    ...stagedAttachments.map((a, i) =>
      el(
        'span',
        {
          class: 'chip',
          style:
            'display: inline-flex; align-items: center; gap: 0.375rem; min-width: 0; overflow-wrap: anywhere',
        },
        el('span', { text: label(a) }),
        el('button', {
          class: 'ability-btn ability-btn-danger',
          type: 'button',
          style: 'padding: 0 0.5rem',
          'aria-label': 'Remove attachment',
          text: '×',
          onclick: () => {
            stagedAttachments.splice(i, 1);
            shellRender();
          },
        }),
      ),
    ),
  );
}

// ── Activity/task strip (S2 parity, desktop gatewayTaskStrip agents-console :2778) ──────────

/**
 * The strip's cached read: { key, sessionId, body, at } — body null when the read failed
 * (gateway down or the session unreadable: the strip simply does not render, the desktop's
 * behavior when the gateway is down). Keyed by the view key like the prompt cards, so a
 * strip never leaks into another view.
 */
let taskStripCache = null;

/** The desktop's todo status markers (agents-console TODO_MARKERS, tools/todo_tool.py). */
const TODO_MARKERS = { completed: '[x]', in_progress: '[>]', pending: '[ ]', cancelled: '[~]' };

/** A ≤90-char single-line clip for strip rows (the desktop's clip90, reused for all rows). */
const clip90 = (s) =>
  String(s ?? '')
    .split('\n')[0]
    .slice(0, 90);

/** Clears the strip's cache (tests reset between mounts). */
export function resetTaskStrip() {
  taskStripCache = null;
}

/**
 * Re-reads the open session's activity (best effort): its background processes, subagents and
 * todo progress. The desktop polls every 5 s; the phone refreshes on mount, on send and when
 * a turn settles (force) — event-driven instead of a timer that could leak across views. A
 * read inside the 4 s throttle window is skipped unless forced; failures clear the strip.
 */
export async function refreshTaskStrip(key, sessionId, { force = false } = {}) {
  if (sessionId == null || sessionId === '') return;
  const cache = taskStripCache;
  if (
    !force &&
    cache != null &&
    cache.key === key &&
    cache.sessionId === sessionId &&
    Date.now() - (cache.at ?? 0) < 4000
  )
    return;
  let body = null;
  try {
    body = await api.getActivity(sessionId);
  } catch {
    body = null; // gateway down or unreadable: no strip, never a scary error for a side panel
  }
  taskStripCache = { key, sessionId, body, at: Date.now() };
  if (taskStripCache.key === key) shellRender();
}

/** One strip row: the status pill, the clipped text and an optional trailing fact. */
function taskStripRow(status, text, extra) {
  return el(
    'div',
    { class: 'row' },
    el('span', {
      class: 'chip',
      'data-tone': status === 'running' ? 'green' : 'yellow',
      text: status || 'active',
    }),
    el(
      'span',
      { class: 'row-main', style: 'min-width: 0' },
      el('span', { class: 'row-title', text }),
    ),
    extra ?? null,
  );
}

/**
 * The activity/task strip above the composer (desktop gatewayTaskStrip): the todo progress,
 * the background processes and the running subagents of the open session. Null when nothing
 * is open for this key or the session has no activity — the desktop's own empty rule.
 */
export function taskStripNode(key) {
  const cache = taskStripCache;
  if (cache == null || cache.key !== key || cache.body == null) return null;
  const todos = Array.isArray(cache.body.todo) ? cache.body.todo : [];
  const processes = Array.isArray(cache.body.processes) ? cache.body.processes : [];
  const subagents = Array.isArray(cache.body.subagents) ? cache.body.subagents : [];
  if (todos.length === 0 && processes.length === 0 && subagents.length === 0) return null;
  const label = (text) =>
    el('p', {
      class: 'view-note',
      style: 'margin: 0; padding: 0.5rem 0.875rem 0.125rem',
      text,
    });
  const sections = [];
  if (todos.length > 0) {
    const done = todos.filter((t) => t != null && t.status === 'completed').length;
    const current = todos.find((t) => t != null && t.status === 'in_progress') ?? null;
    sections.push(
      label(`Tasks ${done}/${todos.length}`),
      current != null
        ? el(
            'div',
            { class: 'row' },
            el('span', {
              class: 'chip',
              'data-tone': 'accent',
              text: TODO_MARKERS[current.status] ?? '[ ]',
            }),
            el(
              'span',
              { class: 'row-main', style: 'min-width: 0' },
              el('span', { class: 'row-title', text: clip90(current.content) }),
            ),
          )
        : null,
    );
  }
  if (processes.length > 0) {
    sections.push(
      label('Processes'),
      ...processes
        .filter((p) => p != null && typeof p === 'object')
        .map((p) =>
          taskStripRow(
            p.status,
            clip90(p.command) || 'background process',
            p.status === 'exited' && p.exit_code != null
              ? el('span', { class: 'row-side', text: `exit ${p.exit_code}` })
              : null,
          ),
        ),
    );
  }
  if (subagents.length > 0) {
    sections.push(
      label('Subagents'),
      ...subagents
        .filter((s) => s != null && typeof s === 'object')
        .map((s) =>
          taskStripRow(
            s.status,
            clip90(s.goal ?? s.subagent_id ?? 'subagent'),
            s.tool_preview != null && String(s.tool_preview) !== ''
              ? el('span', { class: 'row-side', text: clip90(s.tool_preview) })
              : null,
          ),
        ),
    );
  }
  return el(
    'section',
    { 'data-k': 'task-strip', 'aria-label': 'Activity', style: 'margin-bottom: 0.5rem' },
    el('div', { class: 'group' }, ...sections.flat()),
  );
}
// ── Chat (text input) ─────────────────────────────────────────────────

/**
 * The "thinking" bubble shown while a chat message is in flight for this view's key.
 * Once deltas land it becomes the live streaming bubble (§3.3): its body carries the
 * accumulated text and the shell captures that node through setStreamBodyNode() so delta frames can patch it in
 * place — a full pane rebuild per chunk is what made desktop streaming jank.
 */
export function chatPendingBubble(key) {
  if (state.chat.key !== key || !state.chat.sending) return null;
  const stream = state.chat.stream;
  const live =
    stream != null && typeof stream.text === 'string' && stream.text !== '' ? stream.text : null;
  return el(
    'div',
    {
      class: `bubble pending${live != null ? ' streaming' : ''}`,
      'data-role': 'assistant',
    },
    el('span', { class: 'bubble-role', text: 'assistant' }),
    el('div', { class: 'bubble-body', text: live ?? 'Thinking…' }),
  );
}

/** The inline error note for a failed chat send, tied to the view's key. */
export function chatErrorNote(key) {
  if (state.chat.key !== key || state.chat.error == null) return null;
  return el('div', { class: 'chat-error', text: state.chat.error.message });
}

/**
 * The dead-stream note (§3.4): the connection dropped without a terminal frame, so the
 * reply may still land server-side. An honest note with a link to the session — never
 * an automatic retry (the turn may already be recorded there).
 */
export function chatStreamNote(key) {
  if (state.chat.key !== key || state.chat.note == null) return null;
  return el(
    'div',
    { class: 'chat-lost-note' },
    'Connection lost. The reply may still arrive — ',
    el('a', { href: state.chat.note.href ?? '#/sessions', text: 'open the session.' }),
  );
}

// ── Gateway clarify/approval cards (§4) ───────────────────────────────

/**
 * Normalize one delivered prompt frame ({t:'prompt', id, method, params}) into the card
 * item the view renders. Stream-delivered and D1-restored entries share this shape, so
 * both rehydrate through the same inline cards (§11 D1). The canonical fence keys never
 * ride the wire (§4.3) — nothing here looks for them.
 */
function normalizePromptFrame(frame) {
  const src = frame != null && typeof frame === 'object' ? frame : {};
  const params = src.params != null && typeof src.params === 'object' ? src.params : {};
  const id = typeof src.id === 'string' ? src.id : '';
  if (src.method === 'approval') {
    const choices =
      Array.isArray(params.choices) && params.choices.length > 0
        ? params.choices.map(String)
        : params.smart_denied === true
          ? ['once', 'deny']
          : ['once', 'session', 'always', 'deny'];
    return {
      kind: 'approval',
      id,
      command: params.command != null ? String(params.command) : '',
      description:
        params.description != null
          ? String(params.description)
          : params.command != null
            ? String(params.command)
            : '',
      choices,
      requestId: params.request_id != null ? String(params.request_id) : null,
      sessionId: params.session_id != null ? String(params.session_id) : null,
      busy: false,
      error: null,
    };
  }
  // clarify: a questions list, or a single question riding the frame's own params.
  const list = Array.isArray(params.questions)
    ? params.questions
    : params.question != null
      ? [params]
      : [];
  const questions = list.map((q, index) => ({
    qid: String(q?.qid ?? q?.question_id ?? `q${index}`),
    question:
      q?.question != null
        ? String(q.question)
        : params.question != null
          ? String(params.question)
          : '',
    choices: Array.isArray(q?.choices)
      ? q.choices.map(String)
      : Array.isArray(params.choices)
        ? params.choices.map(String)
        : [],
    multiSelect: Boolean(q?.multi_select ?? params.multi_select),
  }));
  return { kind: 'clarify', id, questions, answers: {}, sel: {}, busy: false, error: null };
}

/** Add one delivered prompt frame as a card (false when the id is already on screen). */
function addPromptCard(frame) {
  const src = frame != null && typeof frame === 'object' ? frame : {};
  const id = typeof src.id === 'string' ? src.id : '';
  if (id === '' || state.prompts.items.some((p) => p.id === id)) return false;
  state.prompts.items.push(normalizePromptFrame(frame));
  state.prompts.note = null; // a new card supersedes a stale cancelled-approval note
  return true;
}

/** Drop one settled/cancelled card by its frame id. */
function dropPromptItem(id) {
  state.prompts.items = state.prompts.items.filter((p) => p.id !== id);
}

/**
 * The stack of prompt cards for a chat surface (§4.5), rendered above the composer.
 * Null when no cards are open for this key — they never leak into another view.
 */
export function promptCards(key, fallbackSessionId) {
  if (state.prompts.key !== key || state.prompts.items.length === 0) return null;
  return el(
    'div',
    { class: 'prompt-stack' },
    ...state.prompts.items.map((item) =>
      item.kind === 'approval' ? approvalCard(item, fallbackSessionId) : clarifyCard(item),
    ),
    state.prompts.note != null
      ? el('div', { class: 'prompt-note', text: state.prompts.note })
      : null,
  );
}

/**
 * One clarify card (§4.5): choice buttons per question — a lone single-select answers at
 * once, multi-select buttons toggle and their answer is the JSON-array-string of the
 * chosen labels — plus a free-text input beside the choices, and, for batches, a
 * Send answers button submitting locks + the frame result in one POST.
 */
function clarifyCard(item) {
  const single = item.questions.length === 1;
  const multiReady = item.questions.every(
    (q) => !q.multiSelect || (item.sel[q.qid] ?? []).length >= 2,
  );
  const showSend = item.questions.length > 1 || item.questions[0]?.multiSelect === true;
  return el(
    'div',
    { class: 'prompt-card', 'data-kind': 'clarify' },
    el('p', {
      class: 'prompt-card-title',
      text:
        item.questions.length > 1
          ? `The agent has ${item.questions.length} questions`
          : 'The agent is asking',
    }),
    ...item.questions.map((q) => clarifyQuestionRow(item, q, single)),
    showSend
      ? el('button', {
          class: 'prompt-send',
          type: 'button',
          text: item.busy ? 'Sending…' : 'Send answers',
          disabled: item.busy || !multiReady || undefined,
          onclick: () => {
            if (item.busy || !multiReady) return;
            void respondClarify(item);
          },
        })
      : null,
    item.error != null ? el('p', { class: 'prompt-error', text: item.error.message }) : null,
  );
}

/** One question's row: choice buttons (toggles when multi-select) + a free-text input. */
function clarifyQuestionRow(item, q, single) {
  const multi = q.multiSelect;
  const chosen = multi ? (item.sel[q.qid] ?? (item.sel[q.qid] = [])) : null;
  return el(
    'div',
    { class: 'prompt-q' },
    q.question !== '' ? el('p', { class: 'prompt-q-text', text: q.question }) : null,
    el(
      'div',
      { class: 'prompt-choices' },
      ...q.choices.map((c) => {
        const on =
          multi && chosen != null ? chosen.includes(c) : !multi && item.answers[q.qid] === c;
        return el('button', {
          class: `prompt-choice${on ? ' on' : ''}`,
          'aria-pressed': multi && chosen != null ? String(chosen.includes(c)) : undefined,
          type: 'button',
          text: c,
          disabled: item.busy || undefined,
          onclick: () => {
            if (item.busy) return;
            if (multi && chosen != null) {
              // Toggle: the answer is the JSON array string of the chosen labels (§4.3).
              const at = chosen.indexOf(c);
              if (at >= 0) chosen.splice(at, 1);
              else chosen.push(c);
              item.answers[q.qid] = chosen.length > 0 ? JSON.stringify(chosen) : '';
              shellRender();
              return;
            }
            item.answers[q.qid] = c;
            if (single)
              void respondClarify(item); // a lone choice answers at once
            else shellRender();
          },
        });
      }),
      multi
        ? null
        : el('input', {
            class: 'prompt-input',
            type: 'text',
            placeholder: 'or type an answer…',
            'aria-label': q.question !== '' ? q.question : 'Answer',
            value: item.answers[q.qid] ?? '',
            disabled: item.busy || undefined,
            oninput: (e) => {
              item.answers[q.qid] = e.target.value;
            },
            onkeydown: (e) => {
              if (e.key === 'Enter' && !e.isComposing && e.target.value.trim() !== '') {
                e.preventDefault();
                item.answers[q.qid] = e.target.value.trim();
                void respondClarify(item);
              }
            },
          }),
    ),
  );
}

/**
 * One approval card (§4.5): the command in a monospace block, one button per choice,
 * and — only when multiple approvals are queued — Deny all / Allow all riding all:true.
 * Renders the courtesy ack once per request_id (§4.3); failures there are the view's to
 * ignore (desktop precedent).
 */
function approvalCard(item, fallbackSessionId) {
  const sid = item.sessionId ?? fallbackSessionId ?? null;
  if (item.requestId != null && sid != null && !state.prompts.acked.has(item.requestId)) {
    state.prompts.acked.add(item.requestId);
    api.promptAck(sid, item.requestId).catch(() => {});
  }
  const batch = state.prompts.items.filter((p) => p.kind === 'approval').length > 1;
  const allowChoice = batch
    ? (item.choices.find((c) => c === 'always') ??
      item.choices.find((c) => c === 'session') ??
      item.choices.find((c) => c !== 'deny') ??
      null)
    : null;
  return el(
    'div',
    { class: 'prompt-card', 'data-kind': 'approval' },
    el('p', { class: 'prompt-card-title', text: 'Approval required' }),
    item.description !== '' ? el('p', { class: 'prompt-desc', text: item.description }) : null,
    item.command !== '' ? el('pre', { class: 'approval-cmd', text: item.command }) : null,
    el(
      'div',
      { class: 'prompt-choices' },
      ...item.choices.map((c) =>
        el('button', {
          class: 'prompt-choice',
          type: 'button',
          text: c,
          disabled: item.busy || undefined,
          onclick: () => void respondApproval(item, c, false),
        }),
      ),
      batch
        ? el('button', {
            class: 'prompt-choice',
            type: 'button',
            text: 'Deny all',
            disabled: item.busy || undefined,
            onclick: () => void respondApproval(item, 'deny', true),
          })
        : null,
      allowChoice != null
        ? el('button', {
            class: 'prompt-choice prompt-choice-allow',
            type: 'button',
            text: 'Allow all',
            disabled: item.busy || undefined,
            onclick: () => void respondApproval(item, allowChoice, true),
          })
        : null,
    ),
    item.error != null ? el('p', { class: 'prompt-error', text: item.error.message }) : null,
  );
}

/**
 * Submit one clarify card's answers (§4.3): locks ride per question for batches, and
 * the frame result settles the whole card in ONE POST. An empty result is the gateway's
 * cancel-all — the desktop sends it the same way. A failed respond keeps the card and
 * shows the typed error (a restored id that 404s lands here, §11 D1).
 */
async function respondClarify(item) {
  if (item.busy) return;
  const out = {};
  for (const [qid, value] of Object.entries(item.answers)) {
    if (value != null && value !== '') out[qid] = value;
  }
  const locks =
    item.questions.length > 1
      ? item.questions
          .filter((q) => out[q.qid] != null)
          .map((q) => ({ question_id: q.qid, answer: out[q.qid] }))
      : [];
  item.busy = true;
  item.error = null;
  shellRender();
  try {
    await api.promptRespond({
      id: item.id,
      ...(locks.length > 0 ? { locks } : {}),
      result: { answers: out, outcome: 'submitted' },
    });
    dropPromptItem(item.id);
    shellRender();
  } catch (err) {
    item.busy = false;
    item.error = normalizeError(err);
    shellRender();
  }
}

/** Submit one approval card's choice; `all` rides all:true for the Deny/Allow-all buttons. */
async function respondApproval(item, choice, all) {
  if (item.busy) return;
  item.busy = true;
  item.error = null;
  shellRender();
  try {
    await api.promptRespond({
      id: item.id,
      result: all ? { choice, all: true } : { choice },
    });
    if (all) state.prompts.items = state.prompts.items.filter((p) => p.kind !== 'approval');
    else dropPromptItem(item.id);
    shellRender();
  } catch (err) {
    item.busy = false;
    item.error = normalizeError(err);
    shellRender();
  }
}

/**
 * D1 (§11): re-read the session's open prompts — once per mount, and (forced) after
 * every done frame. Entries rehydrate through the same inline cards the stream uses;
 * the read is best effort (a 503 gateway or a dead session simply shows no cards —
 * the live stream still delivers new prompts).
 */
export async function restorePrompts(key, sessionId, { force = false } = {}) {
  if (sessionId == null || sessionId === '') return;
  if (!force && state.prompts.restoredFor === sessionId && state.prompts.key === key) return;
  state.prompts.restoredFor = sessionId;
  try {
    const body = await api.chatPrompts(sessionId);
    const entries = Array.isArray(body?.prompts) ? body.prompts : [];
    if (state.prompts.key !== key) return; // navigated away mid-fetch
    let added = false;
    for (const entry of entries) {
      if (entry == null || typeof entry !== 'object') continue;
      const id = typeof entry.id === 'string' ? entry.id : '';
      if (id === '' || state.prompts.items.some((p) => p.id === id)) continue;
      state.prompts.items.push(normalizePromptFrame(entry));
      added = true;
    }
    if (added) shellRender();
  } catch {
    // Restore is best effort: the stream still delivers new prompts either way.
  }
}

/**
 * The composer dock (t3code shape): the mode row (permission picker + run-target toggle) over the
 * input row (field, mic, send). Enter sends; while a message is in flight the controls disable.
 */
export function chatBar({ key, placeholder, onSend }) {
  const sending = state.chat.key === key && state.chat.sending;
  // The hidden native file picker behind the + menu's 'Photo or file' (parity spec §5.13 —
  // the phone's way to attach). It stays mounted for the dock's whole life; the menu's
  // option clicks it programmatically.
  const fileInput = el('input', {
    type: 'file',
    multiple: true,
    style: 'display: none',
    tabindex: '-1',
    'aria-hidden': 'true',
    onchange: (e) => {
      const files = Array.from(e.target?.files ?? []);
      let capped = false;
      for (const f of files) {
        // A phone pick carries its name, not a computer-side path: the chip labels it and
        // the send rides it — the edge refuses a pathless file loudly until the phone's
        // upload bridge lands (the B4 never-silently-drop precedent).
        if (
          !stageAttachment({
            kind: IMAGE_EXT.test(String(f.name ?? '')) ? 'image' : 'file',
            name: String(f.name ?? 'attachment'),
          })
        ) {
          capped = true;
          break;
        }
      }
      // A full tray keeps the menu open so its cap note is visible; a staged pick closes it.
      if (!capped) {
        attachOpen = false;
        linkOpen = false;
      }
      shellRender();
    },
  });
  const input = el('input', {
    class: 'composer-input',
    type: 'text',
    placeholder,
    'aria-label': 'Message',
    disabled: sending || undefined,
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    },
  });
  composerInput = input;
  const button = el('button', {
    class: 'composer-send',
    type: 'button',
    disabled: sending || undefined,
    text: sending ? '…' : 'Send',
    onclick: () => submit(),
  });
  /** Send the field's text (if any) unless a message is already in flight. */
  function submit() {
    const text = input.value.trim();
    if (text === '' || (state.chat.key === key && state.chat.sending)) return;
    onSend(text);
  }
  const mic = el('button', {
    class: `composer-mic${state.voice.listening ? ' listening' : ''}`,
    type: 'button',
    disabled: sending || !hasDictation(window) || undefined,
    'aria-label': state.voice.listening ? 'Listening — tap to stop' : 'Dictate into the message',
    title: hasDictation(window) ? 'Dictate into the message' : 'This browser cannot dictate',
    text: state.voice.listening ? '🎙' : '🎤',
    onclick: () => {
      if (state.voice.listening) {
        dictation.stop();
        state.voice.listening = false;
        shellRender();
        return;
      }
      state.voice.error = null;
      if (!dictation.start()) {
        state.voice.error = 'dictation_unavailable';
        shellRender();
        return;
      }
      state.voice.listening = true;
      shellRender();
    },
  });
  const perm = el(
    'label',
    {
      class: 'composer-perm',
      title: PERMISSION_MODE_OPTIONS.find((p) => p.value === state.permMode)?.hint ?? '',
    },
    el('span', { class: 'composer-perm-label', text: 'Mode' }),
    el(
      'select',
      {
        class: 'composer-perm-select',
        'aria-label': 'Permission mode',
        onchange: (e) => {
          state.permMode = normalizeMode(e.target.value);
          savePermMode(state.permMode);
        },
      },
      ...PERMISSION_MODE_OPTIONS.map((p) =>
        el('option', { value: p.value, text: p.label, selected: p.value === state.permMode }),
      ),
    ),
  );
  const modes = el(
    'div',
    { class: 'composer-mode-row' },
    perm,
    el(
      'div',
      { class: 'composer-modes', role: 'group', 'aria-label': 'Run target' },
      modeButton('desktop', '🖥 Desktop'),
      modeButton('phone', '📱 Phone'),
      // The desktop's voice-conversation toggle rides the same group (agents-console.js
      // voiceToggle :1540): on, every reply is spoken and the mic re-arms itself.
      el('button', {
        class: `mode-btn${voiceMode ? ' active' : ''}`,
        type: 'button',
        'aria-pressed': String(voiceMode),
        title: 'Voice conversation: speak your message, hear the reply, and the mic re-arms',
        text: voiceMode ? '🔊 Voice on' : '🔊 Voice',
        onclick: () => {
          setVoiceMode(!voiceMode);
          shellRender();
        },
      }),
    ),
  );
  // The + attach button (desktop hz-attach-btn :1792): disabled while a message is in
  // flight, like the desktop's. The menu and the tray sit between the mode row and the
  // composer row, the desktop's dock order.
  const attach = el('button', {
    class: 'mode-btn composer-attach',
    type: 'button',
    'aria-label': 'Attach',
    'aria-pressed': String(attachOpen),
    title: 'Attach a photo, file, clipboard image or link',
    disabled: sending || undefined,
    text: '+',
    onclick: () => {
      attachOpen = !attachOpen;
      linkOpen = false;
      attachError = null;
      shellRender();
    },
  });
  return el(
    'div',
    { class: 'composer-dock' },
    modes,
    attachOpen ? attachMenuNode(fileInput) : null,
    attachTrayNode(),
    fileInput,
    el('div', { class: 'composer' }, attach, input, mic, button),
    state.voice.error
      ? el('div', { class: 'chat-error', text: voiceErrorText(state.voice.error) })
      : null,
  );
}

/** Human text for a dictation failure reason. */
function voiceErrorText(reason) {
  switch (reason) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone access was denied — allow it in the browser settings.';
    case 'no-speech':
      return 'No speech heard — try again.';
    case 'audio-capture':
      return 'No microphone found on this device.';
    case 'dictation_unavailable':
      return 'This browser cannot dictate — type the message instead.';
    case 'dictation_start_failed':
      return 'Dictation could not start — try again.';
    default:
      return 'Dictation failed — try again.';
  }
}

/** One run-target toggle button; switching updates state in place (a re-render would drop a half-typed message). */
function modeButton(mode, label) {
  const btn = el('button', {
    class: `mode-btn${state.execMode === mode ? ' active' : ''}`,
    type: 'button',
    'aria-pressed': String(state.execMode === mode),
    text: label,
    onclick: () => {
      if (state.execMode === mode) return;
      state.execMode = mode;
      saveExecMode(mode);
      for (const sibling of btn.parentElement.children) {
        const active = sibling === btn;
        sibling.classList.toggle('active', active);
        sibling.setAttribute('aria-pressed', String(active));
      }
    },
  });
  return btn;
}

/**
 * Send one chat message through the desktop and fold the exchange into the transcript cache.
 * Hermes rides the streaming route (§3.3): NDJSON frames update the pending bubble in
 * place, delivered clarify/approval frames open the inline cards, and a dead stream shows
 * the connection-lost note (§3.4) instead of an error. Any other provider keeps the
 * one-shot agents route (no stream route in v1). A new chat (no sessionId yet) jumps to
 * the session the CLI created once the reply arrives. In phone mode the agent's phone-run
 * snippets are executed on this phone first (see handlePhoneRunBlocks); the feedback
 * round counts against MAX_EXEC_ROUNDS.
 */
export async function sendChat({ key, sessionId, profile, text, provider = 'hermes', round = 0 }) {
  const execMode = state.execMode;
  // A new send clears the previous turn's transient notes (desktop: chat.execNote/speakNote).
  state.execNote = null;
  voiceSpeakNote = null;
  // S2 parity: the staged attachments ride this send and the tray clears like the desktop's
  // (its send empties the tray too — the phone-exec feedback rounds then carry none). A
  // non-hermes provider has no attachments route in v1; the mobile shell only ever sends
  // hermes, so the capture is harmless there.
  const attachments = stagedAttachments.length > 0 ? stagedAttachments : null;
  stagedAttachments = [];
  attachOpen = false;
  linkOpen = false;
  linkDraft = '';
  attachError = null;
  if (provider !== 'hermes') {
    // One-shot path: the agents API answers a single reply, no frames.
    state.chat = { key, sending: true, error: null, stream: null, note: null };
    shellRender();
    let body;
    try {
      body = await api.agentChat({ provider, text, sessionId, execMode });
    } catch (err) {
      endVoiceLoopOnError();
      state.chat = { key, sending: false, error: normalizeError(err), stream: null, note: null };
      shellRender();
      return;
    }
    await foldChatReply({ key, sessionId, profile, text, body, execMode, round, provider });
    return;
  }
  // Streaming path (§3.3): the send carries an AbortController so a route change can
  // cancel it; delta frames patch the live bubble's body node in place.
  const controller = new AbortController();
  const stream = { text: '', controller };
  state.chat = { key, sending: true, error: null, stream, note: null };
  shellRender();
  // The strip re-reads while the turn runs (the desktop's 5 s poll, event-driven here).
  void refreshTaskStrip(key, sessionId);
  let final;
  try {
    final = await api.chatStream(
      { text, profile, sessionId, execMode, attachments },
      { signal: controller.signal, onFrame: (frame) => onStreamFrame(frame, key, stream) },
    );
  } catch (err) {
    // A route change aborted the send: shellRender() already reset the state.
    if (err != null && err.code === 'aborted') return;
    endVoiceLoopOnError();
    state.chat = { key, sending: false, error: normalizeError(err), stream: null, note: null };
    shellRender();
    return;
  }
  const terminal = final != null && typeof final === 'object' ? final.terminal : null;
  if (terminal == null) {
    // Dead stream (§3.4): no terminal frame — an honest note, never an automatic retry.
    const sid = sessionId != null && sessionId !== '' ? sessionId : null;
    // Drop this surface's transcript cache: the reply may still land server-side, so
    // the refetch this render triggers shows whatever has been recorded so far.
    if (state.sessionCache?.key === key) state.sessionCache = null;
    state.chat = {
      key,
      sending: false,
      error: null,
      stream: null,
      note: { href: sid != null ? buildHash('sessions', sid) : buildHash('sessions') },
    };
    shellRender();
    return;
  }
  if (terminal.t === 'error') {
    endVoiceLoopOnError();
    state.chat = {
      key,
      sending: false,
      error: {
        code: String(terminal.code ?? 'internal'),
        message: String(terminal.message ?? 'The agent hit an error.'),
      },
      stream: null,
      note: null,
    };
    shellRender();
    return;
  }
  const body = {
    reply: typeof terminal.reply === 'string' ? terminal.reply : '',
    sessionId: terminal.sessionId ?? null,
  };
  await foldChatReply({ key, sessionId, profile, text, body, execMode, round, provider });
}

/** Fold one settled reply into the transcript cache, then run the phone rounds / jump. */
async function foldChatReply({ key, sessionId, profile, text, body, execMode, round, provider }) {
  const seeded =
    state.sessionCache?.key === key && state.sessionCache?.phase === 'ready'
      ? state.sessionCache.body
      : { session: {} };
  state.sessionCache = {
    key,
    phase: 'ready',
    body: applyChatReply(seeded, {
      userText: text,
      reply: body.reply,
      sessionId: body.sessionId,
    }),
  };
  state.chat = { key: null, sending: false, error: null, stream: null, note: null };
  // A reply that lands while the tab is hidden deserves a phone notification (when enabled).
  if (document.hidden) notifyReply(body.reply);
  // The voice-conversation loop (desktop parity): speak the reply and re-arm the mic.
  if (voiceMode && typeof body.reply === 'string' && body.reply.trim() !== '') {
    loopVoiceReply(body.reply);
  }
  // D1 (§11): after every done frame on an existing session, re-read its open prompts.
  // (A new chat's jump lands on the session detail, whose mount restores instead.)
  if (sessionId != null && sessionId !== '') void restorePrompts(key, sessionId, { force: true });
  // S2 parity: the turn may have moved the todo list or stopped a process — re-read the strip.
  void refreshTaskStrip(key, sessionId || body.sessionId || null, { force: true });
  // Phone mode: run the agent's snippets here and send the results back to the agent.
  if (execMode === 'phone' && round < MAX_EXEC_ROUNDS) {
    await handlePhoneRunBlocks({
      key,
      sessionId: body.sessionId || sessionId || null,
      profile,
      reply: body.reply,
      round,
      provider,
    });
  }
  if (sessionId == null && body.sessionId != null && body.sessionId !== '') {
    // The CLI stored the new conversation: open it so the server-side transcript takes over.
    window.location.hash = buildHash('sessions', body.sessionId);
    return; // the hashchange listener renders the session detail
  }
  shellRender();
}

/**
 * One frame of a live stream (§3.3): deltas patch the pending bubble in place; prompt
 * frames open the inline cards; cancels drop them (§4.4). Terminal frames are handled by
 * sendChat when chatStream resolves — this only relays the live ones. A stale send (a
 * route change already reset state.chat) ignores everything.
 */
function onStreamFrame(frame, key, stream) {
  if (state.chat.stream !== stream || state.chat.key !== key) return;
  const t = frame != null && typeof frame === 'object' ? frame.t : '';
  if (t === 'delta') {
    stream.text += typeof frame.text === 'string' ? frame.text : '';
    if (streamBodyNode != null && streamBodyNode.isConnected === true) {
      streamBodyNode.textContent = stream.text;
    }
    return;
  }
  if (t === 'prompt') {
    if (addPromptCard(frame)) shellRender();
    return;
  }
  if (t === 'prompt_cancel') {
    // §4.4: the gateway cancelled one prompt — drop exactly that card.
    const id = typeof frame.id === 'string' ? frame.id : '';
    const before = state.prompts.items.length;
    state.prompts.items = state.prompts.items.filter((p) => p.id !== id);
    if (state.prompts.items.length !== before) shellRender();
    return;
  }
  if (t === 'approvals_cancelled') {
    // §4.4: queued approvals were cancelled — drop their cards and say so honestly
    // (cancelled, not refused). The ids may be frame ids or approval request ids.
    const ids = new Set(
      (Array.isArray(frame.request_ids) ? frame.request_ids : []).map((x) => String(x)),
    );
    const before = state.prompts.items.length;
    state.prompts.items = state.prompts.items.filter(
      (p) =>
        !(
          p.kind === 'approval' &&
          (ids.has(p.id) || (p.requestId != null && ids.has(p.requestId)))
        ),
    );
    if (state.prompts.items.length !== before) {
      state.prompts.note = 'The approval was cancelled (not refused).';
      shellRender();
    }
  }
}

/** The most automatic execution rounds per user message — a loop guard for a chatty agent. */
const MAX_EXEC_ROUNDS = 2;

/**
 * Phones a short excerpt of the agent's reply (only when the tab is hidden and the toggle is on).
 */
function notifyReply(reply) {
  const text = typeof reply === 'string' ? reply.trim() : '';
  if (text === '') return;
  notifier.notify('Hermes', truncate(text, 160), { tag: 'hermes-reply' });
}

/**
 * Supervised-mode gate: in Supervised the user approves each snippet before it runs on this
 * phone; every other mode runs it straight. The approval is an inline modal overlay, not
 * window.confirm — WKWebView does not reliably show native dialogs — and it resolves true on
 * "Run", false on Cancel, a backdrop click, or Escape.
 */
export function approveRun(code) {
  if (!execNeedsApproval(state.permMode)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let overlay;
    const finish = (ok) => {
      overlay?.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(ok);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    };
    overlay = el(
      'div',
      { class: 'exec-approve-overlay' },
      el(
        'div',
        {
          class: 'exec-approve-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': 'Run this code on your phone?',
        },
        el('h2', { text: 'Run this code on your phone?' }),
        el('pre', { class: 'exec-approve-code', text: truncate(String(code ?? ''), 600) }),
        el(
          'div',
          { class: 'exec-approve-actions' },
          el('button', {
            class: 'filter-chip',
            type: 'button',
            text: 'Cancel',
            onclick: () => finish(false),
          }),
          el('button', {
            class: 'filter-chip exec-approve-run',
            type: 'button',
            text: 'Run',
            onclick: () => finish(true),
          }),
        ),
      ),
    );
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) finish(false);
    });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
  });
}

/**
 * The phone side of a phone-mode reply: run each phone-run snippet in the on-device sandbox,
 * show a progress note while running, then send the results back to the agent as one follow-up
 * message (the round counter bounds the automatic follow-ups).
 */
async function handlePhoneRunBlocks({
  key,
  sessionId,
  profile,
  reply,
  round,
  provider = 'hermes',
}) {
  const blocks = extractPhoneRunBlocks(reply);
  if (blocks.length === 0) return;
  state.execNote = {
    key,
    text: `Running ${blocks.length} snippet${blocks.length === 1 ? '' : 's'} on this phone…`,
  };
  shellRender();
  const results = [];
  for (const block of blocks) {
    if (!(await approveRun(block.code))) continue; // declined: the snippet simply does not run
    results.push({ ...(await runPhoneSandbox(block.code)), code: block.code });
  }
  state.execNote = null;
  const feedback = formatExecFeedback(results);
  if (feedback === '') return;
  await sendChat({ key, sessionId, profile, text: feedback, round: round + 1, provider });
}

/** The transient note shown while the phone runs the agent's snippets. */
export function execNote() {
  if (state.execNote == null) return null;
  return el('div', { class: 'chat-exec-note', text: state.execNote.text });
}

/** Load the profile list once for the chat picker; failures degrade to "no picker" (CLI default). */
export async function loadChatProfiles() {
  if (state.profilesCache?.phase === 'ready') return state.profilesCache.data;
  if (state.profilesCache?.phase === 'loading') return [];
  state.profilesCache = { phase: 'loading' };
  try {
    const body = await api.profiles();
    state.profilesCache = { phase: 'ready', data: body.profiles ?? [] };
  } catch {
    state.profilesCache = { phase: 'error' };
  }
  return state.profilesCache.phase === 'ready' ? state.profilesCache.data : [];
}

/**
 * The new-chat screen (#/chat): pick the profile to talk to, type the first message. Until the
 * CLI replies with a session id the exchange lives only in the local cache.
 */
export async function render(param) {
  const key = 'chat:new';
  // The app is the Hermes agent's interface, so the composer targets Hermes directly — no
  // provider detection gates the chat (a slow /api/agents/providers call must not hang it).
  const activeLabel = 'Hermes Agent';
  const profiles = await loadChatProfiles();
  const cache =
    state.sessionCache?.key === key && state.sessionCache?.phase === 'ready'
      ? state.sessionCache.body
      : null;
  const messages = Array.isArray(cache?.messages) ? cache.messages : [];
  const head = el(
    'div',
    { class: 'detail-head' },
    backButton('#/sessions'),
    el('h2', { class: 'detail-title', text: `New chat — ${activeLabel}` }),
  );
  const picker =
    profiles.length > 1
      ? el(
          'div',
          { class: 'chat-profile-picker' },
          el('label', { class: 'chat-profile-label', text: 'Profile' }),
          el(
            'select',
            {
              class: 'chat-profile-select',
              'aria-label': 'Profile',
              onchange: (e) => {
                state.newChatProfile = e.target.value || null;
              },
            },
            el('option', {
              value: '',
              text: 'CLI default',
              selected: state.newChatProfile == null,
            }),
            ...profiles.map((p) =>
              el('option', {
                value: p.name,
                // The desktop marks the current profile with '◆ ' (mainColumn :3364).
                text: `${p.current ? '◆ ' : ''}${p.name}`,
                selected: p.name === state.newChatProfile,
              }),
            ),
          ),
        )
      : null;
  const bubbles = messages.map((m) =>
    el(
      'div',
      { class: 'bubble', 'data-role': m.role ?? 'assistant' },
      el('span', { class: 'bubble-role', text: m.role ?? 'message' }),
      el('div', { class: 'bubble-body', text: m.text ?? '' }),
      m.role !== 'user' && String(m.text ?? '').trim() !== ''
        ? el('button', {
            class: 'bubble-speak',
            type: 'button',
            'aria-label': 'Read aloud',
            title: 'Read aloud',
            text: '🔊',
            onclick: () =>
              // The desktop caps one read-aloud at SPEAK_LIMIT (agents-console.js bubble()).
              speakText(String(m.text ?? '').slice(0, SPEAK_LIMIT), {
                synth: window.speechSynthesis,
              }),
          })
        : null,
    ),
  );
  return el(
    'div',
    { class: 'chat-page' },
    head,
    picker,
    el(
      'div',
      { class: 'thread' },
      ...bubbles,
      chatPendingBubble(key),
      messages.length === 0
        ? emptyBlock(
            'Say hello',
            'Your first message starts the session — it appears in the sidebar once the agent replies.',
          )
        : null,
    ),
    promptCards(key, null),
    chatStreamNote(key),
    chatErrorNote(key),
    execNote(),
    chatSpeakNote(),
    chatBar({
      key,
      placeholder: 'Message the agent…',
      onSend: (text) =>
        sendChat({
          key,
          sessionId: null,
          profile: state.newChatProfile,
          text,
          provider: state.activeProvider,
        }),
    }),
  );
}
