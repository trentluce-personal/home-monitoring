import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AgentHostClient, type AgentHostWorkspace } from '../src/agent-host.ts';
import { HttpError } from '../src/validation.ts';
import { close, listen } from './helpers.ts';

const workspace: AgentHostWorkspace = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'demo',
  containerName: 'forge-agent-11111111',
  status: 'running',
  folder: '/workspace',
  repoFullName: null,
  repoBranch: null,
  opencodePort: 41000,
  previewPort: 41001,
};

test('calls the agent-host API with the bearer token', async () => {
  const token = 'secret';
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url} ${request.headers.authorization}`);
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401);
      response.end();
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    const url = request.url ?? '';
    if (url === '/healthz') {
      response.end(JSON.stringify({ ok: true, docker: true, workspaces: 1 }));
      return;
    }
    if (url === '/workspaces' && request.method === 'GET') {
      response.end(JSON.stringify({ workspaces: [workspace] }));
      return;
    }
    if (url === '/workspaces' && request.method === 'POST') {
      response.writeHead(201);
      response.end(JSON.stringify({ workspace }));
      return;
    }
    if (url === `/workspaces/${workspace.id}` && request.method === 'GET') {
      response.end(JSON.stringify({ workspace }));
      return;
    }
    if (url === `/workspaces/${workspace.id}/start` && request.method === 'POST') {
      response.end(JSON.stringify({ workspace }));
      return;
    }
    if (url === `/workspaces/${workspace.id}/stop` && request.method === 'POST') {
      response.end(JSON.stringify({ workspace: { ...workspace, status: 'stopped' } }));
      return;
    }
    if (url === `/workspaces/${workspace.id}` && request.method === 'DELETE') {
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const port = await listen(server);
  const client = new AgentHostClient(`http://127.0.0.1:${port}`, token);
  try {
    assert.deepEqual(await client.health(), { ok: true, docker: true, workspaces: 1 });
    assert.equal((await client.list())[0]?.id, workspace.id);
    assert.equal((await client.create({ name: 'demo' })).id, workspace.id);
    assert.equal((await client.get(workspace.id)).id, workspace.id);
    assert.equal((await client.start(workspace.id)).status, 'running');
    assert.equal((await client.stop(workspace.id)).status, 'stopped');
    await client.remove(workspace.id);
    assert.ok(seen.every(line => line.endsWith('Bearer secret')));
  } finally {
    close(server);
  }
});

test('passes provider auth when creating a workspace', async () => {
  let body = '';
  const server = createServer(async (request, response) => {
    for await (const chunk of request) body += chunk.toString();
    response.setHeader('Content-Type', 'application/json');
    response.writeHead(201);
    response.end(JSON.stringify({ workspace }));
  });
  const port = await listen(server);
  const client = new AgentHostClient(`http://127.0.0.1:${port}`, 'secret');
  try {
    await client.create({
      name: 'demo',
      providerAuth: { providerId: 'deepinfra', apiKey: 'secret-key' },
    });
    assert.deepEqual(JSON.parse(body).providerAuth, { providerId: 'deepinfra', apiKey: 'secret-key' });
  } finally {
    close(server);
  }
});

test('passes multiple repositories and the harness when creating a workspace', async () => {
  let body = '';
  const server = createServer(async (request, response) => {
    for await (const chunk of request) body += chunk.toString();
    response.setHeader('Content-Type', 'application/json');
    response.writeHead(201);
    response.end(JSON.stringify({ workspace }));
  });
  const port = await listen(server);
  const client = new AgentHostClient(`http://127.0.0.1:${port}`, 'secret');
  try {
    await client.create({
      name: 'demo',
      repos: [
        { fullName: 'trentluce-personal/home-monitoring', branch: 'dev' },
        { fullName: 'trentluce-personal/Graph', branch: 'main' },
      ],
      harnessRepo: 'trentluce-personal/Graph',
    });
    const parsed = JSON.parse(body);
    assert.deepEqual(parsed.repos, [
      { fullName: 'trentluce-personal/home-monitoring', branch: 'dev' },
      { fullName: 'trentluce-personal/Graph', branch: 'main' },
    ]);
    assert.equal(parsed.harnessRepo, 'trentluce-personal/Graph');
  } finally {
    close(server);
  }
});

test('reports the agent host as unavailable when it is offline', async () => {
  const server = createServer((_request, response) => response.end());
  const port = await listen(server);
  close(server);
  const client = new AgentHostClient(`http://127.0.0.1:${port}`, 'secret');
  await assert.rejects(() => client.health(), (error: unknown) => error instanceof HttpError && error.status === 503);
});
