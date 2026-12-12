import { assert } from './expected-v3.ts';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest, createServer } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/server.ts';

async function fixture(t: TestContext, env?: NodeJS.ProcessEnv) {
  const directory = await mkdtemp(join(tmpdir(), 'backlog-api-test-'));
  const dbPath = join(directory, 'test.sqlite');
  const modelPath = join(directory, 'model.json');
  let server = createApp({ dbPath, modelPath, webRoot: directory, env });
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
    directory,
    origin: () => base,
    async restart() { await close(); server = createApp({ dbPath, modelPath, webRoot: directory, env }); await start(); },
    async request(path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) {
      if (headers?.Host) {
        return new Promise<{ status: number; data: any; headers: unknown }>((resolve, reject) => {
          const request = httpRequest(base + path, {
            method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
          }, (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve({ status: response.statusCode!, data: JSON.parse(Buffer.concat(chunks).toString()), headers: response.headers }));
          });
          request.on('error', reject);
          request.end(body === undefined ? undefined : JSON.stringify(body));
        });
      }
      const response = await fetch(base + path, {
        method,
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = response.status === 204 ? undefined : await response.json();
      return { status: response.status, data, headers: response.headers };
    },
  };
}

test('empty database, project CRUD, defaults, task editing and individual deletion', async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.request('/api/projects')).data, { projects: [] });
  assert.deepEqual((await f.request('/api/tasks')).data, { tasks: [] });
  const created = await f.request('/api/projects', 'POST', { name: '  Personal  ' });
  assert.equal(created.status, 201);
  const project = created.data.project;
  assert.equal(project.name, 'Personal');
  assert.match(project.id, /^[a-f0-9-]{36}$/);
  assert.equal(new Date(project.createdAt).toISOString(), project.createdAt);
  assert.equal((await f.request(`/api/projects/${project.id}`, 'PATCH', { name: 'Weekend' })).data.project.name, 'Weekend');
  const result = await f.request('/api/tasks', 'POST', { projectId: project.id, title: '  Start tracker  ' });
  assert.equal(result.status, 201);
  const task = result.data.task;
  assert.deepEqual(task, {
    id: task.id, projectId: project.id, title: 'Start tracker', description: '', priority: 'medium',
    dueDate: null, dueTime: null, status: 'backlog', tagIds: [], blockedBy: [], todos: [], createdAt: task.createdAt, updatedAt: task.createdAt,
  });
  const second = (await f.request('/api/projects', 'POST', { name: 'Work' })).data.project;
  const changed = await f.request(`/api/tasks/${task.id}`, 'PATCH', {
    projectId: second.id, title: 'Finish tracker', description: 'All the details\nSecond line',
    priority: 'high', dueDate: '2028-02-29', status: 'in_progress',
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.task.createdAt, task.createdAt);
  assert.ok(changed.data.task.updatedAt >= task.updatedAt);
  assert.deepEqual((await f.request('/api/tasks')).data.tasks, [changed.data.task]);
  const done = await f.request(`/api/tasks/${task.id}`, 'PATCH', { status: 'done', priority: 'low', dueDate: null });
  assert.equal(done.data.task.status, 'done');
  assert.equal(done.data.task.priority, 'low');
  assert.equal(done.data.task.dueDate, null);
  assert.equal(done.data.task.description, changed.data.task.description);
  assert.equal((await f.request(`/api/tasks/${task.id}`, 'DELETE')).status, 204);
  assert.deepEqual((await f.request('/api/tasks')).data.tasks, []);
  assert.equal((await f.request(`/api/projects/${project.id}`, 'DELETE')).status, 204);
  assert.deepEqual((await f.request('/api/projects')).data.projects, [second]);
});

test('restart persists all task fields; project deletion cascades only associated tasks', async (t) => {
  const f = await fixture(t);
  const first = (await f.request('/api/projects', 'POST', { name: 'First' })).data.project;
  const second = (await f.request('/api/projects', 'POST', { name: 'Second' })).data.project;
  const tasks = [];
  for (const projectId of [first.id, first.id, second.id]) {
    const result = await f.request('/api/tasks', 'POST', {
      projectId, title: 'Persistent task', description: 'Keep me', priority: 'high', dueDate: '2026-12-31', dueTime: '23:59', status: 'done',
    });
    assert.equal(result.status, 201);
    tasks.push(result.data.task);
  }
  await f.restart();
  assert.deepEqual((await f.request('/api/projects')).data.projects.map((p: { id: string }) => p.id).sort(), [first.id, second.id].sort());
  assert.deepEqual((await f.request('/api/tasks')).data.tasks.sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)), tasks.sort((a, b) => a.id.localeCompare(b.id)));
  assert.equal((await f.request(`/api/projects/${first.id}`, 'DELETE')).status, 204);
  await f.restart();
  assert.deepEqual((await f.request('/api/projects')).data.projects, [second]);
  assert.deepEqual((await f.request('/api/tasks')).data.tasks, tasks.filter((task) => task.projectId === second.id));
  assert.equal((await f.request(`/api/projects/${first.id}`, 'DELETE')).status, 404);
  assert.equal((await f.request('/api/projects', 'POST', { name: 'Transaction still works' })).status, 201);
});

test('task to-do lists roundtrip, reorder, toggle and validate', async (t) => {
  const f = await fixture(t);
  const project = (await f.request('/api/projects', 'POST', { name: 'Errands' })).data.project;
  const first = { id: randomUUID(), text: '  Buy milk  ', done: false };
  const second = { id: randomUUID(), text: 'Walk the dog', done: true };
  const created = await f.request('/api/tasks', 'POST', { projectId: project.id, title: 'Weekend', todos: [first, second] });
  assert.equal(created.status, 201);
  assert.deepEqual(created.data.task.todos, [
    { id: first.id, text: 'Buy milk', done: false },
    { id: second.id, text: 'Walk the dog', done: true },
  ]);
  assert.deepEqual((await f.request('/api/tasks')).data.tasks[0].todos, created.data.task.todos);

  const toggled = await f.request(`/api/tasks/${created.data.task.id}`, 'PATCH', { todos: [{ ...first, text: 'Buy milk', done: true }, second] });
  assert.equal(toggled.status, 200);
  assert.deepEqual(toggled.data.task.todos.map((todo: { done: boolean }) => todo.done), [true, true]);

  const third = { id: randomUUID(), text: 'Third', done: false };
  const reordered = await f.request(`/api/tasks/${created.data.task.id}`, 'PATCH', { todos: [third, { ...first, text: 'Buy milk', done: false }] });
  assert.equal(reordered.status, 200);
  assert.deepEqual(reordered.data.task.todos.map((todo: { id: string }) => todo.id), [third.id, first.id]);

  const retitled = await f.request(`/api/tasks/${created.data.task.id}`, 'PATCH', { title: 'Renamed' });
  assert.deepEqual(retitled.data.task.todos, reordered.data.task.todos);

  await f.restart();
  assert.deepEqual((await f.request('/api/tasks')).data.tasks[0].todos, reordered.data.task.todos);

  const other = await f.request('/api/tasks', 'POST', {
    projectId: project.id, title: 'Other task', todos: [{ id: third.id, text: 'Shared id', done: false }],
  });
  assert.equal(other.status, 400);

  const cleared = await f.request(`/api/tasks/${created.data.task.id}`, 'PATCH', { todos: [] });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.data.task.todos, []);

  for (const body of [
    { todos: [first, first] },
    { todos: [{ id: randomUUID(), text: '   ', done: false }] },
    { todos: [{ id: randomUUID(), text: 'Valid', done: 'yes' }] },
    { todos: [{ id: randomUUID(), text: 'Valid', done: false, extra: true }] },
    { todos: 'not-a-list' },
    { todos: Array.from({ length: 101 }, () => ({ id: randomUUID(), text: 'Item', done: false })) },
  ]) {
    assert.equal((await f.request(`/api/tasks/${created.data.task.id}`, 'PATCH', body)).status, 400);
  }

  assert.equal((await f.request(`/api/tasks/${created.data.task.id}`, 'DELETE')).status, 204);
  const reused = await f.request('/api/tasks', 'POST', {
    projectId: project.id, title: 'Reused id', todos: [{ id: first.id, text: 'Fresh start', done: false }],
  });
  assert.equal(reused.status, 201);
  assert.deepEqual(reused.data.task.todos, [{ id: first.id, text: 'Fresh start', done: false }]);
});

test('blocked-by dependencies roundtrip and reject self, missing tasks, and cycles', async (t) => {
  const f = await fixture(t);
  const project = (await f.request('/api/projects', 'POST', { name: 'Dependencies' })).data.project;
  async function create(title: string) {
    const response = await f.request('/api/tasks', 'POST', { projectId: project.id, title });
    assert.equal(response.status, 201);
    return response.data.task;
  }
  const first = await create('First');
  const second = await create('Second');
  const third = await create('Third');
  assert.deepEqual(first.blockedBy, []);

  const secondBlocked = await f.request(`/api/tasks/${second.id}`, 'PATCH', { blockedBy: [first.id] });
  assert.equal(secondBlocked.status, 200);
  assert.deepEqual(secondBlocked.data.task.blockedBy, [first.id]);
  const thirdBlocked = await f.request(`/api/tasks/${third.id}`, 'PATCH', { blockedBy: [second.id] });
  assert.deepEqual(thirdBlocked.data.task.blockedBy, [second.id]);

  assert.equal((await f.request(`/api/tasks/${first.id}`, 'PATCH', { blockedBy: [first.id] })).status, 400);
  assert.equal((await f.request(`/api/tasks/${first.id}`, 'PATCH', { blockedBy: [randomUUID()] })).status, 400);
  assert.equal((await f.request(`/api/tasks/${first.id}`, 'PATCH', { blockedBy: [third.id] })).status, 400);

  const deduped = await f.request(`/api/tasks/${second.id}`, 'PATCH', { blockedBy: [first.id, first.id] });
  assert.deepEqual(deduped.data.task.blockedBy, [first.id]);
  const cleared = await f.request(`/api/tasks/${third.id}`, 'PATCH', { blockedBy: [] });
  assert.deepEqual(cleared.data.task.blockedBy, []);

  assert.equal((await f.request(`/api/tasks/${first.id}`, 'DELETE')).status, 204);
  const remaining = (await f.request('/api/tasks')).data.tasks as { id: string; blockedBy: string[] }[];
  assert.deepEqual(remaining.find(task => task.id === second.id)?.blockedBy, []);
});

test('status reports the SQLite store without a graph connection', async (t) => {
  const f = await fixture(t);
  const response = await f.request('/api/status');
  assert.equal(response.status, 200);
  assert.deepEqual(response.data, { ok: true, store: 'sqlite', graph: 'not-applicable', publicAccess: false, environment: 'prod' });
});

test('graph monitoring reports unavailable without the Neo4j store', async (t) => {
  const f = await fixture(t);
  const response = await f.request('/api/graph/monitor');
  assert.equal(response.status, 200);
  assert.deepEqual(response.data, { available: false, connected: false });
});

test('invalid project input and invalid IDs return errors without changing stored data', async (t) => {
  const f = await fixture(t);
  const project = (await f.request('/api/projects', 'POST', { name: 'Original' })).data.project;
  for (const body of [null, [], {}, { name: '' }, { name: '  ' }, { name: 4 }, { name: true }, { name: 'a'.repeat(101) }, { name: 'Valid', extra: 1 }]) {
    for (const [path, method] of [['/api/projects', 'POST'], [`/api/projects/${project.id}`, 'PATCH']]) {
      const result = await f.request(path!, method!, body);
      assert.equal(result.status, 400, JSON.stringify(body));
      assert.equal(typeof result.data.error, 'string');
    }
  }
  for (const collection of ['projects', 'tasks']) {
    for (const method of ['PATCH', 'DELETE']) {
      assert.equal((await f.request(`/api/${collection}/not-an-id`, method, method === 'PATCH' ? {} : undefined)).status, 400);
      assert.equal((await f.request(`/api/${collection}/${randomUUID()}`, method, method === 'PATCH' ? (collection === 'projects' ? { name: 'Valid' } : { title: 'Valid' }) : undefined)).status, 404);
    }
  }
  assert.deepEqual((await f.request('/api/projects')).data.projects, [project]);
  assert.deepEqual((await f.request('/api/tasks')).data.tasks, []);
});

test('invalid task fields, impossible dates and missing projects leave existing task unchanged', async (t) => {
  const f = await fixture(t);
  const project = (await f.request('/api/projects', 'POST', { name: 'Validation' })).data.project;
  const valid = { projectId: project.id, title: 'Original' };
  const task = (await f.request('/api/tasks', 'POST', valid)).data.task;
  const invalid = [
    { projectId: randomUUID() }, { projectId: 'bad' }, { projectId: null }, { projectId: 123 },
    { title: '' }, { title: '   ' }, { title: false }, { title: null }, { title: 'x'.repeat(201) },
    { description: 1 }, { description: null }, { description: 'x'.repeat(5001) },
    { priority: 'urgent' }, { priority: null }, { priority: 1 },
    { status: 'finished' }, { status: null }, { status: false },
    { dueDate: '2026-02-29' }, { dueDate: '2024-02-30' }, { dueDate: '2026-04-31' },
    { dueDate: '2026-13-01' }, { dueDate: '2026-00-10' }, { dueDate: '0000-01-01' },
    { dueDate: '2026-1-01' }, { dueDate: '2026-01-01T00:00:00Z' }, { dueDate: '' }, { dueDate: 20260101 },
    { extra: 'unknown' },
  ];
  for (const input of invalid) {
    assert.equal((await f.request('/api/tasks', 'POST', { ...valid, ...input })).status, 400, JSON.stringify(input));
    const patched = await f.request(`/api/tasks/${task.id}`, 'PATCH', { title: 'Would change', ...input });
    assert.equal(patched.status, 400, JSON.stringify(input));
    assert.equal(typeof patched.data.error, 'string');
    assert.deepEqual((await f.request('/api/tasks')).data.tasks, [task]);
  }
  for (const input of [null, [], {}, { title: 'Missing project' }, { projectId: project.id }]) {
    assert.equal((await f.request('/api/tasks', 'POST', input)).status, 400);
  }
  assert.equal((await f.request(`/api/tasks/${task.id}`, 'PATCH', {})).status, 400);
});

test('local task times require a date and support setting, preserving and clearing independently', async (t) => {
  const f = await fixture(t);
  const { project } = (await f.request('/api/projects', 'POST', { name: 'Schedule' })).data;
  const input = { projectId: project.id, title: 'Timed task' };
  const dueDate = '2026-09-01';
  for (const dueTime of ['', '0:00', '24:00', '12:60', '01:00:00', '01:00Z', '01:00+02:00', '01:00\n', '０１:００', 1230, false]) {
    assert.equal((await f.request('/api/tasks', 'POST', { ...input, dueDate, dueTime })).status, 400, JSON.stringify(dueTime));
  }
  assert.equal((await f.request('/api/tasks', 'POST', { ...input, dueTime: '00:00' })).status, 400);
  assert.deepEqual((await f.request('/api/tasks')).data.tasks, []);

  const created = await f.request('/api/tasks', 'POST', { ...input, dueDate, dueTime: '00:00' });
  assert.equal(created.status, 201);
  const { task } = created.data;
  assert.equal(task.dueTime, '00:00');
  const path = `/api/tasks/${task.id}`;
  async function patch(body: unknown, date: string | null, time: string | null) {
    const response = await f.request(path, 'PATCH', body);
    assert.equal(response.status, 200);
    assert.equal(response.data.task.dueDate, date);
    assert.equal(response.data.task.dueTime, time);
    return response.data.task;
  }
  await patch({ status: 'in_progress' }, dueDate, '00:00');
  await patch({ dueDate: '2026-09-02' }, '2026-09-02', '00:00');
  const timed = await patch({ dueTime: '23:59' }, '2026-09-02', '23:59');
  for (const fields of [{ dueDate: null, dueTime: '08:00' }, { dueTime: '24:01' }]) {
    assert.equal((await f.request(path, 'PATCH', { title: 'Must not change', ...fields })).status, 400);
    assert.deepEqual((await f.request('/api/tasks')).data.tasks, [timed]);
  }
  await patch({ dueTime: null }, '2026-09-02', null);
  await patch({ dueTime: '05:30' }, '2026-09-02', '05:30');
  const cleared = await patch({ dueDate: null }, null, null);
  assert.equal((await f.request(path, 'PATCH', { dueTime: '05:30' })).status, 400);
  assert.deepEqual((await f.request('/api/tasks')).data.tasks, [cleared]);
  await patch({ dueDate, dueTime: '12:00' }, dueDate, '12:00');
});

test('length boundaries, calendar dates and SQL-like strings roundtrip safely', async (t) => {
  const f = await fixture(t);
  const project = (await f.request('/api/projects', 'POST', { name: 'x'.repeat(100) })).data.project;
  assert.equal(project.name.length, 100);
  const task = (await f.request('/api/tasks', 'POST', {
    projectId: project.id, title: 'x'.repeat(200), description: 'x'.repeat(5000), dueDate: '2000-02-29',
  })).data.task;
  assert.equal(task.title.length, 200);
  assert.equal(task.description.length, 5000);
  const title = "Robert'); DROP TABLE tasks; --";
  assert.equal((await f.request(`/api/tasks/${task.id}`, 'PATCH', { title })).data.task.title, title);
  assert.equal((await f.request('/api/tasks')).data.tasks.length, 1);
  for (const dueDate of ['0001-01-01', '9999-12-31', '2026-02-28']) {
    assert.equal((await f.request(`/api/tasks/${task.id}`, 'PATCH', { dueDate })).data.task.dueDate, dueDate);
  }
});

test('same-origin protections reject foreign origins, fetch metadata and nonlocal hosts', async (t) => {
  const f = await fixture(t);
  for (const headers of [
    { Origin: 'https://example.com' },
    { Origin: 'null' },
    { Origin: 'http://127.0.0.1:9999' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { Host: 'attacker.example' },
  ]) {
    const result = await f.request('/api/projects', 'POST', { name: 'Rejected' }, headers);
    assert.equal(result.status, 403, JSON.stringify(headers));
    assert.equal(typeof result.data.error, 'string');
  }
  assert.deepEqual((await f.request('/api/projects')).data.projects, []);
  assert.equal((await f.request('/api/projects', 'GET', undefined, { Host: 'attacker.example' })).status, 403);
  assert.equal((await f.request('/api/projects', 'POST', { name: 'Same origin' }, { Origin: f.origin() })).status, 201);
  assert.equal((await f.request('/api/projects', 'POST', { name: 'Proxy origin' }, { Host: '127.0.0.1:5173', Origin: 'http://127.0.0.1:5173' })).status, 201);
});

test('malformed JSON, types, oversized bodies and unknown endpoints produce JSON errors', async (t) => {
  const f = await fixture(t);
  for (const [content, contentType] of [
    ['{broken', 'application/json'], ['{"name":"Bad type"}', 'text/plain'],
    [JSON.stringify({ name: 'x'.repeat(40000) }), 'application/json'],
  ]) {
    const response = await fetch(f.origin() + '/api/projects', { method: 'POST', headers: { 'Content-Type': contentType! }, body: content });
    assert.equal(response.status, 400);
    assert.equal(typeof (await response.json()).error, 'string');
  }
  assert.equal((await f.request('/api/unknown')).status, 404);
  assert.equal((await f.request('/api/projects', 'PUT', { name: 'No route' })).status, 404);
  assert.deepEqual((await f.request('/api/projects')).data.projects, []);
});

test('built frontend static serving and API coexist on the local server', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, 'index.html'), '<!doctype html><title>Backlog</title>');
  await writeFile(join(f.directory, 'app.js'), 'console.log("Backlog");');
  for (const [path, type] of [['/', 'text/html'], ['/app.js', 'text/javascript']]) {
    const response = await fetch(f.origin() + path);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type')?.startsWith(type!));
    assert.ok((await response.text()).includes('Backlog'));
  }
  assert.equal((await fetch(f.origin(), { method: 'HEAD' })).status, 200);
  assert.equal((await f.request('/missing.js')).status, 404);
  assert.equal((await f.request('/%2e%2e%2foutside.txt')).status, 404);
  assert.equal((await f.request('/api/projects')).status, 200);
});

for (const host of [undefined, '0.0.0.0']) test(`standalone Node entrypoint (${host ?? 'default loopback'}) persists and retains request guards`, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'backlog-process-test-'));
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  let child: ChildProcess | undefined;
  let output = '';
  const entry = fileURLToPath(new URL('../src/server.ts', import.meta.url));
  async function start() {
    output = '';
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), BACKLOG_DB_PATH: join(directory, 'isolated.sqlite'), BACKLOG_MODEL_PATH: join(directory, 'isolated.model.json') };
    delete env.BACKLOG_HOST;
    if (host) env.BACKLOG_HOST = host;
    child = spawn(process.execPath, [entry], {
      cwd: directory,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const running = child;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Server startup timed out: ${output}`)), 10000);
      running.once('error', (error) => { clearTimeout(timeout); reject(error); });
      running.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`Server exited ${code}: ${output}`)); });
      running.stderr!.on('data', (chunk) => { output += chunk; });
      running.stdout!.on('data', (chunk) => {
        output += chunk;
        if (output.includes('The Forge listening')) { clearTimeout(timeout); resolve(); }
      });
    });
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  t.after(async () => { await stop(); await rm(directory, { recursive: true, force: true }); });
  await start();
  assert.ok(output.includes(`http://${host ?? '127.0.0.1'}:${port}`), output);
  const base = `http://127.0.0.1:${port}`;
  const response = await fetch(base + '/api/projects', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ name: 'Restart proof' }),
  });
  assert.equal(response.status, 201);
  const { project } = await response.json();
  assert.deepEqual(await (await fetch(base + '/api/model')).json(), { model: { schemaVersion: 2, revision: 0, nodes: [], relationships: [] } });
  const savedModel = { schemaVersion: 1, nodes: [{ id: 'node-1', name: 'Standalone', x: 60, y: 60 }],
    relationships: [{ id: 'relationship-1', name: 'KNOWS', source: 'node-1', target: 'node-1' }] };
  const saved = await fetch(base + '/api/model', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ expectedRevision: 0, model: savedModel }),
  });
  assert.equal(saved.status, 200);
  const normalizedModel = {
    ...savedModel, schemaVersion: 2, revision: 1,
    nodes: savedModel.nodes.map(node => ({ ...node, kind: 'definition', classification: 'Transactional', draft: false, properties: [] })),
    relationships: savedModel.relationships.map(edge => ({ ...edge, sourceCardinality: '0..*', targetCardinality: '0..*' })),
  };
  assert.deepEqual(await saved.json(), { model: normalizedModel });
  await stop();
  await start();
  assert.deepEqual(await (await fetch(base + '/api/model')).json(), { model: normalizedModel });
  assert.deepEqual(await (await fetch(base + '/api/projects')).json(), { projects: [project] });
  assert.equal((await fetch(base + `/api/projects/${project.id}`, {
    method: 'DELETE', headers: { Origin: 'https://example.com' },
  })).status, 403);
  const invalidHostStatus = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(base + '/api/projects', { headers: { Host: 'attacker.example' } }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode!));
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(invalidHostStatus, 403);
  assert.deepEqual(await (await fetch(base + '/api/projects')).json(), { projects: [project] });
});

test('public origin allows the Cloudflare host, reports public access and does not block codespaces', async (t) => {
  const f = await fixture(t, { PUBLIC_ORIGIN: 'https://forge.example.com' });
  const publicHeaders = { Host: 'forge.example.com', 'X-Forwarded-Proto': 'https' };

  const status = await f.request('/api/status', 'GET', undefined, publicHeaders);
  assert.equal(status.status, 200);
  assert.equal(status.data.publicAccess, true);

  const codespaces = await f.request('/api/codespaces', 'GET', undefined, publicHeaders);
  assert.equal(codespaces.status, 503);

  const created = await f.request('/api/projects', 'POST', { name: 'Public' }, { ...publicHeaders, Origin: 'https://forge.example.com' });
  assert.equal(created.status, 201);

  const rejected = await f.request('/api/projects', 'POST', { name: 'Evil' }, { ...publicHeaders, Origin: 'https://evil.example.com' });
  assert.equal(rejected.status, 403);

  const local = await f.request('/api/status');
  assert.equal(local.data.publicAccess, false);
});

test('dev port origin allows the public site host for API reads and mutations', async (t) => {
  const f = await fixture(t, {
    PUBLIC_ORIGINS: 'https://dev.thelucelab.com,http://dev.thelucelab.com:3101',
    PUBLIC_SITE_HOSTS: 'dev.thelucelab.com',
  });
  const headers = { Host: 'dev.thelucelab.com:3101' };

  const status = await f.request('/api/auth/status', 'GET', undefined, headers);
  assert.equal(status.status, 200);

  const login = await f.request('/api/auth/login', 'POST', { username: 'owner', password: 'owner-password-1' }, {
    ...headers,
    Origin: 'http://dev.thelucelab.com:3101',
  });
  assert.notEqual(login.status, 403);

  const wrongOrigin = await f.request('/api/auth/login', 'POST', { username: 'owner', password: 'owner-password-1' }, {
    ...headers,
    Origin: 'https://evil.example.com',
  });
  assert.equal(wrongOrigin.status, 403);
});

test('dev port host without the port origin is rejected with 403', async (t) => {
  const f = await fixture(t, {
    PUBLIC_ORIGINS: 'https://dev.thelucelab.com',
    PUBLIC_SITE_HOSTS: 'dev.thelucelab.com',
  });
  const headers = { Host: 'dev.thelucelab.com:3101' };

  assert.equal((await f.request('/api/auth/status', 'GET', undefined, headers)).status, 403);
  assert.equal((await f.request('/api/auth/login', 'POST', { username: 'owner', password: 'owner-password-1' }, {
    ...headers,
    Origin: 'http://dev.thelucelab.com:3101',
  })).status, 403);
});

test('live event stream sends ready and broadcasts backlog changes', async (t) => {
  const f = await fixture(t);
  async function within<T>(promise: Promise<T>, message: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 5000); })]);
    } finally { if (timer) clearTimeout(timer); }
  }
  let resolveReady!: () => void;
  let resolveChange!: (value: { domains?: string[] }) => void;
  const ready = new Promise<void>(resolve => { resolveReady = resolve; });
  const change = new Promise<{ domains?: string[] }>(resolve => { resolveChange = resolve; });
  const live = httpRequest(f.origin() + '/api/events', { headers: { Accept: 'text/event-stream' } }, (response) => {
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers['content-type']), /text\/event-stream/);
    response.setEncoding('utf8');
    let buffer = '';
    response.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.includes('event: ready')) resolveReady();
      const match = /event: change\ndata: (.+)\n\n/.exec(buffer);
      if (match) resolveChange(JSON.parse(match[1]));
    });
  });
  live.on('error', () => {});
  live.end();
  t.after(() => live.destroy());
  await within(ready, 'Timed out waiting for the ready event.');
  const created = await f.request('/api/projects', 'POST', { name: 'Live project' });
  assert.equal(created.status, 201);
  const event = await within(change, 'Timed out waiting for the change event.');
  assert.ok(event.domains?.includes('backlog'));
  live.destroy();
});
