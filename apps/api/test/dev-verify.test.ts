import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AuthService, verifyPassword } from '../src/auth.ts';
import {
  devVerifyEnvironmentNames,
  devVerifyPasswordKey,
  devVerifyUsername,
  ensureDevVerifyUser,
  readDevVerifyCredential,
} from '../src/dev-verify.ts';
import { createApp } from '../src/server.ts';
import { SecretsService } from '../src/secrets.ts';
import { openStore } from '../src/store.ts';
import { HttpError } from '../src/validation.ts';
import { close, listen, MemoryAuth, MemorySecrets } from './helpers.ts';

test('ensureDevVerifyUser creates a least-privilege member account', async () => {
  const auth = new MemoryAuth();
  const password = 'dev-verify-password-1';
  const now = '2026-01-01T00:00:00.000Z';

  const action = await ensureDevVerifyUser(auth, password, { now: () => now, newId: () => 'verify-id' });
  assert.equal(action, 'created');
  const user = await auth.userByUsernameKey(devVerifyUsername);
  assert.ok(user);
  assert.equal(user.id, 'verify-id');
  assert.equal(user.username, devVerifyUsername);
  assert.equal(user.role, 'member');
  assert.equal(user.disabledAt, null);
  assert.equal(user.mustChangePassword, false);
  assert.equal(user.createdAt, now);
  assert.equal(await verifyPassword(password, user.passwordHash), true);

  const service = new AuthService({ persistence: auth });
  const login = await service.login({ username: devVerifyUsername, password }, { ip: '127.0.0.1', userAgent: 'test' });
  assert.equal(login.user.username, devVerifyUsername);
  assert.equal(login.user.role, 'member');
  assert.equal(login.user.mustChangePassword, false);
});

test('ensureDevVerifyUser is idempotent and repairs the account without rotating the password', async () => {
  const auth = new MemoryAuth();
  const password = 'dev-verify-password-2';
  const created = await ensureDevVerifyUser(auth, password, {
    now: () => '2026-01-01T00:00:00.000Z',
    newId: () => 'verify-id',
  });
  assert.equal(created, 'created');

  const unchanged = await ensureDevVerifyUser(auth, password, { now: () => '2026-01-02T00:00:00.000Z' });
  assert.equal(unchanged, 'unchanged');
  const unchangedUser = await auth.userByUsernameKey(devVerifyUsername);
  assert.equal(unchangedUser?.updatedAt, '2026-01-01T00:00:00.000Z');

  const existing = await auth.userByUsernameKey(devVerifyUsername);
  assert.ok(existing);
  await auth.updateUser({
    ...existing,
    role: 'admin',
    disabledAt: '2026-01-03T00:00:00.000Z',
    mustChangePassword: true,
  });
  const repaired = await ensureDevVerifyUser(auth, password, { now: () => '2026-01-04T00:00:00.000Z' });
  assert.equal(repaired, 'updated');
  const repairedUser = await auth.userByUsernameKey(devVerifyUsername);
  assert.equal(repairedUser?.role, 'member');
  assert.equal(repairedUser?.disabledAt, null);
  assert.equal(repairedUser?.mustChangePassword, false);
  assert.equal(repairedUser?.updatedAt, '2026-01-04T00:00:00.000Z');
  assert.equal(repairedUser?.passwordHash, existing.passwordHash);
});

test('ensureDevVerifyUser rotates the password and revokes existing sessions', async () => {
  const auth = new MemoryAuth();
  const first = 'dev-verify-password-3';
  const second = 'dev-verify-password-4';
  await ensureDevVerifyUser(auth, first, { newId: () => 'verify-id' });
  const user = await auth.userByUsernameKey(devVerifyUsername);
  assert.ok(user);
  await auth.createSession({
    id: 'session-1',
    userId: user.id,
    tokenHash: 'hash',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z',
    revokedAt: null,
    ip: '127.0.0.1',
    userAgent: 'test',
  });

  const action = await ensureDevVerifyUser(auth, second, { now: () => '2026-01-02T00:00:00.000Z' });
  assert.equal(action, 'updated');
  const updated = await auth.userByUsernameKey(devVerifyUsername);
  assert.ok(updated);
  assert.equal(updated.id, user.id);
  assert.equal(await verifyPassword(first, updated.passwordHash), false);
  assert.equal(await verifyPassword(second, updated.passwordHash), true);
  assert.equal((await auth.sessionsFor(user.id)).length, 0);
});

test('ensureDevVerifyUser rejects short passwords without echoing the value', async () => {
  const auth = new MemoryAuth();
  await assert.rejects(
    ensureDevVerifyUser(auth, 'short'),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 400);
      assert.match(error.message, /DEV_VERIFY_PASSWORD/);
      assert.ok(!error.message.includes('short'));
      return true;
    },
  );
});

test('readDevVerifyCredential prefers the dev environment and falls back to Forge', async () => {
  const environments = [
    { id: 'forge-env', name: 'Forge' },
    { id: 'dev-env', name: 'dev' },
  ];
  const secrets: Record<string, Array<{ id: string; key: string; value: string }>> = {
    'forge-env': [
      { id: 'forge-verify', key: devVerifyPasswordKey, value: 'forge-password-1' },
      { id: 'forge-other', key: 'OTHER_SECRET', value: 'do-not-return' },
    ],
    'dev-env': [
      { id: 'dev-verify', key: devVerifyPasswordKey, value: 'dev-password-1' },
      { id: 'dev-other', key: 'OTHER_SECRET', value: 'do-not-return' },
    ],
  };
  const reader = {
    environments: async () => environments,
    secrets: async (environmentId: string) => (secrets[environmentId] ?? []).map(({ id, key }) => ({ id, key })),
    revealSecret: async (secretId: string) => {
      for (const entries of Object.values(secrets)) {
        const found = entries.find(entry => entry.id === secretId);
        if (found) return { value: found.value };
      }
      throw new HttpError(404, 'Secret not found.');
    },
  };

  const preferred = await readDevVerifyCredential(reader);
  assert.deepEqual(preferred, {
    username: devVerifyUsername,
    password: 'dev-password-1',
    environmentId: 'dev-env',
  });

  environments.splice(environments.findIndex(environment => environment.id === 'dev-env'), 1);
  const fallback = await readDevVerifyCredential(reader);
  assert.deepEqual(fallback, {
    username: devVerifyUsername,
    password: 'forge-password-1',
    environmentId: 'forge-env',
  });
  assert.deepEqual(devVerifyEnvironmentNames, ['dev', 'forge']);
});

test('readDevVerifyCredential fails closed when the credential is absent or invalid', async () => {
  const missing = {
    environments: async () => [{ id: 'forge-env', name: 'Forge' }],
    secrets: async () => [{ id: 'other', key: 'OTHER_SECRET' }],
    revealSecret: async () => ({ value: 'do-not-return' }),
  };
  await assert.rejects(readDevVerifyCredential(missing), (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 503);
    assert.match(error.message, /not configured/);
    return true;
  });

  const invalid = {
    environments: async () => [{ id: 'forge-env', name: 'Forge' }],
    secrets: async () => [{ id: 'verify', key: devVerifyPasswordKey }],
    revealSecret: async () => ({ value: 'short' }),
  };
  await assert.rejects(readDevVerifyCredential(invalid), (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 503);
    assert.match(error.message, /not configured/);
    return true;
  });
});

async function fixture(t: TestContext, options: { secret?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-dev-verify-'));
  const dbPath = join(directory, 'internal.sqlite');
  const keyPath = join(directory, 'secrets.key');
  const backlog = openStore(join(directory, 'backlog.sqlite'));
  const secretsPersistence = new MemorySecrets();
  const secrets = new SecretsService(secretsPersistence, { keyPath });
  const forge = await secrets.createEnvironment({ name: 'Forge' });
  if (options.secret !== undefined) {
    await secrets.createSecret(forge.id, {
      key: devVerifyPasswordKey,
      value: options.secret,
      description: 'Dev verification account password',
    });
  }
  await secrets.createSecret(forge.id, {
    key: 'OTHER_SECRET',
    value: 'do-not-return-other-secret',
    description: 'Unrelated secret',
  });
  const reader = (await secrets.createToken({ name: 'reader', scopes: ['read:browser'] })).token;
  const operator = (await secrets.createToken({ name: 'operator', scopes: ['browser:use'] })).token;
  const prodBrowser = (await secrets.createToken({ name: 'prod-browser', scopes: ['browser:prod'] })).token;
  const other = (await secrets.createToken({ name: 'other', scopes: ['read:backlog'] })).token;
  const defaultToken = await secrets.createToken({ name: 'default' });
  const server = createApp({
    dbPath,
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: { ...backlog, secrets: secretsPersistence },
    authStore: new MemoryAuth(),
    secretsKeyPath: keyPath,
    env: { ENVIRONMENT: 'dev' },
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
    await rm(directory, { recursive: true, force: true });
  });
  async function request(path: string, token?: string) {
    const response = await fetch(base + path, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const data = response.status === 204 ? undefined : await response.json();
    return { status: response.status, data, headers: response.headers };
  }
  return { request, secretsPersistence, forgeId: forge.id, reader, operator, prodBrowser, other, defaultToken };
}

test('dev_verify_credential requires browser:use and returns only the dev credential', async (t) => {
  const secret = 'dev-verify-secret-value-1';
  const f = await fixture(t, { secret });

  const anonymous = await f.request('/api/agent/dev/verify-credential');
  assert.equal(anonymous.status, 401);
  assert.equal((await f.request('/api/agent/dev/verify-credential', f.reader)).status, 403);
  assert.equal((await f.request('/api/agent/dev/verify-credential', f.prodBrowser)).status, 403);
  assert.equal((await f.request('/api/agent/dev/verify-credential', f.other)).status, 403);
  assert.equal((await f.request('/api/agent/dev/verify-credential', f.defaultToken.token)).status, 200);

  const result = await f.request('/api/agent/dev/verify-credential', f.operator);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { username: devVerifyUsername, password: secret });
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.ok(!JSON.stringify(result.data).includes('do-not-return-other-secret'));

  const audit = f.secretsPersistence.auditList.find(record => record.action === 'dev.verify-credential');
  assert.ok(audit);
  assert.equal(audit.keyCount, 1);
  assert.equal(audit.environmentId, f.forgeId);
  assert.ok(!JSON.stringify(f.secretsPersistence.auditList).includes(secret));
  assert.ok(!JSON.stringify(f.secretsPersistence.auditList).includes('do-not-return-other-secret'));
});

test('dev_verify_credential returns 503 when no dev credential is configured', async (t) => {
  const f = await fixture(t);
  const result = await f.request('/api/agent/dev/verify-credential', f.operator);
  assert.equal(result.status, 503);
  assert.match(result.data.error, /not configured/);
});
