// Model page (#/model): the desktop Model page — showcase/panel/panel.js's modelPage()
// (hermesGroup + profilesGroup) — touch-adapted over the desktop's LAN API: the
// 'Hermes agent' card (head line, the Profile and Model selects, the 'why' status line)
// and the Profiles list (one tappable row per profile carrying the desktop card's
// badges as chips and its meta words).
//
// Desktop parity map (V6):
//   hermesGroup   → the card. The head wording, the select options and wording ("The
//                   CLI's active profile", "The profile's default", the '(current)'
//                   mark) and the why line are verbatim from panel.js. The desktop's
//                   'In use' light becomes a status dot + word (THEME.md: never colour
//                   alone).
//   profilesGroup → the list. The desktop's roster cards carry Description/Soul/Rename/
//                   Delete actions; those are gateway-bridge writes with no LAN route,
//                   so the phone's row action is the pick — one tap points the chat at
//                   the profile (the same POST the desktop's Profile select makes).
//   envKeysGroup  → not rendered: the provider keys ride the gateway WebSocket bridge
//                   and no LAN route serves key material (lan.mjs keeps env/config
//                   content off the wire) — reported in the V6 report.
//
// THE ONE CLEARLY-MARKED LAN ADAPTER (toRosterRow below): the desktop's roster comes
// from ONE gateway call (is_default, gateway_running, has_env, skill_count,
// display_name, description, provider, distribution name/version). The LAN API
// exposes instead the CLI's `profile list` table (name/current/model/gateway/alias/
// distribution — the model column is truncated to 26 chars by the CLI) plus one
// `profile show` detail per profile (the full model, the skills count, .env).
// toRosterRow bridges the two shapes; its per-profile detail fetches (allSettled — a
// failed detail only drops that row's .env/skills words) are the N+1 cost of the
// missing bulk roster route (reported). Derivations, all deliberate: the built-in
// profile is the one named 'default' (its id is fixed; only its display name is
// renameable), so the name stands in for is_default; and the detail's Model arrives
// as the CLI printed it — 'Model: X (provider)' — so the trailing marker is split
// back off and 'custom' renders as the row's custom flag. display_name/description
// have no LAN source at all: the row title is the CLI's Profile column (already
// 'display (id)' when a display name is set) and the desktop's description line is
// not rendered (reported).

import { createApi } from '../lib/api.js';
import { el, emptyBlock, errorBlock, group, loadingBlock } from '../lib/ui.js';

const api = createApi();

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
 * The desktop head line's small text (panel.js hermesGroup), verbatim in structure:
 * the not-installed hint, the ready 'v<version> · <N> models' line, or the catalog's
 * note. `status` is the /api/status body (its hermes presence), `catalog` the
 * /api/model/catalog body — either may be null when its read degraded.
 */
export function headSummary(status, catalog) {
  const found = status?.hermes?.found === true;
  if (!found) return 'Not installed on this computer.';
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  if (catalog?.status === 'ready' && models.length > 0) {
    const version = status?.hermes?.version ?? null;
    return [version ? `v${version}` : null, `${models.length} models`].filter(Boolean).join(' · ');
  }
  return catalog?.note ?? 'No models reported.';
}

/**
 * The desktop's 'why' status line, verbatim (panel.js hermesGroup): who the chat runs
 * through right now. Null when there is no backend to describe (the desktop shows
 * nothing then).
 */
export function whyLine(backend) {
  if (backend == null) return null;
  return `The chat runs through Hermes${backend.model ? ` on ${backend.model}` : ''}${
    backend.profile ? ` as the ${backend.profile} profile` : ''
  } now${backend.auto ? " — the default: this app is that agent's interface" : ''}.`;
}

/** The profile select's option text: the CLI's current pick is marked '(current)'. */
export function profileOptionText(p) {
  return p?.current ? `${p.name} (current)` : String(p?.name ?? '');
}

/** The model select's option text (the desktop's `m.name ?? m.id`). */
export function modelOptionText(m) {
  return String(m?.name ?? m?.id ?? '');
}

/**
 * ── The one clearly-marked LAN adapter (see the header note) ─────────────────
 * Bridges a `profile list` row and its optional `profile show` detail into the shape
 * the desktop's roster cards read. Everything derived is documented at the top;
 * `marker` is the CLI's trailing ' (provider)' on the detail's Model — 'custom' is
 * the custom flag, any other marker rides the desktop's provider word slot.
 */
export function toRosterRow(listRow, detail) {
  const name = String(listRow?.name ?? '');
  let model = detail?.model ?? listRow?.model ?? null;
  model = model != null && String(model) !== '' ? String(model) : null;
  let marker = null;
  const m = model != null ? /\s\(([^()]+)\)$/.exec(model) : null;
  if (m != null) {
    marker = m[1];
    const base = model.slice(0, m.index).trim();
    model = base !== '' ? base : null;
  }
  return {
    name,
    isDefault: listRow?.is_default === true || (listRow?.is_default == null && name === 'default'),
    gatewayRunning: String(detail?.gateway ?? listRow?.gateway ?? '').toLowerCase() === 'running',
    hasEnv: detail?.dotEnv === true,
    alias: detail?.alias ?? listRow?.alias ?? null,
    model,
    marker,
    custom: marker === 'custom',
    skillCount: Number.isFinite(detail?.skills) ? detail.skills : null,
    distribution: listRow?.distribution ?? null,
  };
}

/**
 * The row's meta words in the desktop profCard's order, limited to what the LAN data
 * carries: gateway running · .env · alias · model · the CLI's model marker · 'N
 * skills' · distribution. The desktop's 'auto' description badge, its separate
 * provider word and its name@version pair have no LAN source (reported).
 */
export function profileWords(row) {
  return [
    row.gatewayRunning ? 'gateway running' : null,
    row.hasEnv ? '.env' : null,
    row.alias ? 'alias' : null,
    row.model ?? null,
    row.marker ?? null,
    row.skillCount != null ? `${row.skillCount} skill${row.skillCount === 1 ? '' : 's'}` : null,
    row.distribution ?? null,
  ].filter(Boolean);
}

/**
 * The desktop's 'In use' light (led.on, aria-label 'In use', data-tip 'The chat runs
 * through Hermes'): the phone's status dot + word — THEME.md: never colour alone —
 * with the tip riding as the title.
 */
function inUseMarker() {
  return el(
    'span',
    { class: 'row-side' },
    el(
      'span',
      {
        role: 'img',
        'aria-label': 'In use',
        title: 'The chat runs through Hermes',
        style: 'display: inline-flex; align-items: center',
      },
      el('span', { class: 'status-dot', 'data-state': 'ok', 'aria-hidden': 'true' }),
      'In use',
    ),
  );
}

/**
 * One labelled select row of the Hermes card — the desktop's .setting anatomy (label +
 * small hint + control) in the phone's row, with the inline error slot the settings
 * writes use (settings.js): a failed write shows the server's message under the
 * control and re-enables it; the page stays alive. `onPick` throws on failure.
 */
function selectRow(labelText, hint, ariaLabel, dataK, options, onPick) {
  const slot = el('div', { class: 'chat-error', style: 'margin: 0.25rem 0 0', hidden: true });
  const select = el(
    'select',
    {
      class: 'chat-profile-select',
      'aria-label': ariaLabel,
      'data-k': dataK,
      onchange: async (e) => {
        select.disabled = true;
        slot.hidden = true;
        try {
          await onPick(e.target.value);
        } catch (err) {
          slot.hidden = false;
          slot.textContent = err?.message ?? 'The change failed. Try again.';
          select.disabled = false;
        }
      },
    },
    ...options,
  );
  return el(
    'div',
    { class: 'row' },
    el(
      'span',
      { class: 'row-main', style: 'display: grid; gap: 0.375rem' },
      el('span', { class: 'chat-profile-label', text: labelText }),
      el('small', { text: hint }),
      select,
      slot,
    ),
  );
}

/**
 * One profile row: the desktop card's title + badges-as-chips + meta words in the
 * phone's row anatomy. The whole row is the pick button (the desktop card's gateway
 * actions have no LAN route — see the header); the 'default' chip stands in for the
 * desktop's default badge and 'current' for its 'answers the chat' badge (the short
 * house word, the why line states the full sentence).
 */
function profileRowEl(row, answering, onPick) {
  const words = profileWords(row);
  return el(
    'button',
    {
      class: 'row',
      type: 'button',
      'data-k': `model-profile-${row.name}`,
      title: `Point the chat at ${row.name}`,
      onclick: () => onPick(row.name),
    },
    el(
      'span',
      { class: 'row-main' },
      el('span', { class: 'row-title', text: row.name }),
      words.length ? el('span', { class: 'row-meta', text: words.join(' · ') }) : null,
    ),
    el(
      'span',
      { class: 'row-side' },
      row.isDefault ? el('span', { class: 'chip', 'data-tone': 'accent', text: 'default' }) : null,
      answering ? el('span', { class: 'chip', 'data-tone': 'accent', text: 'current' }) : null,
    ),
  );
}

/**
 * Render the Model page. `param` is whatever the router passes; the page has no
 * sub-routes and ignores it. The status read is the canary (it answers whenever the
 * LAN server is up — a missing hermes CLI is a 200 { found: false }), so only an
 * unreachable desktop sinks the page; every other read degrades on its own, like the
 * desktop's groups. Writes re-render into the same root, so the selects and the why
 * line always reflect the new backend afterwards.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  /** Re-render this page in place: the error retry, and the refresh after a write. */
  const refresh = async () => {
    try {
      const status = await api.status();
      let profilesErr = null;
      const [backend, catalog, profilesBody] = await Promise.all([
        api.backend().catch(() => null),
        api.modelCatalog().catch(() => null),
        api.profiles().catch((err) => {
          profilesErr = err;
          return null;
        }),
      ]);
      const found = status?.hermes?.found === true;
      const models = Array.isArray(catalog?.models) ? catalog.models : [];
      const ready = found && catalog?.status === 'ready' && models.length > 0;
      const profiles = (Array.isArray(profilesBody?.profiles) ? profilesBody.profiles : []).filter(
        (p) => p && typeof p.name === 'string' && p.name,
      );
      // One `profile show` detail per profile — allSettled so a failed detail only
      // drops that row's .env/skills words (the N+1 cost, reported above).
      const settled = await Promise.allSettled(profiles.map((p) => api.profile(p.name)));
      const rows = profiles.map((p, i) =>
        toRosterRow(
          p,
          settled[i].status === 'fulfilled' ? (settled[i].value?.profile ?? null) : null,
        ),
      );
      // The desktop's hermesProfileName(): the backend's pick, else the CLI's current.
      const answering = backend?.profile ?? profiles.find((p) => p.current)?.name ?? null;
      root.replaceChildren(
        sectionTitle('Hermes agent'),
        el(
          'div',
          { class: 'group' },
          el(
            'div',
            { class: 'row' },
            el(
              'span',
              { class: 'row-main' },
              el('span', { class: 'row-title', text: 'Hermes Agent' }),
              el('span', { class: 'row-meta', text: headSummary(status, catalog) }),
            ),
            backend != null ? inUseMarker() : null,
          ),
          found
            ? selectRow(
                'Profile',
                'Which Hermes profile answers the chat.',
                'Hermes profile',
                'model-hermesprofile',
                [
                  el('option', {
                    value: '',
                    text: "The CLI's active profile",
                    selected: !backend?.profile,
                  }),
                  ...profiles.map((p) =>
                    el('option', {
                      value: p.name,
                      text: profileOptionText(p),
                      selected: backend?.profile === p.name,
                    }),
                  ),
                ],
                pickProfile,
              )
            : null,
          ready
            ? selectRow(
                'Model',
                'The model the chat runs on inside that profile.',
                'Hermes model',
                'model-hermesmodel',
                [
                  el('option', {
                    value: '',
                    text: "The profile's default",
                    selected: !backend?.model,
                  }),
                  ...models.map((m) =>
                    el('option', {
                      value: m.id,
                      text: modelOptionText(m),
                      selected: backend?.model === m.id,
                    }),
                  ),
                ],
                pickModel,
              )
            : null,
          whyLine(backend) != null
            ? el('p', {
                class: 'view-note',
                role: 'status',
                style: 'margin: 0; padding: 0.625rem 0.875rem',
                text: whyLine(backend),
              })
            : null,
        ),
        sectionTitle('Profiles', rows.length),
        profilesErr != null && found
          ? errorBlock(profilesErr, refresh)
          : rows.length
            ? group(...rows.map((row) => profileRowEl(row, row.name === answering, pickProfileRow)))
            : emptyBlock('No profiles', 'Hermes profiles created on the desktop will appear here.'),
      );
    } catch (err) {
      root.replaceChildren(errorBlock(err, refresh));
    }
  };
  /** Point the chat at a profile ('' = the CLI's active one) and re-render; throws. */
  const pickProfile = async (value) => {
    await api.setBackendProfile(value || null);
    await refresh();
  };
  /** Point the chat at a model (null = the profile's default) and re-render; throws. */
  const pickModel = async (value) => {
    await api.setBackendModel(value || null);
    await refresh();
  };
  /** A profile-row tap: the same write the select makes; failure swaps in the retry panel. */
  const pickProfileRow = async (name) => {
    try {
      await pickProfile(name);
    } catch (err) {
      root.replaceChildren(errorBlock(err, refresh));
    }
  };
  void refresh();
  return root;
}
