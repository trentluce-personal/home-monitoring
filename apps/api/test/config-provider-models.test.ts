import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import type { AgentHostWorkspace } from '../src/agent-host.ts';
import { MemoryAuth, MemorySecrets } from './helpers.ts';
import { MemoryConfigPersistence } from './config-fake.ts';
import { assert } from './expected-v3.ts';

interface FakeProviderHostState {
  workspaces: AgentHostWorkspace[];
  providers: Record<string, unknown>;
  failIds: Set<string>;
  calls: string[];
  listCalls: number;
}

function workspace(id: string, status: 'running' | 'stopped', opencodePort: number): AgentHostWorkspace {
  return {
    id,
    name: id,
    containerName: `forge-agent-${id}`,
    status,
    folder: '/workspace',
    repoFullName: null,
    repoBranch: null,
    opencodePort,
    previewPort: 0,
  };
}

function fakeProviderHost(token: string, state: FakeProviderHostState): Server {
  return createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401);
      response.end();
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/workspaces' && request.method === 'GET') {
      state.listCalls += 1;
      response.end(JSON.stringify({ workspaces: state.workspaces }));
      return;
    }
    const providerMatch = /^\/api\/agents\/([^/]+)\/config\/providers$/.exec(url.pathname);
    if (providerMatch && request.method === 'GET') {
      const id = decodeURIComponent(providerMatch[1]!);
      state.calls.push(id);
      if (state.failIds.has(id)) {
        response.writeHead(503);
        response.end(JSON.stringify({ error: 'Provider catalog unavailable.' }));
        return;
      }
      response.end(JSON.stringify(state.providers[id] ?? { providers: [] }));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: 'not found' }));
  });
}

async function fixture(t: TestContext, options: { agentHost?: { state: FakeProviderHostState; token: string } } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'config-provider-models-'));
  const dbPath = join(directory, 'test.sqlite');
  const agentHost = options.agentHost
    ? fakeProviderHost(options.agentHost.token, options.agentHost.state)
    : null;
  const agentPort = agentHost ? await new Promise<number>(resolve => agentHost.listen(0, '127.0.0.1', () => resolve((agentHost.address() as AddressInfo).port))) : 0;
  const env: NodeJS.ProcessEnv = agentHost
    ? {
        AGENT_HOST_URL: `http://127.0.0.1:${agentPort}`,
        AGENT_HOST_TOKEN: options.agentHost!.token,
      }
    : {};
  const backlog = openStore(dbPath, false);
  const server = createApp({
    dbPath,
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    secretsKeyPath: join(directory, 'secrets.key'),
    env,
    backlogStore: { ...backlog, secrets: new MemorySecrets(), config: new MemoryConfigPersistence() },
    authStore: new MemoryAuth(),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    if (agentHost) {
      agentHost.closeAllConnections();
      agentHost.close();
    }
    await rm(directory, { recursive: true, force: true });
  });
  async function request(path: string, method = 'GET', body?: unknown, cookie?: string) {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = response.headers.getSetCookie()[0] ?? '';
    const data = response.status === 204 ? undefined : await response.json();
    return { status: response.status, data, cookie: setCookie.split(';')[0] ?? '' };
  }
  return { request };
}

async function setupUsers(f: Awaited<ReturnType<typeof fixture>>) {
  const setup = await f.request('/api/auth/setup', 'POST', { username: 'owner', password: 'owner-password-1' });
  assert.equal(setup.status, 201);
  const createUser = async (username: string, role: 'admin' | 'member') => {
    const created = await f.request('/api/admin/users', 'POST', { username, password: `${username}-password-1`, role }, setup.cookie);
    assert.equal(created.status, 201);
    const login = await f.request('/api/auth/login', 'POST', { username, password: `${username}-password-1` });
    assert.equal(login.status, 200);
    const changed = await f.request('/api/auth/password', 'POST', {
      currentPassword: `${username}-password-1`,
      newPassword: `${username}-password-2`,
    }, login.cookie);
    assert.equal(changed.status, 200);
    return changed.cookie;
  };
  const adminCookie = await createUser('admin1', 'admin');
  const memberCookie = await createUser('member1', 'member');
  return { ownerCookie: setup.cookie, adminCookie, memberCookie };
}

test('provider-models route requires admin and returns empty without an agent host', async (t) => {
  const f = await fixture(t);
  const { ownerCookie, adminCookie, memberCookie } = await setupUsers(f);

  assert.equal((await f.request('/api/config/provider-models')).status, 401);
  assert.equal((await f.request('/api/config/provider-models', 'GET', undefined, memberCookie)).status, 403);

  for (const cookie of [ownerCookie, adminCookie]) {
    const result = await f.request('/api/config/provider-models', 'GET', undefined, cookie);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { providers: [] });
  }
});

test('provider-models route proxies the first reachable running workspace catalog', async (t) => {
  const payload = {
    providers: [
      {
        id: 'deepinfra',
        name: 'DeepInfra',
        models: {
          'deepseek-ai/DeepSeek-V4.1-Flash-1017': {
            id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
            modelID: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
            name: 'DeepSeek V4.1 Flash',
            providerID: 'deepinfra',
            limit: { context: 128000, output: 8192 },
          },
        },
      },
    ],
  };
  const state: FakeProviderHostState = {
    workspaces: [
      workspace('ws-stopped', 'stopped', 41000),
      workspace('ws-no-port', 'running', 0),
      workspace('ws-fail', 'running', 41001),
      workspace('ws-ok', 'running', 41002),
    ],
    providers: {
      'ws-no-port': { providers: [{ id: 'wrong', name: 'Wrong', models: {} }] },
      'ws-fail': { providers: [{ id: 'wrong', name: 'Wrong', models: {} }] },
      'ws-ok': payload,
    },
    failIds: new Set(['ws-fail']),
    calls: [],
    listCalls: 0,
  };
  const f = await fixture(t, { agentHost: { state, token: 'agent-secret' } });
  const { ownerCookie, adminCookie, memberCookie } = await setupUsers(f);

  assert.equal((await f.request('/api/config/provider-models', 'GET', undefined, memberCookie)).status, 403);

  const owner = await f.request('/api/config/provider-models', 'GET', undefined, ownerCookie);
  assert.equal(owner.status, 200);
  assert.deepEqual(owner.data, payload);
  assert.deepEqual(state.calls, ['ws-fail', 'ws-ok']);

  const admin = await f.request('/api/config/provider-models', 'GET', undefined, adminCookie);
  assert.equal(admin.status, 200);
  assert.deepEqual(admin.data, payload);
  assert.deepEqual(state.calls, ['ws-fail', 'ws-ok', 'ws-fail', 'ws-ok']);

  state.failIds.add('ws-ok');
  const allFail = await f.request('/api/config/provider-models', 'GET', undefined, ownerCookie);
  assert.equal(allFail.status, 200);
  assert.deepEqual(allFail.data, { providers: [] });

  state.workspaces = [workspace('ws-stopped', 'stopped', 41000), workspace('ws-no-port', 'running', 0)];
  const noRunning = await f.request('/api/config/provider-models', 'GET', undefined, ownerCookie);
  assert.equal(noRunning.status, 200);
  assert.deepEqual(noRunning.data, { providers: [] });

  state.workspaces = [workspace('ws-ok', 'running', 41002)];
  state.failIds = new Set();
  state.providers['ws-ok'] = { providers: 'not-an-array' };
  const invalidShape = await f.request('/api/config/provider-models', 'GET', undefined, ownerCookie);
  assert.equal(invalidShape.status, 200);
  assert.deepEqual(invalidShape.data, { providers: [] });
});
