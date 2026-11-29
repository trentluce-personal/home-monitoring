export interface VaultStatus {
  available: boolean;
  configured: boolean;
  unlocked: boolean;
  idleTimeoutMs: number;
}

export interface VaultEntry {
  id: string;
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface VaultEntryInput {
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
}

export class VaultApiError extends Error {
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
    throw new VaultApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export const vaultApi = {
  status: () => request<VaultStatus>('/vault/status'),
  setup: (password: string) => request<VaultStatus>('/vault/setup', 'POST', { password }),
  unlock: (password: string) => request<VaultStatus>('/vault/unlock', 'POST', { password }),
  lock: () => request<VaultStatus>('/vault/lock', 'POST'),
  touch: () => request<VaultStatus>('/vault/touch', 'POST'),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<VaultStatus>('/vault/password', 'POST', { currentPassword, newPassword }),
  entries: () => request<{ entries: VaultEntry[] }>('/vault/entries'),
  create: (entry: VaultEntryInput) => request<{ entry: VaultEntry }>('/vault/entries', 'POST', entry),
  update: (id: string, entry: Partial<VaultEntryInput>) =>
    request<{ entry: VaultEntry }>(`/vault/entries/${encodeURIComponent(id)}`, 'PATCH', entry),
  remove: (id: string) => request<void>(`/vault/entries/${encodeURIComponent(id)}`, 'DELETE'),
};
