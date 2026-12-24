import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentHostConfig } from '../src/config.ts';
import type { ContainerInfo, ContainerSummary, Docker } from '../src/docker.ts';
import {
  DockerWorkspaceService,
  FORGE_DISPATCHER_PERMISSION,
  mergeProviderAuth,
  workspaceCloneScript,
} from '../src/workspaces.ts';
import { close, listen } from './helpers.ts';

const execFileAsync = promisify(execFile);

class FakeDocker {
  runs: string[][] = [];
  beforeRun?: (args: string[]) => void | Promise<void>;
  imageIdValue: string | null = 'sha256:current';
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

  async imageId(): Promise<string | null> {
    return this.imageIdValue;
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

async function workspaceEntries(root: string): Promise<string[]> {
  return (await readdir(root)).filter(name => name !== '_cache');
}

function config(root: string): AgentHostConfig {
  return {
    token: 'test',
    host: '127.0.0.1',
    port: 0,
    image: 'forge-agent-runtime:latest',
    workspaceRoot: root,
    repoCacheRoot: join(root, '_cache'),
    globalConfigRoot: join(root, 'global-config'),
    memoryLimit: '1g',
    cpuLimit: '1',
    pidsLimit: 128,
    githubToken: '',
    model: 'deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017',
    defaultAgent: 'dispatcher',
  };
}

const REQUIRED_AGENTS = [
  'dispatcher',
  'feature-implementer',
  'repo-inspector',
  'ui-verifier',
  'ui-deployer',
  'backlog-steward',
];

function assertFullAccessPermission(permission: Record<string, unknown>): void {
  for (const [tool, entry] of Object.entries(permission)) {
    if (typeof entry === 'string') {
      assert.equal(entry, 'allow', `permission ${tool} must allow`);
      continue;
    }
    assert.equal(typeof entry, 'object', `permission ${tool} must be a map`);
    for (const [pattern, decision] of Object.entries(entry as Record<string, unknown>)) {
      assert.equal(decision, 'allow', `permission ${tool} ${pattern} must allow`);
    }
  }
  assert.equal(permission['*'], 'allow');
  for (const tool of [
    'edit',
    'write',
    'patch',
    'glob',
    'grep',
    'list',
    'todowrite',
    'question',
    'webfetch',
    'websearch',
    'doom_loop',
    'plan_enter',
    'plan_exit',
    'forge_*',
    'github_*',
  ]) {
    assert.equal(permission[tool], 'allow', `permission ${tool} must allow`);
  }
  for (const pattern of ['*', 'sudo *', '*sudo *']) {
    assert.equal((permission.bash as Record<string, string>)[pattern], 'allow', `bash ${pattern} must allow`);
  }
  for (const pattern of ['*', '**/.ssh/**', '**/.secrets/**', '**/.env', '**/.env.*', '**/*.pem']) {
    assert.equal(
      (permission.external_directory as Record<string, string>)[pattern],
      'allow',
      `external_directory ${pattern} must allow`,
    );
  }
  for (const pattern of [
    '*',
    '*.env',
    '*.env.*',
    '.secrets/*',
    '**/.secrets/*',
    '.env',
    '.env.*',
    '**/.env',
    '**/.env.*',
    '*.secrets/*',
    '*/.ssh/*',
    '*.pem',
    '*.png',
    '*.jpg',
    '*.jpeg',
    '*.webp',
    '*.gif',
  ]) {
    assert.equal((permission.read as Record<string, string>)[pattern], 'allow', `read ${pattern} must allow`);
  }
  assert.equal((permission.skill as Record<string, string>)['*'], 'allow');
  assert.equal((permission.task as Record<string, string>)['*'], 'allow');
}

async function writeConfigSnapshot(directory: string, agents: string[], skills: string[]): Promise<void> {
  await mkdir(join(directory, 'agents'), { recursive: true });
  await mkdir(join(directory, 'skills'), { recursive: true });
  for (const name of agents) {
    await writeFile(join(directory, 'agents', `${name}.md`), `---\ndescription: ${name}\n---\n`);
  }
  for (const name of skills) {
    await mkdir(join(directory, 'skills', name), { recursive: true });
    await writeFile(join(directory, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n`);
  }
}

async function writeGlobalConfig(root: string, agents: string[], skills: string[]): Promise<void> {
  await writeConfigSnapshot(join(root, 'current'), agents, skills);
}

function globalConfigContent(): string {
  return JSON.stringify({
    default_agent: 'dispatcher',
    agent: { dispatcher: { permission: FORGE_DISPATCHER_PERMISSION } },
    experimental: { mcp_timeout: 15000 },
  });
}

function configApiServer(agents: string[], skills: string[], requests: string[] = []) {
  return createServer((request, response) => {
    const url = request.url ?? '/';
    requests.push(url);
    if (url.startsWith('/global/health')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{"healthy":true}');
      return;
    }
    if (url.startsWith('/agent')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(agents.map(name => ({ name }))));
      return;
    }
    if (url.startsWith('/skill')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(skills.map(name => ({ name }))));
      return;
    }
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end('{}');
  });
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
    await assert.rejects(() => service.create({ repo: { fullName: '../repo' } }), /Invalid repository/);
    await assert.rejects(() => service.create({ repo: { fullName: './repo' } }), /Invalid repository/);
    await assert.rejects(() => service.create({ secrets: { '..': 'value' } }), /Invalid secret name/);
    await assert.rejects(() => service.create({ secrets: { '.': 'value' } }), /Invalid secret name/);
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

test('injects the configured model and a built-in default agent into OPENCODE_CONFIG_CONTENT', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), model: 'deepinfra/custom-model', defaultAgent: 'build' },
  );
  try {
    await service.create({ name: 'demo' });
    const run = docker.runs.find(args => args[0] === 'run');
    const entry = run?.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    const openCodeConfig = JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)) as {
      model?: string;
      default_agent?: string;
      agent?: { dispatcher?: { permission?: Record<string, unknown> } };
      experimental?: { mcp_timeout?: number };
    };
    assert.deepEqual(openCodeConfig, {
      model: 'deepinfra/custom-model',
      default_agent: 'build',
      agent: { dispatcher: { permission: FORGE_DISPATCHER_PERMISSION } },
      experimental: { mcp_timeout: 15000 },
    });
    assertFullAccessPermission(openCodeConfig.agent?.dispatcher?.permission ?? {});
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('omits a non-built-in default agent and creates a free-form workspace without push credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token', defaultAgent: 'legacy-agent', forgeMcpUrl: 'https://forge.example.com/mcp' },
  );
  try {
    const view = await service.create({
      name: 'free-form',
      repos: [],
      secrets: {
        'forge-agent-token': 'forge-token-placeholder',
        'github-push-token': 'push-token-placeholder',
      },
    });
    assert.equal(view.status, 'running');
    assert.deepEqual(view.repos, []);
    assert.equal(view.harnessRepoFullName, null);
    assert.equal(view.folder, '/workspace');
    assert.ok(!docker.runs.some(args => args[0] === 'exec' && (args.includes('-x') || args.includes('credential.helper'))));
    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    assert.ok(!run.some(arg => arg.startsWith('FORGE_GIT_TOKEN_FILE=')));
    assert.ok(!run.includes('GIT_TERMINAL_PROMPT=0'));
    const entry = run.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    const openCodeConfig = JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)) as {
      default_agent?: string;
      mcp?: { servers?: { forge?: { headers?: Record<string, string> } } };
    };
    assert.equal(openCodeConfig.default_agent, undefined);
    assert.deepEqual(openCodeConfig.mcp?.servers?.forge?.headers, {
      'CF-Access-Client-Id': '{file:/workspace/.secrets/forge-access-client-id}',
      'CF-Access-Client-Secret': '{file:/workspace/.secrets/forge-access-client-secret}',
      'Authorization': 'Bearer {file:/workspace/.secrets/forge-agent-token}',
    });
    const secretsDir = join(root, view.id, 'workspace', '.secrets');
    assert.equal((await stat(secretsDir)).mode & 0o777, 0o700);
    const forgeToken = join(secretsDir, 'forge-agent-token');
    assert.equal(await readFile(forgeToken, 'utf8'), 'forge-token-placeholder');
    assert.equal((await stat(forgeToken)).mode & 0o777, 0o600);
    await assert.rejects(() => stat(join(secretsDir, 'github-push-token')), /ENOENT/);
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
            'CF-Access-Client-Id': '{file:/workspace/.secrets/forge-access-client-id}',
            'CF-Access-Client-Secret': '{file:/workspace/.secrets/forge-access-client-secret}',
            'Authorization': 'Bearer {file:/workspace/.secrets/forge-agent-token}',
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
    assert.deepEqual(view.repos, [{ fullName: 'owner/repo', branch: 'dev', folder: '/workspace/repo' }]);
    assert.equal(view.harnessRepoFullName, null);
    assert.equal(view.harnessRepoBranch, null);
    assert.equal(view.repoFullName, null);
    assert.equal(view.repoBranch, null);
    assert.equal(view.folder, '/workspace');
    assert.equal(view.name, 'workspace');

    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    assert.ok(!run.includes('forge.agent.repo=owner/repo'));
    assert.ok(!run.includes('forge.agent.branch=dev'));
    assert.ok(
      docker.runs.some(args => args[0] === 'exec' && args.includes('credential.helper')
        && args.includes('!/usr/local/bin/git-credential-forge')),
      'the image helper must be configured without a harness or push token',
    );
    assert.ok(!docker.runs.some(args => args[0] === 'exec' && args.includes('-x')));
    const reposLabel = run.find(arg => arg.startsWith('forge.agent.repos='));
    assert.ok(reposLabel, 'multi-repo label was not set');
    assert.deepEqual(JSON.parse(reposLabel.slice('forge.agent.repos='.length)), view.repos);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('creates a multi-repo workspace with clones, labels, symlinks, secrets, and instructions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const clones: Array<{ container: string; repo: { fullName: string; branch: string; name: string }; token: string }> = [];
  let workspaceDir: string | null = null;
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async (container, repo, token) => {
      clones.push({ container, repo, token });
      if (!workspaceDir) {
        const [id] = await workspaceEntries(root);
        workspaceDir = join(root, id!, 'workspace');
      }
      await mkdir(join(workspaceDir, repo.name), { recursive: true });
      await writeFile(join(workspaceDir, repo.name, 'AGENTS.md'), `# ${repo.name}\n`);
    },
  );
  try {
    const view = await service.create({
      repos: [
        { fullName: 'trentluce-personal/application-workbench', branch: 'main' },
        { fullName: 'trentluce-personal/home-monitoring', branch: 'dev' },
        { fullName: 'trentluce-personal/Graph' },
      ],
      harnessRepo: 'trentluce-personal/application-workbench',
      secrets: { 'github-token': 'token-value' },
    });

    assert.equal(view.folder, '/workspace/application-workbench');
    assert.equal(view.harnessRepoFullName, 'trentluce-personal/application-workbench');
    assert.equal(view.harnessRepoBranch, 'main');
    assert.equal(view.repoFullName, 'trentluce-personal/application-workbench');
    assert.equal(view.repoBranch, 'main');
    assert.deepEqual(view.repos, [
      { fullName: 'trentluce-personal/application-workbench', branch: 'main', folder: '/workspace/application-workbench' },
      { fullName: 'trentluce-personal/home-monitoring', branch: 'dev', folder: '/workspace/home-monitoring' },
      { fullName: 'trentluce-personal/Graph', branch: 'main', folder: '/workspace/Graph' },
    ]);
    assert.deepEqual(clones.map(clone => [clone.repo.fullName, clone.repo.branch, clone.repo.name]), [
      ['trentluce-personal/application-workbench', 'main', 'application-workbench'],
      ['trentluce-personal/home-monitoring', 'dev', 'home-monitoring'],
      ['trentluce-personal/Graph', 'main', 'Graph'],
    ]);
    assert.ok(clones.every(clone => clone.token === 'token'));
    assert.ok(clones.every(clone => clone.container === `forge-agent-${view.id}`));

    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    assert.ok(run.includes('forge.agent.repo=trentluce-personal/application-workbench'));
    assert.ok(run.includes('forge.agent.branch=main'));
    const reposLabel = run.find(arg => arg.startsWith('forge.agent.repos='));
    assert.ok(reposLabel, 'multi-repo label was not set');
    assert.deepEqual(JSON.parse(reposLabel.slice('forge.agent.repos='.length)), view.repos);

    const configEntry = run.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(configEntry, 'OPENCODE_CONFIG_CONTENT was not set');
    const opencodeConfig = JSON.parse(configEntry.slice('OPENCODE_CONFIG_CONTENT='.length)) as {
      instructions?: string[];
    };
    assert.deepEqual(opencodeConfig.instructions, [
      '/workspace/home-monitoring/AGENTS.md',
      '/workspace/Graph/AGENTS.md',
    ]);

    const links = docker.runs
      .filter(args => args[0] === 'exec' && args.some(arg => arg.includes('ln -s')))
      .map(args => args.slice(-3));
    assert.deepEqual(links, [
      [
        '/workspace/application-workbench/.repos/trentluce-personal',
        '/workspace/application-workbench/.repos/trentluce-personal/home-monitoring',
        '/workspace/home-monitoring',
      ],
      [
        '/workspace/application-workbench/.repos/trentluce-personal',
        '/workspace/application-workbench/.repos/trentluce-personal/Graph',
        '/workspace/Graph',
      ],
    ]);
    assert.ok(
      docker.runs
        .filter(args => args[0] === 'exec' && args.some(arg => arg.includes('ln -s')))
        .every(args => args.some(arg => arg.includes('test -e'))),
      'symlink commands must verify the link resolves',
    );

    const secretFile = join(root, view.id, 'workspace', '.secrets', 'github-token');
    assert.equal(await readFile(secretFile, 'utf8'), 'token-value');
    assert.equal((await stat(secretFile)).mode & 0o777, 0o600);
    assert.equal((await stat(join(root, view.id, 'workspace', '.secrets'))).mode & 0o777, 0o700);
    await assert.rejects(
      () => stat(join(root, view.id, 'workspace', 'application-workbench', '.secrets')),
      /ENOENT/,
    );
    await assert.rejects(
      () => stat(join(root, view.id, 'workspace', 'home-monitoring', '.secrets')),
      /ENOENT/,
    );
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('updates the shared mirror and clones every repository with the token env-file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const envFiles: string[] = [];
  docker.beforeRun = async args => {
    if (args[0] !== 'exec' || !args.includes('--env-file')) return;
    const index = args.indexOf('--env-file');
    envFiles.push(await readFile(args[index + 1]!, 'utf8'));
  };
  const cacheRoot = join(root, '_cache');
  const service = new DockerWorkspaceService(docker as unknown as Docker, { ...config(root), githubToken: 'token' });
  try {
    const view = await service.create({
      repos: [
        { fullName: 'owner/one' },
        { fullName: 'owner/two', branch: 'dev' },
      ],
    });
    assert.equal(envFiles.length, 4);
    for (const name of ['one', 'two']) {
      const matches = envFiles.filter(content => content.includes(`REPO=owner/${name}`));
      assert.equal(matches.length, 2);
      assert.ok(matches.every(content => content.includes('GITHUB_TOKEN=token')));
    }
    assert.ok(envFiles.some(content => content.includes('BRANCH=main')));
    assert.ok(envFiles.some(content => content.includes('BRANCH=dev')));

    const execs = docker.runs.filter(args => args[0] === 'exec' && args.includes('--env-file'));
    assert.equal(execs.length, 4);
    assert.ok(execs.every(args => args.includes('agent')));

    const mirrors = execs.filter(args => args.some(arg => arg.includes('git clone --mirror')));
    assert.equal(mirrors.length, 2);
    for (const args of mirrors) {
      const script = args.at(-1)!;
      assert.match(script, /flock 9/);
      assert.match(script, /fetch --prune/);
      assert.match(script, /remote set-url origin "\$PUBLIC_REMOTE_URL"/);
      assert.match(script, /gc\.pruneExpire never/);
      assert.match(script, /\$CACHE_ROOT\/\$REPO\.lock/);
    }

    const clones = execs.filter(args => args.some(arg => arg.includes('git clone --reference')));
    assert.equal(clones.length, 2);
    for (const args of clones) {
      const script = args.at(-1)!;
      assert.match(script, /git clone --reference "\$cache"/);
      assert.match(script, /--branch "\$BRANCH"/);
      assert.match(script, /remote set-url origin "\$PUBLIC_REMOTE_URL"/);
      assert.ok(!script.includes('flock'), 'the per-repo lock must not be held across the workspace clone');
    }

    const tempCreate = docker.runs.find(args => args[0] === 'create');
    assert.ok(tempCreate?.includes(`${cacheRoot}:/repo-cache`));
    const finalRun = docker.runs.find(args => args[0] === 'run');
    assert.ok(finalRun, 'docker run was not called');
    const cacheMounts = finalRun.filter(arg => arg.includes(':/repo-cache/')).sort();
    assert.deepEqual(cacheMounts, [
      `${join(cacheRoot, 'owner/one.git')}:/repo-cache/owner/one.git:ro`,
      `${join(cacheRoot, 'owner/two.git')}:/repo-cache/owner/two.git:ro`,
    ].sort());
    assert.ok(
      !finalRun.some(arg => arg === `${cacheRoot}:/repo-cache:ro` || arg === `${cacheRoot}:/repo-cache`),
      'the final container must not mount the whole cache',
    );
    for (const name of ['one', 'two']) {
      assert.ok(finalRun.some(arg => arg.includes(`:/repo-cache/owner/${name}.git:ro`)));
      assert.ok(
        envFiles.some(content => content.includes(`REPO=owner/${name}`)),
        `--reference for ${name} has no REPO env`,
      );
      assert.ok(
        clones.every(args => args.at(-1)!.includes('git clone --reference "$cache"')),
        '--reference template changed',
      );
    }
    assert.ok(!docker.runs.some(args => args.some(arg => arg.includes('GITHUB_TOKEN=token'))));
    assert.equal(view.folder, '/workspace');
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('installs an executable advisory pre-push hook in every workspace clone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async (_container, repo) => {
      const [id] = await workspaceEntries(root);
      await mkdir(join(root, id!, 'workspace', repo.name), { recursive: true });
    },
  );
  try {
    const view = await service.create({
      repos: [{ fullName: 'owner/one' }, { fullName: 'owner/two', branch: 'dev' }],
    });
    for (const name of ['one', 'two']) {
      const hook = join(root, view.id, 'workspace', name, '.git', 'hooks', 'pre-push');
      const content = await readFile(hook, 'utf8');
      assert.match(content, /refusing to push to protected branch/);
      assert.match(content, /merge-base --is-ancestor/);
      assert.equal((await stat(hook)).mode & 0o111, 0o111);
    }
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('configures the Git credential helper and push env without leaking the token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'clone-secret-value' },
    async () => {},
  );
  try {
    const view = await service.create({
      repos: [
        { fullName: 'owner/application-workbench', branch: 'dev' },
        { fullName: 'owner/other', branch: 'dev' },
      ],
      harnessRepo: 'owner/application-workbench',
      secrets: { 'github-push-token': 'push-secret-value' },
    });
    const helper = '/usr/local/bin/git-credential-forge';
    const configs = docker.runs.filter(args => args[0] === 'exec' && args.includes('credential.helper'));
    assert.equal(configs.length, 2);
    assert.ok(configs.every(args => args.includes(`!${helper}`)));
    assert.deepEqual(
      configs.map(args => args[args.indexOf('-C') + 1]).sort(),
      ['/workspace/application-workbench', '/workspace/other'],
    );
    assert.ok(
      docker.runs.some(args => args[0] === 'exec' && args.includes('-x') && args.includes(helper)),
      'helper existence was not verified',
    );

    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    assert.ok(run.includes('FORGE_GIT_TOKEN_FILE=/workspace/.secrets/github-push-token'));
    assert.ok(run.includes('GIT_TERMINAL_PROMPT=0'));
    assert.ok(!run.some(arg => arg.includes('push-secret-value')), 'push token must not be passed to docker run');
    assert.ok(!run.some(arg => arg.includes('clone-secret-value')), 'clone token must not be passed to docker run');

    const pushFile = join(root, view.id, 'workspace', '.secrets', 'github-push-token');
    assert.equal(await readFile(pushFile, 'utf8'), 'push-secret-value');
    assert.equal((await stat(pushFile)).mode & 0o777, 0o600);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('configures the image helper and workspace secrets for a no-harness task workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async () => {},
  );
  const taskId = '33333333-3333-4333-8333-333333333333';
  const taskSlug = 'tooling-home';
  const branch = `agent/${taskId}/${taskSlug}`;
  try {
    const view = await service.create({
      taskId,
      taskSlug,
      repos: [{ fullName: 'trentluce-personal/home-monitoring', branch, baseBranch: 'main' }],
      secrets: { 'github-push-token': 'push-secret-value' },
    });
    assert.equal(view.taskId, taskId);
    assert.equal(view.taskSlug, taskSlug);
    assert.equal(view.harnessRepoFullName, null);
    assert.equal(view.folder, '/workspace');
    const helper = '/usr/local/bin/git-credential-forge';
    const configs = docker.runs.filter(args => args[0] === 'exec' && args.includes('credential.helper'));
    assert.equal(configs.length, 1);
    assert.equal(configs[0]?.[configs[0].indexOf('-C') + 1], '/workspace/home-monitoring');
    assert.ok(configs[0]?.includes(`!${helper}`));
    assert.ok(
      docker.runs.some(args => args[0] === 'exec' && args.includes('-x') && args.includes(helper)),
      'the image helper was not verified',
    );
    assert.ok(
      !docker.runs.some(args => args.some(arg => arg.includes('/workspace/home-monitoring/scripts/git-credential-forge'))),
      'no harness helper path should be used',
    );
    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    assert.ok(run.includes('FORGE_GIT_TOKEN_FILE=/workspace/.secrets/github-push-token'));
    assert.ok(run.includes('GIT_TERMINAL_PROMPT=0'));
    const pushFile = join(root, view.id, 'workspace', '.secrets', 'github-push-token');
    assert.equal(await readFile(pushFile, 'utf8'), 'push-secret-value');
    assert.equal((await stat(pushFile)).mode & 0o777, 0o600);
    await assert.rejects(
      () => stat(join(root, view.id, 'workspace', 'home-monitoring', '.secrets')),
      /ENOENT/,
    );
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('fails closed when a push token is configured but the helper is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const docker = new FakeDocker(new Map());
  docker.beforeRun = args => {
    if (args[0] === 'exec' && args.includes('-x')) throw new Error('missing helper');
  };
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async () => {},
  );
  try {
    await assert.rejects(
      () => service.create({
        repos: [{ fullName: 'owner/application-workbench' }],
        secrets: { 'github-push-token': 'push-secret-value' },
      }),
      /Git credential helper is missing/,
    );
    assert.deepEqual(await workspaceEntries(root), []);
    assert.ok(docker.runs.some(args => args[0] === 'rm' && args[1] === '-f'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects duplicate repositories and more than six repositories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const service = new DockerWorkspaceService(new FakeDocker(new Map()) as unknown as Docker, config(root));
  try {
    await assert.rejects(
      () => service.create({
        repos: [{ fullName: 'owner/one' }, { fullName: 'other/one' }],
      }),
      /Duplicate repository name/,
    );
    await assert.rejects(
      () => service.create({
        repos: [{ fullName: 'owner/one' }, { fullName: 'OWNER/ONE' }],
      }),
      /Duplicate repository/,
    );
    await assert.rejects(
      () => service.create({
        repos: Array.from({ length: 7 }, (_value, index) => ({ fullName: `owner/repo-${index}` })),
      }),
      /At most 6 repositories/,
    );
    await assert.rejects(
      () => service.create({ repos: [{ fullName: 'owner/one' }], harnessRepo: 'owner/missing' }),
      /Harness repository is not in the repos list/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('defaults the harness to application-workbench or null', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async () => {},
  );
  try {
    const workbench = await service.create({
      repos: [
        { fullName: 'owner/other' },
        { fullName: 'owner/application-workbench', branch: 'dev' },
      ],
    });
    assert.equal(workbench.harnessRepoFullName, 'owner/application-workbench');
    assert.equal(workbench.harnessRepoBranch, 'dev');
    assert.equal(workbench.folder, '/workspace/application-workbench');
    assert.equal(workbench.name, 'application-workbench');

    const first = await service.create({
      repos: [{ fullName: 'owner/first' }, { fullName: 'owner/second' }],
    });
    assert.equal(first.harnessRepoFullName, null);
    assert.equal(first.harnessRepoBranch, null);
    assert.equal(first.repoFullName, null);
    assert.equal(first.folder, '/workspace');
    assert.equal(first.name, 'workspace');

    const preferred = await service.create({
      repo: { fullName: 'owner/legacy' },
      repos: [{ fullName: 'owner/one' }, { fullName: 'owner/two' }],
      harnessRepo: 'owner/two',
    });
    assert.deepEqual(preferred.repos.map(repo => repo.fullName), ['owner/one', 'owner/two']);
    assert.equal(preferred.harnessRepoFullName, 'owner/two');
    assert.equal(preferred.folder, '/workspace/two');
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('reads repositories and harness details from container labels', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const repos = [
    { fullName: 'owner/application-workbench', branch: 'main', folder: '/workspace/application-workbench' },
    { fullName: 'owner/home-monitoring', branch: 'dev', folder: '/workspace/home-monitoring' },
  ];
  const docker = new FakeDocker(
    new Map([[4096, 41000], [5173, 41001]]),
    {
      state: 'running',
      labels: {
        'forge.agent.name': 'demo',
        'forge.agent.repo': 'owner/application-workbench',
        'forge.agent.branch': 'main',
        'forge.agent.repos': JSON.stringify(repos),
      },
    },
  );
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    const view = await service.get('abc');
    assert.deepEqual(view.repos, repos);
    assert.equal(view.harnessRepoFullName, 'owner/application-workbench');
    assert.equal(view.harnessRepoBranch, 'main');
    assert.equal(view.repoFullName, 'owner/application-workbench');
    assert.equal(view.repoBranch, 'main');
    assert.equal(view.folder, '/workspace/application-workbench');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('falls back to single-repository labels for older containers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const docker = new FakeDocker(
    new Map([[4096, 41000], [5173, 41001]]),
    {
      state: 'running',
      labels: {
        'forge.agent.name': 'demo',
        'forge.agent.repo': 'owner/repo',
        'forge.agent.branch': 'dev',
      },
    },
  );
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    const view = await service.get('abc');
    assert.deepEqual(view.repos, [{ fullName: 'owner/repo', branch: 'dev', folder: '/workspace/repo' }]);
    assert.equal(view.harnessRepoFullName, 'owner/repo');
    assert.equal(view.harnessRepoBranch, 'dev');
    assert.equal(view.folder, '/workspace/repo');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writes provided secrets into the workspace tooling home', async () => {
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
    const file = join(root, view.id, 'workspace', '.secrets', 'github-token');
    assert.equal(await readFile(file, 'utf8'), 'token-value');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('cleans up the container and workspace root when a clone fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const docker = new FakeDocker(new Map());
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async () => {
      throw new Error('clone failed');
    },
  );
  try {
    await assert.rejects(
      () => service.create({ repos: [{ fullName: 'owner/repo' }] }),
      /Git clone failed/,
    );
    assert.deepEqual(await workspaceEntries(root), []);
    assert.ok(docker.runs.some(args => args[0] === 'rm' && args[1] === '-f' && args[2]?.startsWith('forge-agent-')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cleans up the container and workspace root when linking fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const docker = new FakeDocker(new Map());
  docker.beforeRun = async args => {
    if (args.some(arg => arg.includes('ln -s'))) throw new Error('link failed');
  };
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async () => {},
  );
  try {
    await assert.rejects(
      () => service.create({
        repos: [{ fullName: 'owner/harness' }, { fullName: 'owner/other' }],
        harnessRepo: 'owner/harness',
      }),
      /Could not link the workspace repositories/,
    );
    assert.deepEqual(await workspaceEntries(root), []);
    assert.ok(docker.runs.some(args => args[0] === 'rm' && args[1] === '-f' && args[2]?.startsWith('forge-agent-')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cleans up the container and workspace root when workspace setup fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const docker = new FakeDocker(new Map());
  let workspaceDir: string | null = null;
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async (_container, repo) => {
      if (!workspaceDir) {
        const [id] = await workspaceEntries(root);
        workspaceDir = join(root, id!, 'workspace');
      }
      await mkdir(join(workspaceDir, repo.name), { recursive: true });
      await writeFile(join(workspaceDir, '.secrets'), 'not a directory');
    },
  );
  try {
    await assert.rejects(
      () => service.create({
        repos: [{ fullName: 'owner/harness' }],
        secrets: { 'github-token': 'token-value' },
      }),
      /Could not create the workspace/,
    );
    assert.deepEqual(await workspaceEntries(root), []);
    assert.ok(docker.runs.some(args => args[0] === 'rm' && args[1] === '-f' && args[2]?.startsWith('forge-agent-')));
  } finally {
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

test('keeps the shared repo cache when a workspace is removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const id = 'abc';
  const directory = join(root, id);
  const cache = join(root, '_cache');
  const marker = join(cache, 'owner', 'repo.git', 'marker');
  await mkdir(join(directory, 'workspace'), { recursive: true });
  await mkdir(join(cache, 'owner', 'repo.git'), { recursive: true });
  await writeFile(marker, 'keep');
  const docker = new FakeDocker(new Map(), { state: 'running', labels: {} });
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    await service.remove(id);
    await assert.rejects(() => stat(directory), /ENOENT/);
    assert.equal(await readFile(marker, 'utf8'), 'keep');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('refuses to remove the shared cache as a workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const cache = join(root, '_cache');
  const marker = join(cache, 'marker');
  await mkdir(cache, { recursive: true });
  await writeFile(marker, 'keep');
  const docker = new FakeDocker(new Map(), { state: 'running', labels: {} });
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    await assert.rejects(() => service.remove('_cache'), /Invalid workspace id/);
    await assert.rejects(() => service.remove('..'), /Invalid workspace id/);
    assert.equal(await readFile(marker, 'utf8'), 'keep');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('does not treat a cache-like container label as a stale workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const docker = new FakeDocker(new Map(), null, [{
    id: 'c1',
    name: 'forge-agent-cache',
    state: 'exited',
    labels: { 'forge.agent': '_cache' },
  }]);
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    await service.cleanupStale();
    assert.ok(!docker.runs.some(args => args[0] === 'rm'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('creates a task workspace on the task branch based on main', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const taskId = 'd50fac17-3913-4797-8d6c-0b69db70a65a';
  const taskSlug = 'task-workspaces';
  const branch = `agent/${taskId}/${taskSlug}`;
  const clones: Array<{ repo: { fullName: string; branch: string; baseBranch?: string; name: string } }> = [];
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), githubToken: 'token' },
    async (_container, repo) => {
      clones.push({ repo });
    },
  );
  try {
    const view = await service.create({
      taskId,
      taskSlug,
      repos: [{ fullName: 'owner/repo', branch, baseBranch: 'main' }],
    });
    assert.equal(clones[0]?.repo.branch, branch);
    assert.equal(clones[0]?.repo.baseBranch, 'main');
    assert.equal(view.taskId, taskId);
    assert.equal(view.taskSlug, taskSlug);
    assert.deepEqual(view.repos, [{ fullName: 'owner/repo', branch, baseBranch: 'main', folder: '/workspace/repo' }]);
    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    assert.ok(run.includes(`forge.agent.task=${taskId}`));
    assert.ok(run.includes(`forge.agent.slug=${taskSlug}`));

    await assert.rejects(
      () => service.create({ taskId, taskSlug, repo: { fullName: 'owner/repo', branch: 'main' } }),
      /Task workspace branch/,
    );
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('checks out and recreates a task branch that only exists in the shared cache', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-clone-'));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  const cacheRoot = join(root, 'cache');
  const cache = join(cacheRoot, 'owner', 'repo.git');
  const workspaceRoot = join(root, 'workspace');
  const branch = 'agent/9bb87b32-3d24-4592-9460-232af70defcf/hello';
  const git = async (args: string[], cwd?: string) => {
    const result = await execFileAsync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return result.stdout.trim();
  };
  try {
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(dirname(cache), { recursive: true });
    await git(['init', '--bare', '--initial-branch=main', remote]);
    await git(['init', '--initial-branch=main', source]);
    await writeFile(join(source, 'README.md'), 'hello\n');
    await git(['add', '.'], source);
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], source);
    await git(['remote', 'add', 'origin', remote], source);
    await git(['push', 'origin', 'main'], source);

    await git(['switch', '-c', branch], source);
    await writeFile(join(source, 'branch.txt'), 'task\n');
    await git(['add', '.'], source);
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'task'], source);
    await git(['push', 'origin', branch], source);
    await git(['clone', '--mirror', remote, cache]);

    // The cache still has the ref, but origin no longer does. The old script
    // chose `clone --branch` from the cache and failed with
    // "Remote branch ... not found in upstream origin".
    await git(['--git-dir', remote, 'update-ref', '-d', `refs/heads/${branch}`]);
    await git(['--git-dir', cache, 'show-ref', '--verify', `refs/heads/${branch}`]);

    await execFileAsync('sh', ['-lc', workspaceCloneScript()], {
      env: {
        ...process.env,
        REPO: 'owner/repo',
        NAME: 'repo',
        BRANCH: branch,
        BASE_BRANCH: 'main',
        REMOTE_URL: remote,
        PUBLIC_REMOTE_URL: remote,
        CACHE_ROOT: cacheRoot,
        WORKSPACE_ROOT: workspaceRoot,
        HOME: root,
        GIT_TERMINAL_PROMPT: '0',
      },
    });

    const checkout = join(workspaceRoot, 'repo');
    assert.equal(await git(['branch', '--show-current'], checkout), branch);
    const localHead = await git(['rev-parse', 'HEAD'], checkout);
    assert.equal(await git(['--git-dir', remote, 'rev-parse', `refs/heads/${branch}`]), localHead);
    assert.match(workspaceCloneScript(), /git ls-remote[^\n]*\$BRANCH[\s\S]*--branch "\$BRANCH"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('mounts the published global config read-only and injects only workspace settings plus a valid default agent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await mkdir(join(configRoot, 'current'), { recursive: true });
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    {
      ...config(root),
      globalConfigRoot: configRoot,
      model: 'deepinfra/custom-model',
      defaultAgent: 'build',
      forgeMcpUrl: 'https://forge.example.com/mcp',
    },
    async (_container, repo) => {
      const [id] = await workspaceEntries(root);
      await mkdir(join(root, id!, 'workspace', repo.name), { recursive: true });
      await writeFile(join(root, id!, 'workspace', repo.name, 'AGENTS.md'), `# ${repo.name}\n`);
    },
  );
  try {
    const view = await service.create({
      repos: [
        { fullName: 'owner/application-workbench', branch: 'main' },
        { fullName: 'owner/home-monitoring', branch: 'dev' },
      ],
      harnessRepo: 'owner/application-workbench',
      secrets: { 'forge-agent-token': 'forge-token-placeholder' },
    });
    assert.equal(view.status, 'running');
    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    assert.ok(run.includes(`${configRoot}:/home/agent/.config/opencode:ro`));
    assert.ok(run.includes('OPENCODE_CONFIG_SYNC_ROOT=/home/agent/.config/opencode'));
    assert.ok(run.includes('OPENCODE_DISABLE_PROJECT_CONFIG=1'));
    assert.ok(run.includes('FORGE_SECRETS_DIR=/workspace/.secrets'));
    const entry = run.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    assert.deepEqual(JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)), {
      default_agent: 'build',
      agent: { dispatcher: { permission: FORGE_DISPATCHER_PERMISSION } },
      experimental: { mcp_timeout: 15000 },
      instructions: ['/workspace/home-monitoring/AGENTS.md'],
    });
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('sets default_agent to dispatcher and injects the full-access override when the mounted global config provides it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await writeGlobalConfig(configRoot, REQUIRED_AGENTS, ['feature-dispatch']);
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    {
      ...config(root),
      globalConfigRoot: configRoot,
      model: 'deepinfra/custom-model',
      defaultAgent: 'dispatcher',
      forgeMcpUrl: 'https://forge.example.com/mcp',
    },
  );
  try {
    await service.create({ name: 'dispatcher-default' });
    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    const entry = run.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    const openCodeConfig = JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)) as {
      model?: string;
      default_agent?: string;
      agent?: { dispatcher?: { permission?: Record<string, unknown> } };
      mcp?: unknown;
      experimental?: { mcp_timeout?: number };
    };
    assert.equal(openCodeConfig.default_agent, 'dispatcher');
    assert.equal(openCodeConfig.model, undefined);
    assert.equal(openCodeConfig.mcp, undefined);
    assert.equal(openCodeConfig.experimental?.mcp_timeout, 15000);
    assert.deepEqual(openCodeConfig.agent?.dispatcher?.permission, FORGE_DISPATCHER_PERMISSION);
    assertFullAccessPermission(openCodeConfig.agent?.dispatcher?.permission ?? {});
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('omits default_agent when the mounted global config lacks the configured agent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await writeGlobalConfig(configRoot, REQUIRED_AGENTS, ['feature-dispatch']);
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    {
      ...config(root),
      globalConfigRoot: configRoot,
      model: 'deepinfra/custom-model',
      defaultAgent: 'legacy-agent',
      forgeMcpUrl: 'https://forge.example.com/mcp',
    },
  );
  try {
    await service.create({ name: 'older-config' });
    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    const entry = run.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    const openCodeConfig = JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)) as {
      model?: string;
      default_agent?: string;
      mcp?: unknown;
      experimental?: { mcp_timeout?: number };
    };
    assert.equal(openCodeConfig.default_agent, undefined);
    assert.equal(openCodeConfig.model, undefined);
    assert.equal(openCodeConfig.mcp, undefined);
    assert.equal(openCodeConfig.experimental?.mcp_timeout, 15000);
    assert.deepEqual(
      (openCodeConfig as { agent?: { dispatcher?: { permission?: Record<string, unknown> } } }).agent?.dispatcher?.permission,
      FORGE_DISPATCHER_PERMISSION,
    );
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('keeps fallback config content and no global mount when config-sync is not installed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const globalConfigRoot = join(root, 'global-config');
  await mkdir(globalConfigRoot, { recursive: true });
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    {
      ...config(root),
      globalConfigRoot,
      model: 'deepinfra/custom-model',
      defaultAgent: 'build',
      forgeMcpUrl: 'https://forge.example.com/mcp',
    },
  );
  try {
    await service.create({ name: 'demo' });
    const run = docker.runs.find(args => args[0] === 'run');
    assert.ok(run, 'docker run was not called');
    assert.ok(!run.some(arg => arg.includes(':/home/agent/.config/opencode')));
    assert.ok(!run.includes('OPENCODE_CONFIG_SYNC_ROOT=/home/agent/.config/opencode'));
    assert.ok(!run.includes('OPENCODE_DISABLE_PROJECT_CONFIG=1'));
    assert.ok(run.includes('FORGE_SECRETS_DIR=/workspace/.secrets'));
    const entry = run.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    const openCodeConfig = JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)) as {
      model?: string;
      default_agent?: string;
      experimental?: { mcp_timeout?: number };
      mcp?: { servers?: { forge?: { url?: string } } };
    };
    assert.equal(openCodeConfig.model, 'deepinfra/custom-model');
    assert.equal(openCodeConfig.default_agent, 'build');
    assert.equal(openCodeConfig.experimental?.mcp_timeout, 15000);
    assert.equal(openCodeConfig.mcp?.servers?.forge?.url, 'https://forge.example.com/mcp');
    assert.deepEqual(
      (openCodeConfig as { agent?: { dispatcher?: { permission?: Record<string, unknown> } } }).agent?.dispatcher?.permission,
      FORGE_DISPATCHER_PERMISSION,
    );
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('restarts a running workspace, re-reads ports, and waits for health', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const healthHits: string[] = [];
  const health = createServer((request, response) => {
    healthHits.push(request.url ?? '');
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const id = 'ws-restart';
  await mkdir(join(root, id), { recursive: true });
  await writeFile(join(root, id, 'opencode-password'), 'restart-password', { mode: 0o600 });
  const docker = new FakeDocker(
    new Map([[4096, healthPort], [5173, 49998]]),
    { state: 'running', labels: { 'forge.agent.name': 'demo' } },
  );
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    const view = await service.restart(id);
    assert.equal(view.status, 'running');
    assert.equal(view.opencodePort, healthPort);
    assert.equal(view.previewPort, 49998);
    assert.ok(docker.runs.some(args => args[0] === 'restart' && args[1] === `forge-agent-${id}`));
    assert.ok(!docker.runs.some(args => args[0] === 'start'));
    assert.deepEqual(healthHits, ['/global/health']);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('does not restart a stopped workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const id = 'ws-stopped';
  await mkdir(join(root, id), { recursive: true });
  const docker = new FakeDocker(new Map(), { state: 'exited', labels: { 'forge.agent.name': 'demo' } });
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    const view = await service.restart(id);
    assert.equal(view.status, 'stopped');
    assert.equal(view.opencodePort, 0);
    assert.equal(view.previewPort, 0);
    assert.ok(!docker.runs.some(args => args[0] === 'restart'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('returns 404 when restarting a missing workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const docker = new FakeDocker(new Map(), null);
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    await assert.rejects(() => service.restart('missing'), /Workspace not found/);
    assert.ok(!docker.runs.some(args => args[0] === 'restart'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('composes the global-config template with only the requested repositories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await mkdir(join(configRoot, 'current'), { recursive: true });
  const health = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"healthy":true}');
  });
  const healthPort = await listen(health);
  const docker = new FakeDocker(new Map([[4096, healthPort], [5173, 49999]]));
  const clones: string[] = [];
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), globalConfigRoot: configRoot, githubToken: 'token' },
    async (_container, repo) => { clones.push(repo.fullName); },
  );
  const taskId = '33333333-3333-4333-8333-333333333333';
  const taskSlug = 'template-only';
  const branch = `agent/${taskId}/${taskSlug}`;
  try {
    const task = await service.create({
      taskId,
      taskSlug,
      repos: [{ fullName: 'owner/only', branch }],
    });
    assert.deepEqual(clones, ['owner/only']);
    assert.deepEqual(task.template, {
      kind: 'global-config',
      configVersion: null,
      repos: ['owner/only'],
      taskScoped: true,
      image: 'forge-agent-runtime:latest',
    });
    const free = await service.create({ name: 'free', repos: [] });
    assert.deepEqual(clones, ['owner/only']);
    assert.deepEqual(free.template, {
      kind: 'global-config',
      configVersion: null,
      repos: [],
      taskScoped: false,
      image: 'forge-agent-runtime:latest',
    });
    await assert.rejects(
      () => service.create({ taskId, taskSlug: 'no-repo' }),
      /at least one repository/,
    );
    assert.deepEqual(clones, ['owner/only']);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('refreshes a running global-config workspace by restarting and verifies global agents and skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await writeGlobalConfig(configRoot, REQUIRED_AGENTS, ['feature-dispatch']);
  const requests: string[] = [];
  const health = configApiServer(REQUIRED_AGENTS, ['feature-dispatch'], requests);
  const healthPort = await listen(health);
  const id = 'ws-refresh';
  await mkdir(join(root, id, 'workspace', 'repo'), { recursive: true });
  await mkdir(join(root, id, 'opencode'), { recursive: true });
  await writeFile(join(root, id, 'opencode-password'), 'refresh-test-password', { mode: 0o600 });
  await writeFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'keep');
  const docker = new FakeDocker(
    new Map([[4096, healthPort], [5173, 49998]]),
    {
      state: 'running',
      image: 'sha256:current',
      env: { OPENCODE_CONFIG_CONTENT: globalConfigContent() },
      labels: {
        'forge.agent.name': 'demo',
        'forge.agent.repo': 'owner/repo',
        'forge.agent.branch': 'main',
        'forge.agent.template': 'global-config',
        'forge.agent.image': 'forge-agent-runtime:latest',
        'forge.agent.repos': JSON.stringify([{ fullName: 'owner/repo', branch: 'main', folder: '/workspace/repo' }]),
      },
    },
  );
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), globalConfigRoot: configRoot },
  );
  try {
    const result = await service.refresh(id);
    assert.equal(result.workspace.status, 'running');
    assert.equal(result.refresh.recreated, false);
    assert.equal(result.refresh.restarted, true);
    assert.equal(result.refresh.imageUpdated, false);
    assert.equal(result.refresh.verified, true);
    assert.equal(result.refresh.skipped, false);
    assert.deepEqual(result.refresh.missingAgents, []);
    assert.deepEqual(result.refresh.missingSkills, []);
    for (const agent of REQUIRED_AGENTS) assert.ok(result.refresh.agents.includes(agent));
    assert.ok(result.refresh.skills.includes('feature-dispatch'));
    assert.ok(docker.runs.some(args => args[0] === 'restart' && args[1] === `forge-agent-${id}`));
    assert.ok(!docker.runs.some(args => args[0] === 'run'));
    assert.ok(requests.some(url => url.startsWith('/agent?directory=%2Fworkspace%2Frepo')));
    assert.ok(requests.some(url => url.startsWith('/skill?directory=%2Fworkspace%2Frepo')));
    assert.equal(await readFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'utf8'), 'keep');
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('does not recreate a global-config workspace when OPENCODE_CONFIG_CONTENT is unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await writeGlobalConfig(configRoot, REQUIRED_AGENTS, ['feature-dispatch']);
  const health = configApiServer(REQUIRED_AGENTS, ['feature-dispatch']);
  const healthPort = await listen(health);
  const id = 'ws-config-same';
  await mkdir(join(root, id, 'workspace', 'repo'), { recursive: true });
  await mkdir(join(root, id, 'opencode'), { recursive: true });
  await writeFile(join(root, id, 'opencode-password'), 'same-config-password', { mode: 0o600 });
  await writeFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'keep');
  const docker = new FakeDocker(
    new Map([[4096, healthPort], [5173, 49993]]),
    {
      state: 'running',
      image: 'sha256:current',
      env: { OPENCODE_CONFIG_CONTENT: globalConfigContent() },
      labels: {
        'forge.agent.name': 'same-config',
        'forge.agent.repo': 'owner/repo',
        'forge.agent.branch': 'main',
        'forge.agent.repos': JSON.stringify([{ fullName: 'owner/repo', branch: 'main', folder: '/workspace/repo' }]),
        'forge.agent.template': 'global-config',
        'forge.agent.image': 'forge-agent-runtime:latest',
      },
    },
  );
  docker.imageIdValue = 'sha256:current';
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), globalConfigRoot: configRoot },
  );
  try {
    const result = await service.refresh(id);
    assert.equal(result.refresh.recreated, false);
    assert.equal(result.refresh.restarted, true);
    assert.equal(result.refresh.imageUpdated, false);
    assert.equal(result.refresh.verified, true);
    assert.ok(docker.runs.some(args => args[0] === 'restart' && args[1] === `forge-agent-${id}`));
    assert.ok(!docker.runs.some(args => args[0] === 'run'));
    assert.equal(await readFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'utf8'), 'keep');
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('recreates a global-config workspace when OPENCODE_CONFIG_CONTENT drifts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await writeGlobalConfig(configRoot, REQUIRED_AGENTS, ['feature-dispatch']);
  const health = configApiServer(REQUIRED_AGENTS, ['feature-dispatch']);
  const healthPort = await listen(health);
  const id = 'ws-config-drift';
  await mkdir(join(root, id, 'workspace', 'repo'), { recursive: true });
  await mkdir(join(root, id, 'opencode'), { recursive: true });
  await writeFile(join(root, id, 'opencode-password'), 'drift-config-password', { mode: 0o600 });
  await writeFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'keep');
  await writeFile(join(root, id, 'opencode', 'marker.txt'), 'keep-opencode');
  const staleConfig = JSON.stringify({
    default_agent: 'sandbox',
    agent: { dispatcher: { permission: { '*': 'deny', '.env': 'ask' } } },
    experimental: { mcp_timeout: 15000 },
  });
  const docker = new FakeDocker(
    new Map([[4096, healthPort], [5173, 49992]]),
    {
      state: 'running',
      image: 'sha256:current',
      env: { OPENCODE_CONFIG_CONTENT: staleConfig },
      labels: {
        'forge.agent.name': 'config-drift',
        'forge.agent.repo': 'owner/repo',
        'forge.agent.branch': 'main',
        'forge.agent.repos': JSON.stringify([{ fullName: 'owner/repo', branch: 'main', folder: '/workspace/repo' }]),
        'forge.agent.template': 'global-config',
        'forge.agent.image': 'forge-agent-runtime:latest',
      },
    },
  );
  docker.imageIdValue = 'sha256:current';
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), globalConfigRoot: configRoot },
  );
  try {
    const result = await service.refresh(id);
    assert.equal(result.refresh.recreated, true);
    assert.equal(result.refresh.restarted, true);
    assert.equal(result.refresh.imageUpdated, false);
    assert.equal(result.refresh.verified, true);
    assert.ok(!docker.runs.some(args => args[0] === 'restart'));
    const run = docker.runs.find(args => args[0] === 'run' && args.includes(`forge-agent-${id}`));
    assert.ok(run, 'docker run was not called');
    const entry = run.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    const openCodeConfig = JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)) as {
      default_agent?: string;
      agent?: { dispatcher?: { permission?: Record<string, unknown> } };
    };
    assert.equal(openCodeConfig.default_agent, 'dispatcher');
    assert.deepEqual(openCodeConfig.agent?.dispatcher?.permission, FORGE_DISPATCHER_PERMISSION);
    assertFullAccessPermission(openCodeConfig.agent?.dispatcher?.permission ?? {});
    assert.ok(run.includes(`${join(root, id, 'workspace')}:/workspace`));
    assert.ok(run.includes(`${join(root, id, 'opencode')}:/home/agent/.local/share/opencode`));
    assert.ok(run.includes(`${configRoot}:/home/agent/.config/opencode:ro`));
    assert.ok(docker.runs.some(args => args[0] === 'stop' && args[1] === `forge-agent-${id}`));
    assert.ok(docker.runs.some(args => args[0] === 'rename' && args[1] === `forge-agent-${id}`));
    assert.equal(await readFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'utf8'), 'keep');
    assert.equal(await readFile(join(root, id, 'opencode', 'marker.txt'), 'utf8'), 'keep-opencode');
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('recreates a global-config workspace when OPENCODE_CONFIG_CONTENT is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await writeGlobalConfig(configRoot, REQUIRED_AGENTS, ['feature-dispatch']);
  const health = configApiServer(REQUIRED_AGENTS, ['feature-dispatch']);
  const healthPort = await listen(health);
  const id = 'ws-config-missing';
  await mkdir(join(root, id, 'workspace', 'repo'), { recursive: true });
  await mkdir(join(root, id, 'opencode'), { recursive: true });
  await writeFile(join(root, id, 'opencode-password'), 'missing-config-password', { mode: 0o600 });
  await writeFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'keep');
  const docker = new FakeDocker(
    new Map([[4096, healthPort], [5173, 49991]]),
    {
      state: 'running',
      image: 'sha256:current',
      labels: {
        'forge.agent.name': 'config-missing',
        'forge.agent.repo': 'owner/repo',
        'forge.agent.branch': 'main',
        'forge.agent.repos': JSON.stringify([{ fullName: 'owner/repo', branch: 'main', folder: '/workspace/repo' }]),
        'forge.agent.template': 'global-config',
        'forge.agent.image': 'forge-agent-runtime:latest',
      },
    },
  );
  docker.imageIdValue = 'sha256:current';
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), globalConfigRoot: configRoot },
  );
  try {
    const result = await service.refresh(id);
    assert.equal(result.refresh.recreated, true);
    assert.equal(result.refresh.restarted, true);
    assert.equal(result.refresh.imageUpdated, false);
    assert.equal(result.refresh.verified, true);
    const run = docker.runs.find(args => args[0] === 'run' && args.includes(`forge-agent-${id}`));
    assert.ok(run, 'docker run was not called');
    const entry = run.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(entry, 'OPENCODE_CONFIG_CONTENT was not set');
    const openCodeConfig = JSON.parse(entry.slice('OPENCODE_CONFIG_CONTENT='.length)) as {
      default_agent?: string;
      agent?: { dispatcher?: { permission?: Record<string, unknown> } };
    };
    assert.equal(openCodeConfig.default_agent, 'dispatcher');
    assert.deepEqual(openCodeConfig.agent?.dispatcher?.permission, FORGE_DISPATCHER_PERMISSION);
    assert.equal(await readFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'utf8'), 'keep');
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('recreates a workspace to mount the current global config and preserves workspace data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  const versionDir = join(configRoot, 'versions', 'abc123');
  await writeConfigSnapshot(versionDir, REQUIRED_AGENTS, ['feature-dispatch']);
  await symlink(versionDir, join(configRoot, 'current'), process.platform === 'win32' ? 'junction' : 'dir');
  const requests: string[] = [];
  const health = configApiServer(REQUIRED_AGENTS, ['feature-dispatch'], requests);
  const healthPort = await listen(health);
  const id = 'ws-recreate';
  const taskId = '44444444-4444-4444-8444-444444444444';
  const taskSlug = 'mount-config';
  const branch = `agent/${taskId}/${taskSlug}`;
  await mkdir(join(root, id, 'workspace', 'repo'), { recursive: true });
  await mkdir(join(root, id, 'opencode'), { recursive: true });
  await writeFile(join(root, id, 'opencode-password'), 'recreate-test-password', { mode: 0o600 });
  await writeFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'keep');
  await mkdir(join(root, id, 'workspace', '.secrets'), { recursive: true, mode: 0o700 });
  await writeFile(join(root, id, 'workspace', '.secrets', 'forge-agent-token'), 'token-placeholder', { mode: 0o600 });
  const docker = new FakeDocker(
    new Map([[4096, healthPort], [5173, 49997]]),
    {
      state: 'running',
      image: 'sha256:same',
      labels: {
        'forge.agent.name': 'task',
        'forge.agent.repo': 'owner/repo',
        'forge.agent.branch': branch,
        'forge.agent.repos': JSON.stringify([{ fullName: 'owner/repo', branch, folder: '/workspace/repo' }]),
        'forge.agent.task': taskId,
        'forge.agent.slug': taskSlug,
        'forge.agent.image': 'forge-agent-runtime:old',
      },
    },
  );
  docker.imageIdValue = 'sha256:same';
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), globalConfigRoot: configRoot },
  );
  try {
    const result = await service.refresh(id);
    assert.equal(result.refresh.recreated, true);
    assert.equal(result.refresh.imageUpdated, false);
    assert.equal(result.refresh.verified, true);
    assert.equal(result.refresh.configVersion, 'abc123');
    assert.deepEqual(result.workspace.template, {
      kind: 'global-config',
      configVersion: 'abc123',
      repos: ['owner/repo'],
      taskScoped: true,
      image: 'forge-agent-runtime:latest',
    });
    const stopIndex = docker.runs.findIndex(args => args[0] === 'stop' && args[1] === `forge-agent-${id}`);
    const renameIndex = docker.runs.findIndex(args => args[0] === 'rename' && args[1] === `forge-agent-${id}`);
    const runIndex = docker.runs.findIndex(args => args[0] === 'run' && args.includes(`forge-agent-${id}`));
    assert.ok(stopIndex >= 0);
    assert.ok(renameIndex > stopIndex);
    assert.ok(runIndex > renameIndex);
    const backup = docker.runs[renameIndex]![2]!;
    assert.match(backup, new RegExp(`^forge-agent-${id}-old-`));
    assert.ok(docker.runs.some(args => args[0] === 'rm' && args[1] === '-f' && args[2] === backup));
    const run = docker.runs[runIndex]!;
    assert.ok(run.includes(`${configRoot}:/home/agent/.config/opencode:ro`));
    assert.ok(run.includes('OPENCODE_CONFIG_SYNC_ROOT=/home/agent/.config/opencode'));
    assert.ok(run.includes('OPENCODE_DISABLE_PROJECT_CONFIG=1'));
    assert.ok(run.includes('OPENCODE_SERVER_PASSWORD=recreate-test-password'));
    assert.ok(run.includes('forge.agent.template=global-config'));
    assert.ok(run.includes('forge.agent.image=forge-agent-runtime:latest'));
    assert.ok(run.includes(`forge.agent.task=${taskId}`));
    assert.ok(run.includes(`forge.agent.slug=${taskSlug}`));
    assert.ok(run.includes('forge.agent.repo=owner/repo'));
    assert.ok(run.includes(`${join(root, id, 'workspace')}:/workspace`));
    assert.ok(run.includes(`${join(root, id, 'opencode')}:/home/agent/.local/share/opencode`));
    assert.ok(run.includes('forge-agent-runtime:latest'));
    assert.equal(await readFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'utf8'), 'keep');
    assert.equal(await readFile(join(root, id, 'workspace', '.secrets', 'forge-agent-token'), 'utf8'), 'token-placeholder');
    assert.equal(await readFile(join(root, id, 'opencode-password'), 'utf8'), 'recreate-test-password');
    assert.ok(requests.some(url => url.startsWith('/agent?directory=%2Fworkspace%2Frepo')));
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('updates the agent image when a newer image is available', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const health = configApiServer([], []);
  const healthPort = await listen(health);
  const id = 'ws-image';
  await mkdir(join(root, id, 'workspace', 'repo'), { recursive: true });
  await mkdir(join(root, id, 'opencode'), { recursive: true });
  await writeFile(join(root, id, 'opencode-password'), 'image-test-password', { mode: 0o600 });
  await writeFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'keep');
  const docker = new FakeDocker(
    new Map([[4096, healthPort], [5173, 49996]]),
    {
      state: 'running',
      image: 'sha256:old',
      labels: {
        'forge.agent.name': 'image',
        'forge.agent.template': 'fallback',
        'forge.agent.image': 'forge-agent-runtime:old',
        'forge.agent.repos': JSON.stringify([{ fullName: 'owner/repo', branch: 'main', folder: '/workspace/repo' }]),
      },
    },
  );
  docker.imageIdValue = 'sha256:new';
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    const result = await service.refresh(id);
    assert.equal(result.refresh.imageUpdated, true);
    assert.equal(result.refresh.recreated, true);
    assert.equal(result.refresh.skipped, true);
    assert.equal(result.refresh.verified, true);
    const run = docker.runs.find(args => args[0] === 'run' && args.includes(`forge-agent-${id}`));
    assert.ok(run, 'docker run was not called');
    assert.ok(run.includes('forge-agent-runtime:latest'));
    assert.ok(!run.some(arg => arg.includes(':/home/agent/.config/opencode')));
    assert.ok(!run.includes('OPENCODE_CONFIG_SYNC_ROOT=/home/agent/.config/opencode'));
    assert.ok(run.includes('forge.agent.template=fallback'));
    assert.equal(await readFile(join(root, id, 'workspace', 'repo', 'marker.txt'), 'utf8'), 'keep');
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
  }
});

test('reports missing global config agents and skills after refresh', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await writeGlobalConfig(configRoot, REQUIRED_AGENTS, ['feature-dispatch']);
  const health = configApiServer(['dispatcher'], []);
  const healthPort = await listen(health);
  const id = 'ws-missing';
  await mkdir(join(root, id, 'workspace'), { recursive: true });
  await mkdir(join(root, id, 'opencode'), { recursive: true });
  await writeFile(join(root, id, 'opencode-password'), 'missing-test-password', { mode: 0o600 });
  const docker = new FakeDocker(
    new Map([[4096, healthPort], [5173, 49995]]),
    {
      state: 'running',
      image: 'sha256:current',
      labels: {
        'forge.agent.name': 'missing',
        'forge.agent.template': 'global-config',
        'forge.agent.image': 'forge-agent-runtime:latest',
      },
    },
  );
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), globalConfigRoot: configRoot },
  );
  try {
    const result = await service.refresh(id);
    assert.equal(result.workspace.status, 'running');
    assert.equal(result.refresh.verified, false);
    assert.equal(result.refresh.skipped, false);
    assert.deepEqual(result.refresh.agents, ['dispatcher']);
    assert.deepEqual(result.refresh.skills, []);
    for (const agent of REQUIRED_AGENTS.filter(name => name !== 'dispatcher')) {
      assert.ok(result.refresh.missingAgents.includes(agent));
    }
    assert.deepEqual(result.refresh.missingSkills, ['feature-dispatch']);
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('starts a stopped workspace when refreshing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const configRoot = await mkdtemp(join(tmpdir(), 'agent-host-global-config-'));
  await writeGlobalConfig(configRoot, REQUIRED_AGENTS, ['feature-dispatch']);
  const health = configApiServer(REQUIRED_AGENTS, ['feature-dispatch']);
  const healthPort = await listen(health);
  const id = 'ws-stopped-refresh';
  await mkdir(join(root, id, 'opencode'), { recursive: true });
  await writeFile(join(root, id, 'opencode-password'), 'stopped-test-password', { mode: 0o600 });
  const docker = new FakeDocker(
    new Map([[4096, healthPort], [5173, 49994]]),
    {
      state: 'exited',
      image: 'sha256:current',
      env: { OPENCODE_CONFIG_CONTENT: globalConfigContent() },
      labels: {
        'forge.agent.name': 'stopped',
        'forge.agent.template': 'global-config',
        'forge.agent.image': 'forge-agent-runtime:latest',
      },
    },
  );
  const service = new DockerWorkspaceService(
    docker as unknown as Docker,
    { ...config(root), globalConfigRoot: configRoot },
  );
  try {
    const result = await service.refresh(id);
    assert.equal(result.workspace.status, 'running');
    assert.equal(result.refresh.restarted, true);
    assert.equal(result.refresh.verified, true);
    assert.ok(docker.runs.some(args => args[0] === 'start' && args[1] === `forge-agent-${id}`));
    assert.ok(!docker.runs.some(args => args[0] === 'restart'));
  } finally {
    close(health);
    await rm(root, { recursive: true, force: true });
    await rm(configRoot, { recursive: true, force: true });
  }
});

test('returns 404 when refreshing a missing workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-ws-'));
  const docker = new FakeDocker(new Map(), null);
  const service = new DockerWorkspaceService(docker as unknown as Docker, config(root));
  try {
    await assert.rejects(() => service.refresh('missing'), /Workspace not found/);
    assert.ok(!docker.runs.some(args => args[0] === 'run' || args[0] === 'restart' || args[0] === 'start'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
