import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Codespace, CodespaceStore } from './backlog-store.ts';
import { HttpError } from './validation.ts';

const execFileAsync = promisify(execFile);

export interface CodespaceView extends Codespace {
  status: 'running' | 'stopped' | 'missing';
  url: string | null;
}

export interface CodespaceCreateInput {
  name: string;
  description?: string;
  repo?: { fullName: string; branch?: string; defaultBranch?: string };
}

export interface CodespaceUpdateInput {
  name?: string;
  description?: string;
}

export interface CodespaceService {
  list(): Promise<CodespaceView[]>;
  get(id: string): Promise<CodespaceView>;
  create(input: CodespaceCreateInput): Promise<CodespaceView>;
  update(id: string, input: CodespaceUpdateInput): Promise<CodespaceView>;
  remove(id: string): Promise<void>;
  start(id: string): Promise<CodespaceView>;
  stop(id: string): Promise<CodespaceView>;
  open(id: string): Promise<CodespaceView>;
  proxyTarget(id: string): Promise<number>;
}

export type CodespaceDocker = (args: string[], timeout?: number) => Promise<string>;

export interface CodespaceDependencies {
  docker?: CodespaceDocker;
  fetch?: typeof fetch;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function validateName(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'Codespace name is required.');
  const name = value.trim();
  if (!name || name.length > 80 || /\p{Cc}/u.test(name)) throw new HttpError(400, 'Codespace name must be 1-80 characters without control characters.');
  return name;
}

function validateDescription(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 500 || value.includes('\0')) throw new HttpError(400, 'Description must be at most 500 characters.');
  return value.trim();
}

export function createCodespaceService(
  store: CodespaceStore | undefined,
  env: NodeJS.ProcessEnv = process.env,
  githubToken: () => Promise<string> = async () => '',
  dependencies: CodespaceDependencies = {},
): CodespaceService {
  const image = env.IDE_IMAGE?.trim() || 'forge-ide-ide:latest';
  const maxRunning = positiveInteger(env.IDE_MAX_RUNNING, 1);
  const memoryLimit = env.IDE_MEMORY_LIMIT?.trim() || '3g';
  const cpuLimit = env.IDE_CPU_LIMIT?.trim() || '2';
  const pidsLimit = positiveInteger(env.IDE_PIDS_LIMIT, 512);
  const fetchImpl = dependencies.fetch ?? fetch;

  let capacityQueue: Promise<void> = Promise.resolve();

  function requireStore(): CodespaceStore {
    if (!store) throw new HttpError(503, 'Codespaces require the Neo4j store.');
    return store;
  }

  function withCapacityLock<T>(operation: () => Promise<T>): Promise<T> {
    const result = capacityQueue.then(operation, operation);
    capacityQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  const docker: CodespaceDocker = dependencies.docker ?? (async (args, timeout = 30_000) => {
    try {
      const { stdout } = await execFileAsync('docker', args, { timeout, maxBuffer: 4 * 1024 * 1024 });
      return stdout;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(503, 'Docker is not available on the Forge host.');
      throw new HttpError(502, 'Docker command failed.');
    }
  });

  async function imageAvailable(): Promise<boolean> {
    try {
      await docker(['image', 'inspect', image], 10_000);
      return true;
    } catch (error) {
      if (error instanceof HttpError && error.status === 503) throw error;
      return false;
    }
  }

  async function dockerStatus(): Promise<Map<string, { status: 'running' | 'stopped'; port: number }>> {
    const result = new Map<string, { status: 'running' | 'stopped'; port: number }>();
    const output = await docker([
      'ps', '-a', '--filter', 'label=forge.codespace',
      '--format', '{{.Label "forge.codespace"}}|{{.State}}|{{.Ports}}',
    ], 15_000).catch(() => '');
    for (const line of output.split('\n')) {
      const [id, state, ports] = line.split('|');
      if (!id) continue;
      const match = ports?.match(/127\.0\.0\.1:(\d+)->8080\/tcp/);
      result.set(id, {
        status: state === 'running' ? 'running' : 'stopped',
        port: match ? Number(match[1]) : 0,
      });
    }
    return result;
  }

  async function ensureCapacity(statuses: Map<string, { status: 'running' | 'stopped'; port: number }>, exceptId?: string): Promise<void> {
    const running = [...statuses.entries()].filter(([id, entry]) => id !== exceptId && entry.status === 'running').length;
    if (running < maxRunning) return;
    throw new HttpError(409, maxRunning === 1
      ? 'A codespace is already running. Stop it before starting another.'
      : `Only ${maxRunning} codespaces can run at a time. Stop one before starting another.`);
  }

  function view(codespace: Codespace, status: 'running' | 'stopped' | 'missing', port: number): CodespaceView {
    const url = status === 'running' && port > 0
      ? `/codespaces/${codespace.id}/?folder=${encodeURIComponent(codespace.folder || '/workspace')}`
      : null;
    return { ...codespace, status, url };
  }

  async function containerPort(containerName: string): Promise<number> {
    const output = await docker(['port', containerName, '8080'], 10_000);
    const match = output.match(/127\.0\.0\.1:(\d+)/);
    if (!match) throw new HttpError(502, 'Could not determine the codespace port.');
    return Number(match[1]);
  }

  async function waitForHealth(port: number): Promise<void> {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2_000) });
        if (response.ok) return;
      } catch { /* retry */ }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    throw new HttpError(502, 'The codespace did not become ready.');
  }

  async function cloneRepository(containerName: string, repo: { fullName: string; branch: string; name: string }, githubToken: string): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), 'forge-codespace-'));
    const envFile = join(directory, 'env');
    try {
      await writeFile(envFile, [
        `GITHUB_TOKEN=${githubToken}`,
        `REPO=${repo.fullName}`,
        `NAME=${repo.name}`,
        `BRANCH=${repo.branch}`,
        'HOME=/home/coder',
        'GIT_TERMINAL_PROMPT=0',
        '',
      ].join('\n'), { mode: 0o600 });
      await docker([
        'exec', '--user', 'coder', '--env-file', envFile, containerName, 'sh', '-lc',
        'git clone --branch "$BRANCH" "https://x-access-token:${GITHUB_TOKEN}@github.com/$REPO.git" "/workspace/$NAME" && git -C "/workspace/$NAME" remote set-url origin "https://github.com/$REPO.git"',
      ], 180_000);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async function cleanup(containerName: string, volumes: string[]): Promise<void> {
    await docker(['rm', '-f', containerName], 20_000).catch(() => {});
    for (const volume of volumes) await docker(['volume', 'rm', volume], 20_000).catch(() => {});
  }

  return {
    async list() {
      const codespaces = await requireStore().list();
      const statuses = await dockerStatus();
      return codespaces.map(codespace => {
        const entry = statuses.get(codespace.id);
        const status = entry?.status ?? 'missing';
        const port = entry?.port || codespace.port;
        return view(codespace, status, port);
      });
    },

    async get(id: string) {
      const codespace = await requireStore().get(id);
      const statuses = await dockerStatus();
      const entry = statuses.get(id);
      return view(codespace, entry?.status ?? 'missing', entry?.port || codespace.port);
    },

    async proxyTarget(id: string) {
      const codespace = await requireStore().get(id);
      if (codespace.port <= 0) throw new HttpError(503, 'Codespace is not running.');
      return codespace.port;
    },

    async create(input: CodespaceCreateInput) {
      return withCapacityLock(async () => {
        const name = validateName(input.name);
        const description = validateDescription(input.description);
        let repo: { fullName: string; branch: string; name: string; url: string } | null = null;
        let token = '';
        if (input.repo) {
          const fullName = input.repo.fullName?.trim();
          if (!fullName || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) throw new HttpError(400, 'Invalid repository.');
          const branch = (input.repo.branch ?? input.repo.defaultBranch ?? 'main').trim();
          if (!branch || !/^[A-Za-z0-9._/-]+$/.test(branch)) throw new HttpError(400, 'Invalid branch.');
          token = await githubToken();
          if (!token) throw new HttpError(503, 'GitHub is not connected. Connect an account in Codespaces to clone a repository.');
          const repoName = fullName.split('/')[1]!;
          if (repoName === '.' || repoName === '..') throw new HttpError(400, 'Invalid repository.');
          repo = { fullName, branch, name: repoName, url: `https://github.com/${fullName}.git` };
        }
        if (!(await imageAvailable())) throw new HttpError(503, `The IDE image is missing. Build it with mise run ide:build (${image}).`);
        await ensureCapacity(await dockerStatus());

        const id = randomUUID();
        const containerName = `forge-cs-${id}`;
        const workspaceVolume = `forge-cs-${id}-workspace`;
        const codeVolume = `forge-cs-${id}-code`;
        const opencodeVolume = `forge-cs-${id}-opencode`;
        const folder = repo ? `/workspace/${repo.name}` : '/workspace';

        const codespace = await requireStore().create({
          id,
          name,
          description,
          containerName,
          workspaceVolume,
          codeVolume,
          opencodeVolume,
          port: 0,
          folder,
          repoFullName: repo?.fullName ?? null,
          repoUrl: repo?.url ?? null,
          repoBranch: repo?.branch ?? null,
        });

        try {
          for (const volume of [workspaceVolume, codeVolume, opencodeVolume]) {
            await docker(['volume', 'create', '--label', `forge.codespace=${id}`, volume], 20_000);
          }
          await docker([
            'run', '-d', '--name', containerName,
            '--label', `forge.codespace=${id}`,
            '--memory', memoryLimit,
            '--cpus', cpuLimit,
            '--pids-limit', String(pidsLimit),
            '-p', '127.0.0.1::8080',
            '-v', `${workspaceVolume}:/workspace`,
            '-v', `${codeVolume}:/home/coder/.local/share/code-server`,
            '-v', `${opencodeVolume}:/home/coder/.local/share/opencode`,
            image,
          ], 60_000);
          const port = await containerPort(containerName);
          await waitForHealth(port);
          if (repo) await cloneRepository(containerName, repo, token);
          const updated = await requireStore().update(id, { port, folder, lastOpenedAt: new Date().toISOString() });
          return view(updated, 'running', port);
        } catch (error) {
          await cleanup(containerName, [workspaceVolume, codeVolume, opencodeVolume]);
          await requireStore().remove(id).catch(() => {});
          throw error instanceof HttpError ? error : new HttpError(502, 'Could not create the codespace.');
        }
      });
    },

    async update(id: string, input: CodespaceUpdateInput) {
      const patch: { name?: string; description?: string } = {};
      if (input.name !== undefined) patch.name = validateName(input.name);
      if (input.description !== undefined) patch.description = validateDescription(input.description);
      if (Object.keys(patch).length === 0) throw new HttpError(400, 'Provide a name or description.');
      const updated = await requireStore().update(id, patch);
      const statuses = await dockerStatus();
      const entry = statuses.get(id);
      const status = entry?.status ?? 'missing';
      const port = entry?.port || updated.port;
      return view(updated, status, port);
    },

    async remove(id: string) {
      const codespace = await requireStore().get(id);
      try {
        await docker(['rm', '-f', codespace.containerName], 30_000);
      } catch (error) {
        if (error instanceof HttpError && error.status === 503) throw error;
      }
      try {
        await docker(['volume', 'rm', codespace.workspaceVolume, codespace.codeVolume, codespace.opencodeVolume], 30_000);
      } catch (error) {
        if (error instanceof HttpError && error.status === 503) throw error;
      }
      await requireStore().remove(id);
    },

    async start(id: string) {
      return withCapacityLock(async () => {
        const codespace = await requireStore().get(id);
        const statuses = await dockerStatus();
        if (!statuses.has(id)) throw new HttpError(409, 'Codespace container is missing. Delete and recreate it.');
        await ensureCapacity(statuses, id);
        try {
          await docker(['start', codespace.containerName], 30_000);
        } catch {
          throw new HttpError(409, 'Codespace container is missing. Delete and recreate it.');
        }
        const port = await containerPort(codespace.containerName).catch(() => codespace.port);
        await waitForHealth(port);
        const updated = await requireStore().update(id, { port, lastOpenedAt: new Date().toISOString() });
        return view(updated, 'running', port);
      });
    },

    async stop(id: string) {
      const codespace = await requireStore().get(id);
      await docker(['stop', codespace.containerName], 30_000).catch(() => {});
      const updated = await requireStore().update(id, {});
      const statuses = await dockerStatus();
      const entry = statuses.get(id);
      return view(updated, entry?.status ?? 'missing', entry?.port || updated.port);
    },

    async open(id: string) {
      const codespace = await requireStore().get(id);
      const statuses = await dockerStatus();
      const entry = statuses.get(id);
      if (!entry) throw new HttpError(409, 'Codespace container is missing. Delete and recreate it.');
      if (entry.status === 'running') {
        const port = entry.port || codespace.port;
        const updated = await requireStore().update(id, { port, lastOpenedAt: new Date().toISOString() });
        return view(updated, 'running', port);
      }
      return withCapacityLock(async () => {
        const latest = await dockerStatus();
        const current = latest.get(id);
        if (!current) throw new HttpError(409, 'Codespace container is missing. Delete and recreate it.');
        await ensureCapacity(latest, id);
        let port = current.port || codespace.port;
        try {
          await docker(['start', codespace.containerName], 30_000);
        } catch {
          throw new HttpError(409, 'Codespace container could not be started.');
        }
        port = await containerPort(codespace.containerName).catch(() => port);
        await waitForHealth(port);
        const updated = await requireStore().update(id, { port, lastOpenedAt: new Date().toISOString() });
        return view(updated, 'running', port);
      });
    },
  };
}
