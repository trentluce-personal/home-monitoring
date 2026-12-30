# Feature delivery workflow

Use for a feature or behavior change request that goes from the owner's request
to a verified outcome. The canonical loop is
[from request to verified outcome](../docs/harness/agent-quality.md); the
dispatcher rules are the `feature-dispatch` skill. This workflow is the
dispatcher's phase plan for that loop.

## Roles

| Phase | Owner | Notes |
| --- | --- | --- |
| Scope and acceptance | dispatcher | Restate the owner's nouns as observable criteria; ask only when interpretations materially change the outcome or authority. |
| Cross-session context | dispatcher | Query the ledger before touching a repo; write session + task. |
| Implementation | feature-implementer | One writer per repo or shared contract; owns code and focused tests. |
| Independent verification | ui-verifier / explore / repo-inspector | Give criteria, checkout, revision, and fixture command. |
| Release handoff | ui-deployer | Only under [ui-release](ui-release.md) or [release-promotion](release-promotion.md). |
| Backlog updates | backlog-steward | One pass at the end. |

## Phases

1. **Scope and acceptance.** Load `feature-dispatch` and the app guide for each
   repo in scope. State the object, placement, visible outcome, preserved state,
   scope, and cancel/retry/return paths in one sentence or short list. Use
   `/feature-intake` when the request needs interpretation.
2. **Check context and own the workspace.** Query the session ledger for active
   tasks on the repo; coordinate instead of duplicating. Record the session and
   task. Use a task workspace (`scripts/task-workspace create`) or the assigned
   workspace; never run app commands in another session's dirty checkout.
3. **Dispatch implementation.** Give one `feature-implementer` the goal,
   acceptance criteria, shared contract, absolute write boundaries, applicable
   app guidance, and focused checks. Split only independent work; agree on
   shared contracts before dependent work.
4. **Verify.** Run the fastest check that can disprove the change, then the
   app's release gate. For UI work dispatch `ui-verifier` with criteria, checkout,
   revision, and fixture command; for nontrivial changes ask `explore` to review
   the integrated result read-only. Separate executed, observed, supplied, and
   untested evidence.
5. **Hand off release and report.** If the change should be released, follow
   [ui-release](ui-release.md) for static UI or
   [release-promotion](release-promotion.md) for mixed/backend artifacts. Link
   each acceptance criterion to its check, name revisions and environments, and
   note gaps. Let `backlog-steward` close tracked items only after verification.

## Gates and stop conditions

- Ask the owner when competing interpretations change the result or authority.
- Stop on a real blocker, an ambiguous decision, a destructive or irreversible
  action, or a commit/push/deploy/prod write (see
  [git workflow](../docs/harness/git-workflow.md)).
- Never claim an integration works from separate app checks.
- Never commit, push, or open a PR without owner direction; follow the
  [git workflow](../docs/harness/git-workflow.md) for branches and
  `scripts/git-push`.
- Report `BLOCKED:` tool denials instead of working around them.

## Related

- Loop: [request to verified outcome](../docs/harness/agent-quality.md)
- Skill: `feature-dispatch`
- Command: `/feature-intake` (`../commands/feature-intake.md`)
- Docs: [task workspaces](../docs/harness/task-workspaces.md),
  [git workflow](../docs/harness/git-workflow.md)
- Workflows: [ui-release](ui-release.md), [release-promotion](release-promotion.md)
- PR mechanics: [pr-delivery](pr-delivery.md)
