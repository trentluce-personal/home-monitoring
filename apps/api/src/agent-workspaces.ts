import type { AgentWorkspace, AgentWorkspacePatch, AgentWorkspaceStore } from './backlog-store.ts';
import type { AgentHostClient, AgentHostWorkspace, ProviderAuth } from './agent-host.ts';
import { HttpError } from './validation.ts';

export type AgentWorkspaceStatus = 'running' | 'stopped' | 'missing' | 'unknown';

export interface AgentWorkspaceView extends AgentWorkspace {
  status: AgentWorkspaceStatus;
  url: string | null;
}

export interface AgentWorkspaceList {
  workspaces: AgentWorkspaceView[];
  agentHost: { ok: boolean; error: string | null };
}

export interface AgentWorkspaceCreateInput {
  name: string;
  description?: string;
  repo?: { fullName?: string; branch?: string } | null;
}

export interface AgentWorkspaceUpdateInput {
  name?: string;
  description?: string;
}

export interface AgentWorkspaceService {
  list(): Promise<AgentWorkspaceList>;
  get(id: string): Promise<AgentWorkspaceView>;
  create(input: AgentWorkspaceCreateInput): Promise<AgentWorkspaceView>;
  update(id: string, input: AgentWorkspaceUpdateInput): Promise<AgentWorkspaceView>;
  remove(id: string): Promise<void>;
  start(id: string): Promise<AgentWorkspaceView>;
  stop(id: string): Promise<AgentWorkspaceView>;
  open(id: string): Promise<AgentWorkspaceView>;
}

interface RepoSpec {
  fullName: string;
  branch: string;
  name: string;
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

function validateRepo(value: { fullName?: unknown; branch?: unknown }): RepoSpec {
  const fullName = typeof value.fullName === 'string' ? value.fullName.trim() : '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) throw new HttpError(400, 'Invalid repository.');
  const branch = typeof value.branch === 'string' && value.branch.trim() ? value.branch.trim() : 'main';
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) throw new HttpError(400, 'Invalid branch.');
  const name = fullName.split('/')[1]!;
  if (name === '.' || name === '..') throw new HttpError(400, 'Invalid repository.');
  return { fullName, branch, name };
}

function view(record: AgentWorkspace, status: AgentWorkspaceStatus): AgentWorkspaceView {
  return { ...record, status, url: status === 'running' ? `/preview/${record.id}/` : null };
}

function merge(record: AgentWorkspace, live: AgentHostWorkspace | null): AgentWorkspaceView {
  if (!live) return view(record, 'missing');
  return view({
    ...record,
    folder: live.folder,
    repoFullName: live.repoFullName,
    repoBranch: live.repoBranch,
    opencodePort: live.opencodePort,
    previewPort: live.previewPort,
  }, live.status);
}

function unavailable(error: unknown): boolean {
  return error instanceof HttpError && (error.status === 503 || error.status === 504);
}

export function createAgentWorkspaceService(
  store: AgentWorkspaceStore | undefined,
  client: AgentHostClient,
  defaultRepo: string | null | undefined = 'trentluce-personal/application-workbench',
  secretProvider?: () => Promise<Record<string, string>>,
  tokenProvider?: () => Promise<string>,
  providerAuthProvider?: () => Promise<ProviderAuth | null>,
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

    async create(input: AgentWorkspaceCreateInput) {
      const repo = input.repo === null ? undefined
        : input.repo ? validateRepo(input.repo)
        : defaultRepo ? validateRepo({ fullName: defaultRepo })
        : undefined;
      const requested = input.name.trim();
      const base = validateName(requested || (repo?.name ?? 'workspace'));
      let name = base;
      if (!requested) {
        const taken = new Set((await requireStore().list()).map(item => item.name.toLowerCase()));
        for (let index = 2; taken.has(name.toLowerCase()); index += 1) name = `${base}-${index}`;
      }
      const description = validateDescription(input.description);
      const secrets = secretProvider ? await secretProvider() : {};
      let gitToken: string | undefined;
      if (repo && tokenProvider) {
        gitToken = (await tokenProvider().catch(() => '')).trim();
        if (!gitToken) throw new HttpError(409, 'GitHub is not connected. Connect GitHub to create an agent with a repository.');
      }
      const providerAuth = providerAuthProvider ? await providerAuthProvider() : null;
      const live = await client.create({
        name,
        ...(repo ? { repo: { fullName: repo.fullName, branch: repo.branch } } : {}),
        ...(Object.keys(secrets).length ? { secrets } : {}),
        ...(gitToken ? { gitToken } : {}),
        ...(providerAuth ? { providerAuth } : {}),
      });
      try {
        const record = await requireStore().create({
          id: live.id,
          name,
          description,
          containerName: live.containerName,
          folder: live.folder,
          repoFullName: live.repoFullName,
          repoBranch: live.repoBranch,
          opencodePort: live.opencodePort,
          previewPort: live.previewPort,
        });
        return view(record, live.status);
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
      await requireStore().get(id);
      await client.remove(id).catch(error => {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
      });
      await requireStore().remove(id);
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
  };
}
