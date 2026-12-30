---
name: forge-backlog
description: Use when creating, updating, or triaging Forge backlog projects, tags, and tasks through the forge MCP tools. Covers statuses, priorities, blocked-by dependencies, and human-readable task conventions.
---

# Forge backlog

The Forge backlog is the durable task list for this workspace. Use the `forge_*`
backlog tools for work that should survive the session; use `todowrite` only for
the steps inside the current session.

## Before writing

1. List projects, tags, and tasks first. Reuse an existing project and tag set;
   do not create a new project or tag for a single item.
2. Search titles and descriptions for an existing item before creating a
   duplicate. If the scope is ambiguous, ask the owner.
3. Confirm the token can write. A 403 means the agent token has `read:backlog`
   but not `write:backlog`; report it instead of retrying.

## Conventions

- **Projects** map to a repo or workstream: `Forge`, `Home Monitoring`, `Graph`,
  `Graph Consumer`, `Workbench`. Create one only when the work does not belong
  to an existing project.
- **Tags** describe the kind of work. Use one primary tag (`Feature`, `Fix`,
  `Chore`, `Docs`, `Agents`) plus a domain tag (`Graph`, `Home Monitoring`) when
  useful. Do not invent a tag for one item.
- **Priority** is ordering, not importance: `high` blocks current work or the
  agent workflow; `medium` is planned; `low` is someday.
- **Status** is `backlog` (not started), `in_progress` (actively being worked),
  or `done` (verified). Move to `in_progress` only when work actually starts.
- **Titles** are imperative and short: `Add blocked-by edges to tasks`. No IDs,
  status words, or priority prefixes.
- **Descriptions** use four short sections when they add value: Goal, Context,
  Acceptance, Notes. Link repo paths, PRs, or plans instead of pasting large
  code. Keep them readable for the owner. Descriptions are capped at 5000
  characters; summarize long plans and link to a file.
- **IDs.** Prefer full 36-character UUIDs. A unique 8+ character prefix also
  resolves; ambiguous prefixes return 400 and unknown prefixes return 404. Do not
  use short prefixes in durable docs.
- **Batch updates.** Group multiple task updates into one session; do not spawn
  a worker per field.
- **To-dos** are the executable checklist for one task, at most about ten
  items. Update them as work progresses; do not use them for unrelated
  follow-ups.
- **Dependencies** use `blockedBy` for real blockers only, not soft ordering. A
  task may start only when every `blockedBy` task is `done`. Remove a stale
  blocker instead of leaving it. Do not create cycles.

## Workflow

1. **Intake:** pick the project, title, description, priority, tags, and any
   real blockers. Create the task in `backlog`.
2. **Pick next work:** choose the highest-priority task whose blockers are all
   `done` and whose status is `backlog`. If a task is already `in_progress`,
   coordinate with the owner before taking it over.
3. **Start:** set `status: "in_progress"` and make the task's to-dos current.
4. **Progress:** update to-dos as they complete. Add a short description note
   only when it changes the plan or records a decision.
5. **Close:** set `status: "done"` only after the acceptance criteria are
   verified. Record the verification in the description or a plan, not in a
   status field.
6. **Blocked work:** leave the task in `backlog` or `in_progress` with the
   blocker recorded. Do not mark it done to unblock something else.

## Safety

- MCP does not expose deletes. Close work with `status: "done"`; do not ask for
  or attempt a delete through another path.
- Do not bulk-update or bulk-create items without the owner's confirmation.
- Do not put secrets, tokens, passwords, private data, or raw logs in a task.
- Do not use the backlog for ephemeral session steps, scratch notes, or
  speculative ideas that have no owner intent.
- Preserve the owner's wording in descriptions and titles when editing.
- After a write, re-read the item and report its ID, project, status, and any
  blockers so the owner can find it.
