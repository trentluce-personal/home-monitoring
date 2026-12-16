# The Forge design guide

This is the canonical UI reference for **Forge 2.0**, the layered, warm-steel
redesign of the home-monitoring workspace. It records the current React/CSS
implementation and the intent behind it.

Primary sources are [README.md](../README.md), [AGENTS.md](../AGENTS.md),
[styles.css](../apps/web/src/styles.css), and the component files named below.

## Visual direction

**The Forge** is a quiet, local personal workspace for projects and next steps,
with a graph modeling workspace alongside the Backlog. Forge 2.0 keeps the
steel-and-ember identity but gives it depth: layered ink surfaces, a warm forge
glow, crisp hairline borders, refined type, and motion that explains change
rather than decorating it. Orange remains the identity and action color; it is
never used for warnings or errors.

The broad workspace types still differ:

- **Backlog** is a readable page flow: a grouped navigation rail, a compact
  workspace header with primary actions, stat cards, a command-style filter deck,
  and three status columns of cards with clear hierarchy. Cards carry priority
  accents, drag affordances, due/tag/todo indicators, hover lift, and staggered
  entrance.
- **Data Modeling** is a denser, viewport-bound tool: compact headers and
  toolstrips, a pan/zoom canvas, and side sheets/panels for stored models and details.
  It reuses the same palette and controls without forcing the Backlog's card grid
  or page scrolling onto a canvas.
- **Graph monitoring** is a read-only, viewport-bound dashboard: a compact toolbar,
  summary cards, status pills, and count breakdown bars.
- **Secrets, Agents, and Admin** reuse the same shell, palette, controls, and
  motion language. Codespaces is retired in favor of Agents; its tab has been
  removed from the web UI.

Extend the nearest existing pattern. New surfaces should reuse the semantic
tokens below rather than adding one-off hex values.

## Existing layout and component map

| Area | Established pieces | Implementation reference |
| --- | --- | --- |
| Application shell/navigation | `.app-shell`, sticky `.sidebar`, `.sidebar-head`, `.sidebar-body`, `.sidebar-footer`, `.brand`, grouped `.sidebar-section-heading`, `.nav-item.active`, `.connection-status`, `.auth-badge`, collapsible 76 px navigation, skip link, appearance controls | [App.tsx](../apps/web/src/App.tsx), [styles.css](../apps/web/src/styles.css) |
| Backlog | `.workspace`, `.workspace-header`, `.workspace-actions`, `.workspace-summary`, `.summary-stat`, `.summary-progress`, `.live-pill`, `.toolbar`, `.board`, `.column`, `.task-card`, `.tag-chip`, `.skeleton-board`, `.state-panel`, `.workspace-footer` | [App.tsx](../apps/web/src/App.tsx), [TaskBoard.tsx](../apps/web/src/components/TaskBoard.tsx), [TagCollection.tsx](../apps/web/src/components/TagCollection.tsx), [styles.css](../apps/web/src/styles.css) |
| Shared forms/dialogs | Native `dialog` with `.dialog`, `.dialog-heading`, labeled fields, `.dialog-actions`, `.form-error`, destructive confirmation | [Dialog.tsx](../apps/web/src/components/Dialog.tsx), [Forms.tsx](../apps/web/src/components/Forms.tsx) |
| Buttons/icons/feedback | `.button`, `.primary`, `.secondary`, `.text-button`, `.icon-button`, `.danger`, `.danger-text`, `.announcement`, `.error-banner` | [styles.css](../apps/web/src/styles.css), [Icon.tsx](../apps/web/src/components/Icon.tsx) |
| Data Modeling | `.modeling`, `.modeling-stage`, graph canvas and grid, node/edge focus styles, model browser, details sheet, schema panels | [DataModeling.tsx](../apps/web/src/components/DataModeling.tsx), [DataModeling.css](../apps/web/src/components/DataModeling.css), [Models.css](../apps/web/src/components/Models.css) |
| Graph monitoring | `.graph-monitor`, `.graph-monitor-toolbar`, `.graph-monitor-status`, `.graph-monitor-card`, `.graph-monitor-bar`, `.graph-monitor-state` | [GraphMonitor.tsx](../apps/web/src/components/GraphMonitor.tsx), [GraphMonitor.css](../apps/web/src/components/GraphMonitor.css) |

Before a nontrivial UI change, inspect the nearest relevant screen or an approved
reference artifact. Reuse its control composition, status feedback, spacing, and
responsive behavior; treat the reference as evidence, not permission to copy private
content into artifacts.

## Color system

Root custom properties in `styles.css` are the shared palette. Use the semantic
variable rather than new hex values in component CSS. Define dark and light values
together and check both themes.

### Surfaces and text

| Token | Dark | Light | Role |
| --- | --- | --- | --- |
| `--background` | `#0a0c12` | `#eef1f5` | Page field |
| `--background-2` | `#0e1119` | `#f6f8fb` | Secondary field |
| `--surface` | `#141821` | `#ffffff` | Cards, dialogs, panels |
| `--surface-2` | `#1a1f2a` | `#f7f8fa` | Raised/secondary surfaces |
| `--surface-3` | `#212734` | `#eef0f4` | Inset wells, badges |
| `--surface-raised` | `#262d3a` | `#ffffff` | Hover/popover surfaces |
| `--sidebar` | `#0d1017` | `#e6eaf0` | Navigation rail |
| `--control` | `#1f2531` | `#f0f2f6` | Inputs and selects |
| `--column` | `#10141c` | `#e8ecf1` | Board columns |
| `--text` | `#f2f4f8` | `#1b1f27` | Primary text |
| `--muted` | `#a6adbb` | `#5a6270` | Secondary text |
| `--faint` | `#7a8292` | `#7b8492` | Tertiary labels and icons |

### Accent, status, and feedback

| Token | Dark | Light | Role |
| --- | --- | --- | --- |
| `--accent` | `#ff9d4d` | `#a84208` | Forge action/identity |
| `--accent-hover` | `#ffb97a` | `#8a3505` | Hover |
| `--accent-active` | `#ef8a33` | `#712b03` | Pressed |
| `--accent-soft` | accent @ 15% | accent @ 10% | Tinted fills |
| `--accent-line` | accent @ 38% | accent @ 30% | Tinted borders/glow |
| `--on-accent` | `#23140a` | `#ffffff` | Text on accent |
| `--selected` | `#2a211a` | `#fbe9dc` | Selected nav/row |
| `--line` | `#272e3b` | `#d5d9e0` | Hairlines |
| `--line-strong` | `#394354` | `#c2c8d2` | Hover borders |
| `--control-border` | `#525d72` | `#7c8494` | Field outlines |
| `--badge` | `#232a36` | `#dde2e9` | Counts/quiet hovers |
| `--success` | `#63d39a` | `#1f7a4d` | Connected/live/done |
| `--status` | `#7cc7e0` | `#2f6d80` | Progress/links |
| `--backlog-status` | `#a6adbb` | `#5f6774` | Backlog lane |
| `--warning` / `--warning-bg` | `#f0c46a` / `#3a2f1c` | `#7a5510` / `#fbf0d6` | In progress/medium |
| `--error` / `--error-bg` / `--error-border` | `#ff9f90` / `#3d2523` / `#a8665c` | `#9e2f24` / `#fce9e5` / `#bb756c` | Errors/overdue |
| `--danger` / `--danger-hover` / `--on-danger` | `#ff9f90` / `#ffb7aa` / `#3a1512` | `#9e2f24` / `#81241c` / `#ffffff` | Destructive actions |
| `--shadow-sm` / `--shadow-md` / `--shadow-lg` | layered ink shadows | layered light shadows | Elevation |
| `--glow` | accent ring + bloom | accent ring + soft bloom | Focus/active emphasis |

Motion, shape, and atmosphere tokens are shared across themes:

| Token | Value | Role |
| --- | --- | --- |
| `--r-sm` / `--r-md` / `--r-lg` / `--r-xl` / `--r-pill` | 6 / 9 / 14 / 20 / 999 px | Shape scale |
| `--ease-out` | `cubic-bezier(.2,.8,.2,1)` | Standard motion |
| `--ease-spring` | `cubic-bezier(.34,1.56,.64,1)` | Playful hover/icon motion |
| `--dur-fast` / `--dur-med` / `--dur-slow` | 140 / 240 / 420 ms | Motion scale |
| `--atmosphere-a` / `--atmosphere-b` | accent/status at 9%/7% (dark) | Page glow |

Dark and light palettes retain the same structure; they are not separate layouts.
The root also sets the matching `color-scheme`, native `accent-color`, option colors,
initial background, and browser theme color.

These semantic colors already have jobs. Do not turn warnings, errors, or every
interactive surface orange. Status must also remain understandable through text,
shape, position, or an accessible name rather than color alone.

Data Modeling has an intentional domain palette scoped to `.modeling` for
classification fills (`--modeling-transactional`, `--modeling-master`,
`--modeling-reference`, `--modeling-metadata`, and internal/external references),
plus `--node-fill`, `--node-text`, and `--node-outline`. Preserve those semantic
classifications instead of substituting the global Forge accent. Draft and solid
outlines have theme-specific values in `DataModeling.css`; canvas grid, selection,
and focus continue to use shared tokens.

## Typography, icons, shape, and density

- The application stack is `-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`.
  The brand wordmark alone uses Georgia serif; its small “The” is orange italic.
  Do not introduce a font dependency.
- Backlog's `h1` is `clamp(30px, 3vw, 42px)`, weight 700, tracking -1.6px, and wraps
  long project names. Dialog headings are 22 px; card titles are 13.5–14 px; dense
  labels are 8.5–10 px. Uppercase eyebrows and section labels use wide tracking.
  Counts and percentages use tabular numerals.
- Use the existing `lucide-react` icons through `Icon`: default 18 px, stroke 1.75,
  `aria-hidden` and unfocusable because the surrounding control supplies the name.
  Compact text/status icons are 14–17 px. The logo is `/forge-logo.svg`.
  Icon-only buttons need explicit accessible names and, where established, titles.
- Shape follows the shared radius scale: 6/9/14/20 px plus pills. Cards use `--r-lg`,
  columns `--r-xl`, controls `--r-md`, and pills/toggles `--r-pill`. Borders are 1 px;
  elevation is layered but quiet (`--shadow-sm` at rest, `--shadow-md` on hover,
  `--shadow-lg` for drag/dialog emphasis).
- Spacing is density-dependent, not a new universal grid. Copy the adjacent header,
  panel, field, and card spacing. Use flexible gaps and `min-width: 0` within grid/flex
  children. Long names and errors use the existing anywhere-wrapping or local
  ellipsis/title pattern rather than forcing layout width.
- Forty-four-pixel targets recur for close/icon actions, dialogs, appearance controls,
  and modeling tools; the baseline `.button` is 41 px and dense board controls are
  smaller. Preserve equivalent local sizing and inspect touch risk rather than
  applying a blanket resize that breaks an established dense layout.

## Controls and interaction conventions

- **Primary buttons** use `--accent`/`--on-accent` and a small shadow; secondary
  buttons use surface fill with `--control-border` and move to `--control` on hover.
  Text buttons are orange, borderless, and underline on hover. Destructive text and
  confirmed danger buttons are distinct from ordinary primary actions.
- Disabled controls retain their native semantics and become quiet through opacity;
  buttons use `not-allowed`. Pending work also needs a textual or exposed busy state,
  not appearance alone. Prevent duplicate submissions and preserve drafts on error.
- Inputs/selects/textareas use `--control`, `--text`, and `--control-border`; labels
  remain visible and associated. Optional hints and validation errors reuse existing
  `.label-hint`, `.form-error`, and alert patterns. Placeholder text never replaces
  a label.
- The global keyboard focus indicator is a 3 px accent outline with 3 px offset.
  Dense canvases/panels sometimes use a local 2 px/inset treatment so it remains
  visible without clipping. Do not remove it. The “Skip to workspace” link becomes
  visible on focus.
- Use native buttons for actions and native selects where they meet the need. Keep
  pointer and keyboard activation equivalent, without duplicate synthetic clicks.
- Shared dialogs use `Dialog.tsx`: native modal semantics, labelled title, intentional
  initial focus, Tab containment, Escape/close handling, dirty-change confirmation,
  disabled dismissal while busy, and focus restoration. Reuse it instead of creating
  a visually similar overlay without those behaviors.
- Notices use the existing live `.announcement`; actionable failures use
  `.error-banner`, `.form-error`, or the local panel error pattern. Do not steal focus
  for ordinary success. Deleting a project must retain explicit cascade confirmation.
- Empty/loading/error states use `.state-panel`, existing symbols, short headings,
  and relevant recovery actions. Loading and resolving states should avoid large
  layout jumps and should not erase meaningful user input.

## Responsive conventions

The Backlog has a 320 px minimum body width and a centered `.workspace` capped at
1560 px. Its standard shell columns are 272 px plus a flexible main region; the main
padding begins at 38 px with a `clamp` that grows to 54 px, and the rail narrows to
232 px at 1150 px and 204 px at 850 px.

Existing breakpoints are behavioral references, not a request to rewrite them:

- **At 1150 px and below:** the rail narrows to 232 px, main gutters contract,
  board gaps tighten, and search takes a full toolbar row above the filters.
- **At 850 px and below:** the shell uses a 204 px rail, the header stacks, board
  columns become one outer column, and each column's task list can use two cards per
  row. Collapsed navigation uses the icon-only 76 px pattern.
- **At 600 px and below:** the shell becomes a vertical flow with a drawer navigation,
  full-width header actions, single-card task lists, and a two-column filter deck.
- **Modeling has its own constraints.** Modeling sheets become native modal
  top-layer panels at 800 px and its header/tools adapt at 600 px. Preserve
  `100dvh`, internal overflow, focused-control reachability, and canvas minima
  rather than making this workspace inherit Backlog page scrolling.

Choose verification widths around the CSS actually changed. Desktop/mobile checks
commonly use 1280×900 and 390×844; add an intermediate size when a 600/700/800/850/
1150 px transition or a container query affects the work. Test zoom and long content
when the change creates that risk.

## Theme and motion behavior

Theme and motion are application preferences, not OS-mirroring switches:

- Missing or invalid storage defaults to **dark** and **full motion**, independently
  of OS dark-mode or reduced-motion settings. Keys are `home-monitoring-theme` (`dark` or
  `light`) and `home-monitoring-motion` (`full` or `reduce`). Storage failure still leaves
  controls working for the current page.
- The inline bootstrap applies both preferences before styles/React load. Theme
  changes update `data-theme`, native `color-scheme`, and the browser theme color.
  The visible **Light / Dark** button names the next theme and exposes that action
  with `Switch to light/dark mode` for assistive technology.
- **Motion on — reduce motion** saves reduced motion; **Enable animations** restores
  full motion. Reduced app motion switches themes directly and suppresses ornamental
  ripples. OS reduced-motion emulation does not replace testing this app control.
- Full motion includes 160 ms control color/transform transitions, a small primary
  button press scale, a 580 ms ripple from the pointer contact point (or keyboard
  activation point) on `.button`, `.icon-button`, and `.nav-item`, a 10 px rise for
  workspace sections, a 35 ms-per-card / 70 ms-per-column stagger, hover lift on task
  cards, a pulsing live/connection dot, and shimmer skeletons. Effects are hidden
  from assistive technology and cleaned up when cancelled or removed.
- Reduced motion overrides all animation and transition durations to near-zero and
  keeps the live/connection indicators static. The app motion preference is the
  source of truth; OS reduced-motion emulation is not a substitute for testing it.
- Supported browsers reveal a new palette from the theme button's center using one
  sweep over an inert old-palette copy while the live page remains interactive.
  Light→dark is a 2,200 ms charcoal/inky shadow with broad irregular penumbra;
  dark→light is a 1,800 ms ivory/champagne bloom with soft halos and restrained rays.
  These are intentionally different directions, not generic repeated pulses.
- A new pointer/keyboard action or resize skips the reveal. Unsupported animated
  custom properties, masks, or animation APIs fall back to an immediate palette
  switch. Effects must not submit forms, block controls, duplicate accessible content,
  or leave an overlay behind. Clear the `home-monitoring-motion` key to restore the default.

## UI copy and content

Follow the root preference exactly: **avoid unrequested descriptive or helper UI
prose, especially in panels. Concise labels and actions suffice.** Do not add
marketing paragraphs, explanations of obvious controls, or decorative panel copy.

Preserve user-authored project names, task titles/descriptions, model names, and
property descriptions. Preserve validation errors, destructive consequences,
required status announcements, and accessibility names/descriptions. Existing
Backlog terminology is **Backlog**, **In Progress**, and **Done**; priorities are
low/medium/high and due dates are optional. Avoid hiding or rewriting user content
merely to make a panel tidier.

## Delivery and visual verification

For relevant appearance or interaction work, apply `ui-quality` and
`frontend-review` in the implementation worker's own context:

1. Inspect the adjacent/approved reference and implement with the pieces above.
2. Follow [Browser verification](../README.md#browser-verification): attach only to
   the owner's already-running app at its actual URL. If the app or URL is missing,
   ask the owner or report the review as blocked. Keep app data read-only and mark
   write-dependent scenarios as blocked. Do not launch, restart, stop, or provision
   an app for review.
3. Use only the pinned CLI through `npm run browser --`. Use fresh DOM snapshots for
   interaction and screenshots **read as images** for appearance; snapshots alone
   cannot verify visuals. Keep non-private screenshots/traces in ignored
   `artifacts/` or `.playwright-cli/`; skip captures that would include private data.
4. Exercise changed controls at applicable desktop/mobile sizes and in both themes.
   Check keyboard/focus behavior, pointer interaction, console errors, and failed
   requests; add affected states and motion checks where relevant.
5. Repair observed issues and recheck the failed scenario plus affected visual and
   interaction states before reporting completion. A successful build, a saved but
   unviewed screenshot, or a DOM snapshot alone is not visual verification.

Scale this to risk: non-UI text/config work may need only static checks, and a small
copy edit may need a focused rendering rather than every application state. Never
invent broad evidence that was not collected; report skipped runtime, viewport,
theme, image, or real-device coverage explicitly.
