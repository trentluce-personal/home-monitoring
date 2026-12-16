import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedgerApi } from '../src/ledger.ts';

function fakeApi() {
  const calls: Array<{ method: string; path: string; payload?: unknown }> = [];
  const deps = {
    readJson: async (path: string) => {
      calls.push({ method: 'GET', path });
      return { path };
    },
    writeJson: async (method: 'POST' | 'PATCH', path: string, payload: unknown) => {
      calls.push({ method, path, payload });
      return { method, path, payload };
    },
  };
  return { api: createLedgerApi(deps), calls };
}

test('lists sessions with only defined filters', async () => {
  const { api, calls } = fakeApi();
  await api.listSessions({ status: 'active', repo: 'trentluce-personal/home-monitoring', limit: 10 });
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(
    calls[0]?.path,
    '/api/agent/ledger/sessions?status=active&repo=trentluce-personal%2Fhome-monitoring&limit=10',
  );
  await api.listSessions({ status: undefined, repo: undefined });
  assert.equal(calls[1]?.path, '/api/agent/ledger/sessions');
});

test('gets sessions and tasks with encoded ids', async () => {
  const { api, calls } = fakeApi();
  await api.getSession('session one');
  await api.getTask('task/one');
  assert.equal(calls[0]?.path, '/api/agent/ledger/sessions/session%20one');
  assert.equal(calls[1]?.path, '/api/agent/ledger/tasks/task%2Fone');
});

test('writes sessions and tasks', async () => {
  const { api, calls } = fakeApi();
  const session = { id: 's1', title: 'Ledger work', status: 'active' };
  const task = { sessionId: 's1', title: 'Add ledger', summary: 'Implemented the ledger.', status: 'active' };
  await api.writeSession(session);
  await api.writeTask(task);
  assert.deepEqual(calls[0], { method: 'POST', path: '/api/agent/ledger/sessions', payload: session });
  assert.deepEqual(calls[1], { method: 'POST', path: '/api/agent/ledger/tasks', payload: task });
});

test('updates a task and writes a concise summary', async () => {
  const { api, calls } = fakeApi();
  await api.updateTask('task-1', { status: 'blocked', blockers: ['Waiting on review'] });
  await api.updateSummary('task-1', 'Merged and verified in dev.', { status: 'completed' });
  assert.deepEqual(calls[0], {
    method: 'PATCH',
    path: '/api/agent/ledger/tasks/task-1',
    payload: { status: 'blocked', blockers: ['Waiting on review'] },
  });
  assert.deepEqual(calls[1], {
    method: 'PATCH',
    path: '/api/agent/ledger/tasks/task-1/summary',
    payload: { summary: 'Merged and verified in dev.', status: 'completed' },
  });
});

test('lists tasks with task filters', async () => {
  const { api, calls } = fakeApi();
  await api.listTasks({ status: 'active', backlogTaskId: '3a0d48b8-0c69-4111-9fab-223810caf144', limit: 5 });
  assert.equal(
    calls[0]?.path,
    '/api/agent/ledger/tasks?status=active&backlogTaskId=3a0d48b8-0c69-4111-9fab-223810caf144&limit=5',
  );
});
