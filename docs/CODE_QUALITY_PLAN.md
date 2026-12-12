# VoiceAssistants — Code Quality Plan

Date: 2026-12-11
Scope: the whole first-party codebase (sidecar `.mjs`, browser JS, tests, tooling).
Rust/Swift are assessed but **not modified** in this pass (no Rust toolchain on this
machine; changes there cannot be verified — see "Out of scope").

## 1. Assessment (evidence)

### 1.1 Structure — GOOD, minor gaps

- Clear layering: Tauri 2 Rust shell (`showcase/tauri/src-tauri`), Node sidecar brain
  (`showcase/tauri/sidecar`, 60 ESM modules, 14,279 lines), shared browser JS
  (`showcase/jarvis`, 23 files, 9,886 lines), native helpers (voice-win/hands-win Rust,
  macOS Swift), tests (`sidecar/test`, ~100 files), CI (`.github/workflows`).
- `node_modules/` untracked (verified: 0 tracked paths), `.gitignore` covers build
  output, secrets, OS files. Governance docs present: AGENTS.md, CONTRIBUTING.md,
  SECURITY.md, PRIVACY.md, THIRD_PARTY_NOTICES.md, LICENSE (AGPL-3.0 kept from upstream).
- Gaps found:
  - No `.editorconfig`, no formatter/linter config anywhere (AGENTS.md:29 admits it).
  - `slides/` (conference deck + ~50 MB assets) lives in an app repo; upstream artifact,
    README links to it. Left in place (see Out of scope).
  - Product branding still upstream "Jarvis" everywhere (README, package.json,
    tauri.conf.json, installers). That is the separate pending rebrand task, not this plan.

### 1.2 Style vs Google style guides — naming OK, formatting NOT enforced

- Naming already Google-compatible: camelCase functions/vars, PascalCase classes
  (Spring, ReplyStream, ClaudeCodeAgent), UPPER_SNAKE constants (JOB_KINDS, DIR),
  single quotes dominant (e.g. sidekick.mjs 1,241 single vs 67 double quote chars).
- Formatting inconsistent across files: some 2-space, some 4-space indent
  (activity.mjs mostly 4-space; sidekick.mjs mixed); long lines everywhere
  (sidekick.mjs: 871 lines > 100 chars; tools.mjs: 411); countries.mjs all double quotes.
- Decision: enforce one consistent Google-flavored format via Prettier:
  2-space indent, single quotes, semicolons, trailing commas, `printWidth: 100`.
  Deviation from the strict 80-char Google limit: the codebase is dense with long
  regexes/URLs that cannot be wrapped meaningfully; 80 would churn every file for
  zero readability gain. 100 is documented here as the deliberate choice.

### 1.3 Comments — PARTIAL coverage

- Sidecar: every module has a header comment; JSDoc is good on some files
  (store.mjs 31 blocks, platform.mjs 17, safety.mjs 17) but thin on the biggest:
  sidekick.mjs 6 blocks / 3,219 lines, tools.mjs 10 / 1,257, claudecode.mjs 3 / 553,
  speaker.mjs 2 / 427, countries.mjs 0.
- Browser JS (showcase/jarvis): essentially no JSDoc (25 blocks across 23 files,
  9,886 lines); inline comments exist but are sparse on the big files (ink.js 2,386
  lines: 1 block).
- Target: every class and every function (exported or not) gets one compact JSDoc
  summary; modules keep/extend a header comment. Test files are exempt (test names
  are self-documenting).

### 1.4 Design patterns — SOLID core, one god module

Strengths (keep):
- Single-responsibility ESM modules; one concern per file.
- Central safety gatekeeper: everything touching files/commands/URLs goes through
  `safety.mjs` (mandated by AGENTS.md rules, tested).
- Robust persistence: atomic writes (temp+fsync+rename), per-file write serialisation,
  0600 perms, `*.corrupt-<time>` quarantine (store.mjs).
- Process isolation: shell <-> brain over stdio JSON lines; stdout is the protocol,
  all logging on stderr (sidekick.mjs header).
- Zero-cost hybrid routing: job-kind word matching picks a heavy model, misses fall
  back to the default (route.mjs).
- ~100 test files with a per-file-process runner (test/run.mjs).

Weakness (documented, not refactored here):
- `sidekick.mjs` is a 3,219-line orchestrator importing ~90 modules, with no direct
  test coverage. Splitting it is high-risk/low-reward without a runtime harness;
  recommended as a follow-up roadmap item (extract per-feature handlers behind the
  existing message loop, add characterization tests first).

### 1.5 Baseline verification (before any change)

- `npm test` (sidecar): all test files pass EXCEPT `safety.test.mjs`, which crashes
  with EPERM on `fs.symlinkSync` (~line 541): Windows without Developer Mode cannot
  create symlinks. Other symlink tests in the same file already skip gracefully;
  this block does not. Pre-existing, environment-specific.
- `npm run build` (esbuild bundle + rebrand word check): to be run after changes.

## 2. Execution phases

### Phase 1 — Tooling and configuration
1. Root `.editorconfig`: UTF-8, final newline, trimmed trailing whitespace;
   2-space for web files (js/mjs/css/html/json/yml), 4-space for Rust/Swift.
2. Root `.prettierrc.json` + `.prettierignore`:
   `{ printWidth: 100, tabWidth: 2, singleQuote: true, semi: true,
   trailingComma: 'all', endOfLine: 'lf', arrowParens: 'always' }`;
   ignore node_modules, dist, target, beats/*.pcm, slides, docs/art, lockfiles.
3. `sidecar/package.json`: add `prettier` as explicit devDependency (pin the version
   already installed, 3.10.1), add scripts `format` / `format:check`.
4. AGENTS.md: replace "There is no linter configured yet." with the formatter
   workflow (`npm run format`, `npm run format:check`).

### Phase 2 — Test fix (Windows parity)
- `sidecar/test/safety.test.mjs`: make the `_raw` symlink block skip gracefully on
  EPERM (same pattern as the existing "symlink cases skipped" handling) instead of
  crashing the run on Windows without Developer Mode.

### Phase 3 — Mechanical formatting (Prettier)
- Run `prettier --write` over: `sidecar/*.mjs`, `sidecar/test/*.mjs`,
  `sidecar/beats/make.mjs`, `showcase/jarvis/*.js`, `showcase/panel/*.js`,
  `showcase/onboarding/onboarding.js`.
- Verify immediately: `node --check` on every file, `npm test`, `npm run build`.

### Phase 4 — Comment pass (compact JSDoc on every class and function)
- Sidecar modules (~60 files, ~994 functions, 553 exports, 12 classes): module header
  kept/extended; one-line JSDoc on every exported function/const/class and every
  non-exported function that lacks one. Comments must describe actual behaviour
  read from the code — never invented.
- Browser JS (23 files): header comment per file + JSDoc on every named function,
  class, and public member attached to `window.Jarvis`.
- Test files exempt. Rust/Swift out of scope (see below).
- Executed with parallel subagents on disjoint file groups; each file verified with
  `node --check` right after editing.
- After the pass: full `npm test` + `npm run build` + `prettier --check` must be green;
  diffs sampled to confirm comment-only changes.

Status (2026-12-12):

- Sidecar modules + `sidekick.mjs`: **done**. The pass spanned commits `101123e`,
  `acf75d8`, `bf2a638`, `b3e90ca`, `2ed9c7e`, `1a2ee9f` and `bb14339`; every batch was
  comments-only with `node --check` + prettier verified. An independent top-level
  rescan of `sidekick.mjs` reports **0 declarations without a JSDoc block**.
- Browser JS (`showcase/jarvis/*.js`): **in progress**. `ink.js` carries 217 JSDoc
  blocks from the earlier pass; `agent.js` is mostly object-literal/data code. The
  continuation pass was interrupted mid-scan and left no uncommitted edits — re-run
  an AST rescan before claiming completion for this group.

### Phase 5 — Final verification and report
- `npm test` green on Windows (symlink block skips, everything else passes).
- `npm run build` succeeds (esbuild + rebrand word check).
- `npm run format:check` clean.
- `git diff --stat` summary; report changed/added comment coverage per area.

### Phase 6 — Design pattern assessment and decision

Assessment — patterns the codebase already uses (all fit their purpose, keep them):

| Concern | Pattern | Where |
| --- | --- | --- |
| Composition | Facade / composition root | `sidekick.mjs` (single entry wiring ~60 modules) |
| Side effects | Gatekeeper / interceptor | `safety.mjs` — every file/command/URL op passes it (AGENTS.md-mandated, tested) |
| Persistence | Repository + atomic write + serialised queue | `store.mjs` (temp+fsync+rename, per-file chains, 0600, corrupt quarantine) |
| Model selection | Strategy | `route.mjs` (job-kind word matching), `providers.mjs` |
| Events | Observer / pub-sub + stream filters | `agentstream.mjs`, `reply.mjs` (EchoFilter, ReplyStream) |
| Object creation | Factory functions | `createTools`, `createSpeaker`, `createLimits`, `createActivity`, `createLiveCall` |
| Isolation | Process-per-concern over stdio JSON | Rust shell <-> Node brain; one process per background agent |

Gaps found:
1. `sidekick.mjs` is a god orchestrator: 3,219 lines, ~90 imports, a large tool-dispatch
   switch (~line 1589), and config/look/voice data clusters mixed with logic. No direct
   tests for the message loop itself.
2. Pure data clusters (LOOKS, LOOK_GREETINGS, LOOK_BODY, LOOK_STYLE, DEFAULTS, OAUTH,
   PROVIDER_LABELS, SIGNIN_NAMES, FAST) live inside the orchestrator instead of data modules.
3. Browser JS shares `window.Jarvis` globals — the upstream architecture; not refactored here.

Decision: adopt **Facade + Command/Registry** incrementally and formalise **Factory/DI** at
the composition root. Keep gatekeeper, repository, strategy, observer and process isolation
as they are. Hard constraints: behaviour-preserving steps only; every step verified by the
unit suite + e2e tests + bundle; no new runtime dependencies; Rust/GUI tiers verified in CI,
not locally.

### Phase 7 — Incremental refactor (implementing the decision)

- 7a (DONE 2026-12-11): extracted the look catalog out of `sidekick.mjs` into the new data
  module `looks.mjs` (`DEFAULT_LOOK`, `LOOKS`, `LOOK_GREETINGS`, `LOOK_BODY`, `LOOK_STYLE`,
  each with a compact JSDoc summary); `sidekick.mjs` imports them — zero-logic move. The
  provider / sign-in constants (`SIGNIN_NAMES`, `FAST`, `PROVIDER_LABELS`, `MENU_PROVIDERS`)
  already sit in the config area and stay there. `looks.test.mjs` scan targets re-pointed at
  the new module. Verified: full suite green (exit 0), `npm run build` green, prettier clean.
- 7b (DEFERRED with evidence, 2026-12-11): the stdio loop has 99 `m.type` branches, and 26
  source-pinning assertions across 9 test files pin their inline shapes (live_look, live_wake,
  ob_voicemode, quiz_done and similar). Converting to a handler registry first requires
  rewriting that pinning layer — the same "characterisation tests first" prerequisite this
  plan already sets for the deep split. Doing it without that net would violate the
  behaviour-preserving constraint. Path forward (strangler-fig): as per-branch
  characterisation tests land, move branches to named handlers behind a registry, starting
  with the largest cohesive group (the Live-call handlers).
- 7c (not started): extract the tool-dispatch switch into a module only if 7b lands cleanly;
  otherwise it stays a documented roadmap item. A full god-module split remains roadmap
  (needs characterization tests + runtime harness).

### Phase 8 — Thorough testing (unit, integration, system)

- Unit: the full sidecar suite (`npm test`, ~100 files, per-file processes).
- Integration: `e2e-classic`, `e2e-live` and the cp11-14 replay tests (in the suite) drive
  the real tool wiring against fake hands/open/fetch/agents; `agentrun` worker tests.
- System (local): `npm run build` (bundle + rebrand word check), then a startup smoke of
  the bundled `dist/sidekick.mjs` with a temp `JARVIS_DATA_DIR` and scripted stdio — it
  must start and speak the protocol without touching the real home folder, screen or network.
- System (CI): the full 3-OS matrix in `.github/workflows/ci.yml` — Tauri dev build,
  cargo shell/voice/hands tests, helper self-tests, and app-launch smoke tests
  (Linux under Xvfb, Windows app start + sidecar start check).

### Phase 9 — CI enforcement, commits and push

1. Add a `Check formatting` step (`npm run format:check`) to `ci.yml` so the style standard
   is enforced on every push, not just locally.
2. Commit in logical chunks following the repo's emoji-subject convention
   (`<emoji> [type] scope: subject`; `.githooks/commit-msg` validates): tooling/config,
   formatting, test fixes, comment pass, refactor, plan doc.
3. Push to `origin main`.
4. Watch GitHub Actions (`gh run watch`) across all three OS legs until green; fix-forward
   any failure the local tiers could not catch.

## 3. Out of scope (deliberate, with reasons)

1. **Rust and Swift code** (src-tauri, voice-win, hands-win, voice/*.swift): no Rust
   toolchain on this machine — rustfmt/cargo cannot run, and doc-comment edits cannot
   be compile-verified. Follow-up: run `cargo fmt` + add `///` on `pub` items on a
   dev machine or in CI. Current state: main.rs documented (123 doc lines / 100 fns),
   voice-win/main.rs thin (14 / 58).
2. **Full `sidekick.mjs` split and tool-dispatch extraction**: Phase 7 does the safe,
   behaviour-preserving part (data extraction + handler registry); the deep split stays a
   roadmap item until characterization tests and a runtime harness exist. The browser JS
   `window.Jarvis` global architecture is upstream's and is not restructured here.
3. **Rebrand to VoiceAssistants** (README, package.json names, tauri.conf.json,
   get.sh/get.ps1 URLs): separate pending task from the earlier session.
4. **slides/ relocation**: upstream artifact linked from README; moving it is a user
   decision, not a code-quality fix.
5. **ESLint**: Prettier enforces the formatting rules that matter here; a ruleset
   (naming, unused vars) is a good follow-up once the team agrees on overrides.
6. **Committing and pushing**: explicitly approved by the user (2026-12-11). Phase 9
   commits in logical chunks following the emoji-subject convention, pushes to
   `origin main`, and watches CI until green.

## 4. Acceptance criteria

- [ ] `.editorconfig`, `.prettierrc.json`, `.prettierignore` in place; format scripts wired.
- [ ] `npm run format:check` exits clean on all first-party JS.
- [ ] `npm test` passes on Windows (pre-existing symlink crash fixed to a graceful skip).
- [ ] `npm run build` succeeds.
- [ ] Every sidecar module and browser JS file has a header comment; every class and
      function has a compact JSDoc summary derived from its actual behaviour.
- [ ] AGENTS.md reflects the new tooling.
- [ ] Design pattern assessment and decision documented (Phase 6); refactor steps are
      behaviour-preserving (suite + e2e green before and after each step).
- [ ] Unit + integration + system tiers all green locally (suite, e2e, bundle + startup smoke).
- [ ] CI enforces formatting (`format:check` step), is green on all three OS legs after
      push, and commits follow the emoji-subject convention.