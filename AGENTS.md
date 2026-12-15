# AGENTS.md

VoiceAssistants (a jarvis fork, based on Roamies): a Tauri 2 desktop app (Rust shell in `showcase/tauri/src-tauri`), a Node sidecar that runs the
agent (`showcase/tauri/sidecar`), shared browser JS in `showcase/voiceassistants`, macOS Swift helpers built by
`src-tauri/build.rs`, and two Windows helpers built by `build.sh` for Windows targets: voice
(`src-tauri/voice-win`, Rust + Parakeet; `--transcribe <wav>` and `--test-audio <wav>` test speech without a
Windows PC, see the top of its `main.rs`) and hands (`src-tauri/hands-win`, the twin of `hands/main.swift`: same
commands and JSON, over Win32, UI Automation and Windows OCR). Only hands-win's `logic.rs` builds off Windows, so
`cargo test` there runs its checks anywhere; `voiceassistants-hands --smoke` drives Notepad on a real Windows desktop (CI).
From a Mac, `cargo xwin check --target x86_64-pc-windows-msvc` type-checks the Windows code with the real SDK.

Linux (beta) uses the same voice helper (`voice-win` builds for Linux too: ALSA mic, talk keys over X11, and a
`toggle` command for `voiceassistants --talk` on Wayland) and no hands helper. Its shell code is `src-tauri/src/linux.rs`:
every window is an X11 window (`GDK_BACKEND=x11` on Wayland, through XWayland), the overlay lets clicks through by
region (the page reports its click areas, `host.js` → `set_hit_rects`) instead of following the cursor, and
screenshots, copying, Open at Login and AppImage-only updates live there. Debug aids: `VOICEASSISTANTS_TRACE=1` prints the
overlay's click areas, and in debug builds `VOICEASSISTANTS_TEST_AUDIO=<wav>` stands in for the microphone.

## Commands

```sh
cd showcase/tauri/sidecar && npm ci     # install sidecar deps
npm test                                # sidecar tests (reply stream, storage, pointing, safety, voice model download)
npm run build                           # bundle the sidecar into dist/
cd .. && ./build.sh dev                 # web files + sidecar + debug `cargo build`
./build.sh                              # release bundle for this OS (signs on macOS if a Developer ID is in the keychain)
```

Iterating without a full release: the app runs the *bundled* sidecar (`sidecar/dist/sidekick.mjs`,
copied to `target/debug/sidecar/` at build time), not the source, and serves the panel from
`showcase/tauri/dist/`. So after editing sidecar modules run `npm run build`, after editing
`showcase/panel/` copy it over with `cp -r showcase/panel/. showcase/tauri/dist/panel/`, then restart
`cargo tauri dev` — it watches neither, and a stale `dist/` is exactly how a change fails to show up.

There is no ESLint ruleset yet. Formatting is enforced with Prettier (config in the
repo-root `.prettierrc.json`, ignores in `.prettierignore`): from `showcase/tauri/sidecar`,
`npm run format` rewrites first-party JS (sidecar modules, tests, `showcase/voiceassistants`,
`showcase/panel`, `showcase/onboarding`) and `npm run format:check` verifies it (the
check CI can run). Style: 2-space indent, single quotes, semicolons, trailing commas,
100-column width (a deliberate deviation from the 80-column Google limit: the dense
regexes here do not wrap meaningfully).

Releases: bump the version in `tauri.conf.json`, `Cargo.toml` and `Cargo.lock`, then push a matching `v*` tag (or run
`.github/workflows/release.yml` by hand). It builds a macOS DMG (Apple silicon and Intel), an unsigned Windows installer
and the Linux beta (AppImage, .deb, .rpm, built on Ubuntu 24.04 because ONNX Runtime needs glibc 2.38) into a draft
GitHub release. Mac builds are signed and notarized only when the Apple secrets are set, and ad-hoc signed otherwise.
The Linux leg may fail without stopping the release. Asset names carry no version (`VoiceAssistants-macos-arm64.dmg`,
`VoiceAssistants-windows-x64-setup.exe`, ...) because the one-line installers `get.sh` (macOS, Linux) and `get.ps1` (Windows,
stock PowerShell 5.1) download `releases/latest/download/<name>`. Keep the names in those scripts and in release.yml
in step. `latest.json` is written only when the updater signing key is set.

## Commits

Subject: `<emoji> [type] scope: subject`, then short bullets in the body, for example `✨ [feat] install: one-line
curl installers`. Types: ✨ feat · 🐛 fix · 🔧 chore · ♻️ refactor · 🧪 test · ⚡ perf · 📝 docs · 👷 ci · 💄 ui ·
🔒 security · ⏪ revert · 🚧 wip.

- `.githooks/commit-msg` rejects other subjects (git's own Merge, Revert and fixup! subjects pass). Enable it once
  per clone: `git config core.hooksPath .githooks`.
- Squash merges use the pull request title, so the title follows the same format; `.github/workflows/pr-title.yml`
  checks it with the same hook.

## Rules

- Every tool that touches files, commands, URLs or other apps goes through `showcase/tauri/sidecar/safety.mjs`
  (tested in `test/safety.test.mjs`); the hands helpers also refuse to type or click in the apps in `HANDS_OFF`
  (by bundle id in `hands/main.swift`, by program name in `hands-win/src/logic.rs`).
  Add a test case with every rule change.
- In-app updates read `latest.json` from the newest published release, signed with the key in the
  `TAURI_SIGNING_PRIVATE_KEY` secret. Keep `plugins.updater.pubkey` in `tauri.conf.json` matching it.
  When GitHub's release links fail, the updater falls back to the copy on the `updates` branch, which
  `.github/workflows/update-feed.yml` writes whenever a release is published; downloads go through the API.

- CI lives in `.github/workflows/ci.yml` and must stay green.
- Never commit with `--no-verify`.
- Never commit experiments (prototypes, test pages, design tools). They stay local and are listed in `.git/info/exclude`; check `git status` before every commit.
- Never commit secrets (Apple ID passwords, certificates, `~/.gg/auth.json`); signing credentials go in GitHub Actions secrets.

<!-- code-review-graph MCP tools -->
## MCP Tools: code-review-graph

**This project has a knowledge graph. Start with the code-review-graph
MCP tools to narrow scope, then read the source.** The graph is cheaper than scanning files and
gives you structural context (callers, dependents, test coverage) that file search cannot.

### When to use graph tools FIRST

- **Exploring code**: `semantic_search_nodes_tool(include_source=True, expand_neighbors=True)`
- **Understanding impact**: `get_impact_radius_tool` instead of manually tracing imports
- **Code review**: `detect_changes_tool` + `get_review_context_tool` instead of reading entire files
- **Finding relationships**: `query_graph_tool` with callers_of/callees_of/imports_of/tests_for
- **Architecture questions**: `get_architecture_overview_tool` + `list_communities_tool`

### Verify in the source

- Answer from `include_source=True, expand_neighbors=True`; read a file only if truncated.
- Do not change code from graph output alone: for any non-trivial change,
  read the implementation and the relevant tests before concluding.
- Verify the exact source when touching behavior, database logic, migrations, retries, fallbacks,
  recovery, or compatibility code.
- When the graph and the source disagree, the source wins. The graph may be stale.
- An empty graph result can mean "not indexed" or "not statically visible", not "does not exist".

### Key Tools

| Tool | Use when |
| ------ | ---------- |
| `detect_changes_tool` | Reviewing code changes — gives risk-scored analysis |
| `get_review_context_tool` | Need source snippets for review — token-efficient |
| `get_impact_radius_tool` | Understanding blast radius of a change |
| `get_affected_flows_tool` | Finding which execution paths are impacted |
| `query_graph_tool` | Tracing callers, callees, imports, tests, dependencies |
| `semantic_search_nodes_tool` | Finding functions/classes by name or keyword |
| `get_architecture_overview_tool` | Understanding high-level codebase structure |
| `refactor_tool` | Planning renames, finding dead code |

### Workflow

1. The graph auto-updates on file changes (via hooks).
2. Use `detect_changes_tool` for code review.
3. Use `get_affected_flows_tool` to understand impact.
4. Use `query_graph_tool` pattern="tests_for" to check coverage.
<!-- /code-review-graph MCP tools -->
