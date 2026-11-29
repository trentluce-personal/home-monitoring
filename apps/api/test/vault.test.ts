import { test } from 'node:test';
import { VaultService } from '../src/vault.ts';
import { HttpError } from '../src/validation.ts';
import type { StoredVaultEntry, VaultConfigRecord, VaultEntryUpdate, VaultPersistence, VaultSecretUpdate } from '../src/vault-store.ts';
import { assert } from './expected-v3.ts';

class MemoryVault implements VaultPersistence {
  configValue: VaultConfigRecord | null = null;
  entriesById = new Map<string, StoredVaultEntry>();

  async config() {
    return this.configValue ? { ...this.configValue } : null;
  }

  async saveConfig(config: VaultConfigRecord) {
    if (this.configValue) throw new Error('Config already exists.');
    this.configValue = { ...config };
  }

  async entries() {
    return [...this.entriesById.values()].map(entry => ({ ...entry }));
  }

  async entry(id: string) {
    const entry = this.entriesById.get(id);
    return entry ? { ...entry } : null;
  }

  async createEntry(entry: StoredVaultEntry) {
    this.entriesById.set(entry.id, { ...entry });
  }

  async updateEntry(id: string, update: VaultEntryUpdate) {
    const entry = this.entriesById.get(id);
    if (!entry) return null;
    const next = { ...entry, ...update };
    this.entriesById.set(id, next);
    return { ...next };
  }

  async deleteEntry(id: string) {
    return this.entriesById.delete(id);
  }

  async replaceSecrets(entries: VaultSecretUpdate[], config: VaultConfigRecord) {
    this.configValue = { ...config };
    for (const update of entries) {
      const entry = this.entriesById.get(update.id);
      if (entry) this.entriesById.set(update.id, { ...entry, secret: update.secret, updatedAt: update.updatedAt });
    }
  }
}

async function rejectsStatus(promise: Promise<unknown>, status: number) {
  await assert.rejects(promise, (error: unknown) => error instanceof HttpError && error.status === status);
}

const master = 'correct horse battery staple';

test('vault setup, lock, unlock and master password verification', async () => {
  const service = new VaultService(new MemoryVault());
  assert.deepEqual(await service.status(), { available: true, configured: false, unlocked: false, idleTimeoutMs: 15 * 60 * 1000 });

  const setup = await service.setup({ password: master });
  assert.equal(setup.configured, true);
  assert.equal(setup.unlocked, true);
  await rejectsStatus(service.setup({ password: master }), 409);

  const locked = service.lock();
  assert.equal(locked.unlocked, false);
  await rejectsStatus(service.entries(), 423);

  await rejectsStatus(service.unlock({ password: 'not the password' }), 401);
  const unlocked = await service.unlock({ password: master });
  assert.equal(unlocked.unlocked, true);
  assert.deepEqual(await service.entries(), []);
});

test('vault entry CRUD encrypts secrets at rest and preserves omitted fields', async () => {
  const persistence = new MemoryVault();
  const service = new VaultService(persistence);
  await service.setup({ password: master });

  const created = await service.create({
    title: '  Home router  ',
    username: 'admin',
    password: 'hunter2',
    url: 'https://router.local',
    notes: 'LAN only',
  });
  assert.match(created.id, /^[a-f0-9-]{36}$/);
  assert.equal(created.title, 'Home router');
  assert.equal(created.password, 'hunter2');

  const stored = persistence.entriesById.get(created.id);
  assert.ok(stored);
  const raw = Buffer.from(stored.secret, 'base64').toString('utf8');
  assert.equal(raw.includes('Home router'), false);
  assert.equal(raw.includes('hunter2'), false);
  assert.equal(raw.includes('admin'), false);

  assert.deepEqual(await service.entries(), [created]);

  const updated = await service.update(created.id, { title: 'Router', password: 'hunter3' });
  assert.equal(updated.title, 'Router');
  assert.equal(updated.username, 'admin');
  assert.equal(updated.password, 'hunter3');
  assert.equal(updated.url, 'https://router.local');
  assert.equal(updated.notes, 'LAN only');
  assert.equal(updated.createdAt, created.createdAt);

  await service.remove(created.id);
  assert.deepEqual(await service.entries(), []);
  await rejectsStatus(service.remove(created.id), 404);
  await rejectsStatus(service.update(created.id, { title: 'Gone' }), 404);
});

test('vault idle timeout locks the vault and clears access', async () => {
  let clock = 1_000;
  const service = new VaultService(new MemoryVault(), { now: () => clock, idleTimeoutMs: 500 });
  await service.setup({ password: master });
  await service.create({ title: 'Entry' });

  clock += 400;
  assert.equal((await service.entries()).length, 1);

  clock += 501;
  await rejectsStatus(service.entries(), 423);
  assert.equal((await service.status()).unlocked, false);
});

test('vault change master password re-encrypts entries and rejects the old password', async () => {
  const service = new VaultService(new MemoryVault());
  await service.setup({ password: master });
  const created = await service.create({ title: 'Mail', username: 'me', password: 'secret' });

  await service.changePassword({ currentPassword: master, newPassword: 'a different master password' });
  service.lock();
  await rejectsStatus(service.unlock({ password: master }), 401);
  await service.unlock({ password: 'a different master password' });

  const [entry] = await service.entries();
  assert.deepEqual(entry, { ...created, updatedAt: entry!.updatedAt });
  assert.equal(entry!.password, 'secret');
});

test('vault input validation rejects unknown, blank and oversized fields', async () => {
  const service = new VaultService(new MemoryVault());
  await service.setup({ password: master });

  await rejectsStatus(service.create({ title: 'Entry', extra: true }), 400);
  await rejectsStatus(service.create({ title: '   ' }), 400);
  await rejectsStatus(service.create({ title: 'Entry', notes: 'x'.repeat(5001) }), 400);
  await rejectsStatus(service.update('not-a-uuid', { title: 'Entry' }), 400);
});

test('vault rejects short master passwords and unknown master password fields', async () => {
  const service = new VaultService(new MemoryVault());
  await rejectsStatus(service.setup({ password: 'short' }), 400);
  await rejectsStatus(service.setup({ password: master, extra: true }), 400);
  await rejectsStatus(service.setup({ password: 'x'.repeat(201) }), 400);
  await service.setup({ password: master });
  await rejectsStatus(service.changePassword({ currentPassword: master, newPassword: 'short' }), 400);
  await rejectsStatus(service.changePassword({ currentPassword: master, newPassword: 'long enough password', extra: true }), 400);
});
