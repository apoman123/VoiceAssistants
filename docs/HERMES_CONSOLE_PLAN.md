# Hermes Management Console + Mobile Client — Implementation Plan

Status: proposed (2026-12-12). Owner: Edith. Repo: VoiceAssistants (`origin main`).
Every checkpoint below is verified with real tool output before it counts as done.

## 1. The request

From the user (2026-12-12), decomposed:

- R1. The current desktop app manages multiple agent profiles like the Hermes agent does.
- R2. It shows past sessions.
- R3. It shows what cron jobs exist.
- R4. The design references the Hermes agent source code; style and theme match it.
- R5. The mobile app uses the interface we designed and connects to the desktop.
- R6. Mobile use cases match the current (desktop) interface.
- R7. Mobile supports iOS and Android; iOS ships via Sidestore (no App Store, no
  certificate/provisioning concerns).
- R8. Process: plan first (this file), Google style guides, compact annotation on
  every class/function, thorough testing (unit/integration/system), CI green,
  pushed to the remote repo.

## 2. Assumptions (review before Phase 1 starts)

- A1. "Current desktop app" = the VoiceAssistants Tauri app (Jarvis). Evidence:
  jarvis-interface was retired 2026-12-11 "in favor of VoiceAssistants"; the
  VoiceAssistants repo is the active project with CI and a remote.
- A2. Design reference = `hermes-agent/apps/desktop` (Electron + React + Vite).
  Its `DESIGN.md` owns the visual contract: tokens (`--ui-*`, `--shadow-nous`,
  `--theme-*`), flat-not-boxed layout, hairline grouping, OverlayView cards for
  Profiles/Cron/Agents. Theme values are read from that source and ported, not
  reinvented.
- A3. Mobile = revive the archived jarvis-interface Expo app (PersonalConsole)
  as the client: a thin WebView shell hosting the desktop-served interface (the
  literal "same interface"), reusing its proven connection security model
  (`connection.ts`: origin validation, same-origin restriction,
  expo-secure-store for secrets). Archive:
  `~/jarvis-interface-archive-2026-12-11/working-tree-snapshot.tar.gz`.
- A4. Hermes data is accessed through the installed hermes CLI (v0.23.0,
  `hermes.exe`) — no direct `state.db` reads in v1 (avoids a native SQLite
  dependency in the bundled sidecar). `hermes sessions export` provides
  machine-readable (JSONL) transcripts.
- A5. All code lands in the VoiceAssistants repo (`showcase/` desktop,
  `mobile/` app), its CI workflow, pushed to `origin main`.
- A6. Sequencing: management-console use cases (profiles/sessions/cron) ship
  first; full voice-conversation parity is Phase 6 (feature-flagged, last),
  because the desktop interface's core use case (voice chat) needs a native
  audio bridge and is the riskiest scope. Cheap to reprioritise if the user
  objects.

## 3. Evidence (verified 2026-12-12)

- hermes CLI `v0.23.0` at `AppData\Local\hermes\bin\hermes.exe`:
  - `sessions`: list (--source/--limit/--workspace), export (JSONL/Markdown),
    browse, stats, rename, archive, pin, ...
  - `cron`: list (--all), status, runs, history, incidents, pause, resume,
    run, cancel, remove, ...
  - `profile`: list, show, info, describe, use, create, delete, ...
  - No `--json` flag on list commands → text parsing, isolated and fixture-tested.
- Data locations: sessions live in `~/.hermes/state.db` (SQLite;
  `sessions/sessions.json` is a legacy mirror, not the list); cron state in
  `~/.hermes/cron/` (executions.db, output/); profiles in
  `~/.hermes/profiles/<name>/` (currently: edith, friday, jarvis, joseph,
  karen), each with `config.yaml`.
- VoiceAssistants today: Tauri 2 (`frontendDist: ../dist`, sidecar bundled as
  `externalBin jarvis-node`); web panel (`showcase/panel`: index.html +
  panel.css + panel.js, side-nav pages); sidecar speaks a stdio JSON protocol
  (`send({ type: ... })`); CI matrix runs sidecar `npm ci` → `format:check` →
  `test` plus Tauri build steps on every OS leg.
- Archived mobile app: Expo ~58 + expo-router, react-native-webview,
  expo-secure-store, expo-audio, maestro onboarding flow,
  `scripts/build_native.py`, `tests/connection.test.mjs`, dark UI, mic
  permission strings (zh-TW). `connection.ts` enforces HTTPS origins without
  credentials/paths and restricts WebView navigation to the selected desktop.
- Local toolchain: Node 22.23.2, Java 21, **no Android SDK**, no cargo/rustfmt,
  no macOS/Xcode. Consequence: iOS/Android native builds cannot run here; they
  are routed to CI artifacts + documented scripts (see §7).

## 4. Architecture

### 4.1 Desktop data layer — sidecar `hermes.mjs` (new)

- Locate the Hermes home: `HERMES_HOME` env override (tests), else
  `%LOCALAPPDATA%\hermes` (Windows) / `~/.hermes` (mac/linux).
- Wrap CLI calls: `execFile` with timeout, stdout/stderr normalisation,
  "hermes not found / version drift" surfaced as typed errors, never throws
  into the protocol loop.
- Models (all read-only in v1): `listProfiles()`, `profileInfo(name)`,
  `listSessions(opts)`, `exportSession(id)`, `listCron(opts)`,
  `cronStatus(id)`, `cronRuns(id)`.
- Mutation actions (cron pause/resume/run, profile use) arrive in Phase 3+,
  behind safety.mjs-style confirmation and an explicit UI affordance.
- Tests use a stub `hermes` binary (`HERMES_BIN` env override) with fixture
  outputs — the established `JARVIS_DATA_DIR` isolation pattern.

### 4.2 Desktop UI — panel pages + Hermes theme

- New side-nav section "Hermes" with three pages following existing panel
  conventions (pane divs, nav buttons, aria, source-scan tests):
  - **Profiles**: name, alias/description, model/provider, sticky-default mark.
  - **Sessions**: recent list (title, platform, updated, tokens), open →
    transcript view via `sessions export`.
  - **Cron**: jobs (schedule, state, next/last run), per-job status/runs.
- Theme: `hermes-theme.css` ports the token values read from
  `hermes-agent/apps/desktop` (DESIGN.md principles: flat, hairline, tokens
  over literals). Only the Hermes pages adopt it; the rest of the panel keeps
  the Jarvis look.
- Sidekick wiring: new stdio message types (`hermes_profiles_request` /
  `_response`, `hermes_sessions_*`, `hermes_cron_*`) with loading/error/empty
  states in panel.js.

### 4.3 Desktop LAN server — sidecar `lan.mjs` (new)

- `node:http` (no new dependencies). Loopback-only by default; a panel toggle
  "Allow phone connection" binds the LAN interface and generates a pairing
  token (shown once, storable in the data dir, resettable).
- Auth: `Authorization: Bearer <token>`; loopback exempt; the token is never
  logged; CORS restricted to the served origins.
- Endpoints: `GET /api/status`, `GET /api/hermes/profiles`,
  `/api/hermes/sessions`, `/api/hermes/sessions/:id`, `/api/hermes/cron`,
  `/api/hermes/cron/:id`; static hosting for the mobile-served interface.
- Transport decision: v1 = HTTP + token on the LAN, with an iOS ATS local
  network exception (`NSAllowsLocalNetworking`) in the mobile Info.plist;
  HTTPS (self-signed + origin pinning, the archived model) is the documented
  upgrade path and stays supported by `connection.ts`.

### 4.4 Mobile app — `mobile/` (revived Expo app)

- Restore the archived app as the baseline (package.json, app.json, src,
  tests), rebrand the display name to "Jarvis Console"; keep bundle id
  `app.personalconsole.client` for continuity (rename documented as an option).
- Screens: **Connect** (desktop address + pairing token, stored in
  expo-secure-store), **Console** (WebView shell → desktop-served interface,
  navigation restricted per `connection.ts`), **Status** (link health,
  desktop version).
- Voice parity (Phase 6, flagged): native mic capture (expo-audio) → desktop
  voice bridge endpoint → sidecar speech pipeline → reply audio/text back;
  desktop-side endpoint and protocol messages land in the same phase.
- iOS: `expo prebuild` (CNG) → Xcode build on macOS (user's Mac or CI) →
  unsigned `.ipa`/`.tipa` → Sidestore sideload. No App Store, no provisioning
  certificates (Sidestore re-signs). Script + docs derive from the archived
  `build_native.py`.
- Android: `expo prebuild` → gradle `assembleRelease` → APK. Needs the Android
  SDK (absent locally) → CI ubuntu leg produces a debug APK artifact; local
  build documented.
- Tests: `node --test tests/*.test.mjs` (connection rules + screen logic),
  `tsc --noEmit`, eslint; maestro flows restored (device-run, documented).

## 5. Phases and checkpoints

- **P0 — Plan** (this file). ✔ checkpoint: committed.
- **P1 — Data layer**: `hermes.mjs` + stub-binary fixtures + unit tests.
  - C1: new unit tests green; full sidecar suite green (`npm test` exit 0).
- **P2 — Desktop UI**: Hermes pages + theme + sidekick wiring + tests.
  - C2: panel page tests green; `npm run format:check` green; smoke steps
    documented and run against a stubbed hermes.
- **P3 — LAN server**: `lan.mjs` + endpoints + token auth + actions gating.
  - C3: integration tests green (ephemeral server, real HTTP); security tests
    (no token → 401, loopback exempt, token never appears in logs).
- **P4 — Mobile revive**: `mobile/` restored + Connect/Console/Status.
  - C4: mobile tests, typecheck and lint green.
- **P5 — System + CI**: e2e (sidecar smoke with stubbed hermes + LAN round
  trip), CI extended with a mobile job (typecheck/test/lint) beside the
  sidecar job.
  - C5: CI green on the working branch. C6: pushed to `origin main`.
- **P6 — Voice parity (flagged)**: desktop voice bridge + mobile audio.
  - C7: feature-flagged e2e smoke on both platforms, or a documented blocker.
- **P7 — Builds + docs**: iOS Sidestore script/docs, Android build script/docs,
  user guide `docs/HERMES_CONSOLE.md`.
  - C8: docs committed; build scripts verified as far as local toolchains
    allow (Android SDK absent → CI artifact path exercised instead).

## 6. Testing strategy

- **Unit**: hermes CLI parsing (fixture outputs), LAN auth middleware, mobile
  connection rules + screen reducers, panel render helpers.
- **Integration**: LAN endpoints against fixture hermes data; sidekick
  protocol messages (existing harness patterns); mobile ↔ desktop over HTTP
  against an ephemeral server.
- **System**: sidecar smoke under `JARVIS_DATA_DIR` + `HERMES_BIN` stub; CI
  legs on all OSes; maestro flows (documented, device-run); manual smoke
  checklist in the user guide.
- Existing source-scan tests stay format-tolerant (the established
  whitespace/quote-tolerant patterns); no assertion is weakened.

## 7. Out of scope and risks

- Rust/Swift/Tauri-shell changes: avoided unless a phase proves them
  necessary (no cargo locally — such changes cannot be verified here).
- iOS/Android native builds: toolchains absent locally → CI artifacts +
  documented scripts; local verification = typecheck/test/lint + config review.
- hermes CLI output drift: parsing isolated behind fixtures pinned to v0.23.0;
  graceful UI states for "hermes not found" / unparseable output.
- LAN security: token auth on by default when LAN binding is on, loopback
  default, no secrets in logs, documented HTTPS upgrade path.
- Voice parity is the riskiest scope → last, feature-flagged, own acceptance.
- Sidestore signing is a user-side device step; we ship artifacts + docs.

## 8. Acceptance criteria (final gate)

1. AC1 (C1): data layer landed, unit-tested against fixtures, suite green.
2. AC2 (C2): Profiles/Sessions/Cron pages work against a stubbed hermes and
   the real CLI, themed per the Hermes design system.
3. AC3 (C3): LAN server with token auth; security tests green.
4. AC4 (C4): mobile app connects, hosts the interface, tests/typecheck/lint green.
5. AC5 (C5/C6): CI green on all legs; branch pushed to `origin main`.
6. AC6 (C7): voice parity smoke or documented blocker.
7. AC7 (C8): build scripts + user guide committed; iOS/Android paths documented.
8. AC8: every new class/function carries a compact annotation (Google/JSDoc
   conventions per repo standards); `format:check` green repo-wide.
9. AC9: no secrets, tokens or credentials in committed content.

## 9. Carry-over note (interrupted JSDoc work)

Recovered and committed: jarvis core overlay files (`bf2a638`), effort/lite/
countries (`acf75d8`), sidecar tool/draw/safety modules (`b3e90ca`). Remaining
gaps, queued after P2 (or interleaved by fan-out if the user prefers):
`sidekick.mjs` (249 declarations awaiting annotation; digest built),
`jarvis/agent.js` (unannotated), `jarvis/ink.js` (partial, coverage unverified).

## 10. Addendum (2026-12-12): text chat (R9)

User request after P3/P4: "i also want the interface to be like hermes agent
text input interface so i can also use text to comunicate with my agents."

- **R9**: a Hermes-style text input on both surfaces — the desktop pane and
  the phone UI — so the user can message any agent and read the reply inside
  the session view.
- **P8 (delivered)**:
  - Data: `chatSend()` + `parseChatOutput()` in `hermes.mjs` —
    `hermes chat -Q --format text --query-file -`, the text on stdin (never
    shell-interpreted), `--resume <id>` for continuity, guardrails
    `--run-budget 300` / `--max-turns 20`, process timeout = budget + 60 s.
  - Protocol: a `chatSend` view in `hermesconsole.mjs` (empty text → typed
    bad_request; CLI failure → typed error state, never a throw).
  - LAN: `POST /api/hermes/chat` — the only write route; 64 KB body cap;
    per-server serialization queue (the agent never runs two conversations at
    once); HermesCliError → 502 with its code; a failed send never wedges
    the queue.
  - UI: composer under the pane's open-session transcript + a New chat card
    with a profile picker; phone `#/chat` new-chat screen + session-detail
    composer; pending "Thinking…" bubble, inline error note, and the reply
    folded into the transcript via the pure `applyChatReply()`.
  - Tests: hermes (parser + args/stdin), hermesconsole (view mapping), lan
    (auth/validation/serialization/413/405/502), mobileweb (api POST +
    applyChatReply), and the smoke's opt-in `JARVIS_SMOKE_CHAT=1` real-model
    round-trip.
- **Boundary note**: the read-only boundary is deliberately crossed for chat
  only. Conversations started from the console are stored with the `cli`
  source, so they appear in the existing sessions list with no schema change.
- **CLI facts pinned by the tests** (v0.23.0): in `-Q` mode the reply goes to
  **stdout** while the `session_id:` marker and the resume status lines go to
  **stderr** — the chat path merges the streams (`runHermes` `mergeStderr`)
  and `parseChatOutput` separates them. And `execFile` has no `input` option:
  stdin is fed by hand and closed, or a `--query-file -` reader hangs forever.

## 11. Addendum (2026-12-12): phone execution (R10)

**User request (verbatim):** "i want the agent on the remote phone can also access the
phone and even run code on it. just like the agent on the desktop. let the user choose
to run on phone or remote desktop."

**Platform reality (disclosed to the user):** a sideloaded app (Sidestore iOS / APK
Android) cannot give an agent desktop-class OS control — no reading other apps'
screens, no synthetic clicks, no arbitrary shell. That is an OS sandbox, not a
design choice. What the phone can offer is an **in-app sandbox**: agent-authored
JavaScript runs inside the app's own JS realm — no DOM, no network — with output
capture and a hard timeout. Camera / files / notifications need explicit permission
prompts: roadmap, not v1.

**R10 — run-target selector.** Every chat composer (desktop pane and phone) offers
🖥 Desktop (default; today's behaviour, untouched) vs 📱 Smartphone. In phone mode
the message is prefixed with a short execution-context instruction; the prefix lives
in one place (`PHONE_EXEC_INSTRUCTION` in hermes.mjs) so both consoles share it.

**R10.1 — the phone-run relay.** When the agent needs code executed it wraps each
snippet in a fenced block with the info string `phone-run`. The console (either
surface) parses the blocks, enqueues a job, the phone claims it, runs it in a
sandboxed Web Worker, posts the result back, and the console resumes the session
with the formatted results so the agent can verify or fix its own code. The agent
itself stays a black box: no MCP server, no changes to live Hermes profiles.

**R10.2 — queue discipline.** Jobs are ephemeral (in-memory), token-gated at the
LAN edge, and capped: code 32 KB, queue depth 16, results truncated at 16 KB; TTLs
of 5 min (pending) and 10 min (running), swept lazily on access — no open timers.
The LAN gains exactly four authenticated routes (enqueue / claim / result POSTs and
a status GET); the sidekick protocol gains enqueue + status views for the pane. The
chat route remains the only path that reaches the agent — exec-jobs never do.

**P10 — breakdown:** `phoneexec.mjs` queue module + tests; LAN routes + tests;
`chatSend` execMode + prefix tests; protocol views + tests; mobileweb block parser,
sandbox runner and job loop + tests; pane selector + relay + CSS; docs (this
addendum, HERMES_CONSOLE.md, README, SECURITY.md in-scope); opt-in smoke leg.

**Implementation status (2026-12-13): built.** All P10 items landed: the
`phoneexec.mjs` queue (+ tests, including conversation-context passthrough),
four token-gated LAN routes (+ tests: single-consumer delivery, one queue
behind two doors, execMode/context passthrough over HTTP), the `chatSend`
execMode prefix (+ tests), the `execJobEnqueue`/`execJobStatus` protocol views
(+ tests), the sidekick sharing one queue instance between the LAN routes and
the pane, mobileweb (`lib/phoneexec.js` parser/feedback/sandbox, composer
toggle, phone-run execution loop with a round guard, 4 s claim poller; 64
tests), and the desktop pane (selector, relay enqueue with conversation
context, CSS). The opt-in smoke leg was deferred: the LAN integration tests
already exercise the routes over real HTTP, and the protocol views are covered
at unit level. v1 scope decisions: the sandbox is JavaScript-only (Worker
realm, fetch disabled, 10 s timeout, output capped); camera/files/
notifications remain roadmap; pane→phone feedback rides the phone's follow-up
chat message into the shared session; the pane shows a "Sent to phone" note
without live job-status polling (follow-up).
