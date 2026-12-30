---
name: session-ledger
description: Use when starting, pausing, handing off, or finishing a task in the Forge. Query active sessions and tasks before touching a repo, then write a concise ledger summary instead of a transcript.
---

# Session ledger

The Forge Graph session ledger is the cross-session context store. It records
which session owns which task, and the repositories, branches, pull requests,
and artifacts involved. It is for coordination and handoff, not conversation
replay. Store summaries, not transcripts. Use the `forge_ledger_*` MCP tools; do not keep cross-session context in a
local file or a chat log.

## Before starting work

1. Query the ledger for the repo and, when there is one, the backlog task:
   - `forge_ledger_sessions_list` with `repo` and `status: "active"`.
   - `forge_ledger_tasks_list` with `repo`, `status: "active"`, and
     `backlogTaskId` when the task is tracked.
   - `forge_ledger_sessions_get` or `forge_ledger_tasks_get` for full detail on a match.
2. If another active task already covers the same repo or backlog task, read it
   with `forge_ledger_tasks_get` and coordinate instead of creating a duplicate branch
   or conflicting edit. Do not run app commands (dev servers, builds, tests) in
   another session's checkout: if the checkout has another session's branch or
   uncommitted changes, use your own task workspace
   (`scripts/task-workspace create`; see `docs/harness/task-workspaces.md`) or
   coordinate first.
3. Write or update your session with `forge_ledger_session_write`:
   `id` is the real session id (`ses_...`; never a descriptive slug), `title` is
   short, `status` is `active`, and `workspaceId` is the agent workspace when one
   exists.
4. Write the task with `forge_ledger_task_write`:
   `sessionId`, `title`, `status`, `summary`, optional `backlogTaskId`,
   `repos`, `branches`, `pullRequests`, and `artifacts`.
   Prefer a stable `slug` so later updates land on the same task. Always write a
   task entry; a session record without a task is not discoverable.

Use full 36-character backlog task UUIDs in durable references. An 8+ character
prefix is accepted for lookup, but do not use short prefixes in docs or
summaries.

## While working

- Update the ledger when status, blockers, branches, or pull requests change.
  Use `forge_ledger_task_write` or the narrower `forge_ledger_task_summary`.
- Run app commands (dev servers, builds, tests) only in your own task
  workspace, never in another session's branch or dirty checkout.
- Put blockers in `blockers` as short lines, not as a pasted log.
- Reference artifacts by kind and stable path, id, or URL. Do not paste
  artifact contents, logs, diffs, or message transcripts into the ledger.
- Never store secrets, tokens, passwords, private keys, or credentials. The API
  rejects common secret patterns; that guard is not permission to try.

## At task end

1. Write a concise summary with `forge_ledger_task_summary`:
   - What changed and where.
   - What was verified and on which revision/environment.
   - The PR/merge revision, artifacts, and any follow-up or blocker.
   - Keep it under 2,000 characters; a few sentences is usually enough.
2. Set the task status to `completed` or `abandoned`. Set blockers to `[]` when
   they are resolved.
3. Set the session status to `completed` when the session is finished, or leave
   it `active`/`idle` when the session will continue with another task.
4. If the task is abandoned, say why in the summary and remove stale branch/PR
   references.

## What not to write

- Full prompts, assistant replies, tool logs, diffs, or stack traces.
- Secrets or anything that looks like a token.
- Speculation without an owner or a task.
- Duplicate task entries for the same session and slug; update the existing one.

The ledger complements the Forge backlog. The backlog stays the durable task
list and status source; the ledger adds session, branch, PR, and handoff context.
