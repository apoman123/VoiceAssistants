<div align="center">

<img src="docs/art/jarvis-orb.gif" width="180" alt="JARVIS, a glowing orb of light that ripples as it speaks">

<h1>VoiceAssistants</h1>

<p><strong>A Jarvis fork with a Hermes agent console, text chat and a phone companion.</strong></p>

<p>Talk to your computer like Jarvis — then watch and text your Hermes agents from the desktop pane, and carry the same console on your phone over your LAN.</p>

<p>
<img alt="Platforms" src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-desktop-1f883d?style=flat-square">
<img alt="Models" src="https://img.shields.io/badge/Gemini%20%C2%B7%20Claude%20%C2%B7%20ChatGPT%20%C2%B7%20local-models-d97757?style=flat-square">
<img alt="Mobile" src="https://img.shields.io/badge/mobile-iOS%20(Sidestore)%20%C2%B7%20Android-6f42c1?style=flat-square">
<img alt="License" src="https://img.shields.io/badge/license-AGPL--3.0-0969da?style=flat-square">
</p>

<p><a href="#what-this-fork-adds">What this fork adds</a> · <a href="#install">Install</a> · <a href="#hermes-console">Hermes console</a> · <a href="#mobile">Mobile</a> · <a href="#safety">Safety</a></p>

</div>

## What this fork adds

The base is [EricTechPro/jarvis](https://github.com/EricTechPro/jarvis), a voice-controlled desktop
assistant. This fork keeps all of that and adds a second half of the app: a console for the
[Hermes](https://hermes-agent.nousresearch.com/docs) agents running on your machine, on the desktop
and in your pocket.

- **Hermes console (desktop pane)** — every Hermes profile, its sessions and cron jobs, browsed
  from the desktop app in a t3code-style layout: thread sidebar, conversation with a composer
  dock, and a details column with a git workspace (branch state, diff, commit / push / PR —
  safety-gated). Sessions across all profiles are merged newest-first, transcripts open in the
  pane, and cross-profile search works.
- **Text chat with your agents** — a Hermes-style text input under every open session, plus a
  "New chat" card for a fresh conversation with any profile. Your message rides the CLI's stdin
  (never argv), replies fold into the transcript, and conversations continue with `--resume`.
  Hard guardrails: 300 s run budget, 20 turns per reply. The composer carries a permission-mode
  picker (Supervised / Auto / Full), a mic for dictation, read-aloud on every reply, and a
  run-target toggle (🖥 Desktop / 📱 Phone) that lets the agent hand code to the phone, which runs
  it in an on-device sandbox and feeds the results back.
- **Phone companion over your LAN** — the panel's "Allow phone connection" toggle serves the same
  console at `http://<desktop-ip>:8742/m/` — pair by scanning the QR it shows once. Open it in any
  phone browser, or install the Expo app (iOS via Sidestore, Android APK). The phone UI adds
  dictation, read-aloud and notifications when the agent replies. Bearer pairing token; the LAN
  API exposes exactly one write route to the agent — the chat.
- **A dependency-free mobile web app** (`showcase/mobileweb/`) bundled into the desktop build, and
  an Expo shell (`mobile/`) that embeds it in a WebView.

Guide: [docs/HERMES_CONSOLE.md](docs/HERMES_CONSOLE.md) · design rationale:
[docs/HERMES_CONSOLE_PLAN.md](docs/HERMES_CONSOLE_PLAN.md)

## Install

Build from source (macOS, Windows, Linux):

```bash
git clone https://github.com/apoman123/VoiceAssistants.git
cd VoiceAssistants/showcase/tauri
(cd sidecar && npm ci && npm test)
./build.sh
```

- Needs Rust, Node.js 22+, [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). On
  **WSL**, Node must be installed *inside* Linux (nvm, or the official tarball unpacked into
  `~/.local`) — the Windows-side Node does not reliably drive the build's `bundle.sh` step.
- The release bundle (`./build.sh`) needs the Tauri CLI on every platform:
  `cargo install tauri-cli --version "^2" --locked`; `./build.sh dev` builds the debug
  binary without it.
- On **Linux (WSL included)**, one apt line is needed before `./build.sh` —
  each package matches a build step that fails without it: ALSA + OpenSSL headers for the voice
  helper (`alsa-sys` / `openssl-sys` panics), the webkit/GTK libraries for the app itself, and
  patchelf + libfuse for the AppImage bundle:

  ```bash
  sudo apt update && sudo apt install -y \
    pkg-config libasound2-dev libssl-dev \
    libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev \
    libayatana-appindicator3-dev librsvg2-dev libxdo-dev file \
    patchelf libfuse2t64
  ```

  Note: WSL compiles everything fine, but has no real ALSA capture device by default — the voice
  helper finds no microphone until you run it on a real Linux desktop.
- On Windows, run these in **Git Bash**, not PowerShell: `build.sh` is a Bash script.
- `build.sh` copies `showcase/mobileweb/` into the bundle, so the phone UI ships with the desktop
  app and is served once you enable the LAN toggle.

`./build.sh` leaves the installers under `showcase/tauri/src-tauri/target/release/bundle/`:

- **Windows** — run `nsis\Jarvis_<version>_x64-setup.exe`: no admin needed, it installs for your
  user into `%LOCALAPPDATA%\Jarvis` and adds a Start menu shortcut. The `msi` folder beside it
  holds the same app machine-wide (`Program Files\Jarvis`, asks for admin) — install one, not both.
- **macOS** — drag `macos/Jarvis.app` into Applications, or mount the `.dmg` in `dmg/`.
- **Linux** — run the `.AppImage` in `appimage/`, or install the `.deb` / `.rpm` with your package
  manager.

First launch writes settings, memory and logs to `~/Jarvis` (`%USERPROFILE%\Jarvis` on Windows);
removal is [Uninstall](#uninstall) below.

## How it works

The base assistant is unchanged:

```md
1. Hold ⌃ + ⌥ and talk
2. Jarvis reads your notes
3. It answers out loud
4. It points, draws or clicks
```

<p align="center"><img src="docs/art/jarvis-shows-you-how.gif" width="49%" alt="Jarvis rings the button to click"> <img src="docs/art/jarvis-explains.gif" width="49%" alt="Jarvis sketches an answer on screen"></p>

Your notes folder is the memory ("second brain"): every chat starts with your `AGENTS.md`, `_raw/`
is read-only, outputs land in `_research/`. Shortcuts: talk `⌃ + ⌥` (Ctrl + Alt), highlight
`⌃ + ⌘`, type `⌥ + ⌘`, show `⌃ + ⌥ + S`. Models: Gemini (free key from
[AI Studio](https://aistudio.google.com/apikey)), Claude, ChatGPT, or local (Ollama, LM Studio —
needs vision, tool calls, 32k+ context).

## Hermes console

Open the **Hermes** page in the desktop panel:

- **Sessions** — merged across every profile, newest first; pick one profile or keep "All
  profiles"; open a transcript to read it or keep talking in it.
- **Chat** — type into any session (or dictate with the mic), or start a new chat from the
  profile picker. Replies are one-shot (a "Thinking…" bubble, no token streaming); each has a
  read-aloud button, and the answer lands when the agent finishes.
- **Workspace** — the repository's branch state, diff and the safety-gated commit / push / PR
  writes.
- **Cron** — scheduled jobs and their recent runs, per profile.
- **Phone connection** — the toggle that serves the console on your LAN, with a QR to pair by
  scanning (below).

Everything goes through the `hermes` CLI installed on your machine — no database access, no extra
services. Full walkthrough: [docs/HERMES_CONSOLE.md](docs/HERMES_CONSOLE.md).

## Mobile

### Quickest: your phone's browser (no install)

1. Desktop panel → Hermes page → toggle **Allow phone connection**. The pane shows the pairing
   token **once** (with a Copy button), a scannable QR of the same URL, and the address to open:
   `http://<desktop-lan-ip>:8742/m/`.
2. On the phone, scan the QR with your camera, or open the address with the token appended as a
   URL fragment: `http://<desktop-lan-ip>:8742/m/#token=<paste>`. The page absorbs it into session
   storage — fragments are never sent to the server, so the token never appears in desktop logs.
3. Loopback connections on the desktop itself never need the token. Turning the toggle off stops
   the server; **Reset token** issues a fresh one.

### Running code on your phone

Every composer has a run-target toggle. Pick **📱 Phone** and the agent can wrap code in
`phone-run` blocks: the phone app runs each snippet in a sandboxed Worker (no DOM, no network,
hard timeout) and sends the output back to the agent, so it can verify or fix its own code.
**🖥 Desktop** keeps the normal behaviour. Jobs enqueued from the desktop pane are claimed by
the phone over the same LAN connection; the queue is ephemeral, token-gated and capped.

### Android

```bash
cd mobile
python scripts/build_native.py android   # needs the Android SDK and JDK 17
```

Produces `build/PersonalConsole.apk` — install it on the device. On the **Connect** screen enter
the desktop address (e.g. `http://192.168.1.50:8742`; plain-LAN http is accepted for private
ranges only), paste the pairing token, tap **Connect my desktop**.

### iOS (Sidestore)

No App Store account, no provisioning certificates — Sidestore re-signs the app on-device:

1. On a macOS machine with Xcode: `cd mobile && python scripts/build_native.py ios` produces
   `build/PersonalConsole-unsigned.ipa`.
2. Sideload the unsigned IPA with **Sidestore**; it re-signs with your Apple ID.
3. Connect as on Android. The app declares a local-networking ATS exception so cleartext LAN
   http works; HTTPS origins remain the documented upgrade path.

Details, security model and troubleshooting: [mobile/README.md](mobile/README.md) ·
[showcase/mobileweb/README.md](showcase/mobileweb/README.md)

## Safety

Risky things start off. Defaults:

```jsonc
// Change them in the panel. Fixed rules can't be turned off.
{
  "allowActions": false, // file edits, commands, app control
  "skipAllow":    false, // risky steps ask you first
  "rawReadOnly":  true,  // fixed: _raw is never written
  "telemetry":    false  // fixed: nothing goes to the developer
}
```

- Data goes only to the model you pick ([PRIVACY.md](PRIVACY.md))
- The LAN server binds your local network only, requires the pairing token from anything that is
  not the desktop itself, and its only write route is the agent chat.

## Settings

- Starters to copy into `~/Jarvis/Data/settings.json` (keys stay in the keychain): [Classic](docs/settings.classic.example.json), [Live](docs/settings.live.example.json)

## Uninstall

1. Quit the app and turn the LAN toggle off.
2. Delete the data folder: `~/Jarvis` (Windows: `%USERPROFILE%\Jarvis`) — settings, memory,
   sessions, logs and the LAN pairing token live there and nowhere else.
3. Remove the app itself from your Applications folder / Start menu / desktop shortcut.

## Docs

- [docs/HERMES_CONSOLE.md](docs/HERMES_CONSOLE.md) — console, chat and phone setup guide
- [docs/HERMES_CONSOLE_PLAN.md](docs/HERMES_CONSOLE_PLAN.md) — requirements and design rationale
- [mobile/README.md](mobile/README.md) — Expo app: pairing, security model, native builds
- [showcase/mobileweb/README.md](showcase/mobileweb/README.md) — the phone web UI
- [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [PRIVACY.md](PRIVACY.md)

---

## Credits

- Based on [jarvis](https://github.com/EricTechPro/jarvis) by Eric Tech, itself based on
  [Roamies](https://github.com/KenKaiii/Roamies) by Ken Kai; agent: Ken Kai's
  [gg-framework](https://github.com/KenKaiii/gg-framework)
- Forked and extended by apoman123 (2026-12): Hermes console, text chat with agents, LAN phone
  companion, mobile web app and Expo client
- License: [AGPL-3.0](LICENSE). Share source if you ship changes
- Other licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

<sub>Art by Ken Kai. Not affiliated with Marvel, Disney or Valve. [Takedown request](https://github.com/EricTechPro/jarvis/issues)</sub>