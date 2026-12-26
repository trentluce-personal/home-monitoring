import { test, type TestContext } from 'node:test';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { SecretsService } from '../src/secrets.ts';
import { BrowserServiceClient } from '../src/browser-service.ts';
import { HttpError } from '../src/validation.ts';
import { close, listen, MemoryAuth, MemorySecrets } from './helpers.ts';
import { assert } from './expected-v3.ts';

const page = { url: 'http://127.0.0.1:3101/', title: 'Forge' };

interface FakeBrowserCall {
  method: string;
  path: string;
  body: unknown;
}

interface FakeBrowserError {
  status: number;
  body: unknown;
}

interface FakeBrowserState {
  calls: FakeBrowserCall[];
  sessions: unknown[];
  responses: Record<string, unknown>;
  error: FakeBrowserError | null;
}

function fakeBrowserService(token: string): { server: Server; state: FakeBrowserState } {
  const state: FakeBrowserState = {
    calls: [],
    sessions: [{
      id: 'session-1',
      target: 'prod',
      path: '/',
      url: page.url,
      title: page.title,
      viewport: 'desktop',
      colorScheme: 'light',
      actions: 0,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      expiresAt: new Date().toISOString(),
    }],
    responses: {
      open: {
        session: {
          id: 'session-1',
          target: 'prod',
          path: '/',
          url: page.url,
          title: page.title,
          viewport: 'desktop',
          colorScheme: 'light',
        },
      },
      screenshot: {
        screenshot: {
          mimeType: 'image/png',
          data: 'c2NyZWVuc2hvdA==',
          width: 1440,
          height: 900,
          bytes: 12,
          sha256: 'abc123',
        },
        page,
      },
      click: { sessionId: 'session-1', selector: '#go', action: 'click', page },
      fill: { sessionId: 'session-1', selector: '#name', action: 'fill', valueLength: 4, page },
      text: { sessionId: 'session-1', selector: null, text: 'Example Domain', page },
      close: { ok: true, sessionId: 'session-1' },
    },
    error: null,
  };
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401);
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown = null;
    if (raw) {
      try { body = JSON.parse(raw); }
      catch { body = raw; }
    }
    state.calls.push({ method: request.method ?? '', path: url.pathname, body });
    response.setHeader('Content-Type', 'application/json');
    if (state.error) {
      response.writeHead(state.error.status);
      response.end(JSON.stringify(state.error.body));
      return;
    }
    if (url.pathname === '/sessions' && request.method === 'GET') {
      response.end(JSON.stringify({ sessions: state.sessions }));
      return;
    }
    const key = url.pathname.slice(1);
    if (request.method === 'POST' && state.responses[key] !== undefined) {
      response.end(JSON.stringify(state.responses[key]));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ ok: false, error: { code: 'not-found', message: 'Not found.' } }));
  });
  return { server, state };
}

async function fixture(t: TestContext, options: { configured?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-browser-'));
  const backlog = openStore(join(directory, 'backlog.sqlite'));
  const secretsPersistence = new MemorySecrets();
  const secrets = new SecretsService(secretsPersistence, { keyPath: join(directory, 'secrets.key') });
  const reader = (await secrets.createToken({ name: 'reader', scopes: ['read:browser'] })).token;
  const operator = (await secrets.createToken({ name: 'operator', scopes: ['browser:use'] })).token;
  const other = (await secrets.createToken({ name: 'other', scopes: ['read:backlog'] })).token;
  const defaultToken = await secrets.createToken({ name: 'default' });
  const fake = fakeBrowserService('browser-token');
  const browserBase = `http://127.0.0.1:${await listen(fake.server)}`;
  const env: NodeJS.ProcessEnv = options.configured === false
    ? {}
    : { BROWSER_SERVICE_URL: browserBase, BROWSER_SERVICE_TOKEN: 'browser-token' };
  const server = createApp({
    dbPath: join(directory, 'internal.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: { ...backlog, secrets: secretsPersistence },
    authStore: new MemoryAuth(),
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
    close(fake.server);
    await rm(directory, { recursive: true, force: true });
  });
  async function request(path: string, method = 'GET', body?: unknown, token?: string) {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = response.status === 204 ? undefined : await response.json();
    return { status: response.status, data };
  }
  return { request, fake, secretsPersistence, reader, operator, other, defaultToken };
}

test('browser scopes gate agent routes and default tokens include read/use but not prod', async (t) => {
  const f = await fixture(t);
  assert.ok(f.defaultToken.scopes.includes('read:browser'));
  assert.ok(f.defaultToken.scopes.includes('browser:use'));
  assert.ok(!f.defaultToken.scopes.includes('browser:prod'));

  assert.equal((await f.request('/api/agent/browser/open', 'POST', { target: 'prod' }, f.other)).status, 403);
  assert.equal((await f.request('/api/agent/browser/open', 'POST', { target: 'prod' }, f.reader)).status, 200);
  assert.equal((await f.request('/api/agent/browser/screenshot', 'POST', { sessionId: 'session-1' }, f.reader)).status, 200);
  assert.equal((await f.request('/api/agent/browser/text', 'POST', { sessionId: 'session-1' }, f.reader)).status, 200);
  assert.equal((await f.request('/api/agent/browser/close', 'POST', { sessionId: 'session-1' }, f.reader)).status, 200);
  assert.equal((await f.request('/api/agent/browser/sessions', 'GET', undefined, f.reader)).status, 200);
  assert.equal((await f.request('/api/agent/browser/click', 'POST', { sessionId: 'session-1', selector: '#go' }, f.reader)).status, 403);
  assert.equal((await f.request('/api/agent/browser/fill', 'POST', { sessionId: 'session-1', selector: '#name', value: 'demo' }, f.reader)).status, 403);

  assert.equal((await f.request('/api/agent/browser/open', 'POST', { target: 'prod' }, f.operator)).status, 200);
  assert.equal((await f.request('/api/agent/browser/click', 'POST', { sessionId: 'session-1', selector: '#go' }, f.operator)).status, 200);
  assert.equal((await f.request('/api/agent/browser/fill', 'POST', { sessionId: 'session-1', selector: '#name', value: 'demo' }, f.operator)).status, 200);

  assert.equal((await f.request('/api/agent/browser/open', 'POST', { target: 'prod' }, f.defaultToken.token)).status, 200);
  assert.equal((await f.request('/api/agent/browser/click', 'POST', { sessionId: 'session-1', selector: '#go' }, f.defaultToken.token)).status, 200);
});

test('browser_open accepts only the prod target', async (t) => {
  const f = await fixture(t);
  const before = f.fake.state.calls.length;
  const result = await f.request('/api/agent/browser/open', 'POST', { target: 'prod' }, f.reader);
  assert.equal(result.status, 200);
  assert.equal(f.fake.state.calls.length, before + 1);
  const invalid = await f.request('/api/agent/browser/open', 'POST', { target: 'unknown' }, f.reader);
  assert.equal(invalid.status, 400);
  assert.match(invalid.data.error, /Invalid target/i);
  assert.equal(f.fake.state.calls.length, before + 1);
});

test('returns a clear 503 when the browser service is unconfigured', async (t) => {
  const f = await fixture(t, { configured: false });
  const result = await f.request('/api/agent/browser/open', 'POST', { target: 'prod' }, f.reader);
  assert.equal(result.status, 503);
  assert.match(result.data.error, /browser service is not configured/i);
  assert.equal(f.fake.state.calls.length, 0);
});

test('fill values are forwarded but never echoed or audited', async (t) => {
  const f = await fixture(t);
  const secret = 'hunter2-fill-secret';
  f.fake.state.responses.fill = {
    sessionId: 'session-1',
    selector: '#password',
    action: 'fill',
    valueLength: secret.length,
    page,
    value: secret,
    nested: { value: secret, message: `filled ${secret}` },
  };

  const result = await f.request('/api/agent/browser/fill', 'POST', {
    sessionId: 'session-1',
    selector: '#password',
    value: secret,
  }, f.operator);
  assert.equal(result.status, 200);
  assert.equal(result.data.action, 'fill');
  assert.equal(result.data.valueLength, secret.length);
  assert.ok(!JSON.stringify(result.data).includes(secret));

  const call = f.fake.state.calls.at(-1);
  assert.deepEqual(call?.body, { sessionId: 'session-1', selector: '#password', value: secret });

  const auditText = JSON.stringify(f.secretsPersistence.auditList);
  assert.ok(!auditText.includes(secret));
  assert.ok(f.secretsPersistence.auditList.some(record => record.action === 'browser.fill'));
});

test('screenshot data passes through and is not audited', async (t) => {
  const f = await fixture(t);
  const screenshot = {
    screenshot: {
      mimeType: 'image/png',
      data: 'c2NyZWVuc2hvdA==',
      width: 1440,
      height: 900,
      bytes: 12,
      sha256: 'abc123',
    },
    page,
  };
  f.fake.state.responses.screenshot = screenshot;

  const result = await f.request('/api/agent/browser/screenshot', 'POST', {
    sessionId: 'session-1',
    fullPage: true,
    format: 'png',
  }, f.reader);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, screenshot);
  assert.deepEqual(f.fake.state.calls.at(-1)?.body, {
    sessionId: 'session-1',
    fullPage: true,
    format: 'png',
  });

  const auditText = JSON.stringify(f.secretsPersistence.auditList);
  assert.ok(!auditText.includes('c2NyZWVuc2hvdA=='));
  assert.ok(f.secretsPersistence.auditList.some(record => record.action === 'browser.screenshot'));
});

test('the browser service client surfaces structured error details', async () => {
  const client = new BrowserServiceClient({
    baseUrl: 'http://browser.invalid',
    token: 'token',
    fetch: async () => new Response(JSON.stringify({
      ok: false,
      error: { code: 'session-not-found', message: 'No browser session is open.' },
    }), { status: 404, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(
    client.click({ sessionId: 'missing', selector: '#go' }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 404);
      assert.match(error.message, /session-not-found/);
      assert.match(error.message, /No browser session is open/);
      return true;
    },
  );
});
