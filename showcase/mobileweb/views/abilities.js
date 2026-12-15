// Abilities page: read-only look at what the Hermes agent can reach — its MCP server
// connections and the hosted app connectors. Both lists come from the provider-scoped agent
// API for 'hermes'; a failed fetch (e.g. Hermes not installed) surfaces as an error block.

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
    const [mcpsBody, connectorsBody] = await Promise.all([
      api.agentMcps(PROVIDER),
      api.agentConnectors(PROVIDER),
    ]);
    const mcps = Array.isArray(mcpsBody?.mcps) ? mcpsBody.mcps : [];
    const connectors = Array.isArray(connectorsBody?.connectors) ? connectorsBody.connectors : [];

    // ── MCP servers ────────────────────────────────────────────────────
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

    // ── Connectors ─────────────────────────────────────────────────────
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

    root.replaceChildren(
      el('p', {
        class: 'view-note',
        text: 'What the agent can reach on this desktop — read-only.',
      }),
      sectionTitle('MCP servers', mcps.length),
      mcpSection,
      sectionTitle('Connectors', connectors.length),
      connectorSection,
    );
    return root;
  } catch (err) {
    root.replaceChildren(errorBlock(err, refresh));
    return root;
  }
}