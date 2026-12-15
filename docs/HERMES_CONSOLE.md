# Hermes console — how it works

The Hermes console is the app's other half: watch, browse and **talk to** your Hermes agent from
the VoiceAssistants desktop app and from your phone. The desktop pane is laid out like
[t3code](https://github.com/pingdotgg/t3code): a thread sidebar, the open conversation with a
composer dock, and a details column (status, phone pairing with QR, git workspace, profiles).
Both consoles carry voice (dictation into the composer, read-aloud of replies) and a
permission-mode picker — and the phone adds a notification when the agent replies. Browsing is
**read-only**; the write paths are the text chat (which creates or resumes Hermes sessions), the
session delete/rename writes, and the git workspace writes (commit / push / open PR, each
safety-gated). Everything goes through the `hermes` CLI installed on the desktop (fixtures pinned
to v0.23.0 output).

Design background: the t3code-pattern adoption (interface, permission modes, git workspace, QR
pairing, notifications): `docs/T3CODE_STUDY_AND_ADOPTION_PLAN.md`.

## Pieces

| Piece | Where | What it does |
| ---------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data layer | `showcase/tauri/sidecar/hermes.mjs` | Runs the `hermes` CLI — read-only browsing (profiles, sessions, runs, status) plus the write paths (`chatSend`, `deleteSession`, `renameSession`). Env overrides: `VOICEASSISTANTS_HERMES_BIN`, `VOICEASSISTANTS_HERMES_HOME`. |
| Chat engine | `showcase/tauri/sidecar/hermesengine.mjs`, `agentstream.mjs` | `hermes chat -Q --format stream-json`: the turn spawns with the query on stdin and its events stream back live; the session resumes with `--resume`, `-p` profile, `-m` model. The voice path rides the same engine. |
| Console protocol | `showcase/tauri/sidecar/agentconsole.mjs` | Maps `agent_console` panel messages to `{kind:'agents'}` replies; CLI failures become typed error states, never crashes. The legacy `hermes_console` route (`hermesconsole.mjs`) keeps answering. |
| LAN server | `showcase/tauri/sidecar/lan.mjs` | JSON API under `/api/*` plus the mobile web UI at `/m`. Bearer pairing token for non-loopback clients; loopback is exempt. |
| LAN toggle | `showcase/tauri/sidecar/lancontrol.mjs` | The panel's "Allow phone connection" lifecycle: start/stop the server on `0.0.0.0:8742`, persist the token in the data dir, hand it out exactly once — as text and as a scannable QR. |
| Permission modes | `showcase/tauri/sidecar/permission.mjs`, `showcase/mobileweb/lib/perm.js` | The Supervised / Auto / Full vocabulary shared by both consoles (same contract). A mode only decides what each device confirms for itself — the safety gatekeeper stays authoritative. |
| Git workspace | `showcase/tauri/sidecar/gitworkspace.mjs` | Branch state, review diff and the commit / push / PR writes behind the pane's Workspace card. Argv-only, safety-gated, mode-confirmed. Env override: `VOICEASSISTANTS_GIT_REPO`. |
| Desktop pane | `showcase/panel/agents-console.js`, `agents-theme.css` | The Sessions and Chat tabs in the desktop panel: thread sidebar, conversation with a composer dock (permission mode, mic, voice loop), details column — themed with the Hermes desktop's light tokens. |
| Mobile web UI | `showcase/mobileweb/` | The phone interface (Home / Sessions / Profiles / More plus the chat dock with dictation, read-aloud and notifications), served at `/m`, bundled into the desktop build by `showcase/tauri/build.sh`. |
| Mobile app | `showcase/mobile-tauri/` | The Tauri 2 mobile app: the same frontend in an Android/iOS shell, built by GitHub Actions (the Mobile Release workflow); iOS installs via SideStore re-signing. See `sidestore/README.md`. |

## All sessions, merged

The sessions list in the desktop pane and on the phone shows **every profile's** sessions merged
newest-first: the desktop queries `hermes sessions list` per profile, tags each row with its
profile name and dedupes by id. Opening a session searches every profile's store for the id, so
transcripts load no matter which profile holds them. A profile whose store cannot be read is named
in a warning line instead of breaking the list. Picking one profile in the pane — or `?profile=`
on the LAN API — narrows the list to that store; the phone's profile filter narrows the merged
list client-side.

## Text chat

Every session you can see is one you can message:

- **Desktop pane**: open a session in the Sessions tab and it opens in the Chat tab — type in the
  composer under its transcript and the CLI resumes that exact session. **New chat** (next to the
  profile picker) starts a fresh conversation; pick the profile first if you have more than one.
  Replies stream in live.
- **Phone**: **New chat** on the Sessions screen (with a profile picker), or the composer at the
  bottom of any open session.

How it works: the message is sent to `hermes chat -Q --format stream-json` with the text on stdin
(never shell-interpreted) and the reply streams back event by event; a new conversation is stored
with the `cli` source (`--source cli`) so it shows up in the sessions list like any other — and in
the Hermes desktop GUI — and an existing one is continued with `--resume <session id>`. Hard
guardrails: one run is capped at 300 s (a process timeout — the hermes gateway rejects a
`--run-budget` flag) and 20 tool turns (`--max-turns`, tagged only on a brand-new session: the
gateway rejects it on resume). On the LAN API the writes are the chat (`POST /api/hermes/chat`)
and the session delete / rename routes; chat runs are serialized one at a time — several phones
can queue messages, but the agent never runs two conversations at once. Replies that fail come
back as typed error states in the UI, and a failed send never wedges the chat.

## Permission modes

Every composer carries a **Mode** picker — Supervised, Auto (the default) or Full access —
mirrored by the sidecar (`permission.mjs`) and the phone (`lib/perm.js`, same contract). A mode
never relaxes the safety rules: it only decides what each device confirms for itself.

- **Supervised** — every git change confirms on the pane.
- **Auto** — the default; git changes still confirm.
- **Full access** — commits go through without asking; pushes and pull requests still confirm.

The pick persists per tab on the phone and rides along with every git write. `needs_confirm` is a
UI state resolved by asking again with Confirm — never a bypass — and the desktop's command
gatekeeper (`safety.mjs`) stays the final policy for every write.

## Git workspace

The pane's **Workspace** card reads the repository (`VOICEASSISTANTS_GIT_REPO`, defaulting to the
sidekick's folder) and offers what t3code's git view offers: branch with ahead/behind, the
changed-files list, a review diff, and the three write actions — **Commit**, **Push** and **Open
PR** (the PR title rides the commit-message box). Writes run through `gitworkspace.mjs`: only
fixed argv arrays ever reach a process (no shell, no user-built command strings), the safety
gatekeeper's BLOCK verdict is final, and the permission mode decides whether the write asks first.
Git writes stay on the desktop pane — the phone console is for conversations, and the gate lives
where the desktop does.

## Voice

Both consoles fold the project's voice features into the t3code-style composer:

- **Desktop pane** — the mic button arms one listen through the app's voice helper; the transcript
  lands in the composer draft (30 s timeout, typed error states). Every assistant bubble carries a
  read-aloud button that speaks the reply through the app's voice output. The **🔊 Voice** toggle
  turns the composer into a conversation loop: speak, hear the reply, and the mic re-arms by
  itself. Both need the desktop's voice enabled; when it is off the controls report that instead
  of failing silently.
- **The reply voice** — one **Choose a voice** picker on the Speaking page spans the engines:
  Fish Audio (the look's voice or your cloned one), Gemini's 30 presets and VoiceStudio, a free
  engine that runs on this computer. A reply-volume slider scales them all, and a reply voice can
  be cloned from an uploaded 10–60 second audio sample (Fish Audio does the cloning).
- **Phone** — dictation and read-aloud use the browser's own Web Speech APIs (`lib/voice.js`):
  the mic appends final transcripts to the composer, and 🔊 on an assistant bubble speaks it. The
  microphone permission prompt only fires when you tap the mic; a browser without the APIs shows
  the controls disabled.
- **Notifications** — the phone header's toggle asks the browser for notification permission once;
  from then on a reply that lands while the tab is hidden phones the device (`lib/notify.js`, flag
  persisted per tab).

## Pairing your phone

1. On the desktop, open the **Sessions** page and turn on **Allow phone connection** (the Phone
   connection card in the details column). The pane shows the pairing token **once** (plus a Copy
   button), a **QR code** of the same pairing URL, and the address to open on the phone —
   `http://<desktop-lan-ip>:8742/m/`.
2. On the phone, open that address in the browser, **scan the QR** with the phone camera, or in
   the mobile app enter the desktop address and paste the token on the **Connect** screen. In the
   browser the token travels as a URL fragment (`#token=<paste>`) and is moved into sessionStorage
   immediately, then stripped from the URL. The QR is generated only when the connection is
   enabled or the token is reset — never in status payloads.
3. Loopback connections on the desktop itself never need the token. Turning the toggle off stops
   the server; **Reset token** issues a fresh one.

Security notes: the token is stored in the data dir (`lan-token.json`), never appears in log lines
or status payloads, and non-loopback requests without a valid Bearer token get a 401. LAN http is
only ever accepted for private ranges on the app side
(`showcase/mobileweb/README.md`). The documented upgrade path is an HTTPS origin (for example a
Tailscale name).

## Testing

```bash
# Sidecar unit + integration tests (hermes parsing, LAN server, protocol, toggle)
cd showcase/tauri/sidecar && npm test
# Formatting gate (CI runs this too)
npm run format:check
# System smoke: spawns the real sidekick with an isolated data dir and drives
# the console protocol over stdin. Uses the installed hermes CLI when present;
# otherwise asserts the typed hermes_missing error state. Not part of npm test.
node test/hermes-smoke.manual.mjs
# Add VOICEASSISTANTS_SMOKE_CHAT=1 to also run one real model round-trip through the
# chat view (slower; costs one tiny agent run).
VOICEASSISTANTS_SMOKE_CHAT=1 node test/hermes-smoke.manual.mjs

# Mobile web UI unit tests (CI runs this too)
cd showcase/mobileweb && npm test
```

## Building

- Desktop: `showcase/tauri/build.sh` — copies the panel and `mobileweb/` into `dist/`, bundles the
  sidecar (the mobile UI lands beside `sidekick.mjs`; `VOICEASSISTANTS_MOBILEWEB` overrides the
  location).
- Mobile: the Tauri 2 app is built by GitHub Actions, not by hand — the **Mobile Release** workflow
  attaches `hermes-mobile.apk` (debug-signed) and `hermes-mobile.ipa` (unsigned) plus
  `hermes-source.json` to a `v*` tag release or a rolling `mobile-latest` pre-release. SideStore
  re-signs the .ipa on-device with a free Apple ID (see `sidestore/README.md`).

## Known limits

- **Voice depends on the platform**: the pane's dictation and read-aloud need the desktop app's
  voice enabled (the same switch as voice replies); the phone's depend on the browser's Web
  Speech APIs and a microphone permission you grant on first tap. The Tauri mobile shell embeds
  the same web UI, so it inherits the browser behaviour.
- **Notifications** are the phone browser's: the header toggle asks once for permission, and a
  reply only phones the device while the tab is hidden.
- Chat runs are serialized: a reply streams live, but the agent never runs two conversations at
  once — messages queued from several devices wait their turn.
- The parsers are pinned to hermes CLI **v0.23.0** output shapes; a CLI upgrade needs its fixtures
  re-checked (`test/hermes.test.mjs` is the source of truth).
- Mobile builds run on GitHub Actions (Android SDK / Xcode runners); everything else (tests,
  formatting, the desktop build) runs anywhere Node does.

## Troubleshooting

- **"Hermes not found"** in the pane or phone: the `hermes` CLI is not installed on the desktop
  (or not on PATH for the sidekick process).
- **Port already in use**: the LAN server fails to bind; the pane shows the error. Another process
  owns 8742 — stop it or change `DEFAULT_PORT` in `lancontrol.mjs`.
- **"Pairing required" on the phone**: the token is missing or was reset. Re-open the Sessions
  page on the desktop and copy the current token (Reset token shows a new one).
- **Phone cannot reach the desktop**: both devices must share the LAN; the app only accepts
  plain-http desktop addresses for private ranges (192.168._, 10._, 172.16–31.*). Check the
  desktop firewall allows the port.