import { test, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { SecretsService } from '../src/secrets.ts';
import { close, fakeReleaseService, listen, MemoryAuth, MemoryRelease, MemorySecrets } from './helpers.ts';
import type { FakeReleaseState } from './helpers.ts';
import type { ReleaseRequestRecord } from '../src/release-store.ts';
import { ReleaseService, type ReleaseServiceOptions } from '../src/release.ts';
import { ReleaseServiceClient } from '../src/release-service.ts';
import { assert } from './expected-v3.ts';

async function fixture(
  t: TestContext,
  options: {
    auth?: boolean;
    seed?: (persistence: MemoryRelease, state: FakeReleaseState) => void;
    releaseOptions?: ReleaseServiceOptions;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-releases-'));
  const backlog = openStore(join(directory, 'backlog.sqlite'));
  const secretsPersistence = new MemorySecrets();
  const secrets = new SecretsService(secretsPersistence, { keyPath: join(directory, 'secrets.key') });
  const reader = (await secrets.createToken({ name: 'reader', scopes: ['read:release'] })).token;
  const operator = (await secrets.createToken({ name: 'operator', scopes: ['release:operate'] })).token;
  const other = (await secrets.createToken({ name: 'other', scopes: ['read:backlog'] })).token;
  const releasePersistence = new MemoryRelease();
  const fake = fakeReleaseService('release-token');
  options.seed?.(releasePersistence, fake.state);
  const releaseBase = `http://127.0.0.1:${await listen(fake.server)}`;
  const authPersistence = options.auth === false ? undefined : new MemoryAuth();
  const env: NodeJS.ProcessEnv = {
    RELEASE_SERVICE_URL: releaseBase,
    RELEASE_SERVICE_TOKEN: 'release-token',
    ...(options.auth === false ? { AUTH_MODE: 'off' } : {}),
    ...options.env,
  };
  const server = createApp({
    dbPath: join(directory, 'internal.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: { ...backlog, secrets: secretsPersistence, release: releasePersistence },
    authStore: authPersistence,
    env,
    releaseOptions: options.releaseOptions,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    close(fake.server);
    await rm(directory, { recursive: true, force: true });
  });
  async function request(
    path: string,
    method = 'GET',
    body?: unknown,
    requestOptions: { token?: string; cookie?: string } = {},
  ) {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (requestOptions.token) headers.Authorization = `Bearer ${requestOptions.token}`;
    if (requestOptions.cookie) headers.Cookie = requestOptions.cookie;
    const response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = response.headers.getSetCookie()[0] ?? '';
    const data = response.status === 204 ? undefined : await response.json();
    return { status: response.status, data, setCookie, cookie: setCookie.split(';')[0] ?? '' };
  }
  async function owner() {
    const result = await request('/api/auth/setup', 'POST', { username: 'owner', password: 'owner-password-1' });
    assert.equal(result.status, 201);
    return { cookie: result.cookie, user: result.data.user };
  }
  return {
    request,
    owner,
    fake,
    releasePersistence,
    secretsPersistence,
    reader,
    operator,
    other,
  };
}

function artifact(id: string, revision: string, gated = true) {
  return {
    id,
    revision,
    manifest: {
      id,
      revision,
      ...(gated ? { gate: { name: 'test:ui', passed: true, at: '2026-12-10T00:00:00.000Z' } } : {}),
    },
  };
}

test('release scopes gate agent routes', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/agent/releases', 'GET', undefined, { token: f.other })).status, 403);
  assert.equal((await f.request('/api/agent/releases', 'GET', undefined, { token: f.reader })).status, 200);
  assert.equal((await f.request('/api/agent/releases', 'GET', undefined, { token: f.operator })).status, 200);
  assert.equal((await f.request('/api/agent/releases/build', 'POST', { revision: 'rev-a' }, { token: f.reader })).status, 403);
  assert.equal((await f.request('/api/agent/releases/build', 'POST', { revision: 'rev-a' }, { token: f.other })).status, 403);
  assert.equal(f.fake.state.calls.length, 0);
});

test('agent build executes through the release service and is audited', async (t) => {
  const f = await fixture(t);
  const build = await f.request('/api/agent/releases/build', 'POST', { revision: 'rev-a' }, { token: f.operator });
  assert.equal(build.status, 200);
  assert.equal(build.data.request.status, 'succeeded');
  assert.equal(build.data.request.action, 'build');
  assert.equal(build.data.request.revision, 'rev-a');

  assert.deepEqual(f.fake.state.calls.map(call => `${call.method} ${call.path}`), ['POST /build']);

  const list = await f.request('/api/agent/releases', 'GET', undefined, { token: f.reader });
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.data.requests.map((request: { action: string }) => request.action).sort(),
    ['build'],
  );
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.build' && record.actorType === 'token'));
  assert.ok(f.secretsPersistence.auditList.some(record => record.action === 'release.build'));
});

test('promote stays pending until owner approval, then executes exactly once', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  f.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));

  const promote = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1', reason: 'ship it' }, { token: f.operator });
  assert.equal(promote.status, 200);
  const request = promote.data.request;
  assert.equal(request.status, 'pending');
  assert.equal(request.action, 'promote');
  assert.equal(request.artifactId, 'artifact-1');
  assert.equal(request.revision, 'rev-1');
  assert.ok(request.approvalId);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/promote').length, 0);

  const list = await f.request('/api/releases', 'GET', undefined, { cookie: owner.cookie });
  assert.equal(list.status, 200);
  assert.ok(list.data.requests.some((candidate: { id: string }) => candidate.id === request.id));
  const detail = await f.request(`/api/releases/${request.id}`, 'GET', undefined, { cookie: owner.cookie });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.request.id, request.id);

  const approved = await f.request(`/api/releases/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.ok(approved.data.request.consumedAt);
  assert.equal(approved.data.request.decidedByLabel, 'owner');

  const promoteCalls = f.fake.state.calls.filter(call => call.path === '/promote');
  assert.equal(promoteCalls.length, 1);
  assert.deepEqual(promoteCalls[0]!.body, {
    artifactId: 'artifact-1', approvalId: request.approvalId, requestId: request.id,
  });

  const duplicate = await f.request(`/api/releases/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(duplicate.status, 409);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/promote').length, 1);

  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.promote.request' && record.status === 'pending'));
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.approve' && record.status === 'succeeded' && record.actorType === 'user'));
  assert.ok(f.secretsPersistence.auditList.some(record => record.action === 'release.promote'));
});

test('an agent token cannot approve, and AUTH_MODE=off denies approval', async (t) => {
  const secured = await fixture(t);
  await secured.owner();
  secured.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));
  const promote = await secured.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1' }, { token: secured.operator });
  assert.equal(promote.status, 200);
  const requestId = promote.data.request.id;
  assert.equal((await secured.request(`/api/releases/${requestId}/approve`, 'POST', undefined, { token: secured.operator })).status, 401);
  assert.equal(secured.fake.state.calls.filter(call => call.path === '/promote').length, 0);

  const open = await fixture(t, { auth: false });
  open.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));
  const pending = await open.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1' }, { token: open.operator });
  assert.equal(pending.status, 200);
  assert.equal((await open.request(`/api/releases/${pending.data.request.id}/approve`, 'POST', undefined, { token: open.operator })).status, 403);
});

test('owner rejection closes a pending request without executing', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  f.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));
  const promote = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1' }, { token: f.operator });
  assert.equal(promote.status, 200);
  const requestId = promote.data.request.id;

  const rejected = await f.request(`/api/releases/${requestId}/reject`, 'POST', { reason: 'not yet' }, { cookie: owner.cookie });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.request.status, 'rejected');
  assert.equal(rejected.data.request.decidedByLabel, 'owner');
  assert.match(rejected.data.request.resultJson, /not yet/);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/promote').length, 0);
  assert.equal((await f.request(`/api/releases/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie })).status, 409);
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.reject' && record.status === 'rejected'));
});

test('owner rejection accepts a request with no body or content type', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  f.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));
  const promote = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1' }, { token: f.operator });
  assert.equal(promote.status, 200);
  const requestId = promote.data.request.id;

  const rejected = await f.request(`/api/releases/${requestId}/reject`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.request.status, 'rejected');
  assert.equal(rejected.data.request.decidedByLabel, 'owner');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/promote').length, 0);
});

test('gate mismatch and missing gate refuse promotion', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  f.fake.state.artifacts.set('artifact-2', artifact('artifact-2', 'rev-2'));
  const promote = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-2' }, { token: f.operator });
  assert.equal(promote.status, 200);
  const requestId = promote.data.request.id;

  f.fake.state.artifacts.set('artifact-2', artifact('artifact-2', 'rev-3'));
  const mismatch = await f.request(`/api/releases/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(mismatch.status, 409);
  assert.equal(f.releasePersistence.requestsById.get(requestId)?.status, 'pending');
  assert.equal(f.releasePersistence.requestsById.get(requestId)?.consumedAt, null);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/promote').length, 0);

  f.fake.state.artifacts.set('artifact-3', artifact('artifact-3', 'rev-4', false));
  const missing = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-3' }, { token: f.operator });
  assert.equal(missing.status, 409);

  f.fake.state.artifacts.set('artifact-4', {
    id: 'artifact-4',
    revision: 'rev-5',
    manifest: {
      id: 'artifact-4',
      revision: 'rev-5',
      gate: { name: 'test:ui', passed: false },
    },
  });
  const failed = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-4' }, { token: f.operator });
  assert.equal(failed.status, 409);
});

test('expired pending requests cannot be approved', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  f.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));
  const promote = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1' }, { token: f.operator });
  assert.equal(promote.status, 200);
  const requestId = promote.data.request.id;
  const stored = f.releasePersistence.requestsById.get(requestId);
  assert.ok(stored);
  stored.createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

  const expired = await f.request(`/api/releases/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(expired.status, 409);
  assert.equal(f.releasePersistence.requestsById.get(requestId)?.status, 'expired');
  assert.equal(f.releasePersistence.requestsById.get(requestId)?.consumedAt, null);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/promote').length, 0);
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.expire' && record.status === 'expired'));
});

test('rollback binds the release status revision and executes after approval', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  f.fake.state.status = { ok: true, status: 'ok', revision: 'prod-revision' };

  const rollback = await f.request('/api/agent/releases/rollback', 'POST', { backup: 'backup-1', reason: 'recover' }, { token: f.operator });
  assert.equal(rollback.status, 200);
  const request = rollback.data.request;
  assert.equal(request.status, 'pending');
  assert.equal(request.action, 'rollback');
  assert.equal(request.artifactId, 'backup-1');
  assert.equal(request.revision, 'prod-revision');

  const approved = await f.request(`/api/releases/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  const calls = f.fake.state.calls.filter(call => call.path === '/rollback');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body, {
    backup: 'backup-1', approvalId: request.approvalId, requestId: request.id,
  });

  f.fake.state.status = { ok: true, status: 'ok', revision: 'other-revision' };
  const second = await f.request('/api/agent/releases/rollback', 'POST', { backup: 'backup-2' }, { token: f.operator });
  assert.equal(second.status, 200);
  f.fake.state.status = { ok: true, status: 'ok', revision: 'changed-again' };
  const refused = await f.request(`/api/releases/${second.data.request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(refused.status, 409);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/rollback').length, 1);
});

test('exact duplicate promote and rollback requests reuse the pending request', async (t) => {
  const f = await fixture(t);
  f.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));
  const promote = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1' }, { token: f.operator });
  assert.equal(promote.status, 200);
  const promoteCount = f.releasePersistence.requestsById.size;
  const promoteAgain = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1' }, { token: f.operator });
  assert.equal(promoteAgain.status, 200);
  assert.equal(promoteAgain.data.request.id, promote.data.request.id);
  assert.equal(promoteAgain.data.request.approvalId, promote.data.request.approvalId);
  assert.equal(f.releasePersistence.requestsById.size, promoteCount);
  assert.equal(f.releasePersistence.auditList.filter(record => record.action === 'release.promote.request').length, 1);

  f.fake.state.artifacts.set('artifact-2', artifact('artifact-2', 'rev-2'));
  const differentPromote = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-2' }, { token: f.operator });
  assert.equal(differentPromote.status, 200);
  assert.notEqual(differentPromote.data.request.id, promote.data.request.id);
  assert.equal(f.releasePersistence.requestsById.size, promoteCount + 1);

  f.fake.state.status = { ok: true, status: 'ok', revision: 'prod-revision' };
  const rollback = await f.request('/api/agent/releases/rollback', 'POST', { backup: 'backup-1' }, { token: f.operator });
  assert.equal(rollback.status, 200);
  const rollbackCount = f.releasePersistence.requestsById.size;
  const rollbackAgain = await f.request('/api/agent/releases/rollback', 'POST', { backup: 'backup-1' }, { token: f.operator });
  assert.equal(rollbackAgain.status, 200);
  assert.equal(rollbackAgain.data.request.id, rollback.data.request.id);
  assert.equal(rollbackAgain.data.request.approvalId, rollback.data.request.approvalId);
  assert.equal(f.releasePersistence.requestsById.size, rollbackCount);
  assert.equal(f.releasePersistence.auditList.filter(record => record.action === 'release.rollback.request').length, 1);

  f.fake.state.status = { ok: true, status: 'ok', revision: 'prod-revision-2' };
  const differentRollback = await f.request('/api/agent/releases/rollback', 'POST', { backup: 'backup-1' }, { token: f.operator });
  assert.equal(differentRollback.status, 200);
  assert.notEqual(differentRollback.data.request.id, rollback.data.request.id);
  assert.equal(f.releasePersistence.requestsById.size, rollbackCount + 1);
});

function runningRequest(
  id: string,
  action: ReleaseRequestRecord['action'],
  createdAt = new Date().toISOString(),
): ReleaseRequestRecord {
  return {
    id,
    action,
    artifactId: 'artifact-1',
    revision: null,
    status: 'running',
    reason: '',
    requestedByType: 'token',
    requestedById: 'token-1',
    requestedByLabel: 'operator',
    approvalId: null,
    fingerprint: null,
    resultJson: null,
    error: null,
    createdAt,
    updatedAt: createdAt,
    decidedAt: null,
    decidedByLabel: null,
    consumedAt: null,
  };
}

function approvedRequest(
  id: string,
  action: ReleaseRequestRecord['action'],
  overrides: Partial<ReleaseRequestRecord> = {},
): ReleaseRequestRecord {
  const now = new Date().toISOString();
  return {
    id,
    action,
    artifactId: action === 'rollback' ? 'backup-1' : 'artifact-1',
    revision: 'rev-1',
    status: 'approved',
    reason: '',
    requestedByType: 'token',
    requestedById: 'token-1',
    requestedByLabel: 'operator',
    approvalId: 'approval-1',
    fingerprint: null,
    resultJson: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    decidedAt: now,
    decidedByLabel: 'owner',
    consumedAt: now,
    ...overrides,
  };
}

async function waitForRequest(
  persistence: MemoryRelease,
  id: string,
  status: string,
  attempts = 400,
): Promise<ReleaseRequestRecord> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const record = persistence.requestsById.get(id);
    if (record?.status === status) return record;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`request ${id} did not become ${status}`);
}

test('startup reconciliation finalizes running requests from release results', async (t) => {
  const succeededId = '00000000-0000-4000-8000-000000000001';
  const failedId = '00000000-0000-4000-8000-000000000002';
  const f = await fixture(t, {
    seed: (persistence, state) => {
      persistence.requestsById.set(succeededId, runningRequest(succeededId, 'promote'));
      persistence.requestsById.set(failedId, runningRequest(failedId, 'build'));
      state.results.set(succeededId, {
        requestId: succeededId,
        operation: 'promote',
        status: 'succeeded',
        result: { artifactId: 'artifact-1', current: 'artifact-1' },
        error: null,
        finishedAt: '2026-12-11T00:00:00.000Z',
      });
      state.results.set(failedId, {
        requestId: failedId,
        operation: 'build',
        status: 'failed',
        result: null,
        error: 'build failed',
        finishedAt: '2026-12-11T00:00:00.000Z',
      });
    },
  });

  async function waitFor(id: string, status: string): Promise<ReleaseRequestRecord> {
    return waitForRequest(f.releasePersistence, id, status);
  }

  const succeeded = await waitFor(succeededId, 'succeeded');
  assert.match(succeeded.resultJson ?? '', /artifact-1/);
  assert.equal(succeeded.error, null);

  const failed = await waitFor(failedId, 'failed');
  assert.equal(failed.error, 'build failed');

  assert.ok(f.fake.state.calls.some(call => call.method === 'GET' && call.path === `/results/${succeededId}`));
  assert.ok(f.releasePersistence.auditList.some(record =>
    record.action === 'release.reconcile' && record.requestId === succeededId));
});

test('reconciliation retries until a delayed release result appears', async (t) => {
  const id = '00000000-0000-4000-8000-000000000003';
  const f = await fixture(t, {
    releaseOptions: { reconcileIntervalMs: 10, reconcileTimeoutMs: 2_000 },
    seed: (persistence) => {
      persistence.requestsById.set(id, runningRequest(id, 'promote'));
    },
  });

  setTimeout(() => {
    f.fake.state.results.set(id, {
      requestId: id,
      operation: 'promote',
      status: 'succeeded',
      result: { artifactId: 'artifact-1', current: 'artifact-1' },
      error: null,
      finishedAt: '2026-12-11T00:00:00.000Z',
    });
  }, 50);

  const succeeded = await waitForRequest(f.releasePersistence, id, 'succeeded');
  assert.match(succeeded.resultJson ?? '', /artifact-1/);
  assert.equal(succeeded.error, null);
  assert.ok(f.fake.state.calls.filter(call => call.path === `/results/${id}`).length >= 2);
  assert.ok(f.releasePersistence.auditList.some(record =>
    record.action === 'release.reconcile' && record.requestId === id && record.status === 'succeeded'));
});

test('reconciliation fails a stale running request with no result', async (t) => {
  const id = '00000000-0000-4000-8000-000000000004';
  const staleAt = new Date(Date.now() - 61 * 60 * 1000).toISOString();
  const f = await fixture(t, {
    releaseOptions: { reconcileIntervalMs: 10, reconcileTimeoutMs: 500 },
    seed: (persistence) => {
      persistence.requestsById.set(id, runningRequest(id, 'build', staleAt));
    },
  });

  const failed = await waitForRequest(f.releasePersistence, id, 'failed');
  assert.equal(failed.error, 'No release result was recorded.');
  assert.match(failed.resultJson ?? '', /No release result was recorded/);
  assert.ok(f.releasePersistence.auditList.some(record =>
    record.action === 'release.reconcile' && record.requestId === id && record.status === 'failed'));
});

test('reconciliation leaves a recent running request with no result running', async (t) => {
  const id = '00000000-0000-4000-8000-000000000005';
  const f = await fixture(t, {
    releaseOptions: { reconcileIntervalMs: 10, reconcileTimeoutMs: 60 },
    seed: (persistence) => {
      persistence.requestsById.set(id, runningRequest(id, 'build'));
    },
  });

  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.releasePersistence.requestsById.get(id)?.status, 'running');
  assert.ok(f.fake.state.calls.filter(call => call.path === `/results/${id}`).length >= 2);
});

test('startup reconciliation finalizes approved+consumed promote and rollback requests from results', async (t) => {
  const promoteId = '00000000-0000-4000-8000-000000000011';
  const rollbackId = '00000000-0000-4000-8000-000000000012';
  const runningPromoteId = '00000000-0000-4000-8000-000000000015';
  const f = await fixture(t, {
    seed: (persistence, state) => {
      persistence.requestsById.set(promoteId, approvedRequest(promoteId, 'promote'));
      persistence.requestsById.set(rollbackId, approvedRequest(rollbackId, 'rollback'));
      persistence.requestsById.set(runningPromoteId, runningRequest(runningPromoteId, 'promote'));
      state.results.set(promoteId, {
        requestId: promoteId, operation: 'promote', status: 'succeeded',
        result: { ok: true, artifactId: 'artifact-1', verified: true }, error: null,
        finishedAt: '2026-12-11T00:00:00.000Z',
      });
      state.results.set(rollbackId, {
        requestId: rollbackId, operation: 'rollback', status: 'failed',
        result: null, error: 'rollback failed', finishedAt: '2026-12-11T00:00:00.000Z',
      });
      state.results.set(runningPromoteId, {
        requestId: runningPromoteId, operation: 'promote', status: 'succeeded',
        result: { ok: true, artifactId: 'artifact-1' }, error: null,
        finishedAt: '2026-12-11T00:00:00.000Z',
      });
    },
  });

  const promote = await waitForRequest(f.releasePersistence, promoteId, 'succeeded');
  assert.match(promote.resultJson ?? '', /artifact-1/);
  assert.equal(promote.error, null);
  assert.equal(promote.decidedByLabel, 'owner');
  assert.ok(promote.consumedAt);

  const rollback = await waitForRequest(f.releasePersistence, rollbackId, 'failed');
  assert.equal(rollback.error, 'rollback failed');
  assert.equal(rollback.decidedByLabel, 'owner');

  const runningPromote = await waitForRequest(f.releasePersistence, runningPromoteId, 'succeeded');
  assert.match(runningPromote.resultJson ?? '', /artifact-1/);

  assert.equal(f.fake.state.calls.filter(call => call.method === 'POST').length, 0);
  for (const id of [promoteId, rollbackId, runningPromoteId]) {
    assert.ok(f.fake.state.calls.some(call => call.method === 'GET' && call.path === `/results/${id}`));
  }
  assert.equal(f.releasePersistence.auditList.filter(record => record.action === 'release.reconcile').length, 3);

  const owner = await f.owner();
  const list = await f.request('/api/releases', 'GET', undefined, { cookie: owner.cookie });
  assert.equal(list.status, 200);
  const listedPromote = list.data.requests.find((request: { id: string }) => request.id === promoteId);
  assert.equal(listedPromote?.status, 'succeeded');
  assert.match(listedPromote?.resultJson ?? '', /artifact-1/);
  const detail = await f.request(`/api/releases/${rollbackId}`, 'GET', undefined, { cookie: owner.cookie });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.request.status, 'failed');
  assert.equal(detail.data.request.error, 'rollback failed');
  const agentList = await f.request('/api/agent/releases', 'GET', undefined, { token: f.reader });
  assert.equal(agentList.status, 200);
  const agentPromote = agentList.data.requests.find((request: { id: string }) => request.id === promoteId);
  assert.equal(agentPromote?.status, 'succeeded');
});

test('concurrent reconciliation is idempotent and never re-executes terminal requests', async (t) => {
  const persistence = new MemoryRelease();
  const fake = fakeReleaseService('release-token');
  const base = `http://127.0.0.1:${await listen(fake.server)}`;
  t.after(() => close(fake.server));
  const id = '00000000-0000-4000-8000-000000000021';
  persistence.requestsById.set(id, approvedRequest(id, 'rollback'));
  fake.state.results.set(id, {
    requestId: id, operation: 'rollback', status: 'succeeded',
    result: { ok: true, backup: 'backup-1', restored: 'artifact-old' }, error: null,
    finishedAt: '2026-12-11T00:00:00.000Z',
  });
  const service = new ReleaseService(
    persistence,
    new ReleaseServiceClient({ baseUrl: base, token: 'release-token' }),
    { reconcileIntervalMs: 10, reconcileTimeoutMs: 500 },
  );

  await Promise.all([service.reconcile(), service.reconcile(), service.reconcile()]);
  const final = persistence.requestsById.get(id);
  assert.ok(final);
  assert.equal(final.status, 'succeeded');
  assert.match(final.resultJson ?? '', /backup-1/);
  assert.equal(final.error, null);
  assert.ok(final.consumedAt);
  assert.equal(final.decidedByLabel, 'owner');
  assert.equal(fake.state.calls.filter(call => call.method === 'POST').length, 0);
  const resultCalls = fake.state.calls.filter(call => call.path === `/results/${id}`).length;
  assert.ok(resultCalls >= 1);
  const reconcileAudits = persistence.auditList.filter(record =>
    record.action === 'release.reconcile' && record.requestId === id);
  assert.equal(reconcileAudits.length, 1);
  assert.equal(reconcileAudits[0]?.status, 'succeeded');

  await service.reconcile();
  assert.equal(fake.state.calls.filter(call => call.path === `/results/${id}`).length, resultCalls);
  assert.equal(persistence.auditList.filter(record =>
    record.action === 'release.reconcile' && record.requestId === id).length, 1);
  assert.equal(persistence.requestsById.get(id)?.status, 'succeeded');
});

test('approval marks a promote request running before calling the release service', async (t) => {
  const persistence = new MemoryRelease();
  const id = '00000000-0000-4000-8000-000000000022';
  persistence.requestsById.set(id, approvedRequest(id, 'promote', {
    status: 'pending',
    approvalId: 'approval-1',
    decidedAt: null,
    decidedByLabel: null,
    consumedAt: null,
  }));
  let observedStatus: string | undefined;
  const client = new ReleaseServiceClient({
    baseUrl: 'http://release.test',
    token: 'release-token',
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/promote' && init?.method === 'POST') {
        observedStatus = persistence.requestsById.get(id)?.status;
        return new Response(JSON.stringify({ ok: true, artifactId: 'artifact-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ artifact: artifact('artifact-1', 'rev-1') }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const service = new ReleaseService(persistence, client);
  const result = await service.approve({ type: 'user', id: 'owner', label: 'owner' }, id);
  assert.equal(observedStatus, 'running');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.decidedByLabel, 'owner');
  assert.ok(result.consumedAt);
  assert.equal(persistence.auditList.filter(record => record.action === 'release.approve').length, 1);
});

test('rollback binds the prod revision when status reports nested revisions', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  f.fake.state.status = {
    ok: true,
    status: 'ok',
    current: { revision: 'stale-revision' },
    prod: { currentUi: 'ui-prod', revision: 'prod-revision' },
  };

  const rollback = await f.request('/api/agent/releases/rollback', 'POST', { backup: 'backup-1', reason: 'recover' }, { token: f.operator });
  assert.equal(rollback.status, 200);
  const request = rollback.data.request;
  assert.equal(request.status, 'pending');
  assert.equal(request.revision, 'prod-revision');

  const approved = await f.request(`/api/releases/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/rollback').length, 1);
});

test('agent release approve and reject require release:operate', async (t) => {
  const f = await fixture(t);
  f.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));
  const promote = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1' }, { token: f.operator });
  assert.equal(promote.status, 200);
  const requestId = promote.data.request.id;

  assert.equal((await f.request(`/api/agent/releases/${requestId}/approve`, 'POST', undefined, { token: f.reader })).status, 403);
  assert.equal((await f.request(`/api/agent/releases/${requestId}/reject`, 'POST', undefined, { token: f.reader })).status, 403);
  assert.equal((await f.request(`/api/agent/releases/${requestId}/approve`, 'POST', undefined, { token: f.other })).status, 403);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/promote').length, 0);
  assert.equal(f.releasePersistence.requestsById.get(requestId)?.status, 'pending');

  const approved = await f.request(`/api/agent/releases/${requestId}/approve`, 'POST', undefined, { token: f.operator });
  assert.equal(approved.status, 200);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/promote').length, 1);
});

test('agent token approve executes pending promote and rollback with token audit', async (t) => {
  const f = await fixture(t);
  f.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));
  const promote = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1', reason: 'ship it' }, { token: f.operator });
  assert.equal(promote.status, 200);
  const request = promote.data.request;
  assert.equal(request.status, 'pending');

  const approved = await f.request(`/api/agent/releases/${request.id}/approve`, 'POST', undefined, { token: f.operator });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.ok(approved.data.request.consumedAt);
  assert.equal(approved.data.request.decidedByLabel, 'operator');

  const promoteCalls = f.fake.state.calls.filter(call => call.path === '/promote');
  assert.equal(promoteCalls.length, 1);
  assert.deepEqual(promoteCalls[0]!.body, {
    artifactId: 'artifact-1', approvalId: request.approvalId, requestId: request.id,
  });
  assert.ok(f.releasePersistence.auditList.some(record =>
    record.action === 'release.approve' && record.status === 'succeeded'
      && record.actorType === 'token' && record.actorLabel === 'operator'));
  assert.ok(f.secretsPersistence.auditList.some(record =>
    record.action === 'release.approve' && typeof record.tokenId === 'string' && record.tokenId.length > 0));

  f.fake.state.status = { ok: true, status: 'ok', revision: 'prod-revision' };
  const rollback = await f.request('/api/agent/releases/rollback', 'POST', { backup: 'backup-1', reason: 'recover' }, { token: f.operator });
  assert.equal(rollback.status, 200);
  const rollbackApproved = await f.request(`/api/agent/releases/${rollback.data.request.id}/approve`, 'POST', undefined, { token: f.operator });
  assert.equal(rollbackApproved.status, 200);
  assert.equal(rollbackApproved.data.request.status, 'succeeded');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/rollback').length, 1);
  assert.ok(f.releasePersistence.auditList.some(record =>
    record.action === 'release.approve' && record.status === 'succeeded' && record.actorType === 'token'));
});

test('agent token reject declines a pending release with reason and accepts an empty body', async (t) => {
  const f = await fixture(t);
  f.fake.state.artifacts.set('artifact-1', artifact('artifact-1', 'rev-1'));
  const first = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-1' }, { token: f.operator });
  assert.equal(first.status, 200);
  const requestId = first.data.request.id;

  const rejected = await f.request(`/api/agent/releases/${requestId}/reject`, 'POST', { reason: 'not yet' }, { token: f.operator });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.request.status, 'rejected');
  assert.equal(rejected.data.request.decidedByLabel, 'operator');
  assert.match(rejected.data.request.resultJson, /not yet/);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/promote').length, 0);
  assert.equal((await f.request(`/api/agent/releases/${requestId}/approve`, 'POST', undefined, { token: f.operator })).status, 409);
  assert.equal((await f.request(`/api/agent/releases/${requestId}/reject`, 'POST', undefined, { token: f.operator })).status, 409);
  assert.ok(f.releasePersistence.auditList.some(record =>
    record.action === 'release.reject' && record.status === 'rejected'
      && record.actorType === 'token' && record.actorLabel === 'operator'));

  f.fake.state.artifacts.set('artifact-2', artifact('artifact-2', 'rev-2'));
  const second = await f.request('/api/agent/releases/promote', 'POST', { artifactId: 'artifact-2' }, { token: f.operator });
  assert.equal(second.status, 200);
  const empty = await f.request(`/api/agent/releases/${second.data.request.id}/reject`, 'POST', undefined, { token: f.operator });
  assert.equal(empty.status, 200);
  assert.equal(empty.data.request.status, 'rejected');
});

test('agent release approve and reject return 404 for an unknown request id', async (t) => {
  const f = await fixture(t);
  const unknown = '00000000-0000-4000-8000-000000000099';
  assert.equal((await f.request(`/api/agent/releases/${unknown}/approve`, 'POST', undefined, { token: f.operator })).status, 404);
  assert.equal((await f.request(`/api/agent/releases/${unknown}/reject`, 'POST', undefined, { token: f.operator })).status, 404);
});
