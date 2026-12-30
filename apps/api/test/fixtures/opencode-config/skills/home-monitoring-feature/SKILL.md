---
name: home-monitoring-feature
description: Implement or verify features in Home Monitoring's React UI, Node API, or data stores. Load for the Home Monitoring portion of cross-app work, not for Graph-only work.
---

# Home Monitoring feature workflow

Read `docs/apps/home-monitoring.md` in the harness and the relevant sections of
the Home Monitoring checkout's README. In a Forge workspace the checkout is
`/workspace/home-monitoring`; in Workbench it is
`.repos/trentluce-personal/home-monitoring`. This skill applies only to Home
Monitoring. For work that also touches Graph, use the harness integration guide
for the shared boundary and the Graph guide for Graph changes.

1. **Define the smallest observable change.** Identify the affected UI, API,
   validation, and data paths, along with a happy path and relevant failures.
   Check the app's Git status before edits and preserve existing work. For a
   shared feature, agree on the contract before parallel implementation; if
   delegating, assign an explicit, non-overlapping write scope to each worker.
2. **Preserve the existing guarantees.** For API and data work, keep the
   request guards, transactional project/task behavior, and compatibility with
   existing SQLite and model data. For model writes, preserve revision checks
   and user drafts on conflicts or I/O failures. Treat changes to these guarantees
   as explicit design decisions, not incidental edits.
3. **Reuse the existing UI.** Follow the design guide and nearby screens. Before
   inventing new components, interactions, or animations, load
   `ui-interactions` and consult
   `references/awesome-ui-interactions/CATALOG.md`. For meaningful visual or
   interaction changes, load `playwright-frontend-review` and verify against the
   local dev stack: start it with `scripts/local-dev start` from the harness root
   (or `node scripts/offline-start.mjs` / `npm run offline:start` in the Home
   Monitoring checkout); it starts Docker if needed, launches the stack detached,
   waits for `/api/status` + web health, prints the URLs, and returns; it is
   idempotent. Never run foreground `npm run offline`, `npm run offline:seed`,
   `npm run dev`, `npm run build && npm start`, or `npm start` directly in a tool
   call — they block until stopped (`npm run offline` stays terminal-only). Stop
   with `scripts/local-dev stop` (`npm run offline:stop`); check with
   `scripts/local-dev status` (`npm run offline:status`). "Start the local dev
   stack" is one step: no recon, no ledger/session-id discovery, no recon
   subagents. The offline stack runs local `neo4j:5.26.33` on
   `bolt://127.0.0.1:17687`, browser `http://127.0.0.1:17474`, seeded demo
   projects/tags/tasks with `seed: 'offline-demo'`, `BACKLOG_STORE=neo4j`, auth,
   and mocks, local password `forge-offline-dev`; commands
   `offline:seed`/`offline:down`/`offline:reset`/`offline:logs`; Docker required;
   `npm run dev` is the SQLite fallback (terminal-only foreground); `npm run
   test:ui` for browser fixtures, Chrome required, no services or credentials;
   the pinned `npm run browser -- -s=<session> open "<ACTUAL_APP_URL>"
   --browser=chrome` CLI for visual review against the owner's already-running
   app, read-only, nonpersisting; never start/stop the app or provision DBs;
   close only your session. Local stack scope is Neo4j + seeded demo + auth +
   app; optional service mocks (Release/Host Ops/Browser/Agents/GitHub) are not
   on `main` yet (branch `agent/64a79b55/offline-mock-stack` unmerged). Hosted
   dev is retired; use only local dev commands and local seeded/test accounts for
   signed-in checks; never use the owner's prod credentials or
   `forge_secrets_get`, and never print passwords. Run `npm test` for unit/API
   coverage. `npm run test:ui` is the local release gate and
   `forge_release_build` runs the same gate server-side on `app-host` where
   Chrome is installed, recording the manifest `test:ui` gate.
   Docker-dependent tests are unavailable in the Forge workspace; report them as
   not run. For real API/data/auth/Neo4j integration, use the local dev stack.
   Use prod read-only only for release verification; never write prod. Check
   keyboard/focus, desktop/mobile sizes and themes, motion when affected,
   console errors, and failed requests. Inspect screenshots, and video or trace
   for motion, when claiming visual verification. Pass these requirements to any
   worker responsible for the UI. Codespaces is retired; use Forge agent
   workspaces.
4. **Report evidence.** Run `npm test` for unit/API changes; Docker-dependent
   tests are unavailable in the Forge workspace. Report local `npm run test:ui`
   and local browser evidence separately from prod release evidence. For release
   eligibility follow the app guide and `docs/apps/home-monitoring-release.md`:
   `release:build` records the manifest `test:ui` gate, mixed/backend/auth/
   secret/schema/infra/destructive changes need owner approval via the
   `question` tool (`Promote to prod` / `Stop here`), and `release:promote`
   requires that gate (no dev evidence or deploy-dev step). Standing approval
   covers scoped, reversible static UI after verification; `ui-deployer`
   executes with `forge_release_approve` (or `forge_release_reject` on `Stop
   here`) using the request id. Host restarts and read-only prod browser opens
   are also confirmed via the `question` tool and executed with the request id:
   `ui-deployer` calls `forge_host_approve`/`forge_host_reject`, and
   `ui-verifier` calls `forge_browser_prod_approve`/`forge_browser_prod_reject`.
   The Forge UI approve button is the manual fallback only; prod secrets remain
   Forge UI approvals. No self-approval without standing static-UI approval or
   owner `question`-tool confirmation.
   Choose other focused checks from the app guide and README. Use isolated data
   for automated API and data-store tests, review the app's Git diff, and report
   what ran, the target, results, and any unverified cases. Prod remains
   read-only. A build alone does not verify interactions or visual behavior.

## Execution rules

- Implementation runs in `feature-implementer`; in Workbench the dispatcher
  stays read-only, while in Forge workspaces the dispatcher's Forge-only
  full-access override is for setup/recon/quick work and scoped implementation
  and verification still go to `feature-implementer`/`ui-verifier`.
- Build with `forge_release_build`; promote only through
  `forge_release_promote_request` (executed by `ui-deployer` with
  `forge_release_approve` after standing static-UI approval or owner
  confirmation via the `question` tool; `forge_release_reject` on `Stop here`)
  or the Workbench `release:promote` fallback after the manifest `test:ui` gate
  passes and any required owner approval is granted. Host restarts
  (`forge_host_restart_request`) and read-only prod browser opens
  (`forge_browser_prod_open_request`) use the same `question`-tool gate and
  agent `forge_host_approve`/`forge_host_reject` or
  `forge_browser_prod_approve`/`forge_browser_prod_reject` execution; Forge UI
  approve is the manual fallback only and prod secrets remain Forge UI
  approvals. Never commit or push without direction.
- For CI, use `scripts/wait-checks` instead of holding a session polling.
- Start the local dev stack as one step (`scripts/local-dev start`, or `npm run
  offline:start` in the checkout): no recon, no ledger/session-id discovery, no
  recon subagents, and never foreground `npm run offline`/`npm run dev`/`npm
  start` in a tool call (see step 3).
- Path caveat: glob skips dot-dirs, so in Workbench use
  `git -C .repos/<owner>/<repo> ...` or absolute paths; in Forge use
  `/workspace/<repo>`.
- Keep worker output bounded (≤40 lines plus paths/IDs/commands) and cite large
  evidence from a file rather than pasting it.
- Prefer full 36-character task UUIDs. A unique 8+ character prefix also
  resolves; ambiguous prefixes return 400 and unknown prefixes return 404. Do not
  use short prefixes in durable docs. See `feature-dispatch` for the full
  efficiency list.
