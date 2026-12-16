# Session ledger

The session ledger is the Forge-native cross-session context store. It records
what a session is working on, which task it owns, and the repositories,
branches, pull requests, and artifacts involved. It stores **summaries, not
transcripts**, so a fresh session can find in-flight work and hand off without
replaying a chat log.

The canonical architecture decision is the harness
`session-task-architecture.md` document.
The agent workflow is published as the global `session-ledger` skill.

## Graph model

Neo4j labels and relationships:

```text
(LedgerSession)-[:HAS_TASK]->(LedgerTask)
(LedgerSession)-[:IN_WORKSPACE]->(AgentWorkspace)
(LedgerTask)-[:TRACKS]->(BacklogTask)
(LedgerTask)-[:IN_WORKSPACE]->(AgentWorkspace)
(LedgerTask)-[:TOUCHES_REPO]->(LedgerRepo)
(LedgerTask)-[:USES_BRANCH]->(LedgerBranch)
(LedgerBranch)-[:IN_REPO]->(LedgerRepo)
(LedgerTask)-[:HAS_PULL_REQUEST]->(LedgerPullRequest)
(LedgerPullRequest)-[:IN_REPO]->(LedgerRepo)
(LedgerTask)-[:HAS_ARTIFACT]->(LedgerArtifact)
```

A session has `id`, `title`, `status`, `summary`, `workspaceId`, `agent`,
`startedAt`, `createdAt`, `updatedAt`, and `endedAt`. A task has `id`, `key`,
`sessionId`, `slug`, `title`, `status`, `summary`, `backlogTaskId`,
`workspaceId`, `blockers`, `repos`, `branches`, `pullRequests`, `artifacts`, and
timestamps. Repositories, branches, pull requests, and artifacts are
task-scoped graph nodes and are also persisted as concise task properties so
reads stay one round trip.

Statuses:

- Session: `active`, `idle`, `completed`, `abandoned`.
- Task: `active`, `blocked`, `completed`, `abandoned`.
- Pull request: `open`, `closed`, `merged`, `draft`.

A task without a ledger entry is not discoverable by other sessions. The Forge
backlog remains the durable task list and status source for tracked work; the
ledger adds the session, branch, and PR relationships.

## Agent API and MCP tools

Agent routes use the existing backlog scopes: reads require `read:backlog`
(write implies read) and writes require `write:backlog`. They are audited like
the other agent routes.

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/agent/ledger/sessions` | List sessions; filters `status`, `repo`, `backlogTaskId`, `sessionId`, `workspaceId`, `limit` |
| `GET` | `/api/agent/ledger/sessions/:id` | Read a session with its tasks |
| `POST` | `/api/agent/ledger/sessions` | Create or update a session |
| `PATCH` | `/api/agent/ledger/sessions/:id` | Update a session |
| `GET` | `/api/agent/ledger/tasks` | List tasks; filters `status`, `repo`, `backlogTaskId`, `sessionId`, `workspaceId`, `limit` |
| `GET` | `/api/agent/ledger/tasks/:id` | Read a task |
| `POST` | `/api/agent/ledger/tasks` | Create or update a task |
| `PATCH` | `/api/agent/ledger/tasks/:id` | Update a task |
| `PATCH` | `/api/agent/ledger/tasks/:id/summary` | Write a concise summary with optional status and blockers |

MCP tools:

- `ledger_sessions_list`, `ledger_sessions_get`
- `ledger_tasks_list`, `ledger_tasks_get`
- `ledger_session_write`, `ledger_task_write`
- `ledger_task_summary`

The skill workflow is: query active sessions/tasks for the repo or backlog task
before starting, write the session and task at start, then write a concise
summary and status at task end. Keep summaries under 2,000 characters, list
blockers as short lines, and reference artifacts instead of pasting contents.
Secret-like text is rejected by the API validator.

## UI

The web app has a **Sessions** workspace (under Tools). It lists sessions and
their tasks, shows active/open counts, and displays the selected task's summary,
blockers, repositories, branches, pull requests, and artifacts. It reads the
authenticated `/api/ledger/sessions` and `/api/ledger/tasks` routes.

## Verification

- `apps/api/test/session-ledger.test.ts` covers validation, the agent API, the
  authenticated UI routes, scopes, summaries, and secret rejection.
- `apps/api/test/neo4j-store.test.ts` covers property parsing and the ledger
  schema; its Neo4j integration test runs when `NEO4J_TEST_URI` and
  `NEO4J_TEST_PASSWORD` are set.
- `apps/mcp/test/ledger.test.ts` covers the MCP request paths and payloads.
- `npm run build --workspace apps/web` covers the UI type/build gate.
