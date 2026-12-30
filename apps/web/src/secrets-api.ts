export interface SecretEnvironment {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface SecretMetadata {
  id: string;
  environmentId: string;
  key: string;
  description: string;
  shared: boolean;
  source: string | null;
  syncedAt: string | null;
  canShare: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SecretValue extends SecretMetadata {
  value: string;
}

export interface SecretsSyncResult {
  ok: boolean;
  synced: number;
  deleted: number;
  skipped: number;
  conflicts: string[];
}

export interface AgentToken {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  environmentIds: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface AgentTokenCreated extends AgentToken {
  token: string;
}

export interface SecretAudit {
  id: string;
  actor: string;
  tokenId: string | null;
  environmentId: string | null;
  action: string;
  keyCount: number;
  detail: string;
  ip: string;
  userAgent: string;
  createdAt: string;
}

export class SecretsApiError extends Error {
  constructor(message: string, public readonly status: number) { super(message); }
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the local server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new SecretsApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

async function text(path: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`);
  } catch {
    throw new Error('Could not reach the local server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new SecretsApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  return response.text();
}

export const secretsApi = {
  status: () => request<{ available: boolean; canShare: boolean; lastSyncedAt: string | null }>('/secrets/status'),
  environments: () => request<{ environments: SecretEnvironment[] }>('/secrets/environments'),
  createEnvironment: (input: { name: string; description?: string }) =>
    request<{ environment: SecretEnvironment }>('/secrets/environments', 'POST', input),
  updateEnvironment: (id: string, input: { name?: string; description?: string }) =>
    request<{ environment: SecretEnvironment }>(`/secrets/environments/${encodeURIComponent(id)}`, 'PATCH', input),
  deleteEnvironment: (id: string) => request<void>(`/secrets/environments/${encodeURIComponent(id)}`, 'DELETE'),
  secrets: (environmentId: string) =>
    request<{ secrets: SecretMetadata[]; canShare: boolean }>(`/secrets/environments/${encodeURIComponent(environmentId)}/secrets`),
  createSecret: (environmentId: string, input: { key: string; value: string; description?: string; shared?: boolean }) =>
    request<{ secret: SecretMetadata }>(`/secrets/environments/${encodeURIComponent(environmentId)}/secrets`, 'POST', input),
  revealSecret: (id: string) => request<{ secret: SecretValue }>(`/secrets/${encodeURIComponent(id)}/reveal`),
  updateSecret: (id: string, input: { key?: string; value?: string; description?: string; shared?: boolean }) =>
    request<{ secret: SecretMetadata }>(`/secrets/${encodeURIComponent(id)}`, 'PATCH', input),
  deleteSecret: (id: string) => request<void>(`/secrets/${encodeURIComponent(id)}`, 'DELETE'),
  sync: () => request<SecretsSyncResult>('/secrets/sync', 'POST'),
  exportEnvironment: (environmentId: string, format: 'dotenv' | 'shell') =>
    text(`/secrets/environments/${encodeURIComponent(environmentId)}/export?format=${format}`),
  importEnvironment: (environmentId: string, textValue: string) =>
    request<{ secrets: SecretMetadata[] }>(`/secrets/environments/${encodeURIComponent(environmentId)}/import`, 'POST', { text: textValue }),
  tokens: () => request<{ tokens: AgentToken[] }>('/secrets/tokens'),
  createToken: (input: { name: string; scopes: string[]; environmentIds?: string[]; expiresAt?: string; saveAsSecret?: { environmentId: string; key: string } }) =>
    request<{ token: AgentTokenCreated }>('/secrets/tokens', 'POST', input),
  revokeToken: (id: string) => request<{ token: AgentToken }>(`/secrets/tokens/${encodeURIComponent(id)}/revoke`, 'POST'),
  updateToken: (id: string, input: { scopes?: string[]; environmentIds?: string[] }) =>
    request<{ token: AgentToken }>(`/secrets/tokens/${encodeURIComponent(id)}`, 'PATCH', input),
  deleteToken: (id: string) => request<void>(`/secrets/tokens/${encodeURIComponent(id)}`, 'DELETE'),
  audit: (limit = 100) => request<{ audit: SecretAudit[] }>(`/secrets/audit?limit=${limit}`),
};
