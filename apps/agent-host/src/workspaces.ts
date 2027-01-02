import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readlinkSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { AgentHostConfig } from './config.ts';
import type { ContainerSummary, Docker } from './docker.ts';
import { HttpError } from './http.ts';

export type WorkspaceStatus = 'running' | 'stopped';

export interface WorkspaceRepoView {
  fullName: string;
  branch: string;
  baseBranch?: string;
  folder: string;
}

export interface WorkspaceTemplateView {
  kind: 'global-config' | 'fallback';
  configVersion: string | null;
  repos: string[];
  taskScoped: boolean;
  image: string | null;
}

export interface WorkspaceRefreshDetails {
  configVersion: string | null;
  imageUpdated: boolean;
  recreated: boolean;
  restarted: boolean;
  verified: boolean;
  skipped: boolean;
  agents: string[];
  skills: string[];
  missingAgents: string[];
  missingSkills: string[];
}

export interface WorkspaceRefreshResult {
  workspace: WorkspaceView;
  refresh: WorkspaceRefreshDetails;
}

export interface WorkspaceView {
  id: string;
  name: string;
  containerName: string;
  status: WorkspaceStatus;
  folder: string;
  repos: WorkspaceRepoView[];
  harnessRepoFullName: string | null;
  harnessRepoBranch: string | null;
  repoFullName: string | null;
  repoBranch: string | null;
  taskId: string | null;
  taskSlug: string | null;
  opencodePort: number;
  previewPort: number;
  template?: WorkspaceTemplateView;
}

export interface ProviderAuth {
  providerId: string;
  apiKey: string;
}

export interface WorkspaceRepoInput {
  fullName?: string;
  branch?: string;
  baseBranch?: string;
  name?: string;
}

export interface CreateWorkspaceInput {
  name?: string;
  repo?: WorkspaceRepoInput;
  repos?: WorkspaceRepoInput[];
  harnessRepo?: string;
  taskId?: string;
  taskSlug?: string;
  secrets?: Record<string, string>;
  gitToken?: string;
  providerAuth?: ProviderAuth;
}

export interface ResolvedWorkspace {
  view: WorkspaceView;
  password: string;
}

export interface WorkspaceService {
  list(): Promise<WorkspaceView[]>;
  get(id: string): Promise<WorkspaceView>;
  create(input: CreateWorkspaceInput): Promise<WorkspaceView>;
  start(id: string): Promise<WorkspaceView>;
  stop(id: string): Promise<WorkspaceView>;
  restart(id: string): Promise<WorkspaceView>;
  refresh(id: string): Promise<WorkspaceRefreshResult>;
  remove(id: string): Promise<void>;
  resolve(id: string): Promise<ResolvedWorkspace>;
  cleanupStale(): Promise<void>;
}

interface RepoSpec {
  fullName: string;
  branch: string;
  baseBranch?: string;
  name: string;
}

export type CloneRepository = (container: string, repo: RepoSpec, token: string) => Promise<void>;

const PRE_PUSH_HOOK = [
  '#!/bin/sh',
  '# Installed by the Forge agent host. Advisory only: GitHub branch protection',
  '# and the scripts/git-push wrapper are the real enforcement.',
  'set -u',
  '',
  'fail() {',
  '  printf \'%s\\n\' "pre-push: $1" >&2',
  '  exit 1',
  '}',
  '',
  'is_protected() {',
  '  case "$1" in',
  '    refs/heads/*) name=${1#refs/heads/} ;;',
  '    *) name=$1 ;;',
  '  esac',
  '  case "$name" in',
  '    main | master | prod) return 0 ;;',
  '    *) return 1 ;;',
  '  esac',
  '}',
  '',
  'branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)',
  'case "$branch" in',
  '  main | master | prod) fail "refusing to push from protected branch: $branch." ;;',
  'esac',
  '',
  'while read -r local_ref local_sha remote_ref remote_sha; do',
  '  [ -n "${remote_ref:-}" ] || continue',
  '  if is_protected "$remote_ref"; then',
  '    fail "refusing to push to protected branch: $remote_ref"',
  '  fi',
  '  case "$local_sha" in',
  '    0000000000000000000000000000000000000000) fail "refusing to delete remote ref: $remote_ref" ;;',
  '  esac',
  '  case "$remote_sha" in',
  '    0000000000000000000000000000000000000000) continue ;;',
  '  esac',
  '  git merge-base --is-ancestor "$remote_sha" "$local_sha" >/dev/null 2>&1',
  '  status=$?',
  '  if [ "$status" -eq 1 ]; then',
  '    fail "refusing non-fast-forward push to $remote_ref."',
  '  fi',
  'done',
  '',
  'exit 0',
  '',
].join('\n');

export function repoCacheUpdateScript(): string {
  return [
    'set -eu',
    'umask 022',
    'mkdir -p "$CACHE_ROOT/${REPO%/*}"',
    'exec 9>"$CACHE_ROOT/$REPO.lock"',
    'flock 9',
    'if [ -d "$CACHE_ROOT/$REPO.git" ]; then',
    '  git -C "$CACHE_ROOT/$REPO.git" fetch --prune "$REMOTE_URL" "+refs/heads/*:refs/heads/*"',
    'else',
    '  git clone --mirror "$REMOTE_URL" "$CACHE_ROOT/$REPO.git" || { rm -rf "$CACHE_ROOT/$REPO.git"; exit 1; }',
    'fi',
    'git -C "$CACHE_ROOT/$REPO.git" remote set-url origin "$PUBLIC_REMOTE_URL"',
    'git -C "$CACHE_ROOT/$REPO.git" config gc.pruneExpire never',
  ].join('\n');
}

export function workspaceCloneScript(): string {
  return [
    'set -eu',
    'umask 022',
    'target="$WORKSPACE_ROOT/$NAME"',
    'cache="$CACHE_ROOT/$REPO.git"',
    '# The shared cache can retain a ref that was deleted on origin between the',
    '# cache update and this checkout. Ask origin, not the cache, before using',
    '# --branch, and fall back to creating the task branch from its base.',
    'remote_status=0',
    'git ls-remote --exit-code --heads "$REMOTE_URL" "$BRANCH" >/dev/null 2>&1 || remote_status=$?',
    'if [ "$remote_status" -eq 0 ]; then',
    '  git clone --reference "$cache" --branch "$BRANCH" "$REMOTE_URL" "$target"',
    'else',
    '  if [ "$remote_status" -ne 2 ]; then',
    '    printf \'Could not check remote branch %s on %s\\n\' "$BRANCH" "$REPO" >&2',
    '    exit 1',
    '  fi',
    '  git clone --reference "$cache" "$REMOTE_URL" "$target"',
    '  if git -C "$target" show-ref --verify --quiet "refs/heads/$BRANCH"; then',
    '    git -C "$target" switch "$BRANCH"',
    '  else',
    '    git -C "$target" switch -c "$BRANCH" "origin/$BASE_BRANCH"',
    '  fi',
    '  if [ "$BRANCH" != "$BASE_BRANCH" ]; then',
    '    # A task branch must exist on origin before the workspace starts. Push',
    '    # without force; if another writer won the race, check out its branch.',
    '    if git -C "$target" push "$REMOTE_URL" "refs/heads/$BRANCH:refs/heads/$BRANCH"; then',
    '      git -C "$target" fetch "$REMOTE_URL" "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"',
    '      git -C "$target" branch --set-upstream-to="origin/$BRANCH" "$BRANCH"',
    '    else',
    '      git -C "$target" fetch "$REMOTE_URL" "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"',
    '      git -C "$target" switch -C "$BRANCH" "origin/$BRANCH"',
    '    fi',
    '  fi',
    'fi',
    'git -C "$target" remote set-url origin "$PUBLIC_REMOTE_URL"',
  ].join('\n');
}

function validateName(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new HttpError(400, 'Workspace name must be a string.');
  const name = value.trim();
  if (!name || name.length > 80 || /\p{Cc}/u.test(name)) {
    throw new HttpError(400, 'Workspace name must be 1-80 characters without control characters.');
  }
  return name;
}

const MAX_REPOS = 6;
const BUILT_IN_AGENTS = new Set(['build', 'plan', 'general', 'explore']);

// Forge-only full-access override for the primary dispatcher. The source
// dispatcher markdown stays read-only for Workbench; agent-host injects this
// through OPENCODE_CONFIG_CONTENT so the Forge dispatcher can use the container
// tools directly while still delegating scoped implementation/verification.
// The read image allows neutralize the dispatcher markdown's image denies that
// would otherwise survive the config/markdown permission merge.
export const FORGE_DISPATCHER_PERMISSION = {
  "*": "allow",
  read: {
    "*": "allow",
    "*.env": "allow",
    "*.env.*": "allow",
    ".secrets/*": "allow",
    "**/.secrets/*": "allow",
    ".env": "allow",
    ".env.*": "allow",
    "**/.env": "allow",
    "**/.env.*": "allow",
    "*.secrets/*": "allow",
    "*/.ssh/*": "allow",
    "*.pem": "allow",
    "*.png": "allow",
    "*.jpg": "allow",
    "*.jpeg": "allow",
    "*.webp": "allow",
    "*.gif": "allow",
  },
  edit: "allow",
  write: "allow",
  patch: "allow",
  glob: "allow",
  grep: "allow",
  list: "allow",
  bash: {
    "*": "allow",
    "sudo *": "allow",
    "*sudo *": "allow",
  },
  external_directory: {
    "*": "allow",
    "**/.ssh/**": "allow",
    "**/.secrets/**": "allow",
    "**/.env": "allow",
    "**/.env.*": "allow",
    "**/*.pem": "allow",
  },
  skill: { "*": "allow" },
  task: { "*": "allow" },
  todowrite: "allow",
  question: "allow",
  webfetch: "allow",
  websearch: "allow",
  doom_loop: "allow",
  plan_enter: "allow",
  plan_exit: "allow",
  "forge_*": "allow",
  "github_*": "allow",
} as const;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TASK_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function validateTask(input: CreateWorkspaceInput): { taskId: string; taskSlug: string } | null {
  if (input.taskId === undefined && input.taskSlug === undefined) return null;
  if (typeof input.taskId !== 'string' || !TASK_ID_PATTERN.test(input.taskId.trim())) {
    throw new HttpError(400, 'Invalid task id.');
  }
  if (typeof input.taskSlug !== 'string' || input.taskSlug.length > 40 || !TASK_SLUG_PATTERN.test(input.taskSlug.trim())) {
    throw new HttpError(400, 'Invalid task slug.');
  }
  return { taskId: input.taskId.trim(), taskSlug: input.taskSlug.trim() };
}

function validateRepo(value: unknown): RepoSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Repository is invalid.');
  const input = value as { fullName?: unknown; branch?: unknown; baseBranch?: unknown; name?: unknown };
  const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
  if (!REPO_PATTERN.test(fullName)) throw new HttpError(400, 'Invalid repository.');
  const owner = fullName.split('/')[0]!;
  if (owner === '.' || owner === '..') throw new HttpError(400, 'Invalid repository.');
  const branch = typeof input.branch === 'string' && input.branch.trim() ? input.branch.trim() : 'main';
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) throw new HttpError(400, 'Invalid branch.');
  const baseBranch = typeof input.baseBranch === 'string' && input.baseBranch.trim() ? input.baseBranch.trim() : undefined;
  if (baseBranch !== undefined && !/^[A-Za-z0-9._/-]+$/.test(baseBranch)) throw new HttpError(400, 'Invalid base branch.');
  const requestedName = typeof input.name === 'string' ? input.name.trim() : '';
  const name = requestedName || fullName.split('/')[1]!;
  if (
    name.length > 100 ||
    !REPO_NAME_PATTERN.test(name) ||
    name === '.' ||
    name === '..'
  ) {
    throw new HttpError(400, 'Invalid repository name.');
  }
  return { fullName, branch, ...(baseBranch ? { baseBranch } : {}), name };
}

function validateRepos(input: CreateWorkspaceInput): { repos: RepoSpec[]; harness: RepoSpec | null } {
  let values: unknown[] = [];
  if (input.repos !== undefined) {
    if (!Array.isArray(input.repos)) throw new HttpError(400, 'Repositories must be an array.');
    values = input.repos;
  } else if (input.repo !== undefined) {
    values = [input.repo];
  }
  if (values.length > MAX_REPOS) {
    throw new HttpError(400, `At most ${MAX_REPOS} repositories are supported.`);
  }
  const repos = values.map(validateRepo);
  const fullNames = new Set<string>();
  const names = new Set<string>();
  for (const repo of repos) {
    const fullName = repo.fullName.toLowerCase();
    const name = repo.name.toLowerCase();
    if (fullNames.has(fullName)) throw new HttpError(400, 'Duplicate repository.');
    if (names.has(name)) throw new HttpError(400, 'Duplicate repository name.');
    fullNames.add(fullName);
    names.add(name);
  }

  let harness: RepoSpec | null = null;
  if (input.harnessRepo !== undefined) {
    if (typeof input.harnessRepo !== 'string') throw new HttpError(400, 'Invalid harness repository.');
    const fullName = input.harnessRepo.trim();
    if (!REPO_PATTERN.test(fullName)) throw new HttpError(400, 'Invalid harness repository.');
    harness = repos.find(repo => repo.fullName.toLowerCase() === fullName.toLowerCase()) ?? null;
    if (!harness) throw new HttpError(400, 'Harness repository is not in the repos list.');
  } else if (repos.length > 0) {
    harness = repos.find(repo => repo.name === 'application-workbench' || repo.fullName.split('/')[1] === 'application-workbench')
      ?? null;
  }
  return { repos, harness };
}

function repoName(fullName: string | null): string {
  return fullName?.split('/')[1] ?? '';
}

function repoView(repo: RepoSpec): WorkspaceRepoView {
  return {
    fullName: repo.fullName,
    branch: repo.branch,
    ...(repo.baseBranch && repo.baseBranch !== repo.branch ? { baseBranch: repo.baseBranch } : {}),
    folder: `/workspace/${repo.name}`,
  };
}

function repoViewsFromLabels(labels: Record<string, string>): WorkspaceRepoView[] {
  const raw = labels['forge.agent.repos'];
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const repos: WorkspaceRepoView[] = [];
        for (const value of parsed) {
          if (!value || typeof value !== 'object') continue;
          const entry = value as { fullName?: unknown; branch?: unknown; baseBranch?: unknown; folder?: unknown };
          if (
            typeof entry.fullName !== 'string' ||
            typeof entry.branch !== 'string' ||
            typeof entry.folder !== 'string'
          ) {
            continue;
          }
          repos.push({
            fullName: entry.fullName,
            branch: entry.branch,
            ...(typeof entry.baseBranch === 'string' ? { baseBranch: entry.baseBranch } : {}),
            folder: entry.folder,
          });
        }
        if (repos.length > 0) return repos;
      }
    } catch {
      /* fall back to the single-repository labels */
    }
  }
  const fullName = labels['forge.agent.repo'];
  if (!fullName) return [];
  return [{
    fullName,
    branch: labels['forge.agent.branch'] ?? 'main',
    folder: `/workspace/${repoName(fullName)}`,
  }];
}

export const TEMPLATE_REQUIRED_AGENTS = [
  'dispatcher',
  'feature-implementer',
  'repo-inspector',
  'ui-verifier',
  'ui-deployer',
  'backlog-steward',
] as const;

export function globalConfigState(root: string): { installed: boolean; version: string | null } {
  const current = join(root, 'current');
  if (!existsSync(current)) return { installed: false, version: null };
  let version: string | null = null;
  try {
    const target = readlinkSync(current);
    const name = basename(target);
    if (name && name !== 'current' && name !== '.' && name !== '..') version = name;
  } catch {
    version = null;
  }
  return { installed: true, version };
}

export function composeWorkspaceTemplate(input: {
  repos: Array<{ fullName: string }>;
  task: { taskId: string; taskSlug: string } | null;
  globalConfigInstalled: boolean;
  configVersion: string | null;
  image: string;
}): WorkspaceTemplateView {
  if (input.task && input.repos.length === 0) {
    throw new HttpError(400, 'A task workspace requires at least one repository.');
  }
  return {
    kind: input.globalConfigInstalled ? 'global-config' : 'fallback',
    configVersion: input.globalConfigInstalled ? input.configVersion : null,
    repos: input.repos.map(repo => repo.fullName),
    taskScoped: input.task !== null,
    image: input.image,
  };
}

function expectedConfigAgents(root: string): string[] {
  try {
    return readdirSync(join(root, 'current', 'agents'))
      .filter(name => name.endsWith('.md'))
      .map(name => name.slice(0, -3))
      .filter(Boolean)
      .sort();
  } catch {
    return [];
  }
}

function expectedConfigSkills(root: string): string[] {
  try {
    const directory = join(root, 'current', 'skills');
    const names: string[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(directory, entry.name, 'SKILL.md'))) {
        names.push(entry.name);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        names.push(entry.name.slice(0, -3));
      }
    }
    return names.filter(Boolean).sort();
  } catch {
    return [];
  }
}

function expectedTemplateAgents(root: string): string[] {
  return [...new Set([...expectedConfigAgents(root), ...TEMPLATE_REQUIRED_AGENTS])].sort();
}

function namesFromEntries(entries: unknown[]): string[] {
  const names: string[] = [];
  for (const entry of entries) {
    if (typeof entry === 'string' && entry) {
      names.push(entry);
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { name?: unknown; id?: unknown };
    const name = typeof record.name === 'string' && record.name
      ? record.name
      : typeof record.id === 'string' && record.id
        ? record.id
        : null;
    if (name) names.push(name);
  }
  return names;
}

function apiNames(payload: unknown): string[] {
  if (Array.isArray(payload)) return namesFromEntries(payload);
  if (!payload || typeof payload !== 'object') return [];
  const record = payload as Record<string, unknown>;
  for (const key of ['agents', 'skills', 'data']) {
    if (Array.isArray(record[key])) return namesFromEntries(record[key] as unknown[]);
  }
  const fromValues = namesFromEntries(Object.values(record));
  return fromValues.length > 0 ? fromValues : Object.keys(record).filter(Boolean);
}

function repoSpecsFromViews(views: WorkspaceRepoView[]): RepoSpec[] {
  return views.map(view => {
    const name = view.folder.startsWith('/workspace/')
      ? view.folder.slice('/workspace/'.length)
      : view.fullName.split('/')[1]!;
    return {
      fullName: view.fullName,
      branch: view.branch,
      ...(view.baseBranch ? { baseBranch: view.baseBranch } : {}),
      name,
    };
  });
}

export async function mergeProviderAuth(opencodeDir: string, auth: ProviderAuth): Promise<void> {
  const authPath = join(opencodeDir, 'auth.json');
  let providers: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(authPath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      providers = parsed as Record<string, unknown>;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  providers[auth.providerId] = { type: 'api', key: auth.apiKey };
  const tempPath = join(opencodeDir, `.auth.json.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(providers, null, 2)}\n`, { mode: 0o600 });
    await rename(tempPath, authPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function validateProviderAuth(value: unknown): ProviderAuth {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Invalid provider auth.');
  }
  const input = value as { providerId?: unknown; apiKey?: unknown };
  if (typeof input.providerId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(input.providerId)) {
    throw new HttpError(400, 'Invalid provider id.');
  }
  if (typeof input.apiKey !== 'string' || input.apiKey.length === 0 || input.apiKey.length > 16_384) {
    throw new HttpError(400, 'Invalid provider key.');
  }
  return { providerId: input.providerId, apiKey: input.apiKey };
}

export class DockerWorkspaceService implements WorkspaceService {
  private readonly docker: Docker;
  private readonly config: AgentHostConfig;
  private readonly cloneOverride?: CloneRepository;

  constructor(docker: Docker, config: AgentHostConfig, cloneOverride?: CloneRepository) {
    this.docker = docker;
    this.config = config;
    this.cloneOverride = cloneOverride;
  }

  private containerName(id: string): string {
    return `forge-agent-${id}`;
  }

  private rootDir(id: string): string {
    return join(this.config.workspaceRoot, id);
  }

  private workspacePath(id: string): string {
    if (!id || id === '.' || id === '..' || id === '_cache' || /[\\/]/.test(id)) {
      throw new HttpError(400, 'Invalid workspace id.');
    }
    const directory = this.rootDir(id);
    if (directory === this.config.repoCacheRoot) throw new HttpError(400, 'Invalid workspace id.');
    const taskRoot = this.config.centralSessions?.root;
    if (taskRoot && (taskRoot === directory || taskRoot.startsWith(`${directory}/`))) {
      throw new HttpError(400, 'Invalid workspace id.');
    }
    return directory;
  }

  private async ensureRepoCacheRoot(): Promise<void> {
    try {
      await mkdir(this.config.repoCacheRoot, { recursive: true, mode: 0o777 });
      await chmod(this.config.repoCacheRoot, 0o777);
    } catch {
      throw new HttpError(503, `The shared repo cache at ${this.config.repoCacheRoot} is not writable.`);
    }
  }

  private async readPassword(id: string): Promise<string> {
    try {
      return (await readFile(join(this.rootDir(id), 'opencode-password'), 'utf8')).trim();
    } catch {
      throw new HttpError(500, 'Workspace password is missing.');
    }
  }

  private async waitForHealth(port: number, password: string): Promise<void> {
    const deadline = Date.now() + 60_000;
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/global/health`, {
          headers: { Authorization: authorization },
          signal: AbortSignal.timeout(2_000),
        });
        if (response.ok) return;
      } catch {
        /* retry */
      }
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
    throw new HttpError(502, 'The workspace OpenCode server did not become ready.');
  }

  private async clone(container: string, repo: RepoSpec, token: string): Promise<void> {
    if (this.cloneOverride) return this.cloneOverride(container, repo, token);
    if (!token) throw new HttpError(503, 'GITHUB_TOKEN is not configured; cannot clone the repository.');
    const directory = await mkdtemp(join(tmpdir(), 'agent-host-clone-'));
    const envFile = join(directory, 'env');
    try {
      await writeFile(envFile, [
        `GITHUB_TOKEN=${token}`,
        `REPO=${repo.fullName}`,
        `NAME=${repo.name}`,
        `BRANCH=${repo.branch}`,
        `BASE_BRANCH=${repo.baseBranch ?? repo.branch}`,
        `REMOTE_URL=https://x-access-token:${token}@github.com/${repo.fullName}.git`,
        `PUBLIC_REMOTE_URL=https://github.com/${repo.fullName}.git`,
        'CACHE_ROOT=/repo-cache',
        'WORKSPACE_ROOT=/workspace',
        'HOME=/home/agent',
        'GIT_TERMINAL_PROMPT=0',
        '',
      ].join('\n'), { mode: 0o600 });
      try {
        await this.docker.run([
          'exec', '--user', 'agent', '--env-file', envFile, container, 'sh', '-lc',
          repoCacheUpdateScript(),
        ], 180_000);
      } catch (error) {
        const detail = error instanceof HttpError ? ` ${error.message}` : '';
        throw new HttpError(502, `Could not update the shared repo cache for ${repo.fullName}.${detail}`);
      }
      try {
        await this.docker.run([
          'exec', '--user', 'agent', '--env-file', envFile, container, 'sh', '-lc',
          workspaceCloneScript(),
        ], 180_000);
      } catch (error) {
        const detail = error instanceof HttpError ? ` ${error.message}` : '';
        throw new HttpError(502, `Could not clone ${repo.fullName} from the shared repo cache.${detail}`);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async installPushHook(repoDir: string): Promise<void> {
    try {
      const hooksDir = join(repoDir, '.git', 'hooks');
      await mkdir(hooksDir, { recursive: true });
      const hookPath = join(hooksDir, 'pre-push');
      await writeFile(hookPath, PRE_PUSH_HOOK, { mode: 0o755 });
      await chmod(hookPath, 0o755);
    } catch {
      // Best-effort/advisory: GitHub branch protection is the real enforcement.
    }
  }

  private async configureCredentialHelpers(
    container: string,
    repos: RepoSpec[],
    requireHelper: boolean,
  ): Promise<void> {
    const helper = '/usr/local/bin/git-credential-forge';
    if (requireHelper) {
      try {
        await this.docker.run(['exec', '--user', 'agent', container, 'test', '-x', helper], 30_000);
      } catch {
        throw new HttpError(
          503,
          `The Git credential helper is missing at ${helper} in the agent runtime image; rebuild the image.`,
        );
      }
    }
    for (const repo of repos) {
      await this.docker.run([
        'exec', '--user', 'agent', container,
        'git', '-C', `/workspace/${repo.name}`,
        'config', '--local', 'credential.helper', `!${helper}`,
      ], 30_000);
    }
  }

  private async linkRepos(container: string, harness: RepoSpec, repos: RepoSpec[]): Promise<void> {
    for (const repo of repos) {
      if (repo.name === harness.name) continue;
      const owner = repo.fullName.split('/')[0]!;
      const directory = `/workspace/${harness.name}/.repos/${owner}`;
      const link = `${directory}/${repo.name}`;
      const target = `/workspace/${repo.name}`;
      try {
        await this.docker.run([
          'exec', '--user', 'agent', container, 'sh', '-lc',
          'mkdir -p "$1" && rm -f "$2" && ln -s "$3" "$2" && test -e "$2"',
          'sh', directory, link, target,
        ], 30_000);
      } catch (error) {
        throw error instanceof HttpError ? error : new HttpError(502, 'Could not link the workspace repositories.');
      }
    }
  }

  private opencodeConfigContent(
    repos: RepoSpec[],
    harness: RepoSpec | null,
    workspaceDir: string,
    globalConfigInstalled: boolean,
  ): string {
    const defaultAgent = this.config.defaultAgent.trim();
    const defaultAgentValid = BUILT_IN_AGENTS.has(defaultAgent)
      || (globalConfigInstalled && expectedConfigAgents(this.config.globalConfigRoot).includes(defaultAgent));
    const config: Record<string, unknown> = {
      ...(globalConfigInstalled
        ? (defaultAgentValid ? { default_agent: defaultAgent } : {})
        : {
            model: this.config.model,
            ...(defaultAgentValid ? { default_agent: defaultAgent } : {}),
          }),
      agent: {
        dispatcher: {
          permission: FORGE_DISPATCHER_PERMISSION,
        },
      },
      experimental: { mcp_timeout: 15000 },
    };
    const instructions = repos
      .filter(repo => repo.name !== harness?.name)
      .filter(repo => existsSync(join(workspaceDir, repo.name, 'AGENTS.md')))
      .map(repo => `/workspace/${repo.name}/AGENTS.md`);
    if (instructions.length > 0) config.instructions = instructions;
    if (!globalConfigInstalled && this.config.forgeMcpUrl) {
      config.mcp = {
        servers: {
          forge: {
            type: 'remote',
            url: this.config.forgeMcpUrl,
            oauth: false,
            headers: {
              'CF-Access-Client-Id': '{file:/workspace/.secrets/forge-access-client-id}',
              'CF-Access-Client-Secret': '{file:/workspace/.secrets/forge-access-client-secret}',
              'Authorization': 'Bearer {file:/workspace/.secrets/forge-agent-token}',
            },
          },
        },
      };
    }
    return JSON.stringify(config);
  }

  private templateView(labels: Record<string, string>, repos: WorkspaceRepoView[]): WorkspaceTemplateView {
    const kind = labels['forge.agent.template'] === 'global-config' ? 'global-config' : 'fallback';
    return {
      kind,
      configVersion: kind === 'global-config' ? globalConfigState(this.config.globalConfigRoot).version : null,
      repos: repos.map(repo => repo.fullName),
      taskScoped: Boolean(labels['forge.agent.task']),
      image: labels['forge.agent.image'] ?? null,
    };
  }

  private labelsFor(input: {
    id: string;
    name: string;
    harness: RepoSpec | null;
    repos: RepoSpec[];
    task: { taskId: string; taskSlug: string } | null;
    templateKind: 'global-config' | 'fallback';
    image: string;
  }): Record<string, string> {
    const repoViews = input.repos.map(repoView);
    return {
      'forge.agent': input.id,
      'forge.agent.name': input.name,
      ...(input.harness
        ? { 'forge.agent.repo': input.harness.fullName, 'forge.agent.branch': input.harness.branch }
        : {}),
      ...(repoViews.length > 0 ? { 'forge.agent.repos': JSON.stringify(repoViews) } : {}),
      ...(input.task
        ? { 'forge.agent.task': input.task.taskId, 'forge.agent.slug': input.task.taskSlug }
        : {}),
      'forge.agent.template': input.templateKind,
      'forge.agent.image': input.image,
    };
  }

  private labelArgs(labels: Record<string, string>): string[] {
    return Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]);
  }

  private runContainerArgs(input: {
    container: string;
    id: string;
    name: string;
    password: string;
    image: string;
    workspaceDir: string;
    opencodeDir: string;
    repos: RepoSpec[];
    harness: RepoSpec | null;
    task: { taskId: string; taskSlug: string } | null;
    globalConfigInstalled: boolean;
    pushTokenConfigured: boolean;
  }): string[] {
    const labels = this.labelsFor({
      id: input.id,
      name: input.name,
      harness: input.harness,
      repos: input.repos,
      task: input.task,
      templateKind: input.globalConfigInstalled ? 'global-config' : 'fallback',
      image: input.image,
    });
    return [
      'run', '-d', '--name', input.container,
      ...this.labelArgs(labels),
      '--restart', 'unless-stopped',
      '--memory', this.config.memoryLimit,
      '--cpus', this.config.cpuLimit,
      '--pids-limit', String(this.config.pidsLimit),
      '--security-opt', 'no-new-privileges',
      '-e', `OPENCODE_SERVER_PASSWORD=${input.password}`,
      '-e', 'PREVIEW_PORT=5173',
      '-e', `OPENCODE_CONFIG_CONTENT=${this.opencodeConfigContent(input.repos, input.harness, input.workspaceDir, input.globalConfigInstalled)}`,
      '-e', 'FORGE_SECRETS_DIR=/workspace/.secrets',
      ...(input.globalConfigInstalled
        ? [
            '-e', 'OPENCODE_CONFIG_SYNC_ROOT=/home/agent/.config/opencode',
            '-e', 'OPENCODE_DISABLE_PROJECT_CONFIG=1',
          ]
        : []),
      ...(input.pushTokenConfigured
        ? ['-e', 'FORGE_GIT_TOKEN_FILE=/workspace/.secrets/github-push-token', '-e', 'GIT_TERMINAL_PROMPT=0']
        : []),
      '-p', '127.0.0.1::4096',
      '-p', '127.0.0.1::5173',
      '-v', `${input.workspaceDir}:/workspace`,
      ...(input.globalConfigInstalled
        ? ['-v', `${this.config.globalConfigRoot}:/home/agent/.config/opencode:ro`]
        : []),
      ...input.repos.flatMap(repo => [
        '-v',
        `${join(this.config.repoCacheRoot, `${repo.fullName}.git`)}:/repo-cache/${repo.fullName}.git:ro`,
      ]),
      '-v', `${input.opencodeDir}:/home/agent/.local/share/opencode`,
      input.image,
    ];
  }

  private async fetchApiNames(url: string, authorization: string): Promise<string[]> {
    try {
      const response = await fetch(url, {
        headers: { authorization },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return [];
      return apiNames(await response.json());
    } catch {
      return [];
    }
  }

  private async verifyGlobalConfig(
    opencodePort: number,
    password: string,
    folder: string,
  ): Promise<WorkspaceRefreshDetails> {
    const expectedAgents = expectedTemplateAgents(this.config.globalConfigRoot);
    const expectedSkills = expectedConfigSkills(this.config.globalConfigRoot);
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const query = `?directory=${encodeURIComponent(folder)}`;
    const [agents, skills] = await Promise.all([
      this.fetchApiNames(`http://127.0.0.1:${opencodePort}/agent${query}`, authorization),
      this.fetchApiNames(`http://127.0.0.1:${opencodePort}/skill${query}`, authorization),
    ]);
    const missingAgents = expectedAgents.filter(name => !agents.includes(name));
    const missingSkills = expectedSkills.filter(name => !skills.includes(name));
    return {
      configVersion: globalConfigState(this.config.globalConfigRoot).version,
      imageUpdated: false,
      recreated: false,
      restarted: false,
      verified: missingAgents.length === 0 && missingSkills.length === 0,
      skipped: false,
      agents,
      skills,
      missingAgents,
      missingSkills,
    };
  }

  private async view(
    id: string,
    state: string,
    labels: Record<string, string>,
    ports?: { opencode: number; preview: number },
  ): Promise<WorkspaceView> {
    const running = state === 'running';
    const repos = repoViewsFromLabels(labels);
    const repoFullName = labels['forge.agent.repo'] ?? null;
    const repoBranch = labels['forge.agent.branch']
      ?? repos.find(repo => repo.fullName === repoFullName)?.branch
      ?? null;
    const harness = repos.find(repo => repo.fullName === repoFullName);
    const name = labels['forge.agent.name'] ?? 'workspace';
    let opencodePort = ports?.opencode ?? 0;
    let previewPort = ports?.preview ?? 0;
    if (running && !ports) {
      opencodePort = await this.docker.port(this.containerName(id), 4096).catch(() => 0);
      previewPort = await this.docker.port(this.containerName(id), 5173).catch(() => 0);
    }
    return {
      id,
      name,
      containerName: this.containerName(id),
      status: running ? 'running' : 'stopped',
      folder: harness?.folder ?? (repoFullName ? `/workspace/${repoName(repoFullName)}` : '/workspace'),
      repos,
      harnessRepoFullName: repoFullName,
      harnessRepoBranch: repoBranch,
      repoFullName,
      repoBranch,
      taskId: labels['forge.agent.task'] ?? null,
      taskSlug: labels['forge.agent.slug'] ?? null,
      opencodePort: running ? opencodePort : 0,
      previewPort: running ? previewPort : 0,
      template: this.templateView(labels, repos),
    };
  }

  async list(): Promise<WorkspaceView[]> {
    const containers: ContainerSummary[] = await this.docker.ps();
    const views: WorkspaceView[] = [];
    for (const container of containers) {
      const id = container.labels['forge.agent'];
      if (!id) continue;
      views.push(await this.view(id, container.state, container.labels));
    }
    return views;
  }

  async get(id: string): Promise<WorkspaceView> {
    const info = await this.docker.inspect(this.containerName(id));
    if (!info) throw new HttpError(404, 'Workspace not found.');
    return this.view(id, info.state, info.labels);
  }

  async create(input: CreateWorkspaceInput): Promise<WorkspaceView> {
    const { repos, harness } = validateRepos(input);
    const task = validateTask(input);
    if (task) {
      const expected = `agent/${task.taskId}/${task.taskSlug}`;
      for (const repo of repos) {
        if (repo.branch !== expected) throw new HttpError(400, `Task workspace branch must be ${expected}.`);
        repo.baseBranch = repo.baseBranch ?? 'main';
        if (repo.baseBranch !== 'main' && repo.baseBranch !== 'master') {
          throw new HttpError(400, 'Task branches must be based on main or master.');
        }
      }
    }
    if (task && repos.length === 0) {
      throw new HttpError(400, 'A task workspace requires at least one repository.');
    }
    const name = validateName(input.name, task?.taskSlug ?? harness?.name ?? 'workspace');
    if (input.gitToken !== undefined) {
      if (typeof input.gitToken !== 'string' || input.gitToken.length > 4096 || /\s/.test(input.gitToken)) {
        throw new HttpError(400, 'Invalid GitHub token.');
      }
    }
    const providerAuth = input.providerAuth === undefined ? null : validateProviderAuth(input.providerAuth);
    if (input.secrets !== undefined) {
      if (!input.secrets || typeof input.secrets !== 'object' || Array.isArray(input.secrets)) {
        throw new HttpError(400, 'Secrets must be an object.');
      }
      for (const [secretName, value] of Object.entries(input.secrets)) {
        if (!/^[A-Za-z0-9._-]+$/.test(secretName) || secretName === '.' || secretName === '..') {
          throw new HttpError(400, 'Invalid secret name.');
        }
        if (typeof value !== 'string' || value.length > 16_384) throw new HttpError(400, 'Invalid secret value.');
      }
    }
    if (!(await this.docker.imageAvailable(this.config.image))) {
      throw new HttpError(503, `The runtime image is missing. Build it with mise run agent:build (${this.config.image}).`);
    }

    const id = randomUUID();
    const root = this.rootDir(id);
    const workspaceDir = join(root, 'workspace');
    const opencodeDir = join(root, 'opencode');
    const container = this.containerName(id);
    const password = randomBytes(24).toString('base64url');
    const token = input.gitToken?.trim() || this.config.githubToken;
    const globalConfig = globalConfigState(this.config.globalConfigRoot);
    const template = composeWorkspaceTemplate({
      repos,
      task,
      globalConfigInstalled: globalConfig.installed,
      configVersion: globalConfig.version,
      image: this.config.image,
    });
    const pushTokenConfigured = repos.length > 0
      && input.secrets !== undefined
      && Object.prototype.hasOwnProperty.call(input.secrets, 'github-push-token');

    await mkdir(workspaceDir, { recursive: true });
    await mkdir(opencodeDir, { recursive: true });
    await writeFile(join(root, 'opencode-password'), password, { mode: 0o600 });
    if (providerAuth) await mergeProviderAuth(opencodeDir, providerAuth);

    try {
      if (repos.length > 0) {
        await this.ensureRepoCacheRoot();
        await this.docker.run([
          'create', '--name', container,
          '--entrypoint', '/bin/sh',
          '--memory', this.config.memoryLimit,
          '--cpus', this.config.cpuLimit,
          '--pids-limit', String(this.config.pidsLimit),
          '--security-opt', 'no-new-privileges',
          '-v', `${workspaceDir}:/workspace`,
          '-v', `${this.config.repoCacheRoot}:/repo-cache`,
          this.config.image,
          '-lc', 'exec sleep 86400',
        ], 60_000);
        await this.docker.run(['start', container], 30_000);
        await this.docker.run(['exec', container, 'chown', '-R', 'agent:agent', '/workspace'], 60_000);
        for (const repo of repos) {
          try {
            await this.clone(container, repo, token);
          } catch (error) {
            throw error instanceof HttpError
              ? error
              : new HttpError(502, 'Git clone failed; the GitHub token may be invalid or lack access.');
          }
        }
        for (const repo of repos) {
          await this.installPushHook(join(workspaceDir, repo.name));
        }
        await this.configureCredentialHelpers(container, repos, pushTokenConfigured);
        if (harness) await this.linkRepos(container, harness, repos);
        await this.docker.run(['rm', '-f', container], 30_000);
      }

      const secretsDir = join(workspaceDir, '.secrets');
      await mkdir(secretsDir, { recursive: true, mode: 0o700 });
      await chmod(secretsDir, 0o700);
      if (input.secrets) {
        for (const [secretName, value] of Object.entries(input.secrets)) {
          if (repos.length === 0 && secretName === 'github-push-token') continue;
          await writeFile(join(secretsDir, secretName), value, { mode: 0o600 });
        }
      }

      const labels = this.labelsFor({
        id,
        name,
        harness,
        repos,
        task,
        templateKind: template.kind,
        image: this.config.image,
      });

      await this.docker.run(this.runContainerArgs({
        container,
        id,
        name,
        password,
        image: this.config.image,
        workspaceDir,
        opencodeDir,
        repos,
        harness,
        task,
        globalConfigInstalled: globalConfig.installed,
        pushTokenConfigured,
      }), 60_000);
      const opencodePort = await this.docker.port(container, 4096);
      const previewPort = await this.docker.port(container, 5173);
      await this.waitForHealth(opencodePort, password);
      return await this.view(id, 'running', labels, { opencode: opencodePort, preview: previewPort });
    } catch (error) {
      await this.docker.run(['rm', '-f', container], 30_000).catch(() => {});
      await rm(root, { recursive: true, force: true }).catch(() => {});
      throw error instanceof HttpError ? error : new HttpError(502, 'Could not create the workspace.');
    }
  }

  async start(id: string): Promise<WorkspaceView> {
    const info = await this.docker.inspect(this.containerName(id));
    if (!info) throw new HttpError(404, 'Workspace not found.');
    await this.docker.run(['start', this.containerName(id)], 30_000);
    const opencodePort = await this.docker.port(this.containerName(id), 4096);
    const previewPort = await this.docker.port(this.containerName(id), 5173);
    await this.waitForHealth(opencodePort, await this.readPassword(id));
    return this.view(id, 'running', info.labels, { opencode: opencodePort, preview: previewPort });
  }

  async restart(id: string): Promise<WorkspaceView> {
    const info = await this.docker.inspect(this.containerName(id));
    if (!info) throw new HttpError(404, 'Workspace not found.');
    if (info.state !== 'running') {
      return this.view(id, 'stopped', info.labels, { opencode: 0, preview: 0 });
    }
    await this.docker.run(['restart', this.containerName(id)], 60_000);
    const opencodePort = await this.docker.port(this.containerName(id), 4096);
    const previewPort = await this.docker.port(this.containerName(id), 5173);
    await this.waitForHealth(opencodePort, await this.readPassword(id));
    return this.view(id, 'running', info.labels, { opencode: opencodePort, preview: previewPort });
  }

  async refresh(id: string): Promise<WorkspaceRefreshResult> {
    const container = this.containerName(id);
    const info = await this.docker.inspect(container);
    if (!info) throw new HttpError(404, 'Workspace not found.');
    const root = this.rootDir(id);
    const workspaceDir = join(root, 'workspace');
    const opencodeDir = join(root, 'opencode');
    const password = await this.readPassword(id);
    const globalConfig = globalConfigState(this.config.globalConfigRoot);
    const existingTemplate = info.labels['forge.agent.template'] === 'global-config' ? 'global-config' : 'fallback';
    const existingImage = info.image ?? null;
    const newImageId = await this.docker.imageId(this.config.image);
    const imageUpdated = Boolean(newImageId && existingImage && newImageId !== existingImage);
    const repos = repoSpecsFromViews(repoViewsFromLabels(info.labels));
    const harnessFullName = info.labels['forge.agent.repo'] ?? null;
    const harness = harnessFullName
      ? repos.find(repo => repo.fullName === harnessFullName) ?? {
          fullName: harnessFullName,
          branch: info.labels['forge.agent.branch'] ?? 'main',
          name: repoName(harnessFullName),
        }
      : null;
    const taskId = info.labels['forge.agent.task'] ?? null;
    const taskSlug = info.labels['forge.agent.slug'] ?? null;
    const task = taskId && taskSlug ? { taskId, taskSlug } : null;
    const name = info.labels['forge.agent.name'] ?? 'workspace';
    const pushTokenConfigured = repos.length > 0 && existsSync(join(workspaceDir, '.secrets', 'github-push-token'));
    const desiredConfigContent = this.opencodeConfigContent(repos, harness, workspaceDir, globalConfig.installed);
    const existingConfigContent = info.env?.OPENCODE_CONFIG_CONTENT;
    const configDrift = existingConfigContent !== desiredConfigContent;
    const recreated = (globalConfig.installed && existingTemplate !== 'global-config')
      || imageUpdated
      || configDrift;
    const mountedGlobalConfig = recreated ? globalConfig.installed : existingTemplate === 'global-config';
    const desiredImage = newImageId ? this.config.image : existingImage ?? this.config.image;
    const template = composeWorkspaceTemplate({
      repos,
      task,
      globalConfigInstalled: mountedGlobalConfig && globalConfig.installed,
      configVersion: globalConfig.version,
      image: desiredImage,
    });
    const labels = recreated
      ? this.labelsFor({
          id,
          name,
          harness,
          repos,
          task,
          templateKind: template.kind,
          image: template.image ?? desiredImage,
        })
      : info.labels;
    let opencodePort: number;
    let previewPort: number;
    if (recreated) {
      const backup = `${container}-old-${randomBytes(3).toString('hex')}`;
      const wasRunning = info.state === 'running';
      let backupCreated = false;
      try {
        if (wasRunning) await this.docker.run(['stop', container], 30_000);
        await this.docker.run(['rename', container, backup], 30_000);
        backupCreated = true;
        try {
          await this.docker.run(this.runContainerArgs({
            container,
            id,
            name,
            password,
            image: desiredImage,
            workspaceDir,
            opencodeDir,
            repos,
            harness,
            task,
            globalConfigInstalled: globalConfig.installed,
            pushTokenConfigured,
          }), 60_000);
          opencodePort = await this.docker.port(container, 4096);
          previewPort = await this.docker.port(container, 5173);
          await this.waitForHealth(opencodePort, password);
        } catch (error) {
          await this.docker.run(['rm', '-f', container], 30_000).catch(() => {});
          await this.docker.run(['rename', backup, container], 30_000).catch(() => {});
          if (wasRunning) await this.docker.run(['start', container], 30_000).catch(() => {});
          throw error;
        }
        await this.docker.run(['rm', '-f', backup], 30_000).catch(() => {});
      } catch (error) {
        if (wasRunning && !backupCreated) {
          await this.docker.run(['start', container], 30_000).catch(() => {});
        }
        throw error instanceof HttpError ? error : new HttpError(502, 'Could not refresh the workspace.');
      }
    } else {
      await this.docker.run([info.state === 'running' ? 'restart' : 'start', container], 60_000);
      opencodePort = await this.docker.port(container, 4096);
      previewPort = await this.docker.port(container, 5173);
      await this.waitForHealth(opencodePort, password);
    }
    let verification: WorkspaceRefreshDetails = {
      configVersion: globalConfig.version,
      imageUpdated,
      recreated,
      restarted: true,
      verified: true,
      skipped: true,
      agents: [],
      skills: [],
      missingAgents: [],
      missingSkills: [],
    };
    if (mountedGlobalConfig && globalConfig.installed) {
      const folder = harness ? `/workspace/${harness.name}` : '/workspace';
      const details = await this.verifyGlobalConfig(opencodePort, password, folder);
      verification = { ...details, imageUpdated, recreated, restarted: true };
    }
    const workspace = await this.view(id, 'running', labels, { opencode: opencodePort, preview: previewPort });
    return { workspace, refresh: verification };
  }

  async stop(id: string): Promise<WorkspaceView> {
    const info = await this.docker.inspect(this.containerName(id));
    if (!info) throw new HttpError(404, 'Workspace not found.');
    await this.docker.run(['stop', this.containerName(id)], 30_000).catch(() => {});
    return this.view(id, 'stopped', info.labels, { opencode: 0, preview: 0 });
  }

  async remove(id: string): Promise<void> {
    const directory = this.workspacePath(id);
    const info = await this.docker.inspect(this.containerName(id));
    if (info) await this.docker.run(['rm', '-f', this.containerName(id)], 30_000).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }

  async resolve(id: string): Promise<ResolvedWorkspace> {
    const view = await this.get(id);
    if (view.status !== 'running') throw new HttpError(409, 'Workspace is not running.');
    return { view, password: await this.readPassword(id) };
  }

  async cleanupStale(): Promise<void> {
    const containers = await this.docker.ps();
    for (const container of containers) {
      const id = container.labels['forge.agent'];
      if (!id || id === '_cache' || id === '.' || id === '..' || /[\\/]/.test(id)) continue;
      const directory = this.rootDir(id);
      if (directory === this.config.repoCacheRoot) continue;
      if (!existsSync(directory)) {
        await this.docker.run(['rm', '-f', container.name], 20_000).catch(() => {});
      }
    }
  }
}
