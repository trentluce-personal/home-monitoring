import { test, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { SecretsService } from '../src/secrets.ts';
import {
  close,
  fakeBrowserService,
  fakeReleaseService,
  listen,
  MemoryAuth,
  MemoryBrowserProd,
  MemorySecrets,
} from './helpers.ts';
import type { FakeBrowserState, FakeReleaseState } from './helpers.ts';
import { assert } from './expected-v3.ts';

async function fixture(
  t: TestContext,
  options: {
    auth?: boolean;
    seed?: (persistence: MemoryBrowserProd, browser: FakeBrowserState, release: FakeReleaseState) => void;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-browser-prod-'));
  const backlog = openStore(join(directory, 'backlog.sqlite'));
  const secretsPersistence = new MemorySecrets();
  const secrets = new SecretsService(secretsPersistence, { keyPath: join(directory, 'secrets.key') });
  const prod = (await secrets.createToken({ name: 'prod', scopes: ['browser:prod'] })).token;
  const use = (await secrets.createToken({ name: 'use', scopes: ['browser:use'] })).token;
  const reader = (await secrets.createToken({ name: 'reader', scopes: ['read:browser'] })).token;
  const other = (await secrets.createToken({ name: 'other', scopes: ['read:backlog'] })).token;
  const defaultToken = await secrets.createToken({ name: 'default' });
  const browserProdPersistence = new MemoryBrowserProd();
  const fakeBrowser = fakeBrowserService('browser-token');
  const fakeRelease = fakeReleaseService('release-token');
  fakeRelease.state.status = {
    prod: {
      revision: 'prod-rev-1',
      currentUi: 'artifact-prod-1',
      status: { ok: true, store: 'neo4j', graph: 'connected' },
    },
  };
  options.seed?.(browserProdPersistence, fakeBrowser.state, fakeRelease.state);
  const browserBase = `http://127.0.0.1:${await listen(fakeBrowser.server)}`;
  const releaseBase = `http://127.0.0.1:${await listen(fakeRelease.server)}`;
  const authPersistence = options.auth === false ? undefined : new MemoryAuth();
  const env: NodeJS.ProcessEnv = {
    BROWSER_SERVICE_URL: browserBase,
    BROWSER_SERVICE_TOKEN: 'browser-token',
    RELEASE_SERVICE_URL: releaseBase,
    RELEASE_SERVICE_TOKEN: 'release-token',
    ...(options.auth === false ? { AUTH_MODE: 'off' } : {}),
  };
  const server = createApp({
    dbPath: join(directory, 'internal.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: { ...backlog, secrets: secretsPersistence, browserProd: browserProdPersistence },
    authStore: authPersistence,
    env,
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
    close(fakeBrowser.server);
    close(fakeRelease.server);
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
    fakeBrowser,
    fakeRelease,
    browserProdPersistence,
    secretsPersistence,
    prod,
    use,
    reader,
    other,
    defaultToken,
  };
}

function openCalls(state: FakeBrowserState) {
  return state.calls.filter(call => call.method === 'POST' && call.path === '/open');
}

test('browser:prod is opt-in, gates agent routes, and satisfies read:browser only', async (t) => {
  const f = await fixture(t);
  assert.ok(!f.defaultToken.scopes.includes('browser:prod'));
  assert.ok(f.defaultToken.scopes.includes('read:browser'));
  assert.ok(f.defaultToken.scopes.includes('browser:use'));

  assert.equal((await f.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: f.other })).status, 403);
  assert.equal((await f.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: f.reader })).status, 403);
  assert.equal((await f.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: f.use })).status, 403);
  assert.equal((await f.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: f.defaultToken.token })).status, 403);

  const requested = await f.request('/api/agent/browser/prod/open', 'POST', {
    path: '/releases',
    viewport: 'mobile',
    colorScheme: 'dark',
    reason: 'verify the release',
  }, { token: f.prod });
  assert.equal(requested.status, 200);
  const request = requested.data.request;
  assert.equal(request.status, 'pending');
  assert.equal(request.action, 'open');
  assert.equal(request.target, 'prod');
  assert.equal(request.path, '/releases');
  assert.equal(request.viewport, 'mobile');
  assert.equal(request.colorScheme, 'dark');
  assert.equal(request.reason, 'verify the release');
  assert.ok(request.approvalId);
  assert.equal(request.prodRevision, 'revision=prod-rev-1 artifact=artifact-prod-1 ok=true store=neo4j graph=connected');
  assert.equal(openCalls(f.fakeBrowser.state).length, 0);

  assert.equal((await f.request('/api/agent/browser/prod', 'GET', undefined, { token: f.prod })).status, 200);
  assert.equal((await f.request(`/api/agent/browser/prod/${request.id}`, 'GET', undefined, { token: f.prod })).status, 200);
  assert.equal((await f.request('/api/agent/browser/prod', 'GET', undefined, { token: f.reader })).status, 403);
  assert.equal((await f.request('/api/agent/browser/prod', 'GET', undefined, { token: f.use })).status, 403);

  assert.equal((await f.request('/api/agent/browser/screenshot', 'POST', { sessionId: 'session-1' }, { token: f.prod })).status, 200);
  assert.equal((await f.request('/api/agent/browser/text', 'POST', { sessionId: 'session-1' }, { token: f.prod })).status, 200);
  assert.equal((await f.request('/api/agent/browser/close', 'POST', { sessionId: 'session-1' }, { token: f.prod })).status, 200);
  assert.equal((await f.request('/api/agent/browser/click', 'POST', { sessionId: 'session-1', selector: '#go' }, { token: f.prod })).status, 403);
  assert.equal((await f.request('/api/agent/browser/fill', 'POST', { sessionId: 'session-1', selector: '#name', value: 'demo' }, { token: f.prod })).status, 403);
});

test('rejects prod browser paths with query strings or fragments', async (t) => {
  const f = await fixture(t);
  for (const path of ['/releases?token=secret', '/releases#fragment']) {
    const response = await f.request('/api/agent/browser/prod/open', 'POST', { path }, { token: f.prod });
    assert.equal(response.status, 400, path);
    assert.match(response.data.error, /query string or fragment/, path);
  }
  assert.equal(openCalls(f.fakeBrowser.state).length, 0);
  assert.equal(f.browserProdPersistence.requestsById.size, 0);
});

test('a pending prod open request stays pending until owner approval, then opens exactly once', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();

  const requested = await f.request('/api/agent/browser/prod/open', 'POST', {
    path: '/releases',
    viewport: 'mobile',
    colorScheme: 'dark',
    reason: 'verify the release',
  }, { token: f.prod });
  assert.equal(requested.status, 200);
  const request = requested.data.request;
  assert.equal(openCalls(f.fakeBrowser.state).length, 0);

  const list = await f.request('/api/browser-prod', 'GET', undefined, { cookie: owner.cookie });
  assert.equal(list.status, 200);
  assert.ok(list.data.requests.some((candidate: { id: string }) => candidate.id === request.id));
  const detail = await f.request(`/api/browser-prod/${request.id}`, 'GET', undefined, { cookie: owner.cookie });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.request.id, request.id);

  const approved = await f.request(`/api/browser-prod/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.equal(approved.data.request.sessionId, 'session-1');
  assert.ok(approved.data.request.consumedAt);
  assert.equal(approved.data.request.decidedByLabel, 'owner');

  const calls = openCalls(f.fakeBrowser.state);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body, {
    target: 'prod',
    path: '/releases',
    viewport: 'mobile',
    colorScheme: 'dark',
  });

  const duplicate = await f.request(`/api/browser-prod/${request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(duplicate.status, 409);
  assert.equal(openCalls(f.fakeBrowser.state).length, 1);

  assert.ok(f.browserProdPersistence.auditList.some(record => record.action === 'browser.prod.request' && record.status === 'pending'));
  assert.ok(f.browserProdPersistence.auditList.some(record => record.action === 'browser.prod.approve' && record.status === 'succeeded' && record.actorType === 'user'));
  assert.ok(f.secretsPersistence.auditList.some(record => record.action === 'browser.prod.request'));
});

test('owner rejection closes a pending prod browser request without opening', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const requested = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/releases' }, { token: f.prod });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;

  const rejected = await f.request(`/api/browser-prod/${requestId}/reject`, 'POST', { reason: 'not yet' }, { cookie: owner.cookie });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.request.status, 'rejected');
  assert.equal(rejected.data.request.decidedByLabel, 'owner');
  assert.match(rejected.data.request.resultJson, /not yet/);
  assert.equal(openCalls(f.fakeBrowser.state).length, 0);
  assert.equal((await f.request(`/api/browser-prod/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie })).status, 409);
  assert.ok(f.browserProdPersistence.auditList.some(record => record.action === 'browser.prod.reject' && record.status === 'rejected'));
});

test('an agent token or non-owner cannot approve, and AUTH_MODE=off denies approval', async (t) => {
  const secured = await fixture(t);
  const owner = await secured.owner();
  const requested = await secured.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: secured.prod });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;
  assert.equal((await secured.request(`/api/browser-prod/${requestId}/approve`, 'POST', undefined, { token: secured.prod })).status, 401);

  const viewer = await secured.request('/api/admin/users', 'POST', {
    username: 'viewer',
    password: 'viewer-password-1',
    role: 'viewer',
  }, { cookie: owner.cookie });
  assert.equal(viewer.status, 201);
  const login = await secured.request('/api/auth/login', 'POST', { username: 'viewer', password: 'viewer-password-1' });
  assert.equal(login.status, 200);
  const changed = await secured.request('/api/auth/password', 'POST', {
    currentPassword: 'viewer-password-1',
    newPassword: 'viewer-password-2',
  }, { cookie: login.cookie });
  assert.equal(changed.status, 200);
  assert.equal((await secured.request(`/api/browser-prod/${requestId}/approve`, 'POST', undefined, { cookie: changed.cookie })).status, 403);
  assert.equal(openCalls(secured.fakeBrowser.state).length, 0);

  const open = await fixture(t, { auth: false });
  const openPending = await open.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: open.prod });
  assert.equal(openPending.status, 200);
  assert.equal((await open.request(`/api/browser-prod/${openPending.data.request.id}/approve`, 'POST', undefined, { token: open.prod })).status, 403);
  assert.equal(openCalls(open.fakeBrowser.state).length, 0);
});

test('expired prod browser requests cannot be approved', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const requested = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: f.prod });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;
  const stored = f.browserProdPersistence.requestsById.get(requestId);
  assert.ok(stored);
  stored.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

  const expired = await f.request(`/api/browser-prod/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(expired.status, 409);
  assert.equal(f.browserProdPersistence.requestsById.get(requestId)?.status, 'expired');
  assert.equal(f.browserProdPersistence.requestsById.get(requestId)?.consumedAt, null);
  assert.equal(openCalls(f.fakeBrowser.state).length, 0);
  assert.ok(f.browserProdPersistence.auditList.some(record => record.action === 'browser.prod.expire' && record.status === 'expired'));
});

test('an exact duplicate prod open request reuses the pending request', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/browser/prod/open', 'POST', {
    path: '/releases',
    viewport: 'mobile',
    colorScheme: 'dark',
  }, { token: f.prod });
  assert.equal(first.status, 200);
  const count = f.browserProdPersistence.requestsById.size;

  const second = await f.request('/api/agent/browser/prod/open', 'POST', {
    path: '/releases',
    viewport: 'mobile',
    colorScheme: 'dark',
  }, { token: f.prod });
  assert.equal(second.status, 200);
  assert.equal(second.data.request.id, first.data.request.id);
  assert.equal(second.data.request.approvalId, first.data.request.approvalId);
  assert.equal(f.browserProdPersistence.requestsById.size, count);
  assert.equal(f.browserProdPersistence.auditList.filter(record => record.action === 'browser.prod.request').length, 1);
});

test('a changed prod revision returns 409 instead of creating a duplicate open request', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/releases' }, { token: f.prod });
  assert.equal(first.status, 200);
  const count = f.browserProdPersistence.requestsById.size;

  f.fakeRelease.state.status = {
    prod: {
      revision: 'prod-rev-2',
      currentUi: 'artifact-prod-2',
      status: { ok: true, store: 'neo4j', graph: 'connected' },
    },
  };
  const conflict = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/releases' }, { token: f.prod });
  assert.equal(conflict.status, 409);
  assert.match(conflict.data.error, /different revision/);
  assert.match(conflict.data.error, new RegExp(first.data.request.id));
  assert.equal(f.browserProdPersistence.requestsById.size, count);
  assert.equal(f.browserProdPersistence.auditList.filter(record => record.action === 'browser.prod.request').length, 1);
});

test('an expired pending prod open request does not block a new request', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: f.prod });
  assert.equal(first.status, 200);
  const stored = f.browserProdPersistence.requestsById.get(first.data.request.id);
  assert.ok(stored);
  stored.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

  const second = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: f.prod });
  assert.equal(second.status, 200);
  assert.notEqual(second.data.request.id, first.data.request.id);
  assert.equal(f.browserProdPersistence.requestsById.size, 2);
});

test('a changed prod revision refuses approval until it matches again', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const requested = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: f.prod });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;

  f.fakeRelease.state.status = {
    prod: {
      revision: 'prod-rev-2',
      currentUi: 'artifact-prod-2',
      status: { ok: true, store: 'neo4j', graph: 'connected' },
    },
  };
  const refused = await f.request(`/api/browser-prod/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(refused.status, 409);
  assert.equal(f.browserProdPersistence.requestsById.get(requestId)?.status, 'pending');
  assert.equal(f.browserProdPersistence.requestsById.get(requestId)?.consumedAt, null);
  assert.equal(openCalls(f.fakeBrowser.state).length, 0);

  f.fakeRelease.state.status = {
    prod: {
      revision: 'prod-rev-1',
      currentUi: 'artifact-prod-1',
      status: { ok: true, store: 'neo4j', graph: 'connected' },
    },
  };
  const approved = await f.request(`/api/browser-prod/${requestId}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.equal(openCalls(f.fakeBrowser.state).length, 1);
});

test('prod browser audits do not store secrets', async (t) => {
  const f = await fixture(t);
  const owner = await f.owner();
  const secret = 'super-secret-token';
  const password = 'hunter2';
  f.fakeBrowser.state.responses.open = {
    session: { id: 'session-1', target: 'prod' },
    token: secret,
    nested: { password },
  };

  const requested = await f.request('/api/agent/browser/prod/open', 'POST', {
    path: '/releases',
    reason: 'verify',
  }, { token: f.prod });
  assert.equal(requested.status, 200);
  assert.equal((await f.request('/api/browser-prod', 'GET', undefined, { cookie: owner.cookie })).status, 200);
  assert.equal((await f.request(`/api/browser-prod/${requested.data.request.id}`, 'GET', undefined, { cookie: owner.cookie })).status, 200);
  const approved = await f.request(`/api/browser-prod/${requested.data.request.id}/approve`, 'POST', undefined, { cookie: owner.cookie });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.sessionId, 'session-1');

  const actions = f.browserProdPersistence.auditList.map(record => record.action);
  for (const action of ['browser.prod.request', 'browser.prod.list', 'browser.prod.get', 'browser.prod.approve']) {
    assert.ok(actions.includes(action), `missing audit action ${action}`);
  }
  const auditText = JSON.stringify(f.browserProdPersistence.auditList.map(record => ({
    requestJson: record.requestJson,
    resultJson: record.resultJson,
  })));
  assert.ok(!auditText.includes(secret));
  assert.ok(!auditText.includes(password));
});

test('agent prod browser approve and reject require browser:prod', async (t) => {
  const f = await fixture(t);
  const requested = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/' }, { token: f.prod });
  assert.equal(requested.status, 200);
  const requestId = requested.data.request.id;

  assert.equal((await f.request(`/api/agent/browser/prod/${requestId}/approve`, 'POST', undefined, { token: f.reader })).status, 403);
  assert.equal((await f.request(`/api/agent/browser/prod/${requestId}/reject`, 'POST', undefined, { token: f.reader })).status, 403);
  assert.equal((await f.request(`/api/agent/browser/prod/${requestId}/approve`, 'POST', undefined, { token: f.use })).status, 403);
  assert.equal((await f.request(`/api/agent/browser/prod/${requestId}/approve`, 'POST', undefined, { token: f.other })).status, 403);
  assert.equal(openCalls(f.fakeBrowser.state).length, 0);
  assert.equal(f.browserProdPersistence.requestsById.get(requestId)?.status, 'pending');

  const approved = await f.request(`/api/agent/browser/prod/${requestId}/approve`, 'POST', undefined, { token: f.prod });
  assert.equal(approved.status, 200);
  assert.equal(openCalls(f.fakeBrowser.state).length, 1);
});

test('agent token approve executes the prod open and records token audit', async (t) => {
  const f = await fixture(t);
  const requested = await f.request('/api/agent/browser/prod/open', 'POST', {
    path: '/releases',
    viewport: 'mobile',
    colorScheme: 'dark',
    reason: 'verify the release',
  }, { token: f.prod });
  assert.equal(requested.status, 200);
  const request = requested.data.request;
  assert.equal(request.status, 'pending');

  const approved = await f.request(`/api/agent/browser/prod/${request.id}/approve`, 'POST', undefined, { token: f.prod });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'succeeded');
  assert.equal(approved.data.request.sessionId, 'session-1');
  assert.ok(approved.data.request.consumedAt);
  assert.equal(approved.data.request.decidedByLabel, 'prod');

  const calls = openCalls(f.fakeBrowser.state);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body, {
    target: 'prod',
    path: '/releases',
    viewport: 'mobile',
    colorScheme: 'dark',
  });
  assert.ok(f.browserProdPersistence.auditList.some(record =>
    record.action === 'browser.prod.approve' && record.status === 'succeeded'
      && record.actorType === 'token' && record.actorLabel === 'prod'));
  assert.ok(f.secretsPersistence.auditList.some(record => record.action === 'browser.prod.approve'));
});

test('agent token reject declines a pending prod browser request with reason and accepts an empty body', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/releases' }, { token: f.prod });
  assert.equal(first.status, 200);
  const requestId = first.data.request.id;

  const rejected = await f.request(`/api/agent/browser/prod/${requestId}/reject`, 'POST', { reason: 'not yet' }, { token: f.prod });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.request.status, 'rejected');
  assert.equal(rejected.data.request.decidedByLabel, 'prod');
  assert.match(rejected.data.request.resultJson, /not yet/);
  assert.equal(openCalls(f.fakeBrowser.state).length, 0);
  assert.equal((await f.request(`/api/agent/browser/prod/${requestId}/approve`, 'POST', undefined, { token: f.prod })).status, 409);
  assert.equal((await f.request(`/api/agent/browser/prod/${requestId}/reject`, 'POST', undefined, { token: f.prod })).status, 409);
  assert.ok(f.browserProdPersistence.auditList.some(record =>
    record.action === 'browser.prod.reject' && record.status === 'rejected'
      && record.actorType === 'token' && record.actorLabel === 'prod'));

  const second = await f.request('/api/agent/browser/prod/open', 'POST', { path: '/releases' }, { token: f.prod });
  assert.equal(second.status, 200);
  assert.notEqual(second.data.request.id, requestId);
  const empty = await f.request(`/api/agent/browser/prod/${second.data.request.id}/reject`, 'POST', undefined, { token: f.prod });
  assert.equal(empty.status, 200);
  assert.equal(empty.data.request.status, 'rejected');
});

test('agent prod browser approve and reject return 404 for an unknown request id', async (t) => {
  const f = await fixture(t);
  const unknown = '00000000-0000-4000-8000-000000000099';
  assert.equal((await f.request(`/api/agent/browser/prod/${unknown}/approve`, 'POST', undefined, { token: f.prod })).status, 404);
  assert.equal((await f.request(`/api/agent/browser/prod/${unknown}/reject`, 'POST', undefined, { token: f.prod })).status, 404);
});
