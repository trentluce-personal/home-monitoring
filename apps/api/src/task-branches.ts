import { HttpError } from './validation.ts';

export const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const TASK_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const TASK_SLUG_MAX = 40;
export const PROTECTED_BRANCHES = new Set(['main', 'master', 'prod']);

export interface TaskBranchRepo {
  fullName: string;
  branch: string;
}

export interface TaskBranchCleanupInput {
  taskId: string;
  slug: string;
  repos: TaskBranchRepo[];
  mode: 'merged' | 'abandon';
  baseBranch?: string;
  token: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  audit?: (entry: Record<string, unknown>) => Promise<void> | void;
}

export interface TaskBranchCleanupResult {
  repo: string;
  branch: string;
  remoteDeleted: boolean;
  alreadyMissing: boolean;
}

export interface TaskBranchEnsureInput {
  taskId: string;
  slug: string;
  repos: TaskBranchRepo[];
  baseBranch?: string;
  token: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
}

export interface TaskBranchEnsureResult {
  repo: string;
  branch: string;
  created: boolean;
  existed: boolean;
}

export function validateTaskId(value: unknown): string {
  if (typeof value !== 'string' || !TASK_ID_PATTERN.test(value.trim())) {
    throw new HttpError(400, 'Task id must be 1-64 characters of letters, digits, dot, underscore, or hyphen.');
  }
  return value.trim();
}

export function validateTaskSlug(value: unknown): string {
  if (typeof value !== 'string' || value.length > TASK_SLUG_MAX || !TASK_SLUG_PATTERN.test(value.trim())) {
    throw new HttpError(400, 'Task slug must be lowercase words separated by hyphens (max 40 characters).');
  }
  return value.trim();
}

export function taskBranchName(taskId: string, slug: string): string {
  return `agent/${validateTaskId(taskId)}/${validateTaskSlug(slug)}`;
}

export function isProtectedBranch(branch: string): boolean {
  return PROTECTED_BRANCHES.has(branch);
}

export function verifyTaskBranch(branch: string, taskId: string, slug: string): string {
  const expected = taskBranchName(taskId, slug);
  if (isProtectedBranch(branch)) throw new HttpError(409, `Refusing to touch protected branch ${branch}.`);
  if (branch !== expected) {
    throw new HttpError(409, `Refusing to touch ${branch}: expected task branch ${expected}.`);
  }
  return branch;
}

function encodeBranch(branch: string): string {
  return branch.split('/').map(encodeURIComponent).join('/');
}

async function githubJson<T>(
  fetchImpl: typeof fetch,
  apiBase: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T | null }> {
  let response: Response;
  try {
    response = await fetchImpl(`${apiBase}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HttpError(502, 'Could not reach GitHub.');
  }
  const body = response.status === 204 ? null : await response.json().catch(() => null) as T | null;
  return { status: response.status, body };
}

async function ensureRemoteTaskBranch(
  fetchImpl: typeof fetch,
  apiBase: string,
  token: string,
  repo: string,
  baseBranch: string,
  branch: string,
): Promise<boolean> {
  const existing = await githubJson<unknown>(
    fetchImpl,
    apiBase,
    token,
    `/repos/${repo}/git/ref/heads/${encodeBranch(branch)}`,
  );
  if (existing.status === 200) return false;
  if (existing.status !== 404) {
    throw new HttpError(502, `GitHub could not verify ${repo} ${branch} (${existing.status}).`);
  }

  const base = await githubJson<{ object?: { sha?: string } }>(
    fetchImpl,
    apiBase,
    token,
    `/repos/${repo}/git/ref/heads/${encodeBranch(baseBranch)}`,
  );
  if (base.status === 404) {
    throw new HttpError(409, `${repo} base branch ${baseBranch} was not found on GitHub.`);
  }
  if (base.status !== 200 || !base.body?.object?.sha) {
    throw new HttpError(502, `GitHub could not read ${repo} ${baseBranch} (${base.status}).`);
  }

  const created = await githubJson<unknown>(
    fetchImpl,
    apiBase,
    token,
    `/repos/${repo}/git/refs`,
    {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: base.body.object.sha }),
    },
  );
  if (created.status === 201) return true;
  if (created.status === 422) {
    // A concurrent writer may have created the same branch. Accept it only if
    // it now exists; never overwrite an existing ref.
    const raced = await githubJson<unknown>(
      fetchImpl,
      apiBase,
      token,
      `/repos/${repo}/git/ref/heads/${encodeBranch(branch)}`,
    );
    if (raced.status === 200) return false;
    throw new HttpError(409, `GitHub refused to create ${repo} ${branch}.`);
  }
  if (created.status === 403) {
    throw new HttpError(409, `GitHub refused to create ${repo} ${branch}; the token may lack write access.`);
  }
  throw new HttpError(502, `GitHub could not create ${repo} ${branch} (${created.status}).`);
}

export async function ensureTaskBranches(input: TaskBranchEnsureInput): Promise<TaskBranchEnsureResult[]> {
  const taskId = validateTaskId(input.taskId);
  const slug = validateTaskSlug(input.slug);
  const baseBranch = input.baseBranch || 'main';
  if (baseBranch !== 'main' && baseBranch !== 'master') {
    throw new HttpError(400, `Task base branch must be main or master, not ${baseBranch}.`);
  }
  const token = input.token;
  if (!token) throw new HttpError(409, 'GitHub is not connected; cannot create remote task branches.');
  const fetchImpl = input.fetchImpl ?? fetch;
  const apiBase = (input.apiBase || 'https://api.github.com').replace(/\/+$/, '');

  const results: TaskBranchEnsureResult[] = [];
  for (const repo of input.repos) {
    const branch = verifyTaskBranch(repo.branch, taskId, slug);
    const created = await ensureRemoteTaskBranch(fetchImpl, apiBase, token, repo.fullName, baseBranch, branch);
    results.push({ repo: repo.fullName, branch, created, existed: !created });
  }
  return results;
}

async function assertMerged(
  fetchImpl: typeof fetch,
  apiBase: string,
  token: string,
  repo: string,
  baseBranch: string,
  branch: string,
): Promise<void> {
  // A squash merge leaves the branch commits ahead of the base, so check the
  // branch's pull requests first. Fall back to the compare check for branches
  // merged without a PR (fast-forward).
  const pulls = await githubJson<Array<{ merged_at?: string | null; base?: { ref?: string } }>>(
    fetchImpl,
    apiBase,
    token,
    `/repos/${repo}/commits/${encodeBranch(branch)}/pulls`,
  );
  if (pulls.status === 200 && Array.isArray(pulls.body)) {
    const merged = pulls.body.some(pr => pr.merged_at && pr.base?.ref === baseBranch);
    if (merged) return;
    if (pulls.body.length > 0) {
      throw new HttpError(409, `Refusing cleanup: ${repo} ${branch} has no merged pull request into ${baseBranch}.`);
    }
  }
  const { status, body } = await githubJson<{ status?: string; ahead_by?: number }>(
    fetchImpl,
    apiBase,
    token,
    `/repos/${repo}/compare/${encodeURIComponent(baseBranch)}...${encodeBranch(branch)}`,
  );
  if (status === 404) throw new HttpError(409, `${repo} or ${branch} was not found on GitHub.`);
  if (status !== 200 || !body) throw new HttpError(502, `Could not verify whether ${repo} ${branch} is merged.`);
  if (body.ahead_by !== 0) {
    throw new HttpError(409, `Refusing cleanup: ${repo} ${branch} is not merged into ${baseBranch}.`);
  }
}

async function deleteRemoteBranch(
  fetchImpl: typeof fetch,
  apiBase: string,
  token: string,
  repo: string,
  branch: string,
): Promise<boolean> {
  const { status } = await githubJson(
    fetchImpl,
    apiBase,
    token,
    `/repos/${repo}/git/refs/heads/${encodeBranch(branch)}`,
    { method: 'DELETE' },
  );
  if (status === 204) return true;
  if (status === 404) return false;
  if (status === 422) throw new HttpError(409, `GitHub refused to delete ${repo} ${branch}; it may be protected.`);
  throw new HttpError(502, `GitHub could not delete ${repo} ${branch} (${status}).`);
}

export async function cleanupTaskBranches(input: TaskBranchCleanupInput): Promise<TaskBranchCleanupResult[]> {
  const taskId = validateTaskId(input.taskId);
  const slug = validateTaskSlug(input.slug);
  const mode = input.mode;
  if (mode !== 'merged' && mode !== 'abandon') throw new HttpError(400, 'Cleanup mode must be merged or abandon.');
  const baseBranch = input.baseBranch || 'main';
  if (baseBranch !== 'main' && baseBranch !== 'master') {
    throw new HttpError(400, `Cleanup base branch must be main or master, not ${baseBranch}.`);
  }
  const token = input.token?.trim();
  if (!token) throw new HttpError(409, 'GitHub is not connected; cannot delete remote task branches.');
  const fetchImpl = input.fetchImpl ?? fetch;
  const apiBase = (input.apiBase || 'https://api.github.com').replace(/\/+$/, '');
  if (input.repos.length === 0) return [];

  // Verify every branch and merge state before deleting anything.
  for (const repo of input.repos) {
    verifyTaskBranch(repo.branch, taskId, slug);
    if (mode === 'merged') await assertMerged(fetchImpl, apiBase, token, repo.fullName, baseBranch, repo.branch);
  }

  const results: TaskBranchCleanupResult[] = [];
  for (const repo of input.repos) {
    verifyTaskBranch(repo.branch, taskId, slug);
    const deleted = await deleteRemoteBranch(fetchImpl, apiBase, token, repo.fullName, repo.branch);
    const result = { repo: repo.fullName, branch: repo.branch, remoteDeleted: deleted, alreadyMissing: !deleted };
    results.push(result);
    await input.audit?.({
      action: deleted ? 'delete-remote-branch' : 'remote-branch-missing',
      taskId,
      slug,
      repo: repo.fullName,
      branch: repo.branch,
      mode,
    });
  }
  return results;
}
