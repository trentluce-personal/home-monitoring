import { randomUUID } from 'node:crypto';
import neo4j, { type Driver, type ManagedTransaction, type Session } from 'neo4j-driver';
import { backlogSchemaStatements } from './backlog-schema.ts';
import type { BacklogStore, Codespace, CodespaceCreate, CodespacePatch, CodespaceStore } from './backlog-store.ts';
import type { GitHubAuthRecord } from './github-auth-store.ts';
import type { AgentTokenPatch, AgentTokenRecord, SecretAuditRecord, SecretEnvironment, SecretRecord, SecretsPersistence } from './secrets-store.ts';
import { readGraphDatabases, readGraphMonitor, type GraphMonitorDatabase } from './graph-monitor.ts';
import { HttpError, resolveDueTime, tagColors, type Priority, type Status, type TagColor, type TagInput, type TaskInput, type TodoItem } from './validation.ts';
import type { Project, Tag, Task } from './store.ts';
import type { StoredVaultEntry, VaultConfigRecord } from './vault-store.ts';

export interface Neo4jConfig {
  uri: string;
  user: string;
  password: string;
  database: string;
}

export interface Neo4jBacklogStore extends BacklogStore {
  ready(): Promise<void>;
  codespaces: CodespaceStore;
  secrets: SecretsPersistence;
}

const priorities: Priority[] = ['low', 'medium', 'high'];
const statuses: Status[] = ['backlog', 'in_progress', 'done'];

function properties(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && 'properties' in value) {
    const candidate = (value as { properties?: unknown }).properties;
    if (candidate && typeof candidate === 'object') return candidate as Record<string, unknown>;
  }
  return {};
}

function projectFrom(value: unknown): Project {
  const p = properties(value);
  return { id: String(p.id), name: String(p.name), createdAt: String(p.createdAt) };
}

function tagFrom(value: unknown): Tag {
  const p = properties(value);
  const color = tagColors.includes(p.color as TagColor) ? p.color as TagColor : 'slate';
  return { id: String(p.id), name: String(p.name), color, createdAt: String(p.createdAt) };
}

function todoFrom(value: unknown): TodoItem & { position: number } {
  const p = properties(value);
  return {
    id: String(p.id),
    text: String(p.text),
    done: Boolean(p.done),
    position: Number(p.position ?? 0),
  };
}

function taskFrom(value: unknown, tagIds: unknown, todos: unknown): Task {
  const p = properties(value);
  const priority = priorities.includes(p.priority as Priority) ? p.priority as Priority : 'medium';
  const status = statuses.includes(p.status as Status) ? p.status as Status : 'backlog';
  return {
    id: String(p.id),
    projectId: String(p.projectId),
    title: String(p.title),
    description: p.description == null ? '' : String(p.description),
    priority,
    dueDate: p.dueDate == null ? null : String(p.dueDate),
    dueTime: p.dueTime == null ? null : String(p.dueTime),
    status,
    tagIds: Array.isArray(tagIds) ? tagIds.map(String).sort() : [],
    todos: Array.isArray(todos)
      ? todos.map(todoFrom)
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
        .map(({ id, text, done }) => ({ id, text, done }))
      : [],
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function tagNameConflict(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? '');
  const message = String((error as { message?: unknown })?.message ?? '');
  return code.includes('ConstraintValidationFailed') && message.includes('backlog_tag_name_key_unique');
}

function codespaceFrom(value: unknown): Codespace {
  const p = properties(value);
  return {
    id: String(p.id),
    name: String(p.name),
    description: p.description == null ? '' : String(p.description),
    containerName: String(p.containerName),
    workspaceVolume: String(p.workspaceVolume),
    codeVolume: String(p.codeVolume),
    opencodeVolume: String(p.opencodeVolume),
    port: Number(p.port ?? 0),
    folder: String(p.folder ?? '/workspace'),
    repoFullName: p.repoFullName == null ? null : String(p.repoFullName),
    repoUrl: p.repoUrl == null ? null : String(p.repoUrl),
    repoBranch: p.repoBranch == null ? null : String(p.repoBranch),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
    lastOpenedAt: p.lastOpenedAt == null ? null : String(p.lastOpenedAt),
  };
}

function codespaceConflict(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? '');
  const message = String((error as { message?: unknown })?.message ?? '');
  return code.includes('ConstraintValidationFailed')
    && ['ide_workspace_name_key_unique', 'ide_workspace_id_unique', 'ide_workspace_container_unique'].some(name => message.includes(name));
}

function vaultConfigConflict(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? '');
  const message = String((error as { message?: unknown })?.message ?? '');
  return code.includes('ConstraintValidationFailed') && message.includes('vault_config_id_unique');
}

function vaultConfigFrom(value: unknown): VaultConfigRecord {
  const p = properties(value);
  return {
    salt: String(p.salt),
    verifier: String(p.verifier),
    kdf: p.kdf == null ? 'scrypt-v1' : String(p.kdf),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function vaultEntryFrom(value: unknown): StoredVaultEntry {
  const p = properties(value);
  return {
    id: String(p.id),
    secret: String(p.secret),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function githubAuthFrom(value: unknown): GitHubAuthRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    tokenCiphertext: String(p.tokenCiphertext),
    login: String(p.login),
    scopes: Array.isArray(p.scopes) ? p.scopes.map(String) : [],
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function secretEnvironmentFrom(value: unknown): SecretEnvironment {
  const p = properties(value);
  return {
    id: String(p.id),
    name: String(p.name),
    nameKey: String(p.nameKey),
    description: p.description == null ? '' : String(p.description),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function secretRecordFrom(value: unknown): SecretRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    environmentId: String(p.environmentId),
    key: String(p.key),
    keyKey: String(p.keyKey),
    valueCiphertext: String(p.valueCiphertext),
    description: p.description == null ? '' : String(p.description),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function agentTokenFrom(value: unknown): AgentTokenRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    name: String(p.name),
    tokenHash: String(p.tokenHash),
    tokenPrefix: String(p.tokenPrefix),
    scopes: Array.isArray(p.scopes) ? p.scopes.map(String) : [],
    environmentIds: Array.isArray(p.environmentIds) ? p.environmentIds.map(String) : [],
    createdAt: String(p.createdAt),
    lastUsedAt: p.lastUsedAt == null ? null : String(p.lastUsedAt),
    expiresAt: p.expiresAt == null ? null : String(p.expiresAt),
    revokedAt: p.revokedAt == null ? null : String(p.revokedAt),
  };
}

function secretAuditFrom(value: unknown): SecretAuditRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    actor: String(p.actor),
    tokenId: p.tokenId == null ? null : String(p.tokenId),
    environmentId: p.environmentId == null ? null : String(p.environmentId),
    action: String(p.action),
    keyCount: Number(p.keyCount ?? 0),
    ip: p.ip == null ? '' : String(p.ip),
    userAgent: p.userAgent == null ? '' : String(p.userAgent),
    createdAt: String(p.createdAt),
  };
}

function secretEnvironmentConflict(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? '');
  const message = String((error as { message?: unknown })?.message ?? '');
  return code.includes('ConstraintValidationFailed') && message.includes('secret_environment_name_key_unique');
}

function secretKeyConflict(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? '');
  const message = String((error as { message?: unknown })?.message ?? '');
  return code.includes('ConstraintValidationFailed') && message.includes('secret_key_key_unique');
}

function agentTokenConflict(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code ?? '');
  const message = String((error as { message?: unknown })?.message ?? '');
  return code.includes('ConstraintValidationFailed') && message.includes('agent_token_hash_unique');
}

export function openNeo4jBacklogStore(config: Neo4jConfig): Neo4jBacklogStore {
  const driver: Driver = neo4j.driver(config.uri, neo4j.auth.basic(config.user, config.password), {
    disableLosslessIntegers: true,
    connectionTimeout: 10_000,
    maxConnectionPoolSize: 10,
  });
  const session = (database = config.database): Session => driver.session({ database });

  function fail(error: unknown): never {
    if (error instanceof HttpError) throw error;
    console.error('Neo4j request failed:', (error as Error)?.message ?? String(error));
    throw new HttpError(500, 'Graph database request failed.');
  }

  async function run<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (tagNameConflict(error)) throw new HttpError(400, 'A tag with that name already exists.');
      if (codespaceConflict(error)) throw new HttpError(400, 'A codespace with that name already exists.');
      if (vaultConfigConflict(error)) throw new HttpError(409, 'A master password is already set.');
      if (secretEnvironmentConflict(error)) throw new HttpError(400, 'An environment with that name already exists.');
      if (secretKeyConflict(error)) throw new HttpError(400, 'A secret with that key already exists.');
      if (agentTokenConflict(error)) throw new HttpError(500, 'Agent token collision. Try again.');
      return fail(error);
    }
  }

  async function assertProject(tx: ManagedTransaction, projectId: string) {
    const result = await tx.run('MATCH (p:BacklogProject {id:$projectId}) RETURN p LIMIT 1', { projectId });
    if (!result.records.length) throw new HttpError(400, 'Project does not exist.');
  }

  async function assertTags(tx: ManagedTransaction, tagIds: string[]) {
    if (!tagIds.length) return;
    const result = await tx.run('MATCH (g:BacklogTag) WHERE g.id IN $tagIds RETURN count(g) AS count', { tagIds });
    if (Number(result.records[0]?.get('count') ?? 0) !== tagIds.length) throw new HttpError(400, 'Tag does not exist.');
  }

  async function readTag(id: string): Promise<Tag> {
    return run(async () => {
      const current = session();
      try {
        const result = await current.executeRead(tx => tx.run('MATCH (g:BacklogTag {id:$id}) RETURN g LIMIT 1', { id }));
        if (!result.records.length) throw new HttpError(404, 'Tag not found.');
        return tagFrom(result.records[0]!.get('g'));
      } finally { await current.close(); }
    });
  }

  async function readTask(id: string): Promise<Task> {
    return run(async () => {
      const current = session();
      try {
        const result = await current.executeRead(tx => tx.run(`
          MATCH (t:BacklogTask {id:$id})
          OPTIONAL MATCH (t)-[:TAGGED_WITH]->(g:BacklogTag)
          WITH t, collect(DISTINCT g.id) AS tagIds
          OPTIONAL MATCH (t)-[:HAS_TODO]->(todo:BacklogTodo)
          RETURN t, tagIds, collect(todo) AS todos
          LIMIT 1
        `, { id }));
        if (!result.records.length) throw new HttpError(404, 'Task not found.');
        return taskFrom(result.records[0]!.get('t'), result.records[0]!.get('tagIds'), result.records[0]!.get('todos'));
      } finally { await current.close(); }
    });
  }

  async function readCodespace(id: string): Promise<Codespace> {
    return run(async () => {
      const current = session();
      try {
        const result = await current.executeRead(tx => tx.run(
          'MATCH (w:IdeWorkspace {id:$id}) WHERE w.deletedAt IS NULL AND w.containerName IS NOT NULL RETURN w LIMIT 1',
          { id },
        ));
        if (!result.records.length) throw new HttpError(404, 'Codespace not found.');
        return codespaceFrom(result.records[0]!.get('w'));
      } finally { await current.close(); }
    });
  }

  return {
    async ready() {
      await driver.verifyConnectivity();
      const current = session();
      try {
        for (const statement of backlogSchemaStatements) await current.run(statement);
      } finally { await current.close(); }
    },

    projects() {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeRead(tx => tx.run(
            'MATCH (p:BacklogProject) RETURN p ORDER BY p.createdAt, p.id',
          ));
          return result.records.map(record => projectFrom(record.get('p')));
        } finally { await current.close(); }
      });
    },

    tags() {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeRead(tx => tx.run(
            'MATCH (g:BacklogTag) RETURN g ORDER BY g.nameKey, g.id',
          ));
          return result.records.map(record => tagFrom(record.get('g')));
        } finally { await current.close(); }
      });
    },

    tasks() {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeRead(tx => tx.run(`
            MATCH (t:BacklogTask)
            OPTIONAL MATCH (t)-[:TAGGED_WITH]->(g:BacklogTag)
            WITH t, collect(DISTINCT g.id) AS tagIds
            OPTIONAL MATCH (t)-[:HAS_TODO]->(todo:BacklogTodo)
            WITH t, tagIds, collect(todo) AS todos
            RETURN t, tagIds, todos
            ORDER BY t.createdAt, t.id
          `));
          return result.records.map(record => taskFrom(record.get('t'), record.get('tagIds'), record.get('todos')));
        } finally { await current.close(); }
      });
    },

    createProject(name: string) {
      return run(async () => {
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const current = session();
        try {
          await current.executeWrite(tx => tx.run(
            'CREATE (p:BacklogProject {id:$id, name:$name, createdAt:$createdAt})',
            { id, name, createdAt },
          ));
          return { id, name, createdAt };
        } finally { await current.close(); }
      });
    },

    updateProject(id: string, name: string) {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeWrite(tx => tx.run(
            'MATCH (p:BacklogProject {id:$id}) SET p.name=$name RETURN p',
            { id, name },
          ));
          if (!result.records.length) throw new HttpError(404, 'Project not found.');
          return projectFrom(result.records[0]!.get('p'));
        } finally { await current.close(); }
      });
    },

    deleteProject(id: string) {
      return run(async () => {
        const current = session();
        try {
          await current.executeWrite(async tx => {
            const existing = await tx.run('MATCH (p:BacklogProject {id:$id}) RETURN p LIMIT 1', { id });
            if (!existing.records.length) throw new HttpError(404, 'Project not found.');
            await tx.run(`
              MATCH (t:BacklogTask)-[:IN_PROJECT]->(p:BacklogProject {id:$id})
              MATCH (t)-[:HAS_TODO]->(todo:BacklogTodo)
              DETACH DELETE todo
            `, { id });
            await tx.run('MATCH (t:BacklogTask)-[:IN_PROJECT]->(p:BacklogProject {id:$id}) DETACH DELETE t', { id });
            await tx.run('MATCH (p:BacklogProject {id:$id}) DETACH DELETE p', { id });
          });
        } finally { await current.close(); }
      });
    },

    createTag(input: TagInput) {
      return run(async () => {
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const nameKey = input.name.toLowerCase();
        const current = session();
        try {
          await current.executeWrite(async tx => {
            const existing = await tx.run('MATCH (g:BacklogTag {nameKey:$nameKey}) RETURN g LIMIT 1', { nameKey });
            if (existing.records.length) throw new HttpError(400, 'A tag with that name already exists.');
            await tx.run(
              'CREATE (g:BacklogTag {id:$id, name:$name, nameKey:$nameKey, color:$color, createdAt:$createdAt})',
              { id, name: input.name, nameKey, color: input.color, createdAt },
            );
          });
          return { id, name: input.name, color: input.color, createdAt };
        } finally { await current.close(); }
      });
    },

    updateTag(id: string, input: Partial<TagInput>) {
      return run(async () => {
        const previous = await readTag(id);
        const name = input.name ?? previous.name;
        const color = input.color ?? previous.color;
        const nameKey = name.toLowerCase();
        const current = session();
        try {
          const result = await current.executeWrite(async tx => {
            const collision = await tx.run(
              'MATCH (g:BacklogTag {nameKey:$nameKey}) WHERE g.id <> $id RETURN g LIMIT 1',
              { nameKey, id },
            );
            if (collision.records.length) throw new HttpError(400, 'A tag with that name already exists.');
            return tx.run(
              'MATCH (g:BacklogTag {id:$id}) SET g.name=$name, g.nameKey=$nameKey, g.color=$color RETURN g',
              { id, name, nameKey, color },
            );
          });
          return tagFrom(result.records[0]!.get('g'));
        } finally { await current.close(); }
      });
    },

    deleteTag(id: string) {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeWrite(tx => tx.run(
            'MATCH (g:BacklogTag {id:$id}) WITH g DETACH DELETE g RETURN count(*) AS deleted',
            { id },
          ));
          if (Number(result.records[0]?.get('deleted') ?? 0) === 0) throw new HttpError(404, 'Tag not found.');
        } finally { await current.close(); }
      });
    },

    createTask(input: Partial<TaskInput>) {
      return run(async () => {
        const data = { description: '', priority: 'medium', dueDate: null, dueTime: null, status: 'backlog', tagIds: [], todos: [], ...input } as TaskInput;
        const dueTime = resolveDueTime(data.dueDate, input.dueTime);
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const tagIds = [...data.tagIds].sort();
        const todos = data.todos ?? [];
        const todoIds = todos.map(todo => todo.id);
        if (new Set(todoIds).size !== todoIds.length) throw new HttpError(400, 'To-do IDs must be unique.');
        const current = session();
        try {
          await current.executeWrite(async tx => {
            await assertProject(tx, data.projectId);
            await assertTags(tx, tagIds);
            if (todoIds.length) {
              const existing = await tx.run('MATCH (todo:BacklogTodo) WHERE todo.id IN $todoIds RETURN todo.id LIMIT 1', { todoIds });
              if (existing.records.length) throw new HttpError(400, 'To-do ID is already in use.');
            }
            await tx.run(`
              MATCH (p:BacklogProject {id:$projectId})
              CREATE (t:BacklogTask {
                id:$id, projectId:$projectId, title:$title, description:$description,
                priority:$priority, dueDate:$dueDate, dueTime:$dueTime, status:$status,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
              CREATE (t)-[:IN_PROJECT]->(p)
            `, {
              id, projectId: data.projectId, title: data.title, description: data.description,
              priority: data.priority, dueDate: data.dueDate, dueTime, status: data.status,
              createdAt, updatedAt: createdAt,
            });
            if (tagIds.length) {
              await tx.run(
                'MATCH (t:BacklogTask {id:$id}), (g:BacklogTag) WHERE g.id IN $tagIds MERGE (t)-[:TAGGED_WITH]->(g)',
                { id, tagIds },
              );
            }
            if (todos.length) {
              await tx.run(`
                UNWIND $todos AS row
                CREATE (todo:BacklogTodo {
                  id: row.id, text: row.text, done: row.done, position: row.position,
                  createdAt: $createdAt, updatedAt: $createdAt
                })
                WITH todo
                MATCH (t:BacklogTask {id:$id})
                CREATE (t)-[:HAS_TODO]->(todo)
              `, { todos: todos.map((todo, position) => ({ ...todo, position })), id, createdAt });
            }
          });
          return {
            id, projectId: data.projectId, title: data.title, description: data.description,
            priority: data.priority, dueDate: data.dueDate, dueTime, status: data.status,
            tagIds, todos, createdAt, updatedAt: createdAt,
          };
        } finally { await current.close(); }
      });
    },

    updateTask(id: string, input: Partial<TaskInput>) {
      return run(async () => {
        const previous = await readTask(id);
        const data = { ...previous, ...input };
        const tagIds = input.tagIds === undefined ? previous.tagIds : [...input.tagIds].sort();
        const todos = input.todos === undefined ? previous.todos : input.todos;
        const todoIds = todos.map(todo => todo.id);
        if (input.todos !== undefined && new Set(todoIds).size !== todoIds.length) throw new HttpError(400, 'To-do IDs must be unique.');
        const dueTime = resolveDueTime(data.dueDate, input.dueTime, previous.dueTime);
        const updatedAt = new Date().toISOString();
        const current = session();
        try {
          await current.executeWrite(async tx => {
            await assertProject(tx, data.projectId);
            if (input.tagIds !== undefined) await assertTags(tx, tagIds);
            if (input.todos !== undefined && todoIds.length) {
              const conflict = await tx.run(`
                MATCH (other:BacklogTask)-[:HAS_TODO]->(todo:BacklogTodo)
                WHERE todo.id IN $todoIds AND other.id <> $id
                RETURN todo.id LIMIT 1
              `, { todoIds, id });
              if (conflict.records.length) throw new HttpError(400, 'To-do ID is already in use.');
            }
            await tx.run(`
              MATCH (t:BacklogTask {id:$id})
              SET t.projectId=$projectId, t.title=$title, t.description=$description,
                  t.priority=$priority, t.dueDate=$dueDate, t.dueTime=$dueTime,
                  t.status=$status, t.updatedAt=$updatedAt
            `, {
              id, projectId: data.projectId, title: data.title, description: data.description,
              priority: data.priority, dueDate: data.dueDate, dueTime, status: data.status, updatedAt,
            });
            if (data.projectId !== previous.projectId) {
              await tx.run('MATCH (t:BacklogTask {id:$id}) OPTIONAL MATCH (t)-[r:IN_PROJECT]->() DELETE r', { id });
              await tx.run(
                'MATCH (t:BacklogTask {id:$id}), (p:BacklogProject {id:$projectId}) CREATE (t)-[:IN_PROJECT]->(p)',
                { id, projectId: data.projectId },
              );
            }
            if (input.tagIds !== undefined) {
              await tx.run('MATCH (t:BacklogTask {id:$id}) OPTIONAL MATCH (t)-[r:TAGGED_WITH]->() DELETE r', { id });
              if (tagIds.length) {
                await tx.run(
                  'MATCH (t:BacklogTask {id:$id}), (g:BacklogTag) WHERE g.id IN $tagIds MERGE (t)-[:TAGGED_WITH]->(g)',
                  { id, tagIds },
                );
              }
            }
            if (input.todos !== undefined) {
              if (todos.length) {
                await tx.run(`
                  UNWIND $todos AS row
                  MERGE (todo:BacklogTodo {id: row.id})
                  ON CREATE SET todo.createdAt = $updatedAt
                  SET todo.text = row.text, todo.done = row.done, todo.position = row.position, todo.updatedAt = $updatedAt
                  WITH todo
                  MATCH (t:BacklogTask {id:$id})
                  MERGE (t)-[:HAS_TODO]->(todo)
                `, { todos: todos.map((todo, position) => ({ ...todo, position })), id, updatedAt });
              }
              await tx.run(`
                MATCH (t:BacklogTask {id:$id})-[:HAS_TODO]->(todo:BacklogTodo)
                WHERE NOT todo.id IN $todoIds
                DETACH DELETE todo
              `, { id, todoIds });
            }
          });
          return {
            id, projectId: data.projectId, title: data.title, description: data.description,
            priority: data.priority, dueDate: data.dueDate, dueTime, status: data.status,
            tagIds, todos, createdAt: previous.createdAt, updatedAt,
          };
        } finally { await current.close(); }
      });
    },

    deleteTask(id: string) {
      return run(async () => {
        const current = session();
        try {
          await current.executeWrite(async tx => {
            const existing = await tx.run('MATCH (t:BacklogTask {id:$id}) RETURN t LIMIT 1', { id });
            if (!existing.records.length) throw new HttpError(404, 'Task not found.');
            await tx.run('MATCH (t:BacklogTask {id:$id})-[:HAS_TODO]->(todo:BacklogTodo) DETACH DELETE todo', { id });
            await tx.run('MATCH (t:BacklogTask {id:$id}) DETACH DELETE t', { id });
          });
        } finally { await current.close(); }
      });
    },

    codespaces: {
      list() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (w:IdeWorkspace) WHERE w.deletedAt IS NULL AND w.containerName IS NOT NULL RETURN w ORDER BY w.nameKey',
            ));
            return result.records.map(record => codespaceFrom(record.get('w')));
          } finally { await current.close(); }
        });
      },

      get(id: string) {
        return readCodespace(id);
      },

      create(input: CodespaceCreate) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (w:IdeWorkspace {
                id:$id, name:$name, nameKey:$nameKey, description:$description,
                containerName:$containerName, workspaceVolume:$workspaceVolume,
                codeVolume:$codeVolume, opencodeVolume:$opencodeVolume,
                port:$port, folder:$folder,
                repoFullName:$repoFullName, repoUrl:$repoUrl, repoBranch:$repoBranch,
                createdAt:$now, updatedAt:$now, lastOpenedAt:$now
              })
              RETURN w
            `, {
              id: input.id,
              name: input.name,
              nameKey: input.name.toLowerCase(),
              description: input.description,
              containerName: input.containerName,
              workspaceVolume: input.workspaceVolume,
              codeVolume: input.codeVolume,
              opencodeVolume: input.opencodeVolume,
              port: input.port,
              folder: input.folder,
              repoFullName: input.repoFullName,
              repoUrl: input.repoUrl,
              repoBranch: input.repoBranch,
              now,
            }));
            return codespaceFrom(result.records[0]!.get('w'));
          } finally { await current.close(); }
        });
      },

      update(id: string, patch: CodespacePatch) {
        return run(async () => {
          const previous = await readCodespace(id);
          const name = patch.name ?? previous.name;
          const nameKey = name.toLowerCase();
          const description = patch.description ?? previous.description;
          const port = patch.port ?? previous.port;
          const folder = patch.folder ?? previous.folder;
          const lastOpenedAt = patch.lastOpenedAt ?? previous.lastOpenedAt;
          const current = session();
          try {
            const result = await current.executeWrite(async (tx) => {
              const collision = await tx.run(
                'MATCH (w:IdeWorkspace {nameKey:$nameKey}) WHERE w.id <> $id AND w.deletedAt IS NULL RETURN w LIMIT 1',
                { nameKey, id },
              );
              if (collision.records.length) throw new HttpError(400, 'A codespace with that name already exists.');
              return tx.run(`
                MATCH (w:IdeWorkspace {id:$id})
                SET w.name=$name, w.nameKey=$nameKey, w.description=$description,
                    w.port=$port, w.folder=$folder, w.lastOpenedAt=$lastOpenedAt,
                    w.updatedAt=$now
                RETURN w
              `, { id, name, nameKey, description, port, folder, lastOpenedAt, now: new Date().toISOString() });
            });
            return codespaceFrom(result.records[0]!.get('w'));
          } finally { await current.close(); }
        });
      },

      remove(id: string) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (w:IdeWorkspace {id:$id}) WHERE w.deletedAt IS NULL
              SET w.deletedAt=$now, w.updatedAt=$now, w.nameKey=$nameKey
              RETURN w
            `, { id, now, nameKey: `deleted:${id}` }));
            if (!result.records.length) throw new HttpError(404, 'Codespace not found.');
          } finally { await current.close(); }
        });
      },
    },

    ping() {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeRead(transaction => transaction.run('RETURN 1 AS ok'));
          return result.records.length > 0;
        } finally { await current.close(); }
      });
    },

    monitor(database?: string) {
      return run(async () => {
        const control = session();
        let databases: GraphMonitorDatabase[];
        try { databases = await readGraphDatabases(control); }
        finally { await control.close(); }
        const selected = database ?? config.database;
        const entry = databases.find(candidate => candidate.name === selected);
        if (!entry) throw new HttpError(400, 'Database not found.');
        const target = session(selected);
        try {
          return { selectedDatabase: selected, databases, snapshot: await readGraphMonitor(target, entry) };
        } catch (error) {
          console.error('Graph monitoring failed for database:', selected, (error as Error)?.message ?? String(error));
          return { selectedDatabase: selected, databases, error: `Could not read database "${selected}".` };
        } finally { await target.close(); }
      });
    },

    githubAuth: {
      get() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (a:GitHubAuth {id:$id}) RETURN a LIMIT 1',
              { id: 'default' },
            ));
            return result.records.length ? githubAuthFrom(result.records[0]!.get('a')) : null;
          } finally { await current.close(); }
        });
      },

      save(record) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              MERGE (a:GitHubAuth {id:$id})
              ON CREATE SET a.createdAt=$createdAt
              SET a.tokenCiphertext=$tokenCiphertext, a.login=$login,
                  a.scopes=$scopes, a.updatedAt=$updatedAt
            `, record));
          } finally { await current.close(); }
        });
      },

      clear() {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(
              'MATCH (a:GitHubAuth {id:$id}) DELETE a',
              { id: 'default' },
            ));
          } finally { await current.close(); }
        });
      },
    },

    secrets: {
      environments() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (e:SecretEnvironment) RETURN e ORDER BY e.nameKey',
            ));
            return result.records.map(record => secretEnvironmentFrom(record.get('e')));
          } finally { await current.close(); }
        });
      },

      environment(environmentId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (e:SecretEnvironment {id:$id}) RETURN e LIMIT 1',
              { id: environmentId },
            ));
            return result.records.length ? secretEnvironmentFrom(result.records[0]!.get('e')) : null;
          } finally { await current.close(); }
        });
      },

      createEnvironment(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (e:SecretEnvironment {
                id:$id, name:$name, nameKey:$nameKey, description:$description,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
              RETURN e
            `, record));
            return secretEnvironmentFrom(result.records[0]!.get('e'));
          } finally { await current.close(); }
        });
      },

      updateEnvironment(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (e:SecretEnvironment {id:$id})
              SET e.name=$name, e.nameKey=$nameKey, e.description=$description,
                  e.updatedAt=$updatedAt
              RETURN e
            `, record));
            return result.records.length ? secretEnvironmentFrom(result.records[0]!.get('e')) : null;
          } finally { await current.close(); }
        });
      },

      deleteEnvironment(environmentId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (e:SecretEnvironment {id:$id})
              OPTIONAL MATCH (s:Secret {environmentId:$id})
              WITH e, collect(s) AS existing
              FOREACH (s IN existing | DETACH DELETE s)
              DETACH DELETE e
              RETURN true AS deleted
            `, { id: environmentId }));
            return result.records.length > 0;
          } finally { await current.close(); }
        });
      },

      secrets(environmentId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (s:Secret {environmentId:$environmentId}) RETURN s ORDER BY s.keyKey',
              { environmentId },
            ));
            return result.records.map(record => secretRecordFrom(record.get('s')));
          } finally { await current.close(); }
        });
      },

      secret(secretId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (s:Secret {id:$id}) RETURN s LIMIT 1',
              { id: secretId },
            ));
            return result.records.length ? secretRecordFrom(result.records[0]!.get('s')) : null;
          } finally { await current.close(); }
        });
      },

      createSecret(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (s:Secret {
                id:$id, environmentId:$environmentId, key:$key, keyKey:$keyKey,
                valueCiphertext:$valueCiphertext, description:$description,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
              RETURN s
            `, record));
            return secretRecordFrom(result.records[0]!.get('s'));
          } finally { await current.close(); }
        });
      },

      updateSecret(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (s:Secret {id:$id})
              SET s.key=$key, s.keyKey=$keyKey, s.valueCiphertext=$valueCiphertext,
                  s.description=$description, s.updatedAt=$updatedAt
              RETURN s
            `, record));
            return result.records.length ? secretRecordFrom(result.records[0]!.get('s')) : null;
          } finally { await current.close(); }
        });
      },

      deleteSecret(secretId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(
              'MATCH (s:Secret {id:$id}) WITH s DETACH DELETE s RETURN count(*) AS deleted',
              { id: secretId },
            ));
            return Number(result.records[0]?.get('deleted') ?? 0) > 0;
          } finally { await current.close(); }
        });
      },

      replaceSecrets(environmentId, records) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (e:SecretEnvironment {id:$environmentId})
              OPTIONAL MATCH (s:Secret {environmentId:$environmentId})
              WITH collect(s) AS existing
              FOREACH (s IN existing | DETACH DELETE s)
              UNWIND $records AS row
              CREATE (s:Secret {
                id: row.id, environmentId: row.environmentId, key: row.key,
                keyKey: row.keyKey, valueCiphertext: row.valueCiphertext,
                description: row.description, createdAt: row.createdAt,
                updatedAt: row.updatedAt
              })
              RETURN s ORDER BY s.keyKey
            `, { environmentId, records }));
            return result.records.map(record => secretRecordFrom(record.get('s')));
          } finally { await current.close(); }
        });
      },

      tokens() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (t:AgentToken) RETURN t ORDER BY t.createdAt DESC',
            ));
            return result.records.map(record => agentTokenFrom(record.get('t')));
          } finally { await current.close(); }
        });
      },

      token(tokenId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (t:AgentToken {id:$id}) RETURN t LIMIT 1',
              { id: tokenId },
            ));
            return result.records.length ? agentTokenFrom(result.records[0]!.get('t')) : null;
          } finally { await current.close(); }
        });
      },

      tokenByHash(tokenHash) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (t:AgentToken {tokenHash:$tokenHash}) RETURN t LIMIT 1',
              { tokenHash },
            ));
            return result.records.length ? agentTokenFrom(result.records[0]!.get('t')) : null;
          } finally { await current.close(); }
        });
      },

      createToken(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (t:AgentToken {
                id:$id, name:$name, tokenHash:$tokenHash, tokenPrefix:$tokenPrefix,
                scopes:$scopes, environmentIds:$environmentIds,
                createdAt:$createdAt, expiresAt:$expiresAt
              })
              RETURN t
            `, record));
            return agentTokenFrom(result.records[0]!.get('t'));
          } finally { await current.close(); }
        });
      },

      updateToken(tokenId, patch) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (t:AgentToken {id:$id})
              SET t.lastUsedAt = coalesce($lastUsedAt, t.lastUsedAt),
                  t.revokedAt = coalesce($revokedAt, t.revokedAt)
              RETURN t
            `, {
              id: tokenId,
              lastUsedAt: patch.lastUsedAt ?? null,
              revokedAt: patch.revokedAt ?? null,
            }));
            return result.records.length ? agentTokenFrom(result.records[0]!.get('t')) : null;
          } finally { await current.close(); }
        });
      },

      deleteToken(tokenId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(
              'MATCH (t:AgentToken {id:$id}) WITH t DETACH DELETE t RETURN count(*) AS deleted',
              { id: tokenId },
            ));
            return Number(result.records[0]?.get('deleted') ?? 0) > 0;
          } finally { await current.close(); }
        });
      },

      audit(record) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (a:SecretAudit {
                id:$id, actor:$actor, tokenId:$tokenId, environmentId:$environmentId,
                action:$action, keyCount:$keyCount, ip:$ip, userAgent:$userAgent,
                createdAt:$createdAt
              })
            `, record));
          } finally { await current.close(); }
        });
      },

      audits(limit) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (a:SecretAudit) RETURN a ORDER BY a.createdAt DESC LIMIT toInteger($limit)',
              { limit },
            ));
            return result.records.map(record => secretAuditFrom(record.get('a')));
          } finally { await current.close(); }
        });
      },
    },

    vault: {
      config() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (c:VaultConfig {id:$id}) RETURN c LIMIT 1',
              { id: 'default' },
            ));
            return result.records.length ? vaultConfigFrom(result.records[0]!.get('c')) : null;
          } finally { await current.close(); }
        });
      },

      saveConfig(config) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (c:VaultConfig {
                id:$id, salt:$salt, verifier:$verifier, kdf:$kdf,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
            `, { id: 'default', ...config }));
          } finally { await current.close(); }
        });
      },

      entries() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (e:VaultEntry) RETURN e ORDER BY e.createdAt, e.id',
            ));
            return result.records.map(record => vaultEntryFrom(record.get('e')));
          } finally { await current.close(); }
        });
      },

      entry(id) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (e:VaultEntry {id:$id}) RETURN e LIMIT 1',
              { id },
            ));
            return result.records.length ? vaultEntryFrom(result.records[0]!.get('e')) : null;
          } finally { await current.close(); }
        });
      },

      createEntry(entry) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (e:VaultEntry {
                id:$id, secret:$secret,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
            `, entry));
          } finally { await current.close(); }
        });
      },

      updateEntry(id, update) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (e:VaultEntry {id:$id})
              SET e.secret=$secret, e.updatedAt=$updatedAt
              RETURN e
            `, { id, ...update }));
            return result.records.length ? vaultEntryFrom(result.records[0]!.get('e')) : null;
          } finally { await current.close(); }
        });
      },

      deleteEntry(id) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(
              'MATCH (e:VaultEntry {id:$id}) WITH e DETACH DELETE e RETURN count(*) AS deleted',
              { id },
            ));
            return Number(result.records[0]?.get('deleted') ?? 0) > 0;
          } finally { await current.close(); }
        });
      },

      replaceSecrets(entries, config) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(async tx => {
              await tx.run(`
                MATCH (c:VaultConfig {id:$id})
                SET c.salt=$salt, c.verifier=$verifier, c.kdf=$kdf, c.updatedAt=$updatedAt
              `, { id: 'default', ...config });
              if (entries.length) {
                await tx.run(`
                  UNWIND $entries AS row
                  MATCH (e:VaultEntry {id: row.id})
                  SET e.secret=row.secret, e.updatedAt=row.updatedAt
                `, { entries });
              }
            });
          } finally { await current.close(); }
        });
      },
    },

    close() {
      return driver.close();
    },
  };
}

export async function openConfiguredBacklogStore(env: NodeJS.ProcessEnv = process.env): Promise<Neo4jBacklogStore | undefined> {
  const mode = env.BACKLOG_STORE;
  if (mode !== undefined && mode !== 'sqlite' && mode !== 'neo4j') {
    throw new Error('BACKLOG_STORE must be sqlite or neo4j.');
  }
  const useNeo4j = mode === 'neo4j' || (mode === undefined && Boolean(env.NEO4J_URI));
  if (!useNeo4j) return undefined;
  const uri = env.NEO4J_URI;
  if (!uri) throw new Error('NEO4J_URI is required when BACKLOG_STORE=neo4j.');
  const password = env.NEO4J_PASSWORD;
  if (!password) throw new Error('NEO4J_PASSWORD is required when using the Neo4j backlog store.');
  const store = openNeo4jBacklogStore({
    uri,
    user: env.NEO4J_USER || 'neo4j',
    password,
    database: env.NEO4J_DATABASE || 'neo4j',
  });
  try {
    await store.ready();
  } catch (error) {
    await store.close();
    throw new Error(`Unable to initialize the Neo4j backlog store: ${(error as Error).message}`);
  }
  return store;
}
