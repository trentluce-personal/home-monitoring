import { HttpError } from './validation.ts';

export interface GitHubStatus {
  connected: boolean;
  login?: string;
  name?: string;
  reason?: 'missing-token' | 'invalid-token' | 'unreachable';
  message?: string;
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

export function createGitHubService(env: NodeJS.ProcessEnv = process.env) {
  const token = env.GITHUB_TOKEN?.trim() ?? '';

  function headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'forge',
    };
  }

  async function status(): Promise<GitHubStatus> {
    if (!token) {
      return {
        connected: false,
        reason: 'missing-token',
        message: 'Set GITHUB_TOKEN in the Forge server environment.',
      };
    }
    try {
      const response = await fetch('https://api.github.com/user', { headers: headers(), signal: AbortSignal.timeout(10_000) });
      if (response.status === 401) {
        return { connected: false, reason: 'invalid-token', message: 'GitHub rejected GITHUB_TOKEN.' };
      }
      if (!response.ok) {
        return { connected: false, reason: 'unreachable', message: `GitHub returned ${response.status}.` };
      }
      const user = await response.json() as { login?: string; name?: string | null };
      return { connected: true, login: user.login, name: user.name ?? undefined };
    } catch {
      return { connected: false, reason: 'unreachable', message: 'Could not reach GitHub.' };
    }
  }

  async function repos(page = 1, perPage = 100): Promise<GitHubRepo[]> {
    if (!token) throw new HttpError(503, 'GitHub is not connected. Set GITHUB_TOKEN in the Forge server environment.');
    const query = new URLSearchParams({
      per_page: String(perPage),
      page: String(page),
      sort: 'updated',
      affiliation: 'owner,collaborator,organization_member',
    });
    let response: Response;
    try {
      response = await fetch(`https://api.github.com/user/repos?${query}`, { headers: headers(), signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new HttpError(502, 'Could not reach GitHub.');
    }
    if (response.status === 401) throw new HttpError(401, 'GitHub rejected GITHUB_TOKEN.');
    if (response.status === 403) throw new HttpError(429, 'GitHub rate limit reached. Try again later.');
    if (!response.ok) throw new HttpError(502, `GitHub returned ${response.status}.`);
    const data = await response.json() as {
      id: number;
      name: string;
      full_name: string;
      private: boolean;
      clone_url: string;
      default_branch?: string;
      updated_at?: string;
      owner?: { login?: string };
    }[];
    return data.map(repo => ({
      id: repo.id,
      name: repo.name,
      fullName: repo.full_name,
      private: repo.private,
      cloneUrl: repo.clone_url,
      defaultBranch: repo.default_branch ?? 'main',
      updatedAt: repo.updated_at ?? '',
      owner: repo.owner?.login ?? '',
    }));
  }

  return { status, repos, token };
}
