# Agents Console — user guide

The VoiceAssistants desktop app is **the Hermes agent's interface**: the chat — desktop, voice
loop and the phone — runs through the Hermes agent installed on the machine. The **Agents** tab
is its console (threads, cron, skills, artifacts, voice chat), and the rest of the app shows the
agent's state: which profile answers, what it remembers, what it can do and what it has done.
The phone companion reaches the same agent over your LAN, by voice or text.

Other agent CLIs (Codex, Claude Code, the Antigravity CLI) are no longer wired in; the registry
shape (`showcase/tauri/sidecar/agentregistry.mjs`) stays so a future version can add providers
without touching the UI, the LAN API or the phone.

Plan and design rationale: `docs/AGENT_MIDDLEWARE_PLAN.md`; the Hermes-console history and the
t3code pattern adoption: `docs/HERMES_CONSOLE_PLAN.md`, `docs/T3CODE_STUDY_AND_ADOPTION_PLAN.md`.

## The agent status

The Agents page opens with one status pill: the Hermes CLI's presence dot and version. A missing
CLI shows its install hint instead of a spinner; nothing ever hangs on "Loading…".

Binaries outside PATH: `JARVIS_HERMES_BIN` points the probe at an explicit executable;
`JARVIS_HERMES_HOME` moves the data folder.

## Profiles

Hermes keeps one folder per profile (`hermes profile list`; the ◆ marks the CLI's current one).
The app carries a profile pick of its own — **the profile the chat answers as**:

- **Home** — the Hermes card carries the profile picker; the pick takes effect from the next
  turn on (desktop chat, the voice loop and the phone all follow it).
- **Model page → Hermes tab** — the same picker, plus the model pick (the agent's catalog, see
  below) and the way back to the app's own models.
- **Agents page** — the sidebar's Profile filter browses one profile's threads (or every
  profile's, merged) and the chat started there follows the filter.

The pick defaults to the CLI's active profile; choosing a named profile pins it (`hermes
profile use` in a terminal does the same thing CLI-wide).

## What the Agents page shows

- **Sessions** — the agent's recent conversations, newest first; every profile's store merged
  (the sidebar filter narrows it). Opening one shows the transcript; **New chat** starts a
  conversation on the picked profile.
- **Cron** — the profile's scheduled jobs (`hermes cron list`), with state, schedule and last
  run; a job's detail carries its run history.
- **Skills** — the profile's installed skills (`hermes skills list`).
- **Artifacts** — the folders the agent's recent sessions worked in, each counting its sessions.
- **Chat** — the composer under the conversation: dictation mic, read-aloud on every reply,
  permission mode, run-target toggle (🖥 Desktop / 📱 Phone) and the **🔊 Voice** conversation
  loop — speak your message, hear the reply, and the mic re-arms by itself. Chat resumes the
  session across turns.

## Home — the agent at a glance

The Home page carries a **Hermes agent** card: whether the gateway is running (its PID and
ticker heartbeat), the profile pick, the model in use, and the recent sessions across every
profile (title, profile, last active). It refreshes with the panel state; a stopped gateway still
answers turns — only scheduled jobs wait for it.

## Memory — the agent's own memory

The Memory page's **Agent memory** tab reads the picked profile's `MEMORY.md` (the long-term
memory the agent keeps for itself) and shows it as-is. The app's own tabs — What I remember and
Commitments — keep working underneath.

## Abilities — what the agent can do

Each Abilities tab leads with the picked profile's own data, read on demand:

- **Skills** — the profile's installed skills as a list (name, category, source, trust, status).
- **Connections** — the apps the profile connects through (`hermes connectors list`) and its MCP
  servers (`hermes mcp list`).
- **Routines** — the profile's cron jobs with their summary (how many, how many active).

The app's own pieces (learned how-tos, its MCP connections, its scheduled jobs and routines)
follow below each tab, unchanged.

## The chat's backend (Model page)

**When nothing is picked and Hermes is installed, the chat runs through Hermes by default** —
this app is that agent's interface. The **Model** page's **Hermes** tab shows the agent's
presence, its model catalog (fetched by `hermes model` once; an empty catalog says so) and the
two picks: the **profile** the chat answers as and the **model** it runs on inside that profile.
**Back to app models** forces the app's own provider models (the Default tab), which keep working
exactly as before; with no Hermes installed and nothing picked, the chat behaves exactly as it
always did.

## The phone

The phone companion (browser at `http://<desktop-ip>:8742/m/`, QR pairing, or the installed
Expo app) reaches the same agent: sessions, profiles, cron, status, the profile pick in the chat
composer, dictation and read-aloud via the browser's Web Speech APIs, and notifications when a
reply lands while the tab is hidden.

## How it is wired

```
panel (Agents page, Home, Model, Memory, Abilities) ──agent_console / hermemem / hermes_abilities──▶ sidekick
phone (LAN /m)                                     ──/api/agents/*──────────────────────────────▶ lan.mjs
                                                     both ──▶ agentregistry ──▶ agenthermes ──▶ hermes.mjs ──▶ hermes CLI
```

- `showcase/tauri/sidecar/agentregistry.mjs` — the registry: the one descriptor, capabilities,
  detection, routing.
- `agenthermes.mjs` — the adapter: sessions, transcripts, cron, skills, artifacts, chat, status,
  profiles, plus the MCP/connector tables; a missing binary is a typed `provider_missing` with
  the install hint.
- `agentconsole.mjs` — the panel protocol (`agent_console` in, `{kind:'agents'}` out); the
  legacy `hermes_console` route keeps answering untouched.
- `agentbackends.mjs` / `hermesengine.mjs` — the Model page's backend snapshot (detection, the
  catalog models, the profiles) and the Hermes chat engine (stream-json turns, session resume,
  `-p` profile, `-m` model).
- `sidekick.mjs` — the Home card's snapshot (gateway + recent sessions), the `hermemem` route
  (a profile's MEMORY.md) and the `hermes_abilities` route (skills / connections / cron jobs).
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