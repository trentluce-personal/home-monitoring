import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createAgentWorkspaceService } from '../src/agent-workspaces.ts';
import type { AgentHostClient, AgentHostCreateInput, AgentHostWorkspace } from '../src/agent-host.ts';
import type { AgentWorkspace } from '../src/backlog-store.ts';
import { HttpError } from '../src/validation.ts';
import { FakeAgentStore } from './helpers.ts';

const liveId = '11111111-1111-1111-1111-111111111111';
const live: AgentHostWorkspace = {
  id: liveId,
  name: 'demo',
  containerName: `forge-agent-${liveId}`,
  status: 'running',
  folder: '/workspace',
  repoFullName: null,
  repoBranch: null,
  opencodePort: 41000,
  previewPort: 41001,
};

function client(overrides: Partial<AgentHostClient> = {}): AgentHostClient {
  return {
    list: async () => [live],
    get: async () => live,
    create: async () => live,
    start: async () => ({ ...live, status: 'running' }),
    stop: async () => ({ ...live, status: 'stopped', opencodePort: 0, previewPort: 0 }),
    remove: async () => {},
    ...overrides,
  } as unknown as AgentHostClient;
}

function record(overrides: Partial<AgentWorkspace> = {}): AgentWorkspace {
  const now = new Date().toISOString();
  return {
    id: 'existing',
    name: 'demo',
    description: '',
    containerName: 'forge-agent-existing',
    folder: '/workspace',
    repoFullName: null,
    repoBranch: null,
    opencodePort: 0,
    previewPort: 0,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: null,
    ...overrides,
  };
}

test('creates and lists a workspace', async () => {
  const store = new FakeAgentStore();
  const service = createAgentWorkspaceService(store, client());
  const created = await service.create({ name: 'demo' });
  assert.equal(created.id, liveId);
  assert.equal(created.status, 'running');
  assert.equal(store.records.size, 1);
  const listed = await service.list();
  assert.equal(listed.agentHost.ok, true);
  assert.equal(listed.workspaces[0]?.status, 'running');
});

test('marks stored workspaces that the agent host no longer knows as missing', async () => {
  const store = new FakeAgentStore();
  store.records.set('missing', record({ id: 'missing', name: 'gone' }));
  const service = createAgentWorkspaceService(store, client());
  const listed = await service.list();
  assert.equal(listed.workspaces.find(item => item.id === 'missing')?.status, 'missing');
});

test('returns a degraded list when the agent host is offline', async () => {
  const store = new FakeAgentStore();
  const service = createAgentWorkspaceService(store, client({
    list: async () => { throw new HttpError(503, 'down'); },
  }));
  await service.create({ name: 'demo' });
  const listed = await service.list();
  assert.equal(listed.agentHost.ok, false);
  assert.equal(listed.workspaces[0]?.status, 'unknown');
});

test('starts, stops, and removes a workspace', async () => {
  const store = new FakeAgentStore();
  const service = createAgentWorkspaceService(store, client());
  const created = await service.create({ name: 'demo' });
  assert.equal((await service.start(created.id)).status, 'running');
  assert.equal((await service.stop(created.id)).status, 'stopped');
  await service.remove(created.id);
  assert.equal(store.records.size, 0);
});

test('defaults a missing repository to the workbench and allows an explicit empty workspace', async () => {
  const store = new FakeAgentStore();
  const captured: Array<AgentHostCreateInput | undefined> = [];
  const service = createAgentWorkspaceService(store, client({
    create: async input => { captured.push(input); return live; },
  }));
  await service.create({ name: 'defaulted' });
  assert.equal(captured[0]?.repo?.fullName, 'trentluce-personal/application-workbench');
  await service.create({ name: 'empty', repo: null });
  assert.equal(captured[1]?.repo, undefined);
});

test('auto-names repeated default agents', async () => {
  const store = new FakeAgentStore();
  const names: string[] = [];
  const service = createAgentWorkspaceService(store, client({
    create: async input => {
      names.push(input.name ?? '');
      return { ...live, id: randomUUID() };
    },
  }), undefined, undefined);
  await service.create({ name: '' });
  await service.create({ name: '' });
  assert.deepEqual(names, ['application-workbench', 'application-workbench-2']);
});

test('passes Forge MCP secret files to a new workspace', async () => {
  const store = new FakeAgentStore();
  let captured: AgentHostCreateInput | undefined;
  const service = createAgentWorkspaceService(store, client({
    create: async input => { captured = input; return live; },
  }), undefined, async () => ({ 'github-token': 'token-value' }));
  await service.create({ name: 'demo' });
  assert.deepEqual(captured?.secrets, { 'github-token': 'token-value' });
});

test('removes the container when the store rejects a new workspace', async () => {
  const store = new FakeAgentStore();
  store.records.set('existing', record());
  let removed = false;
  const service = createAgentWorkspaceService(store, client({
    remove: async () => { removed = true; },
  }));
  await assert.rejects(() => service.create({ name: 'demo' }), /already exists/);
  assert.equal(removed, true);
});

test('returns unknown or missing for a single workspace when the agent host is down or has no container', async () => {
  const store = new FakeAgentStore();
  const offline = createAgentWorkspaceService(store, client({
    get: async () => { throw new HttpError(503, 'down'); },
  }));
  const created = await offline.create({ name: 'demo' });
  assert.equal((await offline.get(created.id)).status, 'unknown');

  const missing = createAgentWorkspaceService(store, client({
    get: async () => { throw new HttpError(404, 'missing'); },
  }));
  assert.equal((await missing.get(created.id)).status, 'missing');
});

test('requires a GitHub token before creating an agent with a repository', async () => {
  const store = new FakeAgentStore();
  let created = false;
  const service = createAgentWorkspaceService(store, client({ create: async () => { created = true; return live; } }), undefined, undefined, async () => '');
  await assert.rejects(
    service.create({ name: 'demo', repo: { fullName: 'trentluce-personal/home-monitoring' } }),
    (error: unknown) => error instanceof HttpError && error.status === 409,
  );
  assert.equal(created, false);
  assert.equal(store.records.size, 0);
});

test('passes the connected GitHub token to the agent host', async () => {
  const store = new FakeAgentStore();
  let captured: AgentHostCreateInput | undefined;
  const service = createAgentWorkspaceService(
    store,
    client({ create: async input => { captured = input; return live; } }),
    undefined,
    undefined,
    async () => 'gho_test_token',
  );
  await service.create({ name: 'demo', repo: { fullName: 'trentluce-personal/home-monitoring' } });
  assert.equal(captured?.gitToken, 'gho_test_token');
});

test('passes provider auth to a new workspace', async () => {
  const store = new FakeAgentStore();
  let captured: AgentHostCreateInput | undefined;
  const service = createAgentWorkspaceService(
    store,
    client({ create: async input => { captured = input; return live; } }),
    undefined,
    undefined,
    undefined,
    async () => ({ providerId: 'deepinfra', apiKey: 'secret-key' }),
  );
  await service.create({ name: 'demo' });
  assert.deepEqual(captured?.providerAuth, { providerId: 'deepinfra', apiKey: 'secret-key' });
});

test('omits provider auth when none is available', async () => {
  const store = new FakeAgentStore();
  let captured: AgentHostCreateInput | undefined;
  const service = createAgentWorkspaceService(
    store,
    client({ create: async input => { captured = input; return live; } }),
    undefined,
    undefined,
    undefined,
    async () => null,
  );
  await service.create({ name: 'demo' });
  assert.equal(captured?.providerAuth, undefined);
});

test('does not require a GitHub token for an empty workspace', async () => {
  const store = new FakeAgentStore();
  let captured: AgentHostCreateInput | undefined;
  const service = createAgentWorkspaceService(store, client({ create: async input => { captured = input; return live; } }), undefined, undefined, async () => '');
  await service.create({ name: 'demo', repo: null });
  assert.equal(captured?.gitToken, undefined);
});
