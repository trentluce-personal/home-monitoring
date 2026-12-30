# Workflow index

Routing table for the dispatcher. Match the request to one row, then read and
follow that workflow. Workflows own multi-phase processes (roles, gates,
artifacts, stop conditions) and link to skills, commands, and docs instead of
restating them. If no row matches, use the request-to-outcome loop in
[agent-quality](../docs/harness/agent-quality.md) and load the applicable skill.

| Intent / trigger | Workflow | Workers | Load first |
| --- | --- | --- | --- |
| Feature or behavior change from request to verified outcome | [feature-delivery](feature-delivery.md) | feature-implementer, ui-verifier, explore, repo-inspector, backlog-steward | feature-dispatch, [agent-quality](../docs/harness/agent-quality.md) |
| Static UI change: local verification, build gate, promote or roll back a reviewed UI release | [ui-release](ui-release.md) | ui-verifier, ui-deployer, feature-implementer | feature-dispatch, [ui-release contract](../docs/apps/ui-release.md) |
| Backend or mixed artifact promotion to prod (owner approval) | [release-promotion](release-promotion.md) | ui-deployer, ui-verifier, feature-implementer | feature-dispatch, [release contract](../docs/apps/home-monitoring-release.md) |
| Ready change: branch, commit, push, pull request, checks, merge, cleanup | [pr-delivery](pr-delivery.md) | feature-implementer, dispatcher | feature-dispatch, [git workflow](../docs/harness/git-workflow.md) |
| Durable Graph label/property/relationship/constraint/index change | [graph-data-model](graph-data-model.md) | feature-implementer | feature-dispatch, [ingestion conventions](../docs/integration/graph-ingestion-conventions.md) |
| Host install or re-image (physical, owner-attended) | [host-provisioning](host-provisioning.md) | dispatcher, feature-implementer, repo-inspector | feature-dispatch, [host-ops guide](../projects/home-monitoring/host-ops/README.md) |
| Multi-session project plan: draft, update, execute milestones | [project-plan](project-plan.md) | backlog-steward, feature-implementer, explore, ui-verifier | feature-dispatch, [agent-quality](../docs/harness/agent-quality.md) |
| Durable harness decision or retro | [harness-evolution](harness-evolution.md) | feature-implementer, repo-inspector, explore | harness-evolution |

## Precedence

1. An explicit slash command (`/feature-intake`, `/harness-retro`, `/verify-ui`, `/deploy-ui`) — run the command; it may point into a workflow.
2. A matching row in the table above — read and follow that workflow.
3. A single class of task covered by a skill — load the skill.
4. A one-step request (for example "start the local dev stack") — do it directly.

## No match

When no row matches, do not force-fit a workflow and do not improvise a new one.
Run the request-to-outcome loop in
[agent-quality](../docs/harness/agent-quality.md) and load the applicable skill
or app guide. If the process is multi-phase (roles, gates, stop conditions) and
likely to recur, capture it through [harness-evolution](harness-evolution.md):
add `<name>.md` and a row above, and extend `scripts/workflows.test.mjs`.

Skills named in a workflow's Related section may be worker-only; hand them to the
delegated worker instead of loading them in the dispatcher.

## Adding a workflow

Only add a workflow when the process has multiple phases, more than one role or
worker, and gates or stop conditions. Otherwise extend an existing skill,
command, or doc. Create `config/opencode/workflows/<name>.md` with purpose,
roles, phases, gates, stop conditions, and links to the canonical skill, command,
or doc; add one row above. Keep the index to one page.
