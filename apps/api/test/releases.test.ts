import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
    AUTONOMY_AUDIT_LOG: join(directory, 'autonomy-audit.jsonl'),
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
    autonomyAuditLogPath: env.AUTONOMY_AUDIT_LOG!,
  };
}

function artifact(id: string, revision: string, verified = true) {
  return {
    id,
    revision,
    verified,
    ...(verified ? { evidence: { checks: ['test:ui'], verifiedAt: '2026-12-10T00:00:00.000Z' } } : {}),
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

test('agent build and deploy execute through the release service and are audited', async (t) => {
  const f = await fixture(t);
  const build = await f.request('/api/agent/releases/build', 'POST', { revision: 'rev-a' }, { token: f.operator });
  assert.equal(build.status, 200);
  assert.equal(build.data.request.status, 'succeeded');
  assert.equal(build.data.request.action, 'build');
  assert.equal(build.data.request.revision, 'rev-a');

  const deploy = await f.request('/api/agent/releases/deploy-dev', 'POST', { artifactId: 'artifact-rev-a' }, { token: f.operator });
  assert.equal(deploy.status, 200);
  assert.equal(deploy.data.request.status, 'succeeded');
  assert.equal(deploy.data.request.action, 'deploy-dev');
  assert.equal(deploy.data.request.artifactId, 'artifact-rev-a');

  assert.deepEqual(f.fake.state.calls.map(call => `${call.method} ${call.path}`), ['POST /build', 'POST /deploy-dev']);

  const list = await f.request('/api/agent/releases', 'GET', undefined, { token: f.reader });
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.data.requests.map((request: { action: string }) => request.action).sort(),
    ['build', 'deploy-dev'],
  );
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.build' && record.actorType === 'token'));
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.deploy-dev' && record.status === 'succeeded'));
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

test('evidence mismatch and missing evidence refuse promotion', async (t) => {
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
  f.fake.state.status = { ok: true, status: 'ok', revision: 'dev-revision' };

  const rollback = await f.request('/api/agent/releases/rollback', 'POST', { backup: 'backup-1', reason: 'recover' }, { token: f.operator });
  assert.equal(rollback.status, 200);
  const request = rollback.data.request;
  assert.equal(request.status, 'pending');
  assert.equal(request.action, 'rollback');
  assert.equal(request.artifactId, 'backup-1');
  assert.equal(request.revision, 'dev-revision');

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

test('dev status needs read:release and dev mutations need release:operate', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/agent/dev/status', 'GET', undefined, { token: f.other })).status, 403);
  const status = await f.request('/api/agent/dev/status', 'GET', undefined, { token: f.reader });
  assert.equal(status.status, 200);
  assert.equal(status.data.fingerprint, 'fingerprint-dev');
  assert.equal(status.data.dev.artifactId, 'artifact-dev');
  assert.equal((await f.request('/api/agent/dev/up', 'POST', {}, { token: f.reader })).status, 403);
  assert.equal((await f.request('/api/agent/dev/up', 'POST', {}, { token: f.other })).status, 403);
  assert.equal(f.fake.state.calls.filter(call => call.method === 'POST' && call.path.startsWith('/dev-')).length, 0);
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.dev-status' && record.actorType === 'token'));
});

test('dev up stays pending until owner approval, then executes exactly once', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();

  const submitted = await f.request('/api/agent/dev/up', 'POST', { reason: 'start dev' }, { token: f.operator });
  assert.equal(submitted.status, 200);
  const request = submitted.data.request;
  assert.equal(request.status, 'pending');
  assert.equal(request.action, 'dev-up');
  assert.equal(request.fingerprint, 'fingerprint-dev');
  assert.equal(request.reason, 'start dev');
  assert.ok(request.approvalId);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-up').length, 0);

  const agentList = await f.request('/api/agent/releases', 'GET', undefined, { token: f.reader });
  assert.ok(agentList.data.requests.some((candidate: { id: string }) => candidate.id === request.id));
  const uiList = await f.request('/api/releases', 'GET', undefined, { cookie: owner.cookie });
  assert.ok(uiList.data.requests.some((candidate: { id: string }) => candidate.id === request.id));

  const approved = await f.request(`/api/releases/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.ok(approved.data.request.consumedAt);
  assert.equal(approved.data.request.decidedByLabel, 'owner');

  const calls = f.fake.state.calls.filter(call => call.path === '/dev-up');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body, { approvalId: request.approvalId, requestId: request.id });

  const duplicate = await f.request(`/api/releases/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(duplicate.status, 409);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-up').length, 1);

  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.dev-up.request' && record.status === 'pending'));
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.approve' && record.status === 'succeeded' && record.actorType === 'user'));
  assert.ok(f.secretsPersistence.auditList.some(record => record.action === 'release.dev-up.request'));
});

test('an agent token cannot approve a dev request', async (t) => {
  const f = await fixture(t);
  await f.owner();
  const submitted = await f.request('/api/agent/dev/down', 'POST', {}, { token: f.operator });
  assert.equal(submitted.status, 200);
  const denied = await f.request(`/api/releases/${submitted.data.request.id}/approve`, 'POST', undefined, { token: f.operator });
  assert.equal(denied.status, 401);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-down').length, 0);
});

test('owner rejection of a dev request executes nothing', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const submitted = await f.request('/api/agent/dev/down', 'POST', { reason: 'stop' }, { token: f.operator });
  assert.equal(submitted.status, 200);
  const requestId = submitted.data.request.id;

  const rejected = await f.request(`/api/releases/${requestId}/reject`, 'POST', { reason: 'keep running' }, { cookie: owner.cookie });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.request.status, 'rejected');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-down').length, 0);
  assert.equal((await f.request(`/api/releases/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie })).status, 409);
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.reject' && record.status === 'rejected'));
});

test('dev approval rejects a changed fingerprint without executing', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const submitted = await f.request('/api/agent/dev/refresh', 'POST', {}, { token: f.operator });
  assert.equal(submitted.status, 200);
  const requestId = submitted.data.request.id;

  f.fake.state.devStatus = { ...f.fake.state.devStatus, fingerprint: 'fingerprint-changed' };
  const mismatch = await f.request(`/api/releases/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(mismatch.status, 409);
  assert.equal(f.releasePersistence.requestsById.get(requestId)?.status, 'pending');
  assert.equal(f.releasePersistence.requestsById.get(requestId)?.consumedAt, null);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-refresh').length, 0);
});

test('expired dev requests cannot be approved', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const submitted = await f.request('/api/agent/dev/up', 'POST', {}, { token: f.operator });
  assert.equal(submitted.status, 200);
  const requestId = submitted.data.request.id;
  const stored = f.releasePersistence.requestsById.get(requestId);
  assert.ok(stored);
  stored.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

  const expired = await f.request(`/api/releases/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(expired.status, 409);
  assert.equal(f.releasePersistence.requestsById.get(requestId)?.status, 'expired');
  assert.equal(f.releasePersistence.requestsById.get(requestId)?.consumedAt, null);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-up').length, 0);
  assert.ok(f.releasePersistence.auditList.some(record => record.action === 'release.expire' && record.status === 'expired'));
});

test('ui dev routes read status and create pending requests for admins', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const status = await f.request('/api/dev/status', 'GET', undefined, { cookie: owner.cookie });
  assert.equal(status.status, 200);
  assert.equal(status.data.fingerprint, 'fingerprint-dev');

  const submitted = await f.request('/api/dev/refresh', 'POST', { reason: 'ui refresh' }, { cookie: owner.cookie });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.data.request.action, 'dev-refresh');
  assert.equal(submitted.data.request.status, 'pending');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-refresh').length, 0);
});

test('exact duplicate dev lifecycle requests reuse the pending request', async (t) => {
  const f = await fixture(t);
  for (const action of ['up', 'down', 'refresh']) {
    const first = await f.request(`/api/agent/dev/${action}`, 'POST', {}, { token: f.operator });
    assert.equal(first.status, 200);
    const count = f.releasePersistence.requestsById.size;

    const second = await f.request(`/api/agent/dev/${action}`, 'POST', {}, { token: f.operator });
    assert.equal(second.status, 200);
    assert.equal(second.data.request.id, first.data.request.id);
    assert.equal(second.data.request.approvalId, first.data.request.approvalId);
    assert.equal(f.releasePersistence.requestsById.size, count);
    assert.equal(
      f.releasePersistence.auditList.filter(record => record.action === `release.dev-${action}.request`).length,
      1,
    );
  }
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

test('a changed dev fingerprint returns 409 instead of creating a duplicate request', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/dev/refresh', 'POST', {}, { token: f.operator });
  assert.equal(first.status, 200);
  const count = f.releasePersistence.requestsById.size;

  f.fake.state.devStatus = { ...f.fake.state.devStatus, fingerprint: 'fingerprint-changed' };
  const conflict = await f.request('/api/agent/dev/refresh', 'POST', {}, { token: f.operator });
  assert.equal(conflict.status, 409);
  assert.match(conflict.data.error, /different fingerprint/);
  assert.match(conflict.data.error, new RegExp(first.data.request.id));
  assert.equal(f.releasePersistence.requestsById.size, count);
  assert.equal(f.releasePersistence.auditList.filter(record => record.action === 'release.dev-refresh.request').length, 1);
});

test('an expired pending dev request does not block a new request', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/dev/up', 'POST', {}, { token: f.operator });
  assert.equal(first.status, 200);
  const stored = f.releasePersistence.requestsById.get(first.data.request.id);
  assert.ok(stored);
  stored.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

  const second = await f.request('/api/agent/dev/up', 'POST', {}, { token: f.operator });
  assert.equal(second.status, 200);
  assert.notEqual(second.data.request.id, first.data.request.id);
  assert.equal(f.releasePersistence.requestsById.size, 2);
});

test('a different actor does not reuse another actor pending dev request', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const ui = await f.request('/api/dev/refresh', 'POST', {}, { cookie: owner.cookie });
  assert.equal(ui.status, 200);

  const agent = await f.request('/api/agent/dev/refresh', 'POST', {}, { token: f.operator });
  assert.equal(agent.status, 200);
  assert.notEqual(agent.data.request.id, ui.data.request.id);
  assert.equal(f.releasePersistence.requestsById.size, 2);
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
    fingerprint: action === 'dev-up' || action === 'dev-down' || action === 'dev-refresh' ? 'fingerprint-dev' : null,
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
      persistence.requestsById.set(succeededId, runningRequest(succeededId, 'deploy-dev'));
      persistence.requestsById.set(failedId, runningRequest(failedId, 'build'));
      state.results.set(succeededId, {
        requestId: succeededId,
        operation: 'deploy-dev',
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
      persistence.requestsById.set(id, runningRequest(id, 'deploy-dev'));
    },
  });

  setTimeout(() => {
    f.fake.state.results.set(id, {
      requestId: id,
      operation: 'deploy-dev',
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

test('startup reconciliation finalizes approved+consumed promote, rollback, and dev requests from results', async (t) => {
  const promoteId = '00000000-0000-4000-8000-000000000011';
  const rollbackId = '00000000-0000-4000-8000-000000000012';
  const devUpId = '00000000-0000-4000-8000-000000000013';
  const devRefreshId = '00000000-0000-4000-8000-000000000014';
  const runningPromoteId = '00000000-0000-4000-8000-000000000015';
  const f = await fixture(t, {
    seed: (persistence, state) => {
      persistence.requestsById.set(promoteId, approvedRequest(promoteId, 'promote'));
      persistence.requestsById.set(rollbackId, approvedRequest(rollbackId, 'rollback'));
      persistence.requestsById.set(devUpId, approvedRequest(devUpId, 'dev-up'));
      persistence.requestsById.set(devRefreshId, approvedRequest(devRefreshId, 'dev-refresh'));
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
      state.results.set(devUpId, {
        requestId: devUpId, operation: 'dev-up', status: 'succeeded',
        result: { ok: true, action: 'dev-up' }, error: null,
        finishedAt: '2026-12-11T00:00:00.000Z',
      });
      state.results.set(devRefreshId, {
        requestId: devRefreshId, operation: 'dev-refresh', status: 'failed',
        result: null, error: 'dev refresh failed', finishedAt: '2026-12-11T00:00:00.000Z',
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

  const devUp = await waitForRequest(f.releasePersistence, devUpId, 'succeeded');
  assert.match(devUp.resultJson ?? '', /dev-up/);
  const devRefresh = await waitForRequest(f.releasePersistence, devRefreshId, 'failed');
  assert.equal(devRefresh.error, 'dev refresh failed');
  const runningPromote = await waitForRequest(f.releasePersistence, runningPromoteId, 'succeeded');
  assert.match(runningPromote.resultJson ?? '', /artifact-1/);

  assert.equal(f.fake.state.calls.filter(call => call.method === 'POST').length, 0);
  for (const id of [promoteId, rollbackId, devUpId, devRefreshId, runningPromoteId]) {
    assert.ok(f.fake.state.calls.some(call => call.method === 'GET' && call.path === `/results/${id}`));
  }
  assert.equal(f.releasePersistence.auditList.filter(record => record.action === 'release.reconcile').length, 5);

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

test('rollback binds the prod revision when status reports dev and prod revisions', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  f.fake.state.status = {
    ok: true,
    status: 'ok',
    dev: { currentArtifact: 'artifact-dev', revision: 'dev-revision' },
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

test('autonomy mode auto-approves dev lifecycle and records policy audit fields', async (t) => {
  const f = await fixture(t, {
    env: { AUTONOMY_MODE: 'on', AUTONOMY_DEV_UP: 'on', AUTONOMY_DEV_SECRETS_ISOLATED: '1' },
  });
  const submitted = await f.request('/api/agent/dev/up', 'POST', { reason: 'auto start' }, { token: f.operator });
  assert.equal(submitted.status, 200);
  const request = submitted.data.request;
  assert.equal(request.status, 'succeeded');
  assert.equal(request.action, 'dev-up');
  assert.ok(request.consumedAt);
  assert.equal(request.decidedByLabel, 'autonomy-policy');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-up').length, 1);

  const audit = f.releasePersistence.auditList.find(record => record.action === 'release.dev-up.request');
  assert.ok(audit);
  assert.equal(audit.riskClass, 'R1');
  assert.equal(audit.decision, 'auto');
  assert.match(audit.policyReason ?? '', /auto-approved/);
  assert.equal(audit.fingerprint, 'fingerprint-dev');
  const executed = f.releasePersistence.auditList.find(record =>
    record.action === 'release.approve' && record.actorId === 'autonomy-policy');
  assert.ok(executed);
  assert.equal(executed.decision, 'auto');
  assert.equal(executed.riskClass, 'R1');
});

test('a disabled per-action flag keeps dev requests on the owner path', async (t) => {
  const f = await fixture(t, {
    env: { AUTONOMY_MODE: 'on', AUTONOMY_DEV_UP: 'off' },
  });
  const submitted = await f.request('/api/agent/dev/up', 'POST', {}, { token: f.operator });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.data.request.status, 'pending');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-up').length, 0);
  const audit = f.releasePersistence.auditList.find(record => record.action === 'release.dev-up.request');
  assert.ok(audit);
  assert.equal(audit.decision, 'owner');
  assert.equal(audit.riskClass, 'R1');
});

test('dev auto-approval stays pending without the dev secrets isolation prerequisite', async (t) => {
  const f = await fixture(t, {
    env: { AUTONOMY_MODE: 'on', AUTONOMY_DEV_UP: 'on' },
  });
  const submitted = await f.request('/api/agent/dev/up', 'POST', {}, { token: f.operator });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.data.request.status, 'pending');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-up').length, 0);
  const audit = f.releasePersistence.auditList.find(record => record.action === 'release.dev-up.request');
  assert.ok(audit);
  assert.equal(audit.decision, 'owner');
  assert.match(audit.policyReason ?? '', /AUTONOMY_DEV_SECRETS_ISOLATED/);
});

test('an auto approval falls back to pending when the dev fingerprint drifts', async (t) => {
  const f = await fixture(t, {
    env: { AUTONOMY_MODE: 'on', AUTONOMY_DEV_UP: 'on', AUTONOMY_DEV_SECRETS_ISOLATED: '1' },
  });
  f.fake.state.onDevStatus = call => {
    if (call === 2) f.fake.state.devStatus = { ...f.fake.state.devStatus, fingerprint: 'fingerprint-changed' };
  };
  const submitted = await f.request('/api/agent/dev/up', 'POST', {}, { token: f.operator });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.data.request.status, 'pending');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-up').length, 0);
  const fallback = f.releasePersistence.auditList.find(record => record.action === 'release.autonomy-fallback');
  assert.ok(fallback);
  assert.equal(fallback.decision, 'auto');
  assert.match(fallback.resultJson, /changed/);
});

test('an auto-approved dev request executes once and cannot be approved again', async (t) => {
  const f = await fixture(t, {
    env: { AUTONOMY_MODE: 'on', AUTONOMY_DEV_DOWN: 'on', AUTONOMY_DEV_SECRETS_ISOLATED: '1' },
  });
  const owner = await f.owner();
  const submitted = await f.request('/api/agent/dev/down', 'POST', {}, { token: f.operator });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.data.request.status, 'succeeded');
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-down').length, 1);

  const duplicate = await f.request(`/api/releases/${submitted.data.request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(duplicate.status, 409);
  assert.equal(f.fake.state.calls.filter(call => call.path === '/dev-down').length, 1);
});

test('autonomy decision log survives a Neo4j wipe and records decision before result', async (t) => {
  const f = await fixture(t, {
    env: { AUTONOMY_MODE: 'on', AUTONOMY_DEV_UP: 'on', AUTONOMY_DEV_SECRETS_ISOLATED: '1' },
  });
  const submitted = await f.request('/api/agent/dev/up', 'POST', { reason: 'durable decision' }, { token: f.operator });
  assert.equal(submitted.status, 200);
  const requestId = submitted.data.request.id;

  f.releasePersistence.requestsById.clear();
  f.releasePersistence.auditList.length = 0;

  const lines = (await readFile(f.autonomyAuditLogPath, 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
  const decisionIndex = lines.findIndex(line => line.phase === 'decision' && line.requestId === requestId);
  const resultIndex = lines.findIndex(line => line.phase === 'result' && line.requestId === requestId);
  assert.ok(decisionIndex >= 0, 'decision entry is missing after the simulated wipe');
  assert.ok(resultIndex > decisionIndex, 'result entry must follow the decision entry');
  const decision = lines[decisionIndex]!;
  assert.equal(decision.action, 'dev.up');
  assert.equal(decision.riskClass, 'R1');
  assert.equal(decision.decision, 'auto');
  assert.equal(decision.fingerprint, 'fingerprint-dev');
  assert.equal(lines[resultIndex]!.status, 'succeeded');
});
