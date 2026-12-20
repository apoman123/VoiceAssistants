# THEME.md — the desktop design language in mobileweb (wave-2 contract)

> **For the V agents:** this file is the contract. Build your view's DOM with the class
> vocabulary below (the same classes the existing views use), style with the tokens
> (never literals), and keep every touch target ≥ 44px (≥ 48px on coarse pointers —
> §4.2). Desktop source of truth: `showcase/panel/panel.css` + `showcase/panel/agents-theme.css`
> (+ the palette in `showcase/onboarding/onboarding.css`). Measure against the desktop at
> 400×600 before deviating — the page-by-page measurements live in the **parity spec**
> `.hermes/plans/2026-12-20-mobile-parity-spec.md` (M1): §1 nav geometry, §4 your page's
> structure/controls/strings, §5 mouse-dependent adaptations, §6 overflow register,
> §7 the checklist you are measured against. If you need a class or token that is
> missing here, **report it — do not improvise new ones inside your view file.**

## 1. The palette (ported tokens)

The desktop is an LED panel: near-black teal backgrounds, one bright mint accent, dashed
hairlines, monospace type. All of these live in `styles.css` `:root` — use the names,
never raw hex.

| Token                                                            | Value                                                                                                      | Desktop source / role                                               |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `--bg`                                                           | `#051214`                                                                                                  | onboarding `--bg` — page background                                 |
| `--panel`                                                        | `#071a1c`                                                                                                  | onboarding `--panel` — sidebar/cards/drawer fill                    |
| `--ink`                                                          | `#e8fffa`                                                                                                  | `--ink` — primary text                                              |
| `--ink-2`                                                        | `#b4d8d1`                                                                                                  | `--ink-2` — secondary text                                          |
| `--ink-3`                                                        | `#8ab8b0`                                                                                                  | `--ink-3` — muted text, labels, meta                                |
| `--accent`                                                       | `#78ffe2`                                                                                                  | `--accent` — the LED accent: current nav, focus, primary fills      |
| `--accent-hi` / `--accent-lo`                                    | `#a8ffed` / `#5ce6c9`                                                                                      | accent tints                                                        |
| `--accent-ink`                                                   | `#032722`                                                                                                  | text on an accent fill                                              |
| `--line`                                                         | `#1d4a48`                                                                                                  | `--line` — dashed hairlines, row separators                         |
| `--line-hi`                                                      | `#2f7c74`                                                                                                  | `--line-hi` — control borders, pressed frames                       |
| `--line-hot`                                                     | `#4fbfa9`                                                                                                  | `--line-hot` — hot emphasis border                                  |
| `--danger`                                                       | `#ffb4a8`                                                                                                  | `--danger` — destructive text                                       |
| `--chrome`                                                       | `#0b2527`                                                                                                  | agents-theme `--hz-chrome` — tab rails                              |
| `--surface`                                                      | panel+4% ink                                                                                               | `--hz-surface` — input fills                                        |
| `--surface-high`                                                 | panel+10% ink-2                                                                                            | `--hz-surface-high` — cards, assistant bubbles                      |
| `--surface-highest`                                              | panel+18% ink-2                                                                                            | `--hz-surface-highest` — neutral pills                              |
| `--accent-soft`                                                  | accent 15% + panel                                                                                         | `--hz-accent-soft` — prompt/gateway cards                           |
| `--primary-container`                                            | accent 16% + panel                                                                                         | `--hz-primary-container` — selected chips/buttons                   |
| `--secondary-container`                                          | accent 10% + panel                                                                                         | `--hz-secondary` — tonal buttons                                    |
| `--on-status`                                                    | bg 88% + accent                                                                                            | `--hz-on-status` — text on solid status fills                       |
| `--green` `--red` `--yellow` `--warm` `--purple` `--info`        | `#3ddc97` `#ff6b81` `#e6b45c` `#e0a08c` `#b3a9e8` `#4da8ff`                                                | agents-theme status colors (brand-fixed; always pair with the word) |
| `--danger-container` `--success-container` `--warning-container` | status 12–14% + panel                                                                                      | `--hz-*-container`                                                  |
| `--state-hover` / `--state-press`                                | ink 8% / 12%                                                                                               | `--hz-state-hover/press`                                            |
| `--row-hover`                                                    | accent 7%                                                                                                  | `--hz-row-hover`                                                    |
| `--disabled-opacity`                                             | 0.38                                                                                                       | `--hz-disabled-opacity`                                             |
| `--display`                                                      | `'Doto', ui-monospace, monospace`                                                                          | headline face (titles)                                              |
| `--mono`                                                         | `'Martian Mono', …, ui-monospace, 'SF Mono', Menlo, Consolas, monospace`                                   | the brand face — everything else                                    |
| `--ease`                                                         | `cubic-bezier(0.2, 0.8, 0.2, 1)`                                                                           | brand motion                                                        |
| `--px-notch`                                                     | the stepped-corner polygon                                                                                 | the pixel frame (nav links; onboarding `.px`)                       |
| radii                                                            | `--radius-sm` 8px · `--radius-md` 12px · `--radius-lg` 16px · `--radius-xs` 4px                            | agents-theme `--hz-radius-*` (pill = 999px)                         |
| metrics                                                          | `--touch-target` 44px · `--tab-bar-height` · `--header-height` · `--page-inset-x` 16px (= desktop `--gut`) | mobile layout                                                       |

Legacy `--ui-*` token names still exist and are **re-pointed onto the palette above**
(`--ui-accent` = `--accent`, `--ui-bg-chrome` = `--bg`, `--ui-text-tertiary` = `--ink-3`,
`--ui-red` = `--red`, …). Old code that references them keeps working; **new code should
use the desktop names**. Type scale: desktop `--t-head` 13px / `--t-body` 12px /
`--t-small` 11px maps onto the existing rem sizes (13px = 0.8125rem, 12px = 0.75rem,
11px = 0.6875rem); bubble prose is 15px (0.9375rem) — the desktop promotes it one step
on narrow windows, mobile lives there permanently.

**Fonts:** the brand faces (Doto, Martian Mono) are not vendored into mobileweb (their
woff2 files live in `showcase/onboarding/fonts/`, outside this agent's ownership), so
the stacks fall back to `ui-monospace`/Menlo/Consolas. The stack names them first — if
the parent later vendors the fonts + adds `@font-face`, every page picks them up with no
CSS change. Do not add font files yourself.

## 2. Nav geometry — the desktop measured at 400×600

Measured with a static harness linking the real deployed CSS
(`showcase/tauri/dist/panel/panel.css` + `agents-theme.css` + onboarding palette) in a
400×600 viewport (Playwright, 2026-12-20):

- **No responsive collapse.** The sidebar is a fixed `--side: 148px` column at every
  window size — 37% of a 400px width. The body pane gets the remaining 250px
  (16px gutters, 234px content).
- The sidebar holds **12 text-only nav items** (`Home … What's new`, desktop order),
  each 127×32px (min-height 32px), gap 2px, font Martian Mono **12px/700**, padding
  7px 8px, `white-space: nowrap`, pixel-notch clip-path (`.px` frame, 2px steps).
- **Current page**: accent text (`#78ffe2`), 700 weight, accent frame, `#0a2a28` fill.
- 12 items × 32px + gaps = 406px — fits a 600px-tall window without scrolling
  (`overflow-y: auto` only when shorter).
- Separators are **1px dashed `--line`** (sidebar edge, list rows, note bars).
- Header: 86px tall (avatar canvas + Doto 900 22px title + version).

**The phone mirror** (implemented in `index.html` + `app.js` + `styles.css`):

- A 148px permanent rail is not viable on a phone, so the sidebar becomes an
  **overlay drawer** (`.nav-drawer`, behind the header's ☰ `.nav-menu` button): the
  same list, same order, same item styling (pixel-notch links, dashed container edge,
  accent current-page fill `#0a2a28`), with **44px** min-height items (touch mirror of
  the desktop's 32px) and 13px labels (one step up from 12px for touch).
- The bottom **tab bar** (`.tab-bar`) keeps the four highest-traffic destinations —
  **Home / Sessions / Chat / More** — styled like the desktop's `.tab` (mono, accent
  current page + 2px underline). Everything else is one tap away in the drawer:
  12 desktop destinations under **Pages**, the mobile-only routes (**Profiles, Cron,
  Connect, Status**) under **This phone**.
- `render()` lights the drawer item for the exact view and the tab for its hub
  (`HUB_VIEWS` maps the rest to More).

**Parity-spec alignment (M1, `.hermes/plans/2026-12-20-mobile-parity-spec.md` §1/§6/§7):**
the independent 400×600 measurements there confirm the harness numbers above (fixed
148px sidebar — no width media query in panel.css; 12×127px nav items at 32px; 250px
body pane), so the drawer mirror stands. What the spec adds, and what is now done:

- **Nav order preserved** — the drawer lists the 12 destinations in exact desktop
  order (Home → What's new, verified against `panel/index.html` `data-page`), then the
  phone-only group; `aria-current="page"` marks the exact view (checklist §7).
- **Header overflow** (spec §6.1: the desktop title row clips at 400px) — the phone
  header carries only ☰ + title + status + notify toggle; quit/update are not in it.
- **Coarse pointers** (spec §6.8/§7: desktop navi 32px / btn 24-30px never grew — a
  parity gap) — `styles.css` bumps `--touch-target` to **48px under
  `@media (pointer: coarse)`**, which every component already consumes.
- **No horizontal overflow at 400×600** (checklist §7) — spec §6.2/§6.3 name the two
  desktop leaks: long-option `select`s and `.hz-card` code/URL lines. Mobile selects
  are `width:100%; min-width:0`; view code must keep `min-width: 0` / `overflow-wrap`
  on anything holding tokens, commands or URLs.
- **Setting rows** (spec §6.7: desktop squeezes selects to 104px at 400px) — on a
  phone, stack label over control; the `.setting` grid is not ported for this reason.
- **Mouse-dependent use cases** — spec §5 is the registry: never gate meaning on hover
  (tips ride as sr-only text), read-aloud/dictation keep their permission flows, and
  the QR-pairing inversion note (§5.16) is superseded for the mobile Connect view by
  the F1 dispatch: the phone **is** a scanner here (Scan QR button, manual entry kept
  as the fallback).

## 3. The class vocabulary (what a view module's output should look like)

Views return DOM built with `el()` from `lib/ui.js` — no innerHTML, no document.body
hacks (see `views/_template.js`). The house style, all pre-existing classes:

- **Page skeleton**: `el('div', {}, heading, group(...rows))` — a `view-heading` over
  each `group`.
- **Heads** — `.view-heading` (flex row, baseline) with `.view-heading-left` wrapping
  `h2` + optional `.count-pill`; the h2 is the desktop `.sub` label: mono 700 13px,
  uppercase, 0.08em tracking, `--ink-3`. Detail pages use `.detail-head` =
  `backButton(href)` (`.back-btn`, 44px) + `.detail-title`.
- **Cards** — `.group` (one flat container: `--panel` fill, 1px hairline at
  `--line` 60%, 12px radius) holding `.row`s separated by **1px dashed `--line`**
  (the desktop `.item` pattern; `:last-child` has none). `.row` = 44px min-height,
  6px/12px padding, transparent until `--row-hover`.
- **Row anatomy** — `.row-main` (flex:1) > `.row-title` (mono 500 15px, `--ink`,
  ellipsis) + `.row-meta` (12px, `--ink-3`); trailing `.row-side` (right-aligned
  column, 11px, tabular-nums) for chips/values. Rows are `<a class="row" href="#/…">`
  or `<button class="row" type="button">`.
- **Buttons** — `.state-action` (the workhorse: 44px min, mono, tonal fill,
  `--line-hi` hairline, 12px radius; `margin-top: 0` inline when beside siblings).
  `.new-chat-btn` (tonal pill action), `.ability-btn` / `.ability-btn-danger` (small
  row actions), `.cron-primary` (primary emphasis). Destructive = `--red` text /
  `--danger` outline (`.cron-danger`, inline `color: var(--ui-red)` still works).
- **Toggle rows** — `.switch-toggle` (+ `.on`): 44×26px track, accent knob when on,
  `role="switch"` + `aria-checked`. On/Off text chips: `.filter-chip[aria-pressed]`.
- **Chips / pills** — `.chip` with `data-tone` (`accent|green|red|yellow`): the
  desktop `.wn-kind` / `.hz-pill` pattern = **solid LED fill + `--on-status` text**
  (accent tone: `--accent` fill + `--accent-ink` text), 8px radius, mono 600.
  Selectable chips (filters, pickers) = `.filter-chip` pill, pressed state =
  `--primary-container` fill + accent 35% border.
- **Tab rows** (segmented pickers) — `.composer-mode-row` + `.mode-btn` (outlined
  pill, `.active` = primary-container) or `.filter-chips` > `.filter-chip`; the
  desktop's `.hz-tabs` rail equivalent.
- **Selects** — `.search-field` / `.chat-profile-select` / `.composer-perm-select`
  shells: `--surface` fill, 1px hairline at `--line-hi` 35%, 12px radius, **accent
  border on focus**, mono 13px. 44px min-height.
- **Sliders** — none in mobileweb yet; the desktop's `.effort-range` (accent track +
  square thumb) is the reference if a V agent needs one — report it, don't fork it.
- **KV rows** — `dl.kv` > `kvRow(label, value)` pairs: two-column grid, dt `--ink-3`,
  dd `--ink`, 14px, wrap anywhere. Cards holding a `dl.kv` carry inline
  `style="padding: 0.875rem"`.
- **Status** — `.status-dot[data-state=ok|error]` (green/red), `.app-status` header
  pill, `.chip` tones above. Never color alone: the word rides along.
- **Notes** — `.warn-note` (soft info, hairline box), `.chat-error` (`--red`),
  `.cron-note[data-tone]` (ok/warn/error), `.ability-note`, `.refresh-note` (centered
  12px `--ink-3`), `.view-note` (paragraph note).
- **States** — `loadingBlock()` / `errorBlock(err, retry)` / `emptyBlock(title, msg)`
  (`.state[data-kind]` panels; spinner = accent ring; retry = `.state-action`).
- **Chat surfaces** (views/chat.js, views/sessions.js — V8 aligns them later):
  `.chat-page` > `.detail-head`, `.thread` > `.bubble[data-role]` (user = solid
  `--accent` fill + `--accent-ink` text, 16/16/4/16 radius, 80% max width; assistant =
  `--surface-high` card + hairline), `.bubble-role/.bubble-body/.bubble-time/
.bubble-speak`, `.composer-dock` (sticky, dashed top hairline) > `.composer-mode-row`
  - `.composer` (`.composer-input`, `.composer-mic`, `.composer-send` = solid accent
    pill), prompt cards `.prompt-stack` > `.prompt-card[data-kind]` (accent-soft fill +
    accent border — the desktop gateway-prompt pattern) with `.prompt-choice` pills.
- **Forms** (cron pattern, reuse for settings pages) — `.cron-form` > `.cron-field` >
  `.cron-field-label` (uppercase 12px `--ink-3`) + `.search-field` input; button rows
  `.cron-form-buttons`; inline outcomes `.cron-note[data-tone]`; two-step confirms
  `.cron-confirm` + `.cron-confirm-buttons`.

## 4. Rules

1. **Tokens over literals** — no raw hex/px colors in view code; inline styles only
   for layout (gap/padding/display), the way the existing views do.
2. **Touch**: every interactive element ≥ 44px (`--touch-target`) — and on coarse
   pointers the token itself rises to 48px (parity spec §7), so build against the
   token and never hard-code a size; chips extend their tap area with `::before`
   (see `.filter-chip`).
3. **No native dialogs** — `window.prompt/confirm/alert` never render reliably in
   WKWebView (tests/guards.test.js fails the build); inline forms/confirms only.
4. **Aria**: `aria-pressed` on toggles/chips, `aria-current="page"` is the router's,
   `role="switch"` + `aria-checked` on `.switch-toggle`, labels on every control.
5. **Motion**: 120–200ms, `var(--ease)`; respect `prefers-reduced-motion` (the file
   already collapses spinner/pulse animations).
6. **Never edit** another agent's file or this contract's scope: view agents own their
   `views/<name>.js` + its test file; shell/theme files are F1's. Missing class or
   token → report, don't improvise.

## Additions (W1 — theme reconciliation, 2026-12-20)

The four early-landed views (Speaking, Shortcuts, Memory, What's new) were built before
this contract existed and rode inline styles under desktop-derived class names. Their
styling now lives in `styles.css` (the "W1: theme reconciliation" block, after the F1
overrides); the views keep the class names their tests pin. Everything below is
token-based (§1) and touch-compliant (§4.2 — the min-heights ride `--touch-target`, so
the coarse-pointer query grows them to 48px with no extra rule). The contract above is
unchanged; these are the additions it told you to report:

| Class / rule                                  | Used by                     | What it styles                                                                                                                                                                           |
| --------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.view-note`                                  | home, memory, whatsnew      | the paragraph note under a heading: 13px, `--ink-3`, 0.75rem below (it was listed in §3 but had no rule — home's status/answer lines get styled by this)                                 |
| `.sr-only`                                    | whatsnew                    | screen-reader-only text (the fresh-row 'In this update.' line): visually hidden, standard clip rect                                                                                      |
| `.mem-tabs`                                   | memory                      | the tab strip: flex rail, 0.375rem gaps, `overflow-x: auto` (scrolls inside itself at 400px, never the page), 0.75rem below                                                              |
| `.mem-tab` + `.mem-tab[aria-selected='true']` | memory                      | pill tab: `--touch-target` min-height, 13px, `--line` 60% border; picked = `--accent` text + `--primary-container` fill + accent-35% border (the `.filter-chip[aria-pressed]` precedent) |
| `.mem-file`                                   | memory                      | the MEMORY.md `pre` inside its `.group` card: `--mono` 12px, `pre-wrap` + `word-break`, `max-height: 50vh`, scrolls (the desktop's `.hmem-text`)                                         |
| `.row-meta.row-late`                          | memory                      | an overdue commitment's when line in `--red` (the desktop's `small.late`); replaces the inline `color: var(--ui-red)`                                                                    |
| `.usage`                                      | memory                      | the footer's 'N open' line: 12px `--ink-3`, one line                                                                                                                                     |
| `.pfoot`                                      | memory, whatsnew            | the pager footer: flex, space-between, 0.75rem above — a fact about the list left, the pager right (the desktop's `foot()`)                                                              |
| `.pager`                                      | memory, whatsnew            | the '‹ n / m ›' group: flex, 0.5rem gaps, `flex: none`                                                                                                                                   |
| `.pager-btn` (+ `:active` / `:disabled`)      | memory, whatsnew            | the arrows: 2.75rem wide, `--touch-target` min-height, `--line` 60% border pill; press = `--state-press` (§5.19: touch reads `:active`, not hover), disabled = `--disabled-opacity`      |
| `.pnum`                                       | memory, whatsnew            | the '1 / N' counter: 12px `--ink-3`, tabular-nums, nowrap                                                                                                                                |
| `.wn-row` + `.wn-row.wn-fresh`                | whatsnew                    | the change row: `align-items: flex-start` (the kind chip sits by the title); the lit (fresh) row rides `color-mix(--accent 8%)` — the sidebar's current-page tint                        |
| `.wn-row .row-title`                          | whatsnew                    | the title wraps instead of ellipsizing at 400px (the desktop ellipsizes; touch reads better)                                                                                             |
| `.wn-date`                                    | whatsnew                    | the '7 Nov 2026 · v0.2.12' line: block, 12px `--ink-3`, tabular-nums                                                                                                                     |
| `.wn-text`                                    | whatsnew                    | the change text: block, 13px `--ink-2`, `overflow-wrap: anywhere` (no horizontal overflow, §2)                                                                                           |
| `.wn-row .chip`                               | whatsnew                    | the kind chip uppercase (the desktop's `.wn-kind`: NEW / IMPROVED / FIXED / REMOVED)                                                                                                     |
| `.filter-chip:disabled`                       | speaking, shortcuts         | a chip mid-write dims to `--disabled-opacity` like every other disabled control                                                                                                          |
| `.ability-btn` (bump)                         | memory, abilities, settings | min-height raised to `--touch-target`: the small row actions had no `::before` tap extension and sat at 32px — below the §4.2 floor                                                      |

Structural classes that need no rule (listed so they are not mistaken for
improvisation): `.mem-panel` (the tabpanel wrapper) and `.mem-row` (a row plus its
inline confirm block).

Kept inline, per §4.1 (layout only — the settings.js precedent): the error/note slots'
`margin: 0.5rem 0.875rem`, `.filter-chips`' `margin: 0.375rem 0 0` inside rows, the
shortcuts rebind form's flex span, the row-text wrap overrides
(`white-space: normal; overflow: visible; text-overflow: clip`), and the Speaking
page's one-off control sizing — the voice `select` rides `width: 100%; min-width: 0`
(the parity-spec §6.2 fix for the desktop's longest-option overflow), the volume
`range` and the clone `input[type=file]` ride
`width: 100%; min-height: var(--touch-target)`.

Reported gap (not forked, per §3): there is still no documented slider class — the
volume range rides the UA dark rendering (`color-scheme: dark`) inside a 44px-tall box.
The desktop's `.effort-range` (accent track + square thumb; parity spec §5.11 wants the
thumb ≥28px on touch) is the reference when a slider rule is commissioned.
