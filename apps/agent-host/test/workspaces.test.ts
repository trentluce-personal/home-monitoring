import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentHostConfig } from '../src/config.ts';
import type { ContainerInfo, ContainerSummary, Docker } from '../src/docker.ts';
import { DockerWorkspaceService, mergeProviderAuth } from '../src/workspaces.ts';
import { close, listen } from './helpers.ts';

class FakeDocker {
  runs: string[][] = [];
  beforeRun?: (args: string[]) => void | Promise<void>;
  private readonly ports: Map<number, number>;
  private readonly inspectValue: ContainerInfo | null;
  private readonly psValue: ContainerSummary[];

  constructor(
    ports: Map<number, number>,
    inspectValue: ContainerInfo | null = { state: 'running', labels: {} },
    psValue: ContainerSummary[] = [],
  ) {
    this.ports = ports;
    this.inspectValue = inspectValue;
    this.psValue = psValue;
  }

  async run(args: string[]): Promise<string> {
    this.runs.push(args);
    if (this.beforeRun) await this.beforeRun(args);
    return '';
  }

  async available(): Promise<boolean> {
    return true;
  }

  async imageAvailable(): Promise<boolean> {
    return true;
  }

  async port(_container: string, port: number): Promise<number> {
    return this.ports.get(port) ?? 0;
  }

  async ps(): Promise<ContainerSummary[]> {
    return this.psValue;
  }

  async inspect(): Promise<ContainerInfo | null> {
    return this.inspectValue;
  }
}

function config(root: string): AgentHostConfig {
  return {
    token: 'test',
    host: '127.0.0.1',
    port: 0,
    image: 'forge-agent-runtime:latest',
    workspaceRoot: root,
    memoryLimit: '1g',
    cpuLimit: '1',
    pidsLimit: 128,
    githubToken: '',
    model: 'deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017',
    defaultAgent: 'dispatcher',
  };
}

test('creates a workspace with caps, volumes, and a password file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    const view = await service.create({ name: 'demo' });
    assert.equal(view.status, 'running');
    assert.equal(view.name, 'demo');
    assert.equal(view.opencodePort, healthPort);
    assert.equal(view.previewPort, 49999);

    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    for (const flag of ['--memory', '--cpus', '--pids-limit', '--security-opt']) {
      assert.ok(run.includes(flag), `missing ${flag}`);
    }
    assert.ok(run.some(arg => arg.startsWith('OPENCODE_SERVER_PASSWORD=')));
    assert.ok(run.includes(`${join(root, view.id, 'workspace')}:/workspace`));
    assert.ok(run.includes(`${join(root, view.id, 'opencode')}:/home/agent/.local/share/opencode`));

    const passwordPath = join(root, view.id, 'opencode-password');
    assert.ok((await readFile(passwordPath, 'utf8')).length > 0);
    assert.equal((await stat(passwordPath)).mode & 0o777, 0o600);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects invalid workspace input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const service = new DockerWorkspaceService(new FakeDocker(new Map()) as unknown as Docker, config(root));
  try {
    await assert.rejects(() => service.create({ name: '' }), /Workspace name/);
    await assert.rejects(() => service.create({ repo: { fullName: 'bad' } }), /Invalid repository/);
    await assert.rejects(
      () => service.create({ name: 'demo', providerAuth: { providerId: 'bad id', apiKey: 'key' } }),
      /provider id/,
    );
    await assert.rejects(
      () => service.create({ name: 'demo', providerAuth: { providerId: 'deepinfra', apiKey: '' } }),
      /provider key/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('merges provider auth into an existing auth.json with mode 0600', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const opencodeDir = join(root, 'opencode');
  const authPath = join(opencodeDir, 'auth.json');
  await mkdir(opencodeDir, { recursive: true });
  await writeFile(authPath, JSON.stringify({ other: { type: 'api', key: 'keep' } }), { mode: 0o600 });
  try {
    await mergeProviderAuth(opencodeDir, { providerId: 'deepinfra', apiKey: 'secret-key' });
    assert.deepEqual(JSON.parse(await readFile(authPath, 'utf8')), {
      other: { type: 'api', key: 'keep' },
      deepinfra: { type: 'api', key: 'secret-key' },
    });
    assert.equal((await stat(authPath)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writes provider auth for a new workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  const mountSuffix = ':/home/agent/.local/share/opencode';
  let authAtRun: { content: unknown; mode: number } | null = null;
  docker.beforeRun = async args => {
    if (args[0] !== 'run') return;
    const volume = args.find(arg => arg.endsWith(mountSuffix));
    assert.ok(volume, 'opencode volume was not mounted');
    const authPath = join(volume.slice(0, -mountSuffix.length), 'auth.json');
    authAtRun = {
      content: JSON.parse(await readFile(authPath, 'utf8')),
      mode: (await stat(authPath)).mode & 0o777,
    };
  };
  try {
    const view = await service.create({
      name: 'demo',
      providerAuth: { providerId: 'deepinfra', apiKey: 'secret-key' },
    });
    assert.deepEqual(authAtRun, {
      content: { deepinfra: { type: 'api', key: 'secret-key' } },
      mode: 0o600,
    });
    const opencodeDir = join(root, view.id, 'opencode');
    const authPath = join(opencodeDir, 'auth.json');
    assert.deepEqual(JSON.parse(await readFile(authPath, 'utf8')), {
      deepinfra: { type: 'api', key: 'secret-key' },
    });
    assert.equal((await stat(authPath)).mode & 0o777, 0o600);
    const entries = await readdir(opencodeDir);
    assert.ok(!entries.some(name => /^\.auth\.json\..*\.tmp$/.test(name)), 'temporary auth file was left behind');
    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(!run?.some(arg => arg.includes('secret-key')), 'provider key must not be passed to docker run');
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('does not create auth.json without provider auth', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    const view = await service.create({ name: 'demo' });
    await assert.rejects(() => stat(join(root, view.id, 'opencode', 'auth.json')), /ENOENT/);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('injects the configured model and default agent into OPENCODE_CONFIG_CONTENT', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), model: 'deepinfra/custom-model', defaultAgent: 'builder' },
  );
  try {
    await service.create({ name: 'demo' });
    const run = docker.runs.find(args => args[0] === 'run');
    const entry = run?.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    assert.deepEqual(JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)), {
      model: 'deepinfra/custom-model',
      default_agent: 'builder',
      experimental: { mcp_timeout: 15000 },
    });
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('injects the Forge MCP server URL into OPENCODE_CONFIG_CONTENT', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), forgeMcpUrl: 'https://forge.example.com/mcp' },
  );
  try {
    await service.create({ name: 'demo' });
    const run = docker.runs.find(args => args[0] === 'run');
    const entry = run?.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    assert.deepEqual(JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)).mcp, {
      servers: {
        forge: {
          type: 'remote',
          url: 'https://forge.example.com/mcp',
          oauth: false,
          headers: {
            'CF-Access-Client-Id': '{file:.secrets/forge-access-client-id}',
            'CF-Access-Client-Secret': '{file:.secrets/forge-access-client-secret}',
            'Authorization': 'Bearer {file:.secrets/forge-agent-token}',
          },
        },
      },
    });
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('omits the Forge MCP server URL when unset', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    await service.create({ name: 'demo' });
    const run = docker.runs.find(args => args[0] === 'run');
    const entry = run?.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    assert.equal('mcp' in JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)), false);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('clones a repository through the injected clone function', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const clones: Array<{ container: string; repo: { fullName: string; branch: string; name: string }; token: string }> = [];
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async (container, repo, token) => {
      clones.push({ container, repo, token });
    },
  );
  try {
    const view = await service.create({ repo: { fullName: 'owner/repo', branch: 'dev' } });
    assert.equal(clones.length, 1);
    assert.deepEqual(clones[0]!.repo, { fullName: 'owner/repo', branch: 'dev', name: 'repo' });
    assert.equal(clones[0]!.token, 'token');
    assert.equal(clones[0]!.container, `forge-agent-${view.id}`);
    assert.equal(view.repoFullName, 'owner/repo');
    assert.equal(view.repoBranch, 'dev');
    assert.equal(view.folder, '/workspace/repo');
    assert.equal(view.name, 'repo');
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('writes provided secrets into the cloned repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root), async () => {});
  try {
    const view = await service.create({ repo: { fullName: 'owner/repo' }, secrets: { 'github-token': 'token-value' } });
    const file = join(root, view.id, 'workspace', 'repo', '.secrets', 'github-token');
    assert.equal(await readFile(file, 'utf8'), 'token-value');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('removes containers whose workspace directory is gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const docker = new FakeDocker(new Map(), null, [{
    id: 'c1',
    name: 'forge-agent-missing',
    state: 'exited',
    labels: { 'forge.agent': 'missing' },
  }]);
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    await service.cleanupStale();
    assert.ok(docker.runs.some(args => args[0] === 'rm' && args[1] === '-f' && args[2] === 'forge-agent-missing'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('removes the container and workspace directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const id = 'abc';
  const directory = join(root, id);
  await mkdir(join(directory, 'workspace'), { recursive: true });
  const docker = new FakeDocker(new Map(), { state: 'running', labels: {} });
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    await service.remove(id);
    assert.ok(docker.runs.some(args => args[0] === 'rm' && args[1] === '-f' && args[2] === `forge-agent-${id}`));
    await assert.rejects(() => stat(directory), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
