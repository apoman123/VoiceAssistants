#!/usr/bin/env bash
# Patches the CI-generated iOS Info.plist with the keys the Hermes mobile app needs to
# reach the desktop over the LAN and to scan the pairing QR:
#
#   NSAppTransportSecurity -> NSAllowsLocalNetworking = true
#       ATS disallows plain http:// by default; this key exempts unqualified
#       domains, .local names and IPv4/IPv6 literals — exactly the
#       http://<desktop-ip>:8742 case. Deliberately NOT NSAllowsArbitraryLoads:
#       the app only ever talks plain http to the LAN desktop and https to
#       GitHub, and the narrow key keeps the sideloaded app honest.
#   NSLocalNetworkUsageDescription = "<purpose string>"
#       Required by iOS 14+ for the local-network permission prompt; without it
#       the OS kills the connection attempt.
#   NSCameraUsageDescription = "<purpose string>"
#       Required for camera access: without it the OS kills the app the moment
#       getUserMedia({video}) runs. The QR pairing scan (lib/qscan.js) is the
#       app's only camera user; WKWebView has no BarcodeDetector, so that scan
#       decodes through the vendored jsQR.
#
# Idempotent: every key is added only when missing, so a re-run (or a Tauri
# template that already carries one of them) exits 0 with no changes. Call it
# after `tauri ios init --ci` and before `tauri ios build` — the build merges
# the existing Info.plist into the archive, keeping unknown keys.
#
# Used by .github/workflows/mobile-ios.yml and mobile-release.yml (ios job).
# Needs macOS (PlistBuddy + plutil); the PLISTBUDDY override exists for tests.
set -euo pipefail

PLISTBUDDY="${PLISTBUDDY:-/usr/libexec/PlistBuddy}"

USAGE_DESCRIPTION='Hermes connects to the Hermes desktop app on your local network to show your sessions and chat.'
CAMERA_USAGE_DESCRIPTION="Scans the desktop app's pairing QR code to connect this phone."

# Resolve the repo from this script's own location (.github/scripts/..), so the
# caller's working directory does not matter.
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../.." && pwd)"
gen_dir="$repo_root/showcase/mobile-tauri/src-tauri/gen/apple"

if [ ! -x "$PLISTBUDDY" ]; then
  echo "patch-ios-plist: $PLISTBUDDY not found — run this on a macOS runner." >&2
  exit 1
fi

if [ ! -d "$gen_dir" ]; then
  echo "patch-ios-plist: $gen_dir does not exist — run 'tauri ios init --ci' first." >&2
  exit 1
fi

# Search for the app's Info.plist rather than hardcoding its path: the Tauri
# template places it under <AppName>_iOS/, but that name can change. Anything
# below build/ is an archive copy, not the source — skip it.
candidates="$(find "$gen_dir" -type f -name 'Info.plist' -not -path '*/build/*' | sort)"
if [ -z "$candidates" ]; then
  echo "patch-ios-plist: no Info.plist found under $gen_dir — run 'tauri ios init --ci' first." >&2
  exit 1
fi

# Prefer the app target's plist (<AppName>_iOS/Info.plist) when there are several.
plist="$(printf '%s\n' "$candidates" | grep -E '_iOS/Info\.plist$' | head -n 1 || true)"
if [ -z "$plist" ]; then
  plist="$(printf '%s\n' "$candidates" | head -n 1 || true)"
fi
echo "patch-ios-plist: patching $plist"

# Print a keypath. A missing key makes PlistBuddy report "Does Not Exist"; its
# exit status for that varies between macOS versions, so match the text.
plist_has() {
  plist_path="$1"
  keypath="$2"
  out=""
  rc=0
  out="$("$PLISTBUDDY" -c "Print :$keypath" "$plist_path" 2>&1)" || rc=$?
  case "$out" in
    *"Does Not Exist"*) return 1 ;;
  esac
  if [ "$rc" -ne 0 ]; then
    echo "patch-ios-plist: PlistBuddy failed on ':$keypath':" >&2
    printf '%s\n' "$out" >&2
    return 1
  fi
  return 0
}

if plist_has "$plist" 'NSAppTransportSecurity'; then
  echo "patch-ios-plist: NSAppTransportSecurity already present"
else
  "$PLISTBUDDY" -c 'Add :NSAppTransportSecurity dict' "$plist"
  echo "patch-ios-plist: added NSAppTransportSecurity dict"
fi

if plist_has "$plist" 'NSAppTransportSecurity:NSAllowsLocalNetworking'; then
  echo "patch-ios-plist: NSAllowsLocalNetworking already present"
else
  "$PLISTBUDDY" -c 'Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true' "$plist"
  echo "patch-ios-plist: added NSAllowsLocalNetworking = true"
fi

if plist_has "$plist" 'NSLocalNetworkUsageDescription'; then
  echo "patch-ios-plist: NSLocalNetworkUsageDescription already present"
else
  # A value with spaces goes inside double quotes in the -c string; PlistBuddy
  # rejoins the tokens and strips the outer quotes (Apple's man page shows
  # exactly this: Add :CFBundleGetInfoString string "App version 1.0.1").
  "$PLISTBUDDY" -c "Add :NSLocalNetworkUsageDescription string \"$USAGE_DESCRIPTION\"" "$plist"
  echo "patch-ios-plist: added NSLocalNetworkUsageDescription"
fi

if plist_has "$plist" 'NSCameraUsageDescription'; then
  echo "patch-ios-plist: NSCameraUsageDescription already present"
else
  # NOT the PlistBuddy -c form used above: PlistBuddy's command parser rejects
  # the apostrophe in "app's" inside a quoted value (Parse Error: Unclosed
  # Quotes — CI run 50628419380, 2026-12-20). plutil takes the value as plain
  # argv, so any text is safe; plutil is already required for the lint below.
  plutil -insert NSCameraUsageDescription -string "$CAMERA_USAGE_DESCRIPTION" "$plist"
  echo "patch-ios-plist: added NSCameraUsageDescription"
fi

# Verify the result — and that the plist is still valid.
for keypath in 'NSAppTransportSecurity' 'NSAppTransportSecurity:NSAllowsLocalNetworking' 'NSLocalNetworkUsageDescription' 'NSCameraUsageDescription'; do
  if ! plist_has "$plist" "$keypath"; then
    echo "patch-ios-plist: verification failed — ':$keypath' is still missing." >&2
    exit 1
  fi
done
plutil -lint "$plist"
echo "patch-ios-plist: done"