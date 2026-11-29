import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, id, object, text } from './validation.ts';
import type { VaultPersistence } from './vault-store.ts';

export const vaultIdleTimeoutMs = 15 * 60 * 1000;
const masterPasswordMin = 8;
const masterPasswordMax = 200;
const currentKdf = 'scrypt-v1';
const kdfOptions: Record<string, ScryptOptions> = {
  'scrypt-v1': { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
};

export interface VaultStatus {
  available: boolean;
  configured: boolean;
  unlocked: boolean;
  idleTimeoutMs: number;
}

export interface VaultEntry {
  id: string;
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface VaultEntryFields {
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
}

interface VaultSecret {
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
}

const entryFields = ['title', 'username', 'password', 'url', 'notes'];

function masterPassword(value: unknown, field = 'Master password'): string {
  if (typeof value !== 'string' || value.length < masterPasswordMin || value.length > masterPasswordMax) {
    throw new HttpError(400, `${field} must be ${masterPasswordMin} to ${masterPasswordMax} characters.`);
  }
  return value;
}

function deriveKey(password: string, salt: Buffer, kdf = currentKdf): Promise<Buffer> {
  const options = kdfOptions[kdf];
  if (!options) throw new HttpError(500, 'Unsupported vault key derivation.');
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function verifierFor(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex');
}

function sameVerifier(expectedHex: string, key: Buffer): boolean {
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = Buffer.from(verifierFor(key), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function encryptSecret(entryId: string, secret: VaultSecret, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(entryId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secret), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

function decryptSecret(entryId: string, encoded: string, key: Buffer): VaultSecret {
  let parsed: unknown;
  try {
    const payload = Buffer.from(encoded, 'base64');
    if (payload.length <= 28) throw new Error('short payload');
    const iv = payload.subarray(0, 12);
    const tag = payload.subarray(12, 28);
    const ciphertext = payload.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(entryId, 'utf8'));
    decipher.setAuthTag(tag);
    parsed = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
  } catch {
    throw new HttpError(500, 'Vault data could not be decrypted.');
  }
  const value = parsed as Partial<VaultSecret> | null;
  if (!value || typeof value !== 'object') throw new HttpError(500, 'Vault data could not be decrypted.');
  return {
    title: typeof value.title === 'string' ? value.title : '',
    username: typeof value.username === 'string' ? value.username : '',
    password: typeof value.password === 'string' ? value.password : '',
    url: typeof value.url === 'string' ? value.url : '',
    notes: typeof value.notes === 'string' ? value.notes : '',
  };
}

export function vaultEntryInput(value: unknown, partial = false): Partial<VaultEntryFields> {
  const body = object(value, entryFields);
  if (partial && Object.keys(body).length === 0) throw new HttpError(400, 'Provide at least one entry field.');
  const result: Partial<VaultEntryFields> = {};
  if (!partial || 'title' in body) result.title = text(body.title, 'Title', 200);
  if (!partial || 'username' in body) result.username = 'username' in body ? text(body.username, 'Username', 200, true) : '';
  if (!partial || 'password' in body) result.password = 'password' in body ? text(body.password, 'Password', 2000, true) : '';
  if (!partial || 'url' in body) result.url = 'url' in body ? text(body.url, 'URL', 2000, true) : '';
  if (!partial || 'notes' in body) result.notes = 'notes' in body ? text(body.notes, 'Notes', 5000, true) : '';
  return result;
}

function entryFrom(entry: { id: string; secret: string; createdAt: string; updatedAt: string }, key: Buffer): VaultEntry {
  const secret = decryptSecret(entry.id, entry.secret, key);
  return {
    id: entry.id,
    title: secret.title,
    username: secret.username,
    password: secret.password,
    url: secret.url,
    notes: secret.notes,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

export class VaultService {
  private persistence: VaultPersistence;
  private now: () => number;
  private idleTimeoutMs: number;
  private key: Buffer | null = null;
  private lastActivity = 0;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(persistence: VaultPersistence, options: { now?: () => number; idleTimeoutMs?: number } = {}) {
    this.persistence = persistence;
    this.now = options.now ?? (() => Date.now());
    this.idleTimeoutMs = options.idleTimeoutMs ?? vaultIdleTimeoutMs;
  }

  async status(): Promise<VaultStatus> {
    this.expire();
    const config = await this.persistence.config();
    return {
      available: true,
      configured: Boolean(config),
      unlocked: this.key !== null,
      idleTimeoutMs: this.idleTimeoutMs,
    };
  }

  async setup(value: unknown): Promise<VaultStatus> {
    const master = masterPassword(object(value, ['password']).password);
    if (await this.persistence.config()) throw new HttpError(409, 'A master password is already set.');
    const salt = randomBytes(16);
    const key = await deriveKey(master, salt);
    const now = new Date(this.now()).toISOString();
    try {
      await this.persistence.saveConfig({
        salt: salt.toString('base64'),
        verifier: verifierFor(key),
        kdf: currentKdf,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      key.fill(0);
      throw error;
    }
    this.setKey(key);
    return this.status();
  }

  async unlock(value: unknown): Promise<VaultStatus> {
    const master = masterPassword(object(value, ['password']).password);
    const config = await this.persistence.config();
    if (!config) throw new HttpError(409, 'Set a master password first.');
    const key = await deriveKey(master, Buffer.from(config.salt, 'base64'), config.kdf);
    if (!sameVerifier(config.verifier, key)) {
      key.fill(0);
      this.failures += 1;
      await delay(Math.min(1500, 200 * this.failures));
      throw new HttpError(401, 'Incorrect master password.');
    }
    this.failures = 0;
    this.setKey(key);
    return this.status();
  }

  lock(): VaultStatus {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.key) this.key.fill(0);
    this.key = null;
    this.lastActivity = 0;
    return { available: true, configured: true, unlocked: false, idleTimeoutMs: this.idleTimeoutMs };
  }

  keepAlive(): VaultStatus {
    const key = this.requireKey();
    key.fill(0);
    this.touch();
    return { available: true, configured: true, unlocked: true, idleTimeoutMs: this.idleTimeoutMs };
  }

  async entries(): Promise<VaultEntry[]> {
    const key = this.requireKey();
    try {
      const entries = await this.persistence.entries();
      this.touch();
      return entries.map(entry => entryFrom(entry, key))
        .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    } finally {
      key.fill(0);
    }
  }

  async create(input: unknown): Promise<VaultEntry> {
    const key = this.requireKey();
    try {
      const fields = vaultEntryInput(input) as VaultEntryFields;
      const entryId = randomUUID();
      const now = new Date(this.now()).toISOString();
      const secret: VaultSecret = {
        title: fields.title,
        username: fields.username,
        password: fields.password,
        url: fields.url,
        notes: fields.notes,
      };
      await this.persistence.createEntry({
        id: entryId,
        secret: encryptSecret(entryId, secret, key),
        createdAt: now,
        updatedAt: now,
      });
      this.touch();
      return { id: entryId, ...fields, createdAt: now, updatedAt: now };
    } finally {
      key.fill(0);
    }
  }

  async update(entryId: unknown, input: unknown): Promise<VaultEntry> {
    const key = this.requireKey();
    try {
      const target = id(entryId);
      const previous = await this.persistence.entry(target);
      if (!previous) throw new HttpError(404, 'Vault entry not found.');
      const patch = vaultEntryInput(input, true);
      const previousSecret = decryptSecret(previous.id, previous.secret, key);
      const secret: VaultSecret = {
        title: patch.title ?? previousSecret.title,
        username: patch.username ?? previousSecret.username,
        password: patch.password ?? previousSecret.password,
        url: patch.url ?? previousSecret.url,
        notes: patch.notes ?? previousSecret.notes,
      };
      const updatedAt = new Date(this.now()).toISOString();
      const updated = await this.persistence.updateEntry(target, {
        secret: encryptSecret(target, secret, key),
        updatedAt,
      });
      if (!updated) throw new HttpError(404, 'Vault entry not found.');
      this.touch();
      return entryFrom(updated, key);
    } finally {
      key.fill(0);
    }
  }

  async remove(entryId: unknown): Promise<void> {
    const key = this.requireKey();
    key.fill(0);
    const target = id(entryId);
    if (!(await this.persistence.deleteEntry(target))) throw new HttpError(404, 'Vault entry not found.');
    this.touch();
  }

  async changePassword(value: unknown): Promise<VaultStatus> {
    const body = object(value, ['currentPassword', 'newPassword']);
    const current = masterPassword(body.currentPassword, 'Current password');
    const next = masterPassword(body.newPassword, 'New password');
    const config = await this.persistence.config();
    if (!config) throw new HttpError(409, 'Set a master password first.');
    const oldKey = await deriveKey(current, Buffer.from(config.salt, 'base64'), config.kdf);
    if (!sameVerifier(config.verifier, oldKey)) {
      oldKey.fill(0);
      await delay(400);
      throw new HttpError(401, 'Current master password is incorrect.');
    }
    const salt = randomBytes(16);
    const newKey = await deriveKey(next, salt);
    try {
      const entries = await this.persistence.entries();
      const now = new Date(this.now()).toISOString();
      const secrets = entries.map(entry => ({
        id: entry.id,
        secret: encryptSecret(entry.id, decryptSecret(entry.id, entry.secret, oldKey), newKey),
        updatedAt: now,
      }));
      await this.persistence.replaceSecrets(secrets, {
        salt: salt.toString('base64'),
        verifier: verifierFor(newKey),
        kdf: currentKdf,
        createdAt: config.createdAt,
        updatedAt: now,
      });
    } catch (error) {
      newKey.fill(0);
      throw error;
    } finally {
      oldKey.fill(0);
    }
    this.setKey(newKey);
    return this.status();
  }

  private setKey(key: Buffer) {
    if (this.key) this.key.fill(0);
    this.key = key;
    this.touch();
  }

  private touch() {
    this.lastActivity = this.now();
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.lock(), this.idleTimeoutMs);
    this.timer.unref?.();
  }

  private expire() {
    if (this.key && this.now() - this.lastActivity > this.idleTimeoutMs) this.lock();
  }

  private requireKey(): Buffer {
    this.expire();
    if (!this.key) throw new HttpError(423, 'Vault is locked. Unlock it to continue.');
    return Buffer.from(this.key);
  }
}
