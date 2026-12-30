---
name: ui-interactions
description: Consult the vendored awesome-ui-interactions store before building or changing any UI component, interaction, animation, motion, hover/press feedback, loading/progress, or state feedback in any app UI.
---

# UI interactions

The canonical rule for UI/UX building in this harness. Before building or
changing **any** UI component, interaction, animation, motion, hover/press
feedback, loading/progress, or state feedback in any app UI (Forge app, Luce
site, or another app), consult the vendored awesome-ui-interactions store.

## Where the store lives

- **Forge workspace:**
  `/workspace/application-workbench/references/awesome-ui-interactions/`
- **Workbench:**
  `C:/Code/application-workbench/references/awesome-ui-interactions/`
- **Harness-relative:** `references/awesome-ui-interactions/`

Start at `CATALOG.md`: it lists every interaction by category with card
numbers, one-line descriptions, and entry paths. Then browse
`components/<category>/<id>/` for the entry's `demo.html`, `style.css`, and
`script.js`. Read the upstream `SKILL.md` and `README.md` for state/look chips
and motion tokens.

## Workflow

1. **Search the catalog.** Find candidate interactions for the screen or control
   you are building or changing. Do not read the whole catalog; search it.
2. **Pick 1–2 details per screen or control.** Prefer a few details that fit
   over decorating everything.
3. **Read the entry source.** Read the chosen entry's `demo.html`, `style.css`,
   and `script.js` before writing code.
4. **Port, don't paste.** Remap colors, typography, spacing, and motion to the
   app's tokens and existing components. Preserve keyboard and ARIA behavior
   and `prefers-reduced-motion`. Add no new dependencies. Make the smallest
   change that fits.
5. **Respect app authority.** On conflict, the app's design guide, shared
   tokens, and existing components stay authoritative.
6. **Verify.** Use `playwright-frontend-review` (desktop/mobile, light/dark,
   states, motion and reduced-motion) plus the app's tests.
7. **Report.** List the catalog ID(s) and name(s) used and where each went. If
   the store lacks a pattern, note the gap; do not fork app-specific changes
   into the vendored store.

For preset themes, tokens, components, and motion recipes, also load
`ui-design-system` (Warm Steel kit: `docs/design/warm-steel/README.md`).

The longer-term canonical Forge UI store is tracked in backlog task
`bd540d46-6747-4747-9cfb-6950eb48db81`.
