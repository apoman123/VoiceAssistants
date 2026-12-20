// Shared view helpers, mirrored verbatim from app.js so the modules under
// views/ can build DOM without importing app.js itself. Keep these in sync
// with app.js until the router is reconciled to use this file.

/** Builds an element from a tag, props (class, text, click handlers, attributes) and children. */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(
      typeof child === 'string' || typeof child === 'number'
        ? document.createTextNode(String(child))
        : child,
    );
  }
  return node;
}

/** The shared state panel (loading/error/empty) with an optional action button. */
export function stateBlock(kind, title, message, actionLabel = null, onAction = null) {
  return el(
    'div',
    { class: 'state', 'data-kind': kind },
    kind === 'loading' ? el('div', { class: 'spinner', 'aria-hidden': 'true' }) : null,
    el('div', { class: 'state-title', text: title }),
    message ? el('div', { class: 'state-message', text: message }) : null,
    actionLabel && onAction
      ? el('button', {
          class: 'state-action',
          type: 'button',
          onclick: onAction,
          text: actionLabel,
        })
      : null,
  );
}

/** Error panel for a failed fetch; 401s read as "pairing required". */
export function errorBlock(err, retry) {
  const code = err?.code ?? 'unknown';
  const pairing = code === 'unauthorized' || err?.status === 401;
  return stateBlock(
    'error',
    pairing ? 'Pairing required' : 'Something went wrong',
    pairing
      ? 'This page needs a pairing token from the desktop app. The Hermes pane on your desktop shows it: turn on Allow phone connection, then copy the token from there.'
      : code === 'network'
        ? 'Could not reach the desktop server. Check that you are on the same network, then try again.'
        : (err?.message ?? 'Unknown error.'),
    retry ? 'Try again' : null,
    retry ?? undefined,
  );
}

/** Empty-state panel. */
export function emptyBlock(title, message) {
  return stateBlock('empty', title, message);
}

/** Loading panel with a spinner. */
export function loadingBlock(label = 'Loading…') {
  return stateBlock('loading', label);
}

/** A grouped list container (the rounded card rows sit in). */
export function group(...rows) {
  return el('div', { class: 'group' }, ...rows);
}

/** A dt/dd pair for key-value lists; null when the value is empty. */
export function kvRow(label, value) {
  if (value == null || value === '') return null;
  return [el('dt', { text: label }), el('dd', { text: String(value) })];
}

/** Whether an error means the pairing token is missing or was rejected. */
export function isUnauthorized(err) {
  return err != null && (err.code === 'unauthorized' || err.status === 401);
}

/** The ‹ back link every detail view shows. */
export function backButton(href) {
  return el('a', { class: 'back-btn', href, 'aria-label': 'Back', text: '‹' });
}
