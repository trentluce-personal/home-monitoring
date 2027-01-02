import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { ConfigService } from '../src/config-service.ts';
import type {
  AuthPersistence,
  ForgeAuthAuditRecord,
  ForgeSessionPatch,
  ForgeSessionRecord,
  ForgeUserRecord,
} from '../src/auth-store.ts';
import { MemorySecrets } from './helpers.ts';
import { MemoryConfigPersistence } from './config-fake.ts';
import { assert } from './expected-v3.ts';

const fixtureRoot = fileURLToPath(new URL('./fixtures/opencode-config/', import.meta.url));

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
}

async function walk(base: string, relative = ''): Promise<string[]> {
  const entries = await readdir(join(base, relative), { withFileTypes: true });
  const paths: string[] = [];
  for (const entry of entries) {
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) paths.push(...await walk(base, next));
    else paths.push(next);
  }
  return paths;
}

async function fixtureFiles(): Promise<Array<{ path: string; content: string }>> {
  const paths = (await walk(fixtureRoot)).sort();
  return Promise.all(paths.map(async path => ({
    path,
    content: await readFile(join(fixtureRoot, path), 'utf8'),
  })));
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'config-session-'));
  const dbPath = join(directory, 'test.sqlite');
  const backlog = openStore(dbPath, false);
  const secretsPersistence = new MemorySecrets();
  const configPersistence = new MemoryConfigPersistence();
  const server = createApp({
    dbPath,
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    secretsKeyPath: join(directory, 'secrets.key'),
    backlogStore: { ...backlog, secrets: secretsPersistence, config: configPersistence },
    authStore: new MemoryAuth(),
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
    return { status: response.status, data, cookie: setCookie.split(';')[0] ?? '' };
  }
  return { request, secretsPersistence, configPersistence };
}

async function setupOwner(f: Awaited<ReturnType<typeof fixture>>) {
  const result = await f.request('/api/auth/setup', 'POST', { username: 'owner', password: 'owner-pass-1' });
  assert.equal(result.status, 201);
  return result.cookie;
}

async function createUserSession(f: Awaited<ReturnType<typeof fixture>>, ownerCookie: string, username: string, role: 'admin' | 'member') {
  const created = await f.request('/api/admin/users', 'POST', { username, password: `${username}-pass-1`, role }, ownerCookie);
  assert.equal(created.status, 201);
  const login = await f.request('/api/auth/login', 'POST', { username, password: `${username}-pass-1` });
  assert.equal(login.status, 200);
  const changed = await f.request('/api/auth/password', 'POST', {
    currentPassword: `${username}-pass-1`,
    newPassword: `${username}-pass-2`,
  }, login.cookie);
  assert.equal(changed.status, 200);
  return changed.cookie;
}

test('session config routes enforce admin capability for owner and admin, deny members', async (t) => {
  const f = await fixture(t);
  const ownerCookie = await setupOwner(f);
  const adminCookie = await createUserSession(f, ownerCookie, 'admin1', 'admin');
  const memberCookie = await createUserSession(f, ownerCookie, 'member1', 'member');
  const files = await fixtureFiles();
  await new ConfigService(f.configPersistence).seed({ files });

  assert.equal((await f.request('/api/config')).status, 401);
  const ownerGet = await f.request('/api/config', 'GET', undefined, ownerCookie);
  assert.equal(ownerGet.status, 200);
  assert.equal(ownerGet.data.agents.length, 9);
  const ownerAssembled = await f.request('/api/config/assembled', 'GET', undefined, ownerCookie);
  assert.equal(ownerAssembled.status, 200);
  assert.equal(ownerAssembled.data.files.length, files.length);

  const updated = JSON.parse(JSON.stringify(ownerGet.data));
  updated.instructions[0].body = `${updated.instructions[0].body}\nAdmin update.\n`;
  assert.equal((await f.request('/api/config', 'PUT', updated, adminCookie)).status, 200);
  assert.equal((await f.request('/api/config/assembled', 'GET', undefined, adminCookie)).status, 200);

  assert.equal((await f.request('/api/config', 'GET', undefined, memberCookie)).status, 403);
  assert.equal((await f.request('/api/config', 'PUT', updated, memberCookie)).status, 403);
  assert.equal((await f.request('/api/config/assembled', 'GET', undefined, memberCookie)).status, 403);
});

test('session config routes mirror validation, replace, workflow titles, and ui audit', async (t) => {
  const f = await fixture(t);
  const ownerCookie = await setupOwner(f);
  const files = await fixtureFiles();
  await new ConfigService(f.configPersistence).seed({ files });

  const bundle = (await f.request('/api/config', 'GET', undefined, ownerCookie)).data;

  const updated = JSON.parse(JSON.stringify(bundle));
  updated.instructions[0].body = `${updated.instructions[0].body}\nSession update.\n`;
  const put = await f.request('/api/config', 'PUT', updated, ownerCookie);
  assert.equal(put.status, 200);
  assert.equal(put.data.config.instructions[0].body.endsWith('Session update.\n'), true);
  assert.equal(put.data.counts.instructions, 1);

  const assembled = await f.request('/api/config/assembled', 'GET', undefined, ownerCookie);
  assert.equal(assembled.status, 200);
  assert.equal(assembled.data.files.find((file: { path: string }) => file.path === 'AGENTS.md').content.endsWith('Session update.\n'), true);

  const invalid = JSON.parse(JSON.stringify(bundle));
  invalid.agents[0].permissions[0].decision = 'maybe';
  const bad = await f.request('/api/config', 'PUT', invalid, ownerCookie);
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /must be allow, deny, or ask/);

  const titled = JSON.parse(JSON.stringify(bundle));
  const workflow = titled.workflows.find((item: { nameKey: string }) => item.nameKey === 'feature-delivery');
  workflow.body = '# Renamed workflow\n\nBody.\n';
  workflow.title = 'Stale title';
  const titledResponse = await f.request('/api/config', 'PUT', titled, ownerCookie);
  assert.equal(titledResponse.status, 200);
  assert.equal(
    titledResponse.data.config.workflows.find((item: { nameKey: string }) => item.nameKey === 'feature-delivery').title,
    'Renamed workflow',
  );

  const noHeading = JSON.parse(JSON.stringify(bundle));
  const fallbackWorkflow = noHeading.workflows.find((item: { nameKey: string }) => item.nameKey === 'feature-delivery');
  fallbackWorkflow.body = 'Body without a heading.\n';
  fallbackWorkflow.title = 'Still stale';
  const fallbackResponse = await f.request('/api/config', 'PUT', noHeading, ownerCookie);
  assert.equal(fallbackResponse.status, 200);
  assert.equal(
    fallbackResponse.data.config.workflows.find((item: { nameKey: string }) => item.nameKey === 'feature-delivery').title,
    'feature-delivery',
  );

  const withoutWorkflow = JSON.parse(JSON.stringify(bundle));
  withoutWorkflow.workflows = withoutWorkflow.workflows.filter((item: { nameKey: string }) => item.nameKey !== 'pr-delivery');
  const upsertOnly = await f.request('/api/config', 'PUT', withoutWorkflow, ownerCookie);
  assert.equal(upsertOnly.status, 200);
  assert.equal(upsertOnly.data.config.workflows.some((item: { nameKey: string }) => item.nameKey === 'pr-delivery'), true);
  const replaced = await f.request('/api/config?replace=true', 'PUT', withoutWorkflow, ownerCookie);
  assert.equal(replaced.status, 200);
  assert.equal(replaced.data.config.workflows.some((item: { nameKey: string }) => item.nameKey === 'pr-delivery'), false);
  assert.ok(replaced.data.counts.softDeleted >= 1);

  const audits = f.secretsPersistence.auditList.filter(record => record.action.startsWith('config.'));
  assert.ok(audits.some(record => record.action === 'config.get' && record.actor === 'ui'));
  assert.ok(audits.some(record => record.action === 'config.update' && record.actor === 'ui' && record.keyCount > 0));
  assert.ok(audits.some(record => record.action === 'config.assembled' && record.actor === 'ui' && record.keyCount > 0));
  for (const record of audits) {
    assert.equal(record.actor, 'ui');
    assert.equal(record.detail, '');
    assert.equal(record.detail.includes('FORGE_AGENT_TOKEN'), false);
  }
});

test('session config routes reject non-kebab agent, skill, and MCP name keys and accept dashes', async (t) => {
  const f = await fixture(t);
  const ownerCookie = await setupOwner(f);
  const files = await fixtureFiles();
  await new ConfigService(f.configPersistence).seed({ files });
  const bundle = (await f.request('/api/config', 'GET', undefined, ownerCookie)).data;

  for (const invalid of ['Bad', 'bad_name', 'bad.name', 'bad name']) {
    for (const list of ['agents', 'skills', 'mcpServers'] as const) {
      const body = JSON.parse(JSON.stringify(bundle));
      body[list][0].nameKey = invalid;
      const response = await f.request('/api/config', 'PUT', body, ownerCookie);
      assert.equal(response.status, 400);
      assert.match(response.data.error, new RegExp(`${list}\\[0\\]\\.nameKey must be lowercase letters, digits, or dashes\\.`));
    }
  }

  const valid = JSON.parse(JSON.stringify(bundle));
  valid.agents.push({
    id: '', nameKey: 'my-agent', name: 'Ignored', description: 'desc', mode: 'primary', body: 'body',
    builtin: false, permissions: [], skillLinks: [], modelKey: null,
  });
  valid.skills.push({
    id: '', nameKey: 'my-skill', name: 'Ignored', description: 'desc', body: 'body', resources: [],
  });
  valid.mcpServers.push({
    id: '', nameKey: 'my-mcp', name: 'Ignored', type: 'remote', url: 'https://example.com/mcp', oauth: false, headers: [],
  });
  const saved = await f.request('/api/config', 'PUT', valid, ownerCookie);
  assert.equal(saved.status, 200);
  assert.equal(saved.data.config.agents.find((item: { nameKey: string }) => item.nameKey === 'my-agent').name, 'my-agent');
  assert.equal(saved.data.config.skills.find((item: { nameKey: string }) => item.nameKey === 'my-skill').name, 'my-skill');
  assert.equal(saved.data.config.mcpServers.find((item: { nameKey: string }) => item.nameKey === 'my-mcp').name, 'my-mcp');
  assert.equal(saved.data.config.workflows.some((item: { nameKey: string }) => item.nameKey === 'INDEX'), true);
  assert.equal(saved.data.config.instructions.some((item: { nameKey: string }) => item.nameKey === 'AGENTS'), true);
});

test('central job routes need an owner or admin session', async (t) => {
  const previous = process.env.AGENT_CENTRAL_JOBS;
  process.env.AGENT_CENTRAL_JOBS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_CENTRAL_JOBS;
    else process.env.AGENT_CENTRAL_JOBS = previous;
  });
  const f = await fixture(t);
  const ownerCookie = await setupOwner(f);
  const adminCookie = await createUserSession(f, ownerCookie, 'admin1', 'admin');
  const memberCookie = await createUserSession(f, ownerCookie, 'member1', 'member');
  assert.equal((await f.request('/api/jobs')).status, 401);
  assert.equal((await f.request('/api/jobs', 'GET', undefined, memberCookie)).status, 403);
  assert.equal((await f.request('/api/jobs', 'POST', {}, memberCookie)).status, 403);
  for (const action of ['answer', 'done', 'cancel']) {
    const path = `/api/jobs/11111111-1111-4111-8111-111111111111/${action}`;
    assert.equal((await f.request(path, 'POST', { text: 'x' }, memberCookie)).status, 403);
  }
  // Past authorization: no agent host is configured in this fixture.
  assert.equal((await f.request('/api/jobs', 'GET', undefined, ownerCookie)).status, 503);
  assert.equal((await f.request('/api/jobs', 'GET', undefined, adminCookie)).status, 503);
});

test('job routes need the same role when the feature is off', async (t) => {
  const previous = process.env.AGENT_CENTRAL_JOBS;
  delete process.env.AGENT_CENTRAL_JOBS;
  t.after(() => { if (previous !== undefined) process.env.AGENT_CENTRAL_JOBS = previous; });
  const f = await fixture(t);
  const ownerCookie = await setupOwner(f);
  const memberCookie = await createUserSession(f, ownerCookie, 'member1', 'member');
  assert.equal((await f.request('/api/jobs', 'GET', undefined, memberCookie)).status, 403);
  assert.equal((await f.request('/api/jobs', 'GET', undefined, ownerCookie)).status, 404);
});
