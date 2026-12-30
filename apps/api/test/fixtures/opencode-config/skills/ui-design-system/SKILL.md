---
name: ui-design-system
description: Use when designing or building new UI, themes, components, or animations, or when an app has no design guide; reuse the Warm Steel design kit presets, tokens, components, and motion recipes before inventing new ones.
---

# UI design system

Reusable preset design language for UI work across apps: **Warm Steel**,
extracted from the Fleet redesign E5 armillary mock. Prefer its themes, tokens,
components, and motion recipes over inventing a new visual language.

## Where the kit lives

- **Forge workspace:** `/workspace/application-workbench/docs/design/warm-steel/`
- **Workbench:** `C:/Code/application-workbench/docs/design/warm-steel/`
- **Harness-relative:** `docs/design/warm-steel/`
- Index: `docs/design/README.md`

Files: `README.md` (canonical guide: theme presets + contrast, type/line-weight
scales, component inventory with source refs, motion recipes, usage rules),
`tokens.css`, `components.css`, `motion.js`, `kit.html` (live demo; opens from
`file://`).

## Workflow

1. **Read the guide.** Start with `docs/design/warm-steel/README.md`; use
   `kit.html` to see the real markup/classes and motion.
2. **Pick presets, then pieces.** Choose a theme preset (`data-theme` dark/light)
   and accent (`data-accent`: `clay`, `sea-green`, `brass`, `ivory`,
   `clay-rose`, `rust`), then the specific tokens/components/recipes you need.
   Do not read or port the whole kit.
3. **Port, don't paste.** Copy `tokens.css`/`components.css` pieces and remap
   content to the app's domain. Never paste Fleet-specific mock data (hosts,
   apps, requests, logs, retired dev endpoints).
4. **Respect app authority.** On conflict, the app's design guide, shared
   tokens, and existing components stay authoritative. The kit is for new
   designs/themes or where the app has no design guide (for Forge existing UI,
   `docs/design.md` stays authoritative).
5. **Pair with `ui-interactions`.** For new interaction patterns, hover/press
   feedback, loading/progress, or animation details, load `ui-interactions`
   and consult `references/awesome-ui-interactions/CATALOG.md`; adapt 1–2
   fitting details to the kit's tokens.
6. **Verify.** Check light and dark themes, motion and `prefers-reduced-motion`
   (or `.h-still`/`#still`), keyboard/focus, and mobile 44 px targets using the
   local browser rules (`playwright-frontend-review`; never start/stop apps or
   touch prod hosts from this kit work).
7. **Report.** Name the preset/theme, components, and motion recipes used (with
   source refs) and any gaps or conflicts with the app's own design guide.

## Motion rules

- **One easing curve:** `cubic-bezier(.22,.61,.36,1)` (`--e`); in JS use
  `ease()` from `motion.js` (bisection on x(s), 10 iterations) so CSS and SVG
  feel identical. No second ease, no spring/overshoot.
- **Never animate layout.** Use opacity/transform/color/stroke changes; swap
  heights behind crossfades and anchor mobile sheets/summaries so they do not
  move the drawing.
- **SVG:** one `requestAnimationFrame` loop writing attributes on pre-resolved
  refs; round coordinates to 2 decimals; no per-frame framework state.
- **Durations:** UI feedback 120–240 ms (`--t` 160, `--tp` 240); selection rise
  420 / reverse 220; route blend 460; first-load reveal 1200; flow 2.6 px/s.
- **Reduced motion:** honor `prefers-reduced-motion` and `.h-still`/`#still`;
  skip reveal/orbit/flow/route blend, apply state changes in the same frame.
- **Focus never lost:** restore focus after re-parenting; focus-visible is a
  1.5 px accent outline at 2 px offset.

The kit is catalogued alongside the vendored interaction store; the Forge
backlog task for the kit is `733c13fd-18da-4d0f-aca4-5f982d39b52a`.
