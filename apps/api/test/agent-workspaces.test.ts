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
    refresh: async () => ({
      workspace: live,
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
    logs: async () => ({
      lines: ['one', 'two'],
      lineCount: 2,
      requestedLines: 200,
      maxLines: 500,
      maxBytes: 262_144,
      truncated: false,
      truncatedBy: null,
      empty: false,
    }),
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
    repos: [],
    harnessRepoFullName: null,
    harnessRepoBranch: null,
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

test('creates and lists a free-form workspace without repos, harness, GitHub, or push credentials', async () => {
  const store = new FakeAgentStore();
  let captured: AgentHostCreateInput | undefined;
  let tokenCalls = 0;
  const service = createAgentWorkspaceService(
    store,
    client({ create: async input => { captured = input; return { ...live, name: 'free' }; } }),
    undefined,
    async () => ({ 'forge-agent-token': 'forge-placeholder', 'github-push-token': 'push-placeholder' }),
    async () => { tokenCalls += 1; return 'token'; },
  );
  const created = await service.create({ name: 'free', repos: [] });
  assert.deepEqual(captured?.repos, []);
  assert.equal(captured?.harnessRepo, undefined);
  assert.equal(captured?.taskId, undefined);
  assert.equal(captured?.taskSlug, undefined);
  assert.deepEqual(captured?.secrets, { 'forge-agent-token': 'forge-placeholder' });
  assert.equal(tokenCalls, 0);
  assert.equal(created.harnessRepoFullName, null);
  assert.deepEqual(created.repos, []);
  const stored = store.records.get(liveId);
  assert.deepEqual(stored?.repos, []);
  assert.equal(stored?.harnessRepoFullName, null);
  assert.equal(stored?.taskId, null);
  const listed = await service.list();
  assert.equal(listed.workspaces[0]?.id, liveId);
  assert.deepEqual(listed.workspaces[0]?.repos, []);
  assert.equal(listed.workspaces[0]?.harnessRepoFullName, null);
  const started = await service.start(created.id);
  assert.equal(started.status, 'running');
  assert.deepEqual(started.repos, []);
});

test('marks stored workspaces that the agent host no longer knows as missing', async () => {
  const store = new FakeAgentStore();
  store.records.set('missing', record({ id: 'missing', name: 'gone' }));
  const service = createAgentWorkspaceService(store, client());
  const listed = await service.list();
  assert.equal(listed.workspaces.find(item => item.id === 'missing')?.status, 'missing');
});

test('reads a workspace OpenCode log through the agent host', async () => {
  const store = new FakeAgentStore();
  store.records.set(liveId, record({ id: liveId }));
  let captured: { id: string; lines: number } | null = null;
  const service = createAgentWorkspaceService(store, client({
    logs: async (id, lines) => {
      captured = { id, lines };
      return {
        lines: ['ProviderModelNotFoundError'],
        lineCount: 1,
        requestedLines: lines,
        maxLines: 500,
        maxBytes: 262_144,
        truncated: false,
        truncatedBy: null,
        empty: false,
      };
    },
  }));
  const log = await service.logs(liveId, 50);
  assert.deepEqual(captured, { id: liveId, lines: 50 });
  assert.deepEqual(log.lines, ['ProviderModelNotFoundError']);
});

test('does not fetch logs for an unknown workspace', async () => {
  const store = new FakeAgentStore();
  let called = false;
  const service = createAgentWorkspaceService(store, client({
    logs: async () => { called = true; throw new Error('unexpected'); },
  }));
  await assert.rejects(
    () => service.logs('missing', 50),
    (error: unknown) => error instanceof HttpError && error.status === 404,
  );
  assert.equal(called, false);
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

test('creates a multi-repository workspace and persists the harness', async () => {
  const store = new FakeAgentStore();
  let captured: AgentHostCreateInput | undefined;
  const service = createAgentWorkspaceService(store, client({
    create: async input => { captured = input; return live; },
  }), undefined, undefined, async () => 'token');
  const created = await service.create({
    name: 'multi',
    repos: [
      { fullName: 'trentluce-personal/home-monitoring', branch: 'dev' },
      { fullName: 'trentluce-personal/Graph' },
    ],
    harnessRepo: 'trentluce-personal/Graph',
  });
  assert.deepEqual(captured?.repos, [
    { fullName: 'trentluce-personal/home-monitoring', branch: 'dev' },
    { fullName: 'trentluce-personal/Graph', branch: 'main' },
  ]);
  assert.equal(captured?.harnessRepo, 'trentluce-personal/Graph');
  assert.deepEqual(captured?.repo, { fullName: 'trentluce-personal/Graph', branch: 'main' });
  const stored = store.records.get(liveId);
  assert.deepEqual(stored?.repos, [
    { fullName: 'trentluce-personal/home-monitoring', branch: 'dev', folder: '/workspace/home-monitoring' },
    { fullName: 'trentluce-personal/Graph', branch: 'main', folder: '/workspace/Graph' },
  ]);
  assert.equal(stored?.harnessRepoFullName, 'trentluce-personal/Graph');
  assert.equal(stored?.harnessRepoBranch, 'main');
  assert.equal(stored?.repoFullName, 'trentluce-personal/Graph');
  assert.equal(stored?.repoBranch, 'main');
  assert.deepEqual(created.repos, stored?.repos);
});

test('keeps the single-repository path without a harness fallback', async () => {
  const store = new FakeAgentStore();
  let captured: AgentHostCreateInput | undefined;
  const service = createAgentWorkspaceService(store, client({
    create: async input => { captured = input; return live; },
  }), undefined, undefined, async () => 'token');
  await service.create({ name: 'single', repo: { fullName: 'trentluce-personal/home-monitoring', branch: 'dev' } });
  assert.deepEqual(captured?.repo, { fullName: 'trentluce-personal/home-monitoring', branch: 'dev' });
  assert.equal(captured?.repos, undefined);
  assert.equal(captured?.harnessRepo, undefined);
  const stored = store.records.get(liveId);
  assert.deepEqual(stored?.repos, [
    { fullName: 'trentluce-personal/home-monitoring', branch: 'dev', folder: '/workspace/home-monitoring' },
  ]);
  assert.equal(stored?.harnessRepoFullName, null);
  assert.equal(stored?.harnessRepoBranch, null);
  assert.equal(stored?.repoFullName, null);
  assert.equal(stored?.repoBranch, null);
});

test('rejects duplicate, invalid, and mismatched harness repositories', async () => {
  const store = new FakeAgentStore();
  let calls = 0;
  const service = createAgentWorkspaceService(store, client({
    create: async () => { calls += 1; return live; },
  }), undefined, undefined, async () => 'token');
  await assert.rejects(
    service.create({ name: 'duplicate', repos: [{ fullName: 'a/b' }, { fullName: 'A/B' }] }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /Duplicate repository/.test(error.message),
  );
  await assert.rejects(
    service.create({ name: 'invalid', repos: [{ fullName: 'not-a-repo' }] }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /Invalid repository/.test(error.message),
  );
  await assert.rejects(
    service.create({ name: 'harness', repos: [{ fullName: 'a/b' }], harnessRepo: 'c/d' }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /Harness repository/.test(error.message),
  );
  await assert.rejects(
    service.create({ name: 'shape', repos: 'nope' as never }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /Repositories must be an array/.test(error.message),
  );
  await assert.rejects(
    service.create({ name: 'folder', repos: [{ fullName: 'a/one' }, { fullName: 'b/one' }] }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /Duplicate repository name/.test(error.message),
  );
  await assert.rejects(
    service.create({ name: 'owner', repos: [{ fullName: '../one' }] }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /Invalid repository/.test(error.message),
  );
  await assert.rejects(
    service.create({ name: 'cap', repos: Array.from({ length: 7 }, (_value, index) => ({ fullName: `a/repo-${index}` })) }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /At most 6 repositories/.test(error.message),
  );
  assert.equal(calls, 0);
});

test('defaults the harness to application-workbench or null', async () => {
  const store = new FakeAgentStore();
  const harnesses: string[] = [];
  const service = createAgentWorkspaceService(store, client({
    create: async input => {
      harnesses.push(input.harnessRepo ?? '');
      return { ...live, id: randomUUID() };
    },
  }), undefined, undefined, async () => 'token');
  await service.create({ name: 'first', repos: [{ fullName: 'a/one' }, { fullName: 'a/two' }] });
  await service.create({
    name: 'workbench',
    repos: [{ fullName: 'a/other' }, { fullName: 'trentluce-personal/application-workbench' }],
  });
  assert.deepEqual(harnesses, ['', 'trentluce-personal/application-workbench']);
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

const taskId = 'd50fac17-3913-4797-8d6c-0b69db70a65a';
const taskSlug = 'task-workspaces';
const existingBranchFetch = (async () => new Response(JSON.stringify({ object: { sha: 'base-sha' } }), { status: 200 })) as typeof fetch;

async function createTaskWorkspace(service: ReturnType<typeof createAgentWorkspaceService>) {
  return service.create({
    name: 'task',
    taskId,
    taskSlug,
    repos: [{ fullName: 'trentluce-personal/home-monitoring' }],
  });
}

test('creates task workspaces on agent/<task>/<slug> branches based on main', async () => {
  const store = new FakeAgentStore();
  let captured: AgentHostCreateInput | undefined;
  const service = createAgentWorkspaceService(
    store,
    client({ create: async input => { captured = input; return live; } }),
    undefined,
    undefined,
    async () => 'token',
    undefined,
    undefined,
    existingBranchFetch,
  );
  const created = await createTaskWorkspace(service);
  assert.equal(captured?.taskId, taskId);
  assert.equal(captured?.taskSlug, taskSlug);
  assert.deepEqual(captured?.repos, [{
    fullName: 'trentluce-personal/home-monitoring',
    branch: `agent/${taskId}/${taskSlug}`,
    baseBranch: 'main',
  }]);
  assert.equal(captured?.harnessRepo, undefined);
  assert.equal(store.records.get(liveId)?.taskId, taskId);
  assert.equal(store.records.get(liveId)?.taskSlug, taskSlug);
  assert.equal(store.records.get(liveId)?.harnessRepoFullName, null);
  assert.equal(created.repos[0]?.branch, `agent/${taskId}/${taskSlug}`);
  assert.equal(created.harnessRepoFullName, null);
});

test('creates the remote task branch before starting the workspace', async () => {
  const store = new FakeAgentStore();
  const events: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes(`/git/ref/heads/agent/${taskId}/${taskSlug}`)) {
      events.push('check-branch');
      return new Response('{}', { status: 404 });
    }
    if (String(url).includes('/git/ref/heads/main')) {
      events.push('read-base');
      return new Response(JSON.stringify({ object: { sha: 'base-sha' } }), { status: 200 });
    }
    if (String(url).endsWith('/git/refs') && init?.method === 'POST') {
      events.push('create-branch');
      assert.deepEqual(JSON.parse(String(init.body)), {
        ref: `refs/heads/agent/${taskId}/${taskSlug}`,
        sha: 'base-sha',
      });
      return new Response('{}', { status: 201 });
    }
    events.push('unexpected');
    return new Response('{}', { status: 500 });
  }) as typeof fetch;
  const service = createAgentWorkspaceService(
    store,
    client({ create: async () => { events.push('agent-host-create'); return live; } }),
    undefined,
    undefined,
    async () => 'token',
    undefined,
    undefined,
    fetchImpl,
  );
  await createTaskWorkspace(service);
  assert.deepEqual(events, ['check-branch', 'read-base', 'create-branch', 'agent-host-create']);
});

test('does not start a task workspace when the remote branch cannot be created', async () => {
  const store = new FakeAgentStore();
  let created = false;
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url).includes('/git/ref/heads/agent/')) return new Response('{}', { status: 404 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const service = createAgentWorkspaceService(
    store,
    client({ create: async () => { created = true; return live; } }),
    undefined,
    undefined,
    async () => 'token',
    undefined,
    undefined,
    fetchImpl,
  );
  await assert.rejects(() => createTaskWorkspace(service), /base branch main was not found/);
  assert.equal(created, false);
  assert.equal(store.records.size, 0);
});

test('requires task id and slug together and a repository', async () => {
  const store = new FakeAgentStore();
  const service = createAgentWorkspaceService(store, client(), undefined, undefined, async () => 'token');
  await assert.rejects(() => service.create({ name: 'task', taskId }), /together/);
  await assert.rejects(() => service.create({ name: 'task', taskSlug }), /together/);
  await assert.rejects(
    () => service.create({ name: 'task', taskId, taskSlug, repo: null }),
    /at least one repository/,
  );
});

test('refuses to remove a task workspace without cleanup', async () => {
  const store = new FakeAgentStore();
  const service = createAgentWorkspaceService(store, client(), undefined, undefined, async () => 'token', undefined, undefined, existingBranchFetch);
  const created = await createTaskWorkspace(service);
  await assert.rejects(() => service.remove(created.id), /cleaned up/);
});

test('cleanup refuses a workspace without task metadata', async () => {
  const store = new FakeAgentStore();
  const service = createAgentWorkspaceService(store, client(), undefined, undefined, async () => 'token');
  const created = await service.create({ name: 'plain', repo: { fullName: 'a/one' } });
  await assert.rejects(() => service.cleanup(created.id, 'abandon'), /Only task workspaces/);
});

test('cleanup refuses merged branches that are not merged', async () => {
  const store = new FakeAgentStore();
  const service = createAgentWorkspaceService(store, client(), undefined, undefined, async () => 'token', undefined, undefined, existingBranchFetch);
  const created = await createTaskWorkspace(service);
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ ahead_by: 2 }), { status: 200 })) as typeof fetch;
  try {
    await assert.rejects(() => service.cleanup(created.id, 'merged'), /not merged/);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(store.records.size, 1);
});

test('cleanup deletes task branches and the workspace with audit', async () => {
  const store = new FakeAgentStore();
  const calls: string[] = [];
  let removed = false;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes('/compare/')) {
      return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ object: { sha: 'base-sha' } }), { status: 200 });
  }) as typeof fetch;
  const service = createAgentWorkspaceService(
    store,
    client({ remove: async () => { removed = true; } }),
    undefined,
    undefined,
    async () => 'token',
    undefined,
    entry => { calls.push(String(entry.action)); },
    fetchImpl,
  );
  const created = await createTaskWorkspace(service);
  const result = await service.cleanup(created.id, 'merged');
  assert.equal(result.taskId, taskId);
  assert.equal(result.branches[0]?.remoteDeleted, true);
  assert.equal(removed, true);
  assert.equal(store.records.size, 0);
  assert.ok(calls.includes('delete-remote-branch'));
  assert.ok(calls.includes('delete-workspace'));
});

test('abandon cleanup skips the merge check', async () => {
  const store = new FakeAgentStore();
  let compared = false;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes('/compare/')) compared = true;
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ object: { sha: 'base-sha' } }), { status: 200 });
  }) as typeof fetch;
  const service = createAgentWorkspaceService(store, client(), undefined, undefined, async () => 'token', undefined, undefined, fetchImpl);
  const created = await createTaskWorkspace(service);
  await service.cleanup(created.id, 'abandon');
  assert.equal(compared, false);
  assert.equal(store.records.size, 0);
});

test('task workspaces require explicit repositories instead of defaulting to the workbench', async () => {
  const store = new FakeAgentStore();
  let calls = 0;
  const service = createAgentWorkspaceService(
    store,
    client({ create: async () => { calls += 1; return live; } }),
    undefined,
    undefined,
    async () => 'token',
  );
  await assert.rejects(
    () => service.create({ name: 'task', taskId, taskSlug }),
    /at least one repository/,
  );
  assert.equal(calls, 0);
});

test('refreshes a workspace and updates stored ports and template metadata', async () => {
  const store = new FakeAgentStore();
  let called = '';
  const template = {
    kind: 'global-config' as const,
    configVersion: 'config-v1',
    repos: ['trentluce-personal/home-monitoring'],
    taskScoped: true,
    image: 'forge-agent-runtime:latest',
  };
  const refreshedLive: AgentHostWorkspace = {
    ...live,
    opencodePort: 42000,
    previewPort: 42001,
    template,
  };
  const service = createAgentWorkspaceService(
    store,
    client({
      refresh: async id => {
        called = id;
        return {
          workspace: refreshedLive,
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
  );
  const created = await service.create({ name: 'demo', repo: null });
  const result = await service.refresh(created.id);
  assert.equal(called, created.id);
  assert.equal(result.workspace.opencodePort, 42000);
  assert.equal(result.workspace.previewPort, 42001);
  assert.deepEqual(result.workspace.template, template);
  assert.equal(result.refresh.verified, true);
  assert.equal(result.refresh.imageUpdated, true);
  assert.equal(store.records.get(created.id)?.opencodePort, 42000);
  assert.equal(store.records.get(created.id)?.previewPort, 42001);
});

test('task branch creation and cleanup use the configured GitHub API base URL', async () => {
  const store = new FakeAgentStore();
  const apiBase = 'http://127.0.0.1:13009';
  const requests: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${String(url)}`);
    if (String(url).includes('/compare/')) {
      return new Response(JSON.stringify({ ahead_by: 0 }), { status: 200 });
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ object: { sha: 'base-sha' } }), { status: 200 });
  }) as typeof fetch;
  const service = createAgentWorkspaceService(
    store,
    client(),
    undefined,
    undefined,
    async () => 'token',
    undefined,
    undefined,
    fetchImpl,
    apiBase,
  );
  const created = await createTaskWorkspace(service);
  await service.cleanup(created.id, 'merged');
  assert.ok(requests.length > 0);
  assert.ok(requests.every(request => request.includes(`${apiBase}/repos/`)), requests.join('\n'));
});

test('refuses a second workspace for the same task', async () => {
  const store = new FakeAgentStore();
  let calls = 0;
  const service = createAgentWorkspaceService(
    store,
    client({ create: async () => { calls += 1; return { ...live, id: randomUUID() }; } }),
    undefined,
    undefined,
    async () => 'token',
    undefined,
    undefined,
    existingBranchFetch,
  );
  await createTaskWorkspace(service);
  await assert.rejects(() => createTaskWorkspace(service), /already has a workspace/);
  assert.equal(calls, 1);
});
