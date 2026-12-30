import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { AgentTokenPatch, AgentTokenRecord, SecretAuditRecord, SecretEnvironment, SecretRecord, SecretsPersistence } from './secrets-store.ts';
import { HttpError, id, text } from './validation.ts';

export const secretScopes = ['read:secrets', 'read:backlog', 'write:backlog', 'read:models', 'write:models', 'read:config', 'write:config', 'read:graph', 'read:release', 'release:operate', 'read:host', 'host:operate', 'read:browser', 'browser:use', 'browser:prod'] as const;
export type SecretScope = typeof secretScopes[number];

export const defaultTokenScopes = [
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
] as const;

function scopeSatisfies(granted: string[], required: SecretScope): boolean {
  return granted.includes(required)
    || (required === 'read:backlog' && granted.includes('write:backlog'))
    || (required === 'read:models' && granted.includes('write:models'))
    || (required === 'read:config' && granted.includes('write:config'))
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
  shared: boolean;
  source: string | null;
  syncedAt: string | null;
  canShare: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SecretValue extends SecretMetadata {
  value: string;
}

export interface SharedSecretEntry {
  key: string;
  value: string;
  description: string;
  updatedAt: string;
}

export interface SharedSecretsExport {
  environment: { id: string; name: string; description: string } | null;
  secrets: SharedSecretEntry[];
}

export interface SharedSecretsApplyResult {
  environmentId: string;
  synced: number;
  deleted: number;
  skipped: number;
  conflicts: string[];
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
  canShare?: boolean;
  now?: () => number;
  newId?: () => string;
}

const maxSecretValue = 64 * 1024;
const authAad = 'forge-secret:';
const sharedEnvironmentName = 'Forge';

export const prodSecretsKeyPath = '/var/lib/forge/secrets.key';

export function assertSecretsKeyAllowed(environment: string, keyPath: string): void {
  if (environment === 'prod') return;
  if (resolve(keyPath) === resolve(prodSecretsKeyPath)) {
    throw new Error(
      `Refusing to use the prod secrets key in ${environment}; set SECRETS_KEY_PATH to a non-production key path.`,
    );
  }
}

// Keep in sync with scripts/backfill-shared-secrets.mjs and the web UI list.
export const sharedSecretKeys = [
  'GITHUB_TOKEN',
  'GITHUB_PUSH_TOKEN',
  'DEEP_INFRA_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'FORGE_ACCESS_CLIENT_ID',
  'FORGE_ACCESS_CLIENT_SECRET',
] as const;
const sharedSecretKeySet = new Set<string>(sharedSecretKeys);

function environmentView(record: SecretEnvironment): SecretEnvironmentView {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function metadata(record: SecretRecord, canShare: boolean): SecretMetadata {
  return {
    id: record.id,
    environmentId: record.environmentId,
    key: record.key,
    description: record.description,
    shared: record.shared === true,
    source: record.source ?? null,
    syncedAt: record.syncedAt ?? null,
    canShare,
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

function sharedFlag(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new HttpError(400, 'shared must be a boolean.');
  return value;
}

function isForgeEnvironment(environment: SecretEnvironment): boolean {
  return environment.name.toLowerCase() === sharedEnvironmentName.toLowerCase();
}

function assertShareable(canShare: boolean, environment: SecretEnvironment, key: string, value: string): void {
  if (!canShare) throw new HttpError(400, 'Shared secrets can only be created in prod.');
  if (!isForgeEnvironment(environment)) throw new HttpError(400, 'Only the Forge environment supports shared secrets.');
  if (value.startsWith('fsk_')) {
    throw new HttpError(400, 'App tokens cannot be shared because they are environment-specific.');
  }
  if (!sharedSecretKeySet.has(key.toUpperCase())) throw new HttpError(400, 'Only agent-facing keys can be shared.');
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
  private canShare: boolean;
  private now: () => number;
  private newId: () => string;
  private keyPromise: Promise<Buffer> | undefined;

  constructor(persistence: SecretsPersistence, options: SecretsServiceOptions) {
    this.persistence = persistence;
    this.keyPath = options.keyPath;
    this.canShare = options.canShare === true;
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
    return (await this.persistence.secrets(environment.id)).map(record => metadata(record, this.canShare));
  }

  async secretMetadata(secretId: string): Promise<SecretMetadata> {
    const record = await this.persistence.secret(id(secretId));
    if (!record) throw new HttpError(404, 'Secret not found.');
    return metadata(record, this.canShare);
  }

  async revealSecret(secretId: string): Promise<SecretValue> {
    const record = await this.persistence.secret(id(secretId));
    if (!record) throw new HttpError(404, 'Secret not found.');
    return { ...metadata(record, this.canShare), value: this.open(record.id, record.valueCiphertext, await this.loadKey()) };
  }

  async createSecret(environmentId: string, input: { key?: unknown; value?: unknown; description?: unknown; shared?: unknown }): Promise<SecretMetadata> {
    const environment = await this.persistence.environment(id(environmentId));
    if (!environment) throw new HttpError(404, 'Environment not found.');
    const key = secretKey(input.key);
    const keyKey = `${environment.id}:${key.toLowerCase()}`;
    const siblings = await this.persistence.secrets(environment.id);
    if (siblings.some(secret => secret.keyKey === keyKey)) throw new HttpError(400, 'A secret with that key already exists.');
    const value = secretValue(input.value);
    const shared = sharedFlag(input.shared) ?? false;
    if (shared) assertShareable(this.canShare, environment, key, value);
    const timestamp = this.timestamp();
    const secretId = this.newId();
    const record: SecretRecord = {
      id: secretId,
      environmentId: environment.id,
      key,
      keyKey,
      valueCiphertext: this.seal(secretId, value, await this.loadKey()),
      description: description(input.description),
      shared,
      source: null,
      syncedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    return metadata(await this.persistence.createSecret(record), this.canShare);
  }

  async updateSecret(secretId: string, input: { key?: unknown; value?: unknown; description?: unknown; shared?: unknown }): Promise<SecretMetadata> {
    const existing = await this.persistence.secret(id(secretId));
    if (!existing) throw new HttpError(404, 'Secret not found.');
    if (existing.source === 'prod' && !this.canShare) throw new HttpError(403, 'Managed in prod');
    const environment = await this.persistence.environment(existing.environmentId);
    if (!environment) throw new HttpError(404, 'Environment not found.');
    const key = input.key === undefined ? existing.key : secretKey(input.key);
    const keyKey = `${existing.environmentId}:${key.toLowerCase()}`;
    const siblings = await this.persistence.secrets(existing.environmentId);
    if (siblings.some(secret => secret.id !== existing.id && secret.keyKey === keyKey)) {
      throw new HttpError(400, 'A secret with that key already exists.');
    }
    const keyBuffer = await this.loadKey();
    const value = input.value === undefined ? null : secretValue(input.value);
    const shared = sharedFlag(input.shared) ?? existing.shared;
    if (shared) assertShareable(this.canShare, environment, key, value ?? this.open(existing.id, existing.valueCiphertext, keyBuffer));
    const updated = await this.persistence.updateSecret({
      ...existing,
      key,
      keyKey,
      valueCiphertext: value === null ? existing.valueCiphertext : this.seal(existing.id, value, keyBuffer),
      description: input.description === undefined ? existing.description : description(input.description),
      shared,
      source: existing.source,
      syncedAt: existing.syncedAt,
      updatedAt: this.timestamp(),
    });
    if (!updated) throw new HttpError(404, 'Secret not found.');
    return metadata(updated, this.canShare);
  }

  async deleteSecret(secretId: string): Promise<void> {
    const existing = await this.persistence.secret(id(secretId));
    if (!existing) throw new HttpError(404, 'Secret not found.');
    if (existing.source === 'prod' && !this.canShare) throw new HttpError(403, 'Managed in prod');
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
    if (!this.canShare && isForgeEnvironment(environment)) {
      throw new HttpError(403, 'Managed in prod');
    }
    const entries = parseEnv(secretValue(value));
    const key = await this.loadKey();
    const timestamp = this.timestamp();
    const existing = await this.persistence.secrets(environment.id);
    const existingByKey = new Map(existing.map(record => [record.key.toLowerCase(), record]));
    const preserveSharing = this.canShare && isForgeEnvironment(environment);
    const records: SecretRecord[] = entries.map(entry => {
      const secretId = this.newId();
      const prior = existingByKey.get(entry.key.toLowerCase());
      return {
        id: secretId,
        environmentId: environment.id,
        key: entry.key,
        keyKey: `${environment.id}:${entry.key.toLowerCase()}`,
        valueCiphertext: this.seal(secretId, entry.value, key),
        description: '',
        shared: preserveSharing && prior?.shared === true && sharedSecretKeySet.has(entry.key.toUpperCase()),
        source: prior?.source ?? null,
        syncedAt: prior?.syncedAt ?? null,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
    });
    return (await this.persistence.replaceSecrets(environment.id, records)).map(record => metadata(record, this.canShare));
  }

  async lastSharedSyncAt(): Promise<string | null> {
    const audits = await this.persistence.audits(200);
    const auditSync = audits.find(record => record.action === 'sync')?.createdAt ?? null;
    const environment = (await this.persistence.environments()).find(isForgeEnvironment);
    const recordSync = environment
      ? (await this.persistence.secrets(environment.id))
        .filter(record => record.source === 'prod' && record.syncedAt)
        .reduce<string | null>((latest, record) => {
          const value = record.syncedAt as string;
          return latest === null || value > latest ? value : latest;
        }, null)
      : null;
    if (auditSync === null) return recordSync;
    if (recordSync === null) return auditSync;
    return auditSync > recordSync ? auditSync : recordSync;
  }

  async exportSharedSecrets(): Promise<SharedSecretsExport> {
    if (!this.canShare) throw new HttpError(403, 'Shared secret export is only available in prod.');
    const environment = (await this.persistence.environments()).find(isForgeEnvironment);
    if (!environment) return { environment: null, secrets: [] };
    const key = await this.loadKey();
    const secrets: SharedSecretEntry[] = [];
    for (const record of await this.persistence.secrets(environment.id)) {
      if (record.shared !== true || !sharedSecretKeySet.has(record.key.toUpperCase())) continue;
      const value = this.open(record.id, record.valueCiphertext, key);
      if (value.startsWith('fsk_')) continue;
      secrets.push({ key: record.key, value, description: record.description, updatedAt: record.updatedAt });
    }
    return {
      environment: { id: environment.id, name: environment.name, description: environment.description },
      secrets,
    };
  }

  async applySharedSecrets(entries: SharedSecretEntry[], options: { deleteMissing?: boolean } = {}): Promise<SharedSecretsApplyResult> {
    if (this.canShare) throw new HttpError(400, 'Shared secret sync is only available in dev.');
    if (!Array.isArray(entries)) throw new HttpError(400, 'Shared secret export must be an array.');
    const incoming = new Map<string, SharedSecretEntry>();
    let skipped = 0;
    for (const entry of entries) {
      if (!entry || typeof entry.key !== 'string' || typeof entry.value !== 'string') {
        skipped += 1;
        continue;
      }
      try {
        const key = secretKey(entry.key);
        if (!sharedSecretKeySet.has(key.toUpperCase())) {
          skipped += 1;
          continue;
        }
        const value = secretValue(entry.value);
        if (value.startsWith('fsk_')) {
          skipped += 1;
          continue;
        }
        incoming.set(key.toLowerCase(), {
          key,
          value,
          description: description(entry.description),
          updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
        });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        skipped += 1;
      }
    }
    const deleteMissing = options.deleteMissing ?? incoming.size > 0;
    const environment = (await this.persistence.environments()).find(isForgeEnvironment)
      ?? await this.persistence.createEnvironment({
        id: this.newId(),
        name: sharedEnvironmentName,
        nameKey: sharedEnvironmentName.toLowerCase(),
        description: '',
        createdAt: this.timestamp(),
        updatedAt: this.timestamp(),
      });
    const existing = await this.persistence.secrets(environment.id);
    const byKey = new Map(existing.map(record => [record.key.toLowerCase(), record]));
    const keyBuffer = await this.loadKey();
    const timestamp = this.timestamp();
    let synced = 0;
    let deleted = 0;
    const conflicts: string[] = [];
    for (const [keyKey, entry] of incoming) {
      const record = byKey.get(keyKey);
      if (record) {
        if (record.source !== 'prod') {
          conflicts.push(record.key);
          console.warn(`[shared-secrets] overwriting dev-local secret ${entry.key} with the prod shared copy.`);
        }
        await this.persistence.updateSecret({
          ...record,
          key: entry.key,
          keyKey: `${environment.id}:${keyKey}`,
          valueCiphertext: this.seal(record.id, entry.value, keyBuffer),
          description: entry.description,
          shared: true,
          source: 'prod',
          syncedAt: timestamp,
          updatedAt: timestamp,
        });
      } else {
        const secretId = this.newId();
        await this.persistence.createSecret({
          id: secretId,
          environmentId: environment.id,
          key: entry.key,
          keyKey: `${environment.id}:${keyKey}`,
          valueCiphertext: this.seal(secretId, entry.value, keyBuffer),
          description: entry.description,
          shared: true,
          source: 'prod',
          syncedAt: timestamp,
          updatedAt: timestamp,
          createdAt: timestamp,
        });
      }
      synced += 1;
    }
    if (deleteMissing && (incoming.size > 0 || entries.length === 0)) {
      for (const record of existing) {
        if (record.source !== 'prod') continue;
        if (incoming.has(record.key.toLowerCase())) continue;
        await this.persistence.deleteSecret(record.id);
        deleted += 1;
      }
    }
    return { environmentId: environment.id, synced, deleted, skipped, conflicts };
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

  async updateToken(tokenId: string, input: { scopes?: unknown; environmentIds?: unknown }): Promise<AgentTokenView> {
    const existing = await this.persistence.token(id(tokenId));
    if (!existing) throw new HttpError(404, 'Agent token not found.');
    if (existing.revokedAt) throw new HttpError(409, 'Revoked tokens cannot be edited.');
    if (input.scopes === undefined && input.environmentIds === undefined) {
      throw new HttpError(400, 'Provide scopes or environments to update.');
    }
    const patch: AgentTokenPatch = {};
    if (input.scopes !== undefined) patch.scopes = tokenScopes(input.scopes);
    if (input.environmentIds !== undefined) {
      const environments = await this.persistence.environments();
      const environmentIds = tokenEnvironments(input.environmentIds);
      for (const environmentId of environmentIds) {
        if (!environments.some(environment => environment.id === environmentId)) throw new HttpError(400, 'Environment does not exist.');
      }
      patch.environmentIds = environmentIds;
    }
    const updated = await this.persistence.updateToken(existing.id, patch);
    if (!updated) throw new HttpError(404, 'Agent token not found.');
    return tokenView(updated);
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

  async audit(record: { actor: string; tokenId?: string | null; environmentId?: string | null; action: string; keyCount?: number; detail?: string; ip?: string; userAgent?: string }): Promise<void> {
    await this.persistence.audit({
      id: this.newId(),
      actor: record.actor,
      tokenId: record.tokenId ?? null,
      environmentId: record.environmentId ?? null,
      action: record.action,
      keyCount: record.keyCount ?? 0,
      detail: record.detail ?? '',
      ip: record.ip ?? '',
      userAgent: record.userAgent ?? '',
      createdAt: this.timestamp(),
    });
  }

  async audits(limit = 100): Promise<SecretAuditRecord[]> {
    return this.persistence.audits(Math.min(200, Math.max(1, limit)));
  }
}
