import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { BacklogEventDraft, EventSink } from '../src/backlog-events.ts';
import { createApp } from '../src/server.ts';

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'backlog-soft-delete-test-'));
  const dbPath = join(directory, 'test.sqlite');
  const modelPath = join(directory, 'model.json');
  const events: BacklogEventDraft[] = [];
  let sinkError: Error | null = null;
  const sink: EventSink = (event) => {
    if (sinkError) throw sinkError;
    events.push(event);
  };
  let server = createApp({ dbPath, modelPath, webRoot: directory, eventSink: sink });
  let base = '';
  async function start() {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    base = `http://127.0.0.1:${address.port}`;
  }
  async function close() {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
  await start();
  t.after(async () => { await close(); await rm(directory, { recursive: true, force: true }); });
  return {
    dbPath,
    events,
    setSinkError(error: Error | null) { sinkError = error; },
    async restart() {
      await close();
      server = createApp({ dbPath, modelPath, webRoot: directory, eventSink: sink });
      await start();
    },
    async request(path: string, method = 'GET', body?: unknown) {
      const response = await fetch(base + path, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = response.status === 204 ? undefined : await response.json();
      return { status: response.status, data };
    },
  };
}

function withDatabase<T>(dbPath: string, work: (db: DatabaseSync) => T): T {
  using db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  return work(db);
}

test('soft deletes hide records, retain relationships, cascade, and emit events', async (t) => {
  const f = await fixture(t);
  const project = (await f.request('/api/projects', 'POST', { name: 'Soft project' })).data.project;
  const tag = (await f.request('/api/tags', 'POST', { name: 'Soft tag', color: 'teal' })).data.tag;
  const todo = { id: randomUUID(), text: 'Retained to-do', done: false };
  const task = (await f.request('/api/tasks', 'POST', {
    projectId: project.id,
    title: 'Soft task',
    tagIds: [tag.id],
    todos: [todo],
  })).data.task;

  assert.deepEqual(f.events.map((event) => event.type), [
    'backlog.project.created',
    'backlog.tag.created',
    'backlog.task.created',
  ]);

  assert.equal((await f.request(`/api/projects/${project.id}`, 'PATCH', { name: 'Renamed project' })).status, 200);
  assert.equal((await f.request(`/api/tags/${tag.id}`, 'PATCH', { name: 'Renamed tag' })).status, 200);
  assert.equal((await f.request(`/api/tasks/${task.id}`, 'PATCH', { title: 'Renamed task' })).status, 200);
  const updated = f.events.filter((event) => event.type.endsWith('.updated'));
  assert.equal(updated.length, 3);
  assert.ok(updated.every((event) => event.payload.before && event.payload.after));

  assert.equal((await f.request(`/api/tags/${tag.id}`, 'DELETE')).status, 204);
  const deletedTag = f.events.find((event) => event.type === 'backlog.tag.deleted');
  assert.ok(deletedTag);
  assert.equal(deletedTag.payload.after.nameKey, `deleted:${tag.id}`);
  assert.equal(deletedTag.payload.after.deletedNameKey, 'renamed tag');
  assert.deepEqual((await f.request('/api/tasks')).data.tasks[0].tagIds, []);

  assert.equal((await f.request(`/api/projects/${project.id}`, 'DELETE')).status, 204);
  const deletedProject = f.events.find((event) => event.type === 'backlog.project.deleted');
  assert.ok(deletedProject);
  assert.deepEqual(deletedProject.payload.taskIds, [task.id]);
  assert.deepEqual((await f.request('/api/projects')).data.projects, []);
  assert.deepEqual((await f.request('/api/tasks')).data.tasks, []);

  withDatabase(f.dbPath, (db) => {
    assert.notEqual(db.prepare('SELECT deletedAt FROM projects WHERE id = ?').get(project.id)?.deletedAt, null);
    assert.notEqual(db.prepare('SELECT deletedAt FROM tasks WHERE id = ?').get(task.id)?.deletedAt, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM task_tags WHERE taskId = ? AND tagId = ?').get(task.id, tag.id)?.count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM task_todos WHERE taskId = ?').get(task.id)?.count, 1);
  });

  const reused = await f.request('/api/tags', 'POST', { name: 'Renamed tag', color: 'gold' });
  assert.equal(reused.status, 201);
  assert.notEqual(reused.data.tag.id, tag.id);
  assert.deepEqual((await f.request('/api/tags')).data.tags.map((item: { id: string }) => item.id), [reused.data.tag.id]);

  const restoredAt = new Date().toISOString();
  withDatabase(f.dbPath, (db) => {
    db.prepare('UPDATE projects SET deletedAt = NULL, updatedAt = ? WHERE id = ?').run(restoredAt, project.id);
    db.prepare('UPDATE tasks SET deletedAt = NULL, updatedAt = ? WHERE id = ?').run(restoredAt, task.id);
  });
  const restoredProjects = (await f.request('/api/projects')).data.projects;
  assert.deepEqual(restoredProjects.map((item: { id: string }) => item.id), [project.id]);
  const restoredTasks = (await f.request('/api/tasks')).data.tasks;
  assert.deepEqual(restoredTasks.map((item: { id: string }) => item.id), [task.id]);
  assert.deepEqual(restoredTasks[0].tagIds, []);
  assert.deepEqual(restoredTasks[0].todos, [todo]);
});

test('soft-deleted to-do IDs stay reserved until the task is purged', async (t) => {
  const f = await fixture(t);
  const project = (await f.request('/api/projects', 'POST', { name: 'Reserved IDs' })).data.project;
  const todoId = randomUUID();
  const task = (await f.request('/api/tasks', 'POST', {
    projectId: project.id,
    title: 'Original task',
    todos: [{ id: todoId, text: 'Original', done: false }],
  })).data.task;

  assert.equal((await f.request(`/api/tasks/${task.id}`, 'DELETE')).status, 204);
  const rejected = await f.request('/api/tasks', 'POST', {
    projectId: project.id,
    title: 'Reused to-do',
    todos: [{ id: todoId, text: 'Reused', done: false }],
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.data.error, 'To-do ID is already in use.');

  const fresh = await f.request('/api/tasks', 'POST', {
    projectId: project.id,
    title: 'Fresh to-do',
    todos: [{ id: randomUUID(), text: 'Fresh', done: false }],
  });
  assert.equal(fresh.status, 201);
});

test('a failed event write rolls back the domain write', async (t) => {
  const f = await fixture(t);
  f.setSinkError(new Error('event log unavailable'));

  const failed = await f.request('/api/projects', 'POST', { name: 'Should roll back' });
  assert.equal(failed.status, 500);
  assert.deepEqual((await f.request('/api/projects')).data.projects, []);

  f.setSinkError(null);
  const created = await f.request('/api/projects', 'POST', { name: 'Committed' });
  assert.equal(created.status, 201);
  assert.deepEqual((await f.request('/api/projects')).data.projects.map((item: { name: string }) => item.name), ['Committed']);
});

test('validation and missing references emit no events', async (t) => {
  const f = await fixture(t);
  const before = f.events.length;

  assert.equal((await f.request('/api/tasks', 'POST', {
    projectId: randomUUID(),
    title: 'Missing project',
  })).status, 400);
  assert.equal(f.events.length, before);

  const project = (await f.request('/api/projects', 'POST', { name: 'Valid project' })).data.project;
  const tag = (await f.request('/api/tags', 'POST', { name: 'Valid tag', color: 'blue' })).data.tag;
  const afterCreate = f.events.length;
  assert.equal((await f.request('/api/tags', 'POST', { name: 'Valid tag', color: 'red' })).status, 400);
  assert.equal(f.events.length, afterCreate);

  const task = (await f.request('/api/tasks', 'POST', {
    projectId: project.id,
    title: 'Valid task',
    tagIds: [tag.id],
  })).data.task;
  const afterTask = f.events.length;
  assert.equal((await f.request(`/api/tasks/${task.id}`, 'PATCH', { tagIds: [randomUUID()] })).status, 400);
  assert.equal(f.events.length, afterTask);
});
