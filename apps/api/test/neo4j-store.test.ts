import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import neo4j from 'neo4j-driver';
import type { Driver } from 'neo4j-driver';
import { createApp } from '../src/server.ts';
import { agentWorkspaceFrom, hostAuditFrom, hostAuditParams, ledgerSessionFrom, ledgerTaskFrom, openNeo4jBacklogStore, releaseAuditFrom, releaseAuditParams } from '../src/neo4j-store.ts';
import { backlogSchemaStatements } from '../src/backlog-schema.ts';
import { assert } from './expected-v3.ts';

const uri = process.env.NEO4J_TEST_URI;
const password = process.env.NEO4J_TEST_PASSWORD;
const enabled = Boolean(uri && password);

if (uri && /:7687(?:\/|$)/.test(uri) && process.env.NEO4J_TEST_ALLOW_PROD !== '1') {
  throw new Error('Refusing to run Neo4j tests against the production port 7687.');
}

test('parses multi-repository agent workspace properties and legacy rows', () => {
  const multi = agentWorkspaceFrom({ properties: {
    id: 'workspace',
    name: 'multi',
    containerName: 'forge-agent-workspace',
    folder: '/workspace/application-workbench',
    repoFullName: 'trentluce-personal/application-workbench',
    repoBranch: 'main',
    reposJson: JSON.stringify([
      { fullName: 'trentluce-personal/application-workbench', branch: 'main', folder: '/workspace/application-workbench' },
      { fullName: 'trentluce-personal/Graph', branch: 'dev', folder: '/workspace/Graph' },
    ]),
    harnessRepoFullName: 'trentluce-personal/Graph',
    harnessRepoBranch: 'dev',
    opencodePort: 41000,
    previewPort: 41001,
    createdAt: 'now',
    updatedAt: 'now',
  } });
  assert.deepEqual(multi.repos, [
    { fullName: 'trentluce-personal/application-workbench', branch: 'main', folder: '/workspace/application-workbench' },
    { fullName: 'trentluce-personal/Graph', branch: 'dev', folder: '/workspace/Graph' },
  ]);
  assert.equal(multi.harnessRepoFullName, 'trentluce-personal/Graph');
  assert.equal(multi.harnessRepoBranch, 'dev');
  assert.equal(multi.repoFullName, 'trentluce-personal/Graph');
  assert.equal(multi.repoBranch, 'dev');

  const legacy = agentWorkspaceFrom({ properties: {
    id: 'legacy',
    name: 'legacy',
    containerName: 'forge-agent-legacy',
    folder: '/workspace/home-monitoring',
    repoFullName: 'trentluce-personal/home-monitoring',
    repoBranch: 'dev',
    opencodePort: 0,
    previewPort: 0,
    createdAt: 'now',
    updatedAt: 'now',
  } });
  assert.deepEqual(legacy.repos, [
    { fullName: 'trentluce-personal/home-monitoring', branch: 'dev', folder: '/workspace/home-monitoring' },
  ]);
  assert.equal(legacy.harnessRepoFullName, 'trentluce-personal/home-monitoring');
  assert.equal(legacy.harnessRepoBranch, 'dev');
  assert.equal(legacy.repoFullName, 'trentluce-personal/home-monitoring');
});

test('parses ledger properties and declares ledger schema', () => {
  const task = ledgerTaskFrom({ properties: {
    id: 'task-1',
    key: 'session-1:ledger',
    sessionId: 'session-1',
    slug: 'ledger',
    title: 'Build the ledger',
    status: 'blocked',
    summary: 'Waiting on review.',
    backlogTaskId: '3a0d48b8-0c69-4111-9fab-223810caf144',
    workspaceId: 'workspace-1',
    blockersJson: JSON.stringify(['Review pending']),
    reposJson: JSON.stringify([{ fullName: 'trentluce-personal/home-monitoring', branch: 'agent/task' }]),
    branchesJson: JSON.stringify([{ repo: 'trentluce-personal/home-monitoring', name: 'agent/task' }]),
    pullRequestsJson: JSON.stringify([{ repo: 'trentluce-personal/home-monitoring', number: 42, state: 'open' }]),
    artifactsJson: JSON.stringify([{ kind: 'doc', ref: 'docs/session-ledger.md' }]),
    createdAt: 'now',
    updatedAt: 'later',
  } });
  assert.equal(task.id, 'task-1');
  assert.equal(task.status, 'blocked');
  assert.deepEqual(task.blockers, ['Review pending']);
  assert.equal(task.repos[0]?.fullName, 'trentluce-personal/home-monitoring');
  assert.equal(task.branches[0]?.name, 'agent/task');
  assert.equal(task.pullRequests[0]?.number, 42);
  assert.equal(task.artifacts[0]?.kind, 'doc');

  const session = ledgerSessionFrom({ properties: {
    id: 'session-1',
    title: 'Ledger session',
    status: 'active',
    summary: 'Building the ledger.',
    workspaceId: 'workspace-1',
    agent: 'feature-implementer',
    startedAt: 'start',
    createdAt: 'start',
    updatedAt: 'later',
  } }, [task]);
  assert.equal(session.tasks?.[0]?.id, 'task-1');
  assert.equal(session.workspaceId, 'workspace-1');

  const schema = backlogSchemaStatements.join('\n');
  for (const label of ['LedgerSession', 'LedgerTask', 'LedgerRepo', 'LedgerBranch', 'LedgerPullRequest', 'LedgerArtifact']) {
    assert.match(schema, new RegExp(label));
  }
});

test('ledger list queries coerce the limit to an integer for Neo4j', async () => {
  const queries: Array<{ text: string; params: Record<string, unknown> }> = [];
  const tx = {
    run: async (text: string, params: Record<string, unknown> = {}) => {
      queries.push({ text, params });
      return { records: [] };
    },
  };
  const fakeSession = {
    executeRead: async <T>(work: (transaction: typeof tx) => Promise<T>) => work(tx),
    executeWrite: async <T>(work: (transaction: typeof tx) => Promise<T>) => work(tx),
    close: async () => {},
  };
  const fakeDriver = {
    session: () => fakeSession,
    close: async () => {},
  };
  const store = openNeo4jBacklogStore({
    uri: 'bolt://127.0.0.1:7687',
    user: 'neo4j',
    password: 'test',
    database: 'neo4j',
    driver: fakeDriver as unknown as Driver,
  });
  try {
    await store.ledger.listSessions({ limit: 100 });
    await store.ledger.listTasks({ limit: 100 });
  } finally {
    await store.close();
  }
  assert.equal(queries.length, 2);
  for (const query of queries) {
    assert.match(query.text, /LIMIT toInteger\(\$limit\)/);
    assert.equal(query.params.limit, 100);
  }
});

test('Neo4j ledger store links sessions, tasks, repos, branches, pull requests, and artifacts', { skip: !enabled && 'Set NEO4J_TEST_URI and NEO4J_TEST_PASSWORD to run.' }, async (t) => {
  const store = openNeo4jBacklogStore({
    uri: uri!,
    user: process.env.NEO4J_TEST_USER ?? 'neo4j',
    password: password!,
    database: process.env.NEO4J_TEST_DATABASE ?? 'neo4j',
  });
  await store.ready();
  const suffix = randomUUID();
  const sessionId = `ledger-session-${suffix}`;
  const taskId = randomUUID();
  const driver = neo4j.driver(
    uri!,
    neo4j.auth.basic(process.env.NEO4J_TEST_USER ?? 'neo4j', password!),
    { disableLosslessIntegers: true },
  );
  t.after(async () => {
    const session = driver.session({ database: process.env.NEO4J_TEST_DATABASE ?? 'neo4j' });
    try {
      await session.run('MATCH (s:LedgerSession {id:$id}) OPTIONAL MATCH (s)-[:HAS_TASK]->(t:LedgerTask) DETACH DELETE s, t', { id: sessionId });
    } finally {
      await session.close();
    }
    await driver.close();
    await store.close();
  });

  await store.ledger.upsertSession({
    id: sessionId,
    title: 'Ledger integration',
    status: 'active',
    summary: 'Integration check.',
    workspaceId: null,
    agent: 'test',
    startedAt: null,
    endedAt: null,
  });
  const task = await store.ledger.upsertTask({
    id: taskId,
    sessionId,
    slug: 'ledger-integration',
    title: 'Ledger integration',
    status: 'active',
    summary: 'Linked model check.',
    backlogTaskId: null,
    workspaceId: null,
    blockers: [],
    repos: [{ fullName: 'trentluce-personal/home-monitoring', branch: 'agent/task' }],
    branches: [{ repo: 'trentluce-personal/home-monitoring', name: 'agent/task' }],
    pullRequests: [{ repo: 'trentluce-personal/home-monitoring', number: 42, state: 'open' }],
    artifacts: [{ kind: 'doc', ref: 'docs/session-ledger.md' }],
  });
  assert.equal(task.id, taskId);
  const sessions = await store.ledger.listSessions({ limit: 100 });
  assert.ok(sessions.some(session => session.id === sessionId));
  const tasks = await store.ledger.listTasks({ limit: 100 });
  assert.ok(tasks.some(item => item.id === taskId));
  const read = driver.session({ database: process.env.NEO4J_TEST_DATABASE ?? 'neo4j' });
  try {
    const result = await read.run(`
      MATCH (s:LedgerSession {id:$sessionId})-[:HAS_TASK]->(t:LedgerTask {id:$taskId})
      OPTIONAL MATCH (t)-[:TOUCHES_REPO]->(r:LedgerRepo)
      OPTIONAL MATCH (t)-[:USES_BRANCH]->(b:LedgerBranch)
      OPTIONAL MATCH (t)-[:HAS_PULL_REQUEST]->(p:LedgerPullRequest)
      OPTIONAL MATCH (t)-[:HAS_ARTIFACT]->(a:LedgerArtifact)
      RETURN count(DISTINCT r) AS repos, count(DISTINCT b) AS branches,
             count(DISTINCT p) AS pulls, count(DISTINCT a) AS artifacts
    `, { sessionId, taskId });
    const row = result.records[0]!;
    assert.equal(Number(row.get('repos')), 1);
    assert.equal(Number(row.get('branches')), 1);
    assert.equal(Number(row.get('pulls')), 1);
    assert.equal(Number(row.get('artifacts')), 1);
  } finally {
    await read.close();
  }

  // Sharing between chats: extra links, and one editor at a time even when claims race.
  const others = [`${sessionId}-b`, `${sessionId}-c`];
  for (const id of others) {
    await store.ledger.upsertSession({
      id, title: id, status: 'active', summary: '', workspaceId: null, agent: null, startedAt: null, endedAt: null,
    });
  }
  t.after(async () => {
    const cleanup = neo4j.driver(uri!, neo4j.auth.basic(process.env.NEO4J_TEST_USER ?? 'neo4j', password!));
    await cleanup.executeQuery('MATCH (s:LedgerSession) WHERE s.id IN $ids DETACH DELETE s', { ids: others },
      { database: process.env.NEO4J_TEST_DATABASE ?? 'neo4j' });
    await cleanup.close();
  });
  const claims = await Promise.all(others.map(id => store.ledger.claimEditor(taskId, id)));
  assert.equal(claims.filter(Boolean).length, 1);
  const winner = others[claims.indexOf(true)]!;
  const loser = others[claims.indexOf(false)]!;
  assert.equal((await store.ledger.getTask(taskId)).editorSessionId, winner);
  await store.ledger.releaseEditor(taskId, loser);
  assert.equal((await store.ledger.getTask(taskId)).editorSessionId, winner);
  await store.ledger.releaseEditor(taskId, winner);
  assert.equal(await store.ledger.claimEditor(taskId, loser), true);
  await store.ledger.linkSession(taskId, winner);
  assert.equal((await store.ledger.taskSessions([taskId])).get(taskId)!.length, 3);
});

test('Neo4j backlog store CRUD, tags, cascade and schema bootstrap', { skip: !enabled && 'Set NEO4J_TEST_URI and NEO4J_TEST_PASSWORD to run.' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'backlog-neo4j-test-'));
  const backlogStore = openNeo4jBacklogStore({
    uri: uri!,
    user: process.env.NEO4J_TEST_USER ?? 'neo4j',
    password: password!,
    database: process.env.NEO4J_TEST_DATABASE ?? 'neo4j',
  });
  await backlogStore.ready().catch(async (error) => { await backlogStore.close(); throw error; });
  const server = createApp({
    dbPath: join(directory, 'test.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore,
    env: { ...process.env, AUTH_MODE: 'off' },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const projects: string[] = [];
  const tags: string[] = [];
  const database = process.env.NEO4J_TEST_DATABASE ?? 'neo4j';
  const driver = neo4j.driver(
    uri!,
    neo4j.auth.basic(process.env.NEO4J_TEST_USER ?? 'neo4j', password!),
    { disableLosslessIntegers: true },
  );

  async function read(cypher: string, params: Record<string, unknown> = {}) {
    const session = driver.session({ database });
    try {
      return (await session.run(cypher, params)).records;
    } finally {
      await session.close();
    }
  }

  async function request(path: string, method = 'GET', body?: unknown) {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
  }

  t.after(async () => {
    for (const id of projects) await request(`/api/projects/${id}`, 'DELETE').catch(() => {});
    for (const id of tags) await request(`/api/tags/${id}`, 'DELETE').catch(() => {});
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await driver.close();
    await backlogStore.close();
    await rm(directory, { recursive: true, force: true });
  });

  const suffix = randomUUID().slice(0, 8);

  const project = await request('/api/projects', 'POST', { name: `Neo4j project ${suffix}` });
  assert.equal(project.status, 201);
  projects.push(project.data.project.id);
  assert.equal(project.data.project.name, `Neo4j project ${suffix}`);
  assert.match(project.data.project.id, /^[a-f0-9-]{36}$/);

  const tag = await request('/api/tags', 'POST', { name: `neo4j-tag-${suffix}`, color: 'teal' });
  assert.equal(tag.status, 201);
  tags.push(tag.data.tag.id);
  assert.equal(tag.data.tag.color, 'teal');

  const duplicate = await request('/api/tags', 'POST', { name: `NEO4J-TAG-${suffix}`, color: 'red' });
  assert.equal(duplicate.status, 400);

  const firstTodo = { id: randomUUID(), text: '  First step  ', done: false };
  const secondTodo = { id: randomUUID(), text: 'Second step', done: true };
  const task = await request('/api/tasks', 'POST', {
    projectId: project.data.project.id,
    title: '  Neo4j task  ',
    description: 'Roundtrip',
    priority: 'high',
    dueDate: '2026-12-01',
    dueTime: '09:30',
    status: 'in_progress',
    tagIds: [tag.data.tag.id],
    todos: [firstTodo, secondTodo],
  });
  assert.equal(task.status, 201);
  assert.equal(task.data.task.title, 'Neo4j task');
  assert.equal(task.data.task.description, 'Roundtrip');
  assert.equal(task.data.task.priority, 'high');
  assert.equal(task.data.task.dueDate, '2026-12-01');
  assert.equal(task.data.task.dueTime, '09:30');
  assert.equal(task.data.task.status, 'in_progress');
  assert.deepEqual(task.data.task.tagIds, [tag.data.tag.id]);
  assert.deepEqual(task.data.task.todos, [
    { id: firstTodo.id, text: 'First step', done: false },
    { id: secondTodo.id, text: 'Second step', done: true },
  ]);

  const createdEvents = await read(`
    MATCH (e:AppEvent) WHERE e.subject IN $subjects
    RETURN e.type AS type, e.seq AS seq, e.payloadJson AS payloadJson
    ORDER BY e.seq
  `, {
    subjects: [
      `project:${project.data.project.id}`,
      `tag:${tag.data.tag.id}`,
      `task:${task.data.task.id}`,
    ],
  });
  assert.deepEqual(createdEvents.map(record => record.get('type')), [
    'backlog.project.created',
    'backlog.tag.created',
    'backlog.task.created',
  ]);
  assert.ok(createdEvents.every((record, index) => index === 0 || Number(record.get('seq')) > Number(createdEvents[index - 1]!.get('seq'))));
  const taskPayload = JSON.parse(String(createdEvents[2]!.get('payloadJson'))) as { after: { title: string } };
  assert.equal(taskPayload.after.title, 'Neo4j task');

  const listed = await request('/api/tasks');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.tasks.find((candidate: { id: string }) => candidate.id === task.data.task.id), task.data.task);

  const blocker = await request('/api/tasks', 'POST', {
    projectId: project.data.project.id,
    title: 'Neo4j blocker',
  });
  assert.equal(blocker.status, 201);
  const blocked = await request(`/api/tasks/${task.data.task.id}`, 'PATCH', { blockedBy: [blocker.data.task.id] });
  assert.equal(blocked.status, 200);
  assert.deepEqual(blocked.data.task.blockedBy, [blocker.data.task.id]);
  const cycle = await request(`/api/tasks/${blocker.data.task.id}`, 'PATCH', { blockedBy: [task.data.task.id] });
  assert.equal(cycle.status, 400);
  const unblocked = await request(`/api/tasks/${task.data.task.id}`, 'PATCH', { blockedBy: [] });
  assert.deepEqual(unblocked.data.task.blockedBy, []);
  assert.equal((await request(`/api/tasks/${blocker.data.task.id}`, 'DELETE')).status, 204);

  const cleared = await request(`/api/tasks/${task.data.task.id}`, 'PATCH', { status: 'done', tagIds: [] });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.task.status, 'done');
  assert.deepEqual(cleared.data.task.tagIds, []);
  assert.deepEqual(cleared.data.task.todos, task.data.task.todos);

  const toggled = await request(`/api/tasks/${task.data.task.id}`, 'PATCH', {
    todos: [{ ...firstTodo, text: 'First step', done: true }, secondTodo],
  });
  assert.equal(toggled.status, 200);
  assert.deepEqual(toggled.data.task.todos.map((todo: { done: boolean }) => todo.done), [true, true]);

  const clearedTodos = await request(`/api/tasks/${task.data.task.id}`, 'PATCH', { todos: [] });
  assert.equal(clearedTodos.status, 200);
  assert.deepEqual(clearedTodos.data.task.todos, []);

  const cascadeTodo = { id: randomUUID(), text: 'Cascade with the task', done: false };
  const withCascadeTodo = await request(`/api/tasks/${task.data.task.id}`, 'PATCH', { todos: [cascadeTodo] });
  assert.equal(withCascadeTodo.status, 200);
  assert.deepEqual(withCascadeTodo.data.task.todos, [cascadeTodo]);

  const second = await request('/api/projects', 'POST', { name: `Neo4j project two ${suffix}` });
  assert.equal(second.status, 201);
  projects.push(second.data.project.id);

  const moved = await request(`/api/tasks/${task.data.task.id}`, 'PATCH', { projectId: second.data.project.id });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.task.projectId, second.data.project.id);

  assert.equal((await request(`/api/projects/${project.data.project.id}`, 'DELETE')).status, 204);
  assert.equal((await request(`/api/projects/${second.data.project.id}`, 'DELETE')).status, 204);
  const remaining = await request('/api/tasks');
  assert.equal(remaining.data.tasks.some((candidate: { id: string }) => candidate.id === task.data.task.id), false);

  const deletedNodes = await read(`
    MATCH (p:BacklogProject {id:$projectId})
    MATCH (t:BacklogTask {id:$taskId})
    OPTIONAL MATCH (t)-[:IN_PROJECT]->(p)
    OPTIONAL MATCH (t)-[:HAS_TODO]->(todo:BacklogTodo)
    RETURN p.deletedAt AS projectDeletedAt, t.deletedAt AS taskDeletedAt,
           count(DISTINCT todo) AS todos, count(DISTINCT p) AS projects
  `, { projectId: second.data.project.id, taskId: task.data.task.id });
  assert.notEqual(deletedNodes[0]?.get('projectDeletedAt'), null);
  assert.notEqual(deletedNodes[0]?.get('taskDeletedAt'), null);
  assert.ok(Number(deletedNodes[0]?.get('todos')) >= 1);
  assert.equal(Number(deletedNodes[0]?.get('projects')), 1);
  const deletedEvent = await read(
    'MATCH (e:AppEvent {type:"backlog.project.deleted", subject:$subject}) RETURN e.payloadJson AS payloadJson',
    { subject: `project:${second.data.project.id}` },
  );
  const deletedPayload = JSON.parse(String(deletedEvent[0]?.get('payloadJson'))) as { taskIds: string[] };
  assert.deepEqual(deletedPayload.taskIds, [task.data.task.id]);

  const fourth = await request('/api/projects', 'POST', { name: `Neo4j project four ${suffix}` });
  assert.equal(fourth.status, 201);
  projects.push(fourth.data.project.id);
  const reusedTodo = await request('/api/tasks', 'POST', {
    projectId: fourth.data.project.id,
    title: 'Reused todo',
    todos: [{ id: cascadeTodo.id, text: 'Fresh after cascade', done: false }],
  });
  assert.equal(reusedTodo.status, 400);
  const freshTodoId = randomUUID();
  const freshTodo = await request('/api/tasks', 'POST', {
    projectId: fourth.data.project.id,
    title: 'Fresh todo',
    todos: [{ id: freshTodoId, text: 'Fresh after soft delete', done: false }],
  });
  assert.equal(freshTodo.status, 201);
  assert.deepEqual(freshTodo.data.task.todos, [
    { id: freshTodoId, text: 'Fresh after soft delete', done: false },
  ]);

  assert.equal((await request(`/api/tags/${tag.data.tag.id}`, 'DELETE')).status, 204);
  assert.equal((await request(`/api/tags/${tag.data.tag.id}`, 'DELETE')).status, 404);
  const tagNode = (await read('MATCH (g:BacklogTag {id:$id}) RETURN g', { id: tag.data.tag.id }))[0]?.get('g');
  assert.equal(tagNode.properties.nameKey, `deleted:${tag.data.tag.id}`);
  assert.equal(tagNode.properties.deletedNameKey, `neo4j-tag-${suffix}`);
  const reusedTag = await request('/api/tags', 'POST', { name: `neo4j-tag-${suffix}`, color: 'gold' });
  assert.equal(reusedTag.status, 201);
  tags.push(reusedTag.data.tag.id);

  const restoredAt = new Date().toISOString();
  await read(
    'MATCH (p:BacklogProject {id:$projectId}) SET p.deletedAt = null, p.updatedAt = $now',
    { projectId: second.data.project.id, now: restoredAt },
  );
  await read(
    'MATCH (t:BacklogTask {id:$taskId}) SET t.deletedAt = null, t.updatedAt = $now',
    { taskId: task.data.task.id, now: restoredAt },
  );
  const restored = await request('/api/tasks');
  assert.ok(restored.data.tasks.some((candidate: { id: string }) => candidate.id === task.data.task.id));

  const missingProject = await request('/api/tasks', 'POST', { projectId: randomUUID(), title: 'Missing project' });
  assert.equal(missingProject.status, 400);
  const third = await request('/api/projects', 'POST', { name: `Neo4j project three ${suffix}` });
  assert.equal(third.status, 201);
  projects.push(third.data.project.id);
  const missingTag = await request('/api/tasks', 'POST', { projectId: third.data.project.id, title: 'Missing tag', tagIds: [randomUUID()] });
  assert.equal(missingTag.status, 400);

  const status = await request('/api/status');
  assert.equal(status.status, 200);
  assert.deepEqual(status.data, { ok: true, store: 'neo4j', graph: 'connected', publicAccess: false });

  const monitorDatabase = process.env.NEO4J_TEST_DATABASE ?? 'neo4j';
  const monitor = await request('/api/graph/monitor');
  assert.equal(monitor.status, 200);
  assert.equal(monitor.data.available, true);
  assert.equal(monitor.data.connected, true);
  assert.equal(monitor.data.selectedDatabase, monitorDatabase);
  assert.ok(Array.isArray(monitor.data.databases));
  assert.ok(monitor.data.databases.some((database: { name: string }) => database.name === monitorDatabase));
  assert.ok(monitor.data.databases.every((database: { type: string }) => database.type === 'standard'));
  assert.equal(monitor.data.databases.some((database: { name: string }) => database.name === 'system'), false);
  const snapshot = monitor.data.snapshot;
  assert.equal(snapshot.database.name, monitorDatabase);
  assert.equal(snapshot.database.status, 'online');
  assert.equal(typeof snapshot.latencyMs, 'number');
  assert.ok(snapshot.graph.nodes >= 1);
  assert.ok(snapshot.graph.relationships >= 1);
  assert.ok(snapshot.graph.labels.some((label: { name: string }) => label.name === 'BacklogTask'));
  assert.ok(snapshot.graph.relationshipTypes.some((type: { name: string }) => type.name === 'IN_PROJECT'));
  assert.ok(snapshot.indexes.total >= 1);
  assert.ok(snapshot.constraints.total >= 1);
  assert.ok(snapshot.transactions === null || typeof snapshot.transactions === 'number');
  assert.equal(typeof snapshot.checkedAt, 'string');

  const systemDatabase = await request('/api/graph/monitor?database=system');
  assert.equal(systemDatabase.status, 400);
  assert.equal(systemDatabase.data.error, 'Database not found.');

  const missingDatabase = await request('/api/graph/monitor?database=does-not-exist');
  assert.equal(missingDatabase.status, 400);
  assert.equal(missingDatabase.data.error, 'Database not found.');

  const vaultStatus = await request('/api/vault/status');
  assert.equal(vaultStatus.status, 200);
  assert.equal(vaultStatus.data.available, true);
  assert.equal(vaultStatus.data.configured, false);

  const master = `vault master ${suffix}`;
  const setup = await request('/api/vault/setup', 'POST', { password: master });
  assert.equal(setup.status, 201);
  assert.equal(setup.data.unlocked, true);

  const entry = await request('/api/vault/entries', 'POST', {
    title: 'Neo4j vault entry',
    username: 'owner',
    password: 'not stored in plaintext',
    url: 'https://example.test',
    notes: 'roundtrip',
  });
  assert.equal(entry.status, 201);
  assert.equal(entry.data.entry.username, 'owner');
  assert.equal(entry.data.entry.password, 'not stored in plaintext');
  const entryId = entry.data.entry.id;

  const vaultListed = await request('/api/vault/entries');
  assert.equal(vaultListed.status, 200);
  assert.deepEqual(vaultListed.data.entries, [entry.data.entry]);

  assert.equal((await request('/api/vault/lock', 'POST')).data.unlocked, false);
  assert.equal((await request('/api/vault/entries')).status, 423);
  assert.equal((await request('/api/vault/unlock', 'POST', { password: 'wrong password' })).status, 401);
  assert.equal((await request('/api/vault/unlock', 'POST', { password: master })).data.unlocked, true);

  const updated = await request(`/api/vault/entries/${entryId}`, 'PATCH', { title: 'Renamed vault entry' });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.entry.title, 'Renamed vault entry');
  assert.equal(updated.data.entry.password, 'not stored in plaintext');

  const newMaster = `new vault master ${suffix}`;
  assert.equal((await request('/api/vault/password', 'POST', { currentPassword: master, newPassword: newMaster })).status, 200);
  assert.equal((await request('/api/vault/lock', 'POST')).data.unlocked, false);
  assert.equal((await request('/api/vault/unlock', 'POST', { password: master })).status, 401);
  assert.equal((await request('/api/vault/unlock', 'POST', { password: newMaster })).status, 200);
  assert.equal((await request('/api/vault/entries')).data.entries[0].password, 'not stored in plaintext');

  assert.equal((await request(`/api/vault/entries/${entryId}`, 'DELETE')).status, 204);
  assert.equal((await request('/api/vault/entries')).data.entries.length, 0);

  await backlogStore.githubAuth!.clear();
  const authRecord = {
    id: 'default',
    tokenCiphertext: 'ciphertext-only',
    login: `github-${suffix}`,
    scopes: ['repo', 'read:org'],
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  };
  await backlogStore.githubAuth!.save(authRecord);
  assert.deepEqual(await backlogStore.githubAuth!.get(), authRecord);
  await backlogStore.githubAuth!.clear();
  assert.equal(await backlogStore.githubAuth!.get(), null);

  const secrets = backlogStore.secrets;
  const now = new Date().toISOString();
  const environment = await secrets.createEnvironment({
    id: randomUUID(),
    name: `Secrets ${suffix}`,
    nameKey: `secrets ${suffix}`,
    description: 'test environment',
    createdAt: now,
    updatedAt: now,
  });
  const secret = await secrets.createSecret({
    id: randomUUID(),
    environmentId: environment.id,
    key: 'TOKEN',
    keyKey: `${environment.id}:token`,
    valueCiphertext: 'ciphertext-only',
    description: '',
    shared: false,
    source: null,
    syncedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  assert.deepEqual(await secrets.environment(environment.id), environment);
  assert.deepEqual(await secrets.secret(secret.id), secret);
  assert.deepEqual(await secrets.secrets(environment.id), [secret]);

  const token = await secrets.createToken({
    id: randomUUID(),
    name: 'Neo4j agent',
    tokenHash: randomUUID().replaceAll('-', ''),
    tokenPrefix: 'fsk_test',
    scopes: ['read:secrets'],
    environmentIds: [environment.id],
    createdAt: now,
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  });
  assert.deepEqual(await secrets.tokenByHash(token.tokenHash), token);
  const touched = await secrets.updateToken(token.id, { lastUsedAt: now });
  assert.equal(touched?.lastUsedAt, now);

  await secrets.audit({
    id: randomUUID(),
    actor: 'token:Neo4j agent',
    tokenId: token.id,
    environmentId: environment.id,
    action: 'list',
    keyCount: 1,
    detail: '',
    ip: '127.0.0.1',
    userAgent: 'test',
    createdAt: now,
  });
  assert.equal((await secrets.audits(10)).some(record => record.tokenId === token.id), true);

  await secrets.deleteSecret(secret.id);
  await secrets.deleteToken(token.id);
  await secrets.deleteEnvironment(environment.id);
  assert.equal(await secrets.environment(environment.id), null);
});

test('maps policy fields from top-level release and host audit properties', () => {
  const release = releaseAuditFrom({ properties: {
    id: 'release-audit',
    actorType: 'token',
    actorId: 'agent',
    actorLabel: 'agent',
    action: 'release.build',
    requestId: 'request-1',
    artifactId: null,
    status: 'pending',
    requestJson: '{"policy":{}}',
    resultJson: '{}',
    ip: '',
    userAgent: '',
    createdAt: 'now',
    riskClass: 'R1',
    decision: 'auto',
    policyReason: 'R1 release.build auto-approved by policy.',
    fingerprint: 'fp-1',
    revision: 'rev-1',
  } });
  assert.equal(release.riskClass, 'R1');
  assert.equal(release.decision, 'auto');
  assert.equal(release.policyReason, 'R1 release.build auto-approved by policy.');
  assert.equal(release.fingerprint, 'fp-1');
  assert.equal(release.revision, 'rev-1');

  const host = hostAuditFrom({ properties: {
    id: 'host-audit',
    actorType: 'token',
    actorId: 'agent',
    actorLabel: 'agent',
    action: 'hostops.restart.request',
    requestId: 'request-2',
    host: 'app-host',
    unit: 'forge-mcp.service',
    status: 'pending',
    requestJson: '{"policy":{}}',
    resultJson: '{}',
    ip: '',
    userAgent: '',
    createdAt: 'now',
    riskClass: 'R1',
    decision: 'owner',
    policyReason: 'Autonomy is disabled for host.restart.',
    fingerprint: 'fp-2',
    revision: null,
  } });
  assert.equal(host.riskClass, 'R1');
  assert.equal(host.decision, 'owner');
  assert.equal(host.policyReason, 'Autonomy is disabled for host.restart.');
  assert.equal(host.fingerprint, 'fp-2');
  assert.equal(host.revision, null);
});

test('no-policy audits supply null policy parameters for build, get, list, and host reads', () => {
  const releaseBase = {
    id: 'audit-1',
    actorType: 'token',
    actorId: 'agent',
    actorLabel: 'agent',
    requestId: null,
    artifactId: null,
    status: 'ok',
    requestJson: '{}',
    resultJson: '{}',
    ip: '',
    userAgent: '',
    createdAt: 'now',
  };

  for (const action of ['release.build', 'release.list']) {
    const params = releaseAuditParams({ ...releaseBase, action });
    assert.equal(params.riskClass, null);
    assert.equal(params.decision, null);
    assert.equal(params.policyReason, null);
    assert.equal(params.fingerprint, null);
    assert.equal(params.revision, null);
  }

  const hostParams = hostAuditParams({
    ...releaseBase,
    action: 'hostops.list',
    host: null,
    unit: null,
  });
  assert.equal(hostParams.riskClass, null);
  assert.equal(hostParams.decision, null);
  assert.equal(hostParams.policyReason, null);
  assert.equal(hostParams.fingerprint, null);
  assert.equal(hostParams.revision, null);

  const policyParams = releaseAuditParams({
    ...releaseBase,
    action: 'release.build',
    riskClass: 'R1',
    decision: 'auto',
    policyReason: 'auto',
    fingerprint: 'fp-1',
    revision: 'rev-1',
  });
  assert.equal(policyParams.riskClass, 'R1');
  assert.equal(policyParams.decision, 'auto');
  assert.equal(policyParams.policyReason, 'auto');
  assert.equal(policyParams.fingerprint, 'fp-1');
  assert.equal(policyParams.revision, 'rev-1');
});

test('Neo4j release and host audit policy columns persist and read', { skip: !enabled && 'Set NEO4J_TEST_URI and NEO4J_TEST_PASSWORD to run.' }, async (t) => {
  const store = openNeo4jBacklogStore({
    uri: uri!,
    user: process.env.NEO4J_TEST_USER ?? 'neo4j',
    password: password!,
    database: process.env.NEO4J_TEST_DATABASE ?? 'neo4j',
  });
  await store.ready();
  const database = process.env.NEO4J_TEST_DATABASE ?? 'neo4j';
  const driver = neo4j.driver(
    uri!,
    neo4j.auth.basic(process.env.NEO4J_TEST_USER ?? 'neo4j', password!),
    { disableLosslessIntegers: true },
  );
  const releaseId = randomUUID();
  const hostId = randomUUID();
  const releaseNoPolicyId = randomUUID();
  const releaseListId = randomUUID();
  const hostNoPolicyId = randomUUID();
  const createdAt = new Date().toISOString();

  t.after(async () => {
    const session = driver.session({ database });
    try {
      for (const id of [releaseId, releaseNoPolicyId, releaseListId]) {
        await session.run('MATCH (a:ReleaseAudit {id:$id}) DELETE a', { id });
      }
      for (const id of [hostId, hostNoPolicyId]) {
        await session.run('MATCH (a:HostAudit {id:$id}) DELETE a', { id });
      }
    } finally {
      await session.close();
    }
    await driver.close();
    await store.close();
  });

  await store.release.createAudit({
    id: releaseId,
    actorType: 'token',
    actorId: 'agent',
    actorLabel: 'agent',
    action: 'release.build',
    requestId: 'request-1',
    artifactId: null,
    status: 'pending',
    requestJson: '{"policy":{}}',
    resultJson: '{}',
    ip: '',
    userAgent: '',
    createdAt,
    riskClass: 'R1',
    decision: 'auto',
    policyReason: 'R1 release.build auto-approved by policy.',
    fingerprint: 'fp-1',
    revision: 'rev-1',
  });
  await store.hostops.createAudit({
    id: hostId,
    actorType: 'token',
    actorId: 'agent',
    actorLabel: 'agent',
    action: 'hostops.restart.request',
    requestId: 'request-2',
    host: 'app-host',
    unit: 'forge-mcp.service',
    status: 'pending',
    requestJson: '{"policy":{}}',
    resultJson: '{}',
    ip: '',
    userAgent: '',
    createdAt,
    riskClass: 'R1',
    decision: 'owner',
    policyReason: 'Autonomy is disabled for host.restart.',
    fingerprint: 'fp-2',
    revision: null,
  });
  await store.release.createAudit({
    id: releaseNoPolicyId,
    actorType: 'token',
    actorId: 'agent',
    actorLabel: 'agent',
    action: 'release.get',
    requestId: null,
    artifactId: null,
    status: 'ok',
    requestJson: '{}',
    resultJson: '{}',
    ip: '',
    userAgent: '',
    createdAt,
  });
  await store.release.createAudit({
    id: releaseListId,
    actorType: 'token',
    actorId: 'agent',
    actorLabel: 'agent',
    action: 'release.list',
    requestId: null,
    artifactId: null,
    status: 'ok',
    requestJson: '{}',
    resultJson: '{}',
    ip: '',
    userAgent: '',
    createdAt,
  });
  await store.hostops.createAudit({
    id: hostNoPolicyId,
    actorType: 'token',
    actorId: 'agent',
    actorLabel: 'agent',
    action: 'hostops.list',
    requestId: null,
    host: null,
    unit: null,
    status: 'ok',
    requestJson: '{}',
    resultJson: '{}',
    ip: '',
    userAgent: '',
    createdAt,
  });

  const release = (await store.release.audits(10)).find(record => record.id === releaseId);
  assert.equal(release?.riskClass, 'R1');
  assert.equal(release?.decision, 'auto');
  assert.equal(release?.policyReason, 'R1 release.build auto-approved by policy.');
  assert.equal(release?.fingerprint, 'fp-1');
  assert.equal(release?.revision, 'rev-1');

  const host = (await store.hostops.audits(10)).find(record => record.id === hostId);
  assert.equal(host?.riskClass, 'R1');
  assert.equal(host?.decision, 'owner');
  assert.equal(host?.fingerprint, 'fp-2');
  assert.equal(host?.revision, null);

  const releaseNoPolicy = (await store.release.audits(10)).find(record => record.id === releaseNoPolicyId);
  assert.equal(releaseNoPolicy?.action, 'release.get');
  assert.equal(releaseNoPolicy?.riskClass, undefined);
  assert.equal(releaseNoPolicy?.decision, undefined);
  const releaseList = (await store.release.audits(10)).find(record => record.id === releaseListId);
  assert.equal(releaseList?.action, 'release.list');
  assert.equal(releaseList?.riskClass, undefined);
  const hostNoPolicy = (await store.hostops.audits(10)).find(record => record.id === hostNoPolicyId);
  assert.equal(hostNoPolicy?.action, 'hostops.list');
  assert.equal(hostNoPolicy?.riskClass, undefined);

  const session = driver.session({ database });
  try {
    const rawRelease = await session.run('MATCH (a:ReleaseAudit {id:$id}) RETURN a', { id: releaseId });
    const releaseProperties = rawRelease.records[0]!.get('a').properties as Record<string, unknown>;
    assert.equal(releaseProperties.riskClass, 'R1');
    assert.equal(releaseProperties.decision, 'auto');
    assert.equal(releaseProperties.policyReason, 'R1 release.build auto-approved by policy.');
    assert.equal(releaseProperties.fingerprint, 'fp-1');
    assert.equal(releaseProperties.revision, 'rev-1');

    const rawHost = await session.run('MATCH (a:HostAudit {id:$id}) RETURN a', { id: hostId });
    const hostProperties = rawHost.records[0]!.get('a').properties as Record<string, unknown>;
    assert.equal(hostProperties.riskClass, 'R1');
    assert.equal(hostProperties.decision, 'owner');
    assert.equal(hostProperties.policyReason, 'Autonomy is disabled for host.restart.');
    assert.equal(hostProperties.fingerprint, 'fp-2');

    for (const [label, id] of [
      ['ReleaseAudit', releaseNoPolicyId],
      ['ReleaseAudit', releaseListId],
      ['HostAudit', hostNoPolicyId],
    ] as const) {
      const raw = await session.run(`MATCH (a:${label} {id:$id}) RETURN a`, { id });
      assert.equal(raw.records.length, 1);
      const properties = raw.records[0]!.get('a').properties as Record<string, unknown>;
      assert.equal(properties.riskClass, undefined);
      assert.equal(properties.decision, undefined);
      assert.equal(properties.policyReason, undefined);
    }
  } finally {
    await session.close();
  }
});
