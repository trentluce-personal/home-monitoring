# PR delivery workflow

Use when a change is ready to leave the scratchpad: branch, commit, push, pull
request, checks, merge, cleanup. The canonical rules are the
[git workflow](../docs/harness/git-workflow.md); this workflow is the
dispatcher's phase plan. Commit, push, and PR creation need explicit owner
direction.

## Roles

| Phase | Owner | Notes |
| --- | --- | --- |
| Direction | dispatcher | Confirm the owner directed the commit/push; a "make the change" request does not authorize git. |
| Branch / worktree | feature-implementer | `scripts/worktree create` for a PR clone, or the task workspace branch `agent/<task>/<slug>`. |
| Commit and push | feature-implementer | Stage only the selected changes; push with `scripts/git-push origin agent/<task>/<short>`. |
| Pull request | dispatcher / owner | Open the PR per the git workflow (owner/compare URL or a PR-capable token). |
| Checks and merge | dispatcher | `scripts/wait-checks` (bounded); `scripts/git-merge` after `checks` passes and the owner adds `merge-approved`. |
| Cleanup | feature-implementer | `scripts/worktree remove` or `scripts/task-workspace cleanup --merged`. |

## Phases

1. **Direction.** Confirm explicit owner direction for commit/push (and PR
   creation). Never push `main`/`master`/`prod`, never force-push or delete
   remote branches, and never switch or commit in the base worktree.
2. **Branch or worktree.** For selected changes in the shared scratchpad,
   `scripts/worktree create --repo <owner/repo> --branch agent/<task>/<short>`
   and copy only the selected changes into the clone. Otherwise use the task
   workspace branch. Follow [task workspaces](../docs/harness/task-workspaces.md)
   and [base worktree and PR worktrees](../docs/harness/git-workflow.md#base-worktree-and-pr-worktrees).
3. **Commit and push.** Run the relevant checks in the clone first, commit with a
   clear message, and push with `scripts/git-push origin agent/<task>/<short>`
   from inside the clone. Never bypass the wrapper with a raw `git push`.
4. **Open the PR.** Follow the [Pull requests](../docs/harness/git-workflow.md#pull-requests)
   section: give the owner a compare URL or open the PR with a PR-capable token.
   Agents cannot add the `merge-approved` label; ask the owner when ready.
5. **Checks and merge.** Wait with `scripts/wait-checks` (bounded; never poll in
   a loop). Merge with `scripts/git-merge` after `checks` passes and the owner
   approves; the gate refuses pending/failing checks, non-`agent/*` heads, and
   conflicts.
6. **Clean up and report.** Remove the worktree clone
   (`scripts/worktree remove --path worktrees/<dir>`) or clean the task
   workspace (`scripts/task-workspace cleanup --workdir <ws> --merged`). Record
   the branch, PR, merge revision, and verification in the session ledger.

## Gates and stop conditions

- No commit, push, or PR without explicit owner direction.
- Never push protected branches or force-push; the push wrapper refuses them.
- Never bypass `scripts/git-merge` with a raw merge or force-merge.
- Do not add labels or work around the owner's `merge-approved` gate.
- If a check fails, fix the cause or report the blocker; do not disable checks.

## Related

- Canonical: [git workflow](../docs/harness/git-workflow.md)
- Workflows: [feature-delivery](feature-delivery.md), [release-promotion](release-promotion.md)
- Workspace: [task workspaces](../docs/harness/task-workspaces.md)
