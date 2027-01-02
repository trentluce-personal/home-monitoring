export type LedgerSessionStatus = 'active' | 'idle' | 'completed' | 'abandoned';
export type LedgerTaskStatus = 'active' | 'blocked' | 'completed' | 'abandoned';
export type LedgerPullRequestState = 'open' | 'closed' | 'merged' | 'draft';

export interface LedgerRepo {
  fullName: string;
  branch?: string;
}

export interface LedgerBranch {
  repo: string;
  name: string;
}

export interface LedgerPullRequest {
  repo: string;
  number: number;
  url?: string;
  state: LedgerPullRequestState;
  title?: string;
}

export interface LedgerArtifact {
  kind: string;
  ref: string;
  label?: string;
  url?: string;
}

export interface LedgerTask {
  id: string;
  key: string;
  sessionId: string;
  slug: string;
  title: string;
  status: LedgerTaskStatus;
  summary: string;
  backlogTaskId: string | null;
  workspaceId: string | null;
  blockers: string[];
  repos: LedgerRepo[];
  branches: LedgerBranch[];
  pullRequests: LedgerPullRequest[];
  artifacts: LedgerArtifact[];
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  /** Reported only when central sessions are on. */
  sessionIds?: string[];
  editorSessionId?: string | null;
}

export interface LedgerSession {
  id: string;
  title: string;
  status: LedgerSessionStatus;
  summary: string;
  workspaceId: string | null;
  agent: string | null;
  startedAt: string;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  tasks: LedgerTask[];
}

export interface LedgerFilter {
  status?: string;
  repo?: string;
  backlogTaskId?: string;
  sessionId?: string;
  workspaceId?: string;
  limit?: number;
}

function query(filter: LedgerFilter): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

async function request<T>(path: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { credentials: 'same-origin' });
  } catch {
    throw new Error('Could not reach the Forge server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || `The server could not complete this request (${response.status}).`);
  }
  return response.json();
}

async function share(id: string, action: 'link' | 'claim' | 'release', body: object): Promise<{ task: LedgerTask }> {
  const response = await fetch(`/api/ledger/tasks/${encodeURIComponent(id)}/${action}`, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || `The server could not complete this request (${response.status}).`);
  }
  return response.json();
}

export const ledgerApi = {
  link: (id: string, chat: { sessionId: string; title: string; workspaceId: string }) => share(id, 'link', chat),
  claim: (id: string, chat: { sessionId: string; title: string; workspaceId: string }) => share(id, 'claim', chat),
  release: (id: string, body: { sessionId: string } | { force: true }) => share(id, 'release', body),
  sessions: (filter: LedgerFilter = {}) => request<{ sessions: LedgerSession[] }>(`/ledger/sessions${query(filter)}`),
  session: (id: string) => request<{ session: LedgerSession }>(`/ledger/sessions/${encodeURIComponent(id)}`),
  tasks: (filter: LedgerFilter = {}) => request<{ tasks: LedgerTask[] }>(`/ledger/tasks${query(filter)}`),
  task: (id: string) => request<{ task: LedgerTask }>(`/ledger/tasks/${encodeURIComponent(id)}`),
};
