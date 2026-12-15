# Agent console — user guide

The VoiceAssistants desktop app is **the Hermes agent's interface**: the chat — desktop, voice
loop and the phone — runs through the Hermes agent installed on the machine (the `hermes` CLI).
Hermes is the one backend: there is no provider rail and no second agent to pick. The console lives
in the panel's **Sessions** and **Chat** tabs; **Home** shows the agent at a glance and the
**Model** page carries the two picks that matter. The phone companion reaches the same agent over
your LAN, by voice or text.

Design background: the t3code-pattern adoption study
(`docs/T3CODE_STUDY_AND_ADOPTION_PLAN.md`).

## The agent status

The Sessions page opens with one status card: the Hermes CLI's presence dot and version. A missing
CLI shows its install hint instead of a spinner; nothing ever hangs on "Loading…".

Binaries outside PATH: `VOICEASSISTANTS_HERMES_BIN` points the probe at an explicit executable;
`VOICEASSISTANTS_HERMES_HOME` moves the data folder.

## Profiles

Hermes keeps one folder per profile (`hermes profile list`; the ◆ marks the CLI's current one).
The app carries a profile pick of its own — **the profile the chat answers as**:

- **Home** — the Hermes card carries the profile picker; the pick takes effect from the next
  turn on (desktop chat, the voice loop and the phone all follow it).
- **Model page** — the same picker, plus the model pick (the agent's catalog, fetched by
  `hermes model`; an empty catalog says so).
- **Sessions** — the sidebar's profile picker narrows the thread list to one profile (or shows
  every profile's, merged) and also picks the profile new chats use.

The pick defaults to the CLI's active profile; choosing a named profile pins it (`hermes
profile use` in a terminal does the same thing CLI-wide).

## Sessions — every thread, one list

The sidebar lists **every profile's** sessions merged newest-first, each row tagged with its
profile. Search filters by title or id; a profile whose store cannot be read is named in a warning
line instead of breaking the list. **+ New chat** starts a conversation on the picked profile; a
row's **×** deletes it (after a confirm); opening a thread hands over to the Chat tab. The
details column carries the agent's status, the phone connection (QR pairing), the git workspace
and the profiles.

## Chat — the conversation itself

Chat and session are one thing: open a thread (or start a new one) and it opens in the **Chat**
tab.

- Replies **stream in live** into the transcript, rendered as markdown.
- The composer carries the **dictation mic**, **read-aloud** on every reply, a **permission
  mode** picker and the **🔊 Voice** conversation loop: speak your message, hear the reply, and
  the mic re-arms by itself.
- The session **resumes across turns** — the CLI continues the exact session with `--resume`.
  Your message rides the CLI's stdin, never argv.
- The Chat tab follows the session the voice assistant is talking in.
- Hard guardrails: one run is capped at 300 s and 20 tool turns, and runs are serialized one at
  a time — the agent never runs two conversations at once. A failed send comes back as a typed
  error state; it never wedges the chat.

## Home — the agent at a glance

The Home page carries a **Hermes** card: whether the gateway is running (its PID and ticker
heartbeat), the profile pick, the model in use, and the recent sessions across every profile
(title, profile, last active). The action row greets the current profile — a **Show `<profile>`**
button brings the window forward. It refreshes with the panel state; a stopped gateway still
answers turns — only the agent's own scheduled jobs wait for it.

## Model — the two picks

The Model page is the Hermes pick and nothing else: which **profile** answers the chat, and which
**model** it runs on inside that profile (the agent's catalog, fetched by `hermes model` once; an
empty catalog says so). This app is that agent's interface — one agent to configure.

## Voice

The console folds the app's voice features into the composer: dictation arms one listen through
the app's voice helper and the transcript lands in the draft; every reply carries a read-aloud
button; the 🔊 loop speaks each reply and re-arms the mic. The reply voice comes from the unified
**Choose a voice** picker on the Speaking page — Fish Audio (the look's voice or your clone),
Gemini's 30 presets or VoiceStudio (a free engine that runs on this computer) — with a
reply-volume slider. See the README's [Voice](../README.md#voice) section.

## The phone

The phone companion (browser at `http://<desktop-ip>:8742/m/`, QR pairing, or the Tauri 2 mobile
app) reaches the same agent: sessions across every profile — open a transcript to read it, rename
it or delete it — the profile pick in the chat composer, dictation and read-aloud via the
browser's Web Speech APIs, and notifications when a reply lands while the tab is hidden. Pairing
walkthrough: [docs/HERMES_CONSOLE.md](HERMES_CONSOLE.md).

## How it is wired

```
panel (Sessions + Chat tabs, Home, Model) ──agent_console──────────────▶ sidekick
phone (LAN /m)                            ──/api/agents/*────────────▶ lan.mjs
                                            both ──▶ agentregistry ──▶ agenthermes ──▶ hermes.mjs ──▶ hermes CLI
```

- `showcase/tauri/sidecar/agentregistry.mjs` — the registry: the one descriptor (Hermes),
  capabilities, detection, routing.
- `agenthermes.mjs` — the adapter: sessions, transcripts, chat, status, profiles, plus the
  MCP/connector tables; a missing binary is a typed `provider_missing` with the install hint.
- `agentconsole.mjs` — the panel protocol (`agent_console` in, `{kind:'agents'}` out); the legacy
  `hermes_console` route keeps answering untouched.
- `hermesengine.mjs` / `agentstream.mjs` — the chat engine: `hermes chat -Q --format
  stream-json` turns streamed live into the panel, the session resumed with `--resume`, `-p`
  profile and `-m` model; the voice path rides the same engine.
- `hermes.mjs` — the CLI layer: profiles, sessions, transcripts and status browsing plus the
  write paths (chat, session delete, session rename). Env overrides: `VOICEASSISTANTS_HERMES_BIN`,
  `VOICEASSISTANTS_HERMES_HOME`.
- `sidekick.mjs` — the Home card's snapshot (gateway + recent sessions).
- `lan.mjs` — `/api/agents/providers`, `/api/agents/<id>/<view>` and the serialized chat write
  plus the session delete/rename routes; `/api/hermes/*` stays as the legacy alias.

Safety is unchanged: every write path still rides `safety.mjs`, the git gate stays on the desktop
pane, and chat runs stay serialized and budgeted.

## Testing

```bash
cd showcase/tauri/sidecar
npm test                                   # unit + integration, incl. the agent modules
node test/agent-smoke.manual.mjs           # system smoke: real sidekick, real CLIs when present
cd ../../mobileweb && npm test             # the phone web UI, incl. the agents API helpers
```