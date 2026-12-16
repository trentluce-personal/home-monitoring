export interface GitHubStatus {
  connected: boolean;
  login?: string;
  name?: string;
  source?: 'account' | 'environment';
  scopes?: string[];
  webFlowAvailable?: boolean;
  deviceFlowAvailable?: boolean;
  reason?: string;
  message?: string;
}

export interface GitHubDeviceStart {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface GitHubDevicePoll {
  status: 'pending' | 'connected';
  interval?: number;
  github?: GitHubStatus;
}

export interface GitHubRepo {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
  cloneUrl: string;
  defaultBranch: string;
  updatedAt: string;
  owner: string;
}

export class GitHubApiError extends Error {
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
    throw new GitHubApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export const githubApi = {
  githubStatus: () => request<GitHubStatus>('/github/status'),
  githubRepos: (page = 1, perPage = 100) => request<{ repos: GitHubRepo[] }>(`/github/repos?page=${page}&per_page=${perPage}`),
  githubDeviceStart: () => request<GitHubDeviceStart>('/github/device/start', 'POST'),
  githubDevicePoll: (flowId: string) => request<GitHubDevicePoll>('/github/device/poll', 'POST', { flowId }),
  githubSignIn: (value: string) => request<GitHubStatus>('/github/token', 'POST', { token: value }),
  githubLogout: () => request<GitHubStatus>('/github/logout', 'POST'),
};
