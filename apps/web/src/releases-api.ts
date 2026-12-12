import { ApiError } from './api';

export type ReleaseAction = 'build' | 'deploy-dev' | 'promote' | 'rollback' | 'dev-up' | 'dev-down' | 'dev-refresh';
export type ReleaseStatus = 'pending' | 'approved' | 'rejected' | 'running' | 'succeeded' | 'failed' | 'expired';

export interface ReleaseRequest {
  id: string;
  action: ReleaseAction;
  artifactId: string | null;
  revision: string | null;
  status: ReleaseStatus;
  reason: string | null;
  requestedByLabel: string | null;
  approvalId: string | null;
  fingerprint: string | null;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  decidedByLabel: string | null;
}

export interface DevUnitState {
  loadState: string | null;
  activeState: string | null;
  subState: string | null;
}

export interface DevAppStatus {
  ok: boolean;
  store: string | null;
  graph: string | null;
  environment: string | null;
}

export interface DevStatus {
  artifactId: string | null;
  evidenceAt: string | null;
  units: Record<string, DevUnitState>;
  app: DevAppStatus;
  checkedAt: string;
}

export interface DevStatusResponse {
  ok: boolean;
  dev: DevStatus;
  fingerprint: string;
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
    throw new Error('Could not reach the Forge server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export function listReleases() {
  return request<{ requests: ReleaseRequest[] }>('/releases');
}

export function getRelease(id: string) {
  return request<{ request: ReleaseRequest }>(`/releases/${encodeURIComponent(id)}`);
}

export function approveRelease(id: string) {
  return request<{ request: ReleaseRequest }>(`/releases/${encodeURIComponent(id)}/approve`, 'POST');
}

export function rejectRelease(id: string, reason?: string) {
  return request<{ request: ReleaseRequest }>(
    `/releases/${encodeURIComponent(id)}/reject`,
    'POST',
    { reason: reason ?? '' },
  );
}

export function getDevStatus() {
  return request<DevStatusResponse>('/dev/status');
}

export function requestDevUp(reason?: string) {
  return request<{ request: ReleaseRequest }>('/dev/up', 'POST', { reason: reason ?? '' });
}

export function requestDevDown(reason?: string) {
  return request<{ request: ReleaseRequest }>('/dev/down', 'POST', { reason: reason ?? '' });
}

export function requestDevRefresh(reason?: string) {
  return request<{ request: ReleaseRequest }>('/dev/refresh', 'POST', { reason: reason ?? '' });
}
