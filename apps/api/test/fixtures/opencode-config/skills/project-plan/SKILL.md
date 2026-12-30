---
name: project-plan
description: Draft, update, and work through multi-session project plans in the Forge backlog. Use when the user asks for a project plan, milestones, acceptance criteria, pickup notes, or to resume or execute an existing plan; not for one-off task checklists.
---

# Project planning and execution

Use this skill for work that outlives one session: integrations, migrations, new
services, or multi-step changes across one or more repos in the Forge workspace
(`/workspace/<repo>`), or Workbench fallback checkouts. The durable record is a
Forge backlog task (description + to-dos); the session todo list is only a
working aid.

This is a personal homelab. Right-size the ceremony: no customer, SLA, or
multi-tenant process, but data integrity, private credentials, and reproducible
verification still matter.

## Before drafting

1. Read `AGENTS.md`, the app guide(s) in `docs/apps/`, and the integration guide
   when the work crosses apps. Load `home-monitoring-feature` or
   `feature-dispatch` when their scope applies. If the plan writes durable app
   data to Graph, read `docs/integration/graph-ingestion-conventions.md`. Load
   `forge-backlog`; every plan gets one Forge backlog task in the matching
   project (see [Backlog tracking](#backlog-tracking)).
2. Inspect current state with `git -C /workspace/<repo> status --short` and
   `git -C /workspace/<repo> diff` for every repo in scope (Workbench fallback:
   `.repos/<owner>/<repo>`). Preserve existing work; don't pull, switch
   branches, or reset.
3. Read the existing plans, docs, and source that define current behavior.
   Separate what is implemented from what is proposed.
4. Define the smallest observable outcome and the failures that matter. If the
   scope cannot be verified or owned, say so before writing milestones.

## Where the plan lives

The Forge backlog is the canonical project tracker. Create the project task in
the matching Forge project and keep the plan in the task description, to-dos, and
status. Do not create `projects/` README plan files in the repo; the repo holds
application source, docs, and harness skills, not project tracking.

- Put the goal, current state, decisions, milestones/acceptance, and next step in
  the Forge task description; use to-dos for the executable checklist.
- Link repo paths, docs, and PRs from the task; do not paste large code.
- Keep secrets, credentials, tokens, and private data out of the task.
- If a plan needs a durable design record beyond the task, put it in `docs/` and
  link it, not in `projects/`.

## Backlog tracking

The Forge task is the plan. Use the matching project (`Forge`, `Home Monitoring`,
`Graph`, `Graph Consumer`, `Workbench`), an imperative title that names the
outcome, and a description with Goal/Context/Acceptance/Notes. Keep the task
status in sync: `backlog` while planned, `in_progress` when work starts, and
`done` only after the acceptance criteria are verified. Use to-dos for the
milestones and executable steps. Reference Forge tasks by full UUID (or a link),
not short prefixes, and keep task descriptions ≤5000 characters; link a file for
longer plans. If the MCP write tools or the `write:backlog`
scope are unavailable, report the blocker instead of silently skipping the task.

## Drafting

Use `template.md` in this skill directory as the section skeleton. Keep it
specific:

- Goal and non-goals: one paragraph each.
- Current state: what exists, what doesn't, and the gap.
- Decisions: chosen options with a one-line rationale.
- Open decisions: the questions that still block work, each with a
  recommendation.
- Architecture or approach: a small diagram and component responsibilities.
- Work breakdown: milestones with checkboxes, deliverables, and acceptance
  criteria. Order by dependency and risk.
- Verification: observable checks, environments, failure injection, and what
  "done" means.
- Deployment and operations: target, network, secrets, health, backups, and
  rollback.
- Risks: concrete failure modes and mitigations.
- Coordination: repos, owners, active sessions, and handoff boundaries.
- Success criteria: the end state the owner can observe.
- Next steps: the immediate next action, not a restatement of the plan.

Prefer a few milestones with real acceptance criteria over a long task list.
Every acceptance criterion should be checkable without reading the author's
mind. Record rejected decisions when they explain a constraint.

## Working through a plan

Milestones are checkpoints in the plan, not approval gates. Work the plan to its
outcome in one continuous run: finishing a milestone is a cue to update the plan
and start the next one, not to hand back to the owner.

1. Read the plan, its open decisions, and the current checkout state. Resolve a
   blocking open decision with its recommendation; ask only when the choice
   materially changes scope, authority, or an irreversible outcome.
2. Pick the next incomplete milestone. Use `todowrite` for the session's steps,
   but keep the plan as the durable record.
3. Implement the smallest coherent slice. Preserve existing edits and the app's
   current guarantees: validation, transactions, revision checks, UI copy, and
   data compatibility.
4. Verify with the plan's checks and the app guide's commands. Record commands,
   target, revisions, results, and unverified cases in the plan or the session
   report. Repair a failed check and re-run before moving on.
5. Update the plan in the same session: check boxes, adjust acceptance, add
   discovered risks, and refresh `Current state` and `Next steps`. Don't rewrite
   history to hide a changed decision; note the supersession.
6. Continue to the next milestone without waiting for approval. Stop only when
   you truly need the owner: an unresolvable blocker, an ambiguous decision that
   changes the outcome, a destructive or irreversible action, a commit, push,
   deploy, or write to a deployed environment, a secret, or a standing approval
   boundary. For branches, the push token, and `scripts/git-push`, follow
   `docs/harness/git-workflow.md`. When a real gate remains, use the `question`
   tool with concrete options (for example `Promote to prod` / `Stop here`)
   instead of ending with a prose "need your approval" checklist; never gate
   steps the owner's request already covers.

## Multi-session hygiene

- Keep the Forge task current: status, date, deploy target, and a literal resume
  prompt in the description.
- Leave the next action unambiguous. If blocked, name the blocker and the owner.
- When a milestone changes materially, update the task before continuing so a
  fresh session does not follow a stale decision.
- If a plan is abandoned or superseded, mark the task and link the replacement.

## Quality check

Before handing off, confirm:

- The plan names the repos and checkouts in scope.
- Each milestone has an observable acceptance criterion.
- Verification covers the happy path, relevant failures, and the target
  environment, and distinguishes local, dev, and prod.
- Deployment, rollback, and secret handling are explicit.
- Open decisions are few, ranked, and have a recommendation.
- The next step is actionable in a fresh session.
