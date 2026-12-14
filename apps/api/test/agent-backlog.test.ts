import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/server.ts';
import { openStore, type Task } from '../src/store.ts';
import { SecretsService } from '../src/secrets.ts';
import type { AgentTokenPatch, AgentTokenRecord, SecretAuditRecord, SecretEnvironment, SecretRecord, SecretsPersistence } from '../src/secrets-store.ts';
import { assert } from './expected-v3.ts';

class MemorySecrets implements SecretsPersistence {
  tokensById = new Map<string, AgentTokenRecord>();
  auditList: SecretAuditRecord[] = [];

  async environments() { return [] as SecretEnvironment[]; }
  async environment() { return null; }
  async createEnvironment(record: SecretEnvironment) { return record; }
  async updateEnvironment() { return null; }
  async deleteEnvironment() { return false; }
  async secrets() { return [] as SecretRecord[]; }
  async secret() { return null; }
  async createSecret(record: SecretRecord) { return record; }
  async updateSecret() { return null; }
  async deleteSecret() { return false; }
  async replaceSecrets() { return [] as SecretRecord[]; }
  async tokens() { return [...this.tokensById.values()].map(token => ({ ...token, scopes: [...token.scopes], environmentIds: [...token.environmentIds] })); }
  async token(id: string) {
    const token = this.tokensById.get(id);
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
  async updateToken(id: string, patch: AgentTokenPatch) {
    const token = this.tokensById.get(id);
    if (!token) return null;
    const next = { ...token, ...patch };
    this.tokensById.set(id, next);
    return { ...next, scopes: [...next.scopes], environmentIds: [...next.environmentIds] };
  }
  async deleteToken() { return false; }
  async audit(record: SecretAuditRecord) { this.auditList.push({ ...record }); }
  async audits(limit: number) { return this.auditList.slice(-limit).reverse().map(record => ({ ...record })); }
}

test('agent backlog writes require write:backlog and persist blocked-by dependencies', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-backlog-'));
  const backlog = openStore(join(directory, 'backlog.sqlite'));
  const persistence = new MemorySecrets();
  const secrets = new SecretsService(persistence, { keyPath: join(directory, 'secrets.key') });
  const writer = (await secrets.createToken({ name: 'writer', scopes: ['write:backlog'] })).token;
  const reader = (await secrets.createToken({ name: 'reader', scopes: ['read:backlog'] })).token;
  const ambiguousBase = {
    projectId: 'bbbbbbbb-0000-4000-8000-000000000000',
    title: 'Ambiguous',
    description: '',
    priority: 'medium' as const,
    dueDate: null,
    dueTime: null,
    status: 'backlog' as const,
    tagIds: [] as string[],
    blockedBy: [] as string[],
    todos: [],
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
  const ambiguousTasks: Task[] = [
    { ...ambiguousBase, id: 'aaaaaaaa-0000-4000-8000-000000000001' },
    { ...ambiguousBase, id: 'aaaaaaaa-0000-4000-8000-000000000002' },
  ];
  const server = createApp({
    dbPath: join(directory, 'internal.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: {
      ...backlog,
      tasks: async () => [...await backlog.tasks(), ...ambiguousTasks],
      secrets: persistence,
    },
    env: { AUTH_MODE: 'off' },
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

  async function request(path: string, method = 'GET', body?: unknown, token = writer) {
    const response = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
  }

  const project = await request('/api/agent/backlog/projects', 'POST', { name: 'Agent' });
  assert.equal(project.status, 201);
  const tag = await request('/api/agent/backlog/tags', 'POST', { name: 'Agents', color: 'blue' });
  assert.equal(tag.status, 201);

  const blocker = await request('/api/agent/backlog/tasks', 'POST', {
    projectId: project.data.project.id,
    title: 'Blocker',
    status: 'done',
  });
  assert.equal(blocker.status, 201);
  const task = await request('/api/agent/backlog/tasks', 'POST', {
    projectId: project.data.project.id,
    title: 'Agent task',
    tagIds: [tag.data.tag.id],
    blockedBy: [blocker.data.task.id],
  });
  assert.equal(task.status, 201);
  assert.deepEqual(task.data.task.blockedBy, [blocker.data.task.id]);

  const fetched = await request(`/api/agent/backlog/tasks/${task.data.task.id}`);
  assert.equal(fetched.status, 200);
  assert.deepEqual(fetched.data.task.blockedBy, [blocker.data.task.id]);

  const updated = await request(`/api/agent/backlog/tasks/${task.data.task.id}`, 'PATCH', { status: 'done', blockedBy: [] });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.task.status, 'done');
  assert.deepEqual(updated.data.task.blockedBy, []);

  const prefix = task.data.task.id.slice(0, 8);
  const fetchedByPrefix = await request(`/api/agent/backlog/tasks/${prefix}`);
  assert.equal(fetchedByPrefix.status, 200);
  assert.equal(fetchedByPrefix.data.task.id, task.data.task.id);
  const updatedByPrefix = await request(`/api/agent/backlog/tasks/${prefix}`, 'PATCH', { title: 'Agent task (prefix)' });
  assert.equal(updatedByPrefix.status, 200);
  assert.equal(updatedByPrefix.data.task.id, task.data.task.id);
  assert.equal(updatedByPrefix.data.task.title, 'Agent task (prefix)');

  const ambiguous = await request('/api/agent/backlog/tasks/aaaaaaaa');
  assert.equal(ambiguous.status, 400);
  assert.match(ambiguous.data.error, /ambiguous task id prefix/i);

  const unknown = await request('/api/agent/backlog/tasks/ffffffff');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.error, 'Task not found.');

  const tooShort = await request('/api/agent/backlog/tasks/abc');
  assert.equal(tooShort.status, 404);
  assert.equal(tooShort.data.error, 'Task not found.');

  const malformed = await request('/api/agent/backlog/tasks/zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.data.error, 'Invalid ID.');

  const longDescription = await request(`/api/agent/backlog/tasks/${task.data.task.id}`, 'PATCH', {
    description: 'x'.repeat(5001),
  });
  assert.equal(longDescription.status, 400);
  assert.equal(longDescription.data.error, 'Description must be a string of at most 5000 characters.');

  const forbidden = await request('/api/agent/backlog/tasks', 'POST', {
    projectId: project.data.project.id,
    title: 'Read-only write',
  }, reader);
  assert.equal(forbidden.status, 403);
  assert.equal((await request('/api/agent/backlog/tasks', 'DELETE', undefined, writer)).status, 404);
  assert.equal(persistence.auditList.some(record => record.action === 'backlog.task.create'), true);
});
