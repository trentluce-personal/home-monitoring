# Project plan workflow

Use for work that outlives one session: integrations, migrations, new services,
or multi-step changes across one or more repos. The procedure and template are
the `project-plan` skill; this workflow is the dispatcher's phase plan. The
durable record is a Forge backlog task (description + to-dos), not a repo file.

## Roles

| Phase | Owner | Notes |
| --- | --- | --- |
| Plan | dispatcher / backlog-steward | One Forge backlog task in the matching project; description + to-dos; ≤5000 characters. |
| Execute | feature-implementer | One writer per repo or shared contract; smallest coherent slice. |
| Verify | ui-verifier / explore / repo-inspector | Plan checks plus the app guide's commands; record revisions and environments. |
| Release handoff | ui-deployer | Under [ui-release](ui-release.md) or [release-promotion](release-promotion.md). |
| Backlog maintenance | backlog-steward | Keep status and to-dos current; close only after acceptance is verified. |

## Phases

1. **Load and inspect.** Load `project-plan`. Read the Forge backlog task, its
   open decisions, and the current checkout state (`git status`/`diff`); query
   the session ledger for active tasks; preserve existing edits; do not pull,
   switch branches, or reset.
2. **Draft or refresh the plan.** Use the `project-plan` template: Goal and
   non-goals, Current state, Decisions, Open decisions with recommendations,
   Approach, Work breakdown (milestones with observable acceptance criteria),
   Verification, Deployment and operations, Risks, Coordination, Success
   criteria, Next steps. Put the plan in the Forge task description and to-dos
   (≤5000 characters; link a file for longer plans); no `projects/` README plan
   files; no secrets or private data.
3. **Work the next milestone.** Milestones are checkpoints, not approval gates.
   Use `todowrite` for the session's steps and keep the plan as the durable
   record. Implement the smallest coherent slice; preserve validation,
   transactions, revision checks, UI copy, and data compatibility.
4. **Verify and update.** Run the plan's checks and the app guide's commands;
   record commands, target, revisions, results, and unverified cases. Repair a
   failed check and re-run before moving on. Update the plan in the same session
   (checkboxes, risks, Current state, Next steps); do not rewrite history to
   hide a changed decision.
5. **Hand off.** Release through [ui-release](ui-release.md) or
   [release-promotion](release-promotion.md); deliver the branch through
   [pr-delivery](pr-delivery.md). Write the session ledger summary and leave the
   next action unambiguous. Close the backlog task only after acceptance is
   verified.

## Gates and stop conditions

- Milestones are not approval gates; continue to the next milestone without
  waiting for approval.
- Pause only for a real blocker, an ambiguous decision that changes the outcome,
  a destructive or irreversible action, a commit/push/deploy/prod write, a
  secret, or a standing approval boundary.
- When a real gate remains, ask with the `question` tool using concrete options
  (for example `Promote to prod` / `Stop here`); do not end with a prose
  approval checklist.
- Do not create `projects/` README plan files; the Forge backlog task is the
  plan.
- Never store secrets, credentials, or private data in the plan.
- If the plan is abandoned or superseded, mark the task and link the replacement.

## Related

- Skill: `project-plan` (`../skills/project-plan/SKILL.md`)
- Template: [plan template](../skills/project-plan/template.md)
- Backlog: `forge-backlog` (`../skills/forge-backlog/SKILL.md`)
- Docs: [agent-quality](../docs/harness/agent-quality.md), [session ledger](../docs/harness/session-task-ledger.md)
- Workflows: [feature-delivery](feature-delivery.md), [pr-delivery](pr-delivery.md), [release-promotion](release-promotion.md)
