import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { promisify } from 'node:util';
import type {
  AuthPersistence,
  ForgeAuthAuditRecord,
  ForgeRole,
  ForgeSessionRecord,
  ForgeUserRecord,
} from './auth-store.ts';
import { forgeRoles } from './auth-store.ts';
import { HttpError } from './validation.ts';

const scrypt = promisify(scryptCallback) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options: ScryptOptions,
) => Promise<Buffer>;

const hashParams = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const sessionCookie = 'forge_session';
const defaultSessionTtlMs = 12 * 60 * 60 * 1000;
const slidingRefreshMs = 5 * 60 * 1000;
const maxLoginFailures = 5;
const loginLockoutMs = 5 * 60 * 1000;

export type ForgeCapability = 'read' | 'write' | 'secrets' | 'admin' | 'owner';

const roleRank: Record<ForgeRole, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };
const capabilityRank: Record<ForgeCapability, number> = { read: 0, write: 1, secrets: 2, admin: 2, owner: 3 };

export function roleAllows(role: ForgeRole, capability: ForgeCapability): boolean {
  return roleRank[role] >= capabilityRank[capability];
}

export interface AuthUserView {
  id: string;
  username: string;
  role: ForgeRole;
  firstName: string;
  lastName: string;
  email: string;
  disabled: boolean;
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface AuthSessionView {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string;
  userAgent: string;
}

export interface AuthAuditView {
  id: string;
  actorLabel: string;
  action: string;
  targetUserId: string | null;
  ip: string;
  userAgent: string;
  createdAt: string;
  detail: string;
}

export interface AuthRequestMeta {
  ip: string;
  userAgent: string;
}

export interface AuthServiceOptions {
  persistence: AuthPersistence;
  now?: () => number;
  newId?: () => string;
  sessionTtlMs?: number;
}

function usernameInput(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'Username is required.');
  const username = value.trim();
  if (username.length < 3 || username.length > 32 || !/^[A-Za-z0-9._-]+$/.test(username)) {
    throw new HttpError(400, 'Username must be 3–32 characters using letters, numbers, dots, dashes, or underscores.');
  }
  return username;
}

function passwordInput(value: unknown, field = 'Password'): string {
  if (typeof value !== 'string' || value.length < 10 || value.length > 200) {
    throw new HttpError(400, `${field} must be 10–200 characters.`);
  }
  return value;
}

function loginUsername(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) throw new HttpError(400, 'Username and password are required.');
  return value.trim().toLowerCase();
}

function loginPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200) throw new HttpError(400, 'Username and password are required.');
  return value;
}

function profileName(value: unknown, field: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a string.`);
  const name = value.trim();
  if ([...name].length > 60 || /\p{Cc}/u.test(name)) throw new HttpError(400, `${field} must be 60 characters or fewer.`);
  return name;
}

function emailInput(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, 'Email must be a string.');
  const email = value.trim().toLowerCase();
  if (!email) return '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.');
  return email;
}

function roleInput(value: unknown, allowOwner: true): ForgeRole;
function roleInput(value: unknown, allowOwner: false): Exclude<ForgeRole, 'owner'>;
function roleInput(value: unknown, allowOwner: boolean): ForgeRole {
  const allowed: readonly ForgeRole[] = allowOwner ? forgeRoles : ['admin', 'member', 'viewer'];
  if (typeof value !== 'string' || !allowed.includes(value as ForgeRole)) throw new HttpError(400, 'Invalid role.');
  return value as ForgeRole;
}

function usernameKey(username: string): string {
  return username.toLowerCase();
}

function userView(record: ForgeUserRecord): AuthUserView {
  return {
    id: record.id,
    username: record.username,
    role: record.role,
    firstName: record.firstName,
    lastName: record.lastName,
    email: record.email,
    disabled: record.disabledAt !== null,
    mustChangePassword: record.mustChangePassword,
    createdAt: record.createdAt,
    lastLoginAt: record.lastLoginAt,
  };
}

function sessionView(record: ForgeSessionRecord): AuthSessionView {
  return {
    id: record.id,
    createdAt: record.createdAt,
    lastSeenAt: record.lastSeenAt,
    expiresAt: record.expiresAt,
    ip: record.ip,
    userAgent: record.userAgent,
  };
}

function auditView(record: ForgeAuthAuditRecord): AuthAuditView {
  return {
    id: record.id,
    actorLabel: record.actorLabel,
    action: record.action,
    targetUserId: record.targetUserId,
    ip: record.ip,
    userAgent: record.userAgent,
    createdAt: record.createdAt,
    detail: record.detail,
  };
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 32, hashParams);
  return `scrypt$${hashParams.N}$${hashParams.r}$${hashParams.p}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltHex, hashHex] = parts;
  if (!n || !r || !p || !saltHex || !hashHex) return false;
  let expected: Buffer;
  try {
    expected = Buffer.from(hashHex, 'hex');
  } catch {
    return false;
  }
  if (expected.length !== 32) return false;
  try {
    const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: hashParams.maxmem,
    });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export class AuthService {
  private readonly persistence: AuthPersistence;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly sessionTtlMs: number;
  private readonly loginFailures = new Map<string, { count: number; lockedUntil: number }>();

  constructor(options: AuthServiceOptions) {
    this.persistence = options.persistence;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.sessionTtlMs = options.sessionTtlMs ?? defaultSessionTtlMs;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private async audit(actor: ForgeUserRecord | null, action: string, meta: AuthRequestMeta, targetUserId: string | null = null, detail = '', actorLabel?: string): Promise<void> {
    await this.persistence.audit({
      id: this.newId(),
      actorUserId: actor?.id ?? null,
      actorLabel: actorLabel ?? actor?.username ?? 'system',
      action,
      targetUserId,
      ip: meta.ip,
      userAgent: meta.userAgent.slice(0, 500),
      createdAt: this.timestamp(),
      detail: detail.slice(0, 500),
    });
  }

  async enabled(): Promise<boolean> {
    return true;
  }

  async setupRequired(): Promise<boolean> {
    return (await this.persistence.users()).length === 0;
  }

  async status(token: string | null): Promise<{ enabled: boolean; setupRequired: boolean; user: AuthUserView | null }> {
    const setupRequired = await this.setupRequired();
    const user = token && !setupRequired ? await this.authenticate(token) : null;
    return { enabled: true, setupRequired, user: user ? userView(user) : null };
  }

  async setup(value: unknown, meta: AuthRequestMeta): Promise<{ user: AuthUserView; token: string }> {
    if (!(await this.setupRequired())) throw new HttpError(409, 'Forge is already set up.');
    const input = this.object(value, ['username', 'password']);
    const username = usernameInput(input.username);
    const password = passwordInput(input.password);
    const now = this.timestamp();
    const user = await this.persistence.createUser({
      id: this.newId(),
      username,
      usernameKey: usernameKey(username),
      passwordHash: await hashPassword(password),
      role: 'owner',
      firstName: '',
      lastName: '',
      email: '',
      disabledAt: null,
      mustChangePassword: false,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now,
    });
    await this.audit(user, 'auth.setup', meta);
    return { user: userView(user), token: await this.createSession(user, meta) };
  }

  async login(value: unknown, meta: AuthRequestMeta): Promise<{ user: AuthUserView; token: string }> {
    const input = this.object(value, ['username', 'password']);
    const key = loginUsername(input.username);
    const password = loginPassword(input.password);
    const throttleKey = `${meta.ip}:${key}`;
    const throttle = this.loginFailures.get(throttleKey);
    if (throttle && throttle.lockedUntil > this.now()) {
      await this.audit(null, 'auth.login_locked', meta, null, key, 'throttle');
      throw new HttpError(429, 'Too many sign-in attempts. Try again later.');
    }
    const user = await this.persistence.userByUsernameKey(key);
    const valid = user ? await verifyPassword(password, user.passwordHash) : false;
    if (!user || !valid || user.disabledAt !== null) {
      const count = (throttle?.count ?? 0) + 1;
      this.loginFailures.set(throttleKey, {
        count,
        lockedUntil: count >= maxLoginFailures ? this.now() + loginLockoutMs : 0,
      });
      await this.audit(null, 'auth.login_failed', meta, null, key, 'credentials');
      throw new HttpError(401, 'Invalid username or password.');
    }
    this.loginFailures.delete(throttleKey);
    const now = this.timestamp();
    const updated = await this.persistence.updateUser({ ...user, lastLoginAt: now, updatedAt: now });
    await this.audit(updated ?? user, 'auth.login', meta);
    return { user: userView(updated ?? user), token: await this.createSession(updated ?? user, meta) };
  }

  async logout(token: string | null, meta: AuthRequestMeta): Promise<void> {
    if (!token) return;
    const session = await this.persistence.sessionByTokenHash(tokenHash(token));
    if (!session) return;
    await this.persistence.updateSession(session.id, { revokedAt: this.timestamp() });
    const user = await this.persistence.user(session.userId);
    await this.audit(user, 'auth.logout', meta);
  }

  async authenticate(token: string | null): Promise<ForgeUserRecord | null> {
    if (!token) return null;
    const session = await this.persistence.sessionByTokenHash(tokenHash(token));
    if (!session || session.revokedAt !== null) return null;
    if (Date.parse(session.expiresAt) <= this.now()) {
      await this.persistence.updateSession(session.id, { revokedAt: this.timestamp() });
      return null;
    }
    const user = await this.persistence.user(session.userId);
    if (!user || user.disabledAt !== null) {
      await this.persistence.deleteUserSessions(session.userId);
      return null;
    }
    if (this.now() - Date.parse(session.lastSeenAt) > slidingRefreshMs) {
      const now = this.timestamp();
      await this.persistence.updateSession(session.id, {
        lastSeenAt: now,
        expiresAt: new Date(this.now() + this.sessionTtlMs).toISOString(),
      });
    }
    return user;
  }

  async requireUser(token: string | null): Promise<ForgeUserRecord> {
    const user = await this.authenticate(token);
    if (!user) throw new HttpError(401, 'Sign in to continue.');
    return user;
  }

  requireCapability(user: ForgeUserRecord, capability: ForgeCapability): void {
    if (!roleAllows(user.role, capability)) throw new HttpError(403, 'You do not have access to this action.');
  }

  async me(token: string | null): Promise<AuthUserView> {
    return userView(await this.requireUser(token));
  }

  async changePassword(token: string | null, value: unknown, meta: AuthRequestMeta): Promise<{ user: AuthUserView; token: string }> {
    const user = await this.requireUser(token);
    const input = this.object(value, ['currentPassword', 'newPassword']);
    const current = loginPassword(input.currentPassword);
    const next = passwordInput(input.newPassword, 'New password');
    if (!(await verifyPassword(current, user.passwordHash))) throw new HttpError(400, 'Current password is incorrect.');
    const updated = await this.persistence.updateUser({
      ...user,
      passwordHash: await hashPassword(next),
      mustChangePassword: false,
      updatedAt: this.timestamp(),
    });
    if (!updated) throw new HttpError(404, 'User not found.');
    await this.persistence.deleteUserSessions(user.id);
    await this.audit(updated, 'auth.password_change', meta);
    return { user: userView(updated), token: await this.createSession(updated, meta) };
  }

  async updateProfile(token: string | null, value: unknown, meta: AuthRequestMeta): Promise<AuthUserView> {
    const user = await this.requireUser(token);
    const input = this.object(value, ['username', 'firstName', 'lastName', 'email']);
    const username = usernameInput(input.username);
    const key = usernameKey(username);
    if (key !== user.usernameKey) {
      const existing = await this.persistence.userByUsernameKey(key);
      if (existing && existing.id !== user.id) throw new HttpError(400, 'That username is already taken.');
    }
    const updated = await this.persistence.updateUser({
      ...user,
      username,
      usernameKey: key,
      firstName: profileName(input.firstName, 'First name'),
      lastName: profileName(input.lastName, 'Last name'),
      email: emailInput(input.email),
      updatedAt: this.timestamp(),
    });
    if (!updated) throw new HttpError(404, 'User not found.');
    await this.audit(updated, 'auth.profile_update', meta);
    return userView(updated);
  }

  async listUsers(): Promise<AuthUserView[]> {
    return (await this.persistence.users()).map(userView);
  }

  async createUser(actor: ForgeUserRecord, value: unknown, meta: AuthRequestMeta): Promise<AuthUserView> {
    this.requireCapability(actor, 'admin');
    const input = this.object(value, ['username', 'password', 'role']);
    const username = usernameInput(input.username);
    const password = passwordInput(input.password);
    const role = roleInput(input.role, false);
    if (role === 'admin' && actor.role !== 'owner') throw new HttpError(403, 'Only the owner can create admins.');
    const now = this.timestamp();
    const user = await this.persistence.createUser({
      id: this.newId(),
      username,
      usernameKey: usernameKey(username),
      passwordHash: await hashPassword(password),
      role,
      firstName: '',
      lastName: '',
      email: '',
      disabledAt: null,
      mustChangePassword: true,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: null,
    });
    await this.audit(actor, 'admin.user_create', meta, user.id, role);
    return userView(user);
  }

  async updateUser(actor: ForgeUserRecord, userId: string, value: unknown, meta: AuthRequestMeta): Promise<AuthUserView> {
    this.requireCapability(actor, 'admin');
    const target = await this.persistence.user(userId);
    if (!target) throw new HttpError(404, 'User not found.');
    if (target.role === 'owner') throw new HttpError(403, 'The owner account cannot be changed here.');
    if (target.id === actor.id) throw new HttpError(403, 'You cannot change your own role or status.');
    if (actor.role !== 'owner' && target.role === 'admin') throw new HttpError(403, 'Only the owner can change admins.');
    const input = this.object(value, ['role', 'disabled']);
    if (Object.keys(input).length === 0) throw new HttpError(400, 'Provide at least one user field.');
    let role = target.role;
    if ('role' in input) {
      role = roleInput(input.role, false);
      if (role === 'admin' && actor.role !== 'owner') throw new HttpError(403, 'Only the owner can grant the admin role.');
    }
    let disabledAt = target.disabledAt;
    if ('disabled' in input) {
      if (typeof input.disabled !== 'boolean') throw new HttpError(400, 'Disabled must be a boolean.');
      disabledAt = input.disabled ? target.disabledAt ?? this.timestamp() : null;
    }
    const updated = await this.persistence.updateUser({
      ...target,
      role,
      disabledAt,
      updatedAt: this.timestamp(),
    });
    if (!updated) throw new HttpError(404, 'User not found.');
    if (disabledAt !== null) await this.persistence.deleteUserSessions(target.id);
    await this.audit(actor, 'admin.user_update', meta, target.id, JSON.stringify({ role, disabled: disabledAt !== null }));
    return userView(updated);
  }

  async resetPassword(actor: ForgeUserRecord, userId: string, value: unknown, meta: AuthRequestMeta): Promise<void> {
    this.requireCapability(actor, 'admin');
    const target = await this.persistence.user(userId);
    if (!target) throw new HttpError(404, 'User not found.');
    if (actor.role !== 'owner' && (target.role === 'owner' || target.role === 'admin')) {
      throw new HttpError(403, 'Only the owner can reset this password.');
    }
    const input = this.object(value, ['password']);
    const password = passwordInput(input.password);
    const updated = await this.persistence.updateUser({
      ...target,
      passwordHash: await hashPassword(password),
      mustChangePassword: true,
      updatedAt: this.timestamp(),
    });
    if (!updated) throw new HttpError(404, 'User not found.');
    await this.persistence.deleteUserSessions(target.id);
    await this.audit(actor, 'admin.user_password_reset', meta, target.id);
  }

  async listSessions(actor: ForgeUserRecord, userId: string): Promise<AuthSessionView[]> {
    this.requireCapability(actor, 'admin');
    const target = await this.persistence.user(userId);
    if (!target) throw new HttpError(404, 'User not found.');
    if (actor.role !== 'owner' && (target.role === 'owner' || target.role === 'admin')) {
      throw new HttpError(403, 'Only the owner can view these sessions.');
    }
    return (await this.persistence.sessionsFor(userId)).map(sessionView);
  }

  async revokeSessions(actor: ForgeUserRecord, userId: string, meta: AuthRequestMeta): Promise<void> {
    this.requireCapability(actor, 'admin');
    const target = await this.persistence.user(userId);
    if (!target) throw new HttpError(404, 'User not found.');
    if (actor.role !== 'owner' && (target.role === 'owner' || target.role === 'admin')) {
      throw new HttpError(403, 'Only the owner can revoke these sessions.');
    }
    await this.persistence.deleteUserSessions(target.id);
    await this.audit(actor, 'admin.sessions_revoke', meta, target.id);
  }

  async audits(limit: number): Promise<AuthAuditView[]> {
    return (await this.persistence.audits(limit)).map(auditView);
  }

  private async createSession(user: ForgeUserRecord, meta: AuthRequestMeta): Promise<string> {
    const token = `fgs_${randomBytes(32).toString('base64url')}`;
    const now = this.timestamp();
    await this.persistence.createSession({
      id: this.newId(),
      userId: user.id,
      tokenHash: tokenHash(token),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(this.now() + this.sessionTtlMs).toISOString(),
      revokedAt: null,
      ip: meta.ip,
      userAgent: meta.userAgent.slice(0, 500),
    });
    return token;
  }

  private object(value: unknown, fields: string[]): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpError(400, 'Request body must be a JSON object.');
    }
    const body = value as Record<string, unknown>;
    if (Object.keys(body).some((key) => !fields.includes(key))) throw new HttpError(400, 'Unknown field.');
    return body;
  }
}

export { sessionCookie };
