# Hermes mobile app (Tauri 2 skeleton)

The native shell around the phone UI: a Tauri 2 app whose `frontendDist` is
`../../mobileweb` — the Android `.apk` and the iOS `.ipa` are that exact web app in a
webview. There is no app-specific code beyond the standard skeleton (`src/lib.rs` only
registers the log plugin in debug builds) and no Tauri commands: every feature is a
webview `fetch` to the desktop's LAN server, so the shell needs no custom capabilities
(`capabilities/default.json` is just `core:default`). Identifier `com.hermes.mobile`.

Built by CI: `.github/workflows/mobile-android.yml` (debug APK), `mobile-ios.yml`
(unsigned IPA), `mobile-release.yml` (sideload release + SideStore source JSON).
Docs: [../mobileweb/README.md](../mobileweb/README.md) ("Mobile builds") and
[../../sidestore/README.md](../../sidestore/README.md) (installation).

## gen/ is gitignored — CI regenerates it

`src-tauri/gen/` (the Android Gradle project and the iOS Xcode project) is never
committed: `tauri android init --ci` / `tauri ios init --ci` recreate it on every CI
run, and the iOS workflows patch the generated Info.plist right after init with
`.github/scripts/patch-ios-plist.sh` (ATS local networking + usage description). A
local `gen/` is just build output — delete it freely.

## Local Android toolchain (verified on Windows, 2026-12)

- Android SDK at `%LOCALAPPDATA%\Android\Sdk`: cmdline-tools (latest), build-tools
  35.0.0/36.0.0, NDK 26.1.10909125, platform-tools (adb), platforms android-35/36/37.0,
  licenses accepted. The generated project uses compileSdk 37 / minSdk 24.
- `ANDROID_HOME` is set as a **User** environment variable — git-bash sessions do
  *not* inherit it. Either `export ANDROID_HOME="$LOCALAPPDATA/Android/Sdk"` per
  session or write `gen/android/local.properties` with `sdk.dir=...`.
- Rust targets: `rustup target add aarch64-linux-android armv7-linux-androideabi
  i686-linux-android x86_64-linux-android` (all four installed).
- `tauri-cli 2.13.1` via `cargo install tauri-cli --version "^2"` (CI uses the npm
  package `@tauri-apps/cli@^2` — same tool, same subcommands).
- Java 21 (Microsoft OpenJDK 21.0.10).

## Build + install on a device

From `showcase/mobile-tauri` (after `cargo tauri android init` if `gen/android` is
missing). The debug APK is signed with the auto-generated debug keystore — no secrets:

```bash
cargo tauri android build --apk --debug
adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

The universal APK bundles all four ABIs with debug symbols (~470 MB). For a real phone,
prefer a per-ABI build — most devices are arm64:

```bash
cargo tauri android build --apk --debug --target aarch64-linux-android
adb install -r <the produced .apk>
```

`adb` lives in the SDK's `platform-tools`
(`%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`) — add it to PATH or call it by
full path. First LAN test also needs the desktop side: Agents console → **Allow phone
connection** (one-time token + QR), and a Windows Firewall allow for node.exe on the
first `0.0.0.0:8742` bind.

iOS builds need macOS + Xcode, so they only run in CI (`mobile-ios.yml`).