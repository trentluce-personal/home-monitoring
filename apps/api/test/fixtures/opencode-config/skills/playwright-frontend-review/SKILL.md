---
name: playwright-frontend-review
description: Use the pinned local browser CLI against the local dev stack when improving frontend layout, responsive behavior, interactions or motion; inspect screenshots and recheck changes. Use Forge browser tools only for approval-gated prod read-only verification.
---

# Playwright frontend review

Use the browser to see what the user sees and to close the design feedback loop.
This skill covers frontend appearance, interaction, and motion review. It does
not apply to backend-only or Graph-only work.

## Ground rules

- Read the target app guide, its README browser-verification section, and its
  design guide before editing. For Home Monitoring, start with
  `docs/apps/home-monitoring.md` and
  `/workspace/home-monitoring/docs/design.md` (Workbench fallback:
  `.repos/trentluce-personal/home-monitoring/docs/design.md`).
- Hosted dev is retired. The local dev stack is the dev and verification path:
  start it with `scripts/local-dev start` from the harness root (or `node
  scripts/offline-start.mjs` / `npm run offline:start` in the Home Monitoring
  checkout); it starts Docker if needed, launches the stack detached, waits for
  `/api/status` + web health, prints the URLs, and returns; it is idempotent.
  Never run foreground `npm run offline`, `npm run offline:seed`, `npm run dev`,
  `npm run build && npm start`, or `npm start` directly in a tool call — they
  block until stopped (`npm run offline` stays terminal-only). Stop with
  `scripts/local-dev stop` (`npm run offline:stop`); check with
  `scripts/local-dev status` (`npm run offline:status`). "Start the local dev
  stack" is one step: no recon, no ledger/session-id discovery, no recon
  subagents. The offline stack runs local `neo4j:5.26.33` on
  `bolt://127.0.0.1:17687`, browser `http://127.0.0.1:17474`, seeded demo
  projects/tags/tasks with `seed: 'offline-demo'`, `BACKLOG_STORE=neo4j`, auth,
  and mocks, local password `forge-offline-dev`; commands
  `offline:seed`/`offline:down`/`offline:reset`/`offline:logs`; Docker required.
  `npm run dev` is the SQLite fallback (empty DB, auth off; not prod-like;
  terminal-only foreground), and `npm run build && npm start` serves a built app
  at `http://127.0.0.1:3001` (terminal-only foreground). Local stack scope is
  Neo4j + seeded demo + auth + app; optional service mocks (Release/Host Ops/
  Browser/Agents/GitHub) are not on `main` yet (branch
  `agent/64a79b55/offline-mock-stack` unmerged). Use the pinned local browser
  CLI (`npm run browser -- -s=<session> open "<ACTUAL_APP_URL>"
  --browser=chrome`) against the owner's already-running app at its actual URL
  (read-only, nonpersisting; never start/stop the app or provision DBs; close
  only your session). `npm run test:ui` runs isolated Playwright fixtures (Chrome
  required; no services or credentials). Use local seeded/test accounts for
  signed-in checks; never use the owner's prod credentials, never call
  `forge_secrets_get` for credentials, and never print or log passwords.
- The prod target is **approval-gated and read-only**: request it with
  `forge_browser_prod_open_request`; after the dispatcher-confirmed
  `question`-tool owner answer, `ui-verifier` calls
  `forge_browser_prod_approve` with the request id (or
  `forge_browser_prod_reject` on `Stop here`), then use
  `forge_browser_screenshot`, `forge_browser_text`, and `forge_browser_close` on
  the returned session id. The Forge UI approve button is the manual fallback
  only; do not send the owner there. Never click or fill on prod, and never
  write prod data. If approval is unavailable, report the prod check as blocked.
  See the canonical [browser contract](projects/home-monitoring/browser/README.md).
  `forge_browser_*` is only for this prod read-only path.
- Use `npm test` for unit/API coverage. `npm run test:ui` is the local release
  gate and browser-fixture path; `forge_release_build` runs the same gate
  server-side on `app-host` where Chrome is installed and records the manifest
  `test:ui` gate. It is unavailable in a Forge workspace unless Chrome is
  present. The pinned local browser CLI is the primary visual-review path. See
  the canonical [UI evidence gate](docs/harness/forge-agent-parity.md#ui-evidence-gate).
- For new or changed components, interactions, or motion, load
  `ui-interactions` and consult
  `references/awesome-ui-interactions/CATALOG.md` first; adapt 1–2 fitting
  details to the app's tokens and existing components, and keep keyboard/ARIA
  behavior and `prefers-reduced-motion`.
- Reuse the app's existing components, semantic tokens, icons, and responsive
  patterns. Prefer the smallest change that fits the nearest existing screen.
  Do not add a design system, browser engine, or dependency for a review.
- Delegate visual verification to `ui-verifier`. The provider caps images per
  request (currently 30 on DeepInfra) and the cap is evaluated against the whole
  conversation history, so a primary session that reads screenshots drifts into
  the limit and then cannot continue. Give `ui-verifier` the target, session id,
  and all viewports/themes in one batched session when the ~30-image cap allows;
  split only when the cap or context requires it. Require a bounded text report
  (≤40 lines plus screenshot paths/hashes), and do not run the screenshot loop in
  the primary session. The primary agents (`build`, `plan`, `dispatcher`) deny
  image reads in `opencode.json`, so screenshot inspection must happen in a
  subagent; if a subagent cannot view an image, report visual review as blocked.
- Path caveat: glob skips dot-dirs, so in Workbench use
  `git -C .repos/<owner>/<repo> ...` or absolute paths; in Forge use
  `/workspace/<repo>`.

## Tooling

Primary path: the pinned local Playwright CLI from the Home Monitoring checkout
root, against the owner's already-running local app at its actual URL:

```sh
npm run browser -- -s=review-unique open "<ACTUAL_APP_URL>" --browser=chrome
npm run browser -- -s=review-unique close
```

Never start/stop the app or provision DBs; keep app data read-only with
nonpersisting interactions only; close only your session. The root script pins
`@playwright/cli` 0.1.22 and uses installed Chrome. Do not use Playwright MCP, a
global CLI, or an unpinned `npx` download as the primary path. If another app has
no pinned browser command, report the review as blocked and ask the owner before
adding tooling.

Forge browser service: use `forge_browser_prod_open_request` only for
approval-gated read-only prod verification, confirmed with the owner via the
`question` tool and executed by `ui-verifier` with
`forge_browser_prod_approve`/`forge_browser_prod_reject` (Forge UI approve is
the manual fallback only). The service is prod-only; do not call
`forge_browser_open` for local verification.

Motion evidence: `forge_browser_*` slice 1 has no video or trace. If motion must
be proven, use the local pinned CLI's `video-start/stop`,
`video-show-actions`, and `tracing-start/stop`, keep recordings in ignored
artifacts, and verify the file exists before closing. Otherwise report motion
evidence as a deferred gap.

For Home Monitoring, `npm test` is the unit/API gate. `mise exec -- npm run
test:ui` / `npm run test:ui` runs isolated Playwright fixtures (Chrome required;
no services or credentials) and is the local release gate and Workbench
fallback; run it where Chrome is installed. For real API/data/auth/Neo4j
integration, use the local dev stack (start with `scripts/local-dev start`; see
Ground rules) and local browser verification. Release artifacts
are built with `release:build` (records the manifest `test:ui` gate) and
promoted with `release:promote` after owner approval where required. The UI map
and
conventions linked from the app guide define the expected placement, failure and
preserved state.

Open your own uniquely named session with a temporary profile. Close only the
session you opened. Keep private project, task, model, credential, and secret
content out of snapshots, logs, traces, and screenshots; store non-private
artifacts only in ignored `artifacts/` or `.playwright-cli/`.

## Design loop

1. **Orient.** Identify the changed controls and states. For new or changed
   components, interactions, or motion, load `ui-interactions` and consult
   `references/awesome-ui-interactions/CATALOG.md` first; adapt 1–2 details and
   keep keyboard/ARIA behavior and `prefers-reduced-motion`. Inspect the nearest
   control's trigger, visible outcome, failure and retained state. For Forge use
   the UI map and interaction conventions linked from its guide. Inspect an
   existing or approved screen first and note its layout, spacing, hierarchy,
   component states, and responsive behavior. If no reference exists, follow the
   app's design guide; do not invent a conflicting visual language.
2. **Open.** Start the local dev stack with `scripts/local-dev start` (one step,
   no recon; see Ground rules) or attach only to the owner's already-running app
   at its actual URL via
   `npm run browser -- -s=<session> open "<ACTUAL_APP_URL>" --browser=chrome`
   (read-only, nonpersisting; never start/stop the app or provision DBs; close
   only your session). Use one persistent session id per target so
   authentication survives the review. Use local seeded/test accounts for
   signed-in checks; never use the owner's prod credentials or echo the password.
   Confirm the app reflects the change, and give `ui-verifier` the same session
   id so it inspects the authenticated session. For prod, use only the
   owner-approved read-only session from `forge_browser_prod_open_request`
   (owner `question`-tool confirmation, then `ui-verifier` calls
   `forge_browser_prod_approve` or `forge_browser_prod_reject`; Forge UI approve
   is the manual fallback only); never click or fill on prod, and report a
   signed-in prod check as blocked.
3. **Interact.** Use the pinned local CLI's click and fill commands with fresh
   selectors for nonpersisting clicks, selection, text entry, and navigation.
   Re-read the page text after DOM changes. Do not set React state through
   evaluation as a substitute for using the changed controls. `npm run test:ui`
   is the repeatable synthetic interaction suite.
4. **See the result.** Have `ui-verifier` capture screenshots with the pinned
   local CLI (or `forge_browser_screenshot` for an approved prod read-only
   session) and read each relevant screenshot with the image-capable Read tool,
   returning text findings. Check composition, hierarchy, clipping, overflow,
   wrapping, contrast, focus visibility, and differences from the reference.
   Saving a screenshot or reading text is not visual verification; if images
   cannot be viewed, disclose that visual review is blocked. The primary agents
   cannot read images, so the verifying subagent owns all screenshot viewing.
5. **Cover the matrix.** Exercise changed controls at desktop and mobile
   viewports and both themes (`light`/`dark`). Use device emulation when touch
   behavior matters; a desktop viewport is not real-device evidence.
6. **Check operation and health.** Exercise Tab/Shift+Tab, Enter/Space, and
   relevant arrow/Escape keys, focus placement/restoration, disabled/pending
   states, and the primary pointer interaction. Inspect console errors and
   failed network requests where the tooling exposes them. Exercise validation,
   empty/loading/error/success states only where affected and observable without
   data writes.
7. **Test motion when affected.** If the change adds or alters an animation,
   transition, hover/press feedback, loading indicator, or reduced-motion
   behavior, test it explicitly. `forge_browser_*` slice 1 has no video or trace;
   use the local pinned CLI to record and inspect an intermediate frame and the
   completed state, exercise rapid interruption and repeated activation, check
   the app's motion control and OS reduced-motion emulation, and sample
   `requestAnimationFrame` deltas or `PerformanceObserver` long-animation-frame
   and layout-shift entries when jank is plausible. A screenshot or successful
   build does not prove motion quality. If motion is not affected, say so rather
   than silently skipping it.
8. **Repair and recheck.** Fix observed issues within scope. After a repair,
   re-run only the affected checks once through the same `ui-verifier` session;
   do not respawn per viewport or repeat the full matrix. Have the subagent
   inspect the new images before reporting completion.

Preserve proportionality. A small copy edit needs a targeted rendering and
interaction check; a localized low-risk change can limit states to those it
affects. A motion change warrants video or trace even when the static layout is
unchanged. A successful build, unread screenshot, or text snapshot alone is
never visual verification.

## Finish

Report the reference used, the local dev stack command and URL, the browser
session ids, whether local seeded/test accounts were used for signed-in evidence
(never the password), `npm test` result, states and viewport/theme combinations
actually inspected, screenshots actually viewed by `ui-verifier`, observed issues
and repairs, recheck results, console/request findings, and remaining gaps. Name
which subagent produced the visual evidence. Mark prod write-dependent scenarios
and unviewable images as blocked; report fixture and local stack coverage
separately. State whether the evidence came from the local dev stack or prod.
State whether motion was affected and, if so, what was recorded or measured; if
motion evidence was unavailable through the Forge tools, report that gap. Do not
claim a full accessibility audit, real-device testing, or smooth animation
performance from a screenshot alone.

Related: `home-monitoring-feature` for implementation and verification;
`docs/apps/home-monitoring.md` and the app README for target safety and
commands.
