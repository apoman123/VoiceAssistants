# t3code study + adoption plan

Status: **proposal — needs a direction decision before implementation.**
Date: 2026-02 (studied against `pingdotgg/t3code@main`, pushed 2026-12-13).

This document records (1) what t3code actually is, (2) how it maps onto our
project, (3) an honest feasibility assessment, and (4) a concrete plan for the
path I recommend. Nothing here is implemented yet.

---

## 1. What t3code is (study notes)

**T3 Code** — "the open-source control plane for coding agents." 98k stars,
MIT-licensed source, ~1.76 GB repo, TypeScript monorepo.

- **Purpose.** It runs *external coding agents* on your machine — Claude Code,
  Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx — and any
  [ACP](https://agentclientprotocol.com) (Agent Client Protocol) agent — and
  gives them one interface across desktop, web and phone. You start a thread at
  your desk and approve the next step from your phone.
- **It does NOT control the Hermes agent.** A code search for "hermes" returns
  only React Native's *Hermes JS engine* (lint rules, bytecode, babel config).
  There is no Hermes integration and the `hermes` CLI does not speak ACP.
- **Stack.** pnpm + vite-plus + **Effect-TS** + node 26. Desktop is **Electron**
  (`apps/desktop`), mobile is **native Swift (iOS) + Kotlin (Android)** shipped
  on the App Store / Play Store, plus a web app (`apps/web`, Astro/React) and a
  server (`apps/server`). Remote access rides **T3 Connect** (a company relay
  service), Tailscale, LAN pairing, or desktop-managed SSH.
- **Architecture** (`docs/internals/01_architecture.md`):
  - **Server** owns provider processes, terminals, Git, checkpoints, durable state.
  - **client-runtime** package: shared connection + domain state across web/desktop/mobile.
  - **contracts** package: a typed wire boundary; authentication on a socket does
    not authorize every method.
  - **provider-\*** packages: one adapter per agent protocol; orchestration reads
    capabilities, never provider names.
  - **Event-sourced orchestrator**: commands are decided as events without I/O;
    an `EventSink` commits events + projections + receipts + outbox effects in one
    DB transaction; an `EffectWorker` runs side effects after commit. Checkpoints
    use hidden git refs; thread settlement is server-owned.
- **Feature surface** (from `docs/README.md`): threads, permission modes
  (Supervised / Auto-accept edits / Auto / Full access), model switching
  mid-thread, cross-agent handoff, git worktrees + diff review + one-button
  commit/push/PR, built-in browser (≈120 MB headless Chromium), terminal, voice
  input, subagents/delegation, workflows, HTML/MCP-app renders, mobile
  notifications, i18n, guest links, secrets (1Password), linked environments,
  load balancing, activity log, diagnostics, telemetry, managed policy, and a
  `t3` CLI.

## 2. Mapping t3code ↔ our project

| Area | t3code | Us (VoiceAssistants) | Verdict |
|---|---|---|---|
| Agent controlled | Claude Code / Codex / ACP agents | **Hermes** via `hermes` CLI | **Mismatch** — t3code can't drive Hermes |
| Desktop GUI | Electron renderer | Tauri (Rust) + panel | Shared concept, different stack |
| Mobile GUI | Native Swift/Kotlin apps | Expo app + `mobileweb` browser app | Shared concept, different stack |
| Remote access | T3 Connect relay / Tailscale / LAN / SSH | LAN token pairing only | They have far more |
| Sessions/threads | ACP threads | Hermes sessions + transcripts | Shared concept |
| Chat composer | Yes | Yes (text chat) | Shared |
| Permission modes | Supervised/Auto/Full | run-budget + max-turns guardrails | **Gap** (theirs is richer) |
| Git worktree/diff/PR | Built in | none | **Gap** |
| Built-in browser / terminal / voice / workflows | Built in | none | **Gap** (large, different purpose) |
| Phone-exec sandbox | n/a (different model) | `phoneexec.mjs` + phone-run blocks | **Ours only** |
| Cron / gateway / profiles | n/a | Hermes cron + gateway + profiles | **Ours only** |

## 3. Honest feasibility assessment

A literal "substitute the same functionality of our implementation with theirs"
is **not advisable and not buildable/verifiable here**:

1. **Purpose mismatch.** t3code drives external coding agents over ACP. It has
   no Hermes support, and the `hermes` CLI is not an ACP agent. Swapping in their
   implementation would mean *abandoning Hermes control* — the core of this repo.
2. **Stack mismatch.** Effect-TS + pnpm + Electron + native Swift/Kotlin vs. our
   plain-Node-ESM + npm + Tauri + Expo. "Using theirs" means rewriting our entire
   toolchain and throwing away the working sidecar/panel/mobileweb/Expo code.
3. **Cannot be tested or CI'd in this environment.** Their mobile apps are native
   (no Xcode / Android SDK here), they depend on T3 Connect (a company relay we
   don't have), and the monorepo needs pnpm + node 26 + vite-plus. Our pipeline
   could not build, test, or pass CI against it.
4. **Trademark reality.** MIT covers *source code only*. t3code's `TRADEMARK.md`
   forbids using the T3 Code name/wordmark/logo/icons in any fork or redistribution
   and requires the fork to be "unofficial." So "we don't need to worry about
   copyright" is only half right: MIT **does** require preserving the copyright
   notice + license text for any t3code-derived code, and the **trademark** is
   separately protected. We must not brand anything as "T3 Code" or imply affiliation.

## 4. Recommended plan — Option A: adopt patterns + selected features

Keep our architecture (Hermes control + Tauri/Node sidecar + Expo/mobileweb) and
borrow what genuinely transfers. Each item is buildable and testable here and
keeps CI green. Ordered by value/risk.

- **A1. Typed wire contracts.** Adopt t3code's "contracts" boundary idea: a
  schema-validated envelope for every sidekick↔client message (we already have a
  `hermes_console` / `lan` protocol). Add runtime validation + a shared schema
  module + tests. *Low risk, high robustness value.*
- **A2. Permission modes for chat/exec.** Expose Supervised / Auto-accept /
  Full-access in the composer, mapped onto our existing `safety.mjs` gatekeeper +
  run guardrails. *Low risk, directly useful.*
- **A3. QR pairing + remote UX.** Upgrade LAN token pairing to a QR code (the
  phone scans instead of pasting), plus a "copy link" fallback. *Low risk.*
- **A4. Model/profile switching mid-thread.** Let the user switch Hermes profile
  (and model) from the composer, t3code-style. *Low risk.*
- **A5. Git workspace features.** For Hermes sessions that touch a repo: show a
  diff, and commit/push/open-PR buttons, using hidden-ref checkpoints. *Medium
  effort, high value.*
- **A6. Mobile notifications.** Push/local notification when a chat reply lands
  while the phone app is backgrounded. *Medium effort.*
- **A7. i18n + UI polish.** Adopt a translation layer and thread-sidebar/composer
  UX patterns adapted to mobileweb/panel. *Medium effort.*

Explicitly **out of scope** for Option A (different purpose/stack, or not
verifiable here): native Swift/Kotlin apps, T3 Connect relay, ACP providers,
built-in browser/voice/workflows, and any Effect-TS/pnpm/Electron rewrite.

## 5. Alternatives

- **Option B — bridge Hermes into t3code (become a t3code fork/adapter).** Write
  an ACP adapter for the `hermes` CLI, rebrand t3code per its trademark policy,
  and maintain it. *Big, risky, and not buildable/testable/CI-able here* (native
  mobile + company relay + pnpm/node26). Not recommended.
- **Option C — study only.** Produce a deep architecture/pattern report from
  t3code and change no code, to inform future decisions. *Safe, fast.*

## 6. Test / CI / push strategy (applies to any option)

- Unit tests per new module (node:test, matching the existing suite style).
- Integration tests for the protocol/LAN/contract changes (extend
  `test/lan.test.mjs`, `test/hermesconsole.test.mjs`).
- System/smoke test via the existing opt-in `hermes-smoke.manual.mjs`.
- `npm test` + `npm run format:check` green; CI matrix (windows/macos/ubuntu +
  mobile) green; then commit (`✨ [feat] …` convention) and push to `origin/main`.
- Preserve AGPL-3.0 on our code; if any t3code-derived code is copied, keep its
  MIT notice in `THIRD_PARTY_NOTICES.md` and never use t3code trademarks.

---

## 7. Scope addition (2026-12-13): the t3code interface + voice integration

User direction after choosing Option A: reproduce **t3code's interface** in our
project, and fold **our voice features** into it.

**What "the same interface" means here.** t3code's UI is React + Tailwind + its
own design system, woven through the Effect-TS monorepo; its components are not
portable code. We reproduce its *interface* — layout, interactions and look —
in our vanilla-JS stack (no t3code code is copied; the interface is re-implemented
from its documented structure):

- **Thread sidebar** — sessions as threads: profile filter, "New chat", newest
  first; in the desktop pane as the left column, in mobileweb as the root list
  (their compact model: list is the root, threads push pages).
- **Central thread view** — one thread at a time: message flow with working /
  thinking indicators, and a right-hand details column (session info; the git
  workspace view when a repo is configured).
- **Composer dock** — the t3code composer's shape: text input with the profile
  picker, the permission-mode picker (A2), the run-target toggle, send behavior,
  and a **voice-input button** wired to our speech pipeline.
- **Look** — t3code-style dark, dense, fast surfaces built on our existing token
  systems (`--hz-*`, `--ui-*`), not a replacement of them.

**Voice features folded in** (existing sidecar modules, untouched behavior):
`speech.mjs` + `voicemodel.mjs` (recognition), `speaker.mjs` + `voicestudio.mjs`
+ `fish.mjs` (TTS), plus the `voice-win` native helper. v1: a mic button in the
composer dictates into the input through the existing pipeline where a protocol
path exists (Web Speech API fallback in mobileweb), and replies can be read back
through the existing TTS. The main Jarvis UI's voice mode stays as it is.

**Revised order**: QR pairing → `permission.mjs` → interface redesign (pane +
mobileweb) → voice wiring → notifications → git workspace → permission gating →
verification, docs, commit, push.

## 8. Implementation status (2026-12-13)

All eight tasks are implemented, tested and documented:

- **QR pairing** — `lancontrol.mjs` renders the pairing URL as an inline SVG
  QR (`qrcode-generator@2.0.4`, MIT — see `THIRD_PARTY_NOTICES.md`) on enable
  and token reset only; the pane inlines it as a data URI next to the token
  and a Copy button. Status payloads never carry the token or QR.
- **Permission modes** — `permission.mjs` (sidecar) and `lib/perm.js`
  (mobileweb) mirror the same vocabulary: Supervised / Auto (default) / Full
  access. A mode only decides what each device confirms for itself;
  `safety.mjs` stays the final policy. Both composers carry the picker; the
  phone gates both exec paths (reply blocks and queued jobs) on it.
- **Interface** — the desktop pane was rebuilt as the t3code shell (thread
  sidebar, transcript + composer dock, details column with status, phone
  pairing, git workspace, profiles, cron); mobileweb gained the same
  composer dock (mode row + input row) and header notify toggle. No t3code
  code was copied (§7).
- **Voice** — the pane's mic arms one desktop listen (30 s window) and every
  assistant bubble carries read-aloud through the app's voice output, with
  typed `voice_off` / `voice_failed` errors when the helper is off; mobileweb
  uses the browser's Web Speech APIs (`lib/voice.js`). Dictation lands in the
  composer draft, never auto-sends.
- **Notifications** — `lib/notify.js` + the header toggle; a reply only
  notifies while the tab is hidden, permission is requested once, and an
  unsupported browser degrades quietly.
- **Git workspace** — `gitworkspace.mjs` (branch/ahead/behind, porcelain
  status, capped diff, commit / push / PR via fixed argv arrays, safety
  gatekeeper + mode confirmation) behind five `hermes_console` views and the
  pane's Workspace card. Scope decision: **no LAN git routes** — git writes
  stay on the desktop pane where the gate lives; the phone console remains
  conversation + exec-relay.
- **Permission gating** — done (see modes above); declined jobs are reported
  back to the queue as cancelled so it moves on.
- **Verification** — sidecar suite (`npm test`, incl. new `permission`,
  `gitworkspace`, voice-bridge cases), mobileweb suite (`npm test`, incl. new
  perm / voice / notify suites, now also a CI step), `format:check`, and the
  full CI matrix green before push.