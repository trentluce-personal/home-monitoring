import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { SecretsService } from '../src/secrets.ts';
import { HostopsServiceClient } from '../src/hostops-service.ts';
import { autoRestartUnits, neverAutoRestartUnits } from '../src/autonomy-policy.ts';
import { close, fakeHostopsService, listen, MemoryAuth, MemoryHostops, MemorySecrets } from './helpers.ts';
import type { FakeHostopsState } from './helpers.ts';
import type { HostRequest } from '../src/hostops-store.ts';
import type { HostopsServiceOptions } from '../src/hostops.ts';
import { assert } from './expected-v3.ts';

const host = 'app-1';
const unit = 'forge-mcp.service';

async function fixture(
  t: TestContext,
  options: {
    auth?: boolean;
    seed?: (persistence: MemoryHostops, state: FakeHostopsState) => void;
    hostopsOptions?: HostopsServiceOptions;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-hostops-'));
  const backlog = openStore(join(directory, 'backlog.sqlite'));
  const secretsPersistence = new MemorySecrets();
  const secrets = new SecretsService(secretsPersistence, { keyPath: join(directory, 'secrets.key') });
  const reader = (await secrets.createToken({ name: 'reader', scopes: ['read:host'] })).token;
  const operator = (await secrets.createToken({ name: 'operator', scopes: ['host:operate'] })).token;
  const other = (await secrets.createToken({ name: 'other', scopes: ['read:backlog'] })).token;
  const defaultToken = await secrets.createToken({ name: 'default' });
  const hostopsPersistence = new MemoryHostops();
  const fake = fakeHostopsService('hostops-token');
  fake.state.units.set(`${host}/${unit}`, { fingerprint: 'fp-1' });
  fake.state.inventory = {
    hosts: [{
      host,
      units: [
        { unit, description: 'Forge MCP dev', activeState: 'active', subState: 'running', restartAllowed: true },
        { unit: 'forge.service', description: 'Forge', activeState: 'active', subState: 'running', restartAllowed: false },
      ],
    }],
  };
  options.seed?.(hostopsPersistence, fake.state);
  const hostopsBase = `http://127.0.0.1:${await listen(fake.server)}`;
  const authPersistence = options.auth === false ? undefined : new MemoryAuth();
  const env: NodeJS.ProcessEnv = {
    HOSTOPS_SERVICE_URL: hostopsBase,
    HOSTOPS_SERVICE_TOKEN: 'hostops-token',
    AUTONOMY_AUDIT_LOG: join(directory, 'autonomy-audit.jsonl'),
    ...(options.auth === false ? { AUTH_MODE: 'off' } : {}),
    ...options.env,
  };
  const server = createApp({
    dbPath: join(directory, 'internal.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: { ...backlog, secrets: secretsPersistence, hostops: hostopsPersistence },
    authStore: authPersistence,
    env,
    hostopsOptions: options.hostopsOptions,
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
    hostopsPersistence,
    secretsPersistence,
    reader,
    operator,
    other,
    defaultToken,
    autonomyAuditLogPath: env.AUTONOMY_AUDIT_LOG!,
  };
}

function restartRequests(state: FakeHostopsState) {
  return state.calls.filter(call => call.method === 'POST' && call.path === '/restart');
}

test('host scopes gate agent routes and default tokens include read/operate', async (t) => {
  const f = await fixture(t);
  assert.ok(f.defaultToken.scopes.includes('read:host'));
  assert.ok(f.defaultToken.scopes.includes('host:operate'));

  assert.equal((await f.request('/api/agent/hostops', 'GET', undefined, { token: f.other })).status, 403);
  assert.equal((await f.request('/api/agent/hostops', 'GET', undefined, { token: f.reader })).status, 200);
  assert.equal((await f.request('/api/agent/hostops', 'GET', undefined, { token: f.operator })).status, 200);
  assert.equal((await f.request('/api/agent/hostops', 'GET', undefined, { token: f.defaultToken.token })).status, 200);
  assert.equal((await f.request('/api/agent/hostops/inventory', 'GET', undefined, { token: f.other })).status, 403);
  assert.equal((await f.request('/api/agent/hostops/inventory', 'GET', undefined, { token: f.reader })).status, 200);
  assert.equal((await f.request(`/api/agent/hostops/status?host=${host}&unit=${unit}`, 'GET', undefined, { token: f.other })).status, 403);
  assert.equal((await f.request(`/api/agent/hostops/status?host=${host}&unit=${unit}`, 'GET', undefined, { token: f.reader })).status, 200);
  assert.equal((await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.reader })).status, 403);
  assert.equal((await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.other })).status, 403);
  assert.equal((await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.defaultToken.token })).status, 200);
  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit, reason: 'deploy' }, { token: f.operator });
  assert.equal(requested.status, 200);
  assert.equal(requested.data.request.status, 'pending');
  assert.equal(restartRequests(f.fake.state).length, 0);
});

test('rejects restart requests for units the service does not allow', async (t) => {
  const f = await fixture(t);
  const denied = await f.request('/api/agent/hostops/restart', 'POST', {
    host, unit: 'forge.service', reason: 'deploy',
  }, { token: f.operator });
  assert.equal(denied.status, 403);
  assert.match(denied.data.error, /not allowed to restart/);
  assert.equal(restartRequests(f.fake.state).length, 0);
  assert.equal(f.hostopsPersistence.requestsById.size, 0);

  const allowed = await f.request('/api/agent/hostops/restart', 'POST', {
    host, unit: 'forge-mcp.service', reason: 'deploy',
  }, { token: f.operator });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.request.status, 'pending');
  assert.equal(allowed.data.request.unit, 'forge-mcp.service');
  assert.equal(restartRequests(f.fake.state).length, 0);
});

test('an agent token cannot approve, and AUTH_MODE=off denies approval', async (t) => {
  const secured = await fixture(t);
  await secured.owner();
  const pending = await secured.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: secured.operator });
  assert.equal(pending.status, 200);
  const requestId = pending.data.request.id;
  assert.equal((await secured.request(`/api/hostops/${requestId}/approve`, 'POST', undefined, { token: secured.operator })).status, 401);
  assert.equal(restartRequests(secured.fake.state).length, 0);

  const open = await fixture(t, { auth: false });
  const openPending = await open.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: open.operator });
  assert.equal(openPending.status, 200);
  assert.equal((await open.request(`/api/hostops/${openPending.data.request.id}/approve`, 'POST', undefined, { token: open.operator })).status, 403);
  assert.equal(restartRequests(open.fake.state).length, 0);
});

test('a pending restart stays pending until owner approval, then executes exactly once', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();

  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit, reason: 'deploy' }, { token: f.operator });
  assert.equal(requested.status, 200);
  const request = requested.data.request;
  assert.equal(request.status, 'pending');
  assert.equal(request.action, 'restart');
  assert.equal(request.host, host);
  assert.equal(request.unit, unit);
  assert.equal(request.unitFingerprint, 'fp-1');
  assert.ok(request.approvalId);
  assert.equal(restartRequests(f.fake.state).length, 0);

  const list = await f.request('/api/hostops', 'GET', undefined, { cookie: owner.cookie });
  assert.equal(list.status, 200);
  assert.ok(list.data.requests.some((candidate: { id: string }) => candidate.id === request.id));
  const detail = await f.request(`/api/hostops/${request.id}`, 'GET', undefined, { cookie: owner.cookie });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.request.id, request.id);

  const approved = await f.request(`/api/hostops/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.ok(approved.data.request.consumedAt);
  assert.equal(approved.data.request.decidedByLabel, 'owner');

  const calls = restartRequests(f.fake.state);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body, {
    host, unit, requestId: request.id, approvalId: request.approvalId,
  });

  const duplicate = await f.request(`/api/hostops/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(duplicate.status, 409);
  assert.equal(restartRequests(f.fake.state).length, 1);

  assert.ok(f.hostopsPersistence.auditList.some(record => record.action === 'hostops.restart.request' && record.status === 'pending'));
  assert.ok(f.hostopsPersistence.auditList.some(record => record.action === 'hostops.approve' && record.status === 'succeeded' && record.actorType === 'user'));
  assert.ok(f.secretsPersistence.auditList.some(record => record.action === 'hostops.restart.request'));
});

test('owner rejection closes a pending restart without executing', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;

  const rejected = await f.request(`/api/hostops/${requestId}/reject`, 'POST', { reason: 'not yet' }, { cookie: owner.cookie });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.request.status, 'rejected');
  assert.equal(rejected.data.request.decidedByLabel, 'owner');
  assert.match(rejected.data.request.resultJson, /not yet/);
  assert.equal(restartRequests(f.fake.state).length, 0);
  assert.equal((await f.request(`/api/hostops/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie })).status, 409);
  assert.ok(f.hostopsPersistence.auditList.some(record => record.action === 'hostops.reject' && record.status === 'rejected'));
});

test('a changed unit fingerprint refuses approval until it matches again', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;

  f.fake.state.units.set(`${host}/${unit}`, { fingerprint: 'fp-2' });
  const refused = await f.request(`/api/hostops/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(refused.status, 409);
  assert.equal(f.hostopsPersistence.requestsById.get(requestId)?.status, 'pending');
  assert.equal(f.hostopsPersistence.requestsById.get(requestId)?.consumedAt, null);
  assert.equal(restartRequests(f.fake.state).length, 0);

  f.fake.state.units.set(`${host}/${unit}`, { fingerprint: 'fp-1' });
  const approved = await f.request(`/api/hostops/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.equal(restartRequests(f.fake.state).length, 1);
});

test('derives the fingerprint from the service systemd status shape', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const systemdStatus = {
    host,
    unit,
    status: {
      Id: unit,
      FragmentPath: `/etc/systemd/system/${unit}`,
      Description: 'Forge',
      LoadState: 'loaded',
      UnitFileState: 'enabled',
    },
  };
  f.fake.state.units.set(`${host}/${unit}`, { fingerprint: 'unused', status: systemdStatus });

  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;
  assert.ok(requested.data.request.unitFingerprint);
  assert.notEqual(requested.data.request.unitFingerprint, 'unused');

  systemdStatus.status.FragmentPath = `/etc/systemd/system/changed-${unit}`;
  const refused = await f.request(`/api/hostops/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(refused.status, 409);
  assert.equal(restartRequests(f.fake.state).length, 0);
});

test('the fingerprint ignores volatile active and sub states', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const systemdStatus = {
    host,
    unit,
    status: {
      Id: unit,
      FragmentPath: `/etc/systemd/system/${unit}`,
      LoadState: 'loaded',
      UnitFileState: 'enabled',
      ActiveState: 'active',
      SubState: 'running',
    },
  };
  f.fake.state.units.set(`${host}/${unit}`, { fingerprint: 'unused', status: systemdStatus });

  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(requested.status, 200);
  systemdStatus.status.ActiveState = 'inactive';
  systemdStatus.status.SubState = 'dead';
  const approved = await f.request(`/api/hostops/${requested.data.request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.equal(restartRequests(f.fake.state).length, 1);
});

test('expired pending restarts cannot be approved', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;
  const stored = f.hostopsPersistence.requestsById.get(requestId);
  assert.ok(stored);
  stored.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

  const expired = await f.request(`/api/hostops/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(expired.status, 409);
  assert.equal(f.hostopsPersistence.requestsById.get(requestId)?.status, 'expired');
  assert.equal(f.hostopsPersistence.requestsById.get(requestId)?.consumedAt, null);
  assert.equal(restartRequests(f.fake.state).length, 0);
  assert.ok(f.hostopsPersistence.auditList.some(record => record.action === 'hostops.expire' && record.status === 'expired'));
});

test('pending restarts within 24 hours can still be approved', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;
  const stored = f.hostopsPersistence.requestsById.get(requestId);
  assert.ok(stored);
  stored.createdAt = new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString();

  const approved = await f.request(`/api/hostops/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(f.hostopsPersistence.requestsById.get(requestId)?.status, 'succeeded');
  assert.equal(restartRequests(f.fake.state).length, 1);
});

test('host reads and approvals audit without recording log or secret content', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const secret = 'super-secret-token';
  const password = 'hunter2';
  const inventoryBody = { hosts: [{ host, units: [{ unit, restartAllowed: true }] }] };
  f.fake.state.inventory = inventoryBody;
  f.fake.state.units.set(`${host}/${unit}`, {
    fingerprint: 'fp-1',
    logs: { lines: [`TOKEN=${secret}`, `password=${password}`] },
  });

  const inventory = await f.request('/api/agent/hostops/inventory', 'GET', undefined, { token: f.reader });
  assert.equal(inventory.status, 200);
  assert.deepEqual(inventory.data.inventory, inventoryBody);
  const status = await f.request(`/api/agent/hostops/status?host=${host}&unit=${unit}`, 'GET', undefined, { token: f.reader });
  assert.equal(status.status, 200);
  assert.equal(status.data.status.fingerprint, 'fp-1');
  const logs = await f.request(`/api/agent/hostops/logs?host=${host}&unit=${unit}&lines=50&since=1h`, 'GET', undefined, { token: f.reader });
  assert.equal(logs.status, 200);
  assert.match(JSON.stringify(logs.data.logs), /super-secret-token/);

  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit, reason: 'rotate' }, { token: f.operator });
  assert.equal(requested.status, 200);
  f.fake.state.restartResult = { ok: true, token: secret, logs: password };
  const approved = await f.request(`/api/hostops/${requested.data.request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);

  const actions = f.hostopsPersistence.auditList.map(record => record.action);
  for (const action of ['hostops.inventory', 'hostops.status', 'hostops.logs', 'hostops.restart.request', 'hostops.approve']) {
    assert.ok(actions.includes(action), `missing audit action ${action}`);
  }
  const auditText = JSON.stringify(f.hostopsPersistence.auditList.map(record => ({
    requestJson: record.requestJson,
    resultJson: record.resultJson,
  })));
  assert.ok(!auditText.includes(secret));
  assert.ok(!auditText.includes(password));
  assert.ok(!auditText.includes('TOKEN='));
  assert.ok(!auditText.includes('password='));
});

test('the service client surfaces structured error messages', async () => {
  const client = new HostopsServiceClient({
    baseUrl: 'http://hostops.invalid',
    token: 'token',
    fetch: async () => new Response(JSON.stringify({
      ok: false,
      error: { code: 'unit-not-allowed', message: 'unit is not allowlisted for restart.' },
    }), { status: 400, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(
    client.restart(host, 'forge.service', 'request-1', 'approval-1'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /unit-not-allowed/);
      assert.match(error.message, /unit is not allowlisted for restart/);
      return true;
    },
  );
});

test('the service client redacts and bounds error messages', async () => {
  const secret = 'super-secret-value';
  const client = new HostopsServiceClient({
    baseUrl: 'http://hostops.invalid',
    token: 'token',
    fetch: async () => new Response(JSON.stringify({
      ok: false,
      error: { code: 'internal', message: `token=${secret} ${'x'.repeat(400)}` },
    }), { status: 500, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(
    client.inventory(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes(secret));
      assert.ok(error.message.length < 300);
      return true;
    },
  );
});

test('an exact duplicate restart request reuses the pending request', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(first.status, 200);
  const count = f.hostopsPersistence.requestsById.size;

  const second = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(second.status, 200);
  assert.equal(second.data.request.id, first.data.request.id);
  assert.equal(second.data.request.approvalId, first.data.request.approvalId);
  assert.equal(f.hostopsPersistence.requestsById.size, count);
  assert.equal(f.hostopsPersistence.auditList.filter(record => record.action === 'hostops.restart.request').length, 1);
});

test('a changed unit fingerprint returns 409 instead of creating a duplicate restart request', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(first.status, 200);
  const count = f.hostopsPersistence.requestsById.size;

  f.fake.state.units.set(`${host}/${unit}`, { fingerprint: 'fp-2' });
  const conflict = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(conflict.status, 409);
  assert.match(conflict.data.error, /different fingerprint/);
  assert.match(conflict.data.error, new RegExp(first.data.request.id));
  assert.equal(f.hostopsPersistence.requestsById.size, count);
  assert.equal(f.hostopsPersistence.auditList.filter(record => record.action === 'hostops.restart.request').length, 1);
});

test('an expired pending restart request does not block a new request', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(first.status, 200);
  const stored = f.hostopsPersistence.requestsById.get(first.data.request.id);
  assert.ok(stored);
  stored.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

  const second = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(second.status, 200);
  assert.notEqual(second.data.request.id, first.data.request.id);
  assert.equal(f.hostopsPersistence.requestsById.size, 2);
});

function pendingRequest(id: string): HostRequest {
  return {
    id,
    action: 'restart',
    host,
    unit,
    reason: '',
    status: 'pending',
    requestedByType: 'token',
    requestedById: 'token-1',
    requestedByLabel: 'operator',
    approvalId: 'approval-1',
    unitFingerprint: 'fp-1',
    resultJson: null,
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    decidedAt: null,
    decidedByLabel: null,
    consumedAt: null,
  };
}

test('host persistence records list and get audit entries for seeded requests', async (t) => {
  const id = '00000000-0000-4000-8000-000000000001';
  const f = await fixture(t, {
    seed: persistence => persistence.requestsById.set(id, pendingRequest(id)),
  });
  const owner = await f.owner();
  assert.equal((await f.request('/api/hostops', 'GET', undefined, { cookie: owner.cookie })).status, 200);
  assert.equal((await f.request(`/api/hostops/${id}`, 'GET', undefined, { cookie: owner.cookie })).status, 200);
  assert.ok(f.hostopsPersistence.auditList.some(record => record.action === 'hostops.list'));
  assert.ok(f.hostopsPersistence.auditList.some(record => record.action === 'hostops.get' && record.requestId === id));
});

test('agent-host inventory and approval restart use the host-generic flow', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const agentHost = 'agent-host';
  const agentUnit = 'agent-host.service';
  f.fake.state.inventory = {
    hosts: [
      { host, units: [{ unit, restartAllowed: true }] },
      {
        host: agentHost,
        units: [
          { unit: agentUnit, restartAllowed: true },
          { unit: 'docker.service', restartAllowed: false },
        ],
      },
    ],
  };
  f.fake.state.units.set(`${agentHost}/${agentUnit}`, { fingerprint: 'fp-agent' });

  const inventory = await f.request('/api/agent/hostops/inventory', 'GET', undefined, { token: f.reader });
  assert.equal(inventory.status, 200);
  assert.ok((inventory.data.inventory.hosts as Array<{ host: string }>).some(entry => entry.host === agentHost));

  const denied = await f.request('/api/agent/hostops/restart', 'POST', {
    host: agentHost, unit: 'docker.service', reason: 'not allowed',
  }, { token: f.operator });
  assert.equal(denied.status, 403);
  assert.match(denied.data.error, /not allowed to restart/);

  const requested = await f.request('/api/agent/hostops/restart', 'POST', {
    host: agentHost, unit: agentUnit, reason: 'agent update',
  }, { token: f.operator });
  assert.equal(requested.status, 200);
  const request = requested.data.request;
  assert.equal(request.status, 'pending');
  assert.equal(request.host, agentHost);
  assert.equal(request.unit, agentUnit);
  assert.equal(request.unitFingerprint, 'fp-agent');

  const approved = await f.request(`/api/hostops/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');

  const calls = f.fake.state.calls.filter(call => call.method === 'POST' && call.path === '/restart');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body, {
    host: agentHost,
    unit: agentUnit,
    requestId: request.id,
    approvalId: request.approvalId,
  });
});

test('owner human routes expose inventory, status, and logs', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  f.fake.state.inventory = { hosts: [{ host, units: [unit] }] };
  f.fake.state.units.set(`${host}/${unit}`, {
    fingerprint: 'fp-1',
    logs: { text: 'line one\nline two' },
  });

  const inventory = await f.request('/api/hostops/inventory', 'GET', undefined, { cookie: owner.cookie });
  assert.equal(inventory.status, 200);
  assert.deepEqual(inventory.data.inventory, { hosts: [{ host, units: [unit] }] });
  const status = await f.request(`/api/hostops/status?host=${host}&unit=${unit}`, 'GET', undefined, { cookie: owner.cookie });
  assert.equal(status.status, 200);
  assert.equal(status.data.status.fingerprint, 'fp-1');
  const logs = await f.request(`/api/hostops/logs?host=${host}&unit=${unit}`, 'GET', undefined, { cookie: owner.cookie });
  assert.equal(logs.status, 200);
  assert.match(JSON.stringify(logs.data.logs), /line one/);
  assert.ok(f.hostopsPersistence.auditList.some(record => record.action === 'hostops.inventory' && record.actorType === 'user'));
});

test('autonomy mode keeps restarts on the owner path and records policy audit fields', async (t) => {
  const f = await fixture(t, {
    env: { AUTONOMY_MODE: 'on', AUTONOMY_HOST_RESTART: 'on' },
  });
  const requested = await f.request('/api/agent/hostops/restart', 'POST', {
    host, unit, reason: 'owner restart',
  }, { token: f.operator });
  assert.equal(requested.status, 200);
  const request = requested.data.request;
  assert.equal(request.status, 'pending');
  assert.equal(restartRequests(f.fake.state).length, 0);

  const audit = f.hostopsPersistence.auditList.find(record => record.action === 'hostops.restart.request');
  assert.ok(audit);
  assert.equal(audit.riskClass, 'R1');
  assert.equal(audit.decision, 'owner');
  assert.match(audit.policyReason ?? '', /never auto-restartable/);
  assert.equal(audit.fingerprint, 'fp-1');
});

test('a disabled host restart flag keeps the owner path', async (t) => {
  const f = await fixture(t, {
    env: { AUTONOMY_MODE: 'on', AUTONOMY_HOST_RESTART: 'off' },
  });
  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(requested.status, 200);
  assert.equal(requested.data.request.status, 'pending');
  assert.equal(restartRequests(f.fake.state).length, 0);
  const audit = f.hostopsPersistence.auditList.find(record => record.action === 'hostops.restart.request');
  assert.ok(audit);
  assert.equal(audit.decision, 'owner');
});

test('no restart units are auto-eligible', () => {
  assert.equal(autoRestartUnits.size, 0);
});

test('never auto-restarts prod and protected units even when the flag is on', async (t) => {
  for (const protectedUnit of neverAutoRestartUnits) {
    const f = await fixture(t, {
      env: { AUTONOMY_MODE: 'on', AUTONOMY_HOST_RESTART: 'on' },
    });
    f.fake.state.inventory = {
      hosts: [{ host, units: [{ unit: protectedUnit, restartAllowed: true }] }],
    };
    f.fake.state.units.set(`${host}/${protectedUnit}`, { fingerprint: `fp-${protectedUnit}` });

    const requested = await f.request('/api/agent/hostops/restart', 'POST', {
      host, unit: protectedUnit, reason: 'must stay gated',
    }, { token: f.operator });
    assert.equal(requested.status, 200, protectedUnit);
    assert.equal(requested.data.request.status, 'pending', protectedUnit);
    assert.equal(restartRequests(f.fake.state).length, 0, protectedUnit);
    const audit = f.hostopsPersistence.auditList.find(record => record.action === 'hostops.restart.request');
    assert.ok(audit);
    assert.equal(audit.decision, 'owner', protectedUnit);
    assert.match(audit.policyReason ?? '', /never auto-restartable/);
  }
});


test('autonomy decision log never records restart result secrets', async (t) => {
  const f = await fixture(t, {
    env: { AUTONOMY_MODE: 'on', AUTONOMY_HOST_RESTART: 'on' },
  });
  const owner = await f.owner();
  const token = 'super-secret-token';
  const password = 'hunter2-password';
  f.fake.state.restartResult = { ok: true, token, logs: `password=${password}` };

  const requested = await f.request('/api/agent/hostops/restart', 'POST', {
    host, unit, reason: 'log hygiene',
  }, { token: f.operator });
  assert.equal(requested.status, 200);
  assert.equal(requested.data.request.status, 'pending');
  const approved = await f.request(`/api/hostops/${requested.data.request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);

  const text = await readFile(f.autonomyAuditLogPath, 'utf8');
  assert.match(text, /"phase":"result"/);
  assert.ok(!text.includes(token));
  assert.ok(!text.includes(password));
  assert.ok(!text.includes('password='));
});

test('agent host approve and reject require host:operate', async (t) => {
  const f = await fixture(t);
  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;

  assert.equal((await f.request(`/api/agent/hostops/${requestId}/approve`, 'POST', undefined, { token: f.reader })).status, 403);
  assert.equal((await f.request(`/api/agent/hostops/${requestId}/reject`, 'POST', undefined, { token: f.reader })).status, 403);
  assert.equal((await f.request(`/api/agent/hostops/${requestId}/approve`, 'POST', undefined, { token: f.other })).status, 403);
  assert.equal(restartRequests(f.fake.state).length, 0);
  assert.equal(f.hostopsPersistence.requestsById.get(requestId)?.status, 'pending');

  const approved = await f.request(`/api/agent/hostops/${requestId}/approve`, 'POST', undefined, { token: f.operator });
  assert.equal(approved.status, 200);
  assert.equal(restartRequests(f.fake.state).length, 1);
});

test('agent token approve triggers the restart and records token audit', async (t) => {
  const f = await fixture(t);
  const requested = await f.request('/api/agent/hostops/restart', 'POST', { host, unit, reason: 'deploy' }, { token: f.operator });
  assert.equal(requested.status, 200);
  const request = requested.data.request;
  assert.equal(request.status, 'pending');

  const approved = await f.request(`/api/agent/hostops/${request.id}/approve`, 'POST', undefined, { token: f.operator });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.ok(approved.data.request.consumedAt);
  assert.equal(approved.data.request.decidedByLabel, 'operator');

  const calls = restartRequests(f.fake.state);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body, {
    host, unit, requestId: request.id, approvalId: request.approvalId,
  });
  assert.ok(f.hostopsPersistence.auditList.some(record =>
    record.action === 'hostops.approve' && record.status === 'succeeded'
      && record.actorType === 'token' && record.actorLabel === 'operator'));
  assert.ok(f.secretsPersistence.auditList.some(record => record.action === 'hostops.approve'));
});

test('agent token reject declines a pending host request with reason and accepts an empty body', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/hostops/restart', 'POST', { host, unit }, { token: f.operator });
  assert.equal(first.status, 200);
  const requestId = first.data.request.id;

  const rejected = await f.request(`/api/agent/hostops/${requestId}/reject`, 'POST', { reason: 'not yet' }, { token: f.operator });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.request.status, 'rejected');
  assert.equal(rejected.data.request.decidedByLabel, 'operator');
  assert.match(rejected.data.request.resultJson, /not yet/);
  assert.equal(restartRequests(f.fake.state).length, 0);
  assert.equal((await f.request(`/api/agent/hostops/${requestId}/approve`, 'POST', undefined, { token: f.operator })).status, 409);
  assert.equal((await f.request(`/api/agent/hostops/${requestId}/reject`, 'POST', undefined, { token: f.operator })).status, 409);
  assert.ok(f.hostopsPersistence.auditList.some(record =>
    record.action === 'hostops.reject' && record.status === 'rejected'
      && record.actorType === 'token' && record.actorLabel === 'operator'));

  const second = await f.request('/api/agent/hostops/restart', 'POST', { host, unit, reason: 'second' }, { token: f.operator });
  assert.equal(second.status, 200);
  const empty = await f.request(`/api/agent/hostops/${second.data.request.id}/reject`, 'POST', undefined, { token: f.operator });
  assert.equal(empty.status, 200);
  assert.equal(empty.data.request.status, 'rejected');
});

test('agent host approve and reject return 404 for an unknown request id', async (t) => {
  const f = await fixture(t);
  const unknown = '00000000-0000-4000-8000-000000000099';
  assert.equal((await f.request(`/api/agent/hostops/${unknown}/approve`, 'POST', undefined, { token: f.operator })).status, 404);
  assert.equal((await f.request(`/api/agent/hostops/${unknown}/reject`, 'POST', undefined, { token: f.operator })).status, 404);
});
