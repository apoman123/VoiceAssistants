// Abilities page: a read-only look at what the Hermes agent can reach — its installed
// Skills, its Connections (MCP server connections + hosted app connectors) and its scheduled
// Routines (cron jobs). Everything comes from the provider-scoped agent API for 'hermes';
// a failed fetch (e.g. Hermes not installed) surfaces as an error block with a retry.
//
// Profile scoping mirrors the desktop Abilities page: the chat's picked profile
// (api.backend() -> { profile }) when there is one, else the CLI's active profile. The
// agent API only accepts ?profile= on the mcps/connectors routes, so skills and routines
// read the CLI's active profile; the note under the heading says which profile is in view.

import { createApi } from '../lib/api.js';
import { el, emptyBlock, errorBlock, group, loadingBlock } from '../lib/ui.js';

const api = createApi();

/** The one provider id this page reads; the app is the Hermes agent's interface. */
const PROVIDER = 'hermes';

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
 * The root node is built up front so the error retry can swap it for a fresh render in place.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  /** Re-render this page in place, replacing the mounted root node. */
  const refresh = () => render(param).then((fresh) => root.replaceWith(fresh));

  try {
    // The backend read is informational (it names the picked profile in the note and pins the
    // mcps/connectors query), so a failure there must not sink the page; the four agent
    // reads are the real content.
    const [backend, skillsBody, cronBody, mcpsBody, connectorsBody] = await Promise.all([
      api.backend().catch(() => null),
      api.agentSkills(PROVIDER),
      api.agentCron(PROVIDER),
      api.agentMcps(PROVIDER, { profile: backend?.profile }),
      api.agentConnectors(PROVIDER, { profile: backend?.profile }),
    ]);
    const skills = Array.isArray(skillsBody?.skills) ? skillsBody.skills : [];
    const jobs = Array.isArray(cronBody?.cron?.jobs) ? cronBody.cron.jobs : [];
    const mcps = Array.isArray(mcpsBody?.mcps) ? mcpsBody.mcps : [];
    const connectors = Array.isArray(connectorsBody?.connectors) ? connectorsBody.connectors : [];

    const profileNote = backend?.profile
      ? `Viewing the ${backend.profile} profile.`
      : "Showing the CLI's active profile.";

    // ── Skills ─────────────────────────────────────────────────────────
    // Each row: the skill name, then its category/source/trust/status words — the same
    // fields the desktop Skills tab shows (the CLI's table carries no description).
    const skillRows = skills.map((s) =>
      el(
        'div',
        { class: 'row' },
        el(
          'span',
          { class: 'row-main' },
          el('span', { class: 'row-title', text: s.name ?? '(unnamed)' }),
          el('span', {
            class: 'row-meta',
            text: [s.category, s.source, s.trust, s.status].filter(Boolean).join(' · '),
          }),
        ),
      ),
    );
    const skillsSection = skills.length
      ? group(...skillRows)
      : emptyBlock('No skills', 'Skills installed in Hermes for this profile will appear here.');

    // ── Connections: MCP servers ───────────────────────────────────────
    // Each row: name, transport, and (when the CLI reports it) the tool count and status.
    const mcpRows = mcps.map((m) =>
      el(
        'div',
        { class: 'row' },
        el(
          'span',
          { class: 'row-main' },
          el('span', { class: 'row-title', text: m.name ?? '(unnamed)' }),
          el('span', {
            class: 'row-meta',
            text: [m.transport, m.tools ? `${m.tools} tools` : null, m.status]
              .filter(Boolean)
              .join(' · '),
          }),
        ),
        m.status
          ? el(
              'span',
              { class: 'row-side' },
              el('span', {
                class: 'chip',
                'data-tone': /error|failed/i.test(String(m.status)) ? 'red' : 'green',
                text: String(m.status),
              }),
            )
          : null,
      ),
    );
    const mcpSection = mcps.length
      ? group(...mcpRows)
      : emptyBlock(
          'No MCP servers',
          'MCP servers configured for this profile in Hermes will appear here.',
        );

    // ── Connections: Connectors ────────────────────────────────────────
    // Each row: name plus its connected state ('connected' / 'not connected').
    const connectorRows = connectors.map((c) =>
      el(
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
      ),
    );
    const connectorSection = connectors.length
      ? group(...connectorRows)
      : emptyBlock('No connectors', 'Hosted app connectors linked in Hermes will appear here.');

    // ── Routines (cron jobs) ───────────────────────────────────────────
    // Each row: the job name (or id), then schedule/state/next-run — the same meta words
    // the desktop Routines tab shows — plus a state chip on the right (green when running).
    const jobRows = jobs.map((j) => {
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
    });
    const routinesSection = jobs.length
      ? group(...jobRows)
      : emptyBlock(
          'No routines',
          'No scheduled jobs in this profile — ask the agent to schedule one.',
        );

    root.replaceChildren(
      el('p', {
        class: 'view-note',
        text: `What the agent can reach on this desktop — read-only. ${profileNote}`,
      }),
      sectionTitle('Skills', skills.length),
      skillsSection,
      sectionTitle('Connections', mcps.length + connectors.length),
      el('p', { class: 'view-note', text: `MCP servers — ${mcps.length}` }),
      mcpSection,
      el('p', { class: 'view-note', text: `Connectors — ${connectors.length}` }),
      connectorSection,
      sectionTitle('Routines', jobs.length),
      routinesSection,
    );
    return root;
  } catch (err) {
    root.replaceChildren(errorBlock(err, refresh));
    return root;
  }
}
