import { randomUUID } from 'node:crypto';
import neo4j, { type Driver } from 'neo4j-driver';
import {
  createBacklogEventDraft,
  projectEventSnapshot,
  tagEventSnapshot,
  taskEventSnapshot,
  type BacklogEventDraft,
} from './backlog-events.ts';
import type { BacklogStore } from './backlog-store.ts';
import { appendEvent, type Neo4jBacklogStore, type Neo4jConfig } from './neo4j-store.ts';
import type { Project, Tag, Task } from './store.ts';
import { HttpError, resolveDueTime, type TagInput, type TaskInput } from './validation.ts';

export function createEventsBacklogStore(
  base: Neo4jBacklogStore,
  config: Neo4jConfig,
): Neo4jBacklogStore {
  const environment = config.environment ?? 'dev';
  const timeoutMs = config.writeTimeoutMs ?? 2000;
  const driver: Driver = config.driver ?? neo4j.driver(config.uri, neo4j.auth.basic(config.user, config.password), {
    disableLosslessIntegers: true,
    connectionTimeout: 10_000,
    maxConnectionPoolSize: 5,
  });

  async function append(event: BacklogEventDraft): Promise<void> {
    const session = driver.session({ database: config.database });
    try {
      await session.executeWrite((tx) => appendEvent(tx, event));
    } finally {
      await session.close();
    }
  }

  async function waitFor<T>(
    read: () => T | Promise<T>,
    predicate: (value: T) => boolean,
    description: string,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await read();
      if (predicate(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new HttpError(503, `Timed out waiting for Graph projection: ${description}.`);
  }

  async function activeProject(id: string): Promise<Project> {
    const project = (await base.projects()).find((candidate) => candidate.id === id);
    if (!project) throw new HttpError(404, 'Project not found.');
    return project;
  }

  async function activeTag(id: string): Promise<Tag> {
    const tag = (await base.tags()).find((candidate) => candidate.id === id);
    if (!tag) throw new HttpError(404, 'Tag not found.');
    return tag;
  }

  async function activeTask(id: string): Promise<Task> {
    const task = (await base.tasks()).find((candidate) => candidate.id === id);
    if (!task) throw new HttpError(404, 'Task not found.');
    return task;
  }

  async function requireProjectRef(id: string): Promise<void> {
    if (!(await base.projects()).some((project) => project.id === id)) {
      throw new HttpError(400, 'Project does not exist.');
    }
  }

  async function requireTagRefs(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const tags = await base.tags();
    for (const id of ids) {
      if (!tags.some((tag) => tag.id === id)) throw new HttpError(400, 'Tag does not exist.');
    }
  }

  async function requireTodoIdsFree(ids: string[], excludeTaskId = ''): Promise<void> {
    if (!ids.length) return;
    const tasks = await base.tasks();
    for (const id of ids) {
      if (tasks.some((task) => task.id !== excludeTaskId && task.todos.some((todo) => todo.id === id))) {
        throw new HttpError(400, 'To-do ID is already in use.');
      }
    }
  }

  async function requireBlockerRefs(taskId: string, blockedBy: string[]): Promise<void> {
    if (!blockedBy.length) return;
    if (blockedBy.includes(taskId)) throw new HttpError(400, 'A task cannot block itself.');
    const tasks = await base.tasks();
    const byId = new Map(tasks.map((task) => [task.id, task]));
    for (const id of blockedBy) {
      if (!byId.has(id)) throw new HttpError(400, 'Blocked-by task does not exist.');
    }
    const byTask = new Map(tasks.map((task) => [task.id, task.blockedBy]));
    const reaches = (start: string, target: string): boolean => {
      const seen = new Set<string>();
      const stack = [start];
      while (stack.length) {
        const current = stack.pop()!;
        if (current === target) return true;
        if (seen.has(current)) continue;
        seen.add(current);
        stack.push(...(byTask.get(current) ?? []));
      }
      return false;
    };
    for (const blockerId of blockedBy) {
      if (reaches(blockerId, taskId)) throw new HttpError(400, 'Blocked-by tasks would create a cycle.');
    }
  }

  return {
    ...base,

    async createProject(name: string) {
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      await append(createBacklogEventDraft({
        type: 'backlog.project.created',
        environment,
        subject: `project:${id}`,
        occurredAt: createdAt,
        payload: { after: projectEventSnapshot({ id, name, createdAt }, createdAt) },
      }));
      const projects = await waitFor(
        () => base.projects(),
        (value) => value.some((project) => project.id === id),
        'project create',
      );
      return projects.find((project) => project.id === id)!;
    },

    async updateProject(id: string, name: string) {
      const previous = await activeProject(id);
      const updatedAt = new Date().toISOString();
      await append(createBacklogEventDraft({
        type: 'backlog.project.updated',
        environment,
        subject: `project:${id}`,
        occurredAt: updatedAt,
        payload: {
          before: projectEventSnapshot(previous, previous.createdAt),
          after: projectEventSnapshot({ id, name, createdAt: previous.createdAt }, updatedAt),
        },
      }));
      const projects = await waitFor(
        () => base.projects(),
        (value) => value.some((project) => project.id === id && project.name === name),
        'project update',
      );
      return projects.find((project) => project.id === id)!;
    },

    async deleteProject(id: string) {
      const previous = await activeProject(id);
      const taskIds = (await base.tasks())
        .filter((task) => task.projectId === id)
        .map((task) => task.id);
      const deletedAt = new Date().toISOString();
      await append(createBacklogEventDraft({
        type: 'backlog.project.deleted',
        environment,
        subject: `project:${id}`,
        occurredAt: deletedAt,
        payload: {
          after: projectEventSnapshot(previous, deletedAt, deletedAt),
          taskIds,
        },
      }));
      await waitFor(
        () => base.projects(),
        (projects) => !projects.some((project) => project.id === id),
        'project delete',
      );
      await waitFor(
        () => base.tasks(),
        (tasks) => !tasks.some((task) => task.projectId === id),
        'project task cascade',
      );
    },

    async createTag(input: TagInput) {
      const nameKey = input.name.toLowerCase();
      if ((await base.tags()).some((tag) => tag.name.toLowerCase() === nameKey)) {
        throw new HttpError(400, 'A tag with that name already exists.');
      }
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      await append(createBacklogEventDraft({
        type: 'backlog.tag.created',
        environment,
        subject: `tag:${id}`,
        occurredAt: createdAt,
        payload: {
          after: tagEventSnapshot(
            { id, name: input.name, color: input.color, createdAt },
            { nameKey, updatedAt: createdAt },
          ),
        },
      }));
      const tags = await waitFor(
        () => base.tags(),
        (value) => value.some((tag) => tag.id === id),
        'tag create',
      );
      return tags.find((tag) => tag.id === id)!;
    },

    async updateTag(id: string, input: Partial<TagInput>) {
      const previous = await activeTag(id);
      const name = input.name ?? previous.name;
      const color = input.color ?? previous.color;
      const nameKey = name.toLowerCase();
      if ((await base.tags()).some((tag) => tag.id !== id && tag.name.toLowerCase() === nameKey)) {
        throw new HttpError(400, 'A tag with that name already exists.');
      }
      const updatedAt = new Date().toISOString();
      await append(createBacklogEventDraft({
        type: 'backlog.tag.updated',
        environment,
        subject: `tag:${id}`,
        occurredAt: updatedAt,
        payload: {
          before: tagEventSnapshot(previous, {
            nameKey: previous.name.toLowerCase(),
            updatedAt: previous.createdAt,
          }),
          after: tagEventSnapshot(
            { id, name, color, createdAt: previous.createdAt },
            { nameKey, updatedAt },
          ),
        },
      }));
      const tags = await waitFor(
        () => base.tags(),
        (value) => value.some((tag) => tag.id === id && tag.name === name && tag.color === color),
        'tag update',
      );
      return tags.find((tag) => tag.id === id)!;
    },

    async deleteTag(id: string) {
      const previous = await activeTag(id);
      const deletedAt = new Date().toISOString();
      await append(createBacklogEventDraft({
        type: 'backlog.tag.deleted',
        environment,
        subject: `tag:${id}`,
        occurredAt: deletedAt,
        payload: {
          after: tagEventSnapshot(previous, {
            nameKey: `deleted:${id}`,
            deletedNameKey: previous.name.toLowerCase(),
            updatedAt: deletedAt,
            deletedAt,
          }),
        },
      }));
      await waitFor(
        () => base.tags(),
        (tags) => !tags.some((tag) => tag.id === id),
        'tag delete',
      );
    },

    async createTask(input: Partial<TaskInput>) {
      const data = {
        description: '',
        priority: 'medium',
        dueDate: null,
        dueTime: null,
        status: 'backlog',
        tagIds: [],
        blockedBy: [],
        todos: [],
        ...input,
      } as TaskInput;
      const dueTime = resolveDueTime(data.dueDate, input.dueTime);
      const tagIds = [...data.tagIds].sort();
      const blockedBy = [...(data.blockedBy ?? [])].sort();
      const todos = data.todos ?? [];
      const todoIds = todos.map((todo) => todo.id);
      if (new Set(todoIds).size !== todoIds.length) throw new HttpError(400, 'To-do IDs must be unique.');
      const id = randomUUID();
      await requireProjectRef(data.projectId);
      await requireTagRefs(tagIds);
      await requireBlockerRefs(id, blockedBy);
      await requireTodoIdsFree(todoIds);
      const createdAt = new Date().toISOString();
      await append(createBacklogEventDraft({
        type: 'backlog.task.created',
        environment,
        subject: `task:${id}`,
        occurredAt: createdAt,
        payload: {
          after: taskEventSnapshot({
            id,
            projectId: data.projectId,
            title: data.title,
            description: data.description,
            priority: data.priority,
            dueDate: data.dueDate,
            dueTime,
            status: data.status,
            tagIds,
            blockedBy,
            todos,
            createdAt,
            updatedAt: createdAt,
          }),
        },
      }));
      const tasks = await waitFor(
        () => base.tasks(),
        (value) => value.some((task) => task.id === id),
        'task create',
      );
      return tasks.find((task) => task.id === id)!;
    },

    async updateTask(id: string, input: Partial<TaskInput>) {
      const previous = await activeTask(id);
      const data = { ...previous, ...input };
      const tagIds = input.tagIds === undefined ? previous.tagIds : [...input.tagIds].sort();
      const blockedBy = input.blockedBy === undefined ? previous.blockedBy : [...input.blockedBy].sort();
      const todos = input.todos === undefined ? previous.todos : input.todos;
      const todoIds = todos.map((todo) => todo.id);
      if (input.todos !== undefined && new Set(todoIds).size !== todoIds.length) {
        throw new HttpError(400, 'To-do IDs must be unique.');
      }
      const dueTime = resolveDueTime(data.dueDate, input.dueTime, previous.dueTime);
      await requireProjectRef(data.projectId);
      if (input.tagIds !== undefined) await requireTagRefs(tagIds);
      if (input.blockedBy !== undefined) await requireBlockerRefs(id, blockedBy);
      if (input.todos !== undefined) await requireTodoIdsFree(todoIds, id);
      const updatedAt = new Date().toISOString();
      const after = {
        id,
        projectId: data.projectId,
        title: data.title,
        description: data.description,
        priority: data.priority,
        dueDate: data.dueDate,
        dueTime,
        status: data.status,
        tagIds,
        blockedBy,
        todos,
        createdAt: previous.createdAt,
        updatedAt,
      };
      await append(createBacklogEventDraft({
        type: 'backlog.task.updated',
        environment,
        subject: `task:${id}`,
        occurredAt: updatedAt,
        payload: {
          before: taskEventSnapshot(previous),
          after: taskEventSnapshot(after),
        },
      }));
      const tasks = await waitFor(
        () => base.tasks(),
        (value) => value.some((task) => task.id === id && task.updatedAt === updatedAt),
        'task update',
      );
      return tasks.find((task) => task.id === id)!;
    },

    async deleteTask(id: string) {
      const previous = await activeTask(id);
      const deletedAt = new Date().toISOString();
      await append(createBacklogEventDraft({
        type: 'backlog.task.deleted',
        environment,
        subject: `task:${id}`,
        occurredAt: deletedAt,
        payload: { after: taskEventSnapshot(previous, deletedAt) },
      }));
      await waitFor(
        () => base.tasks(),
        (tasks) => !tasks.some((task) => task.id === id),
        'task delete',
      );
    },

    async close() {
      await base.close();
      await driver.close();
    },
  } satisfies Neo4jBacklogStore & BacklogStore;
}
