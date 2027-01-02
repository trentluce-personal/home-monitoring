import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.ts';
import { jobInput } from '../src/jobs.ts';

const id = '11111111-1111-4111-8111-111111111111';
const hostJob = {
  id, taskId: 't1', slug: 'fix', title: 'Fix', repos: [{ fullName: 'o/demo' }], status: 'waiting', waitingOn: null,
  note: 'Queued.', createdAt: '2027-01-02T00:00:00Z', statusSince: '2027-01-02T00:00:00Z',
  prompt: 'private prompt', root: '/srv/agents/tasks/t1-fix', sessionId: 'ses_1',
};

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function fixture(t: TestContext, env: Record<string, string>, hostEnabled = true) {
  const calls: Array<{ method: string; path: string; authorization?: string; body: string }> = [];
  const host = createServer(async (request: IncomingMessage, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    calls.push({ method: request.method!, path: request.url!, authorization: request.headers.authorization, body });
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (!hostEnabled) return send(404, { error: 'Not found.' });
    if (request.url === '/jobs' && request.method === 'GET') return send(200, { jobs: [hostJob] });
    return send(request.url === '/jobs' ? 201 : 200, { job: hostJob });
  });
  const hostUrl = await listen(host);
  const directory = await mkdtemp(join(tmpdir(), 'jobs-api-'));
  const app = createApp({
    dbPath: join(directory, 'db.sqlite'),
    env: { AGENT_HOST_URL: hostUrl, AGENT_HOST_TOKEN: 'host-token', ...env },
  });
  const url = await listen(app);
  t.after(async () => {
    app.closeAllConnections();
    app.close();
    host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  });
  const call = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() as any };
  };
  return { call, calls };
}

test('job routes are absent and unadvertised unless enabled', async t => {
  const { call, calls } = await fixture(t, {});
  assert.equal((await call('/api/jobs')).status, 404);
  assert.equal((await call(`/api/jobs/${id}/cancel`, undefined, 'POST')).status, 404);
  assert.equal('centralJobs' in (await call('/api/status')).body, false);
  assert.equal(calls.length, 0);
});

test('lists, creates and cancels through the agent host without exposing host details', async t => {
  const { call, calls } = await fixture(t, { AGENT_CENTRAL_JOBS: '1' });
  assert.equal((await call('/api/status')).body.centralJobs, true);
  const list = await call('/api/jobs');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.jobs[0].repos, ['o/demo']);
  assert.equal(list.body.jobs[0].branch, 'agent/t1/fix');
  for (const key of ['prompt', 'root', 'sessionId']) assert.equal(key in list.body.jobs[0], false);
  assert.equal((await call('/api/jobs', { title: 'Fix it!', prompt: 'do it', repos: ['o/demo'] })).status, 201);
  assert.equal((await call(`/api/jobs/${id}/cancel`, undefined, 'POST')).status, 200);
  assert.deepEqual(calls.map(item => `${item.method} ${item.path}`), ['GET /jobs', 'POST /jobs', `POST /jobs/${id}/cancel`]);
  assert.ok(calls.every(item => item.authorization === 'Bearer host-token'));
  assert.equal(JSON.parse(calls[1]!.body).slug, 'fix-it');
  assert.equal((await call('/api/jobs', { title: 'x', prompt: 'y', repos: ['nope'] })).status, 400);
  assert.equal(calls.length, 3);
});

test('answers a job and marks it done through the agent host', async t => {
  const { call, calls } = await fixture(t, { AGENT_CENTRAL_JOBS: '1' });
  assert.equal((await call(`/api/jobs/${id}/answer`, { text: ' blue ' })).status, 200);
  assert.equal((await call(`/api/jobs/${id}/done`, undefined, 'POST')).status, 200);
  assert.equal((await call(`/api/jobs/${id}/answer`, { text: '  ' })).status, 400);
  assert.deepEqual(calls.map(item => [item.path, item.body]), [
    [`/jobs/${id}/answer`, '{"text":"blue"}'],
    [`/jobs/${id}/done`, ''],
  ]);
});

test('says so when the agent host has jobs switched off', async t => {
  const { call } = await fixture(t, { AGENT_CENTRAL_JOBS: '1' }, false);
  const result = await call('/api/jobs');
  assert.equal(result.status, 503);
  assert.match(result.body.error, /not enabled/);
});

test('job input is bounded and gets a task id and slug', () => {
  const made = jobInput({ title: '!!!', prompt: 'p', repos: ['o/r'] });
  assert.equal(made.slug, 'job');
  assert.match(made.taskId, /^[0-9a-f-]{36}$/);
  assert.throws(() => jobInput({ title: 't', prompt: 'p', repos: [] }), /repositories/);
  assert.throws(() => jobInput({ title: 't', prompt: 'p', repos: ['o/r'], taskId: '../x' }), /task ID/);
});
