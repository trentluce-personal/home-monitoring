import { toPromptModel } from './agent-models';

export interface AgentWorkspaceRepo {
  fullName: string;
  branch: string;
  folder?: string;
}

export interface AgentWorkspaceTemplate {
  kind: 'global-config' | 'fallback';
  configVersion: string | null;
  repos: string[];
  taskScoped: boolean;
  image: string | null;
}

export interface AgentWorkspaceRefresh {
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

export interface AgentWorkspace {
  id: string;
  name: string;
  description: string;
  containerName: string;
  folder: string;
  repoFullName: string | null;
  repoBranch: string | null;
  repos?: AgentWorkspaceRepo[];
  harnessRepoFullName?: string | null;
  harnessRepoBranch?: string | null;
  taskId?: string | null;
  taskSlug?: string | null;
  opencodePort: number;
  previewPort: number;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
  status: 'running' | 'stopped' | 'missing' | 'unknown';
  url: string | null;
  template?: AgentWorkspaceTemplate;
}

export interface AgentWorkspaceList {
  workspaces: AgentWorkspace[];
  agentHost: { ok: boolean; error: string | null };
}

export interface AgentWorkspaceCreateInput {
  name: string;
  description?: string;
  repo?: { fullName: string; branch?: string };
  repos?: AgentWorkspaceRepo[];
  harnessRepo?: string;
  harnessRepoFullName?: string;
  harnessRepoBranch?: string;
  taskId?: string;
  taskSlug?: string;
}

export interface AgentWorkspaceLog {
  lines: string[];
  lineCount: number;
  requestedLines: number;
  maxLines: number;
  maxBytes: number;
  truncated: boolean;
  truncatedBy: 'lines' | 'bytes' | null;
  empty: boolean;
}

export interface AgentWorkspaceCleanup {
  id: string;
  taskId: string;
  taskSlug: string;
  mode: 'merged' | 'abandon';
  branches: { repo: string; branch: string; remoteDeleted: boolean; alreadyMissing: boolean }[];
  cleanedAt: string;
}

export interface OpenCodeSession {
  id: string;
  title?: string;
  model?: { id?: string; providerID?: string; modelID?: string; name?: string; [key: string]: unknown } | null;
  [key: string]: unknown;
}

export interface AgentProviderModelInfo {
  id?: string;
  name?: string;
  providerID?: string;
  modelID?: string;
  [key: string]: unknown;
}

export interface AgentProviderInfo {
  id?: string;
  name?: string;
  models?: Record<string, AgentProviderModelInfo> | AgentProviderModelInfo[];
  [key: string]: unknown;
}

export interface AgentProvidersResponse {
  providers?: AgentProviderInfo[];
  default?: Record<string, string>;
  [key: string]: unknown;
}

export interface AgentQuestion {
  id: string;
  sessionID: string;
  questions: { header: string; question: string; multiple?: boolean; custom?: boolean; options: { label: string; description: string }[] }[];
}

export interface OpenCodePart {
  type: string;
  id?: string;
  messageID?: string;
  text?: string;
  tool?: string;
  state?: { status?: string; title?: string; [key: string]: unknown };
  time?: { start?: number; end?: number };
  [key: string]: unknown;
}

export interface OpenCodeMessage {
  info: { id: string; role: string; error?: unknown; [key: string]: unknown };
  parts: OpenCodePart[];
}

export class AgentWorkspacesApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

function errorMessage(data: unknown, fallback: string): string {
  if (data && typeof data === 'object') {
    const value = data as Record<string, unknown>;
    const nested = value.data as Record<string, unknown> | undefined;
    if (typeof value.error === 'string' && value.error) return value.error;
    if (typeof nested?.message === 'string' && nested.message) return nested.message;
    if (typeof value.message === 'string' && value.message) return value.message;
    if (typeof value.name === 'string' && value.name) return value.name;
  }
  return fallback;
}

function transientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

function serverFallback(status: number): string {
  return transientStatus(status)
    ? `The server is unavailable or restarting (${status}). Try again in a moment.`
    : `The server could not complete this request (${status}).`;
}

function workspaceFallback(status: number): string {
  return transientStatus(status)
    ? `The workspace is unavailable or restarting (${status}). Try again in a moment.`
    : `The workspace request failed (${status}).`;
}

export function isTransientWorkspaceError(error: unknown): boolean {
  return error instanceof AgentWorkspacesApiError && transientStatus(error.status);
}

async function request<T>(path: string, method = 'GET', body?: unknown, timeoutMs?: number): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    });
  } catch (error) {
    const name = (error as Error)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error('The request timed out. Check the workspace, then try again.');
    throw new Error('Could not reach the Forge server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new AgentWorkspacesApiError(errorMessage(data, serverFallback(response.status)), response.status);
  }
  if (response.status === 204) return undefined as T;
  try {
    return await response.json();
  } catch {
    throw new Error('The server returned an invalid response. Try again.');
  }
}

async function agentRequest<T>(
  workspaceId: string,
  path: string,
  method = 'GET',
  body?: unknown,
  headers?: Record<string, string>,
  acknowledgementOnly = false,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/agents/${encodeURIComponent(workspaceId)}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    const name = (error as Error)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error('The workspace request timed out. Try again.');
    throw new Error('Could not reach the workspace. Check that the agent host is online.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new AgentWorkspacesApiError(errorMessage(data, workspaceFallback(response.status)), response.status);
  }
  if (response.status === 204 || acknowledgementOnly) return undefined as T;
  try {
    return await response.json();
  } catch {
    throw new Error('The workspace returned an invalid response. Try again.');
  }
}

export const agentWorkspacesApi = {
  list: () => request<AgentWorkspaceList>('/agents'),
  get: (id: string) => request<{ workspace: AgentWorkspace }>(`/agents/${encodeURIComponent(id)}`),
  create: (input: AgentWorkspaceCreateInput) => request<{ workspace: AgentWorkspace }>('/agents', 'POST', input),
  update: (id: string, input: { name?: string; description?: string }) =>
    request<{ workspace: AgentWorkspace }>(`/agents/${encodeURIComponent(id)}`, 'PATCH', input),
  remove: (id: string) => request<void>(`/agents/${encodeURIComponent(id)}`, 'DELETE'),
  cleanup: (id: string, mode: 'merged' | 'abandon') =>
    request<{ cleanup: AgentWorkspaceCleanup }>(`/agents/${encodeURIComponent(id)}/cleanup`, 'POST', { mode }),
  start: (id: string) => request<{ workspace: AgentWorkspace }>(`/agents/${encodeURIComponent(id)}/start`, 'POST'),
  stop: (id: string) => request<{ workspace: AgentWorkspace }>(`/agents/${encodeURIComponent(id)}/stop`, 'POST'),
  open: (id: string) => request<{ workspace: AgentWorkspace }>(`/agents/${encodeURIComponent(id)}/open`, 'POST'),
  refresh: (id: string) =>
    // The Forge API waits up to 180s for the agent host to restart and verify
    // the workspace; keep the client timeout slightly longer so the pending
    // state always clears and a useful error is shown if the server stalls.
    request<{ workspace: AgentWorkspace; refresh: AgentWorkspaceRefresh }>(`/agents/${encodeURIComponent(id)}/refresh`, 'POST', undefined, 200_000),
  logs: (id: string, lines = 200) =>
    request<{ log: AgentWorkspaceLog }>(`/agents/${encodeURIComponent(id)}/logs/opencode?${new URLSearchParams({ lines: String(lines) })}`),
};

function withDirectory(path: string, directory?: string): string {
  if (!directory) return path;
  return `${path}?${new URLSearchParams({ directory }).toString()}`;
}

export const agentApi = {
  providers: (id: string) => agentRequest<AgentProvidersResponse>(id, '/config/providers'),
  questions: (id: string, directory?: string) => agentRequest<AgentQuestion[]>(id, withDirectory('/question', directory)),
  answer: (id: string, requestId: string, answers: string[][] | null, directory?: string) =>
    agentRequest<boolean>(id, withDirectory(`/question/${encodeURIComponent(requestId)}/${answers === null ? 'reject' : 'reply'}`, directory), 'POST', answers === null ? undefined : { answers }),
  status: (id: string, directory?: string) => agentRequest<Record<string, { type: string }>>(id, withDirectory('/session/status', directory)),
  sessions: (id: string, directory?: string) => agentRequest<OpenCodeSession[]>(id, withDirectory('/session', directory)),
  createSession: (id: string, directory?: string) =>
    agentRequest<OpenCodeSession>(id, withDirectory('/session', directory), 'POST', {}),
  deleteSession: (id: string, sessionId: string, directory?: string) =>
    agentRequest<boolean>(id, withDirectory(`/session/${encodeURIComponent(sessionId)}`, directory), 'DELETE'),
  renameSession: (id: string, sessionId: string, title: string, directory?: string) =>
    agentRequest<OpenCodeSession>(id, withDirectory(`/session/${encodeURIComponent(sessionId)}`, directory), 'PATCH', { title }),
  abort: (id: string, sessionId: string, directory?: string) =>
    agentRequest<void>(id, withDirectory(`/session/${encodeURIComponent(sessionId)}/abort`, directory), 'POST', {}),
  messages: (id: string, sessionId: string, directory?: string) =>
    agentRequest<OpenCodeMessage[]>(id, withDirectory(`/session/${encodeURIComponent(sessionId)}/message`, directory)),
  prompt: (id: string, sessionId: string, text: string, directory?: string, model?: { providerID: string; modelID: string }) =>
    agentRequest<void>(id, withDirectory(`/session/${encodeURIComponent(sessionId)}/prompt_async`, directory), 'POST', {
      parts: [{ type: 'text', text }],
      // Guard at the transport boundary: never send the provider-prefixed form
      // as `modelID`; OpenCode resolves it as an unknown model.
      ...(model ? { model: toPromptModel(model) } : {}),
    }, undefined, true),
  createPty: (id: string, cwd?: string) =>
    agentRequest<{ id: string }>(id, '/pty', 'POST', {
      command: '/bin/bash',
      args: ['-l'],
      ...(cwd ? { cwd } : {}),
    }),
  ptyTicket: (id: string, ptyId: string) =>
    agentRequest<{ ticket: string }>(id, `/pty/${encodeURIComponent(ptyId)}/connect-token`, 'POST', undefined, {
      'x-opencode-ticket': '1',
    }),
  resizePty: (id: string, ptyId: string, cols: number, rows: number) =>
    agentRequest<void>(id, `/pty/${encodeURIComponent(ptyId)}`, 'PUT', { size: { cols, rows } }),
  removePty: (id: string, ptyId: string) =>
    agentRequest<void>(id, `/pty/${encodeURIComponent(ptyId)}`, 'DELETE'),
};
