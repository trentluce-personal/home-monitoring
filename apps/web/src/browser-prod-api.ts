import { ApiError } from './api';

export type BrowserProdAction = 'open';
export type BrowserProdStatus = 'pending' | 'approved' | 'rejected' | 'running' | 'succeeded' | 'failed' | 'expired';
export type BrowserProdViewport = 'desktop' | 'mobile';
export type BrowserProdColorScheme = 'light' | 'dark';

export interface BrowserProdRequest {
  id: string;
  action: BrowserProdAction;
  target: 'prod';
  path: string;
  viewport: BrowserProdViewport;
  colorScheme: BrowserProdColorScheme;
  reason: string | null;
  status: BrowserProdStatus;
  requestedByLabel: string | null;
  approvalId: string | null;
  prodRevision: string;
  sessionId: string | null;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  decidedByLabel: string | null;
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

export function listBrowserProdRequests() {
  return request<{ requests: BrowserProdRequest[] }>('/browser-prod');
}

export function getBrowserProdRequest(id: string) {
  return request<{ request: BrowserProdRequest }>(`/browser-prod/${encodeURIComponent(id)}`);
}

export function approveBrowserProdRequest(id: string) {
  return request<{ request: BrowserProdRequest }>(`/browser-prod/${encodeURIComponent(id)}/approve`, 'POST');
}

export function rejectBrowserProdRequest(id: string, reason?: string) {
  return request<{ request: BrowserProdRequest }>(
    `/browser-prod/${encodeURIComponent(id)}/reject`,
    'POST',
    { reason: reason ?? '' },
  );
}
