<div align="center">

<img src="docs/art/jarvis-orb.gif" width="180" alt="JARVIS, a glowing orb of light that ripples as it speaks">

<h1>VoiceAssistants</h1>

<p><strong>A Jarvis fork that is a voice assistant and agent console for Hermes — on desktop and phone.</strong></p>

<p>Talk to your computer like Jarvis — the Hermes agent answers by voice or text from the desktop pane, and the same conversation follows you to your phone over your LAN.</p>

<p>
<img alt="Platforms" src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-desktop-1f883d?style=flat-square">
<img alt="Agent" src="https://img.shields.io/badge/agent-Hermes-d97757?style=flat-square">
<img alt="Mobile" src="https://img.shields.io/badge/mobile-iOS%20(Sidestore)%20%C2%B7%20Android-6f42c1?style=flat-square">
<img alt="License" src="https://img.shields.io/badge/license-AGPL--3.0-0969da?style=flat-square">
</p>

<p><a href="#what-this-fork-adds">What this fork adds</a> · <a href="#install">Install</a> · <a href="#the-console">The console</a> · <a href="#voice">Voice</a> · <a href="#mobile">Mobile</a> · <a href="#safety">Safety</a></p>

</div>

## What this fork adds

The base is [EricTechPro/jarvis](https://github.com/EricTechPro/jarvis), a voice-controlled desktop
assistant. This fork keeps all of that and gives it a new brain: the app is the interface for the
**Hermes agent** — the voice loop, the desktop chat and the phone all run through the `hermes` CLI
installed on your machine. Hermes is the only backend: no provider rail, no second agent to pick.

- **The console (desktop pane)** — **Home** shows the agent at a glance (is its gateway running,
  which profile and model answer, the recent sessions) and greets the current profile with a
  **Show `<profile>`** button. The **Sessions** tab lists every Hermes session across profiles —
  per-profile picker, search, new chat, delete — and the **Chat** tab is the conversation itself:
  replies stream in live, and the composer carries dictation, read-aloud, a permission-mode picker
  and a **🔊 Voice** conversation loop — speak, hear the reply, and the mic re-arms by itself. A
  missing `hermes` CLI shows its install hint; nothing hangs on a spinner.
- **One voice, your pick** — a single "Choose a voice" picker spans **Fish Audio** (the look's
  voice or your clone), **Gemini** (30 presets) and **VoiceStudio** (a free engine that runs on
  your computer), with a reply-volume slider. You can clone a reply voice from an uploaded audio
  sample — Fish Audio does the cloning.
- **Phone companion over your LAN** — the panel's "Allow phone connection" toggle serves the same
  console at `http://<desktop-ip>:8742/m/` — pair by scanning the QR it shows once, and the token
  travels as a URL fragment, so it never appears in desktop logs. Away from that LAN, the same card
  has a **Remote access** toggle: it opens a Cloudflare quick tunnel and shows a second QR carrying
  the public URL, so the phone pairs over mobile data or any Wi-Fi — off by default, and the
  pairing token still guards every request. The dependency-free phone UI
  (`showcase/mobileweb/`) also ships as a **Tauri 2 mobile app**: an Android APK to sideload and an
  iOS .ipa that **SideStore** re-signs on-device.
- **Build output directory** — `./build.sh --output-dir DIR` copies the finished artifacts (the
  release installers plus the binary, or the debug binary) into DIR.

Guide: [docs/AGENT_CONSOLE.md](docs/AGENT_CONSOLE.md) · how the console is wired:
[docs/HERMES_CONSOLE.md](docs/HERMES_CONSOLE.md)

## Install

**Pre-built installers** — no toolchain needed. The one-liner downloads the newest release and
installs it (macOS and Linux; the Mac builds are ad-hoc signed, the Windows installer unsigned —
curl downloads carry no quarantine flag, so both open without a warning):

```bash
curl -fsSL https://raw.githubusercontent.com/apoman123/VoiceAssistants/main/get.sh | bash
```

Windows 10/11, stock PowerShell, no admin prompt:

```powershell
curl.exe -fsSL https://raw.githubusercontent.com/apoman123/VoiceAssistants/main/get.ps1 | powershell -NoProfile -ExecutionPolicy Bypass -Command -
```

Or take a file straight from the [releases page](https://github.com/apoman123/VoiceAssistants/releases)
— stable names, no version in them: `VoiceAssistants-macos-arm64.dmg`,
`VoiceAssistants-macos-x64.dmg`, `VoiceAssistants-windows-x64-setup.exe`,
`VoiceAssistants-linux-x64.AppImage`, `VoiceAssistants-linux-x64.deb`, `VoiceAssistants-linux-x64.rpm`
(Linux is a beta). Pin a release with `VOICEASSISTANTS_VERSION=<tag>`, or point the scripts at
another fork with `VOICEASSISTANTS_REPO=<owner>/<repo>` (the default is `apoman123/VoiceAssistants`).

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

`./build.sh` leaves the installers under `showcase/tauri/src-tauri/target/release/bundle/`;
`./build.sh --output-dir DIR` (or `--out DIR`) additionally copies the finished artifacts — the
installers plus the bare binary, or the debug binary in `dev` mode — into DIR:

- **Windows** — run `nsis\VoiceAssistants_<version>_x64-setup.exe`: no admin needed, it installs
  for your user into `%LOCALAPPDATA%\VoiceAssistants` and adds a Start menu shortcut. The `msi`
  folder beside it holds the same app machine-wide (`Program Files\VoiceAssistants`, asks for
  admin) — install one, not both.
- **macOS** — drag `macos/VoiceAssistants.app` into Applications, or mount the `.dmg` in `dmg/`.
- **Linux** — run the `.AppImage` in `appimage/`, or install the `.deb` / `.rpm` with your package
  manager.

First launch writes settings, memory and logs to `~/VoiceAssistantsData`
(`%USERPROFILE%\VoiceAssistantsData` on Windows); removal is [Uninstall](#uninstall) below.

## How it works

The base voice loop is unchanged — hold the talk keys and speak; the answer comes back out loud,
and the brain behind it is Hermes:

```md
1. Hold ⌃ + ⌥ and talk
2. The Hermes agent answers
3. Out loud, in the voice you picked
4. The session follows you to your phone
```

<p align="center"><img src="docs/art/jarvis-shows-you-how.gif" width="49%" alt="Jarvis rings the button to click"> <img src="docs/art/jarvis-explains.gif" width="49%" alt="Jarvis sketches an answer on screen"></p>

Shortcuts: talk `⌃ + ⌥` (Ctrl + Alt), highlight `⌃ + ⌘`, type `⌥ + ⌘`, show `⌃ + ⌥ + S`.

## The console

The desktop panel's **Sessions** and **Chat** tabs are the console; **Home** is the agent at a
glance and the **Model** page carries the two picks that matter.

- **Home** — the Hermes card: whether the gateway is running, the profile pick, the model in use
  and the recent sessions across every profile. The action row greets the current profile —
  **Show `<profile>`** brings the window forward.
- **Sessions** — every Hermes session across profiles, merged newest-first, with a per-profile
  picker (which also picks the profile new chats use), search, **New chat** and delete. Opening a
  thread hands over to the Chat tab. The details column carries the agent's status, the phone
  connection (QR pairing), the git workspace and the profiles.
- **Chat** — the open session itself: replies stream in live into a markdown transcript. The
  composer carries dictation, read-aloud on every reply, a permission-mode picker and the **🔊
  Voice** conversation loop — speak, hear the reply, mic re-arms. The Chat tab follows the session
  the voice assistant is talking in.
- **Phone connection** — the toggle that serves the console on your LAN, with a QR to pair by
  scanning (below).

Your message rides the `hermes` CLI's stdin (never argv) and the reply streams back over the same
pipe; everything goes through the CLI installed on your machine — no database access, no extra
services. Full walkthrough: [docs/AGENT_CONSOLE.md](docs/AGENT_CONSOLE.md) · wiring and
guardrails: [docs/HERMES_CONSOLE.md](docs/HERMES_CONSOLE.md).

## Voice

The assistant talks; you pick how:

- **Choose a voice** — one picker on the Speaking page spans the engines: **Fish Audio** (the
  look's voice, or your cloned one), **Gemini** (30 presets) and **VoiceStudio**, a free engine
  that runs on your computer and needs no key.
- **Reply volume** — one slider scales every engine.
- **Clone a reply voice** — upload a clear 10–60 second sample and Fish Audio clones it; spoken
  replies then speak in that voice.
- **Hands-free** — the talk keys (`⌃ + ⌥`) for quick questions, or the **🔊 Voice** loop in Chat
  for a conversation: speak, hear the reply, mic re-arms.

## Mobile

### Quickest: your phone's browser (no install)

1. Desktop panel → Sessions page → the **Phone connection** card → toggle **Allow phone
   connection**. It shows the pairing token **once** (with a Copy button), a scannable QR of the
   same URL, and the address to open: `http://<desktop-lan-ip>:8742/m/`.
2. On the phone, scan the QR with your camera, or open the address with the token appended as a
   URL fragment: `http://<desktop-lan-ip>:8742/m/#token=<paste>`. The page absorbs it into session
   storage — fragments are never sent to the server, so the token never appears in desktop logs.
3. Loopback connections on the desktop itself never need the token. Turning the toggle off stops
   the server; **Reset token** issues a fresh one.

The phone UI is dependency-free browser code (`showcase/mobileweb/`): sessions across every
profile — open a transcript to read it, rename it or delete it — the profile pick in the chat
composer, dictation and read-aloud via the browser's Web Speech APIs, and notifications when a
reply lands while the tab is hidden.

### The mobile app

The same phone UI ships as a native **Tauri 2 mobile app** (`showcase/mobile-tauri/`). You don't
build it yourself — GitHub Actions does, and the artifacts land on the [releases page](https://github.com/apoman123/VoiceAssistants/releases):

- **Android** — `hermes-mobile.apk`, debug-signed. Sideload it: open the file on the phone
  (allow "unknown sources") or `adb install hermes-mobile.apk`. On the **Connect** screen enter
  the desktop address (e.g. `http://192.168.1.50:8742`; plain-LAN http is accepted for private
  ranges only), paste the pairing token, tap **Connect my desktop**.
- **iOS** — `hermes-mobile.ipa`, unsigned, plus `hermes-source.json`, an AltStore/SideStore
  source. You install it with **SideStore**, which re-signs the .ipa with your own free Apple
  ID — no Mac, no developer account, no certificates. Connect as on Android. The app declares a
  local-networking exception so cleartext LAN http works; HTTPS origins remain the documented
  upgrade path.

The **Mobile Release** workflow builds both on a `v*` tag (joining the desktop release as a
draft — publish it first, SideStore can only download from published releases) or on a manual
**Run workflow** (a rolling `mobile-latest` pre-release, published immediately).

### SideStore quick-start (iOS)

1. Get a build: Actions → **Mobile Release** → **Run workflow** (rolling `mobile-latest`), or
   push a `v*` tag and publish the draft release.
2. In SideStore: **Sources** tab → **+** → paste the source URL:

       https://github.com/apoman123/VoiceAssistants/releases/download/mobile-latest/hermes-source.json

   (for a tagged release, replace `mobile-latest` with the tag, e.g. `v0.1.0`).
3. **My Apps** → Hermes → install. SideStore re-signs the unsigned .ipa with your Apple ID.
4. Free Apple IDs expire after **7 days** — keep SideStore's **Auto Refresh** on (Settings →
   Auto Refresh; the phone needs to reach a paired computer or a refresh partner on the same
   Wi-Fi) or refresh manually before it expires.

New builds show up as updates automatically when the source JSON's version/date is newer.
Full details (including the Android sideload and the source-JSON schema):
[sidestore/README.md](sidestore/README.md).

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

- Data goes to the Hermes agent you run — and on to the model provider it is configured with —
  plus the voice services you pick ([PRIVACY.md](PRIVACY.md))
- The LAN server binds your local network only, requires the pairing token from anything that is
  not the desktop itself, and its write routes (the chat, session delete and rename) are
  token-gated; chat runs are serialized one at a time.

## Settings

- Starters to copy into `~/VoiceAssistantsData/Data/settings.json` (keys stay in the keychain): [Classic](docs/settings.classic.example.json), [Live](docs/settings.live.example.json)

## Uninstall

1. Quit the app and turn the LAN toggle off.
2. Delete the data folder: `~/VoiceAssistantsData` (Windows: `%USERPROFILE%\VoiceAssistantsData`) —
   settings, memory, sessions, logs and the LAN pairing token live there and nowhere else.
3. Remove the app itself from your Applications folder / Start menu / desktop shortcut.

## Docs

- [docs/AGENT_CONSOLE.md](docs/AGENT_CONSOLE.md) — the console: sessions, chat, voice, phone
- [docs/HERMES_CONSOLE.md](docs/HERMES_CONSOLE.md) — how the console is wired: transport, guardrails, pairing, building
- [showcase/mobileweb/README.md](showcase/mobileweb/README.md) — the phone web UI
- [sidestore/README.md](sidestore/README.md) — SideStore source + installing the mobile apps
- [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [PRIVACY.md](PRIVACY.md)

---

## Credits

- Based on [jarvis](https://github.com/EricTechPro/jarvis) by Eric Tech, itself based on
  [Roamies](https://github.com/KenKaiii/Roamies) by Ken Kai; agent: Ken Kai's
  [gg-framework](https://github.com/KenKaiii/gg-framework)
- Forked and extended by apoman123 (2026-12): the Hermes agent console, voice and text chat, LAN
  phone companion and Tauri mobile apps
- License: [AGPL-3.0](LICENSE). Share source if you ship changes
- Other licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

<sub>Art by Ken Kai. Not affiliated with Marvel, Disney or Valve. [Takedown request](https://github.com/EricTechPro/jarvis/issues)</sub>