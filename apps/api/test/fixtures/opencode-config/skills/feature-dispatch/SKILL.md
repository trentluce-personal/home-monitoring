---
name: feature-dispatch
description: Coordinate a feature with scoped workers, explicit ownership, and independent verification in one shared multi-repo Forge workspace.
---

# Feature dispatch

Transitional: the target model is in the [session and task
architecture](docs/harness/session-task-architecture.md). The task, not
the session or a fixed repo, is the unit of work; each task gets one branch per
repo and its own workspace. The steps below remain operational until the
global-config migration lands.

Route through the workflow index first: `config/opencode/workflows/INDEX.md` (published: `~/.config/opencode/workflows/INDEX.md`). Follow its precedence and no-match fallback before applying the steps below.

1. **Define scope and acceptance.** Identify the affected repos under
   `/workspace/<repo>` (the harness is `/workspace/application-workbench`),
   observable outcomes, relevant failures, and existing work. Use one
   implementer for a small or tightly coupled change. Split only work that can
   proceed independently. If apps share a contract, agree on it before
   dispatching dependent work.
2. **Assign one writer per absolute path.** Give each worker the goal,
   acceptance criteria, contract, absolute write boundaries
   (`/workspace/<repo>/...`), applicable app guidance, and focused checks.
   Workers share the same multi-repo workspace and must not edit outside their
   boundaries. Preserve existing edits, don't start more agents, and report
   needed out-of-scope changes. Hand off shared files only after the prior
   writer has finished. Tell Home Monitoring feature workers to load
   `home-monitoring-feature` and use the local dev stack for development and
   verification: start it with `scripts/local-dev start` from the harness root
   (or `node scripts/offline-start.mjs` / `npm run offline:start` in the Home
   Monitoring checkout) — it starts Docker if needed, launches the stack
   detached, waits for `/api/status` + web health, prints the URLs, and returns;
   it is idempotent. Never run foreground `npm run offline`, `npm run
   offline:seed`, `npm run dev`, `npm run build && npm start`, or `npm start` in
   a tool call — they block until stopped (`npm run offline` stays
   terminal-only). Stop/status with `scripts/local-dev stop`/`status` (`npm run
   offline:stop`/`npm run offline:status`). "Start the local dev stack" is one
   step: no recon, no ledger/session-id discovery, no recon subagents; in a
   read-only dispatcher delegate one `feature-implementer` to run it, in Forge
   run it directly, and return the printed URLs. Also use `npm run test:ui` and
   local `npm run browser --` verification against the owner's already-running
   app; hosted dev is retired. Use
   `forge_release_build`/`forge_release_promote_request` (with
   `forge_release_approve`/`forge_release_reject` after standing static-UI
   approval or the dispatcher-confirmed `question` answer) for releases; don't
   include it in Graph-only briefs. UI workers also load `ui-interactions`.
3. **Integrate and verify.** Inspect changes in each repo, not just worker
   reports. Assign a worker to resolve conflicting contracts or wire changes
   together. Give shared servers, fixtures, and mutation tests one owner at a
   time. Follow the relevant app and integration guides. For Home Monitoring,
   use the local dev stack for real integration and writes; use prod read-only
   only for release verification. Isolate automated test data. Use
   `forge_release_status`/`forge_release_list` for release evidence,
   `forge_host_*` for host state, and local browser verification for UI
   evidence; `forge_browser_*` is only for approval-gated prod read-only checks.
   For UI work, use `ui-verifier` for independent local
   fixture and visual evidence and `ui-deployer` for eligible releases through
   `forge_release_promote_request`/`rollback_request` under
   `docs/apps/ui-release.md`. For scoped, reversible static UI that passes
   verification, standing approval lets `ui-deployer` approve/execute its own
   eligible request with `forge_release_approve`; mixed/backend/auth/secret/
   schema/infra/destructive releases need the dispatcher to ask the owner with
   the `question` tool (`Promote to prod` / `Stop here`, or rollback
   equivalents), then `ui-deployer` calls `forge_release_approve` (or
   `forge_release_reject` on `Stop here`) with the request id. Host restarts and
   read-only prod browser opens follow the same pattern: owner confirmation via
   the `question` tool, then `ui-deployer` calls
   `forge_host_approve`/`forge_host_reject` for `forge_host_restart_request`
   requests and `ui-verifier` calls
   `forge_browser_prod_approve`/`forge_browser_prod_reject` for
   `forge_browser_prod_open_request` requests. The Forge UI approve button is
   the manual fallback only; never send the owner there, and prod secrets remain
   Forge UI approvals. No self-approval without standing static-UI approval or
   owner `question`-tool confirmation. For nontrivial changes, ask a separate `explore`
   worker to review the integrated result read-only and distinguish observed
   code from supplied test evidence.
4. **Report what happened.** Link each acceptance criterion to actual checks,
   note the revisions and environments tested when relevant, and call out
   gaps. Don't claim an integration works from separate app checks. Don't
   commit or push without user direction; follow
   `docs/harness/git-workflow.md` for branches, the push token, and
   `scripts/git-push` (no force-push or protected branches). For UI verification and publication
   use the verifier/deployer split and scope in `docs/apps/ui-release.md`; other
   deployments need explicit approval via the `question` tool (Forge UI approve
   is the manual fallback only). Load `forge-backlog` when the work is
   tracked there, and close items only after verification. When the Forge tools
   are unavailable, use the Workbench fallback commands and say so.

## Efficiency rules

The canonical full list lives in
[dispatch efficiency](docs/harness/agent-quality.md#dispatch-efficiency).
Operational essentials for the dispatcher:

- **Delegation is mandatory for scoped work.** In Workbench the dispatcher is
  read-only and spawns scoped workers for all writes; in Forge workspaces it has
  a Forge-only full-access override for setup/recon/quick work but still
  delegates scoped implementation and verification to the five workers. Do not
  ask to switch agents.
- **Bounded recon.** Read/glob/grep/list in the dispatcher (plus bash in Forge
  when useful); `explore` only for multi-repo or >3-file research,
  `repo-inspector` for read-only shell (`git -C ... status/diff/log`).
- **One writer per unit of work.** One `feature-implementer` per repo/contract,
  batch verification, and one `backlog-steward` pass at the end.
- **Bounded output and requests.** Require ≤40-line worker reports plus
  paths/IDs/commands; write large evidence inside the repo's gitignored `temp/`
  directory (e.g. `temp/<name>.txt`) and cite the repo-relative path; read
  current status before release/host/browser requests and never resubmit an
  identical one; use `scripts/wait-checks` instead of polling CI.
- **Blocked tools.** Subagents must report `BLOCKED: <tool> <command/pattern> —
  <reason>` in their final report instead of silently working around a gap. Treat
  `[BLOCKED:` markers on a task result (appended by the denial-report plugin) as
  a permission/config gap and fix it before re-dispatching; do not assume success.
- **Task IDs.** Prefer full 36-character UUIDs; unique 8+ prefixes resolve,
  ambiguous prefixes return 400, unknown prefixes return 404.

Path caveat: glob skips dot-dirs, so in Workbench use
`git -C .repos/<owner>/<repo> ...` or absolute paths; in Forge use
`/workspace/<repo>`.
