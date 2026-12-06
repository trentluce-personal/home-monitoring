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

test('manages and proxies agent workspaces with Codespaces disabled', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-routes-'));
  const dbPath = join(directory, 'test.sqlite');
  const modelPath = join(directory, 'model.json');
  const agentStore = new FakeAgentStore();
  const { server: agentHost, state } = fakeAgentHost('secret');
  const agentPort = await listen(agentHost);
  const env = {
    AGENT_WORKSPACES_ENABLED: 'true',
    CODESPACES_ENABLED: 'false',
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

  assert.equal((await request('/api/codespaces')).status, 404);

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
