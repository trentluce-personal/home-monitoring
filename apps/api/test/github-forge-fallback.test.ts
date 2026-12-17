import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { SecretsService } from '../src/secrets.ts';
import { openStore } from '../src/store.ts';
import { close, fakeAgentHost, FakeAgentStore, listen, MemorySecrets } from './helpers.ts';

async function directory(t: TestContext): Promise<{ keyPath: string; dbPath: string; modelPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'github-forge-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { keyPath: join(dir, 'secrets.key'), dbPath: join(dir, 'test.sqlite'), modelPath: join(dir, 'model.json') };
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

class BrokenSecrets extends MemorySecrets {
  broken = false;

  override async secrets(environmentId: string) {
    if (this.broken) throw new Error('secrets store unavailable');
    return super.secrets(environmentId);
  }
}

async function request(base: string, path: string, method = 'GET', body?: unknown) {
  const response = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

test('Forge GITHUB_TOKEN fallback powers status, repo listing, and agent workspace clone', async (t) => {
  const { keyPath, dbPath, modelPath } = await directory(t);
  const persistence = new MemorySecrets();
  const secrets = new SecretsService(persistence, { keyPath, canShare: true });
  const forge = await secrets.createEnvironment({ name: 'FORGE' });
  await secrets.createSecret(forge.id, { key: 'github_token', value: 'forge-secret-token' });
  await secrets.createSecret(forge.id, { key: 'GITHUB_PUSH_TOKEN', value: 'push-only-token' });

  const { server: agentHost, state } = fakeAgentHost('agent-token');
  const agentPort = await listen(agentHost);
  t.after(() => close(agentHost));

  const realFetch = globalThis.fetch;
  const githubCalls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://api.github.com/')) {
      githubCalls.push(url);
      if (new Headers(init?.headers).get('Authorization') !== 'Bearer forge-secret-token') {
        return new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://api.github.com/user') {
        return jsonResponse({ login: 'forge-user', name: 'Forge' }, { 'x-oauth-scopes': 'repo' });
      }
      if (url.startsWith('https://api.github.com/user/repos')) {
        return jsonResponse([{
          id: 1,
          name: 'home-monitoring',
          full_name: 'trentluce-personal/home-monitoring',
          private: true,
          clone_url: 'https://github.com/trentluce-personal/home-monitoring.git',
          default_branch: 'main',
          updated_at: '2026-12-01T00:00:00Z',
          owner: { login: 'trentluce-personal' },
        }]);
      }
    }
    return realFetch(input, init);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const backlogStore = {
    ...openStore(dbPath, false),
    secrets: persistence,
    agentWorkspaces: new FakeAgentStore(),
  };
  const app = createApp({
    dbPath,
    modelPath,
    webRoot: join(dbPath, '..'),
    backlogStore: backlogStore as never,
    env: {
      ENVIRONMENT: 'prod',
      AUTH_MODE: 'off',
      AGENT_WORKSPACES_ENABLED: 'true',
      AGENT_HOST_URL: `http://127.0.0.1:${agentPort}`,
      AGENT_HOST_TOKEN: 'agent-token',
    },
    secretsKeyPath: keyPath,
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => close(app));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  const status = await request(base, '/api/github/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.connected, true);
  assert.equal(status.data.login, 'forge-user');
  assert.equal(status.data.source, 'environment');

  const repos = await request(base, '/api/github/repos');
  assert.equal(repos.status, 200);
  assert.equal(repos.data.repos[0].fullName, 'trentluce-personal/home-monitoring');

  const created = await request(base, '/api/agents', 'POST', {
    name: 'forge-token-check',
    repo: { fullName: 'trentluce-personal/home-monitoring' },
  });
  assert.equal(created.status, 201);
  const input = state.lastCreate as { gitToken?: string; secrets?: Record<string, string> } | null;
  assert.equal(input?.gitToken, 'forge-secret-token');
  assert.equal(input?.secrets?.['github-token'], 'forge-secret-token');
  assert.equal(input?.secrets?.['github-push-token'], 'push-only-token');
  assert.equal(githubCalls.length >= 2, true);
  assert.equal(githubCalls.every(url => url === 'https://api.github.com/user' || url.startsWith('https://api.github.com/user/repos')), true);
});

test('a broken secrets store fails workspace creation but keeps GitHub status resilient', async (t) => {
  const { keyPath, dbPath, modelPath } = await directory(t);
  const persistence = new BrokenSecrets();
  const secrets = new SecretsService(persistence, { keyPath, canShare: true });
  const forge = await secrets.createEnvironment({ name: 'Forge' });
  await secrets.createSecret(forge.id, { key: 'GITHUB_TOKEN', value: 'forge-secret-token' });
  persistence.broken = true;

  const { server: agentHost, state } = fakeAgentHost('agent-token');
  const agentPort = await listen(agentHost);
  t.after(() => close(agentHost));

  const backlogStore = {
    ...openStore(dbPath, false),
    secrets: persistence,
    agentWorkspaces: new FakeAgentStore(),
  };
  const app = createApp({
    dbPath,
    modelPath,
    webRoot: join(dbPath, '..'),
    backlogStore: backlogStore as never,
    env: {
      ENVIRONMENT: 'prod',
      AUTH_MODE: 'off',
      AGENT_WORKSPACES_ENABLED: 'true',
      AGENT_HOST_URL: `http://127.0.0.1:${agentPort}`,
      AGENT_HOST_TOKEN: 'agent-token',
    },
    secretsKeyPath: keyPath,
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => close(app));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  const status = await request(base, '/api/github/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.connected, false);

  const created = await request(base, '/api/agents', 'POST', {
    name: 'broken-secrets',
    repo: { fullName: 'trentluce-personal/home-monitoring' },
  });
  assert.equal(created.status, 500);
  assert.equal(state.lastCreate, null);
});
