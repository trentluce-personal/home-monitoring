import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentHostConfig } from '../src/config.ts';
import { Docker } from '../src/docker.ts';
import { createAgentHostServer } from '../src/server.ts';
import { DockerWorkspaceService } from '../src/workspaces.ts';
import { close, listen } from './helpers.ts';

const enabled = process.env.AGENT_HOST_TEST_DOCKER === '1';

test('creates, proxies, stops, starts, and deletes a workspace', { skip: !enabled }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-it-'));
  const config: AgentHostConfig = {
    token: 'it-token',
    host: '127.0.0.1',
    port: 0,
    image: process.env.AGENT_IMAGE?.trim() || 'forge-agent-runtime:latest',
    workspaceRoot: root,
    repoCacheRoot: join(root, '_cache'),
    globalConfigRoot: join(root, 'global-config'),
    memoryLimit: '1g',
    cpuLimit: '1',
    pidsLimit: 256,
    githubToken: '',
  };
  const docker = new Docker();
  if (!(await docker.available())) {
    await rm(root, { recursive: true, force: true });
    t.skip('Docker is not available.');
    return;
  }
  if (!(await docker.imageAvailable(config.image))) {
    await rm(root, { recursive: true, force: true });
    t.skip(`Image ${config.image} is not built.`);
    return;
  }

  const service = new DockerWorkspaceService(docker, config);
  const { server } = createAgentHostServer(config, { docker, service });
  const port = await listen(server);
  const headers = { authorization: 'Bearer it-token' };
  let id = '';

  try {
    const created = await fetch(`http://127.0.0.1:${port}/workspaces`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'integration' }),
    });
    assert.equal(created.status, 201);
    const payload = await created.json() as { workspace: { id: string; status: string } };
    id = payload.workspace.id;
    assert.equal(payload.workspace.status, 'running');

    const health = await fetch(`http://127.0.0.1:${port}/api/agents/${id}/global/health`, { headers });
    assert.equal(health.status, 200);
    assert.equal((await health.json() as { healthy: boolean }).healthy, true);

    const stopped = await fetch(`http://127.0.0.1:${port}/workspaces/${id}/stop`, { method: 'POST', headers });
    assert.equal(stopped.status, 200);
    assert.equal((await stopped.json() as { workspace: { status: string } }).workspace.status, 'stopped');

    const started = await fetch(`http://127.0.0.1:${port}/workspaces/${id}/start`, { method: 'POST', headers });
    assert.equal(started.status, 200);
    assert.equal((await started.json() as { workspace: { status: string } }).workspace.status, 'running');

    const removed = await fetch(`http://127.0.0.1:${port}/workspaces/${id}`, { method: 'DELETE', headers });
    assert.equal(removed.status, 204);
    assert.equal(await docker.inspect(`forge-agent-${id}`), null);
    id = '';
  } finally {
    if (id) await service.remove(id).catch(() => {});
    close(server);
    await rm(root, { recursive: true, force: true });
  }
});
