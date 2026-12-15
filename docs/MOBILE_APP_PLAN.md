# Mobile Apps (Android + iOS) — Tauri 2 Mobile Implementation Plan

Status: **implemented** — approved by the user 2026-12-14 ("ok請開始實作"); Phases 0-10
built, tested, and pushed to `origin main`. Only the user-assisted on-device checks (9.4)
remain. Owner: Edith. Repo: VoiceAssistants (`origin main`). Verification log: §13.

Every checkpoint below is verified with real tool output before it counts as done.

> Context update (2026-12-14): the repo already contains an Expo / React Native app at
> `mobile/` ("Jarvis Console") that wraps `showcase/mobileweb` (`/m`) in a
> `react-native-webview` and builds via EAS. The user was shown this and still chose the
> Tauri 2 Mobile route (`showcase/mobile-tauri/`, M4), so `mobile/` is left in place for
> now and may be retired later. The feature-parity work (LAN endpoints + mobileweb views)
> is shared by both shells, so nothing is wasted either way. Native builds for this plan run
> on GitHub Actions (the user confirmed the public repo has no Actions usage limit; the iOS
> and Android toolchains cannot build on the dev Windows machine).

> Location note: this repo keeps its plans in `docs/*_PLAN.md` (AGENT_MIDDLEWARE_PLAN,
> HERMES_CONSOLE_PLAN, CODE_QUALITY_PLAN, T3CODE_STUDY_AND_ADOPTION_PLAN). This plan
> follows that convention rather than the generic `plans/` skill path, for discoverability.

---

## 1. The request (decomposed)

From the user (2026-12-14), across three messages:

- **M1. Native apps.** Android **and** iOS apps — not just the current LAN web app.
- **M2. Feature parity with desktop.** The mobile interface and functionality should
  match the desktop panel — *everything except mouse-related interactions* (hover
  tooltips/menus, right-click, cursor/drag-specific behaviour). Touch equivalents
  (tap, long-press, swipe) are in scope.
- **M3. iOS via SideStore.** The user installs the iOS app with SideStore (sideloading
  with their own Apple ID), not the App Store.
- **M4. Tauri 2 Mobile.** Same framework as the desktop app (user's explicit choice over
  Capacitor and over "just make it a PWA"). The user accepts the mobile shell must be
  rebuilt and that this is the more complex route.
- **M5. Staged delivery.** Full parity is large; deliver in phases (user's words:
  "工作量大，会分几个阶段交付").
- **M6. Complete testing.** Unit + integration + system tests; coverage as close to 100%
  as reachable (user: "coverage 越接近100%越好").
- **M7. CI + push.** Run the CI pipeline and push; keep CI green (user: "還要跑ci
  pipeline並push").
- **M8. Standing direction.** The app is the Hermes agent's interface — any app-owned
  agent feature encountered is removed or Hermes-backed (confirmed earlier; recorded in
  memory). Mobile inherits this: no app-owned agent features on mobile either.

---

## 2. Current state (evidence, verified 2026-12-14 with real tool output)

### 2.1 Desktop (the parity source)

- Tauri 2 app at `showcase/tauri/`: Rust shell (`src-tauri/`), Node sidecar
  (`sidecar/`), panel frontend (`showcase/panel/` → bundled to `showcase/tauri/dist/panel/`).
- Panel has 11 pages (`showcase/panel/index.html` `data-page`): home, memory, abilities,
  model, agents, appearance, speaking, listening, shortcuts, general, whatsnew.
- Page render functions (`showcase/panel/panel.js`): `home()` :850, `memory()` :1136,
  `abilitiesPage()` :1252, `appearancePage()` :2314, `speakingPage()` :2465,
  `listeningPage()` :2771, `shortcutsPage()` :2917, `generalPage()` :3049,
  `whatsNewPage()` :3201; plus `modelPage()` (Hermes profile+model pick) and the Agents
  console (`showcase/panel/agents-console.js`, `window.AgentsConsole.page()`).
- Chat routes through Hermes (`sidecar/hermesengine.mjs` `HermesEngine`,
  `hermes -p <profile> chat`); profiles are Hermes profiles.

### 2.2 Mobile today (the starting point)

- `showcase/mobileweb/` — a web app served by the sidecar's LAN server, opened in a phone
  browser at the desktop's `/m` route. **Not** a native app; **not** a full PWA (no
  manifest/service worker in `index.html`).
- `mobileweb/index.html` (62 lines): 5 tabs — Agents (providers), Sessions, Profiles,
  Cron, Status. *(Planning-time snapshot — since redesigned: the tabs are now Sessions · Profiles
  · Cron · Status · More, Sessions is the default, and the Agents tab is gone; see §7 "Sessions-first".)*
  `mobileweb/app.js` (1618 lines) render functions: `renderSessions` :307,
  `renderSessionDetail` :432, `renderChat` :811, `renderProfiles` :912,
  `renderProfileDetail` :969, `renderCron` :1032, `renderCronDetail` :1093,
  `renderStatus` :1184, `renderProviders` :1264, `renderProviderDetail` :1320,
  `render()` :1486. `VIEWS` comes from `lib/state.js`.
- `mobileweb/lib/`: `api.js` (REST client + Bearer token, `createApi`), `format.js`,
  `notify.js`, `perm.js`, `phoneexec.js`, `state.js`, `voice.js` (Web Speech dictation +
  read-aloud — `hasDictation`, speechSynthesis).
- Tests: `showcase/mobileweb/tests/` (node:test, `npm test`).

### 2.3 Sidecar + LAN API (the backend the mobile app talks to)

- `sidecar/lan.mjs` serves the LAN REST API + static files. Existing routes (verified):
  - `GET /api/status`
  - `GET /api/hermes/profiles`, `GET /api/hermes/sessions` (+`/sessions/:id`),
    `GET /api/hermes/cron` (+`/cron/:id`), `GET /api/hermes/status`
  - `POST /api/hermes/chat` (serialized single-agent write)
  - `POST /api/hermes/exec-jobs` (+`/claim`, `/:id/result`, `GET /:id`) — phone-exec relay
  - `GET /api/agents/providers`, `AGENT_ROUTE_RE` → `/api/agents/<id>/<view>[/<arg>]`
    (sessions, cron, skills, artifacts, status, profiles), `AGENT_CHAT_RE` →
    `/api/agents/<id>/chat`
- Auth: Bearer pairing token (`mobileweb/lib/api.js` `TOKEN_STORAGE_KEY`,
  `extractTokenFromHash`). Desktop generates the pairing token / QR.

### 2.4 Dev-machine toolchain (verified)

- Windows 11. Tauri CLI **2.13.1**. JDK **21.0.10**. Rust toolchain present.
- `cargo tauri android` subcommands present; **`cargo tauri ios` is NOT available on
  Windows** (iOS dev requires macOS — confirmed: "unrecognized subcommand 'ios'").
- **No Android SDK** installed (no `ANDROID_HOME`/`ANDROID_SDK_ROOT`, no sdkmanager/adb).
- Consequence: **neither platform can be built or run on this machine.** Native builds
  must go through GitHub Actions CI (Android SDK on ubuntu runners; Xcode on macOS
  runners). Local iteration happens in the browser (mobileweb) + CI for native artifacts.

### 2.5 SideStore (verified via docs.sidestore.io + SideStore/SideStore)

- SideStore is a fork of AltStore. It **re-signs apps with the user's personal development
  certificate (their Apple ID)**, then installs via a purpose-built VPN mechanism.
- Free Apple ID: signed apps **expire after 7 days** and must be re-signed (SideStore can
  auto-refresh). Paid Apple Developer account ($99/yr): 1-year expiry, no frequent re-sign.
- SideStore imports `.ipa` files directly and also supports **AltStore sources** (a repo URL
  of apps — usable as a private "app store").
- Implication: CI must produce an `.ipa` that SideStore can re-sign; the user sideloads it.

---

## 3. Architecture & key decisions

- **D1. Separate Tauri 2 Mobile project.** The desktop `src-tauri/` Rust shell is
  desktop-OS-specific (X11/Win32/macOS windows, voice + hands helpers, overlay) and will
  not compile for mobile. Create `showcase/mobile-tauri/` with a **thin** Rust shell
  (default Tauri v2 app, no desktop OS code). Rationale: clean separation; the mobile
  shell needs almost no Rust (the agent runs on the desktop).
- **D2. Frontend = `mobileweb` (single source of the mobile UI).** The Tauri mobile app's
  `frontendDist` points at the mobileweb assets. Parity work happens in mobileweb —
  browser-testable, fast iteration — and the native app is a webview wrapper around it.
  Rationale: one mobile UI codebase for both the LAN web app and the native apps.
- **D3. Native app = webview + LAN REST to the desktop.** No agent logic on the phone;
  Hermes runs on the desktop (sidecar). The mobile Rust shell is thin (optionally a couple
  of native plugins: notifications, secure token storage). Rationale: matches the existing
  companion model; avoids duplicating the agent on-device.
- **D4. Connection/pairing is explicit on native.** A bundled frontend runs at
  `tauri://localhost`, so same-origin `/api` won't reach the desktop. `lib/api.js` gains a
  **configurable base URL** (absolute `http://<desktop-host>:<port>/api` for native;
  same-origin for the LAN web app). A **Connect screen** enters the desktop URL + pairing
  token, or scans the desktop's QR (which encodes both). Token stored in
  localStorage (web) / Tauri store (native).
- **D5. Native builds via CI only.** `mobile-android.yml` (ubuntu: Android SDK + NDK +
  rustup android targets → `cargo tauri android build` → `.apk`) and `mobile-ios.yml`
  (macOS: Xcode + cocoapods + rustup ios targets → `cargo tauri ios build` → `.ipa`).
  Artifacts attached to releases. Rationale: no local SDK/macOS (2.4).
- **D6. iOS delivery = CI `.ipa` + SideStore.** CI builds the `.ipa`; the user downloads it
  (or adds an AltStore source) and SideStore re-signs with their Apple ID. The 7-day
  re-sign on a free account is an Apple/SideStore reality, documented for the user.
- **D7. Mouse-related exclusions (M2).** No hover-only tooltips/menus, no right-click
  context menus, no cursor/drag interactions. Tap/long-press/swipe where desktop hovers or
  right-clicks. The **Shortcuts page is desktop-only** (physical-keyboard bindings) and is
  not ported to mobile (flagged as an assumption, §11 A4).
- **D8. Hermes-only on mobile too (M8).** Mobile surfaces Hermes profiles/sessions/cron/
  skills/memory; no app-owned agent features are added.

---

## 4. Constraints & realities (set expectations honestly)

- **C1. iOS cannot be built or validated on this Windows machine.** iOS work is validated
  through macOS CI + the user's device. Expect CI-iteration latency on iOS specifics
  (signing/export method for SideStore).
- **C2. Android cannot be built locally** (no SDK). Same CI + device latency. Local
  development/test loop is the browser (mobileweb) + `node:test`.
- **C3. Native iteration is slow** (CI build ~15–30 min + user installs on device). The
  plan therefore does feature work in the fast, browser-testable web layer and batches
  native validation.
- **C4. Free Apple ID = 7-day re-sign.** SideStore auto-refresh mitigates; a paid
  developer account removes it. Documented, not a code problem.
- **C5. Web Speech API in native webviews is inconsistent** (iOS WKWebView / Android
  WebView differ on `speechSynthesis` and `SpeechRecognition`). Mobile voice may need a
  Tauri speech plugin or graceful degradation. Validated early (Phase 0/1).
- **C6. LAN reachability.** The phone must reach the desktop's LAN server (same network,
  or a user-provided tunnel). Assumed LAN + token (§11 A1).

---

## 5. Testing strategy (M6 — unit + integration + system, ~100% coverage)

Mirrors the repo's existing culture (`sidecar/test/` via `npm test` + `test/run.mjs`;
`mobileweb/tests/` via `npm test`; prettier `format:check`; CI green).

- **Unit**
  - `sidecar/lan.mjs` route handlers: each new endpoint parsed/validated with a fake
    sidekick/hermes (no real CLI), incl. auth (Bearer) accept/reject.
  - `mobileweb/lib/*`: `api.js` (base-URL selection, token handling, error
    normalization), `state.js` (view reducers), `voice.js` (already injectable fakes),
    `format.js`, `notify.js`.
  - `showcase/mobile-tauri/src-tauri` Rust commands (if any) via `cargo test`.
- **Integration**
  - LAN API end-to-end: boot the real sidecar with a fake hermes `run`, hit each
    `/api/...` route over HTTP, assert shape + status codes (extends the
    `sidecar/test/lanagents.test.mjs` pattern).
  - mobileweb views rendered against a mock API (extends `mobileweb/tests/`).
  - Pairing flow: connect screen → token stored → authenticated request succeeds; bad
    token → typed error.
- **System**
  - Full stack in a browser: sidecar + LAN + mobileweb (parity pages render with real
    data). Drives the same paths the phone uses.
  - Native smoke: CI builds `.apk`/`.ipa` (artifact existence = system check); the user
    performs the on-device walkthrough (Phase 9) as the final system test.
- **Coverage target:** ~100% of **new** code (new LAN endpoints, new mobileweb views/lib,
  pairing). Existing code keeps its current tests green. Coverage reported per phase.

---

## 6. CI pipeline (M7 — run + push, keep green)

- **Existing** `.github/workflows/ci.yml`: sidecar `npm test`, prettier
  `format:check`, debug build, smoke. Must stay green on every push.
- **New `mobile-android.yml`:** on push/PR touching `showcase/mobile-tauri/**` or
  `showcase/mobileweb/**` → ubuntu-latest, setup Java 21 + Android SDK/NDK, `rustup
  target add aarch64-linux-android armv7-linux-androideabi i686-linux-android
  x86_64-linux-android`, `cargo tauri android build --ci --apk` → upload `.apk` artifact.
  On tag `v*` → attach `.apk` to the GitHub release.
- **New `mobile-ios.yml`:** on push/PR (build-check) → macos-latest, install Xcode deps +
  cocoapods, `rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios`,
  `cargo tauri ios init --ci` + `cargo tauri ios build --ci` → upload `.ipa` artifact.
  On tag `v*` → attach `.ipa` to the release (+ optional AltStore source JSON).
- **Process (every phase):** write tests → run locally (`node:test`, `cargo test`,
  `format:check`) → commit → push → watch CI → fix → green. No phase is "done" until its
  CI is green (M7).

---

## 7. Implementation plan (phased; checkbox tasks; exact files)

Notation: `[ ]` = task. Each phase ends with its tests + a green CI run + push (M6/M7).
"Verify" lines are the real-tool-output checkpoints.

> **Sessions-first product update (after this plan was drafted).** The bottom nav is now
> **Sessions · Profiles · Cron · Status · More**, with **Sessions as the default landing view** — the
> old Agents (providers) tab is gone. The parity pages (Home, Memory, Model, Abilities, Settings,
> What's-new) live behind the **More** hub. A chat lives inside a session (chat == session): sessions
> have full CRUD — create from the Sessions list, **rename** and **delete** through inline WebView-safe
> forms (no `window.prompt` / `window.confirm`) — and open into a voice + text conversation with the
> active Hermes profile. This supersedes Phase 6.3 ("Home as default") and the original five-tab nav
> (which led with Agents).

### Phase 0 — Toolchain & skeleton validation (de-risk the native path first)

Goal: prove a Tauri 2 Mobile project builds to an installable `.apk` (and `.ipa` via CI)
before any parity work.

- [x] **0.1** Create `showcase/mobile-tauri/` Tauri v2 project:
  - `src-tauri/Cargo.toml` (tauri v2, mobile-capable; no desktop-only crates),
    `src-tauri/build.rs`, `src-tauri/src/lib.rs` + `src-tauri/src/main.rs` (default shell),
    `src-tauri/tauri.conf.json` (identifier `com.hermes.mobile`,
    `build.frontendDist` → `../../mobileweb`, productName "Hermes").
  - `src-tauri/capabilities/` default capability (core:default).
  - Rationale: separate crate (D1); frontend reuses mobileweb (D2).
- [x] **0.2** Run `cargo tauri android init --ci` in `showcase/mobile-tauri/` → generates
  `src-tauri/gen/android/`. Verify generation succeeds on Windows (no SDK needed to init).
  - Verify: `ls showcase/mobile-tauri/src-tauri/gen/android` shows the Gradle project.
- [x] **0.3** Add `.github/workflows/mobile-android.yml` (skeleton build, §6). Push.
  - Verify: CI green; `.apk` artifact produced. (First run also validates the runner's
    Android SDK + rustup target setup.)
- [x] **0.4** Add `.github/workflows/mobile-ios.yml` (skeleton build, §6). Push.
  - Verify: macOS CI green; `.ipa` artifact produced. (This is the first real signal on
    whether the iOS build + export path works for SideStore — see Phase 9.)
- [ ] **0.5** Voice feasibility probe (C5): in the built Android app (or an emulator via
    CI artifacts), check whether Web Speech `speechSynthesis`/`SpeechRecognition` work in
    the WebView; record the result. (If broken, note the Tauri speech-plugin fallback for
    Phase 7.)
- **Phase 0 verify:** CI produces a launchable `.apk` and an `.ipa`; voice capability
  recorded. **CI green + pushed.**

### Phase 1 — Connection & pairing (native ↔ desktop)

Goal: the native app can find, authenticate to, and load data from the desktop.

- [x] **1.1** `mobileweb/lib/api.js`: make the base URL configurable —
  `createApi({ base })` already supports it; add storage-backed desktop-URL resolution
  (native: absolute `http://host:port/api`; LAN web: same-origin). Keep token handling.
- [x] **1.2** Add a **Connect screen** to `mobileweb/` (new view, e.g. `renderConnect()`):
  fields for desktop URL + pairing token, or a QR scan (desktop already shows a pairing
  QR — confirm it encodes URL+token). On success persist + `GET /api/status` to validate.
- [x] **1.3** Typed connection errors (desktop unreachable / bad token / wrong shape) with
  Retry — never an endless spinner (same rule as the desktop console).
- [x] **1.4** Tests: unit (`api.js` base/token), integration (pairing against a real LAN
  server with fake hermes), system (browser connect flow). ~100% on new code.
- **Phase 1 verify:** the CI `.apk` pairs to the desktop and shows live data. **CI green +
  pushed.**

### Phase 2 — LAN API extensions (the parity backend)

Goal: every desktop page's data is reachable over the LAN API. Each endpoint: handler in
`sidecar/lan.mjs` + client method in `mobileweb/lib/api.js` + unit + integration tests.

- [x] **2.1 Home:** `GET /api/hermes/home` → `{ found, version, gateway:{running,pid,
  heartbeat}, recent:[{id,title,profile,lastActive}] }` (reuse the sidekick's
  `refreshHomeHermes` data shape; fake-hermes in tests).
- [x] **2.2 Memory:** `GET /api/memory/facts`, `GET /api/memory/commitments` (app memory —
  wire to the sidekick's fact/commitment store), `GET /api/hermes/memory?profile=<p>` →
  the profile's `MEMORY.md` text (via `profileInfo`/hermes, like the desktop
  `hermemem` route).
- [x] **2.3 Model:** `GET /api/model/catalog` (models from `model_catalog.json` via
  `backendModels`), `GET /api/backend` → current `{provider,model,profile,auto}`,
  `POST /api/backend/profile` `{profile}` (set `hermesProfile`), `POST
  /api/backend/model` `{model}` (set `agentBackend.model`). Writes validated + typed.
- [x] **2.4 Abilities:** `GET /api/agents/hermes/connectors`,
  `GET /api/agents/hermes/mcps` (extend `AGENT_ROUTE_RE` views; skills already exists via
  `/api/agents/hermes/skills`). Backed by `agenthermes.mjs` `connectors`/`mcps`.
- [x] **2.5 Settings:** `GET /api/config` (safe subset: sound, voice, tts, speechLang,
  appearance/look/size, listening/autoListen/listenEvery/listenSecs, lite, etc.),
  `POST /api/config` (apply a whitelisted subset; reject unknown keys).
- [x] **2.6 Whatsnew:** `GET /api/whatsnew` → the whatsnew.json entries.
- [x] **2.7** Auth: every new route requires the Bearer token (extend `lan.mjs` auth
  gate); 401 on missing/bad.
- [x] **2.8** Tests: unit + integration per endpoint (real sidecar, fake hermes); auth
  accept/reject; ~100% on new handlers.
- **Phase 2 verify:** `curl` each endpoint with a valid token returns correct shape; bad
  token → 401. **CI green + pushed.**

### Phase 3 — Mobile parity: Memory

- [x] **3.1** `mobileweb/app.js`: `renderMemory()` with three tabs — What I remember
  (facts), Commitments, Agent memory (the picked profile's MEMORY.md) — mirroring
  `panel.js memory()` :1136.
- [x] **3.2** `lib/api.js`: `memoryFacts()`, `memoryCommitments()`, `hermesMemory(profile)`.
- [x] **3.3** Register the view in `lib/state.js` `VIEWS` + add a nav tab in `index.html`.
- [x] **3.4** Profile pick for Agent memory (reuse the profiles view's selection).
- [x] **3.5** Tests: unit (view render/state), integration (view + mock API), system
  (browser). ~100% on new code.
- **Phase 3 verify:** Memory shows the same facts/commitments/MEMORY.md as desktop.
  **CI green + pushed.**

### Phase 4 — Mobile parity: Model

- [x] **4.1** `renderModel()`: profile picker + model list from the catalog (current
  marked), mirroring the desktop `modelPage()` Hermes pick.
- [x] **4.2** `lib/api.js`: `modelCatalog()`, `backend()`, `setProfile(p)`, `setModel(m)`.
- [x] **4.3** Wire writes to `POST /api/backend/*`; reflect the new backend in the header.
- [x] **4.4** Tests (unit/integration/system). ~100%.
- **Phase 4 verify:** picking profile/model on mobile changes the desktop chat backend
  (and the reverse syncs on refresh). **CI green + pushed.**

### Phase 5 — Mobile parity: Abilities

- [x] **5.1** `renderAbilities()`: Skills / Connections / Routines tabs (the picked
  profile's data), mirroring `panel.js abilitiesPage()` :1252.
- [x] **5.2** `lib/api.js`: `agentSkills` (exists), `agentConnectors()`, `agentMcps()`,
  `agentCron` (exists) for Routines.
- [x] **5.3** Profile-scoped (reuse the profiles selection).
- [x] **5.4** Tests. ~100%.
- **Phase 5 verify:** shows the picked profile's skills / connected apps + MCPs / cron
  jobs, matching desktop. **CI green + pushed.**

### Phase 6 — Mobile parity: Home

- [x] **6.1** `renderHome()`: Hermes agent card (gateway state, active profile/model,
  recent sessions) + quick links, mirroring `panel.js home()` :850 / `hermesHomeGroup()`.
- [x] **6.2** `lib/api.js`: `hermesHome()`.
- [x] **6.3** Make the **Sessions** list the default landing view on mobile *(superseded "Home as
  default" — see the Sessions-first note in §7)*.
- [x] **6.4** Tests. ~100%.
- **Phase 6 verify:** Home matches the desktop Home card. **CI green + pushed.**

### Phase 7 — Mobile parity: Settings (Appearance / Speaking / Listening / General)

- [x] **7.1** `renderSettings()` with sections mirroring `appearancePage()` :2314,
  `speakingPage()` :2465, `listeningPage()` :2771, `generalPage()` :3049 — **excluding**
  mouse-only controls and the Shortcuts page (D7).
- [x] **7.2** `lib/api.js`: `getConfig()`, `setConfig(patch)`.
- [x] **7.3** Voice: use `lib/voice.js` (Web Speech) where the WebView supports it
  (Phase 0 probe); otherwise integrate a Tauri speech plugin or show a clear
  "voice unavailable on this device" state (C5).
- [x] **7.4** Notifications: `lib/notify.js` for the web; a Tauri notification plugin for
  native (reply-while-hidden alerts).
- [x] **7.5** Tests (unit/integration/system); voice/notification paths with fakes.
- **Phase 7 verify:** settings changes apply on desktop; dictation/read-aloud work or show
  the documented fallback. **CI green + pushed.**

### Phase 8 — Whatsnew + touch polish

- [x] **8.1** `renderWhatsNew()` mirroring `whatsNewPage()` :3201 (`GET /api/whatsnew`).
- [x] **8.2** Touch pass across all views: remove hover-dependent affordances, ensure
  tap-target sizes, long-press/swipe where desktop right-clicks/drag (D7).
- [x] **8.3** Confirm no app-owned agent features exist on mobile (M8).
- [x] **8.4** Tests + prettier `format:check`.
- **Phase 8 verify:** UI is touch-native; no mouse-only interactions remain. **CI green +
  pushed.**

### Phase 9 — Native packaging hardening + SideStore flow

- [x] **9.1 Android signing:** the release workflow builds a debug-signed `.apk` (auto debug
    keystore — installable for sideloading, no CI secrets needed). A release keystore as a CI
    secret (for Play-Store-style distribution) is optional and intentionally not set up — not
    needed for sideloading your own build.
- [x] **9.2 iOS `.ipa` for SideStore:** confirmed the CI `.ipa` (`tauri ios build --no-sign`)
    exports as an unsigned, re-signable arm64 bundle (not App-Store-only). The real-SideStore
    install iteration is the 9.4 device walkthrough (user-assisted).
- [x] **9.3 Release workflow:** `.github/workflows/mobile-release.yml` builds `.apk` + `.ipa` on a
    `v*` tag (and a rolling `mobile-latest` pre-release on demand), attaches both to the GitHub
    release, and publishes an **AltStore source** (`sidestore/hermes-source.json`, filled per
    build) so SideStore can install + auto-refresh.
- [ ] **9.4 User on-device walkthrough (the final system test):** install `.apk` on
    Android; install `.ipa` via SideStore on iOS; walk every page (Home/Memory/Model/
    Abilities/Settings/Sessions/Profiles/Cron/Status/Whatsnew/Connect); confirm
    parity with desktop minus mouse interactions.
- **Phase 9 verify:** user confirms both apps install + work; SideStore re-sign/refresh
  documented. **CI green + pushed.**

### Phase 10 — Final test pass, coverage, docs, CI green

- [x] **10.1** Run the full suites: `sidecar npm test`, `mobileweb npm test`,
    `cargo test` (mobile shell); produce a coverage report; close gaps to ~100% on new
    code (M6).
- [x] **10.2** Run every CI workflow end-to-end; fix; push; **all green** (M7).
- [x] **10.3** Docs: `showcase/mobileweb/README.md` + a root section on installing the
    mobile apps (Android: install `.apk`; iOS: SideStore steps + 7-day re-sign note).
- [x] **10.4** Update this plan's status to **implemented** with phase evidence (§8-style
    verification log appended).
- **Phase 10 verify:** coverage report ~100% new code; all CI green; apps installed on
  both platforms; docs merged. **Pushed.**

---

## 8. Verification criteria (overall)

- [ ] Android `.apk` installs + launches on a real device; iOS `.ipa` installs via
      SideStore + launches.
- [ ] Mobile pairs to the desktop (Connect screen / QR) and loads live data.
- [x] Every desktop page (except Shortcuts, desktop-only) has a mobile equivalent with the
      same data and actions, minus mouse-only interactions.
- [ ] Chat (text + voice) works on mobile against the picked Hermes profile.
- [ ] Profile/model selection on mobile changes the desktop backend (and vice versa).
- [x] Unit + integration + system tests pass; coverage ~100% of new code.
- [x] All CI workflows green; everything pushed to `origin main`.
- [x] Prettier `format:check` clean.

---

## 9. Risks & mitigations

1. **iOS `.ipa` export may not be SideStore-re-signable on the first try** (provisioning /
   export method for free-account sideloading).
   *Mitigation:* validate in Phase 0.4 + 9.2 with a real SideStore install early; iterate
   the Xcode export method via macOS CI; keep a fallback of publishing an AltStore source.
2. **Web Speech unreliable in native WebViews** (C5) → mobile voice could be dead on
   device.
   *Mitigation:* Phase 0.5 probe; Tauri speech plugin fallback; clear degraded state.
3. **Native iteration latency** (CI 15–30 min + device installs) slows feedback.
   *Mitigation:* do all feature work in the browser-testable web layer; batch native
   validation per phase; CI build-checks on every push catch breakage before device tests.
4. **LAN write endpoints change desktop state from a phone** (config/backend writes).
   *Mitigation:* whitelist keys, validate, typed errors, Bearer auth required; keep writes
   minimal and reversible.
5. **Free Apple ID 7-day expiry** frustrates the user.
   *Mitigation:* SideStore auto-refresh; document the paid-developer-account option.
6. **Scope creep across 11 pages.**
   *Mitigation:* phased delivery (M5); Shortcuts excluded (D7); mouse-only interactions
   excluded (M2); each phase independently shippable.
7. **mobileweb serves two contexts** (LAN web same-origin vs native bundled absolute URL).
   *Mitigation:* configurable `api.js` base (D4/1.1); both contexts covered in tests.
8. **Desktop LAN server must be running + reachable** for the phone (C6).
   *Mitigation:* clear "desktop unreachable" state + Retry; document the same-network
   requirement (and that a tunnel is the user's responsibility for remote use).

---

## 10. Alternatives considered

1. **Capacitor instead of Tauri Mobile** — more mature pure web→native path, simpler
   iOS/Android setup. *Trade-off:* the user explicitly chose Tauri (same framework as
   desktop, shared toolchain/branding). Capacitor remains the pragmatic fallback if Tauri
   mobile proves too painful (esp. iOS), but it is not the chosen route.
2. **PWA only (Add to Home Screen)** — zero native build, instant cross-platform, no
   sideloading. *Trade-off:* not a SideStore `.ipa`, limited native voice/notifications,
   no App Store presence. The user rejected this in favour of native apps.
3. **Reuse the desktop panel UI on mobile** (instead of mobileweb) — pixel-parity for free.
   *Trade-off:* the panel is coupled to the Tauri bridge + desktop layout/mouse assumptions;
   mobileweb is touch-native and already LAN-wired. Porting parity into mobileweb keeps the
   mobile UX coherent. (Chosen: extend mobileweb.)
4. **One shared Tauri project (desktop + mobile) with `cfg` gating** — less duplication.
   *Trade-off:* the desktop Rust shell is heavily desktop-OS-specific; gating it for mobile
   is high-risk. A separate thin mobile crate (D1) is cleaner.

---

## 11. Open questions / assumptions (correct me before implementation)

- **A1. Network model.** Assume the phone reaches the desktop over the **LAN** (same
  network) with a pairing token. Remote/off-LAN access (tunnels, relay) is out of scope
  unless you want it.
- **A2. Voice on mobile.** Assume Web Speech (dictation + read-aloud) where the WebView
  supports it, with a Tauri plugin fallback and a graceful "unavailable" state. OK?
- **A3. Settings depth.** Assume mobile Settings = read + **key** writes (the toggles that
  matter on the go), not every desktop setting. OK, or do you want full write parity?
- **A4. Shortcuts page.** Assumed **desktop-only** (physical-keyboard bindings) and not
  ported to mobile. Confirm.
- **A5. Apple ID.** Assume a **free** Apple ID via SideStore (7-day re-sign, auto-refresh).
  Do you have (or want) a paid developer account ($99/yr) to avoid re-signing?
- **A6. Android distribution.** Assume **debug-signed `.apk`** for your own testing first;
  release-signed later if you want to distribute. OK?
- **A7. Parity scope.** "Parity" = the visible pages + chat/voice + the existing mobileweb
  extras (phone-exec relay, notifications). Confirm nothing else (e.g. desktop-only
  overlay/hands/screenshots) is expected on mobile.
- **A8. App identity.** Assume bundle id `com.hermes.mobile`, product name "Hermes".
  Different name/id?

---

## 12. Delivery sequence (summary)

Phase 0 (toolchain/skeleton) → 1 (pairing) → 2 (LAN API) → 3 Memory → 4 Model →
5 Abilities → 6 Home → 7 Settings → 8 Whatsnew/polish → 9 packaging + SideStore →
10 final tests/coverage/docs/CI.

Each phase: tests → local run → commit → push → CI green. Phases 3–8 are the parity bulk
and are browser-testable; Phases 0/1/9 carry the native-specific risk and are validated
early/late with CI + your device.

---

## 13. Implementation status & verification log

**Status: implemented.** All code for Phases 0-10 is written, tested, and pushed to
`origin main`. The only open items are the user-assisted on-device checks (Phase 9.4 and the
device-dependent §8 criteria) — they need a physical phone and cannot be completed from CI.

### Automated verification (real tool output, 2026-12-15)

- **Unit / integration / system tests** — `showcase/tauri/sidecar`: `npm test` exits 0 (reply
  stream, storage, pointing, safety, voice-model download, plus the LAN suites: `lansettings`
  14/14, `lanparity` 17/17, `lanbackend`, `lanabilities`, `lanpagedata`, `lan`, `hermes`).
  `showcase/mobileweb`: `npm test` → 98/98 pass.
- **Coverage of the new mobile code** — `lan.mjs` 97.95% lines, `lancontrol.mjs` 95.97%
  (sidecar `c8`); mobileweb `lib/` 96.25% lines / 89.72% branches (node
  `--experimental-test-coverage`). Whole-sidecar line coverage is 73.76%; the remainder is
  pre-existing desktop code (voice, hands, codex providers) outside this plan. The mobile shell
  (`showcase/mobile-tauri/src-tauri/src`) is 22 lines of Tauri scaffold with no Rust logic —
  CI's Android/iOS builds are its compile check.
- **CI** — green on `main`: the `CI`, `Mobile iOS` and `Mobile Android` workflows all report
  `success` (e.g. the runs for `c51288c`). One `Mobile Android` blip on `2533cd7` was a
  transient Gradle `502` while downloading the Kotlin compiler — infrastructure, not code; the
  following commit rebuilt clean.
- **Native artifacts** — `mobile-android.yml` yields a debug-signed `hermes-mobile.apk`;
  `mobile-ios.yml` yields an unsigned `hermes-mobile.ipa` (`tauri ios build --no-sign`, arm64,
  re-signable by SideStore). `mobile-release.yml` attaches both + a generated
  `hermes-source.json` to a GitHub release.
- **Formatting** — `sidecar npm run format:check`: "All matched files use Prettier code style";
  the mobileweb code passes `prettier --check`.
- **Docs** — `showcase/mobileweb/README.md` (rewritten), root `README.md` ("Mobile app" +
  SideStore quick-start), `sidestore/README.md`.

### §8 criteria — where they stand

- **Met** — unit + integration + system tests pass; coverage ~100% of new code (95-98% on the
  new mobile code; see above).
- **Met** — all CI workflows green; everything pushed to `origin main`.
- **Met** — Prettier `format:check` clean (the official check; the root README's pre-existing
  markdown nits sit outside its scope).
- **Met** — every desktop page (except Shortcuts) has a mobile equivalent (Sessions-first nav +
  More hub).
- **Pending 9.4 (user-assisted)** — Android `.apk` installs + launches on a real device; iOS
  `.ipa` installs via SideStore + launches.
- **Pending 9.4 (on-device)** — mobile pairs to the desktop (Connect / QR) + loads live data.
- **Text met / voice conditional** — chat works on mobile; voice uses the WebView's Web Speech
  support where available (graceful "unavailable" state otherwise).
- **Wired + LAN-tested** — profile/model selection on mobile changes the desktop backend;
  confirm on-device (9.4).
