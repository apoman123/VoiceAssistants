#!/bin/bash
# Syncs the shared web files into dist/, then bundles with the Tauri CLI.
# ./build.sh        release bundle (VoiceAssistants.app on macOS, the installer on Windows, .AppImage/.deb/.rpm on Linux)
# ./build.sh dev    debug binary only, faster
# --output-dir DIR (or --out DIR) additionally copies the finished artifacts (the release bundle's
# installers plus the binary, or the debug binary) into DIR, created when missing.
set -euo pipefail
cd "$(dirname "$0")"

# Split --output-dir DIR / --out DIR off the argument list before anything else reads it, so the
# mode word, --target and whatever cargo tauri build gets keep their meaning. OUTDIR empty = the
# behaviour before this flag existed.
OUTDIR=""
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --output-dir | --out)
      [ $# -ge 2 ] || {
        echo "error: $1 needs a directory" >&2
        exit 1
      }
      OUTDIR="$2"
      shift 2
      ;;
    --output-dir=?* | --out=?*)
      OUTDIR="${1#*=}"
      shift
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done
# Re-place the remaining arguments (bash 3.2 on macOS survives the empty-array expansion via the +
# guard around the array).
set -- ${ARGS[@]+"${ARGS[@]}"}

rm -rf dist && mkdir -p dist
cp ../desktop.html dist/
cp -R ../voiceassistants ../onboarding ../panel dist/
../tauri/sidecar/bundle.sh
# The mobile web UI the LAN server serves at /m, bundled beside sidekick.mjs.
cp -R ../mobileweb sidecar/dist/mobileweb
# Ship a Node.js runtime with the app, for the target being built (--target <triple>, else this machine).
TARGET=""; prev=""; for a in "$@"; do [ "$prev" = "--target" ] && TARGET="$a"; prev="$a"; done
../tauri/sidecar/fetch-node.sh ${TARGET:+"$TARGET"}
# Windows helpers: voice (Parakeet speech on the PC) and hands (windows, capture, UI Automation, OCR); macOS
# builds its Swift twins in build.rs. Linux has the voice helper only (the same Rust one as Windows).
# Always optimised: a debug voice build is far too slow at reading speech.
TRIPLE="${TARGET:-$(rustc -vV | sed -n 's/^host: //p')}"
case "$TRIPLE" in
  *-windows-*)
    mkdir -p src-tauri/binaries
    # ONNX Runtime in the voice helper needs the Visual C++ runtime, which a fresh Windows can lack (#121): it's
    # installed beside the helpers (app-local, as Microsoft allows), copied from this build machine.
    mkdir -p src-tauri/vcruntime
    sys32="$(cygpath -u "${SYSTEMROOT:-C:\\Windows}")/System32"
    for dll in msvcp140.dll msvcp140_1.dll vcruntime140.dll vcruntime140_1.dll; do cp "$sys32/$dll" src-tauri/vcruntime/; done
    for h in voice hands; do
      cargo build --release --locked --manifest-path "src-tauri/$h-win/Cargo.toml" --target "$TRIPLE"
      cp "src-tauri/$h-win/target/$TRIPLE/release/voiceassistants-$h.exe" "src-tauri/binaries/voiceassistants-$h-$TRIPLE.exe"
    done ;;
  *-linux-*)
    # The voice helper needs system libraries a bare Ubuntu/WSL lacks: ALSA (cpal's audio backend) and OpenSSL
    # (ureq → native-tls, parakeet-rs's model downloads). Without them cargo dies inside alsa-sys/openssl-sys
    # with a cryptic panic. CI installs them (ci.yml, release.yml); check here so local builds get an
    # actionable message instead.
    if ! command -v pkg-config >/dev/null 2>&1 || ! pkg-config --exists alsa || ! pkg-config --exists openssl; then
      echo "error: the Linux voice helper needs pkg-config, the ALSA headers and the OpenSSL headers." >&2
      echo "       install them first: sudo apt update && sudo apt install -y pkg-config libasound2-dev libssl-dev" >&2
      exit 1
    fi
    mkdir -p src-tauri/binaries
    cargo build --release --locked --manifest-path src-tauri/voice-win/Cargo.toml --target "$TRIPLE"
    cp "src-tauri/voice-win/target/$TRIPLE/release/voiceassistants-voice" "src-tauri/binaries/voiceassistants-voice-$TRIPLE" ;;
esac
cd src-tauri
# macOS signing: APPLE_SIGNING_IDENTITY if set, else the first Developer ID Application certificate in
# the keychain, else the "Jarvis Self-Signed" certificate (by its SHA-1, so a duplicate import isn't ambiguous), else
# ad-hoc. A stable identity keeps macOS permissions across rebuilds: the designated requirement names the certificate,
# not the build's cdhash. The self-signed one isn't trusted, so `find-identity -v` hides it; it's looked up without -v.
# Tauri signs the app and every externalBin helper with this identity, the hardened runtime and VoiceAssistants.entitlements.
if [ "$(uname)" = "Darwin" ] && [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  APPLE_SIGNING_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)"
  [ -n "$APPLE_SIGNING_IDENTITY" ] || APPLE_SIGNING_IDENTITY="$(security find-identity -p codesigning 2>/dev/null | sed -n 's/^ *[0-9]*) \([0-9A-F]\{40\}\) "Jarvis Self-Signed".*/\1/p' | head -1 || true)"
  export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
fi
# ./build.sh release --target <triple> builds for one target (used by the release workflow).
MODE="${1:-}"; [ $# -gt 0 ] && shift
if [ "$MODE" = "dev" ]; then
  cargo build
else
  # The release bundle needs the tauri-cli cargo subcommand; release.yml installs it the same way.
  command -v cargo-tauri >/dev/null 2>&1 || {
    echo 'error: the release bundle needs the Tauri CLI (cargo-tauri) on PATH.' >&2
    echo '       install it first: cargo install tauri-cli --version "^2" --locked' >&2
    echo '       (./build.sh dev builds the debug binary without it.)' >&2
    exit 1
  }
  cargo tauri build ${TAURI_BUNDLES:+--bundles $TAURI_BUNDLES} "$@"
fi

# --output-dir DIR: copy the finished artifacts into it and print where they landed. Release:
# everything the bundle step produced (the .app / .dmg / installer / AppImage / .deb / .rpm, one
# level under target/release/bundle) plus the bare binary; dev: just the debug binary. Signature
# sidecars (*.sigl) are updater inputs, not artifacts for the user, so they stay behind.
if [ -n "$OUTDIR" ]; then
  mkdir -p "$OUTDIR"
  copy_artifact() {
    [ -e "$1" ] || return 0
    case "$1" in
      *.sigl) return 0 ;;
    esac
    cp -R "$1" "$OUTDIR/"
  }
  if [ "$MODE" = "dev" ]; then
    copy_artifact target/debug/voiceassistants
    copy_artifact target/debug/voiceassistants.exe
  else
    if [ -d target/release/bundle ]; then
      while IFS= read -r artifact; do copy_artifact "$artifact"; done < <(
        find target/release/bundle -mindepth 2 -maxdepth 2
      )
    fi
    copy_artifact target/release/voiceassistants
    copy_artifact target/release/voiceassistants.exe
  fi
  echo "artifacts copied to: $(cd "$OUTDIR" && pwd)"
fi
