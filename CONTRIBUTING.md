# Contributing

Thanks for helping out. Bug reports, ideas and pull requests are all welcome.

## Setup

With Rust, Node.js 22+, the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), the Tauri
CLI for release bundles (`cargo install tauri-cli --version "^2" --locked`) and, on macOS, the Xcode
Command Line Tools installed. On Linux (WSL included), Tauri's list misses what the voice helper
needs — ALSA for its audio backend, OpenSSL for model downloads — and the build panics inside `alsa-sys` or
`openssl-sys` without them:

```bash
sudo apt update && sudo apt install -y pkg-config libasound2-dev libssl-dev
```

```bash
git clone https://github.com/apoman123/VoiceAssistants.git
cd VoiceAssistants/showcase/tauri
(cd sidecar && npm ci && npm test)
./build.sh dev        # debug build
./build.sh            # release bundle for this OS
```

On Windows, run these in **Git Bash** (it comes with [Git for Windows](https://git-scm.com/download/win)), not PowerShell or
Command Prompt: `build.sh` is a Bash script, and Windows PowerShell 5 doesn't accept `&&`.

## Before you open a pull request

- Run `npm test` in `showcase/tauri/sidecar`.
- Run `npm run format:check` in `showcase/tauri/sidecar` (CI enforces the Prettier format).
- For changes to the phone UI, run `npm test` in `showcase/mobileweb`.
- Run `shellcheck` on any shell script you changed.
- Write commit subjects and the pull request title as `<emoji> [type] scope: subject` (see the Commits section of
  [AGENTS.md](AGENTS.md)); `git config core.hooksPath .githooks` checks them for you.
- Keep CI (`.github/workflows/ci.yml`) green.
- Keep pull requests small and focused on one thing.

## The safety rule

Every tool that touches files, commands, URLs or other apps goes through
`showcase/tauri/sidecar/safety.mjs`. Add a test case in `showcase/tauri/sidecar/test/safety.test.mjs` with
every rule change.

## Security problems

Please don't open a public issue. Report them as described in [SECURITY.md](SECURITY.md).
