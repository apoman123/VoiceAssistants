// Model page: the desktop chat's effective backend (provider, profile, model), the model
// catalog Hermes's cache offers, and the profile list. Tapping a model or a profile points the
// desktop chat at it from its next turn on; the view re-renders in place after each write.

import { createApi } from '../lib/api.js';
import { el, emptyBlock, errorBlock, group, kvRow, loadingBlock } from '../lib/ui.js';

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
 * Render the Model page. `param` is whatever the router passes (e.g. a filter); it may be
 * undefined. The root node is built up front so every write handler and the error retry can
 * swap it for a fresh render in place.
 * @param {string|undefined} param
 * @returns {Promise<HTMLElement>} a DOM node for the router to mount
 */
export async function render(param) {
  const root = el('div', {}, loadingBlock());
  /** Re-render this page in place, replacing the mounted root node. */
  const refresh = () => render(param).then((fresh) => root.replaceWith(fresh));

  try {
    const [backend, catalog, profilesBody] = await Promise.all([
      api.backend(),
      api.modelCatalog(),
      api.profiles(),
    ]);
    const models = Array.isArray(catalog?.models) ? catalog.models : [];
    const profiles = Array.isArray(profilesBody?.profiles) ? profilesBody.profiles : [];

    // ── Current backend ────────────────────────────────────────────────
    const summary =
      backend == null
        ? emptyBlock(
            'No backend detected',
            'Hermes is not installed on this desktop, so the chat has no backend to switch yet.',
          )
        : el(
            'div',
            { class: 'group', style: 'padding: 0.875rem' },
            el(
              'dl',
              { class: 'kv' },
              ...[
                kvRow('Provider', backend.provider),
                kvRow('Profile', backend.profile),
                kvRow('Model', backend.model),
                kvRow('Auto', backend.auto == null ? null : backend.auto ? 'yes' : 'no'),
              ].flat(),
            ),
          );

    // ── Model catalog ──────────────────────────────────────────────────
    // One tap = set the desktop chat's model, then re-render so the summary and the
    // 'current' chip reflect the new backend.
    const pickModel = async (id) => {
      try {
        await api.setBackendModel(id);
        await refresh();
      } catch (err) {
        root.replaceChildren(errorBlock(err, refresh));
      }
    };
    const modelRows = models.map((m) =>
      el(
        'button',
        { class: 'row', type: 'button', onclick: () => pickModel(m.id) },
        el(
          'span',
          { class: 'row-main' },
          el('span', { class: 'row-title', text: m.name ?? m.id }),
          m.name ? el('span', { class: 'row-meta', text: m.id }) : null,
        ),
        backend?.model === m.id
          ? el(
              'span',
              { class: 'row-side' },
              el('span', { class: 'chip', 'data-tone': 'accent', text: 'current' }),
            )
          : null,
      ),
    );
    const modelSection =
      catalog?.status === 'ready' && models.length > 0
        ? group(...modelRows)
        : emptyBlock(
            'No models to pick',
            catalog?.note ??
              'Run hermes model once on the desktop so its catalog is fetched, then refresh.',
          );

    // ── Profiles ───────────────────────────────────────────────────────
    // One tap = point the desktop chat at this profile, then re-render.
    const pickProfile = async (name) => {
      try {
        await api.setBackendProfile(name);
        await refresh();
      } catch (err) {
        root.replaceChildren(errorBlock(err, refresh));
      }
    };
    const profileRows = profiles.map((p) => {
      const label = p.alias ?? p.name;
      return el(
        'button',
        { class: 'row', type: 'button', onclick: () => pickProfile(p.name) },
        el(
          'span',
          { class: 'row-main' },
          el('span', { class: 'row-title', text: label }),
          el('span', {
            class: 'row-meta',
            text: [p.name !== label ? p.name : null, p.model].filter(Boolean).join(' · '),
          }),
        ),
        backend?.profile === p.name
          ? el(
              'span',
              { class: 'row-side' },
              el('span', { class: 'chip', 'data-tone': 'accent', text: 'current' }),
            )
          : null,
      );
    });
    const profileSection = profiles.length
      ? group(...profileRows)
      : emptyBlock('No profiles', 'Hermes profiles created on the desktop will appear here.');

    root.replaceChildren(
      sectionTitle('Backend'),
      summary,
      sectionTitle('Models', models.length),
      modelSection,
      sectionTitle('Profiles', profiles.length),
      profileSection,
    );
    return root;
  } catch (err) {
    root.replaceChildren(errorBlock(err, refresh));
    return root;
  }
}
