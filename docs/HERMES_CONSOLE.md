# Hermes Management Console — user guide

The Hermes console lets you watch, browse and **talk to** your Hermes agents
from the Jarvis desktop app and from your phone: profiles, past sessions (with
transcripts), cron jobs and their run history, gateway status — plus a
Hermes-style text chat. Browsing is **read-only**; the one write path is the
text chat, which creates or resumes Hermes sessions and changes nothing else.
Everything goes through the `hermes` CLI installed on the desktop (fixtures
pinned to v0.23.0 output).

Plan and design rationale: `docs/HERMES_CONSOLE_PLAN.md`.

## Pieces

| Piece            | Where                                                  | What it does                                                                                                                                                                                 |
| ---------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data layer       | `showcase/tauri/sidecar/hermes.mjs`                    | Runs the `hermes` CLI — read-only browsing (profiles, sessions, cron, runs, status, export) plus the chat write path (`chatSend`). Env overrides: `JARVIS_HERMES_BIN`, `JARVIS_HERMES_HOME`. |
| Console protocol | `showcase/tauri/sidecar/hermesconsole.mjs`             | Maps `hermes_console` panel messages to `{type:'panel', msg:{kind:'hermes', …}}` replies; CLI failures become typed error states, never crashes.                                             |
| LAN server       | `showcase/tauri/sidecar/lan.mjs`                       | JSON API under `/api/*` plus the mobile web UI at `/m`. Bearer pairing token for non-loopback clients; loopback is exempt.                                                                   |
| LAN toggle       | `showcase/tauri/sidecar/lancontrol.mjs`                | The panel's "Allow phone connection" lifecycle: start/stop the server on `0.0.0.0:8742`, persist the token in the data dir, hand it out exactly once.                                        |
| Desktop pane     | `showcase/panel/hermes-console.js`, `hermes-theme.css` | The "Hermes" page in the desktop panel, themed with the Hermes desktop's light tokens.                                                                                                       |
| Mobile web UI    | `showcase/mobileweb/`                                  | The phone interface (Sessions / Profiles / Cron / Status), served at `/m`, bundled into the desktop build by `showcase/tauri/build.sh`.                                                      |
| Native app       | `mobile/`                                              | The revived Jarvis Console Expo app: Connect screen, console WebView, status screen. See `mobile/README.md`.                                                                                 |

## All sessions, merged

The sessions list in the desktop pane and on the phone shows **every
profile's** sessions merged newest-first: the desktop queries
`hermes sessions list` per profile, tags each row with its profile name and
dedupes by id. Opening a session searches every profile's store for the id,
so transcripts load no matter which profile holds them. A profile whose store
cannot be read is named in a warning line instead of breaking the list.
Picking one profile in the pane — or `?profile=` on the LAN API — narrows the
list to that store; the phone's filter chips narrow the merged list client-side.

## Text chat with your agents

Every agent you can see is one you can message:

- **Desktop pane**: open a session in the Sessions tab and type in the
  composer under its transcript — the CLI resumes that exact session. **New
  chat** (next to the profile picker) starts a fresh conversation; pick the
  profile first if you have more than one.
- **Phone**: **New chat** on the Sessions screen (with a profile picker), or
  the composer at the bottom of any open session.

How it works: the message is sent to `hermes chat -Q --format text` with the
text on stdin (never shell-interpreted), a new conversation stored with the
`cli` source so it shows up in the sessions list like any other, and an
existing one continued with `--resume <session id>`. Hard guardrails: one run
is capped at 300 s (`--run-budget`) and 20 tool turns (`--max-turns`); the
process timeout adds a 60 s margin. On the LAN API the chat is the **only**
write route (`POST /api/hermes/chat`, 64 KB body cap) and runs are serialized
one at a time — several phones can queue messages, but the agent never runs
two conversations at once. Replies that fail come back as typed error states
in the UI, and a failed send never wedges the queue.

## Pairing your phone

1. On the desktop, open the panel's **Hermes** page and turn on **Allow phone
   connection**. The pane shows the pairing token **once** (plus a Copy
   button) and the address to open on the phone — `http://<desktop-lan-ip>:8742/m/`.
2. On the phone, open that address in the browser, or in the Jarvis Console
   app enter the desktop address and paste the token on the **Connect**
   screen. In the browser the token travels as a URL fragment (`#token=***`)
   and is moved into sessionStorage immediately, then stripped from the URL.
3. Loopback connections on the desktop itself never need the token. Turning
   the toggle off stops the server; **Reset token** issues a fresh one.

Security notes: the token is stored in the data dir (`lan-token.json`), never
appears in log lines or status payloads, and non-loopback requests without a
valid Bearer token get a 401. LAN http is only ever accepted for private
ranges on the app side (`mobile/README.md`). The documented upgrade path is
an HTTPS origin (for example a Tailscale name).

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
# Add JARVIS_SMOKE_CHAT=1 to also run one real model round-trip through the
# chat view (slower; costs one tiny agent run).
JARVIS_SMOKE_CHAT=1 node test/hermes-smoke.manual.mjs

# Mobile app checks (what the CI mobile job runs)
cd mobile && npm ci && npm test && npm run typecheck && npx eslint .
# Mobile web UI unit tests
cd showcase/mobileweb && npm test
```

## Building

- Desktop: `showcase/tauri/build.sh` — copies the panel and `mobileweb/` into
  `dist/`, bundles the sidecar (the mobile UI lands beside `sidekick.mjs`;
  `JARVIS_MOBILEWEB` overrides the location).
- iOS (Sidestore, no App Store): `cd mobile && python scripts/build_native.py
ios` on macOS with Xcode → unsigned IPA → sideload with Sidestore, which
  re-signs on-device. `app.json` declares the local-networking ATS exception
  so LAN http works.
- Android: `python scripts/build_native.py android` with the Android SDK and
  JDK 17 → release APK. Native builds are not run in CI (no SDK runners);
  CI runs the mobile checks job instead.

## Known limits

- **Voice parity is not implemented** (plan P6, deliberately last and
  feature-flagged). The mobile app keeps the archived console's microphone
  permission flow, but the desktop voice bridge for phone conversations is
  future work; text chat (above) covers conversing with the agents today.
- Chat runs are one-shot per message: the UI shows a "Thinking…" bubble and
  the reply arrives when the agent finishes (no token streaming).
- The parsers are pinned to hermes CLI **v0.23.0** output shapes; a CLI
  upgrade needs its fixtures re-checked (`test/hermes.test.mjs` is the
  source of truth).
- Native iOS/Android builds need their SDKs; everything else (tests,
  typecheck, lint, formatting, the desktop build) runs anywhere Node does.

## Troubleshooting

- **"Hermes not found"** in the pane or phone Status view: the `hermes` CLI
  is not installed on the desktop (or not on PATH for the sidekick process).
- **Port already in use**: the LAN server fails to bind; the pane shows the
  error. Another process owns 8742 — stop it or change `DEFAULT_PORT` in
  `lancontrol.mjs`.
- **"Pairing required" on the phone**: the token is missing or was reset.
  Re-open the Hermes pane on the desktop and copy the current token (Reset
  token shows a new one).
- **Phone cannot reach the desktop**: both devices must share the LAN; the
  app only accepts plain-http desktop addresses for private ranges
  (192.168._, 10._, 172.16–31.*). Check the desktop firewall allows the port.
