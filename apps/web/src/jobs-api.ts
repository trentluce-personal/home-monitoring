import { ApiError } from './api';

export interface Job {
  id: string;
  taskId: string;
  title: string;
  status: 'waiting' | 'working' | 'needs_you' | 'ready' | 'done';
  waitingOn: 'question' | 'permission' | 'answer' | 'interrupted' | 'stalled' | 'error' | null;
  outcome: 'accepted' | 'cancelled' | null;
  note: string;
  evidence: string;
  branch: string;
  repos: string[];
  createdAt: string;
  statusSince: string;
}

export interface JobDraft { title: string; prompt: string; repos: string[]; taskId: string }

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/jobs${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the server.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.error || `Request failed (${response.status}).`, response.status);
  }
  return response.json();
}

export const jobsApi = {
  list: () => request<{ jobs: Job[] }>(''),
  create: (draft: JobDraft) => request<{ job: Job }>('', 'POST', draft),
  cancel: (id: string) => request<{ job: Job }>(`/${encodeURIComponent(id)}/cancel`, 'POST'),
  done: (id: string) => request<{ job: Job }>(`/${encodeURIComponent(id)}/done`, 'POST'),
  answer: (id: string, text: string) => request<{ job: Job }>(`/${encodeURIComponent(id)}/answer`, 'POST', { text }),
};
