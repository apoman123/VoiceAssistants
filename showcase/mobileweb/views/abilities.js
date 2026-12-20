// Abilities page: what the Hermes agent can reach on this desktop — Skills (enable + lock
// toggles), Connections (MCP servers with enable / Test / remove, plus read-only hosted app
// connectors) and Routines (cron jobs). Writes ride the LAN write routes (spec §2.4, §6.3)
// with the optimistic-flip + rollback + refetch discipline of §6.2: there is no gateway
// broadcast for these changes, so the refetch after a write is the truth.
//
// Profile scoping mirrors the desktop Abilities page: the chat's picked profile
// (api.backend() -> { profile }) when there is one, else the CLI's active profile. The
// agent API only accepts ?profile= on the mcps/connectors routes, so skills and routines
// read the CLI's active profile — and the skill writes pin no profile either, matching
// their read; the MCP writes carry the same pin the MCP reads use.

import { createApi } from '../lib/api.js';
import {
  abilitiesReducer,
  confirmReducer,
  createAbilitiesState,
  createConfirmState,
  normalizeFormError,
} from '../lib/cronform.js';
import { el, emptyBlock, errorBlock, group, loadingBlock } from '../lib/ui.js';

const api = createApi();

/** The one provider id this page reads; the app is the Hermes agent's interface. */
const PROVIDER = 'hermes';

/**
 * The desktop's lock copy, verbatim (hermes-gateway.mjs skillsSetLockedRest): locking
 * stops the autonomous passes from editing the skill; the user's own edits stay allowed.
 */
const SKILL_LOCK_HINT = 'Stops the agent from editing this skill — you still can.';

/**
 * View-held state, module-level so toggles survive the page's repaints: the two
 * abilitiesReducer lists (skills, MCP servers), the shared two-step confirm state (MCP
 * delete), per-row probe results, the inline outcome note and the profile pin the MCP
 * writes carry. `locks` remembers lock writes the CLI's ruled table cannot report (the
 * read carries a Status word, never a locked boolean), so a successful lock survives the
 * refetch that follows it.
 */
let ui = null;

function createUI() {
  return {
    skills: createAbilitiesState([]),
    mcps: createAbilitiesState([]),
    confirm: createConfirmState(),
    probes: {}, // name -> { phase: 'testing' | 'done' | 'error', probe?, error? }
    locks: new Map(), // name -> boolean (survives refetches; the read cannot report it)
    note: null, // { text, tone } inline outcome line
    removing: null, // the MCP server name whose delete is in flight
    profilePin: undefined, // backend()?.profile — the pin the MCP reads/writes share
    profileNote: "Showing the CLI's active profile.",
    connectors: [],
    jobs: [],
    root: null, // the mounted root node, so repaint() can rebuild it in place
  };
}

/** Row identity: the name (skills/MCP rows carry no cron-style ids). */
export function rowKeyOf(row) {
  return String(row?.id ?? row?.name ?? '');
}

/**
 * Normalize a CLI skill row for the reducer: the ruled table carries a Status word
 * ('enabled'/'disabled'), never booleans — derive `enabled` from the word and take
 * `locked` from this page's memory of lock writes (the read cannot report it).
 */
export function normalizeSkillRow(s, locks) {
  const row = s != null && typeof s === 'object' ? { ...s } : { name: '(unnamed)' };
  const status = String(row.status ?? '').toLowerCase();
  if (typeof row.enabled !== 'boolean') {
    row.enabled = status === '' ? true : !status.includes('disabl');
  }
  const name = String(row.name ?? '');
  if (typeof row.locked !== 'boolean') row.locked = locks.get(name) === true;
  return row;
}

/** Normalize a CLI MCP row: '✓ enabled' reads on; a disabled/✗ status reads off. */
export function normalizeMcpRow(m) {
  const row = m != null && typeof m === 'object' ? { ...m } : { name: '(unnamed)' };
  if (typeof row.enabled !== 'boolean') {
    const status = String(row.status ?? '').toLowerCase();
    row.enabled = !(status.includes('disabl') || status.includes('✗'));
  }
  return row;
}

/**
 * The MCP row's tools word (V6 desktop alignment). The desktop's roster carries a tools
 * ARRAY (panel.js mcpSection: `${tools.length} tools`, 'all tools' when empty); the LAN
 * route carries the CLI table's cell — a count, 'all' or 'read-only' — so each shape
 * gets its desktop word.
 */
export function mcpToolsWord(tools) {
  if (tools == null || tools === '') return null;
  if (Array.isArray(tools)) return tools.length > 0 ? `${tools.length} tools` : 'all tools';
  const text = String(tools);
  if (text === 'all') return 'all tools';
  if (/^\d+$/.test(text)) return `${text} tools`;
  return text; // 'read-only' and any other cell pass through as-is
}

/**
 * The Connections tab's connector summary, in the desktop's wording (panel.js:
 * 'Apps — X connected of Y'). The phone keeps listing every connector with its state —
 * a superset of the desktop's connected-only list, kept from the parity batch.
 */
export function connectorsSummary(connectors) {
  const connected = connectors.filter((c) => c?.connected).length;
  return `Apps — ${connected} connected of ${connectors.length}`;
}

/**
 * The Routines section's summary line, in the desktop's wording (panel.js
 * hermesRoutinesGroup: 'N jobs · M active', counting the 'active'/'running' states
 * exactly as it does).
 */
export function routinesSummary(jobs) {
  const active = jobs.filter((j) => j?.state === 'active' || j?.state === 'running').length;
  return `${jobs.length} job${jobs.length === 1 ? '' : 's'} · ${active} active`;
}

/**
 * Touch adaptation (V6): the ≥44px target token applied inline to the row action
 * buttons. .ability-btn's base floor is 32px and styles.css belongs to the theme
 * owner (THEME.md rule 6: report, don't improvise), while the app's views already set
 * min-height inline on controls and THEME.md rule 1 allows layout inline styles. The
 * .switch-toggle track stays at its documented 44×26 (THEME.md §3) — reported.
 */
const TOUCH_BUTTON_STYLE =
  'min-height: var(--touch-target); display: inline-flex; align-items: center; justify-content: center';

/** A section heading with an optional count pill, matching the app's list views. */
function sectionTitle(text, count) {
  return el(
    'div',
    { class: 'view-heading' },
    el(
      'span',
      { class: 'view-heading-left' },
      el('h2', { text }),
      count != null ? el('span', { class: 'count-pill', text: String(count) }) : null,
    ),
  );
}

/**
 * Render the Abilities page. `param` is whatever the router passes; it may be undefined.
 * Every render refetches (the refetch is the truth); interactions between renders flip
 * rows optimistically through the reducers and repaint the mounted root in place.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  if (ui == null) ui = createUI();
  const state = ui;
  const root = el('div', {}, loadingBlock());
  state.root = root;
  /** Re-render this page in place, replacing the mounted root node. */
  const refresh = () => render(param).then((fresh) => root.replaceWith(fresh));

  try {
    // The backend read is informational (it names the picked profile and pins the
    // mcps/connectors query), so a failure there must not sink the page. It also feeds
    // the MCP writes' profile pin, so it resolves before they are constructed — chained
    // off one promise, never read from its own initializer.
    const backendP = api.backend().catch(() => null);
    const [backend, skillsBody, cronBody, mcpsBody, connectorsBody] = await Promise.all([
      backendP,
      api.agentSkills(PROVIDER),
      api.agentCron(PROVIDER),
      backendP.then((b) => api.agentMcps(PROVIDER, { profile: b?.profile })),
      backendP.then((b) => api.agentConnectors(PROVIDER, { profile: b?.profile })),
    ]);
    state.profilePin = backend?.profile ?? undefined;
    state.profileNote = backend?.profile
      ? `Viewing the ${backend.profile} profile.`
      : "Showing the CLI's active profile.";
    state.connectors = Array.isArray(connectorsBody?.connectors) ? connectorsBody.connectors : [];
    state.jobs = Array.isArray(cronBody?.cron?.jobs) ? cronBody.cron.jobs : [];
    // A fresh read resets the transient row state; the lock memory survives (§6.2: the
    // refetch is the truth for everything the read CAN report).
    state.probes = {};
    state.note = null;
    state.removing = null;
    state.confirm = createConfirmState();
    state.skills = abilitiesReducer(state.skills, {
      type: 'rows',
      rows: (Array.isArray(skillsBody?.skills) ? skillsBody.skills : []).map((s) =>
        normalizeSkillRow(s, state.locks),
      ),
    });
    state.mcps = abilitiesReducer(state.mcps, {
      type: 'rows',
      rows: (Array.isArray(mcpsBody?.mcps) ? mcpsBody.mcps : []).map(normalizeMcpRow),
    });
    root.replaceChildren(...buildPage());
    return root;
  } catch (err) {
    root.replaceChildren(errorBlock(err, refresh));
    return root;
  }
}

/** Rebuild the mounted root from the current state (no refetch) — the toggle repaint. */
function repaint() {
  const root = ui?.root ?? null;
  if (root == null || root.isConnected !== true) return;
  root.replaceChildren(...buildPage());
}

/** The page body: the profile note, the outcome note, then the three sections. */
function buildPage() {
  const skills = ui.skills.rows;
  const mcps = ui.mcps.rows;
  const connectors = ui.connectors;
  const jobs = ui.jobs;
  return [
    el('p', { class: 'view-note', text: ui.profileNote }),
    ui.note != null
      ? el('div', {
          class: 'ability-note',
          'data-tone': ui.note.tone ?? 'info',
          text: ui.note.text,
        })
      : null,
    sectionTitle('Skills', skills.length),
    skills.length
      ? group(...skills.map(skillRowEl))
      : emptyBlock('No skills', 'Skills installed in Hermes for this profile will appear here.'),
    sectionTitle('Connections', mcps.length + connectors.length),
    el('p', { class: 'view-note', text: `MCP servers — ${mcps.length}` }),
    mcps.length
      ? group(...mcps.map(mcpRowEl))
      : emptyBlock(
          'No MCP servers',
          'MCP servers configured for this profile in Hermes will appear here.',
        ),
    el('p', { class: 'view-note', text: connectorsSummary(connectors) }),
    connectors.length
      ? group(...connectors.map(connectorRowEl))
      : emptyBlock('No connectors', 'Hosted app connectors linked in Hermes will appear here.'),
    sectionTitle('Routines', jobs.length),
    jobs.length
      ? el('p', { class: 'view-note', role: 'status', text: routinesSummary(jobs) })
      : null,
    jobs.length
      ? group(...jobs.map(jobRowEl))
      : emptyBlock(
          'No routines',
          'No scheduled jobs in this profile — ask the agent to schedule one.',
        ),
  ];
}

/** One skill row: name + meta, the enable switch and the lock button, hint + error lines. */
function skillRowEl(row) {
  const key = rowKeyOf(row);
  const flight = ui.skills.inFlight[key];
  const err = ui.skills.errors[key];
  const on = row.enabled === true;
  const locked = row.locked === true;
  return el(
    'div',
    { class: 'ability-row' },
    el(
      'div',
      { class: 'row' },
      el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'row-title', text: row.name ?? '(unnamed)' }),
        el('span', {
          class: 'row-meta',
          text: [row.category, row.source, row.trust].filter(Boolean).join(' · '),
        }),
      ),
      el(
        'span',
        { class: 'row-side ability-side' },
        el('button', {
          class: `switch-toggle${on ? ' on' : ''}`,
          type: 'button',
          role: 'switch',
          'aria-checked': String(on),
          'aria-label': `Enable ${row.name ?? 'skill'}`,
          title: on ? 'Enabled — tap to disable' : 'Disabled — tap to enable',
          disabled: flight != null || undefined,
          onclick: () => void toggleRow('skills', key, 'enabled'),
        }),
        el('button', {
          class: 'ability-btn',
          type: 'button',
          style: TOUCH_BUTTON_STYLE,
          text: locked ? 'Unlock' : 'Lock',
          title: SKILL_LOCK_HINT,
          disabled: flight != null || undefined,
          onclick: () => void toggleRow('skills', key, 'locked'),
        }),
      ),
    ),
    locked ? el('p', { class: 'ability-hint', text: SKILL_LOCK_HINT }) : null,
    err != null ? abilityErrorLine(key, err) : null,
  );
}

/**
 * One optimistic toggle (§6.2/§6.3): flip the row, fire the write with the flipped
 * value, then either keep it + refetch the list (the refetch is the truth) or roll the
 * row back and surface the typed error. A lock 404 means "stale row — refetch".
 */
async function toggleRow(kind, key, field) {
  const state = ui;
  const slot = kind === 'skills' ? 'skills' : 'mcps';
  const list = state[slot];
  const at = list.rows.findIndex((r) => rowKeyOf(r) === key);
  if (at < 0 || list.inFlight[key] != null) return;
  const next = !list.rows[at][field];
  state[slot] = abilitiesReducer(list, { type: 'toggle', id: key, field });
  if (state[slot].inFlight[key] == null) return; // the reducer refused (busy row)
  repaint();
  try {
    if (kind === 'skills') {
      // Skill writes pin no profile — matching the skills read (the CLI's active profile).
      if (field === 'locked') await api.skillSetLocked(key, next);
      else await api.skillSetEnabled(key, next);
    } else {
      await api.mcpSetEnabled(key, next, { profile: state.profilePin });
    }
    if (ui !== state) return;
    state[slot] = abilitiesReducer(state[slot], { type: 'toggled', id: key });
    if (kind === 'skills' && field === 'locked') state.locks.set(key, next);
    if (kind === 'skills') await refetchSkills();
    else await refetchMcps();
  } catch (err) {
    if (ui !== state) return;
    const status = err != null && typeof err === 'object' ? err.status : undefined;
    const code = err != null && typeof err === 'object' ? String(err.code ?? '') : '';
    state[slot] = abilitiesReducer(state[slot], { type: 'toggleFailed', id: key, error: err });
    if (
      kind === 'skills' &&
      field === 'locked' &&
      (status === 404 || code === 'http_404' || code.includes('not_found'))
    ) {
      await refetchSkills(); // §6.2: a 404 on lock means "stale row — refetch"
      return;
    }
    repaint();
  }
}

/** Refetch the skills list after a write and swap it in (the refetch is the truth). */
async function refetchSkills() {
  try {
    const body = await api.agentSkills(PROVIDER);
    ui.skills = abilitiesReducer(ui.skills, {
      type: 'rows',
      rows: (Array.isArray(body?.skills) ? body.skills : []).map((s) =>
        normalizeSkillRow(s, ui.locks),
      ),
    });
  } catch {
    // The list read failed: keep the current rows; the next render refetches.
  }
  repaint();
}

/** Refetch the MCP list after a write and swap it in (the refetch is the truth). */
async function refetchMcps() {
  try {
    const body = await api.agentMcps(PROVIDER, { profile: ui.profilePin });
    ui.mcps = abilitiesReducer(ui.mcps, {
      type: 'rows',
      rows: (Array.isArray(body?.mcps) ? body.mcps : []).map(normalizeMcpRow),
    });
  } catch {
    // The list read failed: keep the current rows; the next render refetches.
  }
  repaint();
}

/** One MCP row: name + meta, the enable switch, Test and Remove, probe/confirm/error lines. */
function mcpRowEl(row) {
  const key = rowKeyOf(row);
  const flight = ui.mcps.inFlight[key];
  const err = ui.mcps.errors[key];
  const on = row.enabled === true;
  const probe = ui.probes[key] ?? null;
  const asking =
    ui.confirm.mode === 'asking' && ui.confirm.asking != null && ui.confirm.asking.id === key;
  return el(
    'div',
    { class: 'ability-row' },
    el(
      'div',
      { class: 'row' },
      el(
        'span',
        { class: 'row-main' },
        el('span', { class: 'row-title', text: row.name ?? '(unnamed)' }),
        el('span', {
          class: 'row-meta',
          text: [row.transport, mcpToolsWord(row.tools)].filter(Boolean).join(' · '),
        }),
      ),
      el(
        'span',
        { class: 'row-side ability-side' },
        el('button', {
          class: `switch-toggle${on ? ' on' : ''}`,
          type: 'button',
          role: 'switch',
          'aria-checked': String(on),
          'aria-label': `Enable ${row.name ?? 'server'}`,
          title: on ? 'Enabled — tap to disable' : 'Disabled — tap to enable',
          disabled: flight != null || undefined,
          onclick: () => void toggleRow('mcps', key, 'enabled'),
        }),
        el('button', {
          class: 'ability-btn',
          type: 'button',
          style: TOUCH_BUTTON_STYLE,
          text: probe != null && probe.phase === 'testing' ? 'Testing…' : 'Test',
          disabled: flight != null || (probe != null && probe.phase === 'testing') || undefined,
          onclick: () => void testMcp(key),
        }),
        el('button', {
          class: 'ability-btn ability-btn-danger',
          type: 'button',
          style: TOUCH_BUTTON_STYLE,
          text: 'Remove',
          disabled: flight != null || ui.removing != null || undefined,
          onclick: () => askMcpRemove(key),
        }),
      ),
    ),
    probeLineEl(probe),
    asking ? mcpConfirmEl(key) : null,
    err != null ? abilityErrorLine(key, err) : null,
  );
}

/** Probe one MCP server (§6.2 rule 5): one probe at a time per row. */
async function testMcp(name) {
  if (name === '' || ui.probes[name]?.phase === 'testing') return;
  ui.probes = { ...ui.probes, [name]: { phase: 'testing' } };
  repaint();
  try {
    const body = await api.mcpTest(name, { profile: ui.profilePin });
    ui.probes = { ...ui.probes, [name]: { phase: 'done', probe: body?.probe ?? null } };
  } catch (err) {
    ui.probes = { ...ui.probes, [name]: { phase: 'error', error: normalizeFormError(err) } };
  }
  repaint();
}

/** The probe's inline verdict line under the row (§6.2: a failed probe is a 200 RESULT). */
function probeLineEl(probe) {
  if (probe == null) return null;
  if (probe.phase === 'testing') {
    return el('p', { class: 'probe-line', text: 'Testing the connection…' });
  }
  if (probe.phase === 'error') {
    return el('p', { class: 'probe-line probe-bad', text: probe.error.message });
  }
  const p = probe.probe ?? {};
  if (p.ok === true) {
    const tools = Array.isArray(p.tools) ? p.tools.length : 0;
    const extra = [
      typeof p.prompts === 'number' ? `${p.prompts} prompts` : null,
      typeof p.resources === 'number' ? `${p.resources} resources` : null,
    ].filter(Boolean);
    return el('p', {
      class: 'probe-line probe-ok',
      text: `Connected — ${tools} tool${tools === 1 ? '' : 's'}${
        extra.length > 0 ? ` · ${extra.join(' · ')}` : ''
      }`,
    });
  }
  // The verdict is data, shown as such — never an error state.
  return el('p', {
    class: 'probe-line probe-bad',
    text:
      p.error != null && String(p.error) !== '' ? String(p.error) : 'The server did not connect.',
  });
}

/** Ask the two-step confirm for one MCP server's delete — the confirm names the server. */
function askMcpRemove(name) {
  if (name === '' || ui.removing != null) return;
  ui.confirm = confirmReducer(ui.confirm, { type: 'ask', kind: 'mcp', id: name, label: name });
  ui.note = null;
  repaint();
}

/** The inline delete confirm: names the server, says the configuration goes away for good. */
function mcpConfirmEl(name) {
  return el(
    'div',
    { class: 'cron-confirm ability-confirm', role: 'alert' },
    el('p', {
      class: 'cron-confirm-text',
      text: `Remove "${name}"? This deletes the server's configuration on the desktop.`,
    }),
    el(
      'div',
      { class: 'cron-confirm-buttons' },
      el('button', {
        class: 'ability-btn ability-btn-danger',
        type: 'button',
        style: TOUCH_BUTTON_STYLE,
        text: ui.removing === name ? 'Removing…' : 'Remove',
        disabled: ui.removing != null || undefined,
        onclick: () => void confirmMcpRemove(),
      }),
      el('button', {
        class: 'ability-btn',
        type: 'button',
        style: TOUCH_BUTTON_STYLE,
        text: 'Cancel',
        disabled: ui.removing != null || undefined,
        onclick: () => {
          ui.confirm = confirmReducer(ui.confirm, { type: 'cancel' });
          repaint();
        },
      }),
    ),
  );
}

/** The confirm's second tap: remove the named server (confirm:true), then refetch. */
async function confirmMcpRemove() {
  const asking = ui.confirm.asking;
  if (asking == null || ui.removing != null) return;
  const name = asking.id;
  ui.confirm = confirmReducer(ui.confirm, { type: 'confirm' });
  ui.removing = name;
  ui.note = null;
  repaint();
  try {
    await api.mcpRemove(name, { confirm: true, profile: ui.profilePin });
    ui.confirm = confirmReducer(ui.confirm, { type: 'settle' });
    ui.removing = null;
    ui.note = { text: `Removed "${name}".`, tone: 'ok' };
    await refetchMcps();
  } catch (err) {
    ui.confirm = confirmReducer(ui.confirm, { type: 'settle' });
    ui.removing = null;
    const status = err != null && typeof err === 'object' ? err.status : undefined;
    const code = err != null && typeof err === 'object' ? String(err.code ?? '') : '';
    if (status === 404 || code === 'http_404' || code.includes('not_found')) {
      // Already gone on the desktop: the refetch shows the truth.
      ui.note = { text: `"${name}" is already gone — the list refreshed.`, tone: 'warn' };
      await refetchMcps();
      return;
    }
    ui.note = { text: normalizeFormError(err).message, tone: 'error' };
    repaint();
  }
}

/** One row's failed-write note with its Dismiss button (§6.2: the typed error on the row). */
function abilityErrorLine(key, err) {
  return el(
    'div',
    { class: 'ability-error' },
    el('span', { text: err.message ?? String(err.code ?? 'The write failed.') }),
    el('button', {
      class: 'ability-btn',
      type: 'button',
      style: TOUCH_BUTTON_STYLE,
      text: 'Dismiss',
      onclick: () => dismissAbilityError(key),
    }),
  );
}

/** Drop one row's error note (both lists share the key space; the reducer no-ops). */
function dismissAbilityError(key) {
  ui.skills = abilitiesReducer(ui.skills, { type: 'dismissError', id: key });
  ui.mcps = abilitiesReducer(ui.mcps, { type: 'dismissError', id: key });
  repaint();
}

/** One connector row (read-only): name plus its connected state. */
function connectorRowEl(c) {
  return el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: c.name ?? '(unnamed)' }),
    ),
    el(
      'span',
      { class: 'row-side' },
      el('span', {
        class: 'status-dot',
        'data-state': c.connected ? 'ok' : 'error',
        'aria-label': c.connected ? 'connected' : 'not connected',
      }),
      el('span', { text: c.connected ? 'connected' : 'not connected' }),
    ),
  );
}

/** One routine row (read-only): the job name (or id), schedule/state/next-run + state chip. */
function jobRowEl(j) {
  const state = j.state != null ? String(j.state) : null;
  return el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: j.name ?? j.id ?? '(job)' }),
      el('span', {
        class: 'row-meta',
        text: [j.schedule, state, j.nextRun].filter(Boolean).join(' · '),
      }),
    ),
    state
      ? el(
          'span',
          { class: 'row-side' },
          el('span', {
            class: 'chip',
            'data-tone': /active|running/i.test(state) ? 'green' : null,
            text: state,
          }),
        )
      : null,
  );
}
