# Application Workbench

This repository is the Workbench fallback and the current versioned source for
the global OpenCode config. The canonical global config lives in
`config/opencode/` and is published to `~/.config/opencode` by
`scripts/config-sync`; project `.opencode/` directories are overrides. A
session's template is the global config plus a task workspace, not a fixed
harness clone. See [global config](docs/harness/global-config.md) and the
[session and task architecture](docs/harness/session-task-architecture.md).

Use this workspace for tasks involving Home Monitoring, Graph, or both while the
Workbench remains the fallback.

## Response style

For user-facing output, load the `i-have-adhd` skill and follow its response-shaping rules.

## Global config home

- **Source of truth:** `config/opencode/` (`opencode.json`, `AGENTS.md`,
  `agents/`, `skills/`, `commands/`, `plugin/`, plus `docs/`, `projects/`, and
  `scripts/` links that are dereferenced on publish).
- **Published:** `~/.config/opencode/{versions/<sha>,current,last-known-good}`;
  `current` is atomic, `config-events.jsonl` records changes, and
  `state/kill-switch` disables publishing.
- **Commands:** `scripts/config-sync validate|publish|status|rollback|kill|
  install|uninstall`.
- **Secrets:** never put secrets in config. Global MCP auth reads
  `GITHUB_MCP_TOKEN`, `FORGE_ACCESS_CLIENT_ID`, `FORGE_ACCESS_CLIENT_SECRET`,
  and `FORGE_AGENT_TOKEN` from the environment; the Workbench fallback keeps the
  local `.secrets/` file references.
- **Hot reload:** `plugin/config-hot-reload.ts` applies hot changes (permissions,
  tool policy, model params, feature flags) at turn/tool boundaries, defers while
  a tool runs, acks the loaded version, and warns that warm/cold changes need a
  session restart. See
  [config hot reload](docs/harness/config-hot-reload.md).

## Forge dispatcher

Forge workspaces use the same primary agent as Workbench: `dispatcher`, with
the five scoped subagents (`feature-implementer`, `repo-inspector`,
`ui-verifier`, `ui-deployer`, `backlog-steward`). Workbench keeps the dispatcher
read-only. In Forge workspaces, the agent host injects a Forge-only full-access
permission override for `dispatcher` via `OPENCODE_CONFIG_CONTENT` so it can use
bash, edit/write and file tools, `git clone` with the credential helper, local
`.secrets`/`.env` reads, and sudo inside the container directly for setup, recon,
and quick work, while still delegating scoped implementation and verification to
the workers. The container remains the boundary: no host Docker socket or SSH
keys are mounted, never print or commit secrets, and host/prod privileged
changes still go through the Forge approval tools. See
[global config](docs/harness/global-config.md).

## Forge workspace layout

Forge agent workspaces mount the harness and repos side by side:

- **Harness (fallback):** `/workspace/application-workbench` (this repo). It
  still hosts the Workbench fallback `AGENTS.md`, skills, agents, commands, and
  docs; the canonical copy is `config/opencode/`.
- **Siblings:** `/workspace/<repo>` (for example `/workspace/home-monitoring`,
  `/workspace/Graph`, `/workspace/graph-consumer`). Each is an independent Git
  checkout.
- **Fallback links:** `.repos/<owner>/<repo>` symlinks point at the siblings, so
  Workbench-relative paths and `.repos` docs keep working.
- **Secrets:** bootstrap files live in the harness at
  `/workspace/application-workbench/.secrets` (the Access service token and the
  Forge agent token). Everything else comes from the Forge. Do not copy
  `.secrets` into a sibling repo.
- **Shared repo cache:** the agent host keeps bare mirrors under
  `AGENT_REPO_CACHE` (`/srv/agents/_cache`; the old hosted-dev
  `/srv/agents-dev/_cache` is retired and pending cleanup) and clones workspaces
  with `--reference`. Each workspace keeps its own clone and pushes to GitHub,
  never the mirror. Never prune a mirror while a workspace references it.

In a Workbench checkout, use `.repos/<owner>/<repo>` as the fallback for the
same paths. Do not create a second checkout when a sibling or `.repos` link
already exists. Base and sibling checkouts are the shared scratchpad: never
switch branches, commit, push, or pull in them. Remote git work uses a
`scripts/worktree` clone under `worktrees/`; see
[Base worktree and PR worktrees](docs/harness/git-workflow.md#base-worktree-and-pr-worktrees).

## Backlog

The Forge backlog is the primary task list for work in this workspace. Load
`forge-backlog` before creating, updating, or triaging items through the forge
MCP tools (`forge_backlog_*`). Use `todowrite` only for the current session's
steps; keep durable work in Forge. Agents close items by setting status to
`done`; the MCP tools do not expose deletes. A backlog write that returns 403
means the agent token lacks `write:backlog`; report it to the owner instead of
retrying. The primary agent token carries `write:backlog`; secrets and graph
stay read-only, while model writes require the opt-in `write:models` scope.
Use the `backlog-steward` subagent for focused backlog maintenance without
app-source edits. Track projects as Forge tasks
(description + to-dos), not as `projects/` README files in the repo.

## Cross-session context

Use the `session-ledger` skill and the `forge_ledger_*` MCP tools before
starting work and at task end. Query active sessions/tasks for the repo, then
write the session (`forge_ledger_session_write`, real session id) and the task
(`forge_ledger_task_write`, with the repo and backlogTaskId); a session record
without a task is not discoverable. At the end write a concise
`forge_ledger_task_summary` and set statuses. Do not run app commands (dev
servers, builds, tests) in another session's branch or dirty checkout; use your
own task workspace (`scripts/task-workspace create`) or coordinate first. The
ledger lives in Forge Graph and stores summaries, branches, PRs, and artifacts,
never transcripts or secrets. See
[session→task ledger](docs/harness/session-task-ledger.md).

## Harness decisions

When the owner states a durable architecture, process, convention, or tooling
decision, asks to improve or fix the harness, or asks for a retro, load
`harness-evolution`. Start by reviewing recent sessions with
`scripts/opencode-sessions` (see the
[harness evolution workflow](docs/harness/harness-evolution.md)), then capture
the rule in the right skill, agent, command, or doc. Keep one canonical home per
rule and link it here or from the relevant guide. Don't rely on session memory
or repeat the rule in multiple places.

Use the [request-to-outcome loop](docs/harness/agent-quality.md) for feature work and `/harness-retro` after a correction. The owner grants standing approval **only for scoped, reversible static UI releases** under the [UI release contract](docs/apps/ui-release.md) after verification. Ask before publishing mixed, backend, or unreviewed changes, or changes to data, schema, auth, secrets, infrastructure or destructive behavior. This supersedes per-release approval only for that narrow path; never commit or push without direction. Use the [Git workflow](docs/harness/git-workflow.md) for branch naming, the push token, the credential helper, and the `scripts/git-push` wrapper; never push `main`/`master`/`prod` or force-push. The base worktree is the shared scratchpad; remote git work runs in a `scripts/worktree` clone under `worktrees/` — never switch or commit in the base checkout. Execute project plans continuously across milestones; a milestone boundary is not an approval gate. Pause only for a real blocker, an ambiguous decision, a destructive or irreversible action, or a commit/push/deploy/prod write; see the `project-plan` skill. When a real approval gate remains (for example a mixed/backend promote to prod, a rollback, or create a prod secret), ask with the `question` tool using concrete options such as `Promote to prod` / `Stop here`; release promote/rollback, host restarts, and read-only prod browser opens are confirmed via the `question` tool and executed with the request id: `ui-deployer` calls `forge_release_approve`/`forge_release_reject` and `forge_host_approve`/`forge_host_reject`; `ui-verifier` calls `forge_browser_prod_approve`/`forge_browser_prod_reject` (Forge UI approve is the manual fallback only). Prod secrets remain Forge UI approvals. No self-approval without standing static-UI approval or owner `question`-tool confirmation. Do not end a turn with a prose "need your approval" checklist, and do not gate steps the owner's request already covers. Forge-first capability and Workbench fallback rules are in the [Forge agent parity model](docs/harness/forge-agent-parity.md). Session and task topology is in the [session and task architecture](docs/harness/session-task-architecture.md): no fixed repo as the chat base, and the task is the unit of work with one branch per repo.

**Agent autonomy:** the owner accepted tiered autonomy on 2026-12-24: Tier 1
default workspaces for reversible work, Tier 2 a contained operator profile, and
Tier 3 owner-only. Prerequisite and milestone gates still apply; see the
[agent autonomy policy](docs/harness/agent-autonomy.md) for the canonical rules
and current status.

## Dispatch efficiency

Delegation of scoped implementation and verification is mandatory. In Workbench
the read-only `dispatcher` delegates all edits and shell to scoped workers; in
Forge workspaces the dispatcher has a Forge-only full-access override for
setup/recon/quick work but still delegates scoped work to the five workers. The
canonical efficiency rules live in
[dispatch efficiency](docs/harness/agent-quality.md); in short:

- One `feature-implementer` per repo or shared contract; batch verification and
  backlog updates instead of one worker per step.
- Require bounded worker reports (≤40 lines plus file paths and IDs); write large
  evidence inside the repo's gitignored `temp/` directory (e.g. `temp/<name>.txt`)
  and cite the repo-relative path.
- Check current status before a release/host/browser request and never
  resubmit an identical one; reconcile on fingerprint/409 drift.
- Do not poll CI in a session; use `scripts/wait-checks` or report the run as
  queued.
- **Start the local dev stack as one step.** No recon, no ledger/session-id
  discovery, no recon subagents; see Home Monitoring development. In a read-only
  dispatcher, delegate one `feature-implementer` to run `scripts/local-dev
  start`; in Forge (full access) run it directly; return the printed URLs.
- Use full 36-character task UUIDs, keep descriptions ≤5000 characters, and never
  echo secrets; the `tool.execute.after` redaction plugin is a backstop, not
  permission.
- Subagent denials appear as `[BLOCKED: ...]` markers (denial-report plugin);
  treat them as a permission gap, not a silent failure.

## Workflows

The dispatcher routes multi-phase processes through the workflow index
[`workflows/INDEX.md`](./workflows/INDEX.md) (in a Forge workspace:
`~/.config/opencode/workflows/INDEX.md`). Read the index before routing a
request; if a row matches, follow that workflow. Workflows own roles, gates,
and stop conditions and link to skills, commands, and docs instead of restating
them.

## Permission policy

Routine permission `ask` rules are not used in Workbench: agents get `allow`
for commands they need and hard `deny` rules for secrets, SSH keys, and
`.env`/`.pem` files. The only permission ask is the destructive
`ui-release rollback` gate. Release promote/rollback, host restarts, and
read-only prod browser opens are confirmed with the `question` tool and executed
with the request id: `ui-deployer` calls
`forge_release_approve`/`forge_release_reject` and
`forge_host_approve`/`forge_host_reject`; `ui-verifier` calls
`forge_browser_prod_approve`/`forge_browser_prod_reject` (Forge UI approve is
the manual fallback only). Prod secrets remain Forge UI approval gates. No
self-approval without standing static-UI approval or owner `question`-tool
confirmation. Do not reintroduce `ask` rules for `sudo`, git, `rm`, Docker, or
`.env` reads.

## Host provisioning

Use the `host-provisioning` skill when installing or re-imaging a home-lab host.
Provisioning is a physical, owner-attended workflow: the agent can prepare the
USB-carried bootstrap script and runbook, but cannot install the OS, move the
USB, or run the console bootstrap. After a host is online, verify it through
`forge_host_inventory`, `forge_host_status`, and `forge_host_logs`; request a
restart with `forge_host_restart_request`, confirm with the owner via the
`question` tool, and execute with `forge_host_approve`/`forge_host_reject`
(Forge UI approve is the manual fallback only). Scripts and runbooks
live under `projects/` in the harness.

## Home Monitoring development

Use Forge capabilities first; the Workbench is the fallback. Hosted dev is
retired; the local dev stack is the only dev and verification path.

**Start the local dev stack:** run `scripts/local-dev start` from the harness
root (or `node scripts/offline-start.mjs` / `npm run offline:start` in the Home
Monitoring checkout). It starts Docker if needed, launches the stack detached,
waits for `/api/status` + web health, prints the URLs, and returns; it is
idempotent. NEVER run foreground `npm run offline`, `npm run offline:seed`,
`npm run dev`, `npm run build && npm start`, or `npm start` directly in a tool
call — they run in the foreground and block until stopped; `npm run offline`
stays the terminal-only foreground command. Stop with `scripts/local-dev stop`
(`npm run offline:stop`); check with `scripts/local-dev status` (`npm run
offline:status`). "Start the local dev stack" is one step: no recon, no
ledger/session-id discovery, no recon subagents. In a read-only dispatcher,
delegate one `feature-implementer` to run the command; in Forge (full access)
run it directly; return the printed URLs.

- **Local dev stack:** the offline stack runs local `neo4j:5.26.33` on
  `bolt://127.0.0.1:17687` (browser `http://127.0.0.1:17474`), seeded demo
  projects/tags/tasks (`seed: 'offline-demo'`), `BACKLOG_STORE=neo4j`, auth, and
  mocks (local password `forge-offline-dev`; commands `offline:seed`/
  `offline:down`/`offline:reset`/`offline:logs`; Docker required). `npm run dev`
  is the SQLite fallback (empty DB, auth off; terminal-only foreground);
  `npm run build && npm start` serves a built app at `http://127.0.0.1:3001`
  (terminal-only foreground); `npm run test:ui` runs the browser fixtures
  (Chrome required; no services or credentials); the pinned local browser CLI is
  `npm run browser -- -s=<session> open "<ACTUAL_APP_URL>" --browser=chrome`
  against the owner's already-running app (read-only, nonpersisting; never
  start/stop the app or provision DBs; close only your session). Local stack
  scope is Neo4j + seeded demo + auth + app; optional service mocks (Release/Host
  Ops/Browser/Agents/GitHub) are not on `main` yet (branch
  `agent/64a79b55/offline-mock-stack` unmerged). State which mode is running
  (store, auth, data) when reporting.
- **Build and release gate:** `release:build` (or `forge_release_build`) clones
  the requested revision, runs `npm ci`, builds, runs `npm run test:ui`, and
  records the manifest's `test:ui` gate. Inspect with `forge_release_status` and
  `forge_release_list`.
- **Promote and roll back:** mixed, backend, auth, secret, schema,
  infrastructure, or destructive changes require owner approval before
  promotion, confirmed with the `question` tool (`Promote to prod` / `Stop
  here`, or rollback equivalents); standing approval covers scoped, reversible
  static UI releases after verification. Submit
  `forge_release_promote_request` or `forge_release_rollback_request`; after
  approval, `ui-deployer` executes the pending request with
  `forge_release_approve` (or calls `forge_release_reject` on `Stop here`)
  using the request id. The Forge UI approve button is the manual fallback
  only. `release:promote` requires the manifest's `test:ui` gate (no dev
  evidence or deploy-dev step) and never writes prod directly.
- **UI evidence:** verify locally with the local dev stack (`scripts/local-dev
  start` / `scripts/local-dev status`, `npm run test:ui`, and the pinned
  `npm run browser --` CLI).
  Prod browser verification stays read-only and approval-gated via
  `forge_browser_prod_open_request`: confirm the open with the owner via the
  `question` tool, then `ui-verifier` calls `forge_browser_prod_approve` (or
  `forge_browser_prod_reject` on `Stop here`) with the request id; Forge UI
  approve is the manual fallback only (screenshot/text/close; never click/fill;
  no interactive login). Never use the owner's prod credentials or
  `forge_secrets_get`.
- **Host state:** `forge_host_inventory`, `forge_host_status`,
  `forge_host_logs`; restarts go through `forge_host_restart_request`, then
  owner confirmation via the `question` tool and `ui-deployer` execution with
  `forge_host_approve` (or `forge_host_reject` on `Stop here`); Forge UI approve
  is the manual fallback only.
- **Host-ops:** the capability service runs as the dedicated `forge-hostops`
  user, not `forge`. It manages `app-host` locally and `agent-host` through a
  forced-command SSH wrapper. `agent-host` restart is limited to
  `agent-host.service`; never restart `docker.service` (stops all workspaces) or
  `ssh.service`/`sshd.service` (lockout). Provisioning is owner-attended; see the
  [host-ops guide](./projects/home-monitoring/host-ops/README.md).
- **Backlog:** `forge_backlog_*`.

Hosted dev is retired; there is no dev deployment, dev lifecycle tooling, or dev
evidence gate. Promote a built, pinned artifact whose manifest records a passing
`test:ui` gate; never sync the working tree directly to prod. Use the local dev
stack for development and verification. Use prod read-only only for release
verification; never write prod data. See the
[release and promotion contract](./docs/apps/home-monitoring-release.md) and the
[dev environment plan](./projects/home-monitoring/dev-environment/README.md).

**Workbench fallback:** when the Forge tools are unavailable, use
`mise run release:build`/`release:promote`/`release:rollback`,
local `scripts/local-dev start`/`stop`/`status` (or `npm run offline:start`/
`offline:stop`/`offline:status`), `npm run test:ui`, `npm run browser --`,
and `scripts/ui-release` from the checkout under the same
[release](./docs/apps/home-monitoring-release.md) and
[UI release](./docs/apps/ui-release.md) contracts. Codespaces is retired in
favor of Forge agent workspaces.

## Context

This workspace is for the owner's personal homelab. These apps are private,
single-user, and run on home hardware over a home network. There are no
external users, customers, SLAs, or multi-tenant concerns; "prod" and "dev"
mean the owner's own instances.

The Graph Neo4j database is the intended single store for every piece of
application data and the source the app serves that data from. Backlog data is
already there; data-model graphs and other model metadata are being migrated off
SQLite and model JSON. Treat the SQLite/model JSON split as
transitional, and target Neo4j for new durable app data. New writes follow the
[Graph ingestion conventions](./docs/integration/graph-ingestion-conventions.md).
When you add or change a durable data label, property, relationship, constraint,
or index, update the saved Graph data model(s) and the ingestion registry in the
same task and run `scripts/graph-model-drift`; do not defer modeling to a cleanup
task.
The Forge is the intended all-in-one agent environment; the Workbench becomes
optional. Privileged work moves to capability-scoped tools. Project tracking is
in the Forge backlog (task `e396be25-bc6a-4863-a021-e40e16002bc6`), not repo
plan files.
Deployed services expose a private `/status` endpoint and are discovered into
Graph by Forge; see the
[service registry contract](./docs/integration/service-registry.md).

The Forge is the primary secret store. Secrets, including host login/sudo
passwords, deploy keys, and the Cloudflare/GitHub tokens, live in the Forge;
agents and scripts fetch them from Forge (MCP `forge_secrets_*` or the CLI), not
from local files. Only the Cloudflare Access service token and the Forge agent
token stay local as bootstrap credentials. See the
[secrets contract](./docs/apps/home-monitoring-secrets.md).

Minimize owner manual work: do setup, power, and maintenance actions directly
instead of handing the owner commands. Ask only for physical actions, approvals,
or credentials the agent does not have.

| GitHub repo | Forge workspace path | Workbench fallback | Guidance to load |
| --- | --- | --- | --- |
| `trentluce-personal/home-monitoring` | `/workspace/home-monitoring` | `.repos/trentluce-personal/home-monitoring` | [Home Monitoring guide](./docs/apps/home-monitoring.md); load `home-monitoring-feature` for feature implementation or verification |
| `trentluce-personal/Graph` | `/workspace/Graph` | `.repos/trentluce-personal/Graph` | [Graph guide](./docs/apps/graph.md) |
| `trentluce-personal/graph-consumer` | `/workspace/graph-consumer` | `.repos/trentluce-personal/graph-consumer` | [Graph Consumer guide](./docs/apps/graph-consumer.md) |

- **UI building:** before building or changing any UI component, interaction,
  animation, motion, hover/press feedback, loading/progress, or state feedback,
  load `ui-interactions` and consult
  `references/awesome-ui-interactions/CATALOG.md`; the app's design guide,
  shared tokens, and existing components stay authoritative on conflict. See
  [ui-interactions](./skills/ui-interactions/SKILL.md). For preset themes,
  components, or motion recipes, load `ui-design-system`; the Warm Steel kit's
  canonical home is `docs/design/warm-steel/README.md`.
- For frontend appearance or interaction work in a running app, load
  `playwright-frontend-review`; it owns the browser review loop, while the
  target app guide owns its URL and safety rules.
- For a single-app task, load only that app's guidance. For a cross-app task,
  use both app guides and the [integration guide](./docs/integration/home-monitoring-graph.md).
- Use GitHub MCP for remote lookups; don't clone solely to read issues, PRs,
  or CI results. In a Forge workspace, reuse the sibling `/workspace/<repo>`. In
  Workbench, reuse `.repos/<owner>/<repo>` or an existing path the user has
  provided; if neither exists, use `gh repo clone <owner/repo>
  .repos/<owner>/<repo>` for only the needed repo (create the destination's
  parent first). In Workbench the read-only dispatcher delegates the clone to a
  worker; in a Forge workspace the dispatcher may clone directly. Report
  authentication errors; don't pull or switch branches in an existing checkout,
  and never switch the base checkout off its branch. For remote git work use
  `scripts/worktree`
  ([Base worktree and PR worktrees](docs/harness/git-workflow.md#base-worktree-and-pr-worktrees)).
- Forge workspaces expose repos at `/workspace/<repo>` and as
  `.repos/<owner>/<repo>` symlinks. Workbench ignores `.repos` in Git, so a
  search from the workspace root may skip it. Scope searches to the chosen
  checkout, or use `git -C <checkout> grep` for tracked files.
- Read the target's source and repository documentation for current behavior,
  but use this harness's OpenCode agents, commands, and skills rather than
  invoking a checkout's legacy harness. Run app commands from the target
  checkout (`/workspace/<repo>` or the Workbench fallback) and review
  `git -C <checkout> status` and `git -C <checkout> diff` separately.
- When testing across apps, record which revisions and environments are under
  test. Local changes are not present in a deployed app until that revision is
  deployed. Use the local dev stack for development and verification and do not
  deploy or write to deployed environments without explicit approval.
