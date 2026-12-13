# Mobile web UI

The phone half of the Hermes console: a dependency-free static web app (plain ES modules, no
build step, no framework) served by the desktop's LAN server at `/m` and bundled into the desktop
build by `showcase/tauri/build.sh`.

## What it does

- **Sessions** — every Hermes profile's sessions merged newest-first; profile chips narrow the
  list; open a transcript to read it.
- **Chat** — a Hermes-style composer under every open session, plus a `#/chat` view with a
  profile picker for a fresh conversation. Replies are one-shot; the message rides the desktop's
  stdin transport, never argv. The composer's mode row carries the **permission-mode picker**
  (Supervised / Auto / Full, persisted per tab) and the run-target toggle (🖥 Desktop / 📱 Phone);
  the input row carries a **mic** (dictation via the browser's Web Speech APIs, transcripts land in
  the composer) and the send button. Every assistant bubble has a **🔊 read-aloud** button.
- **Notifications** — the header toggle asks the browser for notification permission once; from
  then on a reply that lands while the tab is hidden phones the device (`lib/notify.js`, flag
  persisted per tab).
- **Supervised mode** — in Supervised the phone asks (`confirm()`) before running each agent-authored
  snippet, whether it came from a reply's `phone-run` blocks or from the desktop's exec queue; a
  declined queued job is reported back as cancelled so the queue moves on.
- **Phone execution** — in phone mode the app parses the agent's `phone-run` blocks
  (`lib/phoneexec.js`), runs each snippet in a sandboxed Worker (no DOM, fetch disabled, 10 s
  timeout) and sends the results back to the agent; it also polls the desktop's exec queue every
  4 s for jobs the desktop pane enqueued.
- **Cron / Status** — scheduled jobs and their runs, and the desktop's link health.

## How a phone reaches it

1. Desktop panel → Hermes page → **Allow phone connection**. The pane shows the pairing token
   once and the address: `http://<desktop-lan-ip>:8742/m/`.
2. Open that address on the phone with the token as a URL fragment:
   `http://<desktop-lan-ip>:8742/m/#token=<paste>`. `absorbTokenFromUrl()` in `app.js` moves it
   into `sessionStorage` (`hermes.mobile.token`) and rewrites the URL — fragments are never sent
   to the server.
3. Every `/api/*` call then carries it as a `Bearer` header. Loopback clients are exempt.

## Layout

| File            | Role                                                                  |
| --------------- | --------------------------------------------------------------------- |
| `app.js`        | Views, rendering, chat state, the token fragment absorb, exec claim loop, voice + notify wiring |
| `lib/api.js`    | Fetch wrapper (Bearer header, typed errors) + the `chat()` and exec-relay calls |
| `lib/phoneexec.js` | `phone-run` block parser, feedback formatter, sandboxed Worker runner |
| `lib/perm.js`   | The permission-mode vocabulary mirrored from the sidecar (`permission.mjs`) + the run gate |
| `lib/voice.js`  | Dictation (Web Speech Recognition) and read-aloud (speechSynthesis) wrappers, injectable for tests |
| `lib/notify.js` | Notification wrapper with the enable flag persisted in storage        |
| `lib/state.js`  | Hash router, session filtering, the pure `applyChatReply` reducer     |
| `lib/format.js` | Time/size/label formatting                                            |
| `styles.css`    | Tokens from the desktop theme; composer dock, mode row, mic, bubbles, notify toggle |
| `tests/`        | `node --test` suites (state, api, format, phoneexec, perm, voice, notify) — CI runs them |

## Tests

```bash
npm test    # node --test tests/*.test.js — no dependencies to install
```

The Expo app in `mobile/` embeds this UI in a WebView (see [mobile/README.md](../../mobile/README.md));
both share the same `/m` origin and token contract.