import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ensureSeedToken, seedTokenScopes } from '../scripts/seed-dev-secrets.mjs';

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

test('dev-seed token scopes include release and host operate', () => {
  for (const scope of [
    'read:secrets',
    'read:backlog',
    'write:backlog',
    'read:models',
    'read:graph',
    'read:host',
    'release:operate',
    'host:operate',
  ]) {
    assert.ok(seedTokenScopes.includes(scope), `missing ${scope}`);
  }
});

test('ensureSeedToken creates the dev-seed token with operate scopes after a wipe', async () => {
  const persistence = memoryPersistence();
  const tokenValue = 'dev-seed-token-value';

  assert.equal(await ensureSeedToken(persistence, tokenValue), 'created');
  assert.ok(persistence.records[0].scopes.includes('release:operate'));
  assert.ok(persistence.records[0].scopes.includes('host:operate'));

  persistence.records.length = 0;
  assert.equal(await ensureSeedToken(persistence, tokenValue), 'created');
  assert.ok(persistence.records[0].scopes.includes('release:operate'));
  assert.ok(persistence.records[0].scopes.includes('host:operate'));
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
  assert.ok(scopes.includes('custom:scope'));
});
