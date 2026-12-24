import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Driver } from 'neo4j-driver';
import type { BacklogEventDraft } from '../src/backlog-events.ts';
import { createEventsBacklogStore } from '../src/neo4j-events-store.ts';
import type { Neo4jBacklogStore, Neo4jConfig } from '../src/neo4j-store.ts';
import type { Project, Task, Tag } from '../src/store.ts';
import { HttpError } from '../src/validation.ts';

const createdAt = '2026-11-27T18:00:00.000Z';

function makeProject(id = randomUUID()): Project {
  return { id, name: 'Project', createdAt };
}

function makeTask(overrides: Partial<Task> & { projectId: string }): Task {
  return {
    id: randomUUID(),
    title: 'Task',
    description: '',
    priority: 'medium',
    dueDate: null,
    dueTime: null,
    status: 'backlog',
    tagIds: [],
    blockedBy: [],
    todos: [],
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function fixture(initial: { projects?: Project[]; tags?: Tag[]; tasks?: Task[] } = {}) {
  const projects = [...(initial.projects ?? [makeProject()])];
  const tags = [...(initial.tags ?? [])];
  const tasks = [...(initial.tasks ?? [])];
  const events: BacklogEventDraft[] = [];

  function cloneTask(task: Task): Task {
    return {
      ...task,
      tagIds: [...task.tagIds],
      blockedBy: [...task.blockedBy],
      todos: task.todos.map((todo) => ({ ...todo })),
    };
  }

  function applyEvent(type: string, payload: BacklogEventDraft['payload']) {
    if (type !== 'backlog.task.created' && type !== 'backlog.task.updated') return;
    const after = payload.after as unknown as Task;
    const task: Task = {
      id: String(after.id),
      projectId: String(after.projectId),
      title: String(after.title),
      description: String(after.description ?? ''),
      priority: after.priority as Task['priority'],
      dueDate: after.dueDate == null ? null : String(after.dueDate),
      dueTime: after.dueTime == null ? null : String(after.dueTime),
      status: after.status as Task['status'],
      tagIds: Array.isArray(after.tagIds) ? after.tagIds.map(String) : [],
      blockedBy: Array.isArray(after.blockedBy) ? after.blockedBy.map(String) : [],
      todos: Array.isArray(after.todos)
        ? after.todos.map((todo) => ({ ...(todo as Task['todos'][number]) }))
        : [],
      createdAt: String(after.createdAt),
      updatedAt: String(after.updatedAt),
    };
    const index = tasks.findIndex((candidate) => candidate.id === task.id);
    if (index >= 0) tasks[index] = task;
    else tasks.push(task);
  }

  const driver = {
    session: () => ({
      executeWrite: async <T>(
        work: (tx: { run: (query: string, params?: Record<string, unknown>) => Promise<{ records: never[] }> }) => Promise<T>,
      ) => work({
        run: async (_query, params = {}) => {
          const payload = JSON.parse(String(params.payloadJson ?? '{}')) as BacklogEventDraft['payload'];
          if (typeof params.type === 'string' && payload.after) {
            events.push({
              id: String(params.id),
              type: params.type as BacklogEventDraft['type'],
              version: 1,
              source: 'backlog-tracker',
              environment: params.environment as BacklogEventDraft['environment'],
              subject: String(params.subject),
              occurredAt: String(params.occurredAt),
              correlationId: String(params.correlationId),
              causationId: (params.causationId ?? null) as string | null,
              payload,
            });
            applyEvent(params.type, payload);
          }
          return { records: [] };
        },
      }),
      close: async () => {},
    }),
    close: async () => {},
  } as unknown as Driver;

  const base = {
    projects: async () => projects.map((project) => ({ ...project })),
    tags: async () => tags.map((tag) => ({ ...tag })),
    tasks: async () => tasks.map(cloneTask),
    close: async () => {},
  } as unknown as Neo4jBacklogStore;

  const config: Neo4jConfig = {
    uri: 'bolt://127.0.0.1:7687',
    user: 'neo4j',
    password: 'test',
    database: 'neo4j',
    environment: 'dev',
    writeTimeoutMs: 100,
    driver,
  };

  return {
    store: createEventsBacklogStore(base, config),
    projects,
    tasks,
    events,
  };
}

function httpError(status: number, message: string) {
  return (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, status);
    assert.equal(error.message, message);
    return true;
  };
}

test('event-store task create defaults blockedBy to an empty snapshot list', async () => {
  const project = makeProject();
  const f = fixture({ projects: [project] });

  const created = await f.store.createTask({ projectId: project.id, title: 'No blockers' });
  assert.deepEqual(created.blockedBy, []);

  const event = f.events.at(-1)!;
  assert.equal(event.type, 'backlog.task.created');
  assert.deepEqual(event.payload.after.blockedBy, []);
  await f.store.close();
});

test('event-store task create preserves sorted blockedBy and rejects missing blockers', async () => {
  const project = makeProject();
  const blockerA = makeTask({ projectId: project.id, title: 'Blocker A' });
  const blockerB = makeTask({ projectId: project.id, title: 'Blocker B' });
  const f = fixture({ projects: [project], tasks: [blockerA, blockerB] });

  const expected = [blockerA.id, blockerB.id].sort();
  const created = await f.store.createTask({
    projectId: project.id,
    title: 'Blocked',
    blockedBy: [blockerB.id, blockerA.id],
  });
  assert.deepEqual(created.blockedBy, expected);
  const event = f.events.at(-1)!;
  assert.equal(event.type, 'backlog.task.created');
  assert.deepEqual(event.payload.after.blockedBy, expected);

  const beforeInvalid = f.events.length;
  await assert.rejects(
    () => f.store.createTask({ projectId: project.id, title: 'Missing', blockedBy: [randomUUID()] }),
    httpError(400, 'Blocked-by task does not exist.'),
  );
  assert.equal(f.events.length, beforeInvalid);
  await f.store.close();
});

test('event-store task update preserves and replaces blockedBy', async () => {
  const project = makeProject();
  const first = makeTask({ projectId: project.id, title: 'First' });
  const second = makeTask({ projectId: project.id, title: 'Second', blockedBy: [first.id] });
  const third = makeTask({ projectId: project.id, title: 'Third' });
  const f = fixture({ projects: [project], tasks: [first, second, third] });

  const renamed = await f.store.updateTask(second.id, { title: 'Renamed' });
  assert.equal(renamed.title, 'Renamed');
  assert.deepEqual(renamed.blockedBy, [first.id]);
  const renameEvent = f.events.at(-1)!;
  assert.equal(renameEvent.type, 'backlog.task.updated');
  assert.deepEqual(renameEvent.payload.before?.blockedBy, [first.id]);
  assert.deepEqual(renameEvent.payload.after.blockedBy, [first.id]);

  const blocked = await f.store.updateTask(third.id, { blockedBy: [second.id] });
  assert.deepEqual(blocked.blockedBy, [second.id]);
  const blockedEvent = f.events.at(-1)!;
  assert.deepEqual(blockedEvent.payload.before?.blockedBy, []);
  assert.deepEqual(blockedEvent.payload.after.blockedBy, [second.id]);

  const cleared = await f.store.updateTask(third.id, { blockedBy: [] });
  assert.deepEqual(cleared.blockedBy, []);
  assert.deepEqual(f.events.at(-1)!.payload.after.blockedBy, []);
  await f.store.close();
});

test('event-store task update rejects self, missing, and cyclic blockers without emitting events', async () => {
  const project = makeProject();
  const first = makeTask({ projectId: project.id, title: 'First' });
  const second = makeTask({ projectId: project.id, title: 'Second', blockedBy: [first.id] });
  const third = makeTask({ projectId: project.id, title: 'Third', blockedBy: [second.id] });
  const f = fixture({ projects: [project], tasks: [first, second, third] });

  const beforeInvalid = f.events.length;
  await assert.rejects(
    () => f.store.updateTask(third.id, { blockedBy: [third.id] }),
    httpError(400, 'A task cannot block itself.'),
  );
  await assert.rejects(
    () => f.store.updateTask(third.id, { blockedBy: [randomUUID()] }),
    httpError(400, 'Blocked-by task does not exist.'),
  );
  await assert.rejects(
    () => f.store.updateTask(second.id, { blockedBy: [third.id] }),
    httpError(400, 'Blocked-by tasks would create a cycle.'),
  );
  assert.equal(f.events.length, beforeInvalid);
  await f.store.close();
});
