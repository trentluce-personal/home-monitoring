import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { loadConfig } from '../src/config.ts';
import { createReleaseServer } from '../src/server.ts';
import type { ReleaseService } from '../src/runner.ts';

const AID = 'a'.repeat(64);
const UI = 'b'.repeat(64);
const FINGERPRINT = 'f'.repeat(64);
const auth = { authorization: 'Bearer test-token' };
const DEV_STATUS = {
  artifactId: AID,
  evidenceAt: '2026-12-11T00:00:00.000Z',
  units: {
    'forge-dev.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
    'forge-agent-host-dev.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
    'forge-mcp-dev.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
    'graph-db-dev-tunnel.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
    'forge-browser.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
  },
  app: { ok: true, store: 'neo4j', graph: 'connected', environment: 'dev' },
  checkedAt: '2026-12-11T00:00:01.000Z',
};

function listen(server: Server): Promise<number> {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: Server): void {
  server.closeAllConnections();
  server.close();
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function service(overrides: Partial<ReleaseService> = {}): ReleaseService {
  return {
    status: async () => ({
      dev: { currentArtifact: null, status: null, evidence: null },
      prod: { currentUi: null, revision: null, status: null, lastBackup: null },
      artifacts: [],
      backups: [],
    }),
    artifact: async () => ({ manifest: { id: AID }, evidence: null }),
    build: async revision => ({ artifactId: AID, revision, manifest: { id: AID } }),
    deployDev: async artifactId => ({
      artifactId, current: artifactId, evidence: { id: artifactId }, status: { ok: true },
    }),
    promote: async artifactId => ({
      artifactId,
      uiId: UI,
      backup: '/srv/forge-pre-promotion-20261210T032652Z.tar.gz',
      status: { ok: true },
      verified: true,
    }),
    rollback: async backup => ({ backup, restored: backup, status: { ok: true } }),
    devStatus: async () => ({ dev: DEV_STATUS, fingerprint: FINGERPRINT }),
    devUp: async () => ({ action: 'dev-up', dev: DEV_STATUS, fingerprint: FINGERPRINT }),
    devDown: async () => ({ action: 'dev-down', dev: DEV_STATUS, fingerprint: FINGERPRINT }),
    devRefresh: async () => ({ action: 'dev-refresh', dev: DEV_STATUS, fingerprint: FINGERPRINT }),
    ...overrides,
  };
}

async function setup(overrides: Partial<ReleaseService> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'release-server-'));
  const config = loadConfig({
    RELEASE_SERVICE_TOKEN: 'test-token',
    RELEASE_WORK_ROOT: join(root, 'release'),
    DEV_ROOT: join(root, 'dev'),
    PROD_ROOT: join(root, 'forge'),
  });
  const { server } = createReleaseServer(config, { service: service(overrides) });
  const port = await listen(server);
  return { root, config, server, port };
}

test('serves health without auth and protects every other endpoint', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'forge-release' });

  const unauthorized = await fetch(`http://127.0.0.1:${port}/status`);
  assert.equal(unauthorized.status, 401);
  const body = await unauthorized.json() as { ok: boolean; operation: string; error: { code: string } };
  assert.equal(body.ok, false);
  assert.equal(body.operation, 'status');
  assert.equal(body.error.code, 'unauthorized');

  const status = await fetch(`http://127.0.0.1:${port}/status`, { headers: auth });
  assert.equal(status.status, 200);
  assert.equal((await status.json() as { ok: boolean }).ok, true);
});

test('routes status, artifacts, operations, and errors', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const artifact = await fetch(`http://127.0.0.1:${port}/artifacts/${AID}`, { headers: auth });
  assert.equal(artifact.status, 200);
  assert.deepEqual(await artifact.json(), { ok: true, manifest: { id: AID }, evidence: null });

  const invalidArtifact = await fetch(`http://127.0.0.1:${port}/artifacts/nope`, { headers: auth });
  assert.equal(invalidArtifact.status, 400);
  assert.equal((await invalidArtifact.json() as { operation: string }).operation, 'artifact');

  const missingRevision = await fetch(`http://127.0.0.1:${port}/build`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missingRevision.status, 400);
  const missingBody = await missingRevision.json() as { ok: boolean; operation: string; error: { code: string } };
  assert.equal(missingBody.ok, false);
  assert.equal(missingBody.operation, 'build');
  assert.equal(missingBody.error.code, 'invalid-revision');

  const missingApproval = await fetch(`http://127.0.0.1:${port}/promote`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ artifactId: AID }),
  });
  assert.equal(missingApproval.status, 400);
  assert.equal((await missingApproval.json() as { operation: string }).operation, 'promote');

  const unknown = await fetch(`http://127.0.0.1:${port}/nope`, { headers: auth });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json() as { operation: string }).operation, 'request');

  const wrongMethod = await fetch(`http://127.0.0.1:${port}/build`, { headers: auth });
  assert.equal(wrongMethod.status, 405);
});

test('returns the shared operation result shapes', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });
  const headers = { ...auth, 'content-type': 'application/json' };

  const status = await fetch(`http://127.0.0.1:${port}/status`, { headers: auth });
  const statusBody = await status.json() as Record<string, unknown>;
  assert.equal(statusBody.ok, true);
  assert.deepEqual(statusBody.dev, { currentArtifact: null, status: null, evidence: null });
  assert.deepEqual(statusBody.prod, { currentUi: null, revision: null, status: null, lastBackup: null });
  assert.deepEqual(statusBody.artifacts, []);
  assert.deepEqual(statusBody.backups, []);

  const deploy = await fetch(`http://127.0.0.1:${port}/deploy-dev`, {
    method: 'POST', headers, body: JSON.stringify({ artifactId: AID }),
  });
  const deployBody = await deploy.json() as Record<string, unknown>;
  assert.equal(deployBody.ok, true);
  assert.equal(deployBody.operation, 'deploy-dev');
  assert.equal(deployBody.artifactId, AID);
  assert.equal(deployBody.current, AID);

  const promote = await fetch(`http://127.0.0.1:${port}/promote`, {
    method: 'POST', headers, body: JSON.stringify({ artifactId: AID, approvalId: 'approval-1' }),
  });
  const promoteBody = await promote.json() as Record<string, unknown>;
  assert.equal(promoteBody.ok, true);
  assert.equal(promoteBody.operation, 'promote');
  assert.equal(promoteBody.uiId, UI);
  assert.equal(promoteBody.verified, true);

  const backup = join(root, 'forge-pre-promotion-20261210T032652Z.tar.gz');
  const rollback = await fetch(`http://127.0.0.1:${port}/rollback`, {
    method: 'POST', headers, body: JSON.stringify({ backup, approvalId: 'approval-1' }),
  });
  const rollbackBody = await rollback.json() as Record<string, unknown>;
  assert.equal(rollbackBody.ok, true);
  assert.equal(rollbackBody.operation, 'rollback');
  assert.equal(rollbackBody.backup, backup);
  assert.equal(rollbackBody.restored, backup);
});

test('writes and serves operation results keyed by requestId', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });
  const headers = { ...auth, 'content-type': 'application/json' };

  const response = await fetch(`http://127.0.0.1:${port}/deploy-dev`, {
    method: 'POST', headers, body: JSON.stringify({ artifactId: AID, requestId: 'request-1' }),
  });
  assert.equal(response.status, 200);

  const stored = JSON.parse(await readFile(join(root, 'release', 'results', 'request-1.json'), 'utf8')) as {
    requestId: string;
    operation: string;
    status: string;
    result: Record<string, unknown>;
    error: string | null;
    finishedAt: string;
  };
  assert.equal(stored.requestId, 'request-1');
  assert.equal(stored.operation, 'deploy-dev');
  assert.equal(stored.status, 'succeeded');
  assert.equal(stored.result.artifactId, AID);
  assert.equal(stored.error, null);
  assert.ok(stored.finishedAt);

  const result = await fetch(`http://127.0.0.1:${port}/results/request-1`, { headers: auth });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), stored);

  const missing = await fetch(`http://127.0.0.1:${port}/results/missing`, { headers: auth });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { error: { code: string } }).error.code, 'result-not-found');
});

test('writes a failed result when the operation fails', async t => {
  const { root, server, port } = await setup({
    build: async () => {
      throw new Error('boom');
    },
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${port}/build`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ revision: 'main', requestId: 'request-failed' }),
  });
  assert.equal(response.status, 500);

  const stored = JSON.parse(await readFile(join(root, 'release', 'results', 'request-failed.json'), 'utf8')) as {
    status: string;
    result: unknown;
    error: string | null;
  };
  assert.equal(stored.status, 'failed');
  assert.equal(stored.result, null);
  assert.equal(stored.error, 'boom');
});

test('runs one operation at a time and audits the request', async t => {
  const started = deferred();
  const gate = deferred();
  const { root, server, port } = await setup({
    build: async revision => {
      started.resolve();
      await gate.promise;
      return { artifactId: AID, revision, manifest: { id: AID } };
    },
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const first = fetch(`http://127.0.0.1:${port}/build`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ revision: 'main' }),
  });
  await started.promise;

  const concurrent = await fetch(`http://127.0.0.1:${port}/build`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ revision: 'main' }),
  });
  assert.equal(concurrent.status, 409);
  assert.equal((await concurrent.json() as { error: { code: string } }).error.code, 'busy');

  gate.resolve();
  const firstResponse = await first;
  assert.equal(firstResponse.status, 200);
  assert.equal((await firstResponse.json() as { operation: string }).operation, 'build');

  const audit = await readFile(join(root, 'release', 'audit.jsonl'), 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    operation: string; revision?: string; status: string; error?: string;
  });
  assert.ok(entries.some(entry => entry.operation === 'build' && entry.status === 'started'));
  assert.ok(entries.some(entry => entry.operation === 'build' && entry.status === 'ok'));
  assert.ok(entries.some(entry => entry.status === 'rejected' && entry.error === 'operation in progress'));
});

test('returns structured errors and audits failures', async t => {
  const { root, server, port } = await setup({
    build: async () => {
      throw new Error('boom');
    },
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${port}/build`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ revision: 'main' }),
  });
  assert.equal(response.status, 500);
  const body = await response.json() as { ok: boolean; operation: string; error: { code: string; message: string } };
  assert.equal(body.ok, false);
  assert.equal(body.operation, 'build');
  assert.equal(body.error.code, 'internal');

  const audit = await readFile(join(root, 'release', 'audit.jsonl'), 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as { status: string; error?: string });
  assert.ok(entries.some(entry => entry.status === 'error' && entry.error === 'boom'));
});

test('protects and serves dev status with a stable fingerprint', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const unauthorized = await fetch(`http://127.0.0.1:${port}/dev-status`);
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json() as { operation: string }).operation, 'dev-status');

  const first = await fetch(`http://127.0.0.1:${port}/dev-status`, { headers: auth });
  assert.equal(first.status, 200);
  const firstBody = await first.json() as { ok: boolean; dev: unknown; fingerprint: string };
  assert.equal(firstBody.ok, true);
  assert.deepEqual(firstBody.dev, DEV_STATUS);
  assert.equal(firstBody.fingerprint, FINGERPRINT);

  const second = await fetch(`http://127.0.0.1:${port}/dev-status`, { headers: auth });
  assert.equal(second.status, 200);
  assert.equal((await second.json() as { fingerprint: string }).fingerprint, firstBody.fingerprint);
});

test('requires approvalId for every mutating dev operation', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });
  const headers = { ...auth, 'content-type': 'application/json' };

  for (const [path, operation] of [
    ['/dev-up', 'dev-up'],
    ['/dev-down', 'dev-down'],
    ['/dev-refresh', 'dev-refresh'],
  ]) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers, body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
    const body = await response.json() as { ok: boolean; operation: string; error: { code: string } };
    assert.equal(body.ok, false);
    assert.equal(body.operation, operation);
    assert.equal(body.error.code, 'invalid-approval');
  }
});

test('maps dev operations, writes results, and audits approvalId', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });
  const headers = { ...auth, 'content-type': 'application/json' };

  for (const operation of ['dev-up', 'dev-down', 'dev-refresh']) {
    const response = await fetch(`http://127.0.0.1:${port}/${operation}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ approvalId: 'approval-1', requestId: `request-${operation}` }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.operation, operation);
    assert.equal(body.fingerprint, FINGERPRINT);

    const stored = JSON.parse(await readFile(
      join(root, 'release', 'results', `request-${operation}.json`), 'utf8')) as {
        operation: string;
        status: string;
        result: Record<string, unknown>;
      };
    assert.equal(stored.operation, operation);
    assert.equal(stored.status, 'succeeded');
    assert.equal(stored.result.action, operation);
  }

  const audit = await readFile(join(root, 'release', 'audit.jsonl'), 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    operation: string; status: string; approvalId?: string;
  });
  for (const operation of ['dev-up', 'dev-down', 'dev-refresh']) {
    assert.ok(entries.some(entry => entry.operation === operation
      && entry.status === 'started' && entry.approvalId === 'approval-1'));
    assert.ok(entries.some(entry => entry.operation === operation
      && entry.status === 'ok' && entry.approvalId === 'approval-1'));
  }
});

test('dev operations share the busy lock while dev-status stays read-only', async t => {
  const started = deferred();
  const gate = deferred();
  const { root, server, port } = await setup({
    devUp: async () => {
      started.resolve();
      await gate.promise;
      return { action: 'dev-up', dev: DEV_STATUS, fingerprint: FINGERPRINT };
    },
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });
  const headers = { ...auth, 'content-type': 'application/json' };

  const first = fetch(`http://127.0.0.1:${port}/dev-up`, {
    method: 'POST', headers, body: JSON.stringify({ approvalId: 'approval-1' }),
  });
  await started.promise;

  const status = await fetch(`http://127.0.0.1:${port}/dev-status`, { headers: auth });
  assert.equal(status.status, 200);

  const concurrent = await fetch(`http://127.0.0.1:${port}/dev-down`, {
    method: 'POST', headers, body: JSON.stringify({ approvalId: 'approval-1' }),
  });
  assert.equal(concurrent.status, 409);
  assert.equal((await concurrent.json() as { error: { code: string } }).error.code, 'busy');

  gate.resolve();
  assert.equal((await first).status, 200);

  const audit = await readFile(join(root, 'release', 'audit.jsonl'), 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    operation: string; status: string; approvalId?: string;
  });
  assert.ok(entries.some(entry => entry.operation === 'dev-down'
    && entry.status === 'rejected' && entry.approvalId === 'approval-1'));
});
