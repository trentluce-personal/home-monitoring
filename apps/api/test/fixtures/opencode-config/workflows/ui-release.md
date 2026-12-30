# Static UI release workflow

Use for any change to the Forge frontend or Luce stylesheet that will be
verified, built, promoted, or rolled back. The contract is
[static UI release](../docs/apps/ui-release.md); this workflow is the
dispatcher's phase plan and does not replace the contract.

## Roles

| Phase | Owner | Notes |
| --- | --- | --- |
| Scope and authority | dispatcher | Decide whether the change is static-UI-only; ask the owner with the `question` tool when it is mixed, backend, auth, secret, schema, infrastructure, or destructive. |
| Implementation and local checks | feature-implementer | One writer per repo; owns code and focused tests. |
| Independent UI evidence | ui-verifier | Give criteria, checkout, revision, and fixture command. |
| Build gate and release request | ui-deployer | Uses `forge_release_build`, `forge_release_status`, `forge_release_promote_request`, `forge_release_rollback_request`, `forge_release_approve`, `forge_release_reject`. |
| Backlog updates | backlog-steward | One pass at the end. |

## Phases

1. **Scope.** Identify the requested UI outcome, the exact revision, and the
   known deployed baseline. Review the source delta from that baseline,
   including scripts, lockfile, and build inputs. Stop and ask the owner if the
   change is mixed (unrelated changes on either surface), backend, data/schema,
   auth/permissions/secrets, infrastructure, destructive, or the baseline is
   unknown.
2. **Implement and verify locally.** Dispatch `feature-implementer` with the
   acceptance criteria and write boundaries. For Home Monitoring, start the
   local dev stack with `scripts/local-dev start` from the harness root (never
   run foreground `npm run offline`, `npm run offline:seed`, `npm run dev`,
   `npm run build && npm start`, or `npm start` in a tool call). Run
   `npm run test:ui` and the pinned `npm run browser -- -s=<session> open
   "<ACTUAL_APP_URL>" --browser=chrome` against the owner's already-running app
   (read-only, nonpersisting). Then dispatch `ui-verifier` with the criteria,
   checkout, revision, and fixture command; it returns separate executed,
   observed, supplied, and untested evidence.
3. **Build the release gate.** Dispatch `ui-deployer` to run
   `forge_release_build` for the reviewed revision (Forge workspace; Workbench
   fallback: `mise run release:build`). Read `forge_release_status` and
   `forge_release_list`; confirm the manifest records
   `gate: {name: 'test:ui', passed: true}` and the artifact matches the reviewed
   delta. An unexplained manifest difference or a failed gate stops the release.
4. **Promote or roll back.** Read the current release status first; never
   resubmit an identical request. Submit `forge_release_promote_request` (or
   `forge_release_rollback_request`) with the full artifact ID, manifest gate,
   and live verification. For scoped, reversible static UI that passes
   verification, standing approval lets `ui-deployer` approve and execute its
   own eligible request with `forge_release_approve` without a new question.
   Mixed, backend, auth, secret, schema, infrastructure, or destructive releases
   require the dispatcher to ask the owner with the `question` tool using
   concrete options (`Promote to prod` / `Stop here`, or rollback equivalents);
   after the owner confirms, dispatch `ui-deployer` to call
   `forge_release_approve` with the request id, or `forge_release_reject` on
   `Stop here`. Do not send the owner to the Forge UI approve button; it is the
   manual fallback only. No self-approval without standing static-UI approval or
   owner `question`-tool confirmation. Reconcile on a fingerprint/409 change
   instead of duplicating. Workbench fallback: `scripts/ui-release` under the
   same contract.
5. **Verify prod (read-only).** After promotion, request
   `forge_browser_prod_open_request`; after the dispatcher-confirmed
   `question`-tool owner answer, have `ui-verifier` call
   `forge_browser_prod_approve` with the request id (or
   `forge_browser_prod_reject` on `Stop here`), then use
   `forge_browser_screenshot`, `forge_browser_text`, and `forge_browser_close`
   on the returned session. Forge UI approve is the manual fallback only. Never
   click or fill on prod and never write prod data. A changed prod revision
   requires a new request.
6. **Report.** State the source revision, baseline, artifact ID, manifest
   `test:ui` gate, local and prod verification, and the one-step rollback
   destination. Update the session ledger; let `backlog-steward` close a tracked
   item only after verification.

## Stop conditions

- Any change outside reviewed static UI behavior: ask the owner with the
  `question` tool before promotion.
- Dirty worktree evidence is not a release-candidate pass; only the reviewed
  artifact at the actual release SHA counts.
- No `test:ui` gate, a failed gate, or an unexplained manifest delta: do not promote.
- Never substitute new IDs after a mismatch; pin the reviewed IDs.
- Never use the owner's prod credentials or `forge_secrets_get`.

## Related

- Contract: [static UI release](../docs/apps/ui-release.md)
- Commands: `/verify-ui` (`../commands/verify-ui.md`), `/deploy-ui` (`../commands/deploy-ui.md`)
- Skills: `feature-dispatch`, `playwright-frontend-review`, `home-monitoring-feature`
- Agents: `ui-verifier`, `ui-deployer`, `feature-implementer`
- Workflow: [release-promotion](release-promotion.md) (backend/mixed artifacts)
