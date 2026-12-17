import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitHubService } from '../src/github.ts';
import type { GitHubAuthPersistence, GitHubAuthRecord } from '../src/github-auth-store.ts';
import { HttpError } from '../src/validation.ts';
import { assert } from './expected-v3.ts';

class MemoryAuth implements GitHubAuthPersistence {
  record: GitHubAuthRecord | null = null;

  async get() {
    return this.record ? { ...this.record, scopes: [...this.record.scopes] } : null;
  }

  async save(record: GitHubAuthRecord) {
    this.record = { ...record, scopes: [...record.scopes] };
  }

  async clear() {
    this.record = null;
  }
}

type FetchCall = { url: string; init?: RequestInit };

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  };
  return { impl: impl as typeof fetch, calls };
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function authorization(init?: RequestInit): string {
  return new Headers(init?.headers).get('Authorization') ?? '';
}

async function keyPath(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'forge-github-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'github-auth.key');
}

test('device flow stores an encrypted account token and reports the signed-in user', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  let polls = 0;
  const fake = fakeFetch((url) => {
    if (url === 'https://github.com/login/device/code') {
      return jsonResponse({
        device_code: 'device-secret',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      polls += 1;
      return polls === 1
        ? jsonResponse({ error: 'authorization_pending' })
        : jsonResponse({ access_token: 'gho_account_token', token_type: 'bearer', scope: 'repo,read:org' });
    }
    if (url === 'https://api.github.com/user') {
      return jsonResponse({ login: 'trentluce12', name: 'Trent' }, { 'x-oauth-scopes': 'repo, read:org' });
    }
    if (url.startsWith('https://api.github.com/user/repos')) {
      return jsonResponse([{
        id: 1,
        name: 'home-monitoring',
        full_name: 'trentluce-personal/home-monitoring',
        private: true,
        clone_url: 'https://github.com/trentluce-personal/home-monitoring.git',
        default_branch: 'main',
        updated_at: '2026-11-30T00:00:00Z',
        owner: { login: 'trentluce-personal' },
      }]);
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const github = createGitHubService({
    env: { GITHUB_CLIENT_ID: 'client-1' },
    auth,
    keyPath: path,
    fetch: fake.impl,
    randomId: () => 'flow-1',
  });

  assert.deepEqual(await github.beginDeviceFlow(), {
    flowId: 'flow-1',
    userCode: 'ABCD-1234',
    verificationUri: 'https://github.com/login/device',
    expiresIn: 900,
    interval: 5,
  });
  assert.deepEqual(await github.pollDeviceFlow('flow-1'), { status: 'pending', interval: 5 });

  const connected = await github.pollDeviceFlow('flow-1');
  assert.equal(connected.status, 'connected');
  assert.equal(connected.github?.login, 'trentluce12');
  assert.equal(connected.github?.source, 'account');
  assert.deepEqual(connected.github?.scopes, ['repo', 'read:org']);

  const record = await auth.get();
  assert.ok(record);
  assert.equal(record.login, 'trentluce12');
  assert.equal(record.tokenCiphertext.includes('gho_account_token'), false);
  assert.equal(await github.token(), 'gho_account_token');

  const key = await readFile(path);
  assert.equal(key.length, 32);

  const status = await github.status();
  assert.equal(status.connected, true);
  assert.equal(status.login, 'trentluce12');
  assert.equal(status.source, 'account');

  const repos = await github.repos();
  assert.equal(repos[0]?.fullName, 'trentluce-personal/home-monitoring');
});

test('sign out clears the account token and falls back to GITHUB_TOKEN', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  const fake = fakeFetch((url, init) => {
    if (url === 'https://api.github.com/user') {
      const token = authorization(init);
      if (token === 'Bearer env-token') return jsonResponse({ login: 'env-user' }, { 'x-oauth-scopes': 'repo' });
      if (token === 'Bearer account-token') return jsonResponse({ login: 'account-user' }, { 'x-oauth-scopes': 'repo, read:org' });
      return new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const github = createGitHubService({
    env: { GITHUB_TOKEN: 'env-token' },
    auth,
    keyPath: path,
    fetch: fake.impl,
  });

  const signedIn = await github.signInWithToken('account-token');
  assert.equal(signedIn.login, 'account-user');
  assert.equal(signedIn.source, 'account');

  const signedOut = await github.signOut();
  assert.equal(signedOut.connected, true);
  assert.equal(signedOut.login, 'env-user');
  assert.equal(signedOut.source, 'environment');
  assert.equal(await auth.get(), null);
});

test('personal access token sign-in rejects invalid tokens', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  const fake = fakeFetch((url, init) => {
    if (url === 'https://api.github.com/user') {
      return authorization(init) === 'Bearer good-token'
        ? jsonResponse({ login: 'trentluce12' }, { 'x-oauth-scopes': 'repo, read:org' })
        : new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const github = createGitHubService({ env: {}, auth, keyPath: path, fetch: fake.impl });

  await assert.rejects(github.signInWithToken('bad-token'), (error: unknown) => error instanceof HttpError && error.status === 401);
  const status = await github.signInWithToken('good-token');
  assert.equal(status.connected, true);
  assert.equal(status.login, 'trentluce12');
  assert.equal((await auth.get())?.login, 'trentluce12');
});

test('device flow honors slow_down, expiry and missing configuration', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  let clock = 1_000;
  const fake = fakeFetch((url) => {
    if (url === 'https://github.com/login/device/code') {
      return jsonResponse({
        device_code: 'device-secret',
        user_code: 'WXYZ-9876',
        verification_uri: 'https://github.com/login/device',
        expires_in: 2,
        interval: 5,
      });
    }
    if (url === 'https://github.com/login/oauth/access_token') return jsonResponse({ error: 'slow_down' });
    throw new Error(`Unexpected request: ${url}`);
  });
  const github = createGitHubService({
    env: { GITHUB_CLIENT_ID: 'client-1' },
    auth,
    keyPath: path,
    fetch: fake.impl,
    now: () => clock,
    randomId: () => 'flow-2',
  });

  await github.beginDeviceFlow();
  assert.deepEqual(await github.pollDeviceFlow('flow-2'), { status: 'pending', interval: 10 });
  clock += 2_000;
  await assert.rejects(github.pollDeviceFlow('flow-2'), (error: unknown) => error instanceof HttpError && error.status === 400);

  const unconfigured = createGitHubService({ env: {}, auth, keyPath: path, fetch: fake.impl });
  const status = await unconfigured.status();
  assert.equal(status.connected, false);
  assert.equal(status.deviceFlowAvailable, false);
  assert.equal(status.reason, 'not-configured');
});

test('one-click OAuth exchanges the code, stores the token and returns to the app', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  let tokenBody = '';
  const fake = fakeFetch((url, init) => {
    if (url === 'https://github.com/login/oauth/access_token') {
      tokenBody = String(init?.body ?? '');
      return jsonResponse({ access_token: 'gho_web_token', scope: 'repo,read:org' });
    }
    if (url === 'https://api.github.com/user') {
      return jsonResponse({ login: 'trentluce12', name: 'Trent' }, { 'x-oauth-scopes': 'repo, read:org' });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const github = createGitHubService({
    env: {
      GITHUB_CLIENT_ID: 'client-1',
      GITHUB_CLIENT_SECRET: 'secret-1',
      GITHUB_OAUTH_REDIRECT_URI: 'http://127.0.0.1:3001/api/github/oauth/callback',
    },
    auth,
    keyPath: path,
    fetch: fake.impl,
    randomId: () => 'state-1',
  });

  const authorization = new URL(await github.beginWebFlow('http://127.0.0.1:5173/?view=agents'));
  assert.equal(authorization.origin, 'https://github.com');
  assert.equal(authorization.pathname, '/login/oauth/authorize');
  assert.equal(authorization.searchParams.get('client_id'), 'client-1');
  assert.equal(authorization.searchParams.get('redirect_uri'), 'http://127.0.0.1:3001/api/github/oauth/callback');
  assert.equal(authorization.searchParams.get('state'), 'state-1');
  assert.equal(authorization.searchParams.get('scope'), 'repo read:org');
  assert.equal((await github.status()).webFlowAvailable, true);

  const result = await github.completeWebFlow('code-1', 'state-1');
  assert.equal(result.github.connected, true);
  assert.equal(result.github.login, 'trentluce12');
  assert.equal(result.github.source, 'account');
  assert.equal(result.returnTo, 'http://127.0.0.1:5173/?view=agents');
  assert.match(tokenBody, /client_secret=secret-1/);
  assert.equal((await auth.get())?.login, 'trentluce12');
  await assert.rejects(github.completeWebFlow('code-1', 'state-1'), (error: unknown) => error instanceof HttpError && error.status === 400);
});

test('OAuth start rejects unsafe return URLs and requires a client secret', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  const fake = fakeFetch(() => {
    throw new Error('No GitHub request should be made.');
  });
  const github = createGitHubService({
    env: { GITHUB_CLIENT_ID: 'client-1', GITHUB_CLIENT_SECRET: 'secret-1' },
    auth,
    keyPath: path,
    fetch: fake.impl,
    randomId: () => 'state-2',
  });
  const authorization = new URL(await github.beginWebFlow('https://evil.example/'));
  const state = authorization.searchParams.get('state')!;
  assert.equal(github.abortWebFlow(state), '/');

  const deviceOnly = createGitHubService({
    env: { GITHUB_CLIENT_ID: 'client-1' },
    auth,
    keyPath: path,
    fetch: fake.impl,
  });
  await assert.rejects(deviceOnly.beginWebFlow('/'), (error: unknown) => error instanceof HttpError && error.status === 503);
});

test('Forge fallback token is used for status, repos and token when account and env tokens are absent', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  const fake = fakeFetch((url, init) => {
    if (authorization(init) !== 'Bearer forge-token') {
      return new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === 'https://api.github.com/user') {
      return jsonResponse({ login: 'forge-user', name: 'Forge' }, { 'x-oauth-scopes': 'repo' });
    }
    if (url.startsWith('https://api.github.com/user/repos')) {
      return jsonResponse([{
        id: 2,
        name: 'home-monitoring',
        full_name: 'trentluce-personal/home-monitoring',
        private: true,
        clone_url: 'https://github.com/trentluce-personal/home-monitoring.git',
        default_branch: 'main',
        updated_at: '2026-12-01T00:00:00Z',
        owner: { login: 'trentluce-personal' },
      }]);
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  let fallbackCalls = 0;
  const github = createGitHubService({
    env: {},
    auth,
    keyPath: path,
    fetch: fake.impl,
    fallbackToken: async () => {
      fallbackCalls += 1;
      return 'forge-token';
    },
  });

  const status = await github.status();
  assert.equal(status.connected, true);
  assert.equal(status.login, 'forge-user');
  assert.equal(status.source, 'environment');
  assert.equal(await github.token(), 'forge-token');
  const repos = await github.repos();
  assert.equal(repos[0]?.fullName, 'trentluce-personal/home-monitoring');
  assert.equal(fallbackCalls >= 1, true);
});

test('account and API environment tokens take precedence over the Forge fallback', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  const fake = fakeFetch((url, init) => {
    if (url !== 'https://api.github.com/user') throw new Error(`Unexpected request: ${url}`);
    const token = authorization(init);
    if (token === 'Bearer account-token') return jsonResponse({ login: 'account-user' }, { 'x-oauth-scopes': 'repo' });
    if (token === 'Bearer env-token') return jsonResponse({ login: 'env-user' }, { 'x-oauth-scopes': 'repo' });
    return new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } });
  });
  let fallbackCalls = 0;
  const fallbackToken = async () => {
    fallbackCalls += 1;
    return 'forge-token';
  };
  const account = createGitHubService({ env: {}, auth, keyPath: path, fetch: fake.impl, fallbackToken });
  await account.signInWithToken('account-token');
  const accountStatus = await account.status();
  assert.equal(accountStatus.source, 'account');
  assert.equal(accountStatus.login, 'account-user');
  assert.equal(await account.token(), 'account-token');
  assert.equal(fallbackCalls, 0);

  await auth.clear();
  const environment = createGitHubService({ env: { GITHUB_TOKEN: 'env-token' }, auth, keyPath: path, fetch: fake.impl, fallbackToken });
  const envStatus = await environment.status();
  assert.equal(envStatus.source, 'environment');
  assert.equal(envStatus.login, 'env-user');
  assert.equal(await environment.token(), 'env-token');
  assert.equal(fallbackCalls, 0);
});

test('an invalid Forge fallback token reports invalid-token without leaking the value', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  const fake = fakeFetch((url) => {
    if (url === 'https://api.github.com/user') {
      return new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const github = createGitHubService({
    env: {},
    auth,
    keyPath: path,
    fetch: fake.impl,
    fallbackToken: async () => 'forge-invalid-token',
  });

  const status = await github.status();
  assert.equal(status.connected, false);
  assert.equal(status.reason, 'invalid-token');
  assert.equal(status.message, 'GitHub rejected GITHUB_TOKEN from Forge secrets.');
  assert.equal(status.message?.includes('forge-invalid-token'), false);
  assert.equal(JSON.stringify(status).includes('forge-invalid-token'), false);
});

test('a rejected API environment token keeps the environment-specific message', async (t) => {
  const path = await keyPath(t);
  const fake = fakeFetch((url) => {
    if (url === 'https://api.github.com/user') {
      return new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  let fallbackCalls = 0;
  const github = createGitHubService({
    env: { GITHUB_TOKEN: 'env-invalid-token' },
    auth: new MemoryAuth(),
    keyPath: path,
    fetch: fake.impl,
    fallbackToken: async () => {
      fallbackCalls += 1;
      return 'forge-token';
    },
  });

  const status = await github.status();
  assert.equal(status.reason, 'invalid-token');
  assert.equal(status.message, 'GitHub rejected GITHUB_TOKEN.');
  assert.equal(fallbackCalls, 0);
  assert.equal(JSON.stringify(status).includes('env-invalid-token'), false);
});

test('a missing Forge fallback preserves the disconnected status and names the secret', async (t) => {
  const path = await keyPath(t);
  const auth = new MemoryAuth();
  const fake = fakeFetch(() => {
    throw new Error('No GitHub request should be made.');
  });
  const github = createGitHubService({
    env: {},
    auth,
    keyPath: path,
    fetch: fake.impl,
    fallbackToken: async () => null,
  });

  const status = await github.status();
  assert.equal(status.connected, false);
  assert.equal(status.reason, 'not-configured');
  assert.match(status.message ?? '', /GITHUB_TOKEN in the API environment or Forge secrets/);
  await assert.rejects(github.token(), (error: unknown) => error instanceof HttpError && error.status === 503 && /Forge secrets/.test(error.message));
});
