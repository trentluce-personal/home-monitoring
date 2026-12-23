import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentHostConfig } from '../src/config.ts';
import type { Docker } from '../src/docker.ts';
import { createAgentHostServer } from '../src/server.ts';
import type { WorkspaceService, WorkspaceView } from '../src/workspaces.ts';
import { close, listen } from './helpers.ts';

const config: AgentHostConfig = {
  token: 'test-token',
  host: '127.0.0.1',
  port: 0,
  image: 'image',
  workspaceRoot: '/tmp/agent-host-test',
  repoCacheRoot: '/tmp/agent-host-test/_cache',
  globalConfigRoot: '/tmp/agent-host-test/global-config',
  memoryLimit: '1g',
  cpuLimit: '1',
  pidsLimit: 128,
  githubToken: '',
};

const view: WorkspaceView = {
  id: 'ws1',
  name: 'demo',
  containerName: 'forge-agent-ws1',
  status: 'running',
  folder: '/workspace',
  repos: [],
  harnessRepoFullName: null,
  harnessRepoBranch: null,
  repoFullName: null,
  repoBranch: null,
  opencodePort: 0,
  previewPort: 0,
};

function service(overrides: Partial<WorkspaceService> = {}): WorkspaceService {
  return {
    list: async () => [view],
    get: async () => view,
    create: async () => view,
    start: async () => view,
    stop: async () => ({ ...view, status: 'stopped' }),
    restart: async () => view,
    refresh: async () => ({
      workspace: view,
      refresh: {
        configVersion: 'config-v1',
        imageUpdated: false,
        recreated: false,
        restarted: true,
        verified: true,
        skipped: false,
        agents: ['dispatcher'],
        skills: ['feature-dispatch'],
        missingAgents: [],
        missingSkills: [],
      },
    }),
    remove: async () => {},
    resolve: async () => ({ view, password: 'pw' }),
    cleanupStale: async () => {},
    ...overrides,
  };
}

const docker = { available: async () => true } as unknown as Docker;
const auth = { authorization: 'Bearer test-token' };

test('rejects requests without a bearer token', async () => {
  const { server } = createAgentHostServer(config, { service: service(), docker });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(response.status, 401);
  } finally {
    close(server);
  }
});

test('reports health and lists workspaces', async () => {
  const { server } = createAgentHostServer(config, { service: service(), docker });
  const port = await listen(server);
  try {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`, { headers: auth });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, docker: true, workspaces: 1 });

    const list = await fetch(`http://127.0.0.1:${port}/workspaces`, { headers: auth });
    assert.equal(list.status, 200);
    assert.equal((await list.json() as { workspaces: WorkspaceView[] }).workspaces[0]?.id, 'ws1');
  } finally {
    close(server);
  }
});

test('serves the OpenCode log tail for stopped workspaces and rejects unsafe input', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-server-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, view.id, 'opencode', 'log', 'opencode.log');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, 'one\ntwo\nthree\n');
  const { server } = createAgentHostServer({ ...config, workspaceRoot: root }, {
    service: service({ get: async () => ({ ...view, status: 'stopped' }) }),
    docker,
  });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/workspaces/ws1/logs/opencode?lines=2`, { headers: auth });
    assert.equal(response.status, 200);
    const body = await response.json() as { log: { lines: string[]; truncated: boolean } };
    assert.deepEqual(body.log.lines, ['two', 'three']);
    assert.equal(body.log.truncated, true);

    const traversal = await fetch(`http://127.0.0.1:${port}/workspaces/..%2Fescape/logs/opencode`, { headers: auth });
    assert.equal(traversal.status, 400);

    const capped = await fetch(`http://127.0.0.1:${port}/workspaces/ws1/logs/opencode?lines=501`, { headers: auth });
    assert.equal(capped.status, 400);

    await rm(file);
    const missing = await fetch(`http://127.0.0.1:${port}/workspaces/ws1/logs/opencode`, { headers: auth });
    assert.equal(missing.status, 404);

    await writeFile(file, '');
    const empty = await fetch(`http://127.0.0.1:${port}/workspaces/ws1/logs/opencode`, { headers: auth });
    assert.equal(empty.status, 200);
    assert.deepEqual((await empty.json() as { log: { lines: string[]; empty: boolean } }).log.lines, []);
  } finally {
    close(server);
  }
});

test('does not serve a log through a symlinked intermediate directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-server-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = join(root, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'opencode.log'), 'outside secret\n');
  const opencodeDir = join(root, view.id, 'opencode');
  await mkdir(opencodeDir, { recursive: true });
  await symlink(outside, join(opencodeDir, 'log'), 'dir');
  const { server } = createAgentHostServer({ ...config, workspaceRoot: root }, { service: service(), docker });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/workspaces/ws1/logs/opencode`, { headers: auth });
    assert.equal(response.status, 404);
    assert.doesNotMatch(await response.text(), /outside secret/);
  } finally {
    close(server);
  }
});

test('restarts a workspace through POST /workspaces/:id/restart', async () => {
  let restarted = '';
  const { server } = createAgentHostServer(config, {
    service: service({
      restart: async id => {
        restarted = id;
        return view;
      },
    }),
    docker,
  });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/workspaces/ws1/restart`, {
      method: 'POST',
      headers: auth,
    });
    assert.equal(response.status, 200);
    assert.equal(restarted, 'ws1');
    const body = await response.json() as { workspace: WorkspaceView };
    assert.equal(body.workspace.id, 'ws1');
    assert.equal(body.workspace.status, 'running');
  } finally {
    close(server);
  }
});

test('refreshes a workspace through POST /workspaces/:id/refresh', async () => {
  let refreshed = '';
  const { server } = createAgentHostServer(config, {
    service: service({
      refresh: async id => {
        refreshed = id;
        return {
          workspace: view,
          refresh: {
            configVersion: 'config-v1',
            imageUpdated: true,
            recreated: true,
            restarted: true,
            verified: true,
            skipped: false,
            agents: ['dispatcher'],
            skills: ['feature-dispatch'],
            missingAgents: [],
            missingSkills: [],
          },
        };
      },
    }),
    docker,
  });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/workspaces/ws1/refresh`, {
      method: 'POST',
      headers: auth,
    });
    assert.equal(response.status, 200);
    assert.equal(refreshed, 'ws1');
    const body = await response.json() as { workspace: WorkspaceView; refresh: { verified: boolean; imageUpdated: boolean } };
    assert.equal(body.workspace.id, 'ws1');
    assert.equal(body.refresh.verified, true);
    assert.equal(body.refresh.imageUpdated, true);
  } finally {
    close(server);
  }
});

test('returns 404 for unknown routes', async () => {
  const { server } = createAgentHostServer(config, { service: service(), docker });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/nope`, { headers: auth });
    assert.equal(response.status, 404);
  } finally {
    close(server);
  }
});

test('proxies OpenCode requests with basic auth and preserves the path', async () => {
  const upstream = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ path: request.url, auth: request.headers.authorization }));
  });
  const upstreamPort = await listen(upstream);
  const { server } = createAgentHostServer(config, {
    docker,
    service: service({ resolve: async () => ({ view: { ...view, opencodePort: upstreamPort }, password: 'pw' }) }),
  });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/agents/ws1/global/health?x=1`, { headers: auth });
    assert.equal(response.status, 200);
    const body = await response.json() as { path: string; auth: string };
    assert.equal(body.path, '/global/health?x=1');
    assert.equal(body.auth, `Basic ${Buffer.from('opencode:pw').toString('base64')}`);
  } finally {
    close(server);
    close(upstream);
  }
});

test('proxies preview requests without basic auth', async () => {
  const upstream = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ path: request.url, auth: request.headers.authorization ?? null }));
  });
  const upstreamPort = await listen(upstream);
  const { server } = createAgentHostServer(config, {
    docker,
    service: service({ get: async () => ({ ...view, previewPort: upstreamPort }) }),
  });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/preview/ws1/index.html`, { headers: auth });
    assert.equal(response.status, 200);
    const body = await response.json() as { path: string; auth: string | null };
    assert.equal(body.path, '/index.html');
    assert.equal(body.auth, null);
  } finally {
    close(server);
    close(upstream);
  }
});

test('streams server-sent events from the OpenCode proxy', async () => {
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    response.write('data: one\n\n');
    setTimeout(() => {
      response.write('data: two\n\n');
      response.end();
    }, 50);
  });
  const upstreamPort = await listen(upstream);
  const { server } = createAgentHostServer(config, {
    docker,
    service: service({ resolve: async () => ({ view: { ...view, opencodePort: upstreamPort }, password: 'pw' }) }),
  });
  const port = await listen(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/agents/ws1/event`, { headers: auth });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    assert.match(decoder.decode(first.value), /data: one/);
    let rest = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += decoder.decode(chunk.value);
    }
    assert.match(rest, /data: two/);
  } finally {
    close(server);
    close(upstream);
  }
});

test('proxies WebSocket upgrades and injects OpenCode basic auth', async () => {
  const seen: Array<string | undefined> = [];
  const upstreamSockets = new Set<Socket>();
  const upstream = createServer();
  upstream.on('upgrade', (request, socket) => {
    upstreamSockets.add(socket);
    socket.on('close', () => upstreamSockets.delete(socket));
    seen.push(request.headers.authorization);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', data => socket.write(data));
  });
  const upstreamPort = await listen(upstream);
  const { server } = createAgentHostServer(config, {
    docker,
    service: service({ resolve: async () => ({ view: { ...view, opencodePort: upstreamPort }, password: 'pw' }) }),
  });
  const port = await listen(server);
  const client = connect(port, '127.0.0.1');
  let received = '';
  client.on('data', data => {
    received += data.toString();
  });
  const waitFor = async (pattern: RegExp, timeout = 2_000): Promise<void> => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (pattern.test(received)) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${pattern}; received ${received}`);
  };
  try {
    client.write('GET /api/agents/ws1/pty HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nAuthorization: Bearer test-token\r\n\r\n');
    await waitFor(/101 Switching Protocols/);
    assert.equal(seen[0], `Basic ${Buffer.from('opencode:pw').toString('base64')}`);
    client.write('ping');
    await waitFor(/ping/);
  } finally {
    client.destroy();
    for (const socket of upstreamSockets) socket.destroy();
    close(server);
    close(upstream);
  }
});
