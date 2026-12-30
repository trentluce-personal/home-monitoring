import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { prodSecretsKeyPath, SecretsService } from '../src/secrets.ts';
import { createSharedSecretsSync, validateProdApiUrl } from '../src/shared-secrets-sync.ts';
import { openStore } from '../src/store.ts';
import { HttpError } from '../src/validation.ts';
import { close, fakeAgentHost, FakeAgentStore, listen, MemorySecrets } from './helpers.ts';

type Cleanup = () => void | Promise<void>;
const pendingCleanups = new WeakMap<TestContext, Cleanup[]>();

async function directory(t: TestContext): Promise<{ dir: string; keyPath: string; dbPath: string; modelPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'shared-secrets-'));
  const cleanups: Cleanup[] = [];
  pendingCleanups.set(t, cleanups);
  t.after(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, keyPath: join(dir, 'secrets.key'), dbPath: join(dir, 'test.sqlite'), modelPath: join(dir, 'model.json') };
}

function fakeProdShared(entries: unknown[], token = 'release-token'): Promise<{ server: ReturnType<typeof createServer>; base: string; state: { requests: number } }> {
  return new Promise(resolve => {
    const state = { requests: 0 };
    const server = createServer((request, response) => {
      if (request.url !== '/api/internal/secrets/shared' || request.method !== 'GET') {
        response.writeHead(404);
        response.end();
        return;
      }
      state.requests += 1;
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401);
        response.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Cache-Control', 'no-store');
      response.end(JSON.stringify({ environment: { id: 'env-prod-forge', name: 'Forge', description: 'Shared' }, secrets: entries }));
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({ server, base: `http://127.0.0.1:${address.port}`, state });
    });
  });
}

function fakeProdRaw(payload: unknown, token = 'release-token'): Promise<{ server: ReturnType<typeof createServer>; base: string; state: { requests: number } }> {
  return new Promise(resolve => {
    const state = { requests: 0 };
    const server = createServer((request, response) => {
      if (request.url !== '/api/internal/secrets/shared' || request.method !== 'GET') {
        response.writeHead(404);
        response.end();
        return;
      }
      state.requests += 1;
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401);
        response.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Cache-Control', 'no-store');
      response.end(JSON.stringify(payload));
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({ server, base: `http://127.0.0.1:${address.port}`, state });
    });
  });
}

async function appFor(t: TestContext, env: NodeJS.ProcessEnv, persistence: MemorySecrets, keyPath: string, dbPath: string, modelPath: string, agentStore?: unknown, listenHost = '127.0.0.1') {
  const backlogStore = {
    ...openStore(dbPath, false),
    secrets: persistence,
    ...(agentStore ? { agentWorkspaces: agentStore } : {}),
  };
  const server = createApp({ dbPath, modelPath, webRoot: join(dbPath, '..'), backlogStore: backlogStore as never, env, secretsKeyPath: keyPath });
  server.listen(0, listenHost);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const host = listenHost.includes(':') ? `[${listenHost}]` : listenHost;
  const base = `http://${host}:${address.port}`;
  const cleanup = async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
  const cleanups = pendingCleanups.get(t);
  if (cleanups) cleanups.push(cleanup);
  else t.after(cleanup);
  return { base, server };
}

async function request(base: string, path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = response.status === 204 ? undefined : await response.json();
  return { status: response.status, data, headers: response.headers };
}

function requestIpv6(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; data: unknown }>((resolve, reject) => {
    const req = httpRequest({
      hostname: '::1',
      port,
      path,
      method: 'GET',
      headers: { ...headers, Host: `[::1]:${port}` },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode ?? 0, headers: response.headers, data: raw ? JSON.parse(raw) : undefined });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function requestWithHost(base: string, path: string, host: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; data: unknown }>((resolve, reject) => {
    const url = new URL(path, base);
    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: 'GET',
      headers: { ...headers, Host: host },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode ?? 0, headers: response.headers, data: raw ? JSON.parse(raw) : undefined });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function seedService(persistence: MemorySecrets, keyPath: string, canShare: boolean) {
  return new SecretsService(persistence, { keyPath, canShare });
}

test('shared secrets require prod, the Forge environment, and non-token values', async (t) => {
  const { keyPath } = await directory(t);
  const persistence = new MemorySecrets();
  const dev = await seedService(persistence, keyPath, false);
  const devForge = await dev.createEnvironment({ name: 'Forge' });
  await assert.rejects(
    dev.createSecret(devForge.id, { key: 'GITHUB_TOKEN', value: 'value', shared: true }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /prod/.test(error.message),
  );
  await dev.deleteEnvironment(devForge.id);

  const prod = await seedService(persistence, keyPath, true);
  const prodForge = await prod.createEnvironment({ name: 'Forge', description: 'Shared' });
  const other = await prod.createEnvironment({ name: 'Other' });
  await assert.rejects(
    prod.createSecret(other.id, { key: 'GITHUB_TOKEN', value: 'value', shared: true }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /Forge/.test(error.message),
  );
  await assert.rejects(
    prod.createSecret(prodForge.id, { key: 'AGENT_TOKEN', value: 'fsk_abc', shared: true }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /environment-specific/.test(error.message),
  );
  await assert.rejects(
    prod.createSecret(prodForge.id, { key: 'CLOUDFLARE_API_TOKEN', value: 'token', shared: true }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /agent-facing/.test(error.message),
  );

  const secret = await prod.createSecret(prodForge.id, { key: 'GITHUB_TOKEN', value: 'value', description: 'token', shared: true });
  assert.equal(secret.shared, true);
  assert.equal(secret.source, null);
  assert.equal(secret.syncedAt, null);
  assert.equal(secret.canShare, true);
  const plain = await prod.createSecret(prodForge.id, { key: 'LOCAL_ONLY', value: 'local' });
  assert.equal(plain.shared, false);
  assert.equal(plain.source, null);
  assert.equal(plain.syncedAt, null);
  await assert.rejects(
    prod.updateSecret(plain.id, { shared: true, value: 'fsk_abc' }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
});

test('dev cannot edit or delete prod-managed secrets', async (t) => {
  const { keyPath } = await directory(t);
  const persistence = new MemorySecrets();
  const prod = await seedService(persistence, keyPath, true);
  const forge = await prod.createEnvironment({ name: 'Forge' });
  const secret = await prod.createSecret(forge.id, { key: 'GITHUB_TOKEN', value: 'value', shared: true });
  persistence.secretsById.set(secret.id, { ...persistence.secretsById.get(secret.id)!, source: 'prod' });

  const dev = await seedService(persistence, keyPath, false);
  await assert.rejects(
    dev.updateSecret(secret.id, { description: 'changed' }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.message === 'Managed in prod',
  );
  await assert.rejects(
    dev.deleteSecret(secret.id),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.message === 'Managed in prod',
  );
});

test('applying shared secrets upserts, deletes stale copies, preserves local secrets, and skips tokens', async (t) => {
  const { keyPath } = await directory(t);
  const persistence = new MemorySecrets();
  const dev = await seedService(persistence, keyPath, false);
  const forge = await dev.createEnvironment({ name: 'Forge' });
  const conflict = await dev.createSecret(forge.id, { key: 'GITHUB_TOKEN', value: 'old', description: 'old' });
  const stale = await dev.createSecret(forge.id, { key: 'STALE_KEY', value: 'stale' });
  persistence.secretsById.set(stale.id, { ...persistence.secretsById.get(stale.id)!, shared: true, source: 'prod', syncedAt: '2026-12-01T00:00:00.000Z' });
  const keep = await dev.createSecret(forge.id, { key: 'KEEP_ME', value: 'keep' });

  const result = await dev.applySharedSecrets([
    { key: 'GITHUB_TOKEN', value: 'new', description: 'new description', updatedAt: '2026-12-12T00:00:00.000Z' },
    { key: 'OPENAI_API_KEY', value: 'fresh', description: 'added', updatedAt: '2026-12-12T00:00:00.000Z' },
    { key: 'AGENT_TOKEN', value: 'fsk_abc', description: '', updatedAt: '2026-12-12T00:00:00.000Z' },
  ]);
  assert.deepEqual(result, { environmentId: forge.id, synced: 2, deleted: 1, skipped: 1, conflicts: ['GITHUB_TOKEN'] });

  const secrets = await dev.secrets(forge.id);
  const byKey = new Map(secrets.map(secret => [secret.key, secret]));
  assert.equal(byKey.has('STALE_KEY'), false);
  assert.equal(byKey.has('KEEP_ME'), true);
  assert.equal(byKey.has('AGENT_TOKEN'), false);
  const updated = byKey.get('GITHUB_TOKEN');
  assert.ok(updated);
  assert.equal(updated.id, conflict.id);
  assert.equal(updated.shared, true);
  assert.equal(updated.source, 'prod');
  assert.ok(updated.syncedAt);
  assert.equal(updated.description, 'new description');
  assert.equal((await dev.revealSecret(updated.id)).value, 'new');
  const created = byKey.get('OPENAI_API_KEY');
  assert.ok(created);
  assert.equal(created.source, 'prod');
  assert.equal((await dev.revealSecret(created.id)).value, 'fresh');
  assert.equal(byKey.get('KEEP_ME')?.id, keep.id);
});

test('non-prod startup refuses the prod secrets key', async (t) => {
  const { dbPath, modelPath } = await directory(t);
  const backlogStore = { secrets: new MemorySecrets() } as never;
  assert.throws(
    () => createApp({
      dbPath,
      modelPath,
      webRoot: join(dbPath, '..'),
      backlogStore,
      env: { ENVIRONMENT: 'dev' },
      secretsKeyPath: prodSecretsKeyPath,
    }),
    /Refusing to use the prod secrets key/,
  );
});

test('shared sync re-encrypts prod values with the dev key and keeps dev-only secrets', async (t) => {
  const { keyPath: prodKeyPath } = await directory(t);
  const { keyPath: devKeyPath } = await directory(t);
  const persistence = new MemorySecrets();

  const prod = await seedService(persistence, prodKeyPath, true);
  const forge = await prod.createEnvironment({ name: 'Forge' });
  const shared = await prod.createSecret(forge.id, { key: 'GITHUB_TOKEN', value: 'prod-secret', shared: true });
  const exported = await prod.exportSharedSecrets();
  assert.equal(exported.secrets.length, 1);

  const dev = await seedService(persistence, devKeyPath, false);
  const devOnly = await dev.createSecret(forge.id, { key: 'FORGE_AGENT_TOKEN', value: 'fsk_dev' });
  await assert.rejects(dev.revealSecret(shared.id), (error: unknown) => error instanceof HttpError && error.status === 500);

  const result = await dev.applySharedSecrets(exported.secrets);
  assert.equal(result.synced, 1);
  const synced = (await dev.secrets(forge.id)).find(secret => secret.key === 'GITHUB_TOKEN');
  assert.ok(synced);
  assert.equal((await dev.revealSecret(synced.id)).value, 'prod-secret');
  assert.equal((await dev.revealSecret(devOnly.id)).value, 'fsk_dev');
});

test('sync fetches prod, applies shared secrets, and throttles repeated workspace syncs', async (t) => {
  const { keyPath } = await directory(t);
  const persistence = new MemorySecrets();
  const dev = await seedService(persistence, keyPath, false);
  const forge = await dev.createEnvironment({ name: 'Forge' });
  await dev.createSecret(forge.id, { key: 'LOCAL', value: 'local' });

  const prod = await fakeProdShared([
    { key: 'GITHUB_TOKEN', value: 'shared', description: 'shared token', updatedAt: '2026-12-12T00:00:00.000Z' },
    { key: 'AGENT_TOKEN', value: 'fsk_abc', description: '', updatedAt: '2026-12-12T00:00:00.000Z' },
  ]);
  t.after(() => close(prod.server));
  let clock = Date.parse('2026-12-12T00:00:00.000Z');
  const sync = createSharedSecretsSync(dev, { prodApiUrl: prod.base, token: 'release-token', now: () => clock });

  assert.deepEqual(await sync.sync(), { ok: true, synced: 1, deleted: 0, skipped: 1, conflicts: [] });
  assert.equal(prod.state.requests, 1);
  assert.deepEqual(await sync.sync(), { ok: true, synced: 0, deleted: 0, skipped: 0, conflicts: [] });
  assert.equal(prod.state.requests, 1);
  clock += 31_000;
  assert.deepEqual(await sync.sync(), { ok: true, synced: 1, deleted: 0, skipped: 1, conflicts: [] });
  assert.equal(prod.state.requests, 2);
  const secret = (await dev.secrets(forge.id)).find(item => item.key === 'GITHUB_TOKEN');
  assert.ok(secret);
  assert.equal((await dev.revealSecret(secret.id)).value, 'shared');
  assert.equal((await dev.audits()).some(record => record.action === 'sync'), true);
});

test('internal shared export enforces localhost and the release token, and only returns shared non-token secrets', async (t) => {
  const { dir, keyPath, dbPath, modelPath } = await directory(t);
  const persistence = new MemorySecrets();
  const prod = await seedService(persistence, keyPath, true);
  const forge = await prod.createEnvironment({ name: 'Forge', description: 'Shared environment' });
  const github = await prod.createSecret(forge.id, { key: 'GITHUB_TOKEN', value: 'shared-value', description: 'token', shared: true });
  await prod.createSecret(forge.id, { key: 'LOCAL_ONLY', value: 'local' });
  const tokenSecret = await prod.createSecret(forge.id, { key: 'AGENT_TOKEN', value: 'fsk_abc' });
  persistence.secretsById.set(tokenSecret.id, { ...persistence.secretsById.get(tokenSecret.id)!, shared: true });
  const excluded = await prod.createSecret(forge.id, { key: 'CLOUDFLARE_API_TOKEN', value: 'excluded' });
  persistence.secretsById.set(excluded.id, { ...persistence.secretsById.get(excluded.id)!, shared: true });

  const app = await appFor(t, { ENVIRONMENT: 'prod', AUTH_MODE: 'off', RELEASE_SERVICE_TOKEN: 'release-token' }, persistence, keyPath, dbPath, modelPath);
  assert.equal((await request(app.base, '/api/internal/secrets/shared')).status, 401);
  assert.equal((await request(app.base, '/api/internal/secrets/shared', 'GET', undefined, { Authorization: 'Bearer wrong' })).status, 401);
  const rejectedHost = await requestWithHost(app.base, '/api/internal/secrets/shared', 'example.com', { Authorization: 'Bearer release-token' });
  assert.equal(rejectedHost.status, 403);
  const spoofedHost = await requestWithHost(app.base, '/api/internal/secrets/shared', 'example.com', {
    Authorization: 'Bearer release-token',
    'X-Forwarded-Host': '127.0.0.1',
  });
  assert.equal(spoofedHost.status, 403);
  const forwardedFor = await requestWithHost(app.base, '/api/internal/secrets/shared', '127.0.0.1', {
    Authorization: 'Bearer release-token',
    'X-Forwarded-For': '203.0.113.10',
  });
  assert.equal(forwardedFor.status, 403);
  const publicHost = await requestWithHost(app.base, '/api/internal/secrets/shared', 'forge.thelucelab.com', { Authorization: 'Bearer release-token' });
  assert.equal(publicHost.status, 403);

  const exported = await request(app.base, '/api/internal/secrets/shared', 'GET', undefined, { Authorization: 'Bearer release-token' });
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get('cache-control'), 'no-store');
  assert.deepEqual(exported.data.environment, { id: forge.id, name: 'Forge', description: 'Shared environment' });
  assert.deepEqual(exported.data.secrets, [{ key: 'GITHUB_TOKEN', value: 'shared-value', description: 'token', updatedAt: github.updatedAt }]);
  const audits = await persistence.audits(10);
  assert.equal(audits.some(record => record.action === 'export' && record.actor === 'dev-sync'), true);
  assert.equal(audits.some(record => record.action === 'export.denied.host'), true);
  assert.equal(audits.some(record => record.action === 'export.denied.token'), true);
  assert.equal(dir.length > 0, true);
});

test('internal shared export accepts IPv6 loopback', async (t) => {
  const { keyPath, dbPath, modelPath } = await directory(t);
  const persistence = new MemorySecrets();
  const prod = await seedService(persistence, keyPath, true);
  const forge = await prod.createEnvironment({ name: 'Forge' });
  await prod.createSecret(forge.id, { key: 'GITHUB_TOKEN', value: 'shared-value', shared: true });

  const app = await appFor(t, { ENVIRONMENT: 'prod', AUTH_MODE: 'off', RELEASE_SERVICE_TOKEN: 'release-token' }, persistence, keyPath, dbPath, modelPath, undefined, '::1');
  const port = (app.server.address() as AddressInfo).port;
  const exported = await requestIpv6(port, '/api/internal/secrets/shared', { Authorization: 'Bearer release-token' });
  assert.equal(exported.status, 200);
});

test('dev sync route applies prod shared secrets and makes them read-only', async (t) => {
  const { keyPath, dbPath, modelPath } = await directory(t);
  const persistence = new MemorySecrets();
  const dev = await seedService(persistence, keyPath, false);
  const forge = await dev.createEnvironment({ name: 'Forge' });
  const local = await dev.createSecret(forge.id, { key: 'KEEP_ME', value: 'keep' });
  const stale = await dev.createSecret(forge.id, { key: 'STALE_KEY', value: 'stale' });
  persistence.secretsById.set(stale.id, { ...persistence.secretsById.get(stale.id)!, shared: true, source: 'prod', syncedAt: '2026-12-01T00:00:00.000Z' });

  const prod = await fakeProdShared([
    { key: 'GITHUB_TOKEN', value: 'shared', description: 'shared token', updatedAt: '2026-12-12T00:00:00.000Z' },
    { key: 'AGENT_TOKEN', value: 'fsk_abc', description: '', updatedAt: '2026-12-12T00:00:00.000Z' },
  ]);
  t.after(() => close(prod.server));
  const app = await appFor(t, {
    ENVIRONMENT: 'dev',
    AUTH_MODE: 'off',
    RELEASE_SERVICE_TOKEN: 'release-token',
    PROD_API_URL: prod.base,
  }, persistence, keyPath, dbPath, modelPath);

  const synced = await request(app.base, '/api/secrets/sync', 'POST');
  assert.equal(synced.status, 200);
  assert.deepEqual(synced.data, { ok: true, synced: 1, deleted: 1, skipped: 1, conflicts: [] });

  const list = await request(app.base, `/api/secrets/environments/${forge.id}/secrets`);
  assert.equal(list.status, 200);
  assert.equal(list.data.canShare, false);
  const byKey = new Map(list.data.secrets.map((secret: { key: string }) => [secret.key, secret]));
  assert.equal(byKey.has('STALE_KEY'), false);
  assert.equal(byKey.has('KEEP_ME'), true);
  assert.equal(byKey.has('AGENT_TOKEN'), false);
  const shared = byKey.get('GITHUB_TOKEN') as { id: string; shared: boolean; source: string | null; syncedAt: string | null };
  assert.equal(shared.shared, true);
  assert.equal(shared.source, 'prod');
  assert.ok(shared.syncedAt);
  assert.equal((await request(app.base, `/api/secrets/${shared.id}`, 'PATCH', { description: 'nope' })).status, 403);
  assert.equal((await request(app.base, `/api/secrets/${shared.id}`, 'DELETE')).status, 403);
  assert.equal((await request(app.base, `/api/secrets/${local.id}`, 'PATCH', { description: 'ok' })).status, 200);

  const status = await request(app.base, '/api/secrets/status');
  assert.equal(status.data.canShare, false);
  assert.ok(status.data.lastSyncedAt);
  assert.equal((await request(app.base, '/api/secrets/sync', 'POST')).status, 200);
  assert.equal(prod.state.requests >= 2, true);
});

test('workspace creation syncs before reading secrets and falls back when prod is unavailable', async (t) => {
  const { keyPath, dbPath, modelPath } = await directory(t);
  const persistence = new MemorySecrets();
  const dev = await seedService(persistence, keyPath, false);
  const forge = await dev.createEnvironment({ name: 'Forge' });
  await dev.createSecret(forge.id, { key: 'GITHUB_TOKEN', value: 'local-token' });
  await dev.createSecret(forge.id, { key: 'DEEP_INFRA_API_KEY', value: 'local-key' });

  const prod = await fakeProdShared([
    { key: 'GITHUB_TOKEN', value: 'shared-token', description: '', updatedAt: '2026-12-12T00:00:00.000Z' },
    { key: 'DEEP_INFRA_API_KEY', value: 'shared-key', description: '', updatedAt: '2026-12-12T00:00:00.000Z' },
  ]);
  t.after(() => close(prod.server));
  const { server: agentHost, state } = fakeAgentHost('agent-token');
  const agentPort = await listen(agentHost);
  t.after(() => close(agentHost));

  const env = {
    ENVIRONMENT: 'dev',
    AUTH_MODE: 'off',
    AGENT_WORKSPACES_ENABLED: 'true',
    AGENT_HOST_URL: `http://127.0.0.1:${agentPort}`,
    AGENT_HOST_TOKEN: 'agent-token',
    RELEASE_SERVICE_TOKEN: 'release-token',
    PROD_API_URL: prod.base,
    GITHUB_TOKEN: 'git-token',
  };
  const app = await appFor(t, env, persistence, keyPath, dbPath, modelPath, new FakeAgentStore());

  const created = await request(app.base, '/api/agents', 'POST', { name: 'sync-check', repo: null });
  assert.equal(created.status, 201);
  const input = state.lastCreate as { secrets?: Record<string, string>; providerAuth?: { apiKey?: string } } | null;
  assert.ok(input);
  assert.equal(input.secrets?.['github-token'], 'shared-token');
  assert.equal(input.providerAuth?.apiKey, 'shared-key');

  const offlinePersistence = new MemorySecrets();
  const offlineDev = await seedService(offlinePersistence, keyPath, false);
  const offlineForge = await offlineDev.createEnvironment({ name: 'Forge' });
  await offlineDev.createSecret(offlineForge.id, { key: 'GITHUB_TOKEN', value: 'local-token' });
  await offlineDev.createSecret(offlineForge.id, { key: 'DEEP_INFRA_API_KEY', value: 'local-key' });
  const offline = await appFor(t, { ...env, PROD_API_URL: 'http://127.0.0.1:1' }, offlinePersistence, keyPath, join(dbPath, '..', 'offline.sqlite'), join(dbPath, '..', 'offline-model.json'), new FakeAgentStore());
  const fallback = await request(offline.base, '/api/agents', 'POST', { name: 'offline-check', repo: null });
  assert.equal(fallback.status, 201);
  const fallbackInput = state.lastCreate as { secrets?: Record<string, string> } | null;
  assert.equal(fallbackInput?.secrets?.['github-token'], 'local-token');
});

test('sync aborts when prod stalls after headers', async (t) => {
  const { keyPath } = await directory(t);
  const persistence = new MemorySecrets();
  const dev = await seedService(persistence, keyPath, false);
  const forge = await dev.createEnvironment({ name: 'Forge' });
  const stale = await dev.createSecret(forge.id, { key: 'STALE_KEY', value: 'stale' });
  persistence.secretsById.set(stale.id, { ...persistence.secretsById.get(stale.id)!, shared: true, source: 'prod', syncedAt: '2026-12-01T00:00:00.000Z' });

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{"environment":{"id":"forge","name":"Forge","description":""},"secrets":[');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => close(server));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sync = createSharedSecretsSync(dev, { prodApiUrl: base, token: 'release-token', timeoutMs: 100 });

  const started = Date.now();
  await assert.rejects(
    sync.sync({ force: true }),
    (error: unknown) => error instanceof HttpError && error.status === 502 && /timed out/.test(error.message),
  );
  assert.ok(Date.now() - started < 1500);
  assert.equal((await dev.secrets(forge.id)).some(item => item.key === 'STALE_KEY'), true);
});

test('missing prod export preserves dev copies and valid empty export deletes them', async (t) => {
  const { keyPath } = await directory(t);
  const persistence = new MemorySecrets();
  const dev = await seedService(persistence, keyPath, false);
  const forge = await dev.createEnvironment({ name: 'Forge' });
  const stale = await dev.createSecret(forge.id, { key: 'STALE_KEY', value: 'stale' });
  persistence.secretsById.set(stale.id, { ...persistence.secretsById.get(stale.id)!, shared: true, source: 'prod', syncedAt: '2026-12-01T00:00:00.000Z' });

  const missing = await fakeProdRaw({ environment: null, secrets: [] });
  t.after(() => close(missing.server));
  const missingSync = createSharedSecretsSync(dev, { prodApiUrl: missing.base, token: 'release-token' });
  await assert.rejects(
    missingSync.sync({ force: true }),
    (error: unknown) => error instanceof HttpError && error.status === 502,
  );
  assert.equal((await dev.secrets(forge.id)).some(item => item.key === 'STALE_KEY'), true);

  const empty = await fakeProdRaw({ environment: { id: forge.id, name: 'Forge', description: '' }, secrets: [] });
  t.after(() => close(empty.server));
  const emptySync = createSharedSecretsSync(dev, { prodApiUrl: empty.base, token: 'release-token' });
  assert.deepEqual(await emptySync.sync({ force: true }), { ok: true, synced: 0, deleted: 1, skipped: 0, conflicts: [] });
  assert.equal((await dev.secrets(forge.id)).some(item => item.key === 'STALE_KEY'), false);
  assert.ok(await dev.lastSharedSyncAt());
});

test('dev rejects import into Forge and prod import preserves shared flags', async (t) => {
  const { keyPath } = await directory(t);
  const devPersistence = new MemorySecrets();
  const dev = await seedService(devPersistence, keyPath, false);
  const devForge = await dev.createEnvironment({ name: 'Forge' });
  await assert.rejects(
    dev.importEnvironment(devForge.id, 'A=1'),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.message === 'Managed in prod',
  );
  const devOther = await dev.createEnvironment({ name: 'Other' });
  await dev.importEnvironment(devOther.id, 'A=1');

  const prodPersistence = new MemorySecrets();
  const prod = await seedService(prodPersistence, keyPath, true);
  const forge = await prod.createEnvironment({ name: 'Forge' });
  await prod.createSecret(forge.id, { key: 'GITHUB_TOKEN', value: 'old', shared: true });
  await prod.createSecret(forge.id, { key: 'ANTHROPIC_API_KEY', value: 'old', shared: true });
  await prod.createSecret(forge.id, { key: 'LOCAL', value: 'local' });
  const imported = await prod.importEnvironment(forge.id, 'GITHUB_TOKEN=new\nNEW_KEY=fresh\n');
  const byKey = new Map(imported.map(secret => [secret.key, secret]));
  assert.equal(byKey.get('GITHUB_TOKEN')?.shared, true);
  assert.equal(byKey.get('NEW_KEY')?.shared, false);
  assert.equal(byKey.has('LOCAL'), false);
  assert.equal(byKey.has('ANTHROPIC_API_KEY'), false);
  assert.equal((await prod.revealSecret(byKey.get('GITHUB_TOKEN')!.id)).value, 'new');
});

test('PATCH shared=true without a new value rejects app tokens', async (t) => {
  const { keyPath } = await directory(t);
  const persistence = new MemorySecrets();
  const prod = await seedService(persistence, keyPath, true);
  const forge = await prod.createEnvironment({ name: 'Forge' });
  const token = await prod.createSecret(forge.id, { key: 'AGENT_TOKEN', value: 'fsk_existing' });
  await assert.rejects(
    prod.updateSecret(token.id, { shared: true }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /environment-specific/.test(error.message),
  );
});

test('apply skips invalid shared entries and counts them', async (t) => {
  const { keyPath } = await directory(t);
  const persistence = new MemorySecrets();
  const dev = await seedService(persistence, keyPath, false);
  const result = await dev.applySharedSecrets([
    { key: 'OPENAI_API_KEY', value: 'ok', description: '', updatedAt: '' },
    { key: 'bad key', value: 'x', description: '', updatedAt: '' },
    { key: 'TOO_LONG', value: 'x'.repeat(64 * 1024 + 1), description: '', updatedAt: '' },
    { key: 'LONG_DESC', value: 'x', description: 'x'.repeat(501), updatedAt: '' },
    { key: 'AGENT_TOKEN', value: 'fsk_abc', description: '', updatedAt: '' },
  ]);
  assert.equal(result.synced, 1);
  assert.equal(result.skipped, 4);
  assert.deepEqual(result.conflicts, []);
});

test('concurrent syncs share one in-flight request', async (t) => {
  const { keyPath } = await directory(t);
  const persistence = new MemorySecrets();
  const dev = await seedService(persistence, keyPath, false);
  const prod = await fakeProdShared([
    { key: 'GITHUB_TOKEN', value: 'shared', description: '', updatedAt: '2026-12-12T00:00:00.000Z' },
  ]);
  t.after(() => close(prod.server));
  const sync = createSharedSecretsSync(dev, { prodApiUrl: prod.base, token: 'release-token' });
  const [first, second] = await Promise.all([sync.sync({ force: true }), sync.sync({ force: true })]);
  assert.equal(prod.state.requests, 1);
  assert.deepEqual(first, second);
});

test('PROD_API_URL allows loopback HTTP and HTTPS but rejects public HTTP', () => {
  assert.equal(validateProdApiUrl('http://127.0.0.1:3001'), 'http://127.0.0.1:3001');
  assert.equal(validateProdApiUrl('http://localhost:3001'), 'http://localhost:3001');
  assert.equal(validateProdApiUrl('http://[::1]:3001'), 'http://[::1]:3001');
  assert.equal(validateProdApiUrl('https://example.com'), 'https://example.com');
  assert.throws(
    () => validateProdApiUrl('http://example.com'),
    (error: unknown) => error instanceof HttpError && error.status === 503,
  );
});
