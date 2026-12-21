import { randomUUID } from 'node:crypto';
import { hashPassword, verifyPassword } from './auth.ts';
import type { AuthPersistence } from './auth-store.ts';
import { HttpError } from './validation.ts';

export const devVerifyUsername = 'ui-verifier';
export const devVerifyPasswordKey = 'DEV_VERIFY_PASSWORD';
export const devVerifyRole = 'member' as const;
export const devVerifyEnvironmentNames = ['dev', 'forge'] as const;

export interface DevVerifySecretReader {
  environments(): Promise<Array<{ id: string; name: string }>>;
  secrets(environmentId: string): Promise<Array<{ id: string; key: string }>>;
  revealSecret(secretId: string): Promise<{ value: string }>;
}

export interface DevVerifyCredential {
  username: string;
  password: string;
  environmentId: string;
}

export function validateDevVerifyPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 10 || value.length > 200) {
    throw new HttpError(400, 'DEV_VERIFY_PASSWORD must be 10-200 characters.');
  }
  return value;
}

export async function ensureDevVerifyUser(
  persistence: AuthPersistence,
  password: string,
  options: { now?: () => string; newId?: () => string } = {},
): Promise<'created' | 'updated' | 'unchanged'> {
  const value = validateDevVerifyPassword(password);
  const now = options.now?.() ?? new Date().toISOString();
  const newId = options.newId ?? randomUUID;
  const existing = await persistence.userByUsernameKey(devVerifyUsername);
  if (existing) {
    const samePassword = await verifyPassword(value, existing.passwordHash);
    const unchanged = samePassword
      && existing.username === devVerifyUsername
      && existing.role === devVerifyRole
      && existing.disabledAt === null
      && existing.mustChangePassword === false;
    if (unchanged) return 'unchanged';
    const updated = await persistence.updateUser({
      ...existing,
      username: devVerifyUsername,
      usernameKey: devVerifyUsername,
      passwordHash: samePassword ? existing.passwordHash : await hashPassword(value),
      role: devVerifyRole,
      disabledAt: null,
      mustChangePassword: false,
      updatedAt: now,
    });
    if (!updated) throw new HttpError(404, 'Dev verification user could not be updated.');
    if (!samePassword) await persistence.deleteUserSessions(existing.id);
    return 'updated';
  }
  await persistence.createUser({
    id: newId(),
    username: devVerifyUsername,
    usernameKey: devVerifyUsername,
    passwordHash: await hashPassword(value),
    role: devVerifyRole,
    firstName: '',
    lastName: '',
    email: '',
    disabledAt: null,
    mustChangePassword: false,
    createdAt: now,
    updatedAt: now,
    lastLoginAt: null,
  });
  return 'created';
}

export async function readDevVerifyCredential(
  secrets: DevVerifySecretReader,
): Promise<DevVerifyCredential> {
  const environments = await secrets.environments();
  const ordered: Array<{ id: string; name: string }> = [];
  for (const name of devVerifyEnvironmentNames) {
    const match = environments.find(environment => environment.name.toLowerCase() === name);
    if (match && !ordered.some(item => item.id === match.id)) ordered.push(match);
  }
  for (const environment of ordered) {
    const secret = (await secrets.secrets(environment.id)).find(
      item => item.key.toUpperCase() === devVerifyPasswordKey,
    );
    if (!secret) continue;
    const revealed = await secrets.revealSecret(secret.id);
    let value: string;
    try {
      value = validateDevVerifyPassword(revealed.value);
    } catch {
      throw new HttpError(503, 'Dev verification credential is not configured.');
    }
    if (!value) throw new HttpError(503, 'Dev verification credential is not configured.');
    return { username: devVerifyUsername, password: value, environmentId: environment.id };
  }
  throw new HttpError(503, 'Dev verification credential is not configured.');
}
