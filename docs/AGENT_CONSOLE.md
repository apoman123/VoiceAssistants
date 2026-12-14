# Agents Console — user guide

The VoiceAssistants desktop app is a **middleware layer for agents**, not an agent itself.
Whatever agent CLI you have installed on the machine — Hermes, Codex, Claude Code, the
Antigravity CLI (agy) — shows up in the **Agents** tab as a provider you can pick, browse and
talk to. The phone companion reaches the same agents over your LAN, by voice or text.

Plan and design rationale: `docs/AGENT_MIDDLEWARE_PLAN.md`; the Hermes-console history and the
t3code pattern adoption: `docs/HERMES_CONSOLE_PLAN.md`, `docs/T3CODE_STUDY_AND_ADOPTION_PLAN.md`.

## The provider rail

The Agents page opens with a rail: one pill per provider, its presence dot green when the CLI
(or data folder) is installed. Picking a pill makes that provider the page's voice — the thread
sidebar, the conversation and the details column all belong to it. A provider that is not
installed shows its install hint instead of a spinner; nothing ever hangs on "Loading…".

| Provider            | Detected by                    | Sessions | Transcripts | Cron | Skills | Artifacts | Chat            |
| ------------------- | ------------------------------ | -------- | ----------- | ---- | ------ | --------- | --------------- |
| Hermes Agent        | `hermes` CLI (v0.23.0 pinned)  | yes      | yes         | yes  | yes    | yes       | yes (resume)    |
| Codex               | `codex` CLI / `~/.codex`       | yes      | yes         | —    | —      | yes       | one-shot v1     |
| Claude Code         | `claude` CLI / `~/.claude`     | yes      | yes         | —    | yes    | yes       | one-shot v1     |
| Antigravity (agy)   | `agy` CLI                      | pending  | pending     | —    | —      | —         | pending         |

"Pending" means the binary is detectable but its output shapes are not pinned against fixtures
yet — the adapter answers a typed unsupported state until they are. Adding a provider is one
descriptor + one adapter module in `showcase/tauri/sidecar/agentregistry.mjs` and friends; the
UI, the LAN API and the phone pick it up automatically.

Binaries outside PATH: `JARVIS_HERMES_BIN`, `JARVIS_CODEX_BIN`, `JARVIS_CLAUDE_BIN`,
`JARVIS_AGY_BIN` point the probes at an explicit executable; `JARVIS_HERMES_HOME`,
`JARVIS_CODEX_HOME` and `JARVIS_CLAUDE_HOME` move the data folders.

## What each provider shows

- **Sessions** — the agent's recent conversations, newest first. Hermes merges every profile's
  store (the profile filter narrows it); Codex reads its `sessions/` rollouts; Claude Code reads
  its `projects/` transcripts. Opening one shows the transcript.
- **Cron** — Hermes' scheduled jobs (`hermes cron list`), with state, schedule and last run.
  Other agents answer an honest "no cron of its own" — the project's own scheduled jobs are in
  the **Jobs (this app)** card.
- **Skills** — the agent's installed skills (Hermes' `skills list` table, Claude Code's
  `~/.claude/skills/*/SKILL.md`). The app's own learned skills are in **Skills (this app)**.
- **Artifacts** — the folders the agent's recent sessions worked in, each counting its sessions.
- **Chat** — the composer under the conversation: dictation mic, read-aloud on every reply,
  permission mode, run-target toggle (🖥 Desktop / 📱 Phone) and the **🔊 Voice** conversation
  loop — speak your message, hear the reply, and the mic re-arms by itself. Hermes chat resumes
  the session; one-shot providers keep the exchange in the pane until you reload.

## The details column

Provider status, the **Phone connection** card (LAN toggle, one-time pairing token, QR), the
**Workspace** card (git branch, review diff, commit / push / open PR — safety-gated, each write
rides the permission mode), plus the project's own **Jobs** and **Skills** cards.

## The phone

The phone companion (browser at `http://<desktop-ip>:8742/m/`, QR pairing, or the installed
Expo app) gained an **Agents** tab: the same rail, each provider's sessions / cron / skills /
artifacts, and a chat composer whose **Agent** picker switches the backend — dictation and
read-aloud use the browser's Web Speech APIs, notifications fire when a reply lands while the
tab is hidden. The legacy Hermes screens (Sessions / Profiles / Cron / Status) keep working
unchanged.

## The chat's backend (Model page)

This app is the Hermes agent's interface: **when nothing is picked and Hermes is installed, the
chat — desktop, voice loop and the phone — runs through Hermes by default.** The **Model** page's
**Agents** tab shows the agents installed on this computer and the models each can answer on. The
list follows the account — Codex's models are its account's catalog (`codex debug models`) and
show **only while Codex is signed in**; a signed-out agent says so instead of hiding its models
silently. Hermes lists its own model catalog (fetched by `hermes model` once).

Picking a model switches the **chat's backend** explicitly: from the next turn on, the
conversation runs through that agent — the Hermes engine (`hermes chat --format stream-json`,
the session resumed across turns, its own tools and skills) or the Codex agent (headless, its own
sign-in). The active agent carries a lit dot. **Back to app models** forces the app's own
provider models (the Default tab), which keep working exactly as before; with no Hermes installed
and nothing picked, the chat behaves exactly as it always did.

## How it is wired

```
panel (Agents page) ──agent_console──▶ sidekick ──▶ agentregistry ──▶ adapters
phone (LAN /m)      ──/api/agents/*──▶ lan.mjs   ──┘        (hermes · codex · claude · agy)
```

- `showcase/tauri/sidecar/agentregistry.mjs` — the registry: descriptors, capabilities,
  detection, routing.
- `agenthermes.mjs` / `agentcodex.mjs` / `agentclaude.mjs` / `agentagy.mjs` — one adapter per
  provider; a missing binary is a typed `provider_missing` with the install hint.
- `agentconsole.mjs` — the panel protocol (`agent_console` in, `{kind:'agents'}` out); the
  legacy `hermes_console` route keeps answering untouched.
- `agentbackends.mjs` / `hermesengine.mjs` — the Model page's backend snapshot (detection plus
  each account's models) and the Hermes chat engine (stream-json turns, session resume).
- `lan.mjs` — `/api/agents/providers`, `/api/agents/<id>/<view>` and the serialized
  `POST /api/agents/<id>/chat`; `/api/hermes/*` stays as the legacy alias.

Safety is unchanged: every write path still rides `safety.mjs`, the git gate stays on the
desktop pane, the phone-exec relay never reaches the agent, and chat runs stay serialized and
budgeted.

## Testing

```bash
cd showcase/tauri/sidecar
npm test                                   # unit + integration, incl. the agent modules
node test/agent-smoke.manual.mjs           # system smoke: real sidekick, real CLIs when present
cd ../../mobileweb && npm test             # the phone web UI, incl. the agents API helpers
cd ../../mobile && npm test && npm run typecheck && npx eslint .   # the Expo app
```