import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentHostConfig } from './config.ts';
import type { ContainerSummary, Docker } from './docker.ts';
import { HttpError } from './http.ts';

export type WorkspaceStatus = 'running' | 'stopped';

export interface WorkspaceView {
  id: string;
  name: string;
  containerName: string;
  status: WorkspaceStatus;
  folder: string;
  repoFullName: string | null;
  repoBranch: string | null;
  opencodePort: number;
  previewPort: number;
}

export interface ProviderAuth {
  providerId: string;
  apiKey: string;
}

export interface CreateWorkspaceInput {
  name?: string;
  repo?: { fullName?: string; branch?: string };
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
  remove(id: string): Promise<void>;
  resolve(id: string): Promise<ResolvedWorkspace>;
  cleanupStale(): Promise<void>;
}

interface RepoSpec {
  fullName: string;
  branch: string;
  name: string;
}

export type CloneRepository = (container: string, repo: RepoSpec, token: string) => Promise<void>;

function validateName(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new HttpError(400, 'Workspace name must be a string.');
  const name = value.trim();
  if (!name || name.length > 80 || /\p{Cc}/u.test(name)) {
    throw new HttpError(400, 'Workspace name must be 1-80 characters without control characters.');
  }
  return name;
}

function validateRepo(value: unknown): RepoSpec {
  if (!value || typeof value !== 'object') throw new HttpError(400, 'Repository is invalid.');
  const input = value as { fullName?: unknown; branch?: unknown };
  const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) throw new HttpError(400, 'Invalid repository.');
  const branch = typeof input.branch === 'string' && input.branch.trim() ? input.branch.trim() : 'main';
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) throw new HttpError(400, 'Invalid branch.');
  const name = fullName.split('/')[1]!;
  if (name === '.' || name === '..') throw new HttpError(400, 'Invalid repository.');
  return { fullName, branch, name };
}

function repoName(fullName: string | null): string {
  return fullName?.split('/')[1] ?? '';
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
        'HOME=/home/agent',
        'GIT_TERMINAL_PROMPT=0',
        '',
      ].join('\n'), { mode: 0o600 });
      await this.docker.run([
        'exec', '--user', 'agent', '--env-file', envFile, container, 'sh', '-lc',
        'git clone --branch "$BRANCH" "https://x-access-token:${GITHUB_TOKEN}@github.com/$REPO.git" "/workspace/$NAME" && git -C "/workspace/$NAME" remote set-url origin "https://github.com/$REPO.git"',
      ], 180_000);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private opencodeConfigContent(): string {
    const config: Record<string, unknown> = {
      model: this.config.model,
      default_agent: this.config.defaultAgent,
      experimental: { mcp_timeout: 15000 },
    };
    if (this.config.forgeMcpUrl) {
      config.mcp = {
        servers: {
          forge: {
            type: 'remote',
            url: this.config.forgeMcpUrl,
            oauth: false,
            headers: {
              'CF-Access-Client-Id': '{file:.secrets/forge-access-client-id}',
              'CF-Access-Client-Secret': '{file:.secrets/forge-access-client-secret}',
              'Authorization': 'Bearer {file:.secrets/forge-agent-token}',
            },
          },
        },
      };
    }
    return JSON.stringify(config);
  }

  private async view(
    id: string,
    state: string,
    labels: Record<string, string>,
    ports?: { opencode: number; preview: number },
  ): Promise<WorkspaceView> {
    const running = state === 'running';
    const repoFullName = labels['forge.agent.repo'] ?? null;
    const repoBranch = labels['forge.agent.branch'] ?? null;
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
      folder: repoFullName ? `/workspace/${repoName(repoFullName)}` : '/workspace',
      repoFullName,
      repoBranch,
      opencodePort: running ? opencodePort : 0,
      previewPort: running ? previewPort : 0,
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
    const repo = input.repo === undefined ? null : validateRepo(input.repo);
    const name = validateName(input.name, repo?.name ?? 'workspace');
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
        if (!/^[A-Za-z0-9._-]+$/.test(secretName)) throw new HttpError(400, 'Invalid secret name.');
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

    await mkdir(workspaceDir, { recursive: true });
    await mkdir(opencodeDir, { recursive: true });
    await writeFile(join(root, 'opencode-password'), password, { mode: 0o600 });
    if (providerAuth) await mergeProviderAuth(opencodeDir, providerAuth);

    const labels = [
      '--label', `forge.agent=${id}`,
      '--label', `forge.agent.name=${name}`,
      ...(repo
        ? ['--label', `forge.agent.repo=${repo.fullName}`, '--label', `forge.agent.branch=${repo.branch}`]
        : []),
    ];

    try {
      await this.docker.run([
        'run', '-d', '--name', container,
        ...labels,
        '--restart', 'unless-stopped',
        '--memory', this.config.memoryLimit,
        '--cpus', this.config.cpuLimit,
        '--pids-limit', String(this.config.pidsLimit),
        '--security-opt', 'no-new-privileges',
        '-e', `OPENCODE_SERVER_PASSWORD=${password}`,
        '-e', 'PREVIEW_PORT=5173',
        '-e', `OPENCODE_CONFIG_CONTENT=${this.opencodeConfigContent()}`,
        '-p', '127.0.0.1::4096',
        '-p', '127.0.0.1::5173',
        '-v', `${workspaceDir}:/workspace`,
        '-v', `${opencodeDir}:/home/agent/.local/share/opencode`,
        this.config.image,
      ], 60_000);
      const opencodePort = await this.docker.port(container, 4096);
      const previewPort = await this.docker.port(container, 5173);
      await this.waitForHealth(opencodePort, password);
      if (repo) {
        try {
          await this.clone(container, repo, input.gitToken?.trim() || this.config.githubToken);
        } catch (error) {
          throw error instanceof HttpError ? error : new HttpError(502, 'Git clone failed; the GitHub token may be invalid or lack access.');
        }
      }
      if (repo && input.secrets && Object.keys(input.secrets).length > 0) {
        const secretsDir = join(workspaceDir, repo.name, '.secrets');
        await mkdir(secretsDir, { recursive: true, mode: 0o700 });
        for (const [secretName, value] of Object.entries(input.secrets)) {
          await writeFile(join(secretsDir, secretName), value, { mode: 0o600 });
        }
      }
      return await this.view(id, 'running', {
        'forge.agent': id,
        'forge.agent.name': name,
        ...(repo ? { 'forge.agent.repo': repo.fullName, 'forge.agent.branch': repo.branch } : {}),
      }, { opencode: opencodePort, preview: previewPort });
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

  async stop(id: string): Promise<WorkspaceView> {
    const info = await this.docker.inspect(this.containerName(id));
    if (!info) throw new HttpError(404, 'Workspace not found.');
    await this.docker.run(['stop', this.containerName(id)], 30_000).catch(() => {});
    return this.view(id, 'stopped', info.labels, { opencode: 0, preview: 0 });
  }

  async remove(id: string): Promise<void> {
    const info = await this.docker.inspect(this.containerName(id));
    if (info) await this.docker.run(['rm', '-f', this.containerName(id)], 30_000).catch(() => {});
    await rm(this.rootDir(id), { recursive: true, force: true });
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
      if (id && !existsSync(this.rootDir(id))) {
        await this.docker.run(['rm', '-f', container.name], 20_000).catch(() => {});
      }
    }
  }
}
