# Agent Middleware Console — Implementation Plan

Status: **implemented** (2026-12-14). Owner: Edith. Repo: VoiceAssistants (`origin main`,
fork of EricTechPro/jarvis). Every checkpoint below is verified with real tool
output before it counts as done. Phase evidence is collected at the bottom (§8).

## 1. The request

From the user (2026-12-14), decomposed:

- R1. **Middleware, not agent.** The project is an intermediary layer (中介層) in
  front of agent providers — it is not itself "the agent". The base app's chat
  brain currently speaks to LLM APIs (openai/claude/gemini keys) only; the
  product identity must become "whatever agent you connect behind it".
- R2. **Providers.** Codex (OpenAI Codex CLI), Claude (Claude Code), agy
  (Antigravity CLI — Google's terminal coding agent, the Gemini CLI successor),
  Hermes agent, "etc." → the registry must be extensible, not a fixed list.
- R3. **Voice conversation.** Talk to the connected agent by voice; hear the
  reply read aloud. Desktop pane and phone.
- R4. **User choice.** The UI lets the user pick which agent backend is
  connected/active.
- R5. **Per-agent views.** Opening a connected agent shows its cron jobs, last
  sessions, artifacts and skills (plus transcripts and chat).
- R6. **Remote mobile.** The phone companion keeps working: voice or text from
  anywhere to the deployed project and through it to the agent behind it.
- R7. **Build output directory.** `build.sh` accepts an output directory.
- R8. **Bug:** every subsection of the Hermes tab stayed on "Loading…" forever
  and showed nothing (observed in the 2026-12-14 15:26 run of the installed
  0.2.12 build).
- R9. **Process:** plan first (this file), Google style guides, compact
  annotation on every function/class, testing as close to 100% coverage as
  reachable (unit + integration + system), CI green, pushed to the remote.
- R10. **Preserve every original Jarvis use case** (user constraint,
  2026-12-14, mid-implementation): the middleware redesign is ADDITIVE. The
  base voice assistant, background agents (gg / claude-code / codex routes),
  scheduled jobs, skills, reminders/commitments, screenshots, drawing, hands,
  the whole Hermes console surface (profiles, merged sessions, transcripts,
  cron + run history, chat with --resume, permission modes, run-target
  toggle, phone-exec sandbox relay, git workspace writes, QR pairing,
  dictation/read-aloud, notifications, refresh) and the phone companion must
  all keep working. Legacy message routes (`hermes_console`) and LAN routes
  (`/api/hermes/*`) stay alive as aliases; nothing existing is deleted or
  regressed to add the provider layer.

## 2. Evidence (verified 2026-12-14, all with real tool output)

- **hermes CLI v0.23.0** is installed (`%LOCALAPPDATA%\hermes\bin\hermes.exe`),
  answers `--version`, `profile list` (6 profiles), `sessions list`, `cron list`
  in under 2 s each. The sidecar's parsers are pinned to v0.23.0 — match.
- **The installed app's bundled sidekick answers every console view.** A direct
  stdin/stdout probe of `AppData\Local\Jarvis\sidecar\sidekick.mjs`
  (the 13:00 bundle the 15:26 run used) returned typed answers for `status`,
  `profiles`, `sessions`, `cron`, `gitStatus` — 6 profiles, merged sessions,
  gateway running (pid 31048). `node test/hermes-smoke.manual.mjs` passes
  against the source tree too.
- **R8 root-cause analysis.** The sidecar side is healthy, so the freeze is the
  panel's request loop: `ensure()` in `showcase/panel/hermes-console.js` marks
  an entry `fetched = true` *before* sending, has **no timeout, no retry, and
  swallows invoke errors** (`.catch(() => {})`). One lost or never-answered
  response (sidecar restart window while Rust's `Sidecar` stdin is `None`, a
  dropped message, a webview hiccup) leaves the subsection on "Loading…"
  permanently — exactly the reported symptom. The exact lost message in the
  15:26 run cannot be reconstructed from logs (console traffic is not logged),
  which is itself part of the fix: the console now logs requests/answers and
  can never hang without a typed error and a retry path.
- **Provider binaries/data on this machine:**
  - `codex` — installed (`AppData\Local\Programs\OpenAI\Codex\bin\codex`);
    `~/.codex` holds `sessions/2026/…` rollouts and `history.jsonl`;
    `codex exec` runs headless; `codex.mjs` already wraps it with safety-gated
    MCP tools for background agents.
  - `claude` — no binary on PATH, but `~/.claude` exists with `sessions/` and
    `skills/` (graphify, vastai), and the sidecar ships
    `@anthropic-ai/claude-agent-sdk` (`claudecode.mjs`).
  - `agy` — not on PATH; the Antigravity IDE lives at `E:\antigravity` but the
    CLI binary is not installed here. The adapter must detect and say so with
    an install hint (typed `unsupported` states), never hang.
  - `hermes` — fully installed (see above).
- **Reusable pieces already in the repo:** `hermes.mjs` (CLI layer),
  `hermesconsole.mjs` (panel protocol), `codex.mjs`/`claudecode.mjs` (agent
  engines with the safety tool bridge), `agents.mjs` + `agentrun.mjs`
  (background agents in `~/Jarvis/Agents`, engines: gg / claude-code / codex),
  `jobs.mjs` (scheduled agent jobs — the project's own cron), `skills.mjs`
  (`~/Jarvis/Skills`), `lan.mjs` (LAN JSON API + `/m` mobile UI),
  `mobileweb/` (phone views + Web Speech voice), `voice` bridges in
  `sidekick.mjs` (`speakForConsole`, `listenForConsole`, `hermesVoiceUntil`).
- **Panel invariants:** `test/panelpages.test.mjs` asserts sidebar buttons ↔
  panes ↔ `PANES` registry agree in order — the tab rename must keep them in
  lockstep.

## 3. Architecture

```
┌─ Desktop panel (webview) ─────────────────────────────────────────────┐
│  "Agents" page (replaces "Hermes"):                                   │
│   provider rail (presence dots, pick active) ─ per-provider console:  │
│   Sessions · Cron · Skills · Artifacts · Chat composer (voice bridges)│
│   details column: provider status · app connection (LAN/QR) ·         │
│   git workspace · project jobs · project skills                      │
│   robust ensure(): timeout → typed error → Retry button               │
├─ Sidecar (Node) ──────────────────────────────────────────────────────┤
│  agentregistry.mjs  provider descriptors + capability gating          │
│   ├ agenthermes.mjs  → hermes.mjs (CLI; profiles/sessions/cron/skills)│
│   ├ agentcodex.mjs   → ~/.codex rollouts + history; codex exec chat   │
│   ├ agentclaude.mjs  → ~/.claude sessions/skills; SDK one-shot chat   │
│   ├ agentagy.mjs     → agy binary probe; typed unsupported until then│
│   └ (project layer)  → agents.mjs/jobs.mjs/skills.mjs (app's own     │
│                        background agents, cron, skills, artifacts)    │
│  agentconsole.mjs  agent_console protocol (hermes_console = legacy    │
│   alias); typed errors, echo keys, never throws into the loop         │
│  lan.mjs  /api/agents/* (+ /api/hermes/* kept as aliases)             │
├─ Phone ───────────────────────────────────────────────────────────────┤
│  mobileweb: Providers view + per-provider views (voice via WebSpeech) │
│  mobile/ Expo shell embeds the same web UI (unchanged mechanism)      │
└───────────────────────────────────────────────────────────────────────┘
```

Design rules:

- **Detection first.** Every adapter answers `presence()` without side effects;
  a missing binary/data dir is a typed `{ found: false, hint }`, never a throw
  and never a hang. The UI shows install hints instead of spinners.
- **Capabilities are data.** Each provider declares
  `{sessions, transcripts, cron, skills, artifacts, chat, voice}`; the UI and
  the LAN API render "not supported by this agent" states from the declaration
  instead of special-casing providers.
- **Safety stays authoritative.** Chat write paths ride the existing gates:
  hermes via `chatSend` (run budget, turn cap), codex via `codex.mjs`
  (built-in shell/web off, our tools through `safety.mjs`), claude one-shot
  read-only (no tools → no side effects) in v1. Nothing new bypasses
  `safety.mjs`.
- **Legacy aliases.** `hermes_console` panel messages and `/api/hermes/*`
  routes keep working (the installed phone apps and docs reference them);
  the new names are additive.
- **Google style + compact annotations** on every new function/class
  (one-line summary ending in a period, then only what a reviewer needs);
  Prettier (`npm run format`) is the enforcement gate.

## 4. Phases and checkpoints

Each phase ends with its verification command passing; commits follow the repo
convention (`<emoji> [type] scope: subject`).

### Phase 0 — build output directory (R7)

- `showcase/tauri/build.sh`: accept `--output-dir DIR` (also `--out DIR`);
  after `cargo tauri build` / `cargo build`, copy the produced bundle
  artifacts (`.exe`/`.msi`/`.dmg`/`.AppImage`/`.deb`/`.rpm`, and the dev
  binary) into DIR (created if missing); print the absolute path. Default
  behaviour unchanged when the flag is absent. Same flag plumbed through
  `sidecar/bundle.sh`? No — bundle.sh keeps its fixed `dist/`; only the
  top-level build script gains the option.
- Verify: `./build.sh --help`-style usage line; a real `./build.sh dev
  --output-dir <tmp>` run copies the debug exe; `bash -n` syntax check.

### Phase 1 — console robustness: no infinite "Loading…" (R8)

- `showcase/panel/hermes-console.js` (and the new agents console inherits it):
  - `ensure(key, msg, {timeoutMs})`: start a timer when the request goes out;
    on expiry mark the entry `{error: {code:'console_timeout', …}}` and offer
    Retry (Retry clears `fetched` and re-sends).
  - `send()`: surface invoke rejections as the same typed error instead of
    swallowing them.
  - Chat sends keep their own in-flight flag but gain the same timeout.
- `showcase/tauri/sidecar/sidekick.mjs`: log every `hermes_console` /
  `agent_console` request and answer through `logLine` (view + echo + ok/error
  code), so a future stall is traceable in `Jarvis/Data/logs`.
- Verify: new unit tests (`test/panelconsole.test.mjs` — vm-loaded panel
  module with a fake bridge: timeout fires, retry re-sends, invoke rejection
  surfaces); `npm test` green; `npm run format:check` green.

### Phase 2 — provider registry + adapters (R1, R2, R5 data)

New sidecar modules (all pure-where-possible, injectable `run`/`fs` for tests):

- `agentregistry.mjs`
  - `PROVIDERS`: ordered descriptors `{id, label, bin, hint, capabilities}`
    for `hermes`, `codex`, `claude`, `agy`.
  - `listProviders({env, run, fs})`: presence for every provider in parallel,
    each `{id, label, found, version?, hint?}` — never throws per provider.
  - `providerCapabilities(id)`: the capability declaration.
  - `agentView(id, view, msg, opts)`: route a console view to the adapter;
    unknown id/view → typed `bad_request` / `unsupported_provider`.
- `agenthermes.mjs` — wraps `hermes.mjs`: profiles, sessions (merged),
  transcripts, cron (+runs), skills (`hermes skills list` parsed), artifacts
  (session workspaces), chat (`chatSend`), status (gateway).
- `agentcodex.mjs` — reads `~/.codex` (`JARVIS_CODEX_HOME` override):
  `sessions/` rollout JSONL + `history.jsonl` → last sessions, transcripts,
  artifacts (each session's cwd/workspace); presence via `codex --version`;
  chat v1: `codex exec --json` one-shot in the session workspace with the
  codex.mjs safety configuration (built-ins off); cron/skills: unsupported.
- `agentclaude.mjs` — reads `~/.claude` (`JARVIS_CLAUDE_HOME` override):
  `projects|sessions` JSONL → sessions/transcripts; `skills/` → skills list;
  presence: `claude` binary or the bundled SDK; chat v1: SDK one-shot,
  read-only (no tool bridge); artifacts: project cwds; cron: unsupported.
- `agentagy.mjs` — presence: `agy` binary probe (PATH + common install dirs,
  `JARVIS_AGY_BIN` override); everything else typed `unsupported` with the
  install hint until a binary exists to integrate against. No guessing at
  undocumented output shapes.
- Parsers are fixture-pinned like `hermes.mjs` (sample JSONL checked into
  `test/fixtures/`).

Verify: `test/agentregistry.test.mjs`, `test/agentcodex.test.mjs`,
`test/agentclaude.test.mjs`, `test/agentagy.test.mjs`,
`test/agenthermes.test.mjs` (fixture-driven, no real CLIs required);
`npm test` green.

### Phase 3 — unified console protocol + wiring (R1, R4, R5)

- `agentconsole.mjs` — `agent_console` message handler mirroring
  `hermesconsole.mjs`'s contract: views `providers`, `sessions`, `session`,
  `cron`, `cronJob`, `skills`, `artifacts`, `chatSend`, `status`, plus the
  inherited `speak` / `voiceListen` / `execJob*` / `git*` bridges; echo keys;
  typed errors; `hermes_console` stays routed to the hermes adapter's answers
  (legacy alias mapping hermes views onto provider `hermes`).
- `sidekick.mjs`: wire `agent_console` next to `hermes_console`, sharing
  `phoneExec`, `gitWorkspace`, `speakForConsole`, `listenForConsole`; extend
  the voice-capture routing (`hermesVoiceUntil`) to the agents console.
- Verify: `test/agentconsole.test.mjs` (every view, error paths, alias);
  extend `test/hermes-smoke.manual.mjs` pattern → `test/agent-smoke.manual.mjs`
  spawns the real sidekick, drives `agent_console` for all four providers,
  asserts typed answers (unsupported where binaries are missing).

### Phase 4 — desktop "Agents" page (R3, R4, R5, R10)

Evolve the Hermes console into the Agents console — **additive, every existing
use case carried over** (R10 checklist below). New
`showcase/panel/agents-console.js` (hermes-theme tokens reused; the old
hermes-console.js content is the starting point, not a rewrite from zero):

- Provider rail: presence pills + active pick (UI state; the connected set
  comes from the `providers` detection answer).
- Per-provider main column: Sessions (list → transcript view), Chat composer
  (dictation mic, read-aloud, permission mode, run target — inherited), Cron /
  Skills / Artifacts sections rendered from the capability declaration
  (unsupported → hint card, never a spinner).
- Details column: provider status card, app connection (LAN/QR), git workspace
  card, project jobs card (jobs.mjs data via an `agent_console` view
  `appJobs`), project skills card (skills.mjs).
- `ensure()` with the Phase 1 timeout/retry.
- **Carry-over checklist (each must keep working after the rename):** thread
  sidebar with search + profile filter (hermes), merged sessions, transcripts,
  new-chat with profile pick, chat resume, permission-mode picker, run-target
  toggle + phone-exec enqueue, dictation + read-aloud + voice-capture draft
  fold, git commit/push/PR with confirm bars, LAN pairing card + QR, status
  card, cron card, Refresh button, browser-preview notice.
- `showcase/panel/index.html` + `panel.js`: tab hermes → agents (nav label
  "Agents"); `test/panelpages.test.mjs` updated in the same commit (it asserts
  the three lists agree). The sidekick keeps answering legacy `hermes_console`
  messages with kind `hermes`; the new console speaks `agent_console`
  (kind `agents`) and still folds kind `hermes`/`lan` messages for the cards
  that keep those routes (LAN status).
- Voice conversation (R3): a "Voice" toggle in the composer — arms listen,
  the transcript sends as chat, the reply is read aloud, then re-arms (loop
  until toggled off or an error state). Same primitive set the hermes console
  already uses; mobile gets the loop in Phase 5.
- Verify: `test/panelpages.test.mjs` green; `test/agentsconsolepanel.test.mjs`
  (vm-loaded module + fake bridge: provider rail renders presence, sections
  follow capabilities, timeout/retry, voice toggle loop arms/disarms).

### Phase 5 — LAN API + mobile (R6)

- `lan.mjs`: add `/api/agents/providers`, `/api/agents/<id>/sessions`,
  `/api/agents/<id>/sessions/<sid>`, `/api/agents/<id>/cron`,
  `/api/agents/<id>/skills`, `/api/agents/<id>/artifacts`,
  `POST /api/agents/<id>/chat` (the one write route per provider, serialized
  like the hermes chat, body-capped); `/api/hermes/*` kept as aliases.
- `mobileweb`: `lib/state.js` VIEWS gain `providers`; the Sessions/Profiles/
  Cron/Status screens take a provider dimension (profile filter stays for
  hermes); composer voice dictation/read-aloud reuse `lib/voice.js`; the
  voice-conversation toggle mirrors the desktop loop.
- `mobile/` Expo shell: unchanged mechanism (embeds the web UI); README note.
- Verify: `test/lan.test.mjs` extended (agent routes, auth, caps, aliases);
  `cd showcase/mobileweb && npm test` green; `cd mobile && npm test && npm run
  typecheck && npx eslint .` green.

### Phase 6 — docs, coverage, CI, push (R9)

- Docs: `README.md` (fork adds section), `docs/AGENT_CONSOLE.md` (user guide,
  replacing the Hermes-console guide's role), plan status update here.
- Coverage: `npm run coverage` (c8) — target ≈100% on the new modules
  (agentregistry, adapters, agentconsole, panel console module); report the
  real overall number honestly.
- Local CI rehearsal (what `ci.yml` runs): `npm run format:check`, `npm test`,
  mobileweb tests, mobile checks, `node .github/scripts/check-inline-node.mjs`,
  `./build.sh dev` + `cargo test` where the toolchain allows on this host.
- Commit per phase convention, push to `origin main`, watch the Actions run
  (`gh run watch` if gh is authenticated, else report the run URL) and fix
  anything red.

## 5. Test strategy (R9)

- **Unit** — every new module: parsers on checked-in fixtures, registry on
  fake `run`/`fs`, protocol on injected adapters, panel module in a vm with a
  fake Tauri bridge. No test may require a real provider binary.
- **Integration** — the sidekick process spawned with isolated data dirs and
  `JARVIS_*_BIN` overrides pointing at fixture stubs; the LAN server against
  stub adapters; the smoke scripts drive the real CLI when present and assert
  typed `unsupported` states when not.
- **System** — `agent-smoke.manual.mjs` (real sidekick end-to-end) and the
  installed-bundle probe pattern from the R8 diagnosis, kept as a script
  (`test/installed-bundle.manual.mjs`) so the exact failure mode of 2026-12-14
  is reproducible on demand.
- **Coverage gate** — c8 summary in the plan-status update; new modules aim
  for ≈100%; pre-existing gaps in untouched legacy modules are reported, not
  silently chased.

## 6. Risks and mitigations

- **agy/claude binaries absent here** → detection-first adapters, typed
  unsupported states, install hints; no integration against undocumented
  output shapes we cannot verify on this machine.
- **codex chat safety** → reuse `codex.mjs`'s configuration (built-in shell/
  web off, tools via the safety bridge); if the one-shot wiring proves
  risky mid-phase, chat ships capability-gated off with the typed state —
  views (sessions/artifacts) still land.
- **Panel rebuild breakage** → `panelpages.test.mjs` locks nav/pane/registry
  agreement; legacy `hermes_console` alias keeps old messages meaningful.
- **Scope creep** → phases are ordered so every one ships value; the risky
  chat-for-every-provider piece is last within its phase and gated.

## 7. Out of scope (v1)

- Token-streaming replies (one answer per send, as today).
- Full-duplex voice conversation beyond the listen→send→speak loop.
- Deep agy integration (binary not installable/verifiable here yet).
- Native iOS/Android build runs (SDKs absent; CI's mobile checks job covers
  the app's code).
## 8. Phase evidence (verified 2026-12-14)

- **Phase 0** — `./build.sh dev --output-dir "$TMPDIR/build-out"` ran the full dev build
  (cargo debug, 1m02s warm) and printed `artifacts copied to: /tmp/build-out`; the directory
  holds `jarvis.exe`. Argument parsing harness: all six argument shapes (flag first/last, `=`
  form, missing value error, no-flag passthrough) behave as specified. `bash -n` clean.
- **Phase 1/2/3** — `test/agentregistry.test.mjs`, `test/agenthermes.test.mjs`,
  `test/agentcodex.test.mjs` (real zstd fixtures), `test/agentclaude.test.mjs`,
  `test/agentconsole.test.mjs`, `test/agentagy.test.mjs`, `test/lanagents.test.mjs` all pass;
  the full sidecar suite (`npm test`) stays green; `npm run format:check` clean.
- **Phase 4** — `test/agentsconsolepanel.test.mjs` (vm-loaded console under a fake DOM + fake
  bridge): detection-first rail, capability-gated sections, timeout → typed error → Retry,
  bridge rejection surfaced, chat folds (resume + one-shot local), voice loop (transcript sent,
  reply spoken, mic re-armed, error ends the loop), git/LAN/refresh carry-over — all pass.
  `test/panelpages.test.mjs` (nav ↔ pane ↔ PANES agreement) passes with the rename.
- **Phase 5** — `test/lanagents.test.mjs`: providers detection, per-provider views, typed error
  mapping (400/404/502), serialized cross-provider chat (no overlap), token auth on the new
  routes, legacy `/api/hermes/*` intact. mobileweb: 87/87 tests pass (incl. the new
  `tests/providers.test.js`); mobile Expo checks (test + typecheck + eslint) pass.
- **System smoke** — `test/agent-smoke.manual.mjs` against the real sidekick with the real CLIs:
  `agents console smoke: passed (sidekick answered every request; providers found: hermes,
  codex, claude; legacy hermes route intact)`. `test/hermes-smoke.manual.mjs` still passes.
- **R8 (the stuck tab)** — the installed bundle was probed directly (stdin/stdout): it answers
  every hermes view, so the stall was the panel's fire-and-forget request loop; the Agents
  console now times out (25 s), surfaces typed errors with Retry, and the sidekick logs every
  console request/answer (`hermes_console`, `agent_console`, `agent_console_answer` log lines)
  so any future stall is traceable from the day's log.
