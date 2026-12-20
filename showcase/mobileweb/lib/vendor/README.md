# Vendored third-party code

## jsQR 1.4.0 — `jsQR.js` + `LICENSE`

- Upstream: https://github.com/cozmo/jsQR — npm package `jsqr@1.4.0`, file
  `dist/jsQR.js` copied byte-for-byte (obtained with `npm pack jsqr` in a scratch
  directory; this repo has no bundler and `frontendDist` is served as-is).
- License: Apache-2.0 — the upstream `LICENSE` is preserved next to the dist.
  The dist itself carries no inline license header, so this README is the
  provenance record.
- Why the adapter: the dist is a webpack UMD bundle. Evaluated as an ES module in
  Node it throws (no `self`; a module's top-level `this` is undefined).
  `jsQR.esm.js` is the small addition this repo makes: it provides `self` when
  missing, dynamically imports the dist and re-exports the decoder.
- `lib/qscan.js` imports the adapter. The decoder is only ever _called_ on the
  no-`BarcodeDetector` fallback path (iOS WKWebView, older Android webviews);
  Android Chromium takes the native `BarcodeDetector` path instead.
- Do not edit `jsQR.js` — it is excluded from Prettier by the repo-root
  `.prettierignore` and by the sidecar's `.prettierignore` (the cwd
  `npm run format:check` runs from), so it stays byte-identical to upstream.
  To update the vendor: repeat the `npm pack` + copy, and re-run the
  round-trip test in `tests/qscan.test.js` (its QR fixture must still decode).
