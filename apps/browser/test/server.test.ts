import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { loadConfig } from '../src/config.ts';
import { createBrowserServer } from '../src/server.ts';
import { BrowserError, MAX_TEXT_CHARS, shouldBlockRequest, type BrowserManager, type SessionSummary } from '../src/browser.ts';

const auth = { authorization: 'Bearer test-token' };
const page = { url: 'http://127.0.0.1:3101/', title: 'The Forge' };

function listen(server: Server): Promise<number> {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: Server): void {
  server.closeAllConnections();
  server.close();
}

type FakeTarget = 'forge-dev' | 'luce-dev' | 'prod';

function targetBase(target: FakeTarget): string {
  if (target === 'forge-dev') return 'http://127.0.0.1:3101';
  if (target === 'luce-dev') return 'http://dev.thelucelab.com:3101';
  return 'http://127.0.0.1:3001';
}

function summary(target: FakeTarget = 'forge-dev'): SessionSummary {
  return {
    id: 'session-1',
    target,
    path: '/',
    url: `${targetBase(target)}/`,
    title: page.title,
    viewport: 'desktop',
    colorScheme: 'light',
    actions: 0,
    createdAt: '2026-12-11T00:00:00.000Z',
    lastUsedAt: '2026-12-11T00:00:00.000Z',
    expiresAt: '2026-12-11T00:01:30.000Z',
  };
}

function manager(overrides: Partial<BrowserManager> = {}): BrowserManager {
  return {
    health: async () => ({ chrome: 'Chrome/123' }),
    open: async input => ({
      id: 'session-1',
      target: input.target,
      path: input.path,
      url: `${targetBase(input.target)}${input.path}`,
      title: page.title,
      viewport: input.viewport,
      colorScheme: input.colorScheme,
    }),
    screenshot: async (sessionId, options) => ({
      screenshot: {
        mimeType: options.format === 'jpeg' ? 'image/jpeg' : 'image/png',
        data: 'aGVsbG8=',
        width: 1_440,
        height: 900,
        bytes: 5,
        sha256: 'abc123',
      },
      page,
    }),
    click: async (sessionId, selector) => ({
      sessionId,
      selector,
      action: 'click',
      page,
    }),
    fill: async (sessionId, selector, value) => ({
      sessionId,
      selector,
      action: 'fill',
      valueLength: value.length,
      page,
    }),
    text: async (sessionId, selector) => ({
      sessionId,
      selector,
      text: 'The Forge Sign in Username',
      page,
    }),
    close: async () => {},
    sessions: () => [summary()],
    isReadOnly: () => false,
    shutdown: async () => {},
    ...overrides,
  };
}

async function setup(overrides: Partial<BrowserManager> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'browser-server-'));
  const config = loadConfig({
    BROWSER_SERVICE_TOKEN: 'test-token',
    BROWSER_WORK_ROOT: join(root, 'browser'),
  });
  const { server } = createBrowserServer(config, { manager: manager(overrides) });
  const port = await listen(server);
  return { root, config, server, port };
}

function post(port: number, path: string, body: unknown) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('serves health without auth and protects every other endpoint', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    ok: true,
    service: 'forge-browser',
    chrome: 'Chrome/123',
  });

  const unauthorized = await fetch(`http://127.0.0.1:${port}/open`);
  assert.equal(unauthorized.status, 401);
  const body = await unauthorized.json() as { ok: boolean; error: { code: string } };
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'unauthorized');

  const sessions = await fetch(`http://127.0.0.1:${port}/sessions`, { headers: auth });
  assert.equal(sessions.status, 200);
  assert.equal((await sessions.json() as { sessions: unknown[] }).sessions.length, 1);
});

test('reports unavailable Chrome as not ok', async t => {
  const { root, server, port } = await setup({
    health: async () => ({ chrome: 'unavailable' }),
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 503);
  assert.deepEqual(await health.json(), {
    ok: false,
    service: 'forge-browser',
    chrome: 'unavailable',
  });
});

test('opens sessions with defaults and explicit options', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const defaults = await post(port, '/open', { target: 'forge-dev' });
  assert.equal(defaults.status, 200);
  assert.deepEqual((await defaults.json() as { session: Record<string, unknown> }).session, {
    id: 'session-1',
    target: 'forge-dev',
    path: '/',
    url: 'http://127.0.0.1:3101/',
    title: 'The Forge',
    viewport: 'desktop',
    colorScheme: 'light',
  });

  const explicit = await post(port, '/open', {
    target: 'luce-dev',
    path: '/tasks?x=1',
    viewport: 'mobile',
    colorScheme: 'dark',
  });
  assert.equal(explicit.status, 200);
  const session = (await explicit.json() as { session: Record<string, unknown> }).session;
  assert.equal(session.target, 'luce-dev');
  assert.equal(session.path, '/tasks?x=1');
  assert.equal(session.viewport, 'mobile');
  assert.equal(session.colorScheme, 'dark');
});

test('opens prod sessions with the loopback target', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const response = await post(port, '/open', { target: 'prod', path: '/api/status' });
  assert.equal(response.status, 200);
  const session = (await response.json() as { session: Record<string, unknown> }).session;
  assert.equal(session.target, 'prod');
  assert.equal(session.url, 'http://127.0.0.1:3001/api/status');
});

test('reports each session target in /sessions', async t => {
  const { root, server, port } = await setup({
    sessions: () => [
      summary('forge-dev'),
      { ...summary('prod'), id: 'session-2' },
    ],
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${port}/sessions`, { headers: auth });
  assert.equal(response.status, 200);
  const body = await response.json() as { sessions: Array<{ id: string; target: string }> };
  assert.deepEqual(
    body.sessions.map(session => [session.id, session.target]),
    [['session-1', 'forge-dev'], ['session-2', 'prod']],
  );
});

test('rejects click and fill on prod sessions as read-only', async t => {
  const { root, config, server, port } = await setup({
    isReadOnly: () => true,
    sessions: () => [summary('prod')],
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const click = await post(port, '/click', {
    sessionId: 'session-1',
    selector: '#auth-title',
  });
  assert.equal(click.status, 403);
  assert.equal(
    (await click.json() as { error: { code: string } }).error.code,
    'target-read-only',
  );

  const fill = await post(port, '/fill', {
    sessionId: 'session-1',
    selector: '#login-username',
    value: 'draft',
  });
  assert.equal(fill.status, 403);
  assert.equal(
    (await fill.json() as { error: { code: string } }).error.code,
    'target-read-only',
  );

  const audit = await readFile(config.auditFile, 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    action: string;
    target?: string;
    status: string;
    error?: string;
  });
  for (const action of ['click', 'fill']) {
    const entry = entries.find(candidate => candidate.action === action);
    assert.equal(entry?.target, 'prod', action);
    assert.equal(entry?.status, 'error', action);
    assert.match(entry?.error ?? '', /read-only/, action);
  }
});

test('allows screenshot, text, and close on prod sessions', async t => {
  const { root, config, server, port } = await setup({
    isReadOnly: () => true,
    sessions: () => [summary('prod')],
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const screenshot = await post(port, '/screenshot', {
    sessionId: 'session-1',
    format: 'png',
  });
  assert.equal(screenshot.status, 200);

  const text = await post(port, '/text', { sessionId: 'session-1' });
  assert.equal(text.status, 200);

  const closed = await post(port, '/close', { sessionId: 'session-1' });
  assert.equal(closed.status, 200);

  const audit = await readFile(config.auditFile, 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    action: string;
    target?: string;
    status: string;
  });
  for (const action of ['screenshot', 'text', 'close']) {
    const entry = entries.find(candidate => candidate.action === action);
    assert.equal(entry?.target, 'prod', action);
    assert.equal(entry?.status, 'ok', action);
  }
});

test('rejects invalid open fields before calling the browser', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const cases: Array<[Record<string, unknown>, string]> = [
    [{ target: 'forge' }, 'invalid-target'],
    [{ target: 'forge-dev', path: '//evil.example' }, 'invalid-path'],
    [{ target: 'forge-dev', path: '/%2e%2e/secret' }, 'invalid-path'],
    [{ target: 'forge-dev', viewport: 'tablet' }, 'invalid-viewport'],
    [{ target: 'forge-dev', colorScheme: 'system' }, 'invalid-color-scheme'],
  ];
  for (const [body, code] of cases) {
    const response = await post(port, '/open', body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(
      (await response.json() as { error: { code: string } }).error.code,
      code,
    );
  }

  const wrongContentType = await fetch(`http://127.0.0.1:${port}/open`, {
    method: 'POST',
    headers: auth,
    body: '{}',
  });
  assert.equal(wrongContentType.status, 400);
  assert.equal(
    (await wrongContentType.json() as { error: { code: string } }).error.code,
    'invalid-content-type',
  );
});

test('routes screenshot, click, fill, text, close, and sessions', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const screenshot = await post(port, '/screenshot', {
    sessionId: 'session-1',
    fullPage: true,
    format: 'jpeg',
  });
  assert.equal(screenshot.status, 200);
  const screenshotBody = await screenshot.json() as {
    screenshot: { mimeType: string; bytes: number; sha256: string };
    page: { url: string; title: string };
  };
  assert.equal(screenshotBody.screenshot.mimeType, 'image/jpeg');
  assert.equal(screenshotBody.screenshot.bytes, 5);
  assert.equal(screenshotBody.screenshot.sha256, 'abc123');
  assert.deepEqual(screenshotBody.page, page);

  const click = await post(port, '/click', {
    sessionId: 'session-1',
    selector: '#auth-title',
  });
  assert.equal(click.status, 200);
  assert.deepEqual(await click.json(), {
    sessionId: 'session-1',
    selector: '#auth-title',
    action: 'click',
    page,
  });

  const secret = 'm3-super-secret-value';
  const fill = await post(port, '/fill', {
    sessionId: 'session-1',
    selector: '#login-username',
    value: secret,
  });
  assert.equal(fill.status, 200);
  const fillBody = await fill.json() as Record<string, unknown>;
  assert.equal(fillBody.action, 'fill');
  assert.equal(fillBody.valueLength, secret.length);
  assert.equal('value' in fillBody, false);
  assert.equal(JSON.stringify(fillBody).includes(secret), false);

  const text = await post(port, '/text', {
    sessionId: 'session-1',
    selector: '.auth-card',
  });
  assert.equal(text.status, 200);
  const textBody = await text.json() as { text: string; selector: string | null };
  assert.equal(textBody.text, 'The Forge Sign in Username');
  assert.equal(textBody.selector, '.auth-card');

  const bodyText = await post(port, '/text', { sessionId: 'session-1' });
  assert.equal(bodyText.status, 200);
  assert.equal((await bodyText.json() as { selector: string | null }).selector, null);

  const closed = await post(port, '/close', { sessionId: 'session-1' });
  assert.equal(closed.status, 200);
  assert.deepEqual(await closed.json(), { ok: true, sessionId: 'session-1' });
});

test('caps text output at the configured maximum', async t => {
  const long = 'x'.repeat(MAX_TEXT_CHARS + 50);
  const { root, server, port } = await setup({
    text: async (sessionId, selector) => ({ sessionId, selector, text: long, page }),
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const response = await post(port, '/text', { sessionId: 'session-1' });
  assert.equal(response.status, 200);
  const body = await response.json() as { text: string };
  assert.equal(body.text.length, MAX_TEXT_CHARS);
  assert.equal(body.text, long.slice(0, MAX_TEXT_CHARS));
});

test('redacts fill values from page info and results', async t => {
  const secret = 'm3-super-secret-value';
  const { root, config, server, port } = await setup({
    fill: async (sessionId, selector, value) => ({
      sessionId,
      selector,
      action: 'fill',
      valueLength: value.length,
      page: {
        url: `http://127.0.0.1:3101/search?q=${value}`,
        title: `Results for ${value}`,
      },
    }),
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const response = await post(port, '/fill', {
    sessionId: 'session-1',
    selector: '#search',
    value: secret,
    submit: true,
  });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    page: { url: string; title: string };
    valueLength: number;
  };
  assert.equal(body.valueLength, secret.length);
  assert.equal(JSON.stringify(body).includes(secret), false);
  assert.match(body.page.url, /\[redacted\]/);
  assert.match(body.page.title, /\[redacted\]/);

  const audit = await readFile(config.auditFile, 'utf8');
  assert.equal(audit.includes(secret), false);
  assert.match(audit, /\[redacted\]/);
});

test('redacts fill values from errors and audits', async t => {
  const secret = 'm3-super-secret-value';
  const { root, config, server, port } = await setup({
    fill: async () => {
      throw new BrowserError('fill-failed', 502, `Unable to fill ${secret}`);
    },
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const response = await post(port, '/fill', {
    sessionId: 'session-1',
    selector: '#password',
    value: secret,
  });
  assert.equal(response.status, 502);
  const body = await response.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'fill-failed');
  assert.equal(JSON.stringify(body).includes(secret), false);
  assert.match(body.error.message, /\[redacted\]/);

  const audit = await readFile(config.auditFile, 'utf8');
  assert.equal(audit.includes(secret), false);
  assert.match(audit, /\[redacted\]/);
});

test('writes a 0600 audit log with page, value-length, and screenshot metadata', async t => {
  const { root, config, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const secret = 'm3-super-secret-value';
  await post(port, '/open', { target: 'forge-dev', path: '/tasks' });
  await post(port, '/screenshot', { sessionId: 'session-1', format: 'png' });
  await post(port, '/click', { sessionId: 'session-1', selector: '#auth-title' });
  await post(port, '/fill', {
    sessionId: 'session-1',
    selector: '#login-username',
    value: secret,
  });
  await post(port, '/text', { sessionId: 'session-1', selector: '.auth-card' });
  await post(port, '/close', { sessionId: 'session-1' });

  const audit = await readFile(config.auditFile, 'utf8');
  assert.equal(audit.includes(secret), false);
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    action: string;
    sessionId?: string;
    target?: string;
    path?: string;
    selector?: string | null;
    valueLength?: number;
    status: string;
    durationMs: number;
    pageUrl?: string;
    pageTitle?: string;
    screenshotBytes?: number;
    screenshotSha256?: string;
  });

  const open = entries.find(entry => entry.action === 'open');
  assert.equal(open?.sessionId, 'session-1');
  assert.equal(open?.target, 'forge-dev');
  assert.equal(open?.path, '/tasks');
  assert.equal(open?.status, 'ok');
  assert.ok(open?.pageUrl);
  assert.ok(open?.pageTitle);
  assert.equal(typeof open?.durationMs, 'number');

  const screenshot = entries.find(entry => entry.action === 'screenshot');
  assert.equal(screenshot?.target, 'forge-dev');
  assert.equal(screenshot?.screenshotBytes, 5);
  assert.equal(screenshot?.screenshotSha256, 'abc123');
  assert.equal(screenshot?.pageUrl, page.url);

  const fill = entries.find(entry => entry.action === 'fill');
  assert.equal(fill?.target, 'forge-dev');
  assert.equal(fill?.selector, '#login-username');
  assert.equal(fill?.valueLength, secret.length);
  assert.equal('value' in (fill ?? {}), false);

  const click = entries.find(entry => entry.action === 'click');
  assert.equal(click?.target, 'forge-dev');
  assert.equal(click?.selector, '#auth-title');

  const text = entries.find(entry => entry.action === 'text');
  assert.equal(text?.target, 'forge-dev');
  assert.equal(text?.selector, '.auth-card');

  const closed = entries.find(entry => entry.action === 'close');
  assert.equal(closed?.target, 'forge-dev');
  assert.equal(closed?.status, 'ok');

  assert.equal((await stat(config.auditFile)).mode & 0o777, 0o600);
});

test('maps manager errors and audits failures', async t => {
  const { root, config, server, port } = await setup({
    click: async () => {
      throw new BrowserError('session-not-found', 404, 'Session not found.');
    },
    screenshot: async () => {
      throw new Error('boom');
    },
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const missing = await post(port, '/click', {
    sessionId: 'session-1',
    selector: '#auth-title',
  });
  assert.equal(missing.status, 404);
  assert.equal(
    (await missing.json() as { error: { code: string } }).error.code,
    'session-not-found',
  );

  const failed = await post(port, '/screenshot', { sessionId: 'session-1' });
  assert.equal(failed.status, 500);
  assert.equal((await failed.json() as { error: { code: string } }).error.code, 'internal');

  const audit = await readFile(config.auditFile, 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    action: string;
    status: string;
    error?: string;
  });
  assert.ok(entries.some(entry => entry.action === 'click' && entry.status === 'error'));
  assert.ok(entries.some(entry => entry.action === 'screenshot' && entry.error === 'boom'));
});

test('scopes request origins to the session target', () => {
  const origins = {
    forgeDevUrl: 'http://127.0.0.1:3101',
    luceDevUrl: 'http://dev.thelucelab.com:3101',
    prodUrl: 'http://127.0.0.1:3001',
  };
  assert.equal(shouldBlockRequest('forge-dev', 'GET', 'http://127.0.0.1:3101/', origins), false);
  assert.equal(shouldBlockRequest('forge-dev', 'GET', 'http://127.0.0.1:3001/', origins), true);
  assert.equal(shouldBlockRequest('prod', 'GET', 'http://127.0.0.1:3001/', origins), false);
  assert.equal(shouldBlockRequest('prod', 'GET', 'http://127.0.0.1:3101/', origins), true);
});

test('rejects unknown routes and wrong methods', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const unknown = await fetch(`http://127.0.0.1:${port}/nope`, { headers: auth });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json() as { error: { code: string } }).error.code, 'not-found');

  const wrongMethod = await fetch(`http://127.0.0.1:${port}/open`, { headers: auth });
  assert.equal(wrongMethod.status, 405);

  const wrongSessionsMethod = await post(port, '/sessions', {});
  assert.equal(wrongSessionsMethod.status, 405);
});
