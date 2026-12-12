# Jarvis Console — mobile

Expo (React Native) client for the Jarvis desktop assistant, revived from the
archived `jarvis-interface` app. The display name is **Jarvis Console**; the
slug `personal-console` and bundle id `app.personalconsole.client` are kept
for continuity (renaming them later is a documented option, not a blocker).

## Screens

- **Connect** (`App.tsx`, routed at `/`): desktop address, an optional
  "Allow LAN http" toggle, and an optional pairing token. The origin, token,
  and LAN choice are stored in `expo-secure-store` (`src/lib/storage.ts`).
- **Console** (`src/app/console.tsx`): `react-native-webview` loading
  `<origin>/m` with the pairing token appended as a URL fragment
  (`#token=***`). `onShouldStartLoadWithRequest` keeps every navigation
  inside the validated origin (`src/lib/connection.ts`). The embedded `/m` console includes
  Hermes profile/session/cron browsing and the text chat with agents (added 2026-12).
- **Status** (`src/app/status.tsx`): link health via `fetch` of
  `<origin>/api/status` (Bearer token when set), showing the desktop version
  and the last reported error.

## Connection security model

- Default transport is **HTTPS-only** (`normalizeOrigin`): no credentials,
  path, query, or fragment. This is the archived rule and stays covered by
  `tests/connection.test.mjs`.
- **LAN mode is opt-in.** `resolveDesktopOrigin(value, { allowLan })` is used
  by the Connect screen; `allowLanHttpOrigin` additionally accepts `http://`
  origins, but only for private LAN IPv4 literals (`192.168.*`, `10.*`,
  `172.16–31.*`) and still without credentials, path, or query. The LAN
  choice is a user preference stored with the origin.
- The pairing token is stored in the platform secure store and travels as a
  **URL fragment** (`#token=*** on `/m` — fragments are never sent to
  servers, so the token never reaches desktop access logs — or as a
  `Authorization: Bearer` header on `/api/*` requests.
- WebView navigation is restricted to the exact validated origin; http
  origins are only ever whitelisted when LAN mode is on.

## Pairing setup (desktop LAN toggle + token)

Per `docs/HERMES_CONSOLE_PLAN.md` §4.3, the desktop sidecar panel toggle
"Allow phone connection" binds the LAN interface and generates a pairing
token (shown once, storable in the data dir, resettable). On the desktop,
loopback connections are token-exempt; LAN connections require the token.

On the phone:

1. Open **Connect**, enter the desktop address (for example
   `http://192.168.1.50:8742` for LAN, or an HTTPS address such as a
   Tailscale name).
2. For a plain-LAN desktop, enable **Allow LAN http** (private ranges only).
3. Paste the pairing token from the desktop panel (optional when the desktop
   needs no token, e.g. loopback).
4. Tap **Connect my desktop**. The token is saved on-device and used for the
   console fragment and status Bearer header.

## iOS via Sidestore

No App Store account or provisioning profile is involved; Sidestore re-signs
the app on-device.

1. On macOS with Xcode installed, run `python scripts/build_native.py ios`.
   This runs `expo prebuild` (Continuous Native Generation), then
   `xcodebuild` with code signing disabled, producing
   `build/PersonalConsole-unsigned.ipa`.
2. Sideload the unsigned IPA with **Sidestore**; it re-signs with your Apple
   ID — no App Store, no provisioning certificates.
3. **LAN http note:** `app.json` declares the
   `NSAppTransportSecurity.NSAllowsLocalNetworking` ATS exception so iOS
   allows cleartext loads on the local network (the v1 LAN transport decision
   in the plan). Re-signing preserves the Info.plist. HTTPS origins remain
   the documented upgrade path and need no exception.

`scripts/build_native.py` and `scripts/reuse_native.py` are restored as-is
from the archive and keep their `PersonalConsole`-era artifact and workspace
names. If `expo prebuild` names the generated Xcode workspace after the new
display name ("Jarvis Console"), update the `-workspace`/`-scheme` arguments
in `scripts/build_native.py` to match before building on macOS (not
verifiable without Xcode).

## Android APK

`python scripts/build_native.py android` runs `expo prebuild` followed by
`gradlew assembleRelease`, producing `build/PersonalConsole.apk`. This
requires the Android SDK and JDK 17. CI runs the mobile checks (tests,
typecheck, lint) on every push; native artifacts are built with these scripts
on a machine that has the SDK. `scripts/reuse_native.py` re-downloads a
previously built artifact only when native inputs are unchanged and the push
came from `main`.

## Tests and checks

```bash
npm ci                 # install from the restored lockfile
npm test               # node --test tests/*.test.mjs (--experimental-strip-types)
npm run typecheck      # tsc --noEmit
npx eslint .           # lint per eslint.config.js (expo lint may demand interaction)
```

- `tests/connection.test.mjs` — the archived HTTPS-only origin and navigation
  rules (unchanged).
- `tests/lan.test.mjs` — `allowLanHttpOrigin` private-range acceptance and
  rejections, `resolveDesktopOrigin` defaults and opt-in, and console URL /
  token-fragment building.
- `tests/status.test.mjs` — `/api/status` payload summarization.
- `.maestro/onboarding.yaml` — on-device Maestro flow exercising the default
  HTTPS-only rejection (LAN toggle off).