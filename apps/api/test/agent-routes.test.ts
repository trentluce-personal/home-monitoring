import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import type { BacklogStore } from '../src/backlog-store.ts';
import { close, fakeAgentHost, FakeAgentStore, listen } from './helpers.ts';

test('manages and proxies agent workspaces', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-routes-'));
  const dbPath = join(directory, 'test.sqlite');
  const modelPath = join(directory, 'model.json');
  const agentStore = new FakeAgentStore();
  const { server: agentHost, state } = fakeAgentHost('secret');
  const agentPort = await listen(agentHost);
  const env = {
    AGENT_WORKSPACES_ENABLED: 'true',
    AGENT_HOST_URL: `http://127.0.0.1:${agentPort}`,
    AGENT_HOST_TOKEN: 'secret',
    GITHUB_TOKEN: 'test-token',
  };
  const makeBacklog = (): BacklogStore => ({ ...openStore(dbPath, false), agentWorkspaces: agentStore });
  let server = createApp({ dbPath, modelPath, webRoot: directory, backlogStore: makeBacklog(), env });
  let origin = '';
  const start = async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const stop = async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(origin + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
  };

  await start();
  t.after(async () => {
    await stop();
    close(agentHost);
    await rm(directory, { recursive: true, force: true });
  });

  const created = await request('/api/agents', 'POST', { name: 'demo' });
  assert.equal(created.status, 201);
  const id = created.data.workspace.id;
  assert.equal(id, state.workspace.id);

  const listed = await request('/api/agents');
  assert.equal(listed.status, 200);
  assert.equal(listed.data.agentHost.ok, true);
  assert.equal(listed.data.workspaces[0].status, 'running');

  assert.equal((await request(`/api/agents/${id}`)).status, 200);

  const health = await request(`/api/agents/${id}/global/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(health.data, { healthy: true });

  const logs = await request(`/api/agents/${id}/logs/opencode?lines=50`);
  assert.equal(logs.status, 200);
  assert.deepEqual(logs.data.log.lines, ['ProviderModelNotFoundError']);
  assert.equal(logs.data.log.requestedLines, 50);
  assert.equal(logs.data.log.truncatedBy, null);
  assert.equal((await request(`/api/agents/${id}/logs/opencode?lines=501`)).status, 400);

  const refreshed = await request(`/api/agents/${id}/refresh`, 'POST');
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.data.workspace.id, id);
  assert.equal(refreshed.data.refresh.verified, true);
  assert.equal(refreshed.data.refresh.configVersion, 'config-version');
  assert.equal(state.refreshCalls, 1);

  const preview = await fetch(`${origin}/preview/${id}/`);
  assert.equal(preview.status, 200);
  assert.equal(await preview.text(), 'preview');

  await stop();
  server = createApp({ dbPath, modelPath, webRoot: directory, backlogStore: makeBacklog(), env });
  await start();
  const afterRestart = await request('/api/agents');
  assert.equal(afterRestart.data.workspaces[0].id, id);

  assert.equal((await request(`/api/agents/${id}/stop`, 'POST')).data.workspace.status, 'stopped');
  assert.equal((await request(`/api/agents/${id}/start`, 'POST')).data.workspace.status, 'running');
  assert.equal((await request(`/api/agents/${id}`, 'DELETE')).status, 204);
  assert.equal((await request(`/api/agents/${id}`)).status, 404);
});

test('accepts multi-repository agents and validates repository input', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-routes-'));
  const dbPath = join(directory, 'test.sqlite');
  const modelPath = join(directory, 'model.json');
  const agentStore = new FakeAgentStore();
  const { server: agentHost } = fakeAgentHost('secret');
  const agentPort = await listen(agentHost);
  const env = {
    AGENT_WORKSPACES_ENABLED: 'true',
    AGENT_HOST_URL: `http://127.0.0.1:${agentPort}`,
    AGENT_HOST_TOKEN: 'secret',
    GITHUB_TOKEN: 'test-token',
  };
  const server = createApp({
    dbPath,
    modelPath,
    webRoot: directory,
    backlogStore: { ...openStore(dbPath, false), agentWorkspaces: agentStore },
    env,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(origin + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
  };
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    close(agentHost);
    await rm(directory, { recursive: true, force: true });
  });

  const multi = await request('/api/agents', 'POST', {
    name: 'multi',
    repos: [
      { fullName: 'trentluce-personal/home-monitoring', branch: 'dev' },
      { fullName: 'trentluce-personal/Graph' },
    ],
    harnessRepo: 'trentluce-personal/Graph',
  });
  assert.equal(multi.status, 201);
  assert.deepEqual(multi.data.workspace.repos, [
    { fullName: 'trentluce-personal/home-monitoring', branch: 'dev', folder: '/workspace/home-monitoring' },
    { fullName: 'trentluce-personal/Graph', branch: 'main', folder: '/workspace/Graph' },
  ]);
  assert.equal(multi.data.workspace.harnessRepoFullName, 'trentluce-personal/Graph');
  assert.equal(multi.data.workspace.harnessRepoBranch, 'main');
  assert.equal(multi.data.workspace.repoFullName, 'trentluce-personal/Graph');
  assert.deepEqual(agentStore.records.get(multi.data.workspace.id)?.repos, multi.data.workspace.repos);

  const alias = await request('/api/agents', 'POST', {
    name: 'alias',
    repos: [{ fullName: 'trentluce-personal/home-monitoring', branch: 'dev' }],
    harnessRepoFullName: 'trentluce-personal/application-workbench',
    harnessRepoBranch: 'main',
  });
  assert.equal(alias.status, 201);
  assert.deepEqual(alias.data.workspace.repos, [
    { fullName: 'trentluce-personal/application-workbench', branch: 'main', folder: '/workspace/application-workbench' },
    { fullName: 'trentluce-personal/home-monitoring', branch: 'dev', folder: '/workspace/home-monitoring' },
  ]);
  assert.equal(alias.data.workspace.harnessRepoFullName, 'trentluce-personal/application-workbench');
  assert.equal(alias.data.workspace.harnessRepoBranch, 'main');

  const single = await request('/api/agents', 'POST', {
    name: 'single',
    repo: { fullName: 'trentluce-personal/Graph', branch: 'dev' },
  });
  assert.equal(single.status, 201);
  assert.deepEqual(single.data.workspace.repos, [
    { fullName: 'trentluce-personal/Graph', branch: 'dev', folder: '/workspace/Graph' },
  ]);
  assert.equal(single.data.workspace.harnessRepoFullName, null);
  assert.equal(single.data.workspace.repoFullName, null);

  const duplicate = await request('/api/agents', 'POST', {
    name: 'duplicate',
    repos: [{ fullName: 'a/b' }, { fullName: 'A/B' }],
  });
  assert.equal(duplicate.status, 400);
  assert.match(duplicate.data.error, /Duplicate repository/);

  const invalid = await request('/api/agents', 'POST', {
    name: 'invalid',
    repos: [{ fullName: 'not-a-repo' }],
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.data.error, /Invalid repository/);

  const harness = await request('/api/agents', 'POST', {
    name: 'harness',
    repos: [{ fullName: 'a/b' }],
    harnessRepo: 'c/d',
  });
  assert.equal(harness.status, 400);
  assert.match(harness.data.error, /Harness repository/);

  const shape = await request('/api/agents', 'POST', { name: 'shape', repos: 'nope' });
  assert.equal(shape.status, 400);
  assert.match(shape.data.error, /Repositories must be an array/);
});

test('returns 503 when agent workspaces are enabled without an agent host', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-routes-'));
  const dbPath = join(directory, 'test.sqlite');
  const modelPath = join(directory, 'model.json');
  const server = createApp({
    dbPath,
    modelPath,
    webRoot: directory,
    backlogStore: { ...openStore(dbPath, false), agentWorkspaces: new FakeAgentStore() },
    env: { AGENT_WORKSPACES_ENABLED: 'true' },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  const response = await fetch(`${origin}/api/agents`);
  assert.equal(response.status, 503);
});

test('reports agent-host refresh failures and allows retrying the refresh', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-routes-'));
  const dbPath = join(directory, 'test.sqlite');
  const modelPath = join(directory, 'model.json');
  const agentStore = new FakeAgentStore();
  const { server: agentHost, state } = fakeAgentHost('secret');
  const agentPort = await listen(agentHost);
  const env = {
    AGENT_WORKSPACES_ENABLED: 'true',
    AGENT_HOST_URL: `http://127.0.0.1:${agentPort}`,
    AGENT_HOST_TOKEN: 'secret',
    GITHUB_TOKEN: 'test-token',
  };
  const server = createApp({
    dbPath,
    modelPath,
    webRoot: directory,
    backlogStore: { ...openStore(dbPath, false), agentWorkspaces: agentStore },
    env,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(origin + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
  };
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    close(agentHost);
    await rm(directory, { recursive: true, force: true });
  });

  const created = await request('/api/agents', 'POST', { name: 'demo' });
  assert.equal(created.status, 201);
  const id = created.data.workspace.id;

  state.refreshFailure = { status: 502, message: 'The workspace OpenCode server did not become ready.' };
  const failed = await request(`/api/agents/${id}/refresh`, 'POST');
  assert.equal(failed.status, 503);
  assert.equal(failed.data.error, 'The workspace OpenCode server did not become ready.');

  state.refreshFailure = null;
  const retried = await request(`/api/agents/${id}/refresh`, 'POST');
  assert.equal(retried.status, 200);
  assert.equal(retried.data.workspace.id, id);
  assert.equal(retried.data.refresh.verified, true);
  assert.equal(state.refreshCalls, 2);
});
