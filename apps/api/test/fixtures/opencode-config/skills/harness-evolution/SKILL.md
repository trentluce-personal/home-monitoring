---
name: harness-evolution
description: Use when the owner states a durable architecture, process, convention, or tooling decision, asks for a retro, or asks to improve or fix the agent harness. Turns the decision or a recent-session gap into the right skill, agent, command, doc, or test so agents stay consistent.
---

# Harness evolution

The owner should not have to repeat a durable decision. When they state one,
capture it in the smallest canonical place in the harness, link it, and verify
it. This is a personal homelab; right-size the ceremony.

## What counts as a decision

Capture a decision when the owner states something durable:

- "always", "never", "from now on", "by default", "X is the source of truth"
- "agents should ...", "don't ...", "use X for Y"
- an architecture, data-ownership, integration, or security rule
- a workflow, quality bar, naming rule, or permission boundary
- a correction to behavior that has already repeated

Do not capture:

- one-off task instructions or temporary debugging context
- proposals the owner is still weighing; ask before writing
- guesses, preferences inferred from silence, or secrets
- credentials, tokens, private data, or raw logs

If the owner is thinking out loud, ask one short question before writing.

## Discover from recent sessions

When the owner asks to improve or fix the harness, asks for a retro, or when no
specific correction is named, start by reviewing recent sessions in the opencode
DB:

```sh
scripts/opencode-sessions --hours 24
```

Use `--id <session>` for one session, `--children` for subagent sessions,
`--all` for any time, and `--json` for machine-readable output. Review the
`error`, `blocked`, `correction`, and missing-ledger flags and the last
user/assistant text, then separate harness gaps from one-off task mistakes. The
full procedure is in
[harness evolution workflow](docs/harness/harness-evolution.md).

## Where it goes

| Kind of decision | Canonical home |
| --- | --- |
| Workspace-wide rule, short and always relevant | `AGENTS.md` |
| Reusable procedure or convention for a class of tasks | `config/opencode/skills/<name>/SKILL.md` |
| A role with distinct permissions or tool boundaries | `config/opencode/agents/<name>.md` |
| A repeatable prompt the owner invokes | `config/opencode/commands/<name>.md` |
| Multi-phase process with roles, gates, and stop conditions | `config/opencode/workflows/<name>.md` plus a row in `INDEX.md` |
| App behavior, architecture, or integration contract | `docs/` |
| Multi-session work with milestones and acceptance | Forge backlog task (description + to-dos) |
| MCP servers, permissions, models, plugins | `opencode.json` |

Prefer updating an existing artifact over creating a new one. One rule has one
canonical home; put a short pointer in `AGENTS.md` or the relevant guide instead
of restating the rule everywhere.

## Workflow

1. **Detect and classify.** Name the decision in one sentence and classify it:
   architecture, process, convention, tooling/permissions, or project plan. If
   the owner has not named a specific correction, run `scripts/opencode-sessions`
   first and pick the gap from the flagged sessions.
2. **Search first.** Look for an existing home before creating a file:
   `AGENTS.md`, `docs/`, `config/opencode/skills/`, `config/opencode/agents/`,
   `config/opencode/commands/`, the Forge backlog, and `opencode.json`.
3. **Choose the smallest home.** If the rule is workspace-wide but needs
   detail, put the short rule in `AGENTS.md` and the procedure in a skill; do
   not duplicate the procedure in both.
4. **Draft with a testable rule.** Include scope (when it applies and when it
   does not), the rule in imperative language, how it is verified or enforced,
   and links to related artifacts. Use concrete commands and paths.
5. **Confirm only when needed.** If the decision is ambiguous, has a real
   tradeoff, or would change permissions, ask. Otherwise write it.
6. **Write and link.** Create or update the canonical artifact, then add or
   refresh the pointer in `AGENTS.md` or the relevant guide. Cross-link related
   skills and docs.
7. **Validate.** Check frontmatter, permission shapes, relative paths, and that
   no secret or private data was added. Validate config and agent changes against
   the OpenCode schema and the existing permission patterns; do not add a tool or
   permission without confirming its exact name and scope.
8. **Report.** Say what changed, where the canonical home is, and that opencode
   must be restarted for config-time changes to load.

## Skill, agent, or doc?

- **Skill** when agents must perform a procedure consistently. Name it for the
  trigger, not the topic.
- **Agent** when the work needs a distinct role, permission boundary, or tool
  subset. Keep the prompt narrow; put shared procedure in a skill.
- **Doc** when the content is reference knowledge, a contract, or a design
  record that humans and agents read.
- **Command** when the owner repeatedly types the same prompt.
- **Plan** when the work spans sessions and needs milestones, acceptance, and
  pickup notes; keep it in a Forge backlog task.
- **Config** when the change is a server, permission, model, or plugin setting.

## Quality bar

- The artifact's description says **what it does and when to use it**.
- `AGENTS.md` stays short and points to the detail; it does not become a manual.
- Do not restate the same rule in multiple places; link instead.
- Update or remove stale guidance in the same change.
- Record superseded decisions; don't silently rewrite history.
- Prefer one good skill over many narrow skills. Extend an existing skill when
  the new rule belongs to the same class of work.
- A decision that only applies to one task belongs in the task or plan, not the
  harness.
- Keep secrets, credentials, private data, and raw logs out of every artifact.

## Decision record

Use this shape when the decision needs a durable record (docs or backlog task):

```md
## Decision
- Rule: ...
- Scope: ...
- Why: ...
- Enforcement or verification: ...
- Canonical home: ...
- Related: ...
```

## Examples

- "Agents should use the Forge backlog to track work" → short rule in
  `AGENTS.md` + `forge-backlog` skill + `backlog-steward` agent.
- "Graph DB stores all app data" → `docs/integration/graph-ingestion-conventions.md`
  + a short `AGENTS.md` pointer.
- "Never start or stop the owner's app for browser review" → app guide or the
  relevant feature skill, plus a testable rule.
- "Use mise for the pinned Node version" → app guide and `AGENTS.md` command
  examples.

## Anti-patterns

- Creating a new skill for every sentence the owner says.
- Copying the same rule into `AGENTS.md`, a skill, and a doc.
- Writing a procedure in an agent prompt when a skill should own it.
- Adding permissions or MCP tools without validating the config and agent
  permission shapes.
- Capturing a proposal before the owner has accepted it.
- Leaving old guidance in place after a decision changes it.
