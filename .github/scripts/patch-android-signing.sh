#!/usr/bin/env bash
# Adds release signing to the CI-generated Android project
# (showcase/mobile-tauri/src-tauri/gen/android), mirroring patch-ios-plist.sh.
#
# tauri-cli has NO first-class Android signing config (verified against
# tauri-cli 2.13.1: the config schema's bundle.android only exposes
# minSdkVersion / versionCode / autoIncrementVersionCode /
# debugApplicationIdSuffix, and the generated app/build.gradle.kts signs debug
# with the auto-generated debug keystore and leaves the release build type
# unsigned). So we patch the generated project, in two idempotent steps:
#
#   1. Write gen/android/keystore.properties (storeFile / storePassword /
#      keyAlias / keyPassword) from the HERMES_KEYSTORE_* env vars below. The
#      file lives inside the gitignored gen/ tree (the Android template's own
#      .gitignore also excludes keystore.properties), so credentials are never
#      committed.
#   2. Append a marker-guarded block to gen/android/app/build.gradle.kts that
#      loads keystore.properties (when present) and assigns a "hermes"
#      signingConfig to the release build type. Debug builds are untouched,
#      and a missing keystore.properties leaves release unsigned instead of
#      breaking the build.
#
# Idempotent: the block is appended only when its marker is absent, so a re-run
# (or a re-init followed by a re-run) exits 0 with no changes. Call it AFTER
# `tauri android init --ci` (gen/ is regenerated from scratch, wiping both the
# patch and keystore.properties) and BEFORE `tauri android build` (release).
#
# Env vars (the password is read from the environment, never echoed):
#   HERMES_KEYSTORE_PATH      path to the PKCS12 .keystore (required)
#   HERMES_KEYSTORE_PASSWORD  store AND key password — PKCS12 uses one (required)
#   HERMES_KEYSTORE_ALIAS     key alias (optional, defaults to hermes-release)
#
# Used by .github/workflows/mobile-release.yml (android job), which decodes the
# HERMES_KEYSTORE_BASE64 secret to a temp file and exports the three vars.
# Locally: source ~/VoiceAssistantsData/keystore/keystore-passwords.txt, export
# the vars from it, and run this script once per `tauri android init`.
set -euo pipefail

# Resolve the repo from this script's own location (.github/scripts/..), so the
# caller's working directory does not matter.
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../.." && pwd)"
android_dir="$repo_root/showcase/mobile-tauri/src-tauri/gen/android"

MARKER="hermes-release-signing"

if [ ! -d "$android_dir" ]; then
  echo "patch-android-signing: $android_dir does not exist — run 'tauri android init --ci' first." >&2
  exit 1
fi

: "${HERMES_KEYSTORE_PATH:?set HERMES_KEYSTORE_PATH to the release keystore file}"
: "${HERMES_KEYSTORE_PASSWORD:?set HERMES_KEYSTORE_PASSWORD to the keystore password}"
HERMES_KEYSTORE_ALIAS="${HERMES_KEYSTORE_ALIAS:-hermes-release}"

# Trim surrounding whitespace: a GitHub secret can carry a trailing newline and
# a stray one would corrupt the password. Values are hex/base64/identifiers —
# no meaningful leading/trailing whitespace to lose.
trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}
ks_path="$(trim "$HERMES_KEYSTORE_PATH")"
ks_pass="$(trim "$HERMES_KEYSTORE_PASSWORD")"
ks_alias="$(trim "$HERMES_KEYSTORE_ALIAS")"
# Java .properties treats backslash as an escape character: normalise slashes.
ks_path="${ks_path//\\//}"

if [ ! -f "$ks_path" ]; then
  echo "patch-android-signing: keystore not found: $ks_path" >&2
  exit 1
fi

props="$android_dir/keystore.properties"
(umask 077
{
  echo "storeFile=$ks_path"
  echo "storePassword=$ks_pass"
  echo "keyAlias=$ks_alias"
  echo "keyPassword=$ks_pass"
} > "$props")
echo "patch-android-signing: wrote $props (alias: $ks_alias)"

gradle_file="$android_dir/app/build.gradle.kts"
if [ ! -f "$gradle_file" ]; then
  echo "patch-android-signing: $gradle_file not found — run 'tauri android init --ci' first." >&2
  exit 1
fi

if grep -q "$MARKER" "$gradle_file"; then
  echo "patch-android-signing: $gradle_file already carries the signing block"
else
  # Appended as a SECOND android { } block: Kotlin DSL evaluates it against the
  # same extension, so this never depends on the template's internal layout
  # (which drifts between tauri-cli versions) — only on AGP invariants: the
  # android extension and the default "release" build type always exist.
  # NB: no java.util.Properties here — in a .kts script `java` resolves to the
  # java-plugin extension, not a package; parse the properties with stdlib only.
  cat >> "$gradle_file" <<'GRADLE'

// --- hermes-release-signing: added by .github/scripts/patch-android-signing.sh; do not edit by hand ---
val hermesPropsFile = rootProject.file("keystore.properties")
if (hermesPropsFile.exists()) {
    val hermesProps = hermesPropsFile.readLines()
        .map { it.trim() }
        .filter { it.isNotEmpty() && !it.startsWith("#") && it.contains('=') }
        .associate { it.substringBefore('=') to it.substringAfter('=').trim() }
    android {
        signingConfigs {
            create("hermes") {
                storeFile = rootProject.file(hermesProps.getValue("storeFile"))
                storePassword = hermesProps["storePassword"]
                keyAlias = hermesProps.getValue("keyAlias")
                keyPassword = hermesProps["keyPassword"] ?: hermesProps["storePassword"]
            }
        }
        buildTypes {
            getByName("release") {
                signingConfig = signingConfigs.getByName("hermes")
            }
        }
    }
}
GRADLE
  echo "patch-android-signing: appended the signing block to $gradle_file"
fi

# Verify: marker present exactly once, all four properties written.
count="$(grep -c "$MARKER" "$gradle_file" || true)"
if [ "$count" != "1" ]; then
  echo "patch-android-signing: verification failed — marker appears $count times in $gradle_file." >&2
  exit 1
fi
for key in storeFile storePassword keyAlias keyPassword; do
  if ! grep -q "^$key=" "$props"; then
    echo "patch-android-signing: verification failed — $key missing from $props." >&2
    exit 1
  fi
done
echo "patch-android-signing: done"