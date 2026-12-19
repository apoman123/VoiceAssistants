# Mobile web UI

The phone half of the Hermes console: a touch-native, dependency-free web app — plain ES
modules, no framework, no build step. The same files run in two shells:

1. **A phone browser over your LAN.** The desktop sidecar's LAN server serves this folder at
   the `/m` route (`http://<desktop-lan-ip>:8742/m/`); the phone pairs with the token the
   desktop pane shows once. Nothing to install.
2. **The Tauri 2 mobile app** (`showcase/mobile-tauri/`). Its `tauri.conf.json` points
   `frontendDist` at this directory, so the Android `.apk` and the iOS `.ipa` are this exact
   UI in a native shell. Both are built by GitHub Actions — see [Mobile builds](#mobile-builds).

## What it does

- **Sessions** — every Hermes profile's sessions merged newest-first; profile chips narrow
  the list; open a transcript to read it, rename it or delete it.
- **Chat** — a Hermes-style composer under every open session, plus a `#/chat` view with a
  profile picker for a fresh conversation. Replies are one-shot; the message rides the
  desktop's stdin transport, never argv. The composer's mode row carries the **permission-mode
  picker** (Supervised / Auto / Full, persisted per tab) and the run-target toggle (🖥 Desktop /
  📱 Phone); the input row carries a **mic** (dictation via the browser's Web Speech APIs) and
  the send button. Every assistant bubble has a **🔊 read-aloud** button.
- **Notifications** — the header toggle asks the browser for notification permission once; a
  reply that lands while the tab is hidden then phones the device (`lib/notify.js`).
- **Phone execution** — in phone mode the app parses the agent's `phone-run` blocks
  (`lib/phoneexec.js`), runs each snippet in a sandboxed Worker (no DOM, fetch disabled, hard
  timeout) and sends the results back; it also polls the desktop's exec queue for jobs the
  desktop pane enqueued. In Supervised mode every snippet waits for an inline approval dialog
  first; a declined queued job is reported back as cancelled so the queue moves on.
- **Cron / Status** — scheduled jobs and their runs, and the desktop's link health.

## Navigation

The bottom tab bar is **Sessions / Profiles / Cron / Status / More**. Sessions (the merged
list) is the default landing view; the **More** hub groups the desktop-parity views — Home,
Memory, Model, Abilities, Settings, What's new. Chat, session/profile/cron details and the
native app's Connect screen are hash routes rendered by `app.js`.

## Pairing (token handoff)

1. Desktop panel → **Allow phone connection**. The pane shows the pairing token once and the
   address: `http://<desktop-lan-ip>:8742/m/`.
2. Open that address on the phone with the token as a URL fragment:
   `http://<desktop-lan-ip>:8742/m/#token=<paste>`. `absorbTokenFromUrl()` in `app.js` moves
   it into `sessionStorage` (`hermes.mobile.token`) and rewrites the URL — fragments are never
   sent to the server.
3. Every `/api/*` call then carries it as a `Bearer` header. Loopback clients are exempt; the
   Tauri app's first run instead lands on the Connect screen (`#/connect`), where the desktop
   address and token are entered once.

## Layout

| File               | Role                                                                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.html`       | Shell: header, status pill, notify toggle, bottom tab bar, `#app-main`                                                                             |
| `app.js`           | Hash router + rendering for the core views (Sessions, Chat, Profiles, Cron, Status, Connect), token absorb, exec claim loop, voice + notify wiring |
| `views/`           | The More-hub views as modules: `home`, `memory`, `model`, `abilities`, `settings`, `whatsnew`, `more`, plus `_template.js` for new views           |
| `lib/api.js`       | Fetch wrapper (Bearer header, typed errors) + the `chat()` and exec-relay calls                                                                    |
| `lib/state.js`     | Hash routing, session filtering/sorting, the pure `applyChatReply` reducer — no DOM, unit-testable                                                 |
| `lib/ui.js`        | Shared DOM helpers (`el`, `group`, `kvRow`, state/error/empty/loading blocks)                                                                      |
| `lib/format.js`    | Time/size/label formatting                                                                                                                         |
| `lib/voice.js`     | Dictation (Web Speech Recognition) and read-aloud (speechSynthesis) wrappers, injectable for tests                                                 |
| `lib/notify.js`    | Notification wrapper with the enable flag persisted in storage                                                                                     |
| `lib/perm.js`      | The permission-mode vocabulary mirrored from the sidecar (`permission.mjs`) + the run gate                                                         |
| `lib/phoneexec.js` | `phone-run` block parser, feedback formatter, sandboxed Worker runner                                                                              |
| `styles.css`       | Tokens from the desktop theme; tab bar, composer dock, bubbles, dialogs                                                                            |
| `tests/`           | `node --test` suites (state, api, format, phoneexec, perm, voice, notify, providers) — CI runs them                                                |

## Tests

```bash
cd showcase/mobileweb
npm test    # node --test tests/*.test.js — no dependencies to install
```

Formatting is Prettier with the repo-root `.prettierrc.json` (2-space indent, single quotes,
semicolons, 100 columns).

## Mobile builds

- `showcase/mobile-tauri/` — the Tauri 2 mobile app; `frontendDist` points at this directory,
  so a change here also rebuilds the apps.
- `.github/workflows/mobile-android.yml` — debug-signed `hermes-mobile.apk` (toolchain CI).
- `.github/workflows/mobile-ios.yml` — unsigned `hermes-mobile.ipa` on a macOS runner; the CI
  patches the regenerated Info.plist with the LAN/ATS keys (`.github/scripts/patch-ios-plist.sh`).
- `.github/workflows/mobile-release.yml` — on a `v*` tag or a manual **Run workflow**: builds
  both, attaches `hermes-mobile.apk`, `hermes-mobile.ipa` and a generated `hermes-source.json`
  (filled from the `sidestore/hermes-source.json` template) to a GitHub release.

Installing: sideload the debug-signed `.apk` on Android; on iOS, sideload the unsigned `.ipa`
with **SideStore**, which re-signs it with your free Apple ID (7-day expiry — keep auto-refresh
on). Full steps and the source JSON details: [../../sidestore/README.md](../../sidestore/README.md).

### Inside the native shells

The Tauri app runs this same UI in a webview, with a few differences from the browser shell:

- **CORS**: the app loads its bundled copy of this folder from the webview origin
  (`tauri.localhost`), then fetches the desktop's `http://<desktop-ip>:8742/api/...` —
  cross-origin, and every call carries an `Authorization` header, which forces a CORS
  preflight. The LAN server answers the preflight and allows any origin on `/api/*`
  replies; the pairing token remains the real gate, so `*` exposes nothing to a page
  without it. The browser shell at `/m` is same-origin and unaffected.
- **Pairing survives restarts**: inside the app the desktop URL + token are kept in
  `localStorage`, which persists across app kills and relaunches — the Connect screen
  appears only on first run. The browser shell keeps `sessionStorage` on purpose: closing
  the tab on a shared computer still clears the pairing.
- **Web Speech**: dictation (`SpeechRecognition`) is generally unavailable in the Android
  and iOS webviews, so the mic button stays disabled via the existing capability gate
  (`hasDictation` in `app.js`). Read-aloud (`speechSynthesis`) works in the iOS webview
  but not in Android's.
- **Notifications**: the web Notification API is unavailable in both native webviews, so
  the header toggle degrades gracefully — `lib/notify.js` reports unsupported, the
  permission request resolves `denied`, and the toggle simply stays off (no crash, no prompt).
- **Device testing (Android)**: the universal debug APK bundles all four ABIs with debug
  symbols (~470 MB). Prefer a per-ABI build for a real phone — most are arm64:
  `cargo tauri android build --apk --debug --target aarch64-linux-android`.
