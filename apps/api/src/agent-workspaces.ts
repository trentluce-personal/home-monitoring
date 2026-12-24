import type { AgentWorkspace, AgentWorkspacePatch, AgentWorkspaceRepo, AgentWorkspaceStore } from './backlog-store.ts';
import type {
  AgentHostClient,
  AgentHostOpencodeLog,
  AgentHostRefresh,
  AgentHostRepo,
  AgentHostTemplate,
  AgentHostWorkspace,
  ProviderAuth,
} from './agent-host.ts';
import { HttpError } from './validation.ts';
import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  cleanupTaskBranches,
  ensureTaskBranches,
  isProtectedBranch,
  taskBranchName,
  validateTaskId,
  validateTaskSlug,
  verifyTaskBranch,
  type TaskBranchCleanupResult,
} from './task-branches.ts';

export type AgentWorkspaceStatus = 'running' | 'stopped' | 'missing' | 'unknown';
export type AgentWorkspaceCleanupMode = 'merged' | 'abandon';

export interface AgentWorkspaceView extends AgentWorkspace {
  status: AgentWorkspaceStatus;
  url: string | null;
  template?: AgentHostTemplate;
}

export interface AgentWorkspaceRefreshResult {
  workspace: AgentWorkspaceView;
  refresh: AgentHostRefresh;
}

export interface AgentWorkspaceList {
  workspaces: AgentWorkspaceView[];
  agentHost: { ok: boolean; error: string | null };
}

export interface AgentWorkspaceCreateInput {
  name: string;
  description?: string;
  repo?: { fullName?: string; branch?: string } | null;
  repos?: Array<{ fullName?: string; branch?: string }>;
  harnessRepo?: string;
  taskId?: string;
  taskSlug?: string;
}

export interface AgentWorkspaceUpdateInput {
  name?: string;
  description?: string;
}

export type AgentWorkspaceLog = AgentHostOpencodeLog;

export interface AgentWorkspaceCleanupResult {
  id: string;
  taskId: string;
  taskSlug: string;
  mode: AgentWorkspaceCleanupMode;
  branches: TaskBranchCleanupResult[];
  cleanedAt: string;
}

export interface AgentWorkspaceService {
  list(): Promise<AgentWorkspaceList>;
  get(id: string): Promise<AgentWorkspaceView>;
  create(input: AgentWorkspaceCreateInput): Promise<AgentWorkspaceView>;
  update(id: string, input: AgentWorkspaceUpdateInput): Promise<AgentWorkspaceView>;
  remove(id: string): Promise<void>;
  cleanup(id: string, mode: AgentWorkspaceCleanupMode): Promise<AgentWorkspaceCleanupResult>;
  start(id: string): Promise<AgentWorkspaceView>;
  stop(id: string): Promise<AgentWorkspaceView>;
  open(id: string): Promise<AgentWorkspaceView>;
  refresh(id: string): Promise<AgentWorkspaceRefreshResult>;
  logs(id: string, lines: number): Promise<AgentWorkspaceLog>;
}

interface RepoSpec {
  fullName: string;
  branch: string;
  baseBranch?: string;
  name: string;
  folder: string;
}

function validateName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 80 || /\p{Cc}/u.test(name)) {
    throw new HttpError(400, 'Workspace name must be 1-80 characters without control characters.');
  }
  return name;
}

function validateDescription(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 500 || value.includes('\0')) {
    throw new HttpError(400, 'Description must be at most 500 characters.');
  }
  return value.trim();
}

const MAX_REPOS = 6;

function validateRepo(value: { fullName?: unknown; branch?: unknown }): RepoSpec {
  const fullName = typeof value.fullName === 'string' ? value.fullName.trim() : '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) throw new HttpError(400, 'Invalid repository.');
  const [owner, name] = fullName.split('/') as [string, string];
  if (owner === '.' || owner === '..' || name === '.' || name === '..') throw new HttpError(400, 'Invalid repository.');
  const branch = typeof value.branch === 'string' && value.branch.trim() ? value.branch.trim() : 'main';
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) throw new HttpError(400, 'Invalid branch.');
  return { fullName, branch, name, folder: `/workspace/${name}` };
}

function validateRepos(values: Array<{ fullName?: unknown; branch?: unknown }>): RepoSpec[] {
  if (values.length > MAX_REPOS) throw new HttpError(400, `At most ${MAX_REPOS} repositories are supported.`);
  const repos: RepoSpec[] = [];
  const fullNames = new Set<string>();
  const folders = new Set<string>();
  for (const value of values) {
    const repo = validateRepo(value);
    const fullName = repo.fullName.toLowerCase();
    if (fullNames.has(fullName)) throw new HttpError(400, 'Duplicate repository.');
    fullNames.add(fullName);
    const folder = repo.folder.toLowerCase();
    if (folders.has(folder)) throw new HttpError(400, 'Duplicate repository name.');
    folders.add(folder);
    repos.push(repo);
  }
  return repos;
}

function selectHarness(repos: RepoSpec[], requested: string | undefined, defaultRepo: string | null | undefined): RepoSpec | null {
  if (repos.length === 0) {
    if (requested) throw new HttpError(400, 'Harness repository requires at least one workspace repository.');
    return null;
  }
  if (requested) {
    const harness = repos.find(repo => repo.fullName.toLowerCase() === requested.trim().toLowerCase());
    if (!harness) throw new HttpError(400, 'Harness repository must be one of the workspace repositories.');
    return harness;
  }
  return repos.find(repo => repo.name === 'application-workbench' || repo.fullName === defaultRepo) ?? null;
}

function resolveTask(input: AgentWorkspaceCreateInput): { taskId: string; taskSlug: string; branch: string } | null {
  if (input.taskId === undefined && input.taskSlug === undefined) return null;
  if (input.taskId === undefined || input.taskSlug === undefined) {
    throw new HttpError(400, 'Task id and slug must be provided together.');
  }
  const taskId = validateTaskId(input.taskId);
  const taskSlug = validateTaskSlug(input.taskSlug);
  return { taskId, taskSlug, branch: taskBranchName(taskId, taskSlug) };
}

function withTaskBranches(repos: RepoSpec[], task: { branch: string } | null): RepoSpec[] {
  if (!task) return repos;
  return repos.map(repo => ({ ...repo, branch: task.branch, baseBranch: 'main' }));
}

function persistedRepos(repos: RepoSpec[]): AgentWorkspaceRepo[] {
  return repos.map(({ fullName, branch, folder }) => ({ fullName, branch, folder }));
}

function liveRepos(live: AgentHostWorkspace, fallback: AgentWorkspaceRepo[]): AgentWorkspaceRepo[] {
  if (Array.isArray(live.repos) && live.repos.length) {
    return live.repos.map((repo: AgentHostRepo) => {
      const name = repo.fullName.split('/')[1] ?? repo.fullName;
      return {
        fullName: repo.fullName,
        branch: repo.branch?.trim() || 'main',
        folder: repo.folder?.trim() || `/workspace/${name}`,
      };
    });
  }
  return fallback;
}

function liveHarness(live: AgentHostWorkspace, fallback: AgentWorkspaceRepo | null, repos: AgentWorkspaceRepo[]): AgentWorkspaceRepo | null {
  const harnessFullName = live.harnessRepoFullName?.trim();
  const fullName = harnessFullName || live.repoFullName || fallback?.fullName;
  if (!fullName) return null;
  const branch = harnessFullName === fullName && live.harnessRepoBranch
    ? live.harnessRepoBranch
    : live.repoFullName === fullName && live.repoBranch
      ? live.repoBranch
      : repos.find(repo => repo.fullName === fullName)?.branch ?? fallback?.branch ?? 'main';
  const folder = repos.find(repo => repo.fullName === fullName)?.folder
    ?? fallback?.folder
    ?? `/workspace/${fullName.split('/')[1] ?? fullName}`;
  return { fullName, branch, folder };
}

function view(record: AgentWorkspace, status: AgentWorkspaceStatus, template?: AgentHostTemplate): AgentWorkspaceView {
  return {
    ...record,
    status,
    url: status === 'running' ? `/preview/${record.id}/` : null,
    ...(template ? { template } : {}),
  };
}

function merge(record: AgentWorkspace, live: AgentHostWorkspace | null): AgentWorkspaceView {
  if (!live) return view(record, 'missing');
  const repos = liveRepos(live, record.repos);
  const harness = liveHarness(live, record.repos.find(repo => repo.fullName === record.harnessRepoFullName) ?? null, repos);
  return view({
    ...record,
    folder: live.folder,
    repoFullName: harness?.fullName ?? null,
    repoBranch: harness?.branch ?? null,
    repos,
    harnessRepoFullName: harness?.fullName ?? null,
    harnessRepoBranch: harness?.branch ?? null,
    opencodePort: live.opencodePort,
    previewPort: live.previewPort,
  }, live.status, live.template);
}

function unavailable(error: unknown): boolean {
  return error instanceof HttpError && (error.status === 503 || error.status === 504);
}

async function defaultAudit(entry: Record<string, unknown>): Promise<void> {
  const dir = process.env.FORGE_WORKSPACE_STATE_DIR
    || join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'forge');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'agent-workspace-cleanup.log'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

export function createAgentWorkspaceService(
  store: AgentWorkspaceStore | undefined,
  client: AgentHostClient,
  defaultRepo: string | null | undefined = 'trentluce-personal/application-workbench',
  secretProvider?: () => Promise<Record<string, string>>,
  tokenProvider?: () => Promise<string>,
  providerAuthProvider?: () => Promise<ProviderAuth | null>,
  audit: (entry: Record<string, unknown>) => Promise<void> | void = defaultAudit,
  githubFetch: typeof fetch = fetch,
  githubApiBase = 'https://api.github.com',
): AgentWorkspaceService {
  function requireStore(): AgentWorkspaceStore {
    if (!store) throw new HttpError(503, 'Agent workspaces require the Neo4j store.');
    return store;
  }

  return {
    async list() {
      const records = await requireStore().list();
      try {
        const live = await client.list();
        const byId = new Map(live.map(item => [item.id, item]));
        return {
          workspaces: records.map(record => merge(record, byId.get(record.id) ?? null)),
          agentHost: { ok: true, error: null },
        };
      } catch (error) {
        if (!unavailable(error)) throw error;
        return {
          workspaces: records.map(record => view(record, 'unknown')),
          agentHost: { ok: false, error: error instanceof Error ? error.message : 'The agent host is unavailable.' },
        };
      }
    },

    async get(id: string) {
      const record = await requireStore().get(id);
      try {
        return merge(record, await client.get(id));
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return view(record, 'missing');
        if (unavailable(error)) return view(record, 'unknown');
        throw error;
      }
    },

    async logs(id: string, lines: number) {
      await requireStore().get(id);
      return client.logs(id, lines);
    },

    async create(input: AgentWorkspaceCreateInput) {
      if (input.repos !== undefined && !Array.isArray(input.repos)) {
        throw new HttpError(400, 'Repositories must be an array.');
      }
      const multiRepo = input.repos !== undefined;
      const task = resolveTask(input);
      const requestedSpecs = multiRepo ? validateRepos(input.repos!)
        : input.repo === null ? []
        : input.repo ? [validateRepo(input.repo)]
        : task ? []
        : defaultRepo ? [validateRepo({ fullName: defaultRepo })]
        : [];
      const specs = withTaskBranches(requestedSpecs, task);
      if (task && specs.length === 0) throw new HttpError(400, 'A task workspace requires at least one repository.');
      if (task) {
        const existing = (await requireStore().list()).find(item => item.taskId === task.taskId && item.taskSlug === task.taskSlug);
        if (existing) {
          throw new HttpError(409, `Task ${task.taskId}/${task.taskSlug} already has a workspace.`);
        }
      }
      const harness = selectHarness(specs, input.harnessRepo, defaultRepo);
      const requested = input.name.trim();
      const base = validateName(requested || (task ? task.taskSlug : harness?.name ?? specs[0]?.name ?? 'workspace'));
      let name = base;
      if (!requested) {
        const taken = new Set((await requireStore().list()).map(item => item.name.toLowerCase()));
        for (let index = 2; taken.has(name.toLowerCase()); index += 1) name = `${base}-${index}`;
      }
      const description = validateDescription(input.description);
      const allSecrets = secretProvider ? await secretProvider() : {};
      const secrets = !task && specs.length === 0 && Object.prototype.hasOwnProperty.call(allSecrets, 'github-push-token')
        ? Object.fromEntries(Object.entries(allSecrets).filter(([name]) => name !== 'github-push-token'))
        : allSecrets;
      let gitToken: string | undefined;
      if (specs.length && tokenProvider) {
        gitToken = (await tokenProvider().catch(() => '')).trim();
        if (!gitToken) throw new HttpError(409, 'GitHub is not connected. Connect GitHub to create an agent with a repository.');
      }
      if (task) {
        if (!gitToken) throw new HttpError(409, 'GitHub is not connected. Connect GitHub to create a task workspace.');
        await ensureTaskBranches({
          taskId: task.taskId,
          slug: task.taskSlug,
          repos: specs.map(({ fullName, branch }) => ({ fullName, branch })),
          baseBranch: 'main',
          token: gitToken,
          fetchImpl: githubFetch,
          apiBase: githubApiBase,
        });
      }
      const providerAuth = providerAuthProvider ? await providerAuthProvider() : null;
      const live = await client.create({
        name,
        ...(multiRepo ? {
          repos: specs.map(({ fullName, branch, baseBranch }) => ({
            fullName,
            branch,
            ...(baseBranch ? { baseBranch } : {}),
          })),
          ...(harness ? { harnessRepo: harness.fullName } : {}),
          ...(harness ? { repo: { fullName: harness.fullName, branch: harness.branch, ...(harness.baseBranch ? { baseBranch: harness.baseBranch } : {}) } } : {}),
        } : specs[0] ? { repo: { fullName: specs[0].fullName, branch: specs[0].branch, ...(specs[0].baseBranch ? { baseBranch: specs[0].baseBranch } : {}) } } : {}),
        ...(task ? { taskId: task.taskId, taskSlug: task.taskSlug } : {}),
        ...(Object.keys(secrets).length ? { secrets } : {}),
        ...(gitToken ? { gitToken } : {}),
        ...(providerAuth ? { providerAuth } : {}),
      });
      try {
        const fallback = persistedRepos(specs);
        const repos = liveRepos(live, fallback);
        const persistedHarness = liveHarness(
          live,
          harness ? { fullName: harness.fullName, branch: harness.branch, folder: harness.folder } : null,
          repos,
        );
        const record = await requireStore().create({
          id: live.id,
          name,
          description,
          containerName: live.containerName,
          folder: live.folder,
          repoFullName: persistedHarness?.fullName ?? null,
          repoBranch: persistedHarness?.branch ?? null,
          repos,
          harnessRepoFullName: persistedHarness?.fullName ?? null,
          harnessRepoBranch: persistedHarness?.branch ?? null,
          taskId: task?.taskId ?? null,
          taskSlug: task?.taskSlug ?? null,
          opencodePort: live.opencodePort,
          previewPort: live.previewPort,
        });
        return view(record, live.status, live.template);
      } catch (error) {
        await client.remove(live.id).catch(() => {});
        throw error;
      }
    },

    async update(id: string, input: AgentWorkspaceUpdateInput) {
      const patch: AgentWorkspacePatch = {};
      if (input.name !== undefined) patch.name = validateName(input.name);
      if (input.description !== undefined) patch.description = validateDescription(input.description);
      if (Object.keys(patch).length === 0) throw new HttpError(400, 'Provide a name or description.');
      const record = await requireStore().update(id, patch);
      try {
        return merge(record, await client.get(id));
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return view(record, 'missing');
        if (unavailable(error)) return view(record, 'unknown');
        throw error;
      }
    },

    async remove(id: string) {
      const record = await requireStore().get(id);
      if (record.taskId || record.taskSlug) {
        throw new HttpError(409, 'Task workspaces must be cleaned up with cleanup after merge or abandon.');
      }
      await client.remove(id).catch(error => {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
      });
      await requireStore().remove(id);
    },

    async cleanup(id: string, mode: AgentWorkspaceCleanupMode) {
      if (mode !== 'merged' && mode !== 'abandon') throw new HttpError(400, 'Cleanup mode must be merged or abandon.');
      const record = await requireStore().get(id);
      if (!record.taskId || !record.taskSlug) {
        throw new HttpError(409, 'Only task workspaces can be cleaned up.');
      }
      const taskId = validateTaskId(record.taskId);
      const taskSlug = validateTaskSlug(record.taskSlug);
      if (record.repos.length === 0) throw new HttpError(409, 'Task workspace has no repositories.');
      for (const repo of record.repos) {
        verifyTaskBranch(repo.branch, taskId, taskSlug);
        if (isProtectedBranch(repo.branch)) throw new HttpError(409, `Refusing to touch protected branch ${repo.branch}.`);
      }
      const token = tokenProvider ? (await tokenProvider().catch(() => '')).trim() : '';
      if (!token) throw new HttpError(409, 'GitHub is not connected; cannot delete remote task branches.');
      const branches = await cleanupTaskBranches({
        taskId,
        slug: taskSlug,
        repos: record.repos.map(repo => ({ fullName: repo.fullName, branch: repo.branch })),
        mode,
        baseBranch: 'main',
        token,
        fetchImpl: githubFetch,
        apiBase: githubApiBase,
        audit: async entry => {
          try { await audit(entry); } catch { /* audit is best effort */ }
        },
      });
      await client.remove(id).catch(error => {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
      });
      await requireStore().remove(id);
      const cleanedAt = new Date().toISOString();
      try {
        await audit({ action: 'delete-workspace', taskId, slug: taskSlug, workspace: id, mode });
      } catch {
        /* audit is best effort */
      }
      return { id, taskId, taskSlug, mode, branches, cleanedAt };
    },

    async start(id: string) {
      const live = await client.start(id);
      const record = await requireStore().update(id, {
        opencodePort: live.opencodePort,
        previewPort: live.previewPort,
        lastOpenedAt: new Date().toISOString(),
      });
      return merge(record, live);
    },

    async stop(id: string) {
      const live = await client.stop(id);
      const record = await requireStore().update(id, { opencodePort: 0, previewPort: 0 });
      return merge(record, live);
    },

    async open(id: string) {
      const record = await requireStore().get(id);
      let live: AgentHostWorkspace;
      try {
        live = await client.get(id);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          throw new HttpError(409, 'Workspace container is missing. Delete and recreate it.');
        }
        throw error;
      }
      if (live.status !== 'running') live = await client.start(id);
      const updated = await requireStore().update(id, {
        opencodePort: live.opencodePort,
        previewPort: live.previewPort,
        lastOpenedAt: new Date().toISOString(),
      });
      return merge(updated, live);
    },

    async refresh(id: string) {
      await requireStore().get(id);
      const result = await client.refresh(id);
      const record = await requireStore().update(id, {
        opencodePort: result.workspace.opencodePort,
        previewPort: result.workspace.previewPort,
      });
      return {
        workspace: merge(record, result.workspace),
        refresh: result.refresh,
      };
    },
  };
}
