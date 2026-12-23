import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ensureSeedToken, seedDevVerificationUser, seedTokenScopes } from '../scripts/seed-dev-secrets.mjs';

function memoryAuth() {
  const users = new Map();
  return {
    users,
    async userByUsernameKey(usernameKey) {
      return [...users.values()].find(user => user.usernameKey === usernameKey) ?? null;
    },
    async createUser(record) {
      users.set(record.id, { ...record });
      return { ...record };
    },
    async updateUser(record) {
      if (!users.has(record.id)) return null;
      users.set(record.id, { ...record });
      return { ...record };
    },
    async deleteUserSessions() {},
  };
}

function memoryPersistence(initial = []) {
  const records = [...initial];
  return {
    records,
    async tokens() {
      return records;
    },
    async deleteToken(id) {
      const index = records.findIndex(record => record.id === id);
      if (index >= 0) records.splice(index, 1);
    },
    async createToken(record) {
      records.push(record);
      return record;
    },
  };
}

test('seedDevVerificationUser creates the dev-only account from DEV_VERIFY_PASSWORD', async () => {
  const auth = memoryAuth();
  const entries = [{ key: 'DEV_VERIFY_PASSWORD', value: 'dev-verify-password-1' }];
  assert.deepEqual(await seedDevVerificationUser({ auth }, entries), {
    username: 'ui-verifier',
    action: 'created',
  });
  const user = [...auth.users.values()][0];
  assert.equal(user.username, 'ui-verifier');
  assert.equal(user.role, 'member');
  assert.equal(user.disabledAt, null);
  assert.equal(user.mustChangePassword, false);
  assert.match(user.passwordHash, /^scrypt\$/);

  assert.deepEqual(await seedDevVerificationUser({ auth }, entries), {
    username: 'ui-verifier',
    action: 'unchanged',
  });
  assert.deepEqual(
    await seedDevVerificationUser({ auth }, [{ key: 'FORGE_AGENT_TOKEN', value: 'token-value' }]),
    { username: 'ui-verifier', action: 'skipped (no DEV_VERIFY_PASSWORD in seed)' },
  );
  await assert.rejects(
    seedDevVerificationUser({ auth }, [{ key: 'DEV_VERIFY_PASSWORD', value: 'short' }]),
    /DEV_VERIFY_PASSWORD/,
  );
});

test('dev-seed token scopes include release, host operate, and dev browser access', () => {
  for (const scope of [
    'read:secrets',
    'read:backlog',
    'write:backlog',
    'read:models',
    'read:graph',
    'read:host',
    'release:operate',
    'host:operate',
    'read:browser',
    'browser:use',
  ]) {
    assert.ok(seedTokenScopes.includes(scope), `missing ${scope}`);
  }
  assert.ok(!seedTokenScopes.includes('browser:prod'));
});

test('ensureSeedToken creates the dev-seed token with operate scopes after a wipe', async () => {
  const persistence = memoryPersistence();
  const tokenValue = 'dev-seed-token-value';

  assert.equal(await ensureSeedToken(persistence, tokenValue), 'created');
  assert.ok(persistence.records[0].scopes.includes('release:operate'));
  assert.ok(persistence.records[0].scopes.includes('host:operate'));
  assert.ok(persistence.records[0].scopes.includes('read:browser'));
  assert.ok(persistence.records[0].scopes.includes('browser:use'));

  persistence.records.length = 0;
  assert.equal(await ensureSeedToken(persistence, tokenValue), 'created');
  assert.ok(persistence.records[0].scopes.includes('release:operate'));
  assert.ok(persistence.records[0].scopes.includes('host:operate'));
  assert.ok(persistence.records[0].scopes.includes('browser:use'));
});

test('ensureSeedToken upgrades an existing token that is missing operate scopes', async () => {
  const tokenValue = 'dev-seed-token-value';
  const tokenHash = createHash('sha256').update(tokenValue).digest('hex');
  const persistence = memoryPersistence([{
    id: 'existing',
    name: 'dev-seed',
    tokenHash,
    tokenPrefix: tokenValue.slice(0, 12),
    scopes: ['read:secrets', 'read:host', 'custom:scope'],
    environmentIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  }]);

  assert.equal(await ensureSeedToken(persistence, tokenValue), 'updated');
  const scopes = persistence.records[0].scopes;
  assert.ok(scopes.includes('release:operate'));
  assert.ok(scopes.includes('host:operate'));
  assert.ok(scopes.includes('read:browser'));
  assert.ok(scopes.includes('browser:use'));
  assert.ok(scopes.includes('custom:scope'));
});
