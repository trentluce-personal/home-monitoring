import { HttpError } from './validation.ts';

export const ledgerSessionStatuses = ['active', 'idle', 'completed', 'abandoned'] as const;
export type LedgerSessionStatus = (typeof ledgerSessionStatuses)[number];

export const ledgerTaskStatuses = ['active', 'blocked', 'completed', 'abandoned'] as const;
export type LedgerTaskStatus = (typeof ledgerTaskStatuses)[number];

export const ledgerPullRequestStates = ['open', 'closed', 'merged', 'draft'] as const;
export type LedgerPullRequestState = (typeof ledgerPullRequestStates)[number];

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
  tasks?: LedgerTask[];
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
  /** Shared-session fields; only reported when central sessions are on. */
  sessionIds?: string[];
  editorSessionId?: string | null;
  editorSince?: string | null;
}

export interface LedgerSessionInput {
  id: string;
  title: string;
  status: LedgerSessionStatus;
  summary: string;
  workspaceId: string | null;
  agent: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface LedgerTaskInput {
  id?: string;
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
}

export interface LedgerTaskPatch {
  title?: string;
  status?: LedgerTaskStatus;
  summary?: string;
  backlogTaskId?: string | null;
  workspaceId?: string | null;
  blockers?: string[];
  repos?: LedgerRepo[];
  branches?: LedgerBranch[];
  pullRequests?: LedgerPullRequest[];
  artifacts?: LedgerArtifact[];
}

export interface LedgerFilter {
  status?: string;
  repo?: string;
  backlogTaskId?: string;
  sessionId?: string;
  workspaceId?: string;
  limit: number;
}

export interface SessionLedgerStore {
  listSessions(filter?: LedgerFilter): Promise<LedgerSession[]>;
  getSession(id: string): Promise<LedgerSession>;
  upsertSession(input: LedgerSessionInput): Promise<LedgerSession>;
  listTasks(filter?: LedgerFilter): Promise<LedgerTask[]>;
  getTask(id: string): Promise<LedgerTask>;
  upsertTask(input: LedgerTaskInput): Promise<LedgerTask>;
  updateTask(id: string, patch: LedgerTaskPatch): Promise<LedgerTask>;
  /** Chats linked to each task through HAS_TASK. */
  taskSessions(taskIds: string[]): Promise<Map<string, string[]>>;
  linkSession(taskId: string, sessionId: string): Promise<void>;
  /** Atomic: false when a live chat already holds the task. */
  claimEditor(taskId: string, sessionId: string): Promise<boolean>;
  /** A null sessionId frees the task whoever holds it. */
  releaseEditor(taskId: string, sessionId: string | null): Promise<void>;
}

const secretPatterns = [
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /sk-[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
];

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, `${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function assertNoSecrets(value: string, label: string): void {
  if (secretPatterns.some(pattern => pattern.test(value))) {
    throw new HttpError(400, `${label} looks like a secret. Store summaries and references, not credentials.`);
  }
}

function text(value: unknown, label: string, max: number, required = true): string {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `${label} is required.`);
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, `${label} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed && required) throw new HttpError(400, `${label} is required.`);
  if (trimmed.length > max) throw new HttpError(400, `${label} must be at most ${max} characters.`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(trimmed)) {
    throw new HttpError(400, `${label} contains control characters.`);
  }
  assertNoSecrets(trimmed, label);
  return trimmed;
}

function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  const result = text(value, label, max, false);
  return result || null;
}

function enumValue<T extends readonly string[]>(
  value: unknown,
  allowed: T,
  label: string,
  fallback?: T[number],
): T[number] | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value as T[number])) {
    throw new HttpError(400, `${label} must be one of ${allowed.join(', ')}.`);
  }
  return value as T[number];
}

function timestamp(value: unknown, label: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, `${label} must be an ISO timestamp.`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new HttpError(400, `${label} must be an ISO timestamp.`);
  return date.toISOString();
}

function arrayValue(value: unknown, label: string, max: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, `${label} must be an array.`);
  if (value.length > max) throw new HttpError(400, `${label} supports at most ${max} items.`);
  return value;
}

function stringList(value: unknown, label: string, maxItems: number, maxLength: number): string[] {
  return arrayValue(value, label, maxItems).map(item => {
    if (typeof item !== 'string') throw new HttpError(400, `${label} items must be strings.`);
    const trimmed = item.trim();
    if (!trimmed) throw new HttpError(400, `${label} items must not be blank.`);
    if (trimmed.length > maxLength) throw new HttpError(400, `${label} items must be at most ${maxLength} characters.`);
    assertNoSecrets(trimmed, `${label} item`);
    return trimmed;
  });
}

function repoFullName(value: unknown, label: string): string {
  const fullName = text(value, label, 200);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) {
    throw new HttpError(400, `${label} must look like owner/repository.`);
  }
  return fullName;
}

function branchName(value: unknown, label: string): string {
  const name = text(value, label, 200);
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) throw new HttpError(400, `${label} contains invalid characters.`);
  return name;
}

function repoList(value: unknown): LedgerRepo[] {
  return arrayValue(value, 'Repos', 12).map(item => {
    const repo = record(item, 'Repository');
    const fullName = repoFullName(repo.fullName, 'Repository full name');
    const branch = optionalText(repo.branch, 'Repository branch', 200);
    return branch ? { fullName, branch } : { fullName };
  });
}

function branchList(value: unknown): LedgerBranch[] {
  return arrayValue(value, 'Branches', 12).map(item => {
    const branch = record(item, 'Branch');
    return {
      repo: repoFullName(branch.repo, 'Branch repository'),
      name: branchName(branch.name, 'Branch name'),
    };
  });
}

function pullRequestList(value: unknown): LedgerPullRequest[] {
  return arrayValue(value, 'Pull requests', 12).map(item => {
    const pull = record(item, 'Pull request');
    const repo = repoFullName(pull.repo, 'Pull request repository');
    if (typeof pull.number !== 'number' || !Number.isInteger(pull.number) || pull.number < 1 || pull.number > 1_000_000) {
      throw new HttpError(400, 'Pull request number must be a positive integer.');
    }
    const url = optionalText(pull.url, 'Pull request URL', 500);
    if (url && !/^https?:\/\//.test(url)) throw new HttpError(400, 'Pull request URL must start with http:// or https://.');
    const state = (optionalText(pull.state, 'Pull request state', 20) ?? 'open') as LedgerPullRequestState;
    if (!ledgerPullRequestStates.includes(state)) {
      throw new HttpError(400, `Pull request state must be one of ${ledgerPullRequestStates.join(', ')}.`);
    }
    const title = optionalText(pull.title, 'Pull request title', 200);
    return { repo, number: pull.number, state, ...(url ? { url } : {}), ...(title ? { title } : {}) };
  });
}

function artifactList(value: unknown): LedgerArtifact[] {
  return arrayValue(value, 'Artifacts', 20).map(item => {
    const artifact = record(item, 'Artifact');
    const kind = text(artifact.kind, 'Artifact kind', 40);
    const ref = text(artifact.ref, 'Artifact reference', 500);
    const label = optionalText(artifact.label, 'Artifact label', 200);
    const url = optionalText(artifact.url, 'Artifact URL', 500);
    if (url && !/^https?:\/\//.test(url)) throw new HttpError(400, 'Artifact URL must start with http:// or https://.');
    return { kind, ref, ...(label ? { label } : {}), ...(url ? { url } : {}) };
  });
}

function backlogTaskId(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[0-9a-f-]{8,36}$/i.test(value.trim())) {
    throw new HttpError(400, 'Backlog task id must be a full UUID or an 8+ character hex/dash prefix.');
  }
  return value.trim().toLowerCase();
}

function slugFromTitle(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/g, '');
  return slug || 'task';
}

export function validateLedgerSessionInput(value: unknown): LedgerSessionInput {
  const input = record(value, 'Session');
  const id = text(input.id, 'Session id', 100);
  const title = input.title === undefined ? id : text(input.title, 'Session title', 200);
  const status = enumValue(input.status, ledgerSessionStatuses, 'Session status', 'active')!;
  const summary = text(input.summary, 'Session summary', 1000, false);
  return {
    id,
    title,
    status,
    summary,
    workspaceId: optionalText(input.workspaceId, 'Workspace id', 100),
    agent: optionalText(input.agent, 'Agent', 200),
    startedAt: timestamp(input.startedAt, 'startedAt'),
    endedAt: timestamp(input.endedAt, 'endedAt'),
  };
}

export function validateLedgerTaskInput(value: unknown): LedgerTaskInput {
  const input = record(value, 'Task');
  const sessionId = text(input.sessionId, 'Session id', 100);
  const title = text(input.title, 'Task title', 200);
  const slug = input.slug === undefined || input.slug === null || input.slug === ''
    ? slugFromTitle(title)
    : text(input.slug, 'Task slug', 64);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new HttpError(400, 'Task slug must be lowercase words separated by hyphens (max 64 characters).');
  }
  const id = input.id === undefined || input.id === null || input.id === ''
    ? undefined
    : text(input.id, 'Task id', 100);
  return {
    ...(id ? { id } : {}),
    sessionId,
    slug,
    title,
    status: enumValue(input.status, ledgerTaskStatuses, 'Task status', 'active')!,
    summary: text(input.summary, 'Task summary', 2000, false),
    backlogTaskId: backlogTaskId(input.backlogTaskId),
    workspaceId: optionalText(input.workspaceId, 'Workspace id', 100),
    blockers: stringList(input.blockers, 'Blockers', 20, 500),
    repos: repoList(input.repos),
    branches: branchList(input.branches),
    pullRequests: pullRequestList(input.pullRequests),
    artifacts: artifactList(input.artifacts),
  };
}

export function validateLedgerTaskPatch(value: unknown): LedgerTaskPatch {
  const input = record(value, 'Task patch');
  const patch: LedgerTaskPatch = {};
  if ('title' in input) patch.title = text(input.title, 'Task title', 200);
  if ('status' in input) {
    const status = enumValue(input.status, ledgerTaskStatuses, 'Task status');
    if (!status) throw new HttpError(400, 'Task status is required.');
    patch.status = status;
  }
  if ('summary' in input) patch.summary = text(input.summary, 'Task summary', 2000, false);
  if ('backlogTaskId' in input) patch.backlogTaskId = backlogTaskId(input.backlogTaskId);
  if ('workspaceId' in input) patch.workspaceId = optionalText(input.workspaceId, 'Workspace id', 100);
  if ('blockers' in input) patch.blockers = stringList(input.blockers, 'Blockers', 20, 500);
  if ('repos' in input) patch.repos = repoList(input.repos);
  if ('branches' in input) patch.branches = branchList(input.branches);
  if ('pullRequests' in input) patch.pullRequests = pullRequestList(input.pullRequests);
  if ('artifacts' in input) patch.artifacts = artifactList(input.artifacts);
  return patch;
}

export function validateLedgerFilter(query: URLSearchParams, kind: 'session' | 'task'): LedgerFilter {
  const status = query.get('status')?.trim() || undefined;
  if (status) {
    const allowed: readonly string[] = kind === 'session' ? ledgerSessionStatuses : ledgerTaskStatuses;
    if (!allowed.includes(status)) {
      throw new HttpError(400, `Status must be one of ${allowed.join(', ')}.`);
    }
  }
  const repo = query.get('repo')?.trim() || undefined;
  if (repo) repoFullName(repo, 'Repository');
  const sessionId = query.get('sessionId')?.trim() || undefined;
  if (sessionId) text(sessionId, 'Session id', 100);
  const workspaceId = query.get('workspaceId')?.trim() || undefined;
  if (workspaceId) text(workspaceId, 'Workspace id', 100);
  const backlog = backlogTaskId(query.get('backlogTaskId'));
  const limitRaw = query.get('limit')?.trim();
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new HttpError(400, 'Limit must be an integer from 1 to 200.');
  }
  return {
    ...(status ? { status } : {}),
    ...(repo ? { repo } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(backlog ? { backlogTaskId: backlog } : {}),
    limit,
  };
}
