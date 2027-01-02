import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createLedgerApi } from './ledger.ts';

const apiBase = (process.env.FORGE_API_URL ?? 'http://127.0.0.1:3001').replace(/\/+$/, '');
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? '3002');

function parseBasePath(value: string | undefined): string {
  if (!value) return '';
  if (!value.startsWith('/') || value.endsWith('/') || value.includes('?') || value.includes('#')) {
    throw new Error(`Invalid MCP_BASE_PATH: ${JSON.stringify(value)}. Use an empty value or a path like "/mcp".`);
  }
  return value;
}

const basePath = parseBasePath(process.env.MCP_BASE_PATH);

type Environment = { id: string; name: string };
type Secret = { id: string; key: string };

const tagColorSchema = z.enum(['slate', 'blue', 'teal', 'gold', 'purple', 'red']);
const prioritySchema = z.enum(['low', 'medium', 'high']);
const statusSchema = z.enum(['backlog', 'in_progress', 'done']);
const taskId = z.string()
  .regex(/^[0-9a-f-]{8,36}$/i, 'Task id must be a full UUID or an 8+ character hex/dash prefix.')
  .describe('Full 36-character task UUID or unique 8+ character prefix.');
const todoSchema = z.object({
  id: z.string().describe('UUIDv4 for the to-do'),
  text: z.string().describe('To-do text'),
  done: z.boolean().describe('Whether the to-do is complete'),
});
const taskFields = {
  projectId: z.string().describe('Project UUID'),
  title: z.string().describe('Task title'),
  description: z.string().max(5000, "Description must be at most 5000 characters.").optional().describe('Task description'),
  priority: prioritySchema.optional().describe('Task priority'),
  status: statusSchema.optional().describe('Task status'),
  dueDate: z.string().nullable().optional().describe('Due date as YYYY-MM-DD or null'),
  dueTime: z.string().nullable().optional().describe('Due time as HH:mm or null'),
  tagIds: z.array(z.string()).optional().describe('Tag UUIDs'),
  blockedBy: z.array(z.string()).optional().describe('Task UUIDs that must be done first'),
  todos: z.array(todoSchema).optional().describe('Ordered to-do items'),
};
const taskPatchFields = {
  ...taskFields,
  projectId: z.string().optional().describe('Project UUID'),
  title: z.string().optional().describe('Task title'),
};
const ledgerSessionStatusSchema = z.enum(['active', 'idle', 'completed', 'abandoned']);
const ledgerTaskStatusSchema = z.enum(['active', 'blocked', 'completed', 'abandoned']);
const ledgerFilterFields = {
  repo: z.string().optional().describe('Repository full name (owner/repository)'),
  backlogTaskId: z.string().optional().describe('Backlog task UUID or 8+ character prefix'),
  sessionId: z.string().optional().describe('Session id'),
  workspaceId: z.string().optional().describe('Agent workspace id'),
  limit: z.number().int().min(1).max(200).optional().describe('Maximum records (1-200)'),
};
const ledgerRepoSchema = z.object({
  fullName: z.string().describe('Repository full name (owner/repository)'),
  branch: z.string().optional().describe('Branch or ref, when useful'),
});
const ledgerBranchSchema = z.object({
  repo: z.string().describe('Repository full name (owner/repository)'),
  name: z.string().describe('Branch name'),
});
const ledgerPullRequestSchema = z.object({
  repo: z.string().describe('Repository full name (owner/repository)'),
  number: z.number().int().min(1).describe('Pull request number'),
  url: z.string().optional().describe('Pull request URL'),
  state: z.enum(['open', 'closed', 'merged', 'draft']).optional().describe('Pull request state'),
  title: z.string().optional().describe('Pull request title'),
});
const ledgerArtifactSchema = z.object({
  kind: z.string().describe('Artifact kind, for example release, screenshot, log, or doc'),
  ref: z.string().describe('Stable artifact reference, path, id, or URL'),
  label: z.string().optional().describe('Short human-readable label'),
  url: z.string().optional().describe('Artifact URL'),
});
const ledgerTaskFields = {
  id: z.string().optional().describe('Existing ledger task id; omit to create or update by session and slug'),
  sessionId: z.string().describe('Session id that owns this task'),
  slug: z.string().optional().describe('Stable short task slug; derived from the title when omitted'),
  title: z.string().describe('Task title'),
  status: ledgerTaskStatusSchema.optional().describe('Task status'),
  summary: z.string().optional().describe('Concise task summary, not a transcript'),
  backlogTaskId: z.string().nullable().optional().describe('Linked backlog task UUID or 8+ character prefix'),
  workspaceId: z.string().nullable().optional().describe('Linked agent workspace id'),
  blockers: z.array(z.string()).optional().describe('Current blockers, one short line each'),
  repos: z.array(ledgerRepoSchema).optional().describe('Repositories this task touches'),
  branches: z.array(ledgerBranchSchema).optional().describe('Branches created for this task'),
  pullRequests: z.array(ledgerPullRequestSchema).optional().describe('Pull requests opened for this task'),
  artifacts: z.array(ledgerArtifactSchema).optional().describe('Artifact references, not artifact contents'),
};

function text(value: string) {
  return { content: [{ type: 'text' as const, text: value }] };
}

function image(data: string, mimeType: string) {
  return { type: 'image' as const, data, mimeType };
}

function failure(error: unknown) {
  return {
    content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
    isError: true,
  };
}

async function call(token: string, path: string, method = 'GET', payload?: unknown): Promise<Response> {
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Forge API ${response.status}: ${body.slice(0, 300)}`);
  }
  return response;
}

async function readJson(token: string, path: string): Promise<unknown> {
  return (await call(token, path)).json();
}

async function writeJson(token: string, method: 'POST' | 'PATCH' | 'PUT', path: string, payload: unknown): Promise<unknown> {
  return (await call(token, path, method, payload)).json();
}

async function environments(token: string): Promise<Environment[]> {
  const body = await readJson(token, '/api/agent/secrets/environments') as { environments?: Environment[] };
  return body.environments ?? [];
}

async function findEnvironment(token: string, name: string): Promise<Environment> {
  const list = await environments(token);
  const found = list.find(item => item.id === name)
    ?? list.find(item => item.name === name)
    ?? list.find(item => item.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new Error(`Environment not found: ${name}. Available: ${list.map(item => item.name).join(', ') || 'none'}`);
  return found;
}

async function findSecret(token: string, environment: Environment, key: string): Promise<Secret> {
  const body = await readJson(token, `/api/agent/secrets/environments/${environment.id}/secrets`) as { secrets?: Secret[] };
  const found = (body.secrets ?? []).find(item => item.key.toLowerCase() === key.toLowerCase());
  if (!found) throw new Error(`Secret not found: ${key} in ${environment.name}`);
  return found;
}

export function createMcpServer(token: string): McpServer {
  const server = new McpServer({ name: 'forge', version: '0.1.0' });

  server.registerTool('secrets_list_environments', {
    description: 'List secret environments visible to the app token.',
  }, async () => {
    try {
      return text(JSON.stringify(await environments(token), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('secrets_list', {
    description: 'List secret keys and descriptions in an environment.',
    inputSchema: { environment: z.string().describe('Environment name or id') },
  }, async ({ environment }) => {
    try {
      const target = await findEnvironment(token, environment);
      return text(JSON.stringify(await readJson(token, `/api/agent/secrets/environments/${target.id}/secrets`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('secrets_get', {
    description: 'Read one secret value from an environment.',
    inputSchema: {
      environment: z.string().describe('Environment name or id'),
      key: z.string().describe('Secret key'),
    },
  }, async ({ environment, key }) => {
    try {
      const target = await findEnvironment(token, environment);
      const secret = await findSecret(token, target, key);
      const revealed = await readJson(token, `/api/agent/secrets/${secret.id}/reveal`) as { secret: { value: string } };
      return text(revealed.secret.value);
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('secrets_env', {
    description: 'Read an environment as a dotenv file.',
    inputSchema: { environment: z.string().describe('Environment name or id') },
  }, async ({ environment }) => {
    try {
      const target = await findEnvironment(token, environment);
      return text(await (await call(token, `/api/agent/secrets/environments/${target.id}/env`)).text());
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_projects', {
    description: 'List backlog projects.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/backlog/projects'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_tasks', {
    description: 'List backlog tasks.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/backlog/tasks'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_tags', {
    description: 'List backlog tags.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/backlog/tags'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_projects_create', {
    description: 'Create a backlog project.',
    inputSchema: { name: z.string().describe('Project name') },
  }, async ({ name }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/backlog/projects', { name }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_projects_update', {
    description: 'Rename a backlog project.',
    inputSchema: { id: z.string().describe('Project UUID'), name: z.string().describe('New project name') },
  }, async ({ id, name }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'PATCH', `/api/agent/backlog/projects/${encodeURIComponent(id)}`, { name }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_tags_create', {
    description: 'Create a backlog tag.',
    inputSchema: { name: z.string().describe('Tag name'), color: tagColorSchema.describe('Tag color') },
  }, async ({ name, color }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/backlog/tags', { name, color }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_tags_update', {
    description: 'Update a backlog tag.',
    inputSchema: {
      id: z.string().describe('Tag UUID'),
      name: z.string().optional().describe('New tag name'),
      color: tagColorSchema.optional().describe('New tag color'),
    },
  }, async ({ id, name, color }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'PATCH', `/api/agent/backlog/tags/${encodeURIComponent(id)}`, { name, color }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_tasks_get', {
    description: 'Read one backlog task.',
    inputSchema: { id: taskId },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await readJson(token, `/api/agent/backlog/tasks/${encodeURIComponent(id)}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_tasks_create', {
    description: 'Create a backlog task. To close work, update status to done instead of deleting.',
    inputSchema: taskFields,
  }, async (args) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/backlog/tasks', args), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_tasks_update', {
    description: 'Update a backlog task. To close work, set status to done instead of deleting.',
    inputSchema: { id: taskId, ...taskPatchFields },
  }, async ({ id, ...patch }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'PATCH', `/api/agent/backlog/tasks/${encodeURIComponent(id)}`, patch), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  const ledger = createLedgerApi({
    readJson: path => readJson(token, path),
    writeJson: (method, path, payload) => writeJson(token, method, path, payload),
  });

  server.registerTool('ledger_sessions_list', {
    description: 'List session ledger sessions, optionally filtered by status, repository, backlog task, or workspace. Query this before starting work so you can find in-flight sessions and tasks.',
    inputSchema: { status: ledgerSessionStatusSchema.optional().describe('Session status'), ...ledgerFilterFields },
  }, async (args) => {
    try {
      return text(JSON.stringify(await ledger.listSessions(args), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('ledger_sessions_get', {
    description: 'Read one session ledger session with its tasks, summaries, blockers, and artifacts.',
    inputSchema: { id: z.string().describe('Session id') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await ledger.getSession(id), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('ledger_session_write', {
    description: 'Create or update a session ledger record. Store a concise summary and references, not a transcript or secrets.',
    inputSchema: {
      id: z.string().describe('Session id'),
      title: z.string().optional().describe('Short session title'),
      status: ledgerSessionStatusSchema.optional().describe('Session status'),
      summary: z.string().optional().describe('Concise session summary, not a transcript'),
      workspaceId: z.string().nullable().optional().describe('Linked agent workspace id'),
      agent: z.string().optional().describe('Agent or model name'),
      startedAt: z.string().optional().describe('ISO start timestamp'),
      endedAt: z.string().optional().describe('ISO end timestamp'),
    },
  }, async (args) => {
    try {
      return text(JSON.stringify(await ledger.writeSession(args), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('ledger_tasks_list', {
    description: 'List session ledger tasks, optionally filtered by status, repository, backlog task, session, or workspace. Use this to find active work before starting.',
    inputSchema: { status: ledgerTaskStatusSchema.optional().describe('Task status'), ...ledgerFilterFields },
  }, async (args) => {
    try {
      return text(JSON.stringify(await ledger.listTasks(args), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('ledger_tasks_get', {
    description: 'Read one session ledger task with its summary, blockers, repositories, branches, pull requests, and artifacts.',
    inputSchema: { id: z.string().describe('Ledger task id or session:slug key') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await ledger.getTask(id), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('ledger_task_write', {
    description: 'Create or update a session ledger task. Store a concise summary, blockers, and artifact references; never store transcripts or secrets.',
    inputSchema: ledgerTaskFields,
  }, async (args) => {
    try {
      return text(JSON.stringify(await ledger.writeTask(args), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('ledger_task_summary', {
    description: 'Write a concise task summary at task end, with optional status and blockers. Summaries, not transcripts. Use full 36-character backlog task UUIDs in references.',
    inputSchema: {
      id: z.string().describe('Ledger task id or session:slug key'),
      summary: z.string().describe('Concise summary of outcome, verification, and handoff context'),
      status: ledgerTaskStatusSchema.optional().describe('Task status'),
      blockers: z.array(z.string()).optional().describe('Current blockers, one short line each'),
      sessionId: z.string().optional().describe('This chat; needed to end a task it is editing'),
    },
  }, async ({ id, summary, status, blockers, sessionId }) => {
    try {
      return text(JSON.stringify(await ledger.updateSummary(id, summary, {
        ...(status ? { status } : {}),
        ...(blockers ? { blockers } : {}),
        ...(sessionId ? { sessionId } : {}),
      }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  if (process.env.AGENT_CENTRAL_SESSIONS === '1') {
    const descriptions = {
      link: 'Link this chat to an existing ledger task, to read or discuss it.',
      claim: 'Start editing a task, or take it over when no live chat holds it. Do this before changing its code.',
      release: 'Stop editing a task so another chat can take it over.',
    } as const;
    for (const action of ['link', 'claim', 'release'] as const) {
      server.registerTool(`ledger_task_${action}`, {
        description: descriptions[action],
        inputSchema: {
          id: z.string().describe('Ledger task id or session:slug key'),
          sessionId: z.string().describe('This chat\'s session id'),
        },
      }, async ({ id, sessionId }) => {
        try {
          return text(JSON.stringify(await ledger.share(action, id, sessionId), null, 2));
        } catch (error) {
          return failure(error);
        }
      });
    }
  }

  server.registerTool('models_list', {
    description: 'List saved graph models.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/models'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('models_get', {
    description: 'Read one saved graph model.',
    inputSchema: { id: z.string().describe('Model id') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await readJson(token, `/api/agent/models/${encodeURIComponent(id)}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('models_create', {
    description: 'Create a saved graph model.',
    inputSchema: {
      name: z.string().describe('Model name'),
      model: z.record(z.string(), z.unknown()).describe('Model JSON'),
    },
  }, async ({ name, model }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/models', { name, model }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('models_save', {
    description: 'Save an existing saved graph model.',
    inputSchema: {
      id: z.string().describe('Model id'),
      expectedRevision: z.number().int().min(0).describe('Expected current model revision'),
      name: z.string().describe('Model name'),
      model: z.record(z.string(), z.unknown()).describe('Model JSON'),
    },
  }, async ({ id, expectedRevision, name, model }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'PUT', `/api/agent/models/${encodeURIComponent(id)}`, { expectedRevision, name, model }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('graph_monitor', {
    description: 'Read graph health and label counts.',
    inputSchema: { database: z.string().optional().describe('Optional database name') },
  }, async ({ database }) => {
    try {
      const query = database ? `?database=${encodeURIComponent(database)}` : '';
      return text(JSON.stringify(await readJson(token, `/api/agent/graph/monitor${query}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('release_list', {
    description: 'List release requests.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/releases'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('release_status', {
    description: 'Read one release request.',
    inputSchema: { id: z.string().describe('Release request id') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await readJson(token, `/api/agent/releases/${encodeURIComponent(id)}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('release_build', {
    description: 'Build a release artifact from a revision.',
    inputSchema: { revision: z.string().describe('Revision to build') },
  }, async ({ revision }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/releases/build', { revision }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('release_promote_request', {
    description: 'Request promotion of a release artifact to prod for human approval.',
    inputSchema: {
      artifactId: z.string().describe('Artifact id'),
      reason: z.string().optional().describe('Reason for promotion'),
    },
  }, async ({ artifactId, reason }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/releases/promote', { artifactId, reason }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('release_rollback_request', {
    description: 'Request a rollback to a backup for human approval.',
    inputSchema: {
      backup: z.string().describe('Backup identifier'),
      reason: z.string().optional().describe('Reason for rollback'),
    },
  }, async ({ backup, reason }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/releases/rollback', { backup, reason }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('release_approve', {
    description: 'Approve and execute a pending release promote/rollback request. Only call after owner confirmation via the OpenCode question tool (or standing static-UI approval for eligible release requests). The Forge UI approve button remains a manual fallback.',
    inputSchema: { id: z.string().describe('Release request id') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', `/api/agent/releases/${encodeURIComponent(id)}/approve`, undefined), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('release_reject', {
    description: 'Reject and decline a pending release request without executing it. Only call after owner confirmation via the OpenCode question tool. The Forge UI approve/reject buttons remain a manual fallback.',
    inputSchema: {
      id: z.string().describe('Release request id'),
      reason: z.string().optional().describe('Reason for rejection'),
    },
  }, async ({ id, reason }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', `/api/agent/releases/${encodeURIComponent(id)}/reject`, { reason }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('host_inventory', {
    description: 'List managed hosts and their units.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/hostops/inventory'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('host_status', {
    description: 'Read the status of one unit on a managed host.',
    inputSchema: {
      host: z.string().describe('Managed host name'),
      unit: z.string().describe('Unit name'),
    },
  }, async ({ host, unit }) => {
    try {
      const query = new URLSearchParams({ host, unit });
      return text(JSON.stringify(await readJson(token, `/api/agent/hostops/status?${query}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('host_logs', {
    description: 'Read recent logs for one unit on a managed host.',
    inputSchema: {
      host: z.string().describe('Managed host name'),
      unit: z.string().describe('Unit name'),
      lines: z.number().optional().describe('Number of log lines'),
      since: z.enum(['15m', '1h', '6h', '24h', '7d']).optional().describe('Log window'),
    },
  }, async ({ host, unit, lines, since }) => {
    try {
      const query = new URLSearchParams({ host, unit });
      if (lines !== undefined) query.set('lines', String(lines));
      if (since !== undefined) query.set('since', since);
      return text(JSON.stringify(await readJson(token, `/api/agent/hostops/logs?${query}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('host_requests', {
    description: 'List host operation requests.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/hostops'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('host_request', {
    description: 'Read one host operation request.',
    inputSchema: { id: z.string().describe('Host operation request id') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await readJson(token, `/api/agent/hostops/${encodeURIComponent(id)}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('host_restart_request', {
    description: 'Request a restart of one unit on a managed host.',
    inputSchema: {
      host: z.string().describe('Managed host name'),
      unit: z.string().describe('Unit name'),
      reason: z.string().optional().describe('Reason for restart'),
    },
  }, async ({ host, unit, reason }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/hostops/restart', { host, unit, reason }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('host_approve', {
    description: 'Approve and execute a pending host restart request. Only call after owner confirmation via the OpenCode question tool. The Forge UI approve button remains a manual fallback.',
    inputSchema: { id: z.string().describe('Host operation request id') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', `/api/agent/hostops/${encodeURIComponent(id)}/approve`, undefined), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('host_reject', {
    description: 'Reject and decline a pending host operation request without executing it. Only call after owner confirmation via the OpenCode question tool. The Forge UI approve/reject buttons remain a manual fallback.',
    inputSchema: {
      id: z.string().describe('Host operation request id'),
      reason: z.string().optional().describe('Reason for rejection'),
    },
  }, async ({ id, reason }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', `/api/agent/hostops/${encodeURIComponent(id)}/reject`, { reason }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_open', {
    description: 'Open a browser session against the prod target.',
    inputSchema: {
      target: z.enum(['prod']).describe('Target to open'),
      path: z.string().optional().describe('Path to open'),
      viewport: z.enum(['desktop', 'mobile']).optional().describe('Viewport preset'),
      colorScheme: z.enum(['light', 'dark']).optional().describe('Preferred color scheme'),
    },
  }, async ({ target, path, viewport, colorScheme }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/browser/open', { target, path, viewport, colorScheme }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_screenshot', {
    description: 'Capture a screenshot from a browser session.',
    inputSchema: {
      sessionId: z.string().describe('Browser session id'),
      fullPage: z.boolean().optional().describe('Capture the full page'),
      format: z.enum(['png', 'jpeg']).optional().describe('Image format'),
    },
  }, async ({ sessionId, fullPage, format }) => {
    try {
      const body = await writeJson(token, 'POST', '/api/agent/browser/screenshot', { sessionId, fullPage, format }) as {
        screenshot?: {
          mimeType?: string;
          data?: string;
          width?: unknown;
          height?: unknown;
          bytes?: unknown;
          sha256?: unknown;
        };
        page?: { url?: unknown; title?: unknown };
        metadata?: Record<string, unknown>;
        [key: string]: unknown;
      };
      const shot = body.screenshot;
      if (!shot?.data || !shot.mimeType) throw new Error('Browser screenshot response missing image data.');
      const source = { ...body, ...(body.metadata ?? {}), ...shot } as Record<string, unknown>;
      const page = (body.page ?? {}) as Record<string, unknown>;
      const metadata = {
        url: page.url ?? source.url,
        title: page.title ?? source.title,
        width: source.width,
        height: source.height,
        bytes: source.bytes,
        sha256: source.sha256,
      };
      return {
        content: [
          image(shot.data, shot.mimeType),
          { type: 'text' as const, text: JSON.stringify(metadata, null, 2) },
        ],
      };
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_click', {
    description: 'Click an element in a browser session.',
    inputSchema: {
      sessionId: z.string().describe('Browser session id'),
      selector: z.string().describe('CSS selector'),
      button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button'),
    },
  }, async ({ sessionId, selector, button }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/browser/click', { sessionId, selector, button }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_fill', {
    description: 'Fill an element in a browser session without echoing the value.',
    inputSchema: {
      sessionId: z.string().describe('Browser session id'),
      selector: z.string().describe('CSS selector'),
      value: z.string().describe('Value to fill'),
      submit: z.boolean().optional().describe('Submit after filling'),
    },
  }, async ({ sessionId, selector, value, submit }) => {
    try {
      const result = await writeJson(token, 'POST', '/api/agent/browser/fill', { sessionId, selector, value, submit });
      const body = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
      const metadata = Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'value'));
      return text(JSON.stringify({ ...metadata, valueLength: value.length }, null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_text', {
    description: 'Read text from a browser session.',
    inputSchema: {
      sessionId: z.string().describe('Browser session id'),
      selector: z.string().optional().describe('CSS selector'),
    },
  }, async ({ sessionId, selector }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/browser/text', { sessionId, selector }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_close', {
    description: 'Close a browser session.',
    inputSchema: {
      sessionId: z.string().describe('Browser session id'),
    },
  }, async ({ sessionId }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/browser/close', { sessionId }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_sessions', {
    description: 'List open browser sessions.',
    inputSchema: {},
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/browser/sessions'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_prod_open_request', {
    description: 'Request a read-only prod browser session. Nothing opens until the owner approves. After approval, use browser_screenshot, browser_text, or browser_close on the returned session id; never click or fill on prod.',
    inputSchema: {
      path: z.string().optional().describe('Path to open'),
      viewport: z.enum(['desktop', 'mobile']).optional().describe('Viewport preset'),
      colorScheme: z.enum(['light', 'dark']).optional().describe('Preferred color scheme'),
      reason: z.string().optional().describe('Reason for the prod read-only session'),
    },
  }, async ({ path, viewport, colorScheme, reason }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', '/api/agent/browser/prod/open', { path, viewport, colorScheme, reason }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_prod_requests', {
    description: 'List prod browser open requests. The prod target is read-only and requires owner approval.',
    inputSchema: {},
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/browser/prod'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_prod_request', {
    description: 'Read one prod browser open request. Nothing opens until the owner approves.',
    inputSchema: { id: z.string().describe('Prod browser request id') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await readJson(token, `/api/agent/browser/prod/${encodeURIComponent(id)}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_prod_approve', {
    description: 'Approve and execute a pending read-only prod browser open request. Only call after owner confirmation via the OpenCode question tool. The Forge UI approve button remains a manual fallback.',
    inputSchema: { id: z.string().describe('Prod browser request id') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', `/api/agent/browser/prod/${encodeURIComponent(id)}/approve`, undefined), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('browser_prod_reject', {
    description: 'Reject and decline a pending prod browser request without opening a session. Only call after owner confirmation via the OpenCode question tool. The Forge UI approve/reject buttons remain a manual fallback.',
    inputSchema: {
      id: z.string().describe('Prod browser request id'),
      reason: z.string().optional().describe('Reason for rejection'),
    },
  }, async ({ id, reason }) => {
    try {
      return text(JSON.stringify(await writeJson(token, 'POST', `/api/agent/browser/prod/${encodeURIComponent(id)}/reject`, { reason }), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  return server;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('Request body too large.'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

const httpServer = createHttpServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  if (basePath) {
    if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
      reply(response, 404, { error: 'Not found.' });
      return;
    }
    url.pathname = url.pathname.slice(basePath.length) || '/';
    request.url = `${url.pathname}${url.search}`;
  }
  if (url.pathname === '/health' || url.pathname === '/healthz' || url.pathname === '/status') {
    reply(response, 200, { ok: true, service: 'forge-mcp' });
    return;
  }
  if (url.pathname !== '/mcp') {
    reply(response, 404, { error: 'Not found.' });
    return;
  }
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }));
    return;
  }
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) {
    response.writeHead(401, { 'www-authenticate': 'Bearer', 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'Missing app token.' }));
    return;
  }
  const token = authorization.slice(7).trim();
  if (!token) {
    reply(response, 401, { error: 'Missing app token.' });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(request));
  } catch (error) {
    reply(response, 400, { jsonrpc: '2.0', error: { code: -32700, message: error instanceof Error ? error.message : 'Invalid JSON.' }, id: null });
    return;
  }
  const server = createMcpServer(token);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.on('close', () => {
    void transport.close().catch(() => {});
    void server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  } catch (error) {
    console.error(`MCP request failed: ${error instanceof Error ? error.message : String(error)}`);
    if (!response.headersSent) {
      reply(response, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    } else {
      response.end();
    }
  }
});

const entry = process.argv[1];
const isMain = entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url);

if (isMain) {
  httpServer.listen(port, host, () => {
    console.log(`Forge MCP listening at http://${host}:${port}${basePath}/mcp`);
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      httpServer.close(() => process.exit(0));
    });
  }
}
