import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server.ts';
import type {
  AuthPersistence,
  ForgeAuthAuditRecord,
  ForgeSessionPatch,
  ForgeSessionRecord,
  ForgeUserRecord,
} from '../src/auth-store.ts';

class MemoryAuth implements AuthPersistence {
  private userRecords = new Map<string, ForgeUserRecord>();
  private sessionRecords = new Map<string, ForgeSessionRecord>();
  private auditRecords: ForgeAuthAuditRecord[] = [];

  async users() { return [...this.userRecords.values()]; }
  async user(id: string) { return this.userRecords.get(id) ?? null; }
  async userByUsernameKey(usernameKey: string) {
    return [...this.userRecords.values()].find(user => user.usernameKey === usernameKey) ?? null;
  }
  async createUser(record: ForgeUserRecord) {
    if ([...this.userRecords.values()].some(user => user.usernameKey === record.usernameKey)) throw new Error('duplicate username');
    this.userRecords.set(record.id, { ...record });
    return { ...record };
  }
  async updateUser(record: ForgeUserRecord) {
    if (!this.userRecords.has(record.id)) return null;
    this.userRecords.set(record.id, { ...record });
    return { ...record };
  }
  async session(id: string) { return this.sessionRecords.get(id) ?? null; }
  async sessionByTokenHash(tokenHash: string) {
    return [...this.sessionRecords.values()].find(session => session.tokenHash === tokenHash) ?? null;
  }
  async createSession(record: ForgeSessionRecord) {
    this.sessionRecords.set(record.id, { ...record });
    return { ...record };
  }
  async updateSession(id: string, patch: ForgeSessionPatch) {
    const current = this.sessionRecords.get(id);
    if (!current) return null;
    const next = {
      ...current,
      ...(patch.lastSeenAt === undefined ? {} : { lastSeenAt: patch.lastSeenAt }),
      ...(patch.expiresAt === undefined ? {} : { expiresAt: patch.expiresAt }),
      ...(patch.revokedAt === undefined ? {} : { revokedAt: patch.revokedAt }),
    };
    this.sessionRecords.set(id, next);
    return { ...next };
  }
  async deleteSession(id: string) { return this.sessionRecords.delete(id); }
  async deleteUserSessions(userId: string) {
    for (const [id, session] of this.sessionRecords) if (session.userId === userId) this.sessionRecords.delete(id);
  }
  async sessionsFor(userId: string) {
    return [...this.sessionRecords.values()].filter(session => session.userId === userId && session.revokedAt === null);
  }
  async audit(record: ForgeAuthAuditRecord) { this.auditRecords.push({ ...record }); }
  async audits(limit: number) {
    return [...this.auditRecords].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }
  expireAll() {
    for (const [id, session] of this.sessionRecords) this.sessionRecords.set(id, { ...session, expiresAt: new Date(0).toISOString() });
  }
}

async function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-auth-test-'));
  const store = new MemoryAuth();
  const server = createApp({
    dbPath: join(directory, 'test.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    authStore: store,
    env,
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
  async function request(path: string, method = 'GET', body?: unknown, cookie?: string) {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = response.headers.getSetCookie()[0] ?? '';
    const data = response.status === 204 ? undefined : await response.json();
    return { status: response.status, data, setCookie, cookie: setCookie.split(';')[0] ?? '' };
  }
  return { request, store };
}

async function setupOwner(f: Awaited<ReturnType<typeof fixture>>) {
  const result = await f.request('/api/auth/setup', 'POST', { username: 'owner', password: 'owner-password-1' });
  assert.equal(result.status, 201);
  return { cookie: result.cookie, user: result.data.user };
}

test('setup is one-time, sessions gate the API, and logout revokes access', async (t) => {
  const f = await fixture(t);
  const before = await f.request('/api/auth/status');
  assert.equal(before.status, 200);
  assert.equal(before.data.setupRequired, true);
  assert.equal((await f.request('/api/projects')).status, 401);

  const setup = await f.request('/api/auth/setup', 'POST', { username: 'owner', password: 'owner-password-1' });
  assert.equal(setup.status, 201);
  assert.equal(setup.data.user.role, 'owner');
  assert.match(setup.setCookie, /HttpOnly/);
  assert.match(setup.setCookie, /SameSite=Lax/);
  assert.equal((await f.request('/api/auth/setup', 'POST', { username: 'second', password: 'second-password-1' })).status, 409);

  const me = await f.request('/api/auth/me', 'GET', undefined, setup.cookie);
  assert.equal(me.status, 200);
  assert.equal(me.data.user.username, 'owner');
  assert.equal((await f.request('/api/projects', 'GET', undefined, setup.cookie)).status, 200);

  assert.equal((await f.request('/api/auth/logout', 'POST', undefined, setup.cookie)).status, 200);
  assert.equal((await f.request('/api/projects', 'GET', undefined, setup.cookie)).status, 401);
  assert.equal((await f.request('/api/auth/login', 'POST', { username: 'owner', password: 'wrong-password' })).status, 401);
  const login = await f.request('/api/auth/login', 'POST', { username: 'OWNER', password: 'owner-password-1' });
  assert.equal(login.status, 200);
  assert.equal((await f.request('/api/projects', 'GET', undefined, login.cookie)).status, 200);
});

test('expired sessions are rejected and revoked', async (t) => {
  const f = await fixture(t);
  const owner = await setupOwner(f);
  assert.equal((await f.request('/api/projects', 'GET', undefined, owner.cookie)).status, 200);
  f.store.expireAll();
  assert.equal((await f.request('/api/projects', 'GET', undefined, owner.cookie)).status, 401);
  assert.equal((await f.request('/api/auth/me', 'GET', undefined, owner.cookie)).status, 401);
});

test('roles are enforced on reads, writes, secrets, and admin routes', async (t) => {
  const f = await fixture(t);
  const owner = await setupOwner(f);
  const viewer = await f.request('/api/admin/users', 'POST', { username: 'viewer', password: 'viewer-password-1', role: 'viewer' }, owner.cookie);
  assert.equal(viewer.status, 201);
  const member = await f.request('/api/admin/users', 'POST', { username: 'member', password: 'member-password-1', role: 'member' }, owner.cookie);
  assert.equal(member.status, 201);
  assert.equal((await f.request('/api/admin/users', 'POST', { username: 'admin2', password: 'admin2-password-1', role: 'admin' }, owner.cookie)).status, 201);

  const viewerLogin = await f.request('/api/auth/login', 'POST', { username: 'viewer', password: 'viewer-password-1' });
  assert.equal(viewerLogin.status, 200);
  assert.equal(viewerLogin.data.user.mustChangePassword, true);
  assert.equal((await f.request('/api/projects', 'GET', undefined, viewerLogin.cookie)).status, 403);
  const viewerChanged = await f.request('/api/auth/password', 'POST', { currentPassword: 'viewer-password-1', newPassword: 'viewer-password-2' }, viewerLogin.cookie);
  assert.equal(viewerChanged.status, 200);
  const viewerCookie = viewerChanged.cookie;
  assert.equal((await f.request('/api/projects', 'GET', undefined, viewerCookie)).status, 200);
  assert.equal((await f.request('/api/projects', 'POST', { name: 'Nope' }, viewerCookie)).status, 403);
  assert.equal((await f.request('/api/secrets/status', 'GET', undefined, viewerCookie)).status, 403);
  assert.equal((await f.request('/api/admin/users', 'GET', undefined, viewerCookie)).status, 403);

  const memberLogin = await f.request('/api/auth/login', 'POST', { username: 'member', password: 'member-password-1' });
  const memberChanged = await f.request('/api/auth/password', 'POST', { currentPassword: 'member-password-1', newPassword: 'member-password-2' }, memberLogin.cookie);
  assert.equal(memberChanged.status, 200);
  const memberCookie = memberChanged.cookie;
  assert.equal((await f.request('/api/projects', 'POST', { name: 'Member project' }, memberCookie)).status, 201);
  assert.equal((await f.request('/api/secrets/status', 'GET', undefined, memberCookie)).status, 403);
  assert.equal((await f.request('/api/admin/users', 'GET', undefined, memberCookie)).status, 403);

  const adminLogin = await f.request('/api/auth/login', 'POST', { username: 'admin2', password: 'admin2-password-1' });
  const adminChanged = await f.request('/api/auth/password', 'POST', { currentPassword: 'admin2-password-1', newPassword: 'admin2-password-2' }, adminLogin.cookie);
  assert.equal(adminChanged.status, 200);
  const adminCookie = adminChanged.cookie;
  assert.equal((await f.request('/api/admin/users', 'GET', undefined, adminCookie)).status, 200);
  assert.equal((await f.request('/api/admin/users', 'POST', { username: 'admin3', password: 'admin3-password-1', role: 'admin' }, adminCookie)).status, 403);
  assert.equal((await f.request('/api/admin/users', 'POST', { username: 'viewer2', password: 'viewer2-password-1', role: 'viewer' }, adminCookie)).status, 201);

  const users = await f.request('/api/admin/users', 'GET', undefined, owner.cookie);
  assert.deepEqual(users.data.users.map((user: { username: string }) => user.username).sort(), ['admin2', 'member', 'owner', 'viewer', 'viewer2']);
  assert.ok(users.data.users.every((user: Record<string, unknown>) => !('passwordHash' in user)));
});

test('disabling a user revokes sessions and the owner account is protected', async (t) => {
  const f = await fixture(t);
  const owner = await setupOwner(f);
  const created = await f.request('/api/admin/users', 'POST', { username: 'member', password: 'member-password-1', role: 'member' }, owner.cookie);
  const memberId = created.data.user.id as string;
  const memberLogin = await f.request('/api/auth/login', 'POST', { username: 'member', password: 'member-password-1' });
  const memberChanged = await f.request('/api/auth/password', 'POST', { currentPassword: 'member-password-1', newPassword: 'member-password-2' }, memberLogin.cookie);
  assert.equal(memberChanged.status, 200);
  const memberCookie = memberChanged.cookie;
  assert.equal((await f.request('/api/projects', 'GET', undefined, memberCookie)).status, 200);

  const disabled = await f.request(`/api/admin/users/${memberId}`, 'PATCH', { disabled: true }, owner.cookie);
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.user.disabled, true);
  assert.equal((await f.request('/api/projects', 'GET', undefined, memberCookie)).status, 401);
  assert.equal((await f.request('/api/auth/login', 'POST', { username: 'member', password: 'member-password-2' })).status, 401);

  const ownerId = owner.user.id as string;
  assert.equal((await f.request(`/api/admin/users/${ownerId}`, 'PATCH', { disabled: true }, owner.cookie)).status, 403);
  assert.equal((await f.request(`/api/admin/users/${ownerId}`, 'PATCH', { role: 'admin' }, owner.cookie)).status, 403);
  assert.equal((await f.request('/api/admin/users', 'PATCH', {}, owner.cookie)).status, 404);
});

test('password reset requires a new password and revokes existing sessions', async (t) => {
  const f = await fixture(t);
  const owner = await setupOwner(f);
  const created = await f.request('/api/admin/users', 'POST', { username: 'member', password: 'member-password-1', role: 'member' }, owner.cookie);
  const memberId = created.data.user.id as string;
  const memberLogin = await f.request('/api/auth/login', 'POST', { username: 'member', password: 'member-password-1' });
  assert.equal((await f.request(`/api/admin/users/${memberId}/password`, 'POST', { password: 'temporary-password-1' }, owner.cookie)).status, 204);
  assert.equal((await f.request('/api/projects', 'GET', undefined, memberLogin.cookie)).status, 401);

  const tempLogin = await f.request('/api/auth/login', 'POST', { username: 'member', password: 'temporary-password-1' });
  assert.equal(tempLogin.status, 200);
  assert.equal(tempLogin.data.user.mustChangePassword, true);
  const changed = await f.request('/api/auth/password', 'POST', { currentPassword: 'temporary-password-1', newPassword: 'permanent-password-1' }, tempLogin.cookie);
  assert.equal(changed.status, 200);
  assert.equal(changed.data.user.mustChangePassword, false);
  assert.equal((await f.request('/api/projects', 'GET', undefined, tempLogin.cookie)).status, 401);
  assert.equal((await f.request('/api/projects', 'GET', undefined, changed.cookie)).status, 200);
});

test('login failures are throttled and audited', async (t) => {
  const f = await fixture(t);
  const owner = await setupOwner(f);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await f.request('/api/auth/login', 'POST', { username: 'owner', password: 'bad-password' })).status, 401);
  }
  assert.equal((await f.request('/api/auth/login', 'POST', { username: 'owner', password: 'owner-password-1' })).status, 429);
  const audit = await f.request('/api/admin/audit?limit=20', 'GET', undefined, owner.cookie);
  assert.equal(audit.status, 200);
  assert.ok(audit.data.audit.some((entry: { action: string }) => entry.action === 'auth.login_failed'));
  assert.ok(audit.data.audit.some((entry: { action: string }) => entry.action === 'auth.login_locked'));
});

test('AUTH_MODE=off skips enforcement for local recovery', async (t) => {
  const f = await fixture(t, { AUTH_MODE: 'off' });
  assert.equal((await f.request('/api/auth/status')).data.enabled, false);
  assert.equal((await f.request('/api/projects')).status, 200);
});

test('profile fields and username are editable', async (t) => {
  const f = await fixture(t);
  const owner = await setupOwner(f);
  const updated = await f.request('/api/auth/profile', 'PATCH', {
    username: 'trent',
    firstName: 'Trent',
    lastName: 'Luce',
    email: 'Trent@Example.com',
  }, owner.cookie);
  assert.equal(updated.status, 200);
  assert.equal(updated.data.user.username, 'trent');
  assert.equal(updated.data.user.firstName, 'Trent');
  assert.equal(updated.data.user.lastName, 'Luce');
  assert.equal(updated.data.user.email, 'trent@example.com');
  const me = await f.request('/api/auth/me', 'GET', undefined, owner.cookie);
  assert.equal(me.data.user.username, 'trent');
  assert.equal((await f.request('/api/auth/login', 'POST', { username: 'trent', password: 'owner-password-1' })).status, 200);
  assert.equal((await f.request('/api/auth/profile', 'PATCH', { username: 'trent', email: 'not-an-email' }, owner.cookie)).status, 400);
  assert.equal((await f.request('/api/auth/profile', 'PATCH', { firstName: 'Trent' }, owner.cookie)).status, 400);
  assert.equal((await f.request('/api/admin/users', 'POST', { username: 'member', password: 'member-password-1', role: 'member' }, owner.cookie)).status, 201);
  assert.equal((await f.request('/api/auth/profile', 'PATCH', { username: 'member' }, owner.cookie)).status, 400);
});
