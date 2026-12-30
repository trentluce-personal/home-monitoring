# Release promotion workflow

Use for promoting a built artifact (backend, mixed, or full-stack) to prod.
Static-UI-only releases use [ui-release](ui-release.md). The canonical contract
is [Home Monitoring release and promotion](../docs/apps/home-monitoring-release.md).

## Roles

| Phase | Owner | Notes |
| --- | --- | --- |
| Finalize | dispatcher / feature-implementer | Owner-directed commit and push only; never promote dirty or unpushed work. |
| Build gate | ui-deployer | `forge_release_build`; Workbench fallback `mise run release:build`. |
| Approval | owner via `question` tool | Mixed, backend, auth, secret, schema, infrastructure, or destructive changes need explicit approval; the dispatcher asks with the `question` tool (`Promote to prod` / `Stop here`, or rollback equivalents). Standing approval covers scoped, reversible static UI. Release promote/rollback, host restarts, and read-only prod browser opens are confirmed via the `question` tool and executed by the agent with the request id; Forge UI approve is the manual fallback only. Prod secrets remain Forge UI approvals. |
| Promote / roll back | ui-deployer | `forge_release_promote_request` / `forge_release_rollback_request`, then `forge_release_approve` after standing static-UI approval or dispatcher-confirmed question answer; `forge_release_reject` on `Stop here`. Host restarts: `forge_host_restart_request`, then `forge_host_approve` / `forge_host_reject`. |
| Verify | ui-verifier / dispatcher | Read-only prod browser via `forge_browser_prod_open_request`, then `forge_browser_prod_approve` / `forge_browser_prod_reject` after the owner `question`-tool answer; host state via `forge_host_*`. |

## Phases

1. **Finalize.** Confirm the reviewed revision is pushed (owner direction via
   `scripts/git-push`; no force-push or protected branches). Record the baseline
   and rollback target.
2. **Build.** Run `forge_release_build` for the pinned revision and confirm the
   manifest records `gate: {name: 'test:ui', passed: true, at}` and matches the
   reviewed delta. An unexplained manifest difference or a failed gate stops the
   release.
3. **Approve.** Get owner approval for anything outside the standing static-UI
   path. The owner-confirmation gate for release promote/rollback, host restarts,
   and read-only prod browser opens is the `question` tool, not the Forge UI:
   ask using concrete options (for example `Promote to prod` / `Stop here`, or
   rollback equivalents). Prod secrets remain Forge UI approvals.
4. **Promote or roll back.** Read `forge_release_status`, `forge_host_requests`,
   and `forge_browser_prod_requests` first; never resubmit an identical request.
   Submit the promote or rollback request with the full artifact ID, gate, and
   verification. After approval (standing static UI or the dispatcher-confirmed
   question answer), dispatch `ui-deployer` to execute the pending request with
   `forge_release_approve` using the request id; on `Stop here`, call
   `forge_release_reject`. For host restarts, submit
   `forge_host_restart_request` and, after the owner's `question`-tool answer,
   have `ui-deployer` call `forge_host_approve` (or `forge_host_reject` on
   `Stop here`) with the request id. The Forge UI approve button is the manual
   fallback only; never send the owner there. Reconcile on a 409/fingerprint
   change instead of duplicating.
5. **Verify.** Check `/api/status` (`ok`, `store: neo4j`, `graph: connected`),
   `ui-release verify`, and the served `index.html` hash; record host-ops,
   browser, and MCP health. Use read-only prod browser checks
   (`forge_browser_prod_open_request`; after the owner's `question`-tool answer,
   `ui-verifier` calls `forge_browser_prod_approve` or
   `forge_browser_prod_reject`; screenshot/text/close only).
6. **Report.** Record source revision, baseline, artifact ID, manifest gate,
   promotion evidence, verification, and the one-step rollback destination.
   Update the session ledger.

## Gates and stop conditions

- No commit/push without owner direction; never promote uncommitted or unpushed work.
- No artifact without a passing manifest `test:ui` gate.
- Release promote/rollback, host restarts, and read-only prod browser opens are
  confirmed via the `question` tool and executed with the request id:
  `ui-deployer` calls `forge_release_approve`/`forge_release_reject` and
  `forge_host_approve`/`forge_host_reject`; `ui-verifier` calls
  `forge_browser_prod_approve`/`forge_browser_prod_reject`. Never send the owner
  to the Forge UI approve button; it is the manual fallback only. Prod secrets
  remain Forge UI approvals. No self-approval without standing static-UI
  approval or owner `question`-tool confirmation.
- Never write prod data, sync the working tree, or create prod secrets/env.
- Never restart `docker.service`, `ssh.service`, or `sshd.service`; host restarts
  go through `forge_host_restart_request`.
- On failure, stop and use the documented rollback path; do not substitute
  broader host commands.

## Related

- Contract: [Home Monitoring release and promotion](../docs/apps/home-monitoring-release.md)
- Static UI: [ui-release](ui-release.md), [UI release contract](../docs/apps/ui-release.md)
- Workflow: [feature-delivery](feature-delivery.md)
- Git: [git workflow](../docs/harness/git-workflow.md), [pr-delivery](pr-delivery.md)
