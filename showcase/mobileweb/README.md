# Mobile web UI

The phone half of the Hermes console: a dependency-free static web app (plain ES modules, no
build step, no framework) served by the desktop's LAN server at `/m` and bundled into the desktop
build by `showcase/tauri/build.sh`.

## What it does

- **Sessions** — every Hermes profile's sessions merged newest-first; profile chips narrow the
  list; open a transcript to read it.
- **Chat** — a Hermes-style composer under every open session, plus a `#/chat` view with a
  profile picker for a fresh conversation. Replies are one-shot; the message rides the desktop's
  stdin transport, never argv.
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
| `app.js`        | Views, rendering, chat state, the token fragment absorb               |
| `lib/api.js`    | Fetch wrapper (Bearer header, typed errors) + the `chat()` POST       |
| `lib/state.js`  | Hash router, session filtering, the pure `applyChatReply` reducer     |
| `lib/format.js` | Time/size/label formatting                                            |
| `styles.css`    | Tokens from the desktop theme; composer and chat bubbles              |
| `tests/`        | `node --test` suites (state, api, format)                             |

## Tests

```bash
npm test    # node --test tests/*.test.js — no dependencies to install
```

The Expo app in `mobile/` embeds this UI in a WebView (see [mobile/README.md](../../mobile/README.md));
both share the same `/m` origin and token contract.