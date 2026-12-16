import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { SecretsService } from '../src/secrets.ts';
import { HttpError } from '../src/validation.ts';
import {
  validateLedgerFilter,
  validateLedgerSessionInput,
  validateLedgerTaskInput,
  validateLedgerTaskPatch,
} from '../src/session-ledger.ts';
import type {
  LedgerFilter,
  LedgerSession,
  LedgerSessionInput,
  LedgerTask,
  LedgerTaskInput,
  LedgerTaskPatch,
  SessionLedgerStore,
} from '../src/session-ledger.ts';
import { MemorySecrets } from './helpers.ts';

const fakeSecret = `ghp_${'x'.repeat(20)}`;

class MemorySessionLedger implements SessionLedgerStore {
  sessions = new Map<string, LedgerSession>();
  tasks = new Map<string, LedgerTask>();

  private tasksFor(sessionId: string, filter: LedgerFilter = { limit: 50 }): LedgerTask[] {
    return [...this.tasks.values()]
      .filter(task => task.sessionId === sessionId)
      .filter(task => !filter.status || task.status === filter.status)
      .filter(task => !filter.repo || task.repos.some(repo => repo.fullName === filter.repo))
      .filter(task => !filter.backlogTaskId || task.backlogTaskId === filter.backlogTaskId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private view(session: LedgerSession, filter: LedgerFilter = { limit: 50 }): LedgerSession {
    return { ...session, tasks: this.tasksFor(session.id, filter) };
  }

  async listSessions(filter: LedgerFilter = { limit: 50 }): Promise<LedgerSession[]> {
    return [...this.sessions.values()]
      .filter(session => !filter.status || session.status === filter.status)
      .filter(session => !filter.sessionId || session.id === filter.sessionId)
      .filter(session => !filter.workspaceId || session.workspaceId === filter.workspaceId)
      .map(session => this.view(session, filter))
      .filter(session => (!filter.repo && !filter.backlogTaskId) || session.tasks!.length > 0)
      .slice(0, filter.limit)
      .map(session => ({ ...session, tasks: session.tasks!.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }));
  }

  async getSession(id: string): Promise<LedgerSession> {
    const session = this.sessions.get(id);
    if (!session) throw new HttpError(404, 'Session not found.');
    return this.view(session);
  }

  async upsertSession(input: LedgerSessionInput): Promise<LedgerSession> {
    const now = new Date().toISOString();
    const existing = this.sessions.get(input.id);
    const endedAt = input.status === 'completed' || input.status === 'abandoned'
      ? input.endedAt ?? existing?.endedAt ?? now
      : null;
    const session: LedgerSession = {
      id: input.id,
      title: input.title,
      status: input.status,
      summary: input.summary,
      workspaceId: input.workspaceId,
      agent: input.agent,
      startedAt: input.startedAt ?? existing?.startedAt ?? now,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      endedAt,
      tasks: [],
    };
    this.sessions.set(session.id, session);
    return this.view(session);
  }

  async listTasks(filter: LedgerFilter = { limit: 50 }): Promise<LedgerTask[]> {
    return [...this.tasks.values()]
      .filter(task => !filter.status || task.status === filter.status)
      .filter(task => !filter.sessionId || task.sessionId === filter.sessionId)
      .filter(task => !filter.workspaceId || task.workspaceId === filter.workspaceId)
      .filter(task => !filter.backlogTaskId || task.backlogTaskId === filter.backlogTaskId)
      .filter(task => !filter.repo || task.repos.some(repo => repo.fullName === filter.repo))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, filter.limit);
  }

  async getTask(id: string): Promise<LedgerTask> {
    const task = [...this.tasks.values()].find(candidate => candidate.id === id || candidate.key === id);
    if (!task) throw new HttpError(404, 'Task not found.');
    return task;
  }

  async upsertTask(input: LedgerTaskInput): Promise<LedgerTask> {
    if (!this.sessions.has(input.sessionId)) throw new HttpError(404, 'Session not found. Write the session first.');
    const key = `${input.sessionId}:${input.slug}`;
    const existing = [...this.tasks.values()].find(task => task.id === input.id || task.key === key);
    const now = new Date().toISOString();
    const task: LedgerTask = {
      id: existing?.id ?? input.id ?? randomUUID(),
      key: existing?.key ?? key,
      sessionId: input.sessionId,
      slug: input.slug,
      title: input.title,
      status: input.status,
      summary: input.summary,
      backlogTaskId: input.backlogTaskId,
      workspaceId: input.workspaceId,
      blockers: input.blockers,
      repos: input.repos,
      branches: input.branches,
      pullRequests: input.pullRequests,
      artifacts: input.artifacts,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      endedAt: input.status === 'completed' || input.status === 'abandoned'
        ? existing?.endedAt ?? now
        : null,
    };
    this.tasks.set(task.id, task);
    return task;
  }

  async updateTask(id: string, patch: LedgerTaskPatch): Promise<LedgerTask> {
    const existing = await this.getTask(id);
    return this.upsertTask({
      ...existing,
      ...patch,
      id: existing.id,
      sessionId: existing.sessionId,
    });
  }
}

test('validates ledger inputs, filters, and secret-like text', () => {
  const session = validateLedgerSessionInput({ id: 'session-one', title: 'Ledger', status: 'active' });
  assert.equal(session.id, 'session-one');
  assert.equal(session.status, 'active');

  const task = validateLedgerTaskInput({
    sessionId: 'session-one',
    title: 'Session ledger',
    status: 'blocked',
    summary: 'Waiting on the Graph migration.',
    backlogTaskId: '3a0d48b8-0c69-4111-9fab-223810caf144',
    blockers: ['Review pending'],
    repos: [{ fullName: 'trentluce-personal/home-monitoring', branch: 'agent/task' }],
    branches: [{ repo: 'trentluce-personal/home-monitoring', name: 'agent/task' }],
    pullRequests: [{ repo: 'trentluce-personal/home-monitoring', number: 42, state: 'open' }],
    artifacts: [{ kind: 'release', ref: 'artifact-1' }],
  });
  assert.equal(task.slug, 'session-ledger');
  assert.equal(task.repos[0]?.fullName, 'trentluce-personal/home-monitoring');
  assert.equal(task.pullRequests[0]?.number, 42);

  assert.throws(
    () => validateLedgerTaskInput({ sessionId: 's', title: 'x', summary: `token ${fakeSecret}` }),
    /looks like a secret/,
  );
  assert.throws(() => validateLedgerTaskInput({ sessionId: 's', title: 'x', status: 'running' }), /status/);
  assert.throws(() => validateLedgerTaskInput({ sessionId: 's', title: 'x', repos: [{ fullName: 'not-a-repo' }] }), /owner\/repository/);
  assert.throws(() => validateLedgerTaskPatch({ summary: 'x'.repeat(2001) }), /at most 2000/);
  assert.throws(() => validateLedgerFilter(new URLSearchParams({ status: 'running' }), 'session'), /Status/);
  assert.throws(() => validateLedgerFilter(new URLSearchParams({ limit: '0' }), 'task'), /Limit/);
});

test('session ledger API lists active work, reads details, and writes summaries', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'session-ledger-'));
  const backlog = openStore(join(directory, 'backlog.sqlite'));
  const persistence = new MemorySecrets();
  const secrets = new SecretsService(persistence, { keyPath: join(directory, 'secrets.key') });
  const writer = (await secrets.createToken({ name: 'writer', scopes: ['write:backlog'] })).token;
  const reader = (await secrets.createToken({ name: 'reader', scopes: ['read:backlog'] })).token;
  const ledger = new MemorySessionLedger();
  const server = createApp({
    dbPath: join(directory, 'internal.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: { ...backlog, ledger, secrets: persistence },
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

  async function request(path: string, method = 'GET', body?: unknown, token?: string) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
  }

  const created = await request('/api/agent/ledger/sessions', 'POST', {
    id: 'session-one',
    title: 'Ledger implementation',
    status: 'active',
    workspaceId: 'workspace-one',
    agent: 'feature-implementer',
    summary: 'Building the session ledger.',
  }, writer);
  assert.equal(created.status, 201);
  assert.equal(created.data.session.id, 'session-one');

  const task = await request('/api/agent/ledger/tasks', 'POST', {
    sessionId: 'session-one',
    title: 'Session ledger API',
    status: 'active',
    summary: 'Added Graph model, API, MCP tools, and UI.',
    backlogTaskId: '3a0d48b8-0c69-4111-9fab-223810caf144',
    repos: [{ fullName: 'trentluce-personal/home-monitoring', branch: 'agent/session-ledger' }],
    branches: [{ repo: 'trentluce-personal/home-monitoring', name: 'agent/session-ledger' }],
    pullRequests: [{ repo: 'trentluce-personal/home-monitoring', number: 7, state: 'open', url: 'https://example.test/pr/7' }],
    artifacts: [{ kind: 'doc', ref: 'docs/session-ledger.md' }],
  }, writer);
  assert.equal(task.status, 201);
  assert.equal(task.data.task.slug, 'session-ledger-api');
  assert.equal(task.data.task.repos.length, 1);

  const sessions = await request('/api/agent/ledger/sessions?status=active&repo=trentluce-personal%2Fhome-monitoring', 'GET', undefined, reader);
  assert.equal(sessions.status, 200);
  assert.equal(sessions.data.sessions.length, 1);
  assert.equal(sessions.data.sessions[0].tasks.length, 1);

  const tasks = await request('/api/agent/ledger/tasks?status=active&repo=trentluce-personal%2Fhome-monitoring', 'GET', undefined, reader);
  assert.equal(tasks.status, 200);
  assert.equal(tasks.data.tasks.length, 1);

  const detail = await request(`/api/agent/ledger/tasks/${task.data.task.id}`, 'GET', undefined, reader);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.task.pullRequests[0].number, 7);

  const summary = await request(`/api/agent/ledger/tasks/${task.data.task.id}/summary`, 'PATCH', {
    summary: 'Implemented and verified; ready for review.',
    status: 'completed',
    blockers: [],
  }, writer);
  assert.equal(summary.status, 200);
  assert.equal(summary.data.task.status, 'completed');
  assert.match(summary.data.task.summary, /verified/);

  const completed = await request('/api/agent/ledger/sessions/session-one', 'PATCH', {
    status: 'completed',
    summary: 'Ledger milestone complete.',
  }, writer);
  assert.equal(completed.status, 200);
  assert.equal(completed.data.session.status, 'completed');
  assert.ok(completed.data.session.endedAt);

  const ui = await request('/api/ledger/sessions?status=completed');
  assert.equal(ui.status, 200);
  assert.equal(ui.data.sessions.length, 1);

  const forbidden = await request('/api/agent/ledger/sessions', 'POST', { id: 'session-two' }, reader);
  assert.equal(forbidden.status, 403);

  const missingSession = await request('/api/agent/ledger/tasks', 'POST', {
    sessionId: 'missing',
    title: 'No session',
  }, writer);
  assert.equal(missingSession.status, 404);

  const secret = await request('/api/agent/ledger/tasks', 'POST', {
    sessionId: 'session-one',
    title: 'Secret leak',
    summary: fakeSecret,
  }, writer);
  assert.equal(secret.status, 400);
  assert.match(secret.data.error, /secret/);
});
