import { ApiError } from './api';

export type ForgeRole = 'owner' | 'admin' | 'member' | 'viewer';

export interface AuthUser {
  id: string;
  username: string;
  role: ForgeRole;
  firstName: string;
  lastName: string;
  email: string;
  disabled: boolean;
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface AuthStatus {
  enabled: boolean;
  setupRequired: boolean;
  user: AuthUser | null;
}

export interface AuthSession {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string;
  userAgent: string;
}

export interface AuthAuditEntry {
  id: string;
  actorLabel: string;
  action: string;
  targetUserId: string | null;
  ip: string;
  userAgent: string;
  createdAt: string;
  detail: string;
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the local server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export const authApi = {
  status: () => request<AuthStatus>('/auth/status'),
  setup: (username: string, password: string) => request<{ user: AuthUser }>('/auth/setup', 'POST', { username, password }),
  login: (username: string, password: string) => request<{ user: AuthUser }>('/auth/login', 'POST', { username, password }),
  logout: () => request<{ ok: boolean }>('/auth/logout', 'POST'),
  me: () => request<{ user: AuthUser }>('/auth/me'),
  changePassword: (currentPassword: string, newPassword: string) => request<{ user: AuthUser }>('/auth/password', 'POST', { currentPassword, newPassword }),
  updateProfile: (profile: { username: string; firstName: string; lastName: string; email: string }) => request<{ user: AuthUser }>('/auth/profile', 'PATCH', profile),
  users: () => request<{ users: AuthUser[] }>('/admin/users'),
  createUser: (username: string, password: string, role: ForgeRole) => request<{ user: AuthUser }>('/admin/users', 'POST', { username, password, role }),
  updateUser: (id: string, patch: { role?: ForgeRole; disabled?: boolean }) => request<{ user: AuthUser }>(`/admin/users/${id}`, 'PATCH', patch),
  resetPassword: (id: string, password: string) => request<void>(`/admin/users/${id}/password`, 'POST', { password }),
  sessions: (id: string) => request<{ sessions: AuthSession[] }>(`/admin/users/${id}/sessions`),
  revokeSessions: (id: string) => request<void>(`/admin/users/${id}/sessions/revoke`, 'POST'),
  audit: (limit = 100) => request<{ audit: AuthAuditEntry[] }>(`/admin/audit?limit=${limit}`),
};
