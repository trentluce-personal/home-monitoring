import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  createBacklogEventDraft,
  noopEventSink,
  projectEventSnapshot,
  tagEventSnapshot,
  taskEventSnapshot,
  type BacklogEnvironment,
  type BacklogEventDraft,
  type EventSink,
} from './backlog-events.ts';
import { HttpError, resolveDueTime, type TagInput, type TaskInput, type TodoItem } from './validation.ts';
import { checkModelDatabaseFiles, checkSqliteModelStartup, importModelDocuments, openExistingDatabase, openModelDocuments, refuseFileModeAfterCutover, sqliteModelNotReady, type ModelDocuments } from './model-sqlite.ts';
import { bootstrapSqlite } from './sqlite-bootstrap.ts';
import { checkSqliteStartup } from './sqlite-startup-check.ts';

export interface Project { id: string; name: string; createdAt: string }
export interface Tag extends TagInput { id: string; createdAt: string }
export interface Task extends TaskInput { id: string; createdAt: string; updatedAt: string; todos: TodoItem[] }

export interface SqliteSchema {
  userVersion: number;
  tables: {
    name: string;
    ddl: string | null;
    columns: { position: number; name: string; declaredType: string; notNull: boolean; defaultSql: string | null; primaryKeyPosition: number }[];
    foreignKeys: { id: number; sequence: number; table: string; from: string; to: string | null; onUpdate: string; onDelete: string; match: string }[];
    indexes: { name: string; unique: boolean; origin: string; partial: boolean; ddl: string | null; columns: { sequence: number; position: number; name: string | null }[] }[];
  }[];
}

function migrateBacklog(db: DatabaseSync) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5) throw new Error('Unsupported database schema version.');
    if (version === 0) db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
        createdAt TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
        description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 5000),
        priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
        dueDate TEXT,
        status TEXT NOT NULL DEFAULT 'backlog' CHECK (status IN ('backlog', 'in_progress', 'done')),
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE INDEX tasks_projectId ON tasks(projectId);
    `);
    if (version < 2) db.exec(`
      ALTER TABLE tasks ADD COLUMN dueTime TEXT CHECK (
        dueTime IS NULL OR (
          dueDate IS NOT NULL AND typeof(dueTime) = 'text' AND instr(dueTime, char(0)) = 0
          AND dueTime GLOB '[0-2][0-9]:[0-5][0-9]' AND dueTime <= '23:59'
        )
      );
    `);
    if (version < 3) db.exec(`
      CREATE TABLE tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 50),
        color TEXT NOT NULL DEFAULT 'slate' CHECK (color IN ('slate', 'blue', 'teal', 'gold', 'purple', 'red')),
        createdAt TEXT NOT NULL
      );
      CREATE UNIQUE INDEX tags_name_unique ON tags(name COLLATE NOCASE);
      CREATE TABLE task_tags (
        taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        tagId TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY (taskId, tagId)
      );
      CREATE INDEX task_tags_tagId ON task_tags(tagId);
      PRAGMA user_version = 3;
    `);
    if (version < 4) db.exec(`
      CREATE TABLE task_todos (
        id TEXT PRIMARY KEY,
        taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        text TEXT NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 500),
        done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
        position INTEGER NOT NULL CHECK (position >= 0),
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE INDEX task_todos_taskId ON task_todos(taskId, position);
      PRAGMA user_version = 4;
    `);
    if (version < 5) {
      const hasColumn = (table: string, column: string) =>
        db.prepare(`PRAGMA table_info(${table})`).all().some(row => String(row.name) === column);
      for (const [table, column, type] of [
        ['projects', 'updatedAt', 'TEXT'],
        ['projects', 'deletedAt', 'TEXT'],
        ['tags', 'updatedAt', 'TEXT'],
        ['tags', 'deletedAt', 'TEXT'],
        ['tasks', 'deletedAt', 'TEXT'],
      ] as const) {
        if (!hasColumn(table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
      db.exec(`
        UPDATE projects SET updatedAt = createdAt WHERE updatedAt IS NULL;
        UPDATE tags SET updatedAt = createdAt WHERE updatedAt IS NULL;
        DROP INDEX IF EXISTS tags_name_unique;
        CREATE UNIQUE INDEX IF NOT EXISTS tags_name_active_unique ON tags(name COLLATE NOCASE) WHERE deletedAt IS NULL;
        CREATE TABLE task_blockers (
          taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          blockerId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          PRIMARY KEY (taskId, blockerId),
          CHECK (taskId <> blockerId)
        );
        CREATE INDEX task_blockers_blockerId ON task_blockers(blockerId);
        PRAGMA user_version = 5;
      `);
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function openStore(
  path: string,
  sqliteModels = false,
  options: { sink?: EventSink; environment?: BacklogEnvironment } = {},
) {
  const db = sqliteModels ? openEnabledDatabase(path) : openFileModeDatabase(path);
  const eventSink = options.sink ?? noopEventSink;
  const environment = options.environment ?? 'dev';
  let modelDocuments: ModelDocuments | undefined;
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (sqliteModels) modelDocuments = openModelDocuments(db);
    else refuseFileModeAfterCutover(db);
    db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    // The backlog schema is independent of the model marker and is upgraded
    // whenever it is behind the current version.
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 5) migrateBacklog(db);
  } catch (error) {
    db.close();
    throw error;
  }

  function projectFromRow(row: Record<string, unknown>): Project {
    return { id: String(row.id), name: String(row.name), createdAt: String(row.createdAt) };
  }
  function tagFromRow(row: Record<string, unknown>): Tag {
    return {
      id: String(row.id),
      name: String(row.name),
      color: String(row.color) as Tag['color'],
      createdAt: String(row.createdAt),
    };
  }
  function projectRaw(id: string): Record<string, unknown> | undefined {
    return db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  }
  function tagRaw(id: string): Record<string, unknown> | undefined {
    return db.prepare('SELECT * FROM tags WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  }
  function taskRaw(id: string): Record<string, unknown> | undefined {
    return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  }
  function activeProjectRow(id: string): Record<string, unknown> {
    const row = projectRaw(id);
    if (!row || row.deletedAt != null) throw new HttpError(404, 'Project not found.');
    return row;
  }
  function activeTagRow(id: string): Record<string, unknown> {
    const row = tagRaw(id);
    if (!row || row.deletedAt != null) throw new HttpError(404, 'Tag not found.');
    return row;
  }
  function project(id: string): Project {
    return projectFromRow(activeProjectRow(id));
  }
  function tagRow(id: string): Tag {
    return tagFromRow(activeTagRow(id));
  }
  function taskTags(id: string): string[] {
    return db.prepare(`
      SELECT tt.tagId FROM task_tags tt
      JOIN tags g ON g.id = tt.tagId
      WHERE tt.taskId = ? AND g.deletedAt IS NULL
      ORDER BY tt.tagId
    `).all(id).map(row => String(row.tagId));
  }
  function taskTodos(id: string): TodoItem[] {
    return db.prepare('SELECT id, text, done FROM task_todos WHERE taskId = ? ORDER BY position, id').all(id)
      .map(row => ({ id: String(row.id), text: String(row.text), done: Boolean(row.done) }));
  }
  function taskBlockers(id: string): string[] {
    return db.prepare(`
      SELECT tb.blockerId FROM task_blockers tb
      JOIN tasks b ON b.id = tb.blockerId
      WHERE tb.taskId = ? AND b.deletedAt IS NULL
      ORDER BY tb.blockerId
    `).all(id).map(row => String(row.blockerId));
  }
  function task(id: string): Task {
    const row = taskRaw(id);
    if (!row || row.deletedAt != null) throw new HttpError(404, 'Task not found.');
    return {
      id: String(row.id),
      projectId: String(row.projectId),
      title: String(row.title),
      description: String(row.description),
      priority: String(row.priority) as Task['priority'],
      dueDate: row.dueDate == null ? null : String(row.dueDate),
      dueTime: row.dueTime == null ? null : String(row.dueTime),
      status: String(row.status) as Task['status'],
      tagIds: taskTags(id),
      blockedBy: taskBlockers(id),
      todos: taskTodos(id),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
    };
  }
  function requireProject(id: string) {
    if (!db.prepare('SELECT id FROM projects WHERE id = ? AND deletedAt IS NULL').get(id)) throw new HttpError(400, 'Project does not exist.');
  }
  function requireTags(ids: string[]) {
    const exists = db.prepare('SELECT id FROM tags WHERE id = ? AND deletedAt IS NULL');
    for (const tagId of ids) if (!exists.get(tagId)) throw new HttpError(400, 'Tag does not exist.');
    return ids;
  }
  function requireUniqueTagName(name: string, excludeId = '') {
    if (db.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE AND id != ? AND deletedAt IS NULL').get(name, excludeId)) {
      throw new HttpError(400, 'A tag with that name already exists.');
    }
  }
  function replaceTaskTags(taskId: string, ids: string[]) {
    db.prepare('DELETE FROM task_tags WHERE taskId = ?').run(taskId);
    const insert = db.prepare('INSERT INTO task_tags (taskId, tagId) VALUES (?, ?)');
    for (const tagId of ids) insert.run(taskId, tagId);
  }
  function requireBlockers(taskId: string, ids: string[]) {
    if (!ids.length) return;
    if (ids.includes(taskId)) throw new HttpError(400, 'A task cannot block itself.');
    const exists = db.prepare('SELECT id FROM tasks WHERE id = ? AND deletedAt IS NULL');
    for (const blockerId of ids) if (!exists.get(blockerId)) throw new HttpError(400, 'Blocked-by task does not exist.');
    const byTask = new Map<string, string[]>();
    for (const edge of db.prepare('SELECT taskId, blockerId FROM task_blockers').all()) {
      const from = String(edge.taskId);
      byTask.set(from, [...(byTask.get(from) ?? []), String(edge.blockerId)]);
    }
    function reaches(start: string, target: string) {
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
    }
    for (const blockerId of ids) {
      if (reaches(blockerId, taskId)) throw new HttpError(400, 'Blocked-by tasks would create a cycle.');
    }
  }
  function replaceTaskBlockers(taskId: string, ids: string[]) {
    db.prepare('DELETE FROM task_blockers WHERE taskId = ?').run(taskId);
    const insert = db.prepare('INSERT INTO task_blockers (taskId, blockerId) VALUES (?, ?)');
    for (const blockerId of ids) insert.run(taskId, blockerId);
  }
  function replaceTaskTodos(taskId: string, todos: TodoItem[]) {
    const now = new Date().toISOString();
    const existing = new Map(db.prepare('SELECT id, createdAt FROM task_todos WHERE taskId = ?').all(taskId)
      .map(row => [String(row.id), String(row.createdAt)]));
    const owner = db.prepare('SELECT taskId FROM task_todos WHERE id = ?');
    const seen = new Set<string>();
    for (const todo of todos) {
      if (seen.has(todo.id)) throw new HttpError(400, 'To-do IDs must be unique.');
      seen.add(todo.id);
      const row = owner.get(todo.id);
      if (row && String(row.taskId) !== taskId) throw new HttpError(400, 'To-do ID is already in use.');
    }
    db.prepare('DELETE FROM task_todos WHERE taskId = ?').run(taskId);
    const insert = db.prepare('INSERT INTO task_todos (id, taskId, text, done, position, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)');
    todos.forEach((todo, position) => insert.run(todo.id, taskId, todo.text, todo.done ? 1 : 0, position, existing.get(todo.id) ?? now, now));
  }
  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  function emit(event: BacklogEventDraft) {
    eventSink(event);
  }

  return {
    modelDocuments,
    close: () => db.close(),
    backendSchema(): SqliteSchema {
      // Identifiers come only from SQLite metadata, never request parameters.
      const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
      const schema = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all();
      return {
        userVersion: Number(db.prepare('PRAGMA user_version').get()!.user_version),
        tables: schema.filter(row => row.type === 'table').map(table => {
          const name = String(table.name);
          return {
            name, ddl: table.sql === null ? null : String(table.sql),
            columns: db.prepare(`PRAGMA table_info(${identifier(name)})`).all().map(column => ({
              position: Number(column.cid), name: String(column.name), declaredType: String(column.type),
              notNull: Boolean(column.notnull), defaultSql: column.dflt_value === null ? null : String(column.dflt_value),
              primaryKeyPosition: Number(column.pk),
            })),
            foreignKeys: db.prepare(`PRAGMA foreign_key_list(${identifier(name)})`).all().map(key => ({
              id: Number(key.id), sequence: Number(key.seq), table: String(key.table), from: String(key.from),
              to: key.to === null ? null : String(key.to), onUpdate: String(key.on_update), onDelete: String(key.on_delete), match: String(key.match),
            })),
            indexes: db.prepare(`PRAGMA index_list(${identifier(name)})`).all().map(index => ({
              name: String(index.name), unique: Boolean(index.unique), origin: String(index.origin), partial: Boolean(index.partial),
              ddl: (schema.find(row => row.type === 'index' && row.name === index.name)?.sql as string | undefined) ?? null,
              columns: db.prepare(`PRAGMA index_info(${identifier(String(index.name))})`).all().map(column => ({
                sequence: Number(column.seqno), position: Number(column.cid), name: column.name === null ? null : String(column.name),
              })),
            })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
          };
        }),
      };
    },
    projects: () => db.prepare(
      'SELECT id, name, createdAt FROM projects WHERE deletedAt IS NULL ORDER BY createdAt, id',
    ).all().map(row => projectFromRow(row as Record<string, unknown>)),
    tags: () => db.prepare(
      'SELECT id, name, color, createdAt FROM tags WHERE deletedAt IS NULL ORDER BY name COLLATE NOCASE, id',
    ).all().map(row => tagFromRow(row as Record<string, unknown>)),
    tasks() {
      const rows = db.prepare(`
        SELECT id, projectId, title, description, priority, dueDate, dueTime, status, createdAt, updatedAt
        FROM tasks WHERE deletedAt IS NULL ORDER BY createdAt, id
      `).all();
      const links = db.prepare(`
        SELECT tt.taskId, tt.tagId FROM task_tags tt
        JOIN tags g ON g.id = tt.tagId
        WHERE g.deletedAt IS NULL ORDER BY tt.tagId
      `).all();
      const byTask = new Map<string, string[]>();
      for (const link of links) {
        const taskId = String(link.taskId);
        byTask.set(taskId, [...(byTask.get(taskId) ?? []), String(link.tagId)]);
      }
      const todoRows = db.prepare('SELECT taskId, id, text, done FROM task_todos ORDER BY taskId, position, id').all();
      const todosByTask = new Map<string, TodoItem[]>();
      for (const row of todoRows) {
        const taskId = String(row.taskId);
        todosByTask.set(taskId, [...(todosByTask.get(taskId) ?? []), {
          id: String(row.id), text: String(row.text), done: Boolean(row.done),
        }]);
      }
      const blockerRows = db.prepare(`
        SELECT tb.taskId, tb.blockerId FROM task_blockers tb
        JOIN tasks b ON b.id = tb.blockerId
        WHERE b.deletedAt IS NULL
        ORDER BY tb.blockerId
      `).all();
      const blockersByTask = new Map<string, string[]>();
      for (const row of blockerRows) {
        const taskId = String(row.taskId);
        blockersByTask.set(taskId, [...(blockersByTask.get(taskId) ?? []), String(row.blockerId)]);
      }
      return rows.map(row => ({
        id: String(row.id),
        projectId: String(row.projectId),
        title: String(row.title),
        description: String(row.description),
        priority: String(row.priority) as Task['priority'],
        dueDate: row.dueDate == null ? null : String(row.dueDate),
        dueTime: row.dueTime == null ? null : String(row.dueTime),
        status: String(row.status) as Task['status'],
        createdAt: String(row.createdAt),
        updatedAt: String(row.updatedAt),
        tagIds: byTask.get(String(row.id)) ?? [],
        blockedBy: blockersByTask.get(String(row.id)) ?? [],
        todos: todosByTask.get(String(row.id)) ?? [],
      })) as Task[];
    },
    createProject(name: string) {
      return transaction(() => {
        const id = randomUUID();
        const now = new Date().toISOString();
        db.prepare('INSERT INTO projects (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)')
          .run(id, name, now, now);
        const created = project(id);
        emit(createBacklogEventDraft({
          type: 'backlog.project.created',
          environment,
          subject: `project:${id}`,
          occurredAt: now,
          payload: { after: projectEventSnapshot(created, now) },
        }));
        return created;
      });
    },
    updateProject(id: string, name: string) {
      return transaction(() => {
        const row = activeProjectRow(id);
        const now = new Date().toISOString();
        db.prepare('UPDATE projects SET name = ?, updatedAt = ? WHERE id = ? AND deletedAt IS NULL')
          .run(name, now, id);
        const updated = project(id);
        emit(createBacklogEventDraft({
          type: 'backlog.project.updated',
          environment,
          subject: `project:${id}`,
          occurredAt: now,
          payload: {
            before: projectEventSnapshot(projectFromRow(row), String(row.updatedAt ?? row.createdAt)),
            after: projectEventSnapshot(updated, now),
          },
        }));
        return updated;
      });
    },
    deleteProject(id: string) {
      transaction(() => {
        const row = activeProjectRow(id);
        const now = new Date().toISOString();
        const taskIds = db.prepare('SELECT id FROM tasks WHERE projectId = ? AND deletedAt IS NULL ORDER BY id')
          .all(id).map(task => String(task.id));
        db.prepare('UPDATE projects SET deletedAt = ?, updatedAt = ? WHERE id = ?').run(now, now, id);
        db.prepare('UPDATE tasks SET deletedAt = ?, updatedAt = ? WHERE projectId = ? AND deletedAt IS NULL')
          .run(now, now, id);
        emit(createBacklogEventDraft({
          type: 'backlog.project.deleted',
          environment,
          subject: `project:${id}`,
          occurredAt: now,
          payload: {
            after: projectEventSnapshot(projectFromRow(row), now, now),
            taskIds,
          },
        }));
      });
    },
    createTag(input: TagInput) {
      return transaction(() => {
        requireUniqueTagName(input.name);
        const id = randomUUID();
        const now = new Date().toISOString();
        const nameKey = input.name.toLowerCase();
        db.prepare('INSERT INTO tags (id, name, color, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
          .run(id, input.name, input.color, now, now);
        const created = tagRow(id);
        emit(createBacklogEventDraft({
          type: 'backlog.tag.created',
          environment,
          subject: `tag:${id}`,
          occurredAt: now,
          payload: { after: tagEventSnapshot(created, { nameKey, updatedAt: now }) },
        }));
        return created;
      });
    },
    updateTag(id: string, input: Partial<TagInput>) {
      return transaction(() => {
        const row = activeTagRow(id);
        const previous = tagFromRow(row);
        const name = input.name ?? previous.name;
        const color = input.color ?? previous.color;
        const nameKey = name.toLowerCase();
        requireUniqueTagName(name, id);
        const now = new Date().toISOString();
        db.prepare('UPDATE tags SET name = ?, color = ?, updatedAt = ? WHERE id = ? AND deletedAt IS NULL')
          .run(name, color, now, id);
        const updated = tagRow(id);
        emit(createBacklogEventDraft({
          type: 'backlog.tag.updated',
          environment,
          subject: `tag:${id}`,
          occurredAt: now,
          payload: {
            before: tagEventSnapshot(previous, {
              nameKey: previous.name.toLowerCase(),
              updatedAt: String(row.updatedAt ?? row.createdAt),
            }),
            after: tagEventSnapshot(updated, { nameKey, updatedAt: now }),
          },
        }));
        return updated;
      });
    },
    deleteTag(id: string) {
      transaction(() => {
        const row = activeTagRow(id);
        const previous = tagFromRow(row);
        const now = new Date().toISOString();
        const nameKey = previous.name.toLowerCase();
        db.prepare('UPDATE tags SET deletedAt = ?, updatedAt = ? WHERE id = ? AND deletedAt IS NULL')
          .run(now, now, id);
        emit(createBacklogEventDraft({
          type: 'backlog.tag.deleted',
          environment,
          subject: `tag:${id}`,
          occurredAt: now,
          payload: {
            after: tagEventSnapshot(previous, {
              nameKey: `deleted:${id}`,
              deletedNameKey: nameKey,
              updatedAt: now,
              deletedAt: now,
            }),
          },
        }));
      });
    },
    createTask(input: Partial<TaskInput>) {
      const data = { description: '', priority: 'medium', dueDate: null, dueTime: null, status: 'backlog', tagIds: [], blockedBy: [], todos: [], ...input } as TaskInput;
      const dueTime = resolveDueTime(data.dueDate, input.dueTime);
      const id = randomUUID();
      const now = new Date().toISOString();
      return transaction(() => {
        requireProject(data.projectId);
        const tagIds = requireTags(data.tagIds ?? []);
        const blockedBy = data.blockedBy ?? [];
        requireBlockers(id, blockedBy);
        const todos = data.todos ?? [];
        const todoIds = todos.map(todo => todo.id);
        if (new Set(todoIds).size !== todoIds.length) throw new HttpError(400, 'To-do IDs must be unique.');
        db.prepare(`INSERT INTO tasks (id, projectId, title, description, priority, dueDate, dueTime, status, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, data.projectId, data.title, data.description, data.priority, data.dueDate, dueTime, data.status, now, now);
        replaceTaskTags(id, tagIds);
        replaceTaskBlockers(id, blockedBy);
        replaceTaskTodos(id, todos);
        const created = task(id);
        emit(createBacklogEventDraft({
          type: 'backlog.task.created',
          environment,
          subject: `task:${id}`,
          occurredAt: now,
          payload: { after: taskEventSnapshot(created) },
        }));
        return created;
      });
    },
    updateTask(id: string, input: Partial<TaskInput>) {
      return transaction(() => {
        const previous = task(id);
        const data = { ...previous, ...input };
        requireProject(data.projectId);
        const tagIds = input.tagIds === undefined ? previous.tagIds : requireTags(input.tagIds);
        const blockedBy = input.blockedBy === undefined ? previous.blockedBy : input.blockedBy;
        const todos = input.todos === undefined ? previous.todos : input.todos;
        const todoIds = todos.map(todo => todo.id);
        if (input.todos !== undefined && new Set(todoIds).size !== todoIds.length) throw new HttpError(400, 'To-do IDs must be unique.');
        const dueTime = resolveDueTime(data.dueDate, input.dueTime, previous.dueTime);
        const now = new Date().toISOString();
        if (input.blockedBy !== undefined) requireBlockers(id, blockedBy);
        db.prepare(`UPDATE tasks SET projectId = ?, title = ?, description = ?, priority = ?, dueDate = ?, dueTime = ?, status = ?, updatedAt = ? WHERE id = ? AND deletedAt IS NULL`)
          .run(data.projectId, data.title, data.description, data.priority, data.dueDate, dueTime, data.status, now, id);
        if (input.tagIds !== undefined) replaceTaskTags(id, tagIds);
        if (input.blockedBy !== undefined) replaceTaskBlockers(id, blockedBy);
        if (input.todos !== undefined) replaceTaskTodos(id, input.todos);
        const updated = task(id);
        emit(createBacklogEventDraft({
          type: 'backlog.task.updated',
          environment,
          subject: `task:${id}`,
          occurredAt: now,
          payload: { before: taskEventSnapshot(previous), after: taskEventSnapshot(updated) },
        }));
        return updated;
      });
    },
    deleteTask(id: string) {
      transaction(() => {
        const previous = task(id);
        const now = new Date().toISOString();
        db.prepare('UPDATE tasks SET deletedAt = ?, updatedAt = ? WHERE id = ? AND deletedAt IS NULL')
          .run(now, now, id);
        emit(createBacklogEventDraft({
          type: 'backlog.task.deleted',
          environment,
          subject: `task:${id}`,
          occurredAt: now,
          payload: { after: taskEventSnapshot(previous, now) },
        }));
      });
    },
  };
}

function openEnabledDatabase(path: string) {
  if (path === ':memory:' || !path) throw new Error('SQLite model storage requires a regular SQLite file.');
  bootstrapSqlite(path, db => {
    migrateBacklog(db);
    importModelDocuments(db, 'files', { named: [] });
  });
  const problem = checkModelDatabaseFiles(path);
  if (problem) throw new Error(problem);
  try {
    if (!checkSqliteStartup(path, checkSqliteModelStartup)) throw sqliteModelNotReady();
    return openExistingDatabase(path, 'read-write');
  }
  catch { throw sqliteModelNotReady(); }
}

function openFileModeDatabase(path: string) {
  if (path === ':memory:' || !path) return new DatabaseSync(path);
  let target = path;
  try { target = realpathSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (checkSqliteStartup(target, refuseFileModeAfterCutover)) return openExistingDatabase(target, 'read-write');
  mkdirSync(dirname(path), { recursive: true });
  return new DatabaseSync(path);
}
