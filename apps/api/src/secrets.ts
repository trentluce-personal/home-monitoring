import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AgentTokenRecord, SecretAuditRecord, SecretEnvironment, SecretRecord, SecretsPersistence } from './secrets-store.ts';
import { HttpError, id, text } from './validation.ts';

export const secretScopes = ['read:secrets', 'read:backlog', 'write:backlog', 'read:models', 'read:graph', 'read:release', 'release:operate', 'read:host', 'host:operate', 'read:browser', 'browser:use', 'browser:prod'] as const;
export type SecretScope = typeof secretScopes[number];

const defaultTokenScopes = ['read:secrets', 'read:backlog', 'write:backlog', 'read:models', 'read:graph'] as const;

function scopeSatisfies(granted: string[], required: SecretScope): boolean {
  return granted.includes(required)
    || (required === 'read:backlog' && granted.includes('write:backlog'))
    || (required === 'read:release' && granted.includes('release:operate'))
    || (required === 'read:host' && granted.includes('host:operate'))
    || (required === 'read:browser' && (granted.includes('browser:use') || granted.includes('browser:prod')));
}
export type SecretEnvFormat = 'dotenv' | 'shell';

export interface SecretEnvironmentView {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface SecretMetadata {
  id: string;
  environmentId: string;
  key: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface SecretValue extends SecretMetadata {
  value: string;
}

export interface AgentTokenView {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  environmentIds: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface AgentTokenCreated extends AgentTokenView {
  token: string;
}

export interface SecretsServiceOptions {
  keyPath: string;
  now?: () => number;
  newId?: () => string;
}

const maxSecretValue = 64 * 1024;
const authAad = 'forge-secret:';

function environmentView(record: SecretEnvironment): SecretEnvironmentView {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function metadata(record: SecretRecord): SecretMetadata {
  return {
    id: record.id,
    environmentId: record.environmentId,
    key: record.key,
    description: record.description,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function tokenView(record: AgentTokenRecord): AgentTokenView {
  return {
    id: record.id,
    name: record.name,
    tokenPrefix: record.tokenPrefix,
    scopes: [...record.scopes],
    environmentIds: [...record.environmentIds],
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
  };
}

function environmentName(value: unknown): string {
  return text(value, 'Environment name', 80);
}

function description(value: unknown): string {
  return value === undefined ? '' : text(value, 'Description', 500, true);
}

function secretKey(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'Secret key is required.');
  const key = value.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) {
    throw new HttpError(400, 'Secret key must start with a letter or underscore and contain only letters, numbers, and underscores.');
  }
  return key;
}

function secretValue(value: unknown): string {
  if (typeof value !== 'string' || value.length > maxSecretValue) {
    throw new HttpError(400, `Secret value must be text of at most ${maxSecretValue} characters.`);
  }
  return value;
}

function tokenName(value: unknown): string {
  return text(value, 'Token name', 80);
}

function tokenSaveSecret(value: unknown): { environmentId: string; key: string } | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'saveAsSecret must be an object.');
  }
  const input = value as { environmentId?: unknown; key?: unknown };
  const environmentId = id(input.environmentId);
  if (typeof input.key !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(input.key)) {
    throw new HttpError(400, 'Secret key must start with an uppercase letter and contain only uppercase letters, numbers, and underscores.');
  }
  return { environmentId, key: input.key };
}

function tokenScopes(value: unknown): string[] {
  if (value === undefined) return [...defaultTokenScopes];
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, 'Provide at least one token scope.');
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !secretScopes.includes(item as SecretScope)) {
      throw new HttpError(400, 'Unknown token scope.');
    }
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

function tokenEnvironments(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'environmentIds must be an array.');
  const result: string[] = [];
  for (const item of value) {
    const environmentId = id(item);
    if (!result.includes(environmentId)) result.push(environmentId);
  }
  return result;
}

function expiry(value: unknown, now: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new HttpError(400, 'Expiry must be an ISO-8601 timestamp.');
  const date = new Date(value);
  if (date.getTime() <= now) throw new HttpError(400, 'Expiry must be in the future.');
  return date.toISOString();
}

function safeDotenv(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]*$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function formatDotenv(entries: { key: string; value: string }[]): string {
  if (!entries.length) return '';
  return entries
    .slice()
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(entry => `${entry.key}=${safeDotenv(entry.value)}`)
    .join('\n') + '\n';
}

export function formatShell(entries: { key: string; value: string }[]): string {
  if (!entries.length) return '';
  return entries
    .slice()
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(entry => `export ${entry.key}=${shellQuote(entry.value)}`)
    .join('\n') + '\n';
}

export function parseEnv(text: string): { key: string; value: string }[] {
  const values = new Map<string, string>();
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trimStart();
    const equals = line.indexOf('=');
    if (equals <= 0) throw new HttpError(400, 'Invalid .env line.');
    const key = secretKey(line.slice(0, equals).trim());
    let value = line.slice(equals + 1);
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\([nrt"\\])/g, (_, character: string) => {
        if (character === 'n') return '\n';
        if (character === 'r') return '\r';
        if (character === 't') return '\t';
        if (character === '"') return '"';
        return '\\';
      });
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      value = value.trim();
    }
    values.set(key, value);
  }
  return [...values.entries()].map(([key, value]) => ({ key, value }));
}

export class SecretsService {
  private persistence: SecretsPersistence;
  private keyPath: string;
  private now: () => number;
  private newId: () => string;
  private keyPromise: Promise<Buffer> | undefined;

  constructor(persistence: SecretsPersistence, options: SecretsServiceOptions) {
    this.persistence = persistence;
    this.keyPath = options.keyPath;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private async loadKey(): Promise<Buffer> {
    if (!this.keyPath) throw new HttpError(503, 'Secrets storage is not configured on this server.');
    if (!this.keyPromise) {
      this.keyPromise = (async () => {
        try {
          const existing = await readFile(this.keyPath);
          if (existing.length === 32) return existing;
          throw new HttpError(500, 'The secrets key is invalid.');
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new HttpError(500, 'Could not read the secrets key.');
        }
        const generated = randomBytes(32);
        try {
          await mkdir(dirname(this.keyPath), { recursive: true });
          await writeFile(this.keyPath, generated, { mode: 0o600, flag: 'wx' });
          return generated;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            const existing = await readFile(this.keyPath);
            if (existing.length === 32) return existing;
          }
          throw new HttpError(500, 'Could not create the secrets key.');
        }
      })().catch((error) => {
        this.keyPromise = undefined;
        throw error;
      });
    }
    return this.keyPromise;
  }

  private seal(secretId: string, value: string, key: Buffer): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(authAad + secretId, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
  }

  private open(secretId: string, encoded: string, key: Buffer): string {
    try {
      const payload = Buffer.from(encoded, 'base64');
      if (payload.length <= 28) throw new Error('short payload');
      const iv = payload.subarray(0, 12);
      const tag = payload.subarray(12, 28);
      const ciphertext = payload.subarray(28);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(authAad + secretId, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      throw new HttpError(500, 'Secret data could not be decrypted.');
    }
  }

  async environments(): Promise<SecretEnvironmentView[]> {
    return (await this.persistence.environments()).map(environmentView);
  }

  async createEnvironment(input: { name?: unknown; description?: unknown }): Promise<SecretEnvironmentView> {
    const name = environmentName(input.name);
    const nameKey = name.toLowerCase();
    const existing = await this.persistence.environments();
    if (existing.some(environment => environment.nameKey === nameKey)) throw new HttpError(400, 'An environment with that name already exists.');
    const timestamp = this.timestamp();
    const record: SecretEnvironment = {
      id: this.newId(),
      name,
      nameKey,
      description: description(input.description),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    return environmentView(await this.persistence.createEnvironment(record));
  }

  async updateEnvironment(environmentId: string, input: { name?: unknown; description?: unknown }): Promise<SecretEnvironmentView> {
    const existing = await this.persistence.environment(id(environmentId));
    if (!existing) throw new HttpError(404, 'Environment not found.');
    const name = input.name === undefined ? existing.name : environmentName(input.name);
    const nameKey = name.toLowerCase();
    const siblings = await this.persistence.environments();
    if (siblings.some(environment => environment.id !== existing.id && environment.nameKey === nameKey)) {
      throw new HttpError(400, 'An environment with that name already exists.');
    }
    const updated = await this.persistence.updateEnvironment({
      ...existing,
      name,
      nameKey,
      description: input.description === undefined ? existing.description : description(input.description),
      updatedAt: this.timestamp(),
    });
    if (!updated) throw new HttpError(404, 'Environment not found.');
    return environmentView(updated);
  }

  async deleteEnvironment(environmentId: string): Promise<void> {
    if (!(await this.persistence.deleteEnvironment(id(environmentId)))) throw new HttpError(404, 'Environment not found.');
  }

  async secrets(environmentId: string): Promise<SecretMetadata[]> {
    const environment = await this.persistence.environment(id(environmentId));
    if (!environment) throw new HttpError(404, 'Environment not found.');
    return (await this.persistence.secrets(environment.id)).map(metadata);
  }

  async secretMetadata(secretId: string): Promise<SecretMetadata> {
    const record = await this.persistence.secret(id(secretId));
    if (!record) throw new HttpError(404, 'Secret not found.');
    return metadata(record);
  }

  async revealSecret(secretId: string): Promise<SecretValue> {
    const record = await this.persistence.secret(id(secretId));
    if (!record) throw new HttpError(404, 'Secret not found.');
    return { ...metadata(record), value: this.open(record.id, record.valueCiphertext, await this.loadKey()) };
  }

  async createSecret(environmentId: string, input: { key?: unknown; value?: unknown; description?: unknown }): Promise<SecretMetadata> {
    const environment = await this.persistence.environment(id(environmentId));
    if (!environment) throw new HttpError(404, 'Environment not found.');
    const key = secretKey(input.key);
    const keyKey = `${environment.id}:${key.toLowerCase()}`;
    const siblings = await this.persistence.secrets(environment.id);
    if (siblings.some(secret => secret.keyKey === keyKey)) throw new HttpError(400, 'A secret with that key already exists.');
    const timestamp = this.timestamp();
    const secretId = this.newId();
    const record: SecretRecord = {
      id: secretId,
      environmentId: environment.id,
      key,
      keyKey,
      valueCiphertext: this.seal(secretId, secretValue(input.value), await this.loadKey()),
      description: description(input.description),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    return metadata(await this.persistence.createSecret(record));
  }

  async updateSecret(secretId: string, input: { key?: unknown; value?: unknown; description?: unknown }): Promise<SecretMetadata> {
    const existing = await this.persistence.secret(id(secretId));
    if (!existing) throw new HttpError(404, 'Secret not found.');
    const key = input.key === undefined ? existing.key : secretKey(input.key);
    const keyKey = `${existing.environmentId}:${key.toLowerCase()}`;
    const siblings = await this.persistence.secrets(existing.environmentId);
    if (siblings.some(secret => secret.id !== existing.id && secret.keyKey === keyKey)) {
      throw new HttpError(400, 'A secret with that key already exists.');
    }
    const updated = await this.persistence.updateSecret({
      ...existing,
      key,
      keyKey,
      valueCiphertext: input.value === undefined ? existing.valueCiphertext : this.seal(existing.id, secretValue(input.value), await this.loadKey()),
      description: input.description === undefined ? existing.description : description(input.description),
      updatedAt: this.timestamp(),
    });
    if (!updated) throw new HttpError(404, 'Secret not found.');
    return metadata(updated);
  }

  async deleteSecret(secretId: string): Promise<void> {
    if (!(await this.persistence.deleteSecret(id(secretId)))) throw new HttpError(404, 'Secret not found.');
  }

  async exportEnvironment(environmentId: string, format: SecretEnvFormat = 'dotenv'): Promise<string> {
    const environment = await this.persistence.environment(id(environmentId));
    if (!environment) throw new HttpError(404, 'Environment not found.');
    const key = await this.loadKey();
    const entries = (await this.persistence.secrets(environment.id)).map(secret => ({
      key: secret.key,
      value: this.open(secret.id, secret.valueCiphertext, key),
    }));
    return format === 'shell' ? formatShell(entries) : formatDotenv(entries);
  }

  async importEnvironment(environmentId: string, value: unknown): Promise<SecretMetadata[]> {
    const environment = await this.persistence.environment(id(environmentId));
    if (!environment) throw new HttpError(404, 'Environment not found.');
    const entries = parseEnv(secretValue(value));
    const key = await this.loadKey();
    const timestamp = this.timestamp();
    const records: SecretRecord[] = entries.map(entry => {
      const secretId = this.newId();
      return {
        id: secretId,
        environmentId: environment.id,
        key: entry.key,
        keyKey: `${environment.id}:${entry.key.toLowerCase()}`,
        valueCiphertext: this.seal(secretId, entry.value, key),
        description: '',
        createdAt: timestamp,
        updatedAt: timestamp,
      };
    });
    return (await this.persistence.replaceSecrets(environment.id, records)).map(metadata);
  }

  async tokens(): Promise<AgentTokenView[]> {
    return (await this.persistence.tokens()).map(tokenView);
  }

  async createToken(input: { name?: unknown; scopes?: unknown; environmentIds?: unknown; expiresAt?: unknown; saveAsSecret?: { environmentId?: unknown; key?: unknown } }): Promise<AgentTokenCreated> {
    const timestamp = this.timestamp();
    const environments = await this.persistence.environments();
    const saveAsSecret = tokenSaveSecret(input.saveAsSecret);
    const environmentIds = tokenEnvironments(input.environmentIds);
    for (const environmentId of environmentIds) {
      if (!environments.some(environment => environment.id === environmentId)) throw new HttpError(400, 'Environment does not exist.');
    }
    if (saveAsSecret) {
      if (!environments.some(environment => environment.id === saveAsSecret.environmentId)) {
        throw new HttpError(400, 'Secret environment does not exist.');
      }
      if (environmentIds.length && !environmentIds.includes(saveAsSecret.environmentId)) {
        environmentIds.push(saveAsSecret.environmentId);
      }
    }
    const name = tokenName(input.name);
    const token = `fsk_${randomBytes(32).toString('base64url')}`;
    const record: AgentTokenRecord = {
      id: this.newId(),
      name,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      tokenPrefix: token.slice(0, 12),
      scopes: tokenScopes(input.scopes),
      environmentIds,
      createdAt: timestamp,
      lastUsedAt: null,
      expiresAt: expiry(input.expiresAt, this.now()),
      revokedAt: null,
    };
    const created = await this.persistence.createToken(record);
    if (saveAsSecret) {
      try {
        await this.createSecret(saveAsSecret.environmentId, {
          key: saveAsSecret.key,
          value: token,
          description: `Agent token ${name}`,
        });
      } catch (error) {
        await this.persistence.deleteToken(created.id).catch(() => undefined);
        throw error instanceof HttpError ? error : new HttpError(500, 'Could not save the token as a secret.');
      }
      await this.audit({ actor: 'ui', environmentId: saveAsSecret.environmentId, action: 'secret.create', keyCount: 1 });
    }
    return { ...tokenView(created), token };
  }

  async revokeToken(tokenId: string): Promise<AgentTokenView> {
    const updated = await this.persistence.updateToken(id(tokenId), { revokedAt: this.timestamp() });
    if (!updated) throw new HttpError(404, 'Agent token not found.');
    return tokenView(updated);
  }

  async deleteToken(tokenId: string): Promise<void> {
    if (!(await this.persistence.deleteToken(id(tokenId)))) throw new HttpError(404, 'Agent token not found.');
  }

  async validateToken(token: unknown): Promise<AgentTokenRecord> {
    if (typeof token !== 'string' || !token.startsWith('fsk_')) throw new HttpError(401, 'Invalid agent token.');
    const record = await this.persistence.tokenByHash(createHash('sha256').update(token).digest('hex'));
    if (!record) throw new HttpError(401, 'Invalid agent token.');
    if (record.revokedAt) throw new HttpError(401, 'Agent token was revoked.');
    if (record.expiresAt && Date.parse(record.expiresAt) <= this.now()) throw new HttpError(401, 'Agent token expired.');
    const touched = await this.persistence.updateToken(record.id, { lastUsedAt: this.timestamp() });
    return touched ?? record;
  }

  async authorize(token: unknown, scope: SecretScope, environmentId?: string): Promise<AgentTokenRecord> {
    const record = await this.validateToken(token);
    if (!scopeSatisfies(record.scopes, scope)) throw new HttpError(403, 'Agent token does not allow this scope.');
    if (scope === 'read:secrets' && environmentId && record.environmentIds.length && !record.environmentIds.includes(environmentId)) {
      throw new HttpError(403, 'Agent token does not allow this environment.');
    }
    return record;
  }

  async tokenStatus(token: unknown): Promise<AgentTokenView> {
    return tokenView(await this.validateToken(token));
  }

  async audit(record: { actor: string; tokenId?: string | null; environmentId?: string | null; action: string; keyCount?: number; ip?: string; userAgent?: string }): Promise<void> {
    await this.persistence.audit({
      id: this.newId(),
      actor: record.actor,
      tokenId: record.tokenId ?? null,
      environmentId: record.environmentId ?? null,
      action: record.action,
      keyCount: record.keyCount ?? 0,
      ip: record.ip ?? '',
      userAgent: record.userAgent ?? '',
      createdAt: this.timestamp(),
    });
  }

  async audits(limit = 100): Promise<SecretAuditRecord[]> {
    return this.persistence.audits(Math.min(200, Math.max(1, limit)));
  }
}
