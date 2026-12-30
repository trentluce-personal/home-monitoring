import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { assertSecretsKeyAllowed, defaultTokenScopes, parseEnv, prodSecretsKeyPath, SecretsService } from '../src/secrets.ts';
import type { AgentTokenPatch, AgentTokenRecord, SecretAuditRecord, SecretEnvironment, SecretRecord, SecretsPersistence } from '../src/secrets-store.ts';
import { HttpError } from '../src/validation.ts';
import { assert } from './expected-v3.ts';

class MemorySecrets implements SecretsPersistence {
  environmentsById = new Map<string, SecretEnvironment>();
  secretsById = new Map<string, SecretRecord>();
  tokensById = new Map<string, AgentTokenRecord>();
  auditList: SecretAuditRecord[] = [];

  async environments() {
    return [...this.environmentsById.values()]
      .sort((a, b) => a.nameKey.localeCompare(b.nameKey))
      .map(environment => ({ ...environment }));
  }

  async environment(environmentId: string) {
    const environment = this.environmentsById.get(environmentId);
    return environment ? { ...environment } : null;
  }

  async createEnvironment(record: SecretEnvironment) {
    this.environmentsById.set(record.id, { ...record });
    return { ...record };
  }

  async updateEnvironment(record: SecretEnvironment) {
    if (!this.environmentsById.has(record.id)) return null;
    this.environmentsById.set(record.id, { ...record });
    return { ...record };
  }

  async deleteEnvironment(environmentId: string) {
    if (!this.environmentsById.delete(environmentId)) return false;
    for (const [secretId, secret] of this.secretsById) {
      if (secret.environmentId === environmentId) this.secretsById.delete(secretId);
    }
    return true;
  }

  async secrets(environmentId: string) {
    return [...this.secretsById.values()]
      .filter(secret => secret.environmentId === environmentId)
      .sort((a, b) => a.keyKey.localeCompare(b.keyKey))
      .map(secret => ({ ...secret }));
  }

  async secret(secretId: string) {
    const secret = this.secretsById.get(secretId);
    return secret ? { ...secret } : null;
  }

  async createSecret(record: SecretRecord) {
    this.secretsById.set(record.id, { ...record });
    return { ...record };
  }

  async updateSecret(record: SecretRecord) {
    if (!this.secretsById.has(record.id)) return null;
    this.secretsById.set(record.id, { ...record });
    return { ...record };
  }

  async deleteSecret(secretId: string) {
    return this.secretsById.delete(secretId);
  }

  async replaceSecrets(environmentId: string, records: SecretRecord[]) {
    for (const [secretId, secret] of this.secretsById) {
      if (secret.environmentId === environmentId) this.secretsById.delete(secretId);
    }
    for (const record of records) this.secretsById.set(record.id, { ...record });
    return records.map(record => ({ ...record }));
  }

  async tokens() {
    return [...this.tokensById.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(token => ({ ...token, scopes: [...token.scopes], environmentIds: [...token.environmentIds] }));
  }

  async token(tokenId: string) {
    const token = this.tokensById.get(tokenId);
    return token ? { ...token, scopes: [...token.scopes], environmentIds: [...token.environmentIds] } : null;
  }

  async tokenByHash(tokenHash: string) {
    const token = [...this.tokensById.values()].find(candidate => candidate.tokenHash === tokenHash);
    return token ? { ...token, scopes: [...token.scopes], environmentIds: [...token.environmentIds] } : null;
  }

  async createToken(record: AgentTokenRecord) {
    this.tokensById.set(record.id, { ...record, scopes: [...record.scopes], environmentIds: [...record.environmentIds] });
    return { ...record, scopes: [...record.scopes], environmentIds: [...record.environmentIds] };
  }

  async updateToken(tokenId: string, patch: AgentTokenPatch) {
    const token = this.tokensById.get(tokenId);
    if (!token) return null;
    const next = { ...token, ...patch };
    this.tokensById.set(tokenId, next);
    return { ...next, scopes: [...next.scopes], environmentIds: [...next.environmentIds] };
  }

  async deleteToken(tokenId: string) {
    return this.tokensById.delete(tokenId);
  }

  async audit(record: SecretAuditRecord) {
    this.auditList.push({ ...record });
  }

  async audits(limit: number) {
    return this.auditList
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(record => ({ ...record }));
  }
}

async function keyPath(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'forge-secrets-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'secrets.key');
}

test('environment and secret CRUD encrypts values at rest', async (t) => {
  const persistence = new MemorySecrets();
  const path = await keyPath(t);
  const service = new SecretsService(persistence, { keyPath: path });

  const environment = await service.createEnvironment({ name: ' Home Monitoring ', description: 'prod' });
  assert.equal(environment.name, 'Home Monitoring');
  assert.equal(environment.description, 'prod');

  const secret = await service.createSecret(environment.id, {
    key: 'DATABASE_URL',
    value: 'postgres://user:pass@host/db',
    description: 'database',
  });
  assert.equal(secret.key, 'DATABASE_URL');
  assert.deepEqual((await service.secrets(environment.id)).map(item => item.key), ['DATABASE_URL']);
  assert.equal((await service.revealSecret(secret.id)).value, 'postgres://user:pass@host/db');

  const stored = persistence.secretsById.get(secret.id);
  assert.ok(stored);
  assert.equal(stored.valueCiphertext.includes('postgres://'), false);
  assert.equal((await stat(path)).mode & 0o777, 0o600);

  const updated = await service.updateSecret(secret.id, { key: 'DATABASE_DSN', value: 'postgres://new' });
  assert.equal(updated.key, 'DATABASE_DSN');
  assert.equal((await service.revealSecret(secret.id)).value, 'postgres://new');

  await service.deleteSecret(secret.id);
  await assert.rejects(service.revealSecret(secret.id), (error: unknown) => error instanceof HttpError && error.status === 404);
  await service.deleteEnvironment(environment.id);
  await assert.rejects(service.secrets(environment.id), (error: unknown) => error instanceof HttpError && error.status === 404);
});

test('multiline and quoted values roundtrip through env formats', async (t) => {
  const service = new SecretsService(new MemorySecrets(), { keyPath: await keyPath(t) });
  const environment = await service.createEnvironment({ name: 'Keys' });
  const value = 'line one\nline two "quoted" it\'s $HOME `cmd`';
  await service.createSecret(environment.id, { key: 'PRIVATE_KEY', value });

  const dotenv = await service.exportEnvironment(environment.id, 'dotenv');
  assert.match(dotenv, /^PRIVATE_KEY="/m);
  assert.deepEqual(parseEnv(dotenv), [{ key: 'PRIVATE_KEY', value }]);

  const shell = await service.exportEnvironment(environment.id, 'shell');
  assert.match(shell, /^export PRIVATE_KEY='/m);
  assert.ok(shell.includes("'\\''"));

  const imported = await service.importEnvironment(environment.id, 'A=1\nB="two\\nlines"\nC=\'three\'\n');
  assert.deepEqual(imported.map(item => item.key).sort(), ['A', 'B', 'C']);
  const b = imported.find(item => item.key === 'B');
  const c = imported.find(item => item.key === 'C');
  assert.ok(b && c);
  assert.equal((await service.revealSecret(b.id)).value, 'two\nlines');
  assert.equal((await service.revealSecret(c.id)).value, 'three');
});

test('agent token lifecycle enforces scopes, environments, expiry and revocation', async (t) => {
  let clock = Date.parse('2026-11-30T00:00:00.000Z');
  const service = new SecretsService(new MemorySecrets(), { keyPath: await keyPath(t), now: () => clock });
  const environment = await service.createEnvironment({ name: 'Prod' });
  const other = await service.createEnvironment({ name: 'Other' });

  const created = await service.createToken({
    name: 'Agent',
    scopes: ['read:secrets', 'read:backlog'],
    environmentIds: [environment.id],
  });
  assert.match(created.token, /^fsk_/);
  assert.equal(created.scopes.includes('read:secrets'), true);
  assert.equal((await service.validateToken(created.token)).name, 'Agent');
  await service.authorize(created.token, 'read:secrets', environment.id);
  await assert.rejects(service.authorize(created.token, 'read:secrets', other.id), (error: unknown) => error instanceof HttpError && error.status === 403);
  await assert.rejects(service.authorize(created.token, 'read:models'), (error: unknown) => error instanceof HttpError && error.status === 403);
  await assert.rejects(service.authorize(created.token, 'write:backlog'), (error: unknown) => error instanceof HttpError && error.status === 403);

  const writer = await service.createToken({ name: 'Writer', scopes: ['write:backlog'] });
  await service.authorize(writer.token, 'read:backlog');
  await service.authorize(writer.token, 'write:backlog');
  await assert.rejects(service.authorize(writer.token, 'read:secrets'), (error: unknown) => error instanceof HttpError && error.status === 403);

  const modelWriter = await service.createToken({ name: 'ModelWriter', scopes: ['write:models'] });
  await service.authorize(modelWriter.token, 'write:models');
  await service.authorize(modelWriter.token, 'read:models');
  await assert.rejects(service.authorize(modelWriter.token, 'read:secrets'), (error: unknown) => error instanceof HttpError && error.status === 403);

  const configWriter = await service.createToken({ name: 'ConfigWriter', scopes: ['write:config'] });
  await service.authorize(configWriter.token, 'write:config');
  await service.authorize(configWriter.token, 'read:config');
  await assert.rejects(service.authorize(configWriter.token, 'read:secrets'), (error: unknown) => error instanceof HttpError && error.status === 403);

  await service.revokeToken(created.id);
  await assert.rejects(service.validateToken(created.token), (error: unknown) => error instanceof HttpError && error.status === 401);

  const expiring = await service.createToken({
    name: 'Expiring',
    scopes: ['read:secrets'],
    expiresAt: new Date(clock + 1_000).toISOString(),
  });
  clock += 2_000;
  await assert.rejects(service.validateToken(expiring.token), (error: unknown) => error instanceof HttpError && error.status === 401);
  await assert.rejects(service.validateToken('fsk_nope'), (error: unknown) => error instanceof HttpError && error.status === 401);
});

test('default agent tokens carry the full agent scopes except browser:prod, write:models, and write:config', async (t) => {
  const service = new SecretsService(new MemorySecrets(), { keyPath: await keyPath(t) });
  const created = await service.createToken({ name: 'Default' });
  assert.deepEqual(created.scopes, [
    'read:secrets',
    'read:backlog',
    'write:backlog',
    'read:models',
    'read:config',
    'read:graph',
    'read:release',
    'release:operate',
    'read:host',
    'host:operate',
    'read:browser',
    'browser:use',
  ]);
  assert.deepEqual(created.scopes, [...defaultTokenScopes]);
  assert.ok(!created.scopes.includes('browser:prod'));
  assert.ok(!created.scopes.includes('write:models'));
  assert.ok(!created.scopes.includes('write:config'));
  for (const scope of created.scopes) {
    await service.authorize(created.token, scope as (typeof defaultTokenScopes)[number]);
  }
  await assert.rejects(
    service.authorize(created.token, 'browser:prod'),
    (error: unknown) => error instanceof HttpError && error.status === 403,
  );
  await assert.rejects(
    service.authorize(created.token, 'write:models'),
    (error: unknown) => error instanceof HttpError && error.status === 403,
  );
  await assert.rejects(
    service.authorize(created.token, 'write:config'),
    (error: unknown) => error instanceof HttpError && error.status === 403,
  );
});

test('agent token can save its plaintext as a secret', async (t) => {
  const persistence = new MemorySecrets();
  const service = new SecretsService(persistence, { keyPath: await keyPath(t) });
  const forge = await service.createEnvironment({ name: 'Forge' });
  const other = await service.createEnvironment({ name: 'Other' });

  const created = await service.createToken({
    name: 'Dev agent',
    scopes: ['read:secrets'],
    environmentIds: [other.id],
    saveAsSecret: { environmentId: forge.id, key: 'DEV_FORGE_AGENT_TOKEN' },
  });
  assert.equal(created.environmentIds.includes(forge.id), true);

  const secrets = await service.secrets(forge.id);
  assert.deepEqual(secrets.map(secret => secret.key), ['DEV_FORGE_AGENT_TOKEN']);
  const secret = secrets[0]!;
  assert.equal(secret.description, 'Agent token Dev agent');
  assert.equal((await service.revealSecret(secret.id)).value, created.token);
  await service.authorize(created.token, 'read:secrets', forge.id);
});

test('saving a token as a secret validates input and rolls back the token', async (t) => {
  const persistence = new MemorySecrets();
  const service = new SecretsService(persistence, { keyPath: await keyPath(t) });
  const environment = await service.createEnvironment({ name: 'Forge' });
  const before = (await service.tokens()).length;

  await assert.rejects(
    service.createToken({ name: 'Unknown environment', saveAsSecret: { environmentId: '00000000-0000-4000-8000-000000000000', key: 'AGENT_TOKEN' } }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
  assert.equal((await service.tokens()).length, before);

  await assert.rejects(
    service.createToken({ name: 'Invalid key', saveAsSecret: { environmentId: environment.id, key: 'bad-key' } }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
  assert.equal((await service.tokens()).length, before);

  await service.createSecret(environment.id, { key: 'DEV_FORGE_AGENT_TOKEN', value: 'existing' });
  const secretsBefore = (await service.secrets(environment.id)).length;
  await assert.rejects(
    service.createToken({ name: 'Duplicate key', saveAsSecret: { environmentId: environment.id, key: 'DEV_FORGE_AGENT_TOKEN' } }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
  assert.equal((await service.tokens()).length, before);
  assert.equal((await service.secrets(environment.id)).length, secretsBefore);

  const plain = await service.createToken({ name: 'Plain', scopes: ['read:secrets'] });
  assert.match(plain.token, /^fsk_/);
  assert.equal((await service.secrets(environment.id)).length, secretsBefore);
});

test('audit records are appended and ordered', async (t) => {
  let clock = Date.parse('2026-11-30T00:00:00.000Z');
  const service = new SecretsService(new MemorySecrets(), { keyPath: await keyPath(t), now: () => clock });
  await service.audit({ actor: 'token:Agent', action: 'list', keyCount: 2, ip: '127.0.0.1', userAgent: 'test' });
  clock += 1_000;
  await service.audit({ actor: 'token:Agent', action: 'get', keyCount: 1 });
  const audits = await service.audits();
  assert.equal(audits.length, 2);
  assert.equal(audits[0]?.action, 'get');
  assert.equal(audits[1]?.action, 'list');
});

test('secrets key persists across service instances', async (t) => {
  const persistence = new MemorySecrets();
  const path = await keyPath(t);
  const first = new SecretsService(persistence, { keyPath: path });
  const environment = await first.createEnvironment({ name: 'Persist' });
  const secret = await first.createSecret(environment.id, { key: 'TOKEN', value: 'abc' });
  const second = new SecretsService(persistence, { keyPath: path });
  assert.equal((await second.revealSecret(secret.id)).value, 'abc');
});

test('duplicate environments and keys are rejected', async (t) => {
  const service = new SecretsService(new MemorySecrets(), { keyPath: await keyPath(t) });
  const environment = await service.createEnvironment({ name: 'Dup' });
  await assert.rejects(service.createEnvironment({ name: 'dup' }), (error: unknown) => error instanceof HttpError && error.status === 400);
  await service.createSecret(environment.id, { key: 'A', value: '1' });
  await assert.rejects(service.createSecret(environment.id, { key: 'a', value: '2' }), (error: unknown) => error instanceof HttpError && error.status === 400);
});

test('a different key cannot decrypt stored secrets', async (t) => {
  const persistence = new MemorySecrets();
  const first = new SecretsService(persistence, { keyPath: await keyPath(t) });
  const environment = await first.createEnvironment({ name: 'Keys' });
  const firstSecret = await first.createSecret(environment.id, { key: 'TOKEN', value: 'abc' });

  const second = new SecretsService(persistence, { keyPath: await keyPath(t) });
  const secondSecret = await second.createSecret(environment.id, { key: 'OTHER', value: 'xyz' });
  await assert.rejects(second.revealSecret(firstSecret.id), (error: unknown) => error instanceof HttpError && error.status === 500);
  await assert.rejects(first.revealSecret(secondSecret.id), (error: unknown) => error instanceof HttpError && error.status === 500);
});

test('agent token scopes can be updated in place and errors are validated', async (t) => {
  let clock = Date.parse('2026-11-30T00:00:00.000Z');
  const persistence = new MemorySecrets();
  const service = new SecretsService(persistence, { keyPath: await keyPath(t), now: () => clock });
  const environment = await service.createEnvironment({ name: 'Prod' });
  const created = await service.createToken({
    name: 'Agent',
    scopes: ['read:secrets', 'read:backlog'],
    environmentIds: [environment.id],
  });
  const before = persistence.tokensById.get(created.id)!;
  clock += 1_000;

  const updated = await service.updateToken(created.id, { scopes: ['write:models', 'read:graph'] });
  assert.deepEqual(updated.scopes, ['write:models', 'read:graph']);
  assert.deepEqual(updated.environmentIds, [environment.id]);
  assert.equal(updated.tokenPrefix, created.tokenPrefix);
  assert.equal(updated.createdAt, created.createdAt);
  assert.equal(updated.lastUsedAt, created.lastUsedAt);
  assert.equal(updated.expiresAt, created.expiresAt);
  assert.equal(updated.revokedAt, null);
  assert.equal('token' in updated, false);
  const after = persistence.tokensById.get(created.id)!;
  assert.equal(after.tokenHash, before.tokenHash);
  assert.equal(after.tokenPrefix, before.tokenPrefix);
  assert.equal(after.lastUsedAt, before.lastUsedAt);

  await service.authorize(created.token, 'write:models');
  await service.authorize(created.token, 'read:models');
  await service.authorize(created.token, 'read:graph');
  await assert.rejects(service.authorize(created.token, 'read:secrets'), (error: unknown) => error instanceof HttpError && error.status === 403);
  assert.deepEqual((await service.validateToken(created.token)).scopes, ['write:models', 'read:graph']);

  const other = await service.createEnvironment({ name: 'Other' });
  const moved = await service.updateToken(created.id, { environmentIds: [other.id] });
  assert.deepEqual(moved.environmentIds, [other.id]);
  assert.deepEqual(moved.scopes, ['write:models', 'read:graph']);

  await assert.rejects(service.updateToken(created.id, { scopes: ['not:a:scope'] }), (error: unknown) => error instanceof HttpError && error.status === 400);
  await assert.rejects(service.updateToken(created.id, { scopes: [] }), (error: unknown) => error instanceof HttpError && error.status === 400);
  await assert.rejects(service.updateToken(created.id, {}), (error: unknown) => error instanceof HttpError && error.status === 400);
  await assert.rejects(
    service.updateToken(created.id, { environmentIds: ['00000000-0000-4000-8000-000000000000'] }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
  await assert.rejects(
    service.updateToken('00000000-0000-4000-8000-000000000000', { scopes: ['read:secrets'] }),
    (error: unknown) => error instanceof HttpError && error.status === 404,
  );
  await assert.rejects(service.updateToken('not-an-id', { scopes: ['read:secrets'] }), (error: unknown) => error instanceof HttpError && error.status === 400);

  await service.revokeToken(created.id);
  await assert.rejects(
    service.updateToken(created.id, { scopes: ['read:secrets'] }),
    (error: unknown) => error instanceof HttpError && error.status === 409,
  );
});

test('PATCH /api/secrets/tokens/:id updates scopes immediately and audits the change', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'forge-secrets-http-'));
  const persistence = new MemorySecrets();
  const service = new SecretsService(persistence, { keyPath: join(directory, 'secrets.key') });
  const environment = await service.createEnvironment({ name: 'Prod' });
  const created = await service.createToken({
    name: 'Agent',
    scopes: ['read:secrets'],
    environmentIds: [environment.id],
  });
  const server = createApp({
    dbPath: join(directory, 'backlog.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: { ...openStore(join(directory, 'backlog.sqlite'), false), secrets: persistence },
    env: { AUTH_MODE: 'off' },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });

  const response = await fetch(`${base}/api/secrets/tokens/${created.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopes: ['read:secrets', 'write:models'] }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json() as { token: Record<string, unknown> };
  assert.deepEqual(payload.token.scopes, ['read:secrets', 'write:models']);
  assert.equal('token' in payload.token, false);
  assert.equal(JSON.stringify(payload).includes(created.token), false);

  await service.authorize(created.token, 'write:models');
  await service.authorize(created.token, 'read:models');
  await assert.rejects(service.authorize(created.token, 'read:backlog'), (error: unknown) => error instanceof HttpError && error.status === 403);

  const audit = (await service.audits()).find(record => record.action === 'token.scopes.update');
  assert.ok(audit);
  assert.equal(audit.tokenId, created.id);
  assert.equal(audit.keyCount, 2);
  assert.equal(audit.detail, 'read:secrets write:models');

  const revoked = await fetch(`${base}/api/secrets/tokens/${created.id}/revoke`, { method: 'POST' });
  assert.equal(revoked.status, 200);
  const blocked = await fetch(`${base}/api/secrets/tokens/${created.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopes: ['read:secrets'] }),
  });
  assert.equal(blocked.status, 409);
});

test('non-prod refuses the prod secrets key', () => {
  assert.throws(
    () => assertSecretsKeyAllowed('dev', prodSecretsKeyPath),
    /Refusing to use the prod secrets key/,
  );
  assert.doesNotThrow(() => assertSecretsKeyAllowed('dev', '/tmp/forge-local-secrets.key'));
  assert.doesNotThrow(() => assertSecretsKeyAllowed('prod', prodSecretsKeyPath));
});
