import { HttpError } from './validation.ts';

export interface AgentHostRepo {
  fullName: string;
  branch?: string;
  baseBranch?: string;
  folder?: string;
}

export interface AgentHostTemplate {
  kind: 'global-config' | 'fallback';
  configVersion: string | null;
  repos: string[];
  taskScoped: boolean;
  image: string | null;
}

export interface AgentHostRefresh {
  configVersion: string | null;
  imageUpdated: boolean;
  recreated: boolean;
  restarted: boolean;
  verified: boolean;
  skipped: boolean;
  agents: string[];
  skills: string[];
  missingAgents: string[];
  missingSkills: string[];
}

export interface AgentHostRefreshResult {
  workspace: AgentHostWorkspace;
  refresh: AgentHostRefresh;
}

export interface AgentHostWorkspace {
  id: string;
  name: string;
  containerName: string;
  status: 'running' | 'stopped';
  folder: string;
  repoFullName: string | null;
  repoBranch: string | null;
  repos?: AgentHostRepo[];
  harnessRepoFullName?: string | null;
  harnessRepoBranch?: string | null;
  taskId?: string | null;
  taskSlug?: string | null;
  opencodePort: number;
  previewPort: number;
  template?: AgentHostTemplate;
}

export interface ProviderAuth {
  providerId: string;
  apiKey: string;
}

export interface AgentHostCreateInput {
  name?: string;
  repo?: { fullName: string; branch?: string; baseBranch?: string };
  repos?: AgentHostRepo[];
  harnessRepo?: string;
  taskId?: string;
  taskSlug?: string;
  secrets?: Record<string, string>;
  gitToken?: string;
  providerAuth?: ProviderAuth;
}

export interface AgentHostHealth {
  ok: boolean;
  docker: boolean;
  workspaces: number;
}

export interface AgentHostOpencodeLog {
  lines: string[];
  lineCount: number;
  requestedLines: number;
  maxLines: number;
  maxBytes: number;
  truncated: boolean;
  truncatedBy: 'lines' | 'bytes' | null;
  empty: boolean;
}

export interface AgentHostCentralChat {
  id: string;
  title: string;
  status: 'waiting' | 'working' | 'needs_you' | 'idle';
  waitingOn: string | null;
  note: string;
  sessionId: string | null;
  request: unknown;
  tasks: Array<{ taskId: string }>;
  createdAt: string;
}

export class AgentHostClient {
  private readonly base: string;
  private readonly token: string;

  constructor(base: string, token: string) {
    this.base = base.replace(/\/+$/, '');
    this.token = token;
  }

  private async request<T>(path: string, init: RequestInit = {}, timeout = 30_000): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.token}`);
    if (init.body) headers.set('Content-Type', 'application/json');

    let response: Response;
    try {
      response = await fetch(`${this.base}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      const name = (error as Error)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new HttpError(504, 'The agent host did not respond in time.');
      }
      throw new HttpError(503, 'The agent host is unavailable.');
    }

    if (!response.ok) {
      let message = `The agent host returned ${response.status}.`;
      try {
        const payload = await response.json() as { error?: unknown };
        if (typeof payload.error === 'string' && payload.error) message = payload.error;
      } catch {
        /* keep the default message */
      }
      throw new HttpError(response.status >= 500 ? 503 : response.status, message);
    }

    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  private async central<T>(path: string, body?: unknown): Promise<T> {
    try {
      // The first call to a fresh central server can take a few minutes.
      return await this.request<T>(path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }, 60_000);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404 && error.message === 'Not found.') {
        throw new HttpError(503, 'Central sessions are not enabled on the agent host.');
      }
      throw error;
    }
  }

  async chats(): Promise<AgentHostCentralChat[]> {
    return (await this.central<{ chats: AgentHostCentralChat[] }>('/chats')).chats;
  }

  async chat(id: string): Promise<AgentHostCentralChat> {
    return (await this.central<{ chat: AgentHostCentralChat }>(`/chats/${encodeURIComponent(id)}`)).chat;
  }

  async chatMessages(id: string): Promise<unknown[]> {
    return (await this.central<{ messages: unknown[] }>(`/chats/${encodeURIComponent(id)}/messages`)).messages;
  }

  async createChat(input: unknown): Promise<AgentHostCentralChat> {
    return (await this.central<{ chat: AgentHostCentralChat }>('/chats', input)).chat;
  }

  async chatAction(id: string, action: 'messages' | 'reply' | 'stop' | 'tasks', body?: unknown): Promise<AgentHostCentralChat> {
    return (await this.central<{ chat: AgentHostCentralChat }>(
      `/chats/${encodeURIComponent(id)}/${action}`, body ?? {},
    )).chat;
  }

  health(): Promise<AgentHostHealth> {
    return this.request('/healthz', {}, 5_000);
  }

  async list(): Promise<AgentHostWorkspace[]> {
    const payload = await this.request<{ workspaces: AgentHostWorkspace[] }>('/workspaces', {}, 15_000);
    return payload.workspaces;
  }

  async get(id: string): Promise<AgentHostWorkspace> {
    const payload = await this.request<{ workspace: AgentHostWorkspace }>(`/workspaces/${encodeURIComponent(id)}`, {}, 15_000);
    return payload.workspace;
  }

  async create(input: AgentHostCreateInput): Promise<AgentHostWorkspace> {
    const payload = await this.request<{ workspace: AgentHostWorkspace }>('/workspaces', {
      method: 'POST',
      body: JSON.stringify(input),
    }, 180_000);
    return payload.workspace;
  }

  async start(id: string): Promise<AgentHostWorkspace> {
    const payload = await this.request<{ workspace: AgentHostWorkspace }>(`/workspaces/${encodeURIComponent(id)}/start`, { method: 'POST' }, 120_000);
    return payload.workspace;
  }

  async stop(id: string): Promise<AgentHostWorkspace> {
    const payload = await this.request<{ workspace: AgentHostWorkspace }>(`/workspaces/${encodeURIComponent(id)}/stop`, { method: 'POST' }, 60_000);
    return payload.workspace;
  }

  async refresh(id: string): Promise<AgentHostRefreshResult> {
    return this.request<AgentHostRefreshResult>(`/workspaces/${encodeURIComponent(id)}/refresh`, { method: 'POST' }, 180_000);
  }

  async remove(id: string): Promise<void> {
    await this.request(`/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' }, 60_000);
  }

  async logs(id: string, lines = 200): Promise<AgentHostOpencodeLog> {
    const query = new URLSearchParams({ lines: String(lines) });
    const payload = await this.request<{ log: AgentHostOpencodeLog }>(
      `/workspaces/${encodeURIComponent(id)}/logs/opencode?${query}`,
      {},
      15_000,
    );
    return payload.log;
  }

  async providers(id: string): Promise<unknown> {
    return this.request<unknown>(`/api/agents/${encodeURIComponent(id)}/config/providers`, {}, 15_000);
  }
}
