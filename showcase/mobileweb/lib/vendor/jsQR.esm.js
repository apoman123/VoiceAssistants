// ESM adapter for the vendored jsQR UMD dist (jsQR.js, Apache-2.0 — see LICENSE and
// README.md in this directory).
//
// The dist is a webpack UMD bundle: evaluated as an ES module it assigns the decoder to
// `self`, but Node has no `self` (and a module's top-level `this` is undefined), which
// would throw "Cannot set properties of undefined". Provide `self` when missing before
// the dynamic import — top-level await keeps the import ordered after the guard — then
// re-export what the dist registered. In a browser `self` already exists and the guard
// is a no-op.
globalThis.self ??= globalThis;
await import('./jsQR.js');
export default globalThis.self.jsQR;
