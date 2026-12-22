import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigWatcher } from '../src/config-watcher.ts';
import { HttpError } from '../src/http.ts';
import type { WorkspaceService, WorkspaceView } from '../src/workspaces.ts';

function view(id: string, status: 'running' | 'stopped' = 'running', port = 4100): WorkspaceView {
  return {
    id,
    name: id,
    containerName: `forge-agent-${id}`,
    status,
    folder: `/workspace/${id}`,
    repos: [],
    harnessRepoFullName: null,
    harnessRepoBranch: null,
    repoFullName: null,
    repoBranch: null,
    taskId: null,
    taskSlug: null,
    opencodePort: status === 'running' ? port : 0,
    previewPort: status === 'running' ? 5000 : 0,
  };
}

class FakeService {
  workspaces: WorkspaceView[] = [];
  passwords = new Map<string, string>();
  restarts: string[] = [];
  restartAttempts = 0;
  restartError: Error | undefined;

  async list(): Promise<WorkspaceView[]> {
    return this.workspaces;
  }

  async get(id: string): Promise<WorkspaceView> {
    const found = this.workspaces.find(workspace => workspace.id === id);
    if (!found) throw new HttpError(404, 'Workspace not found.');
    return found;
  }

  async create(): Promise<WorkspaceView> {
    throw new Error('not implemented');
  }

  async start(): Promise<WorkspaceView> {
    throw new Error('not implemented');
  }

  async stop(): Promise<WorkspaceView> {
    throw new Error('not implemented');
  }

  async restart(id: string): Promise<WorkspaceView> {
    this.restartAttempts += 1;
    if (this.restartError) throw this.restartError;
    const found = await this.get(id);
    this.restarts.push(id);
    return found;
  }

  async remove(): Promise<void> {}

  async resolve(id: string): Promise<{ view: WorkspaceView; password: string }> {
    const found = await this.get(id);
    if (found.status !== 'running') throw new HttpError(409, 'Workspace is not running.');
    return { view: found, password: this.passwords.get(id) ?? 'pw' };
  }

  async cleanupStale(): Promise<void> {}
}

type Handler = (url: URL, init?: RequestInit) => Response | null | Promise<Response | null>;

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function fakeFetch(handler: Handler) {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url: url.toString(), authorization: headers.get('authorization') });
    return handler(url, init);
  }) as typeof fetch;
  return { impl, calls };
}

function idleFetch(handler?: Handler) {
  return fakeFetch(async (url, init) => {
    if (handler) {
      const response = await handler(url, init);
      if (response) return response;
    }
    if (url.pathname === '/session/status') return jsonResponse({});
    if (url.pathname === '/question') return jsonResponse([]);
    return jsonResponse({}, 404);
  });
}

function publishEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event: 'publish',
    version: 'v2',
    previous: 'v1',
    changedPaths: ['AGENTS.md'],
    classes: { hot: [], warm: ['AGENTS.md'], cold: [] },
    hot: false,
    restartRequired: true,
    ...overrides,
  };
}

async function appendEvents(root: string, ...events: Array<Record<string, unknown>>): Promise<void> {
  const lines = events.map(event => JSON.stringify(event)).join('\n') + '\n';
  await appendFile(join(root, 'config-events.jsonl'), lines, 'utf8');
}

async function tempRoot(t: { after(fn: () => unknown): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'config-watcher-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function makeWatcher(
  root: string,
  service: FakeService,
  fetchImpl: typeof fetch,
  options: {
    now?: () => number;
    retryDelayMs?: number;
    pollIntervalMs?: number;
    log?: (message: string) => void;
  } = {},
): ConfigWatcher {
  return new ConfigWatcher({
    globalConfigRoot: root,
    service: service as unknown as WorkspaceService,
    fetch: fetchImpl,
    now: options.now ?? (() => 1_000),
    retryDelayMs: options.retryDelayMs ?? 10_000,
    pollIntervalMs: options.pollIntervalMs ?? 60_000,
    log: options.log ?? (() => {}),
  });
}

test('ignores existing events present when the watcher starts', async (t) => {
  const root = await tempRoot(t);
  const service = new FakeService();
  service.workspaces = [view('ws1')];
  await appendEvents(root, publishEvent());
  const { impl, calls } = idleFetch();
  const watcher = makeWatcher(root, service, impl);

  await watcher.poll();
  assert.deepEqual(service.restarts, []);
  assert.equal(calls.length, 0);

  await appendEvents(root, publishEvent({ version: 'v3' }));
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1']);
});

test('does not restart for hot-only, unchanged, or non-restart events', async (t) => {
  const root = await tempRoot(t);
  const service = new FakeService();
  service.workspaces = [view('ws1')];
  const { impl, calls } = idleFetch();
  const watcher = makeWatcher(root, service, impl);

  await appendEvents(
    root,
    publishEvent({ version: 'v-hot', hot: true, restartRequired: false }),
    publishEvent({ version: 'v-unchanged', event: 'unchanged', hot: false, restartRequired: false }),
    publishEvent({ version: 'v-rejected', event: 'rejected', hot: false, restartRequired: false }),
  );
  await watcher.poll();
  assert.deepEqual(service.restarts, []);
  assert.equal(calls.length, 0);
});

test('restarts idle running workspaces on warm and cold publishes only', async (t) => {
  const root = await tempRoot(t);
  const service = new FakeService();
  service.workspaces = [view('ws1', 'running', 4101), view('ws2', 'stopped', 4102)];
  service.passwords.set('ws1', 'secret-password');
  const { impl, calls } = idleFetch();
  const watcher = makeWatcher(root, service, impl);

  await appendEvents(root, publishEvent({ version: 'warm-v2', classes: { hot: [], warm: ['AGENTS.md'], cold: [] } }));
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url, 'http://127.0.0.1:4101/session/status?directory=%2Fworkspace%2Fws1');
  assert.equal(calls[1]!.url, 'http://127.0.0.1:4101/question?directory=%2Fworkspace%2Fws1');
  const expectedAuth = `Basic ${Buffer.from('opencode:secret-password').toString('base64')}`;
  assert.ok(calls.every(call => call.authorization === expectedAuth));

  await appendEvents(root, publishEvent({ version: 'cold-v3', classes: { hot: [], warm: [], cold: ['plugin/p.ts'] } }));
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1', 'ws1']);

  service.workspaces.push(view('ws3', 'running', 4103));
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1', 'ws1']);
});

test('defers busy or retrying sessions and retries after the retry delay', async (t) => {
  const root = await tempRoot(t);
  const service = new FakeService();
  service.workspaces = [view('ws1', 'running', 4200)];
  let now = 1_000;
  let statusType = 'busy';
  const { impl, calls } = idleFetch(url => {
    if (url.pathname === '/session/status') return jsonResponse({ s1: { type: statusType } });
    return null;
  });
  const watcher = makeWatcher(root, service, impl, { now: () => now, retryDelayMs: 10_000 });

  await appendEvents(root, publishEvent({ version: 'busy-v2' }));
  await watcher.poll();
  assert.deepEqual(service.restarts, []);
  assert.equal(calls.length, 1);

  now += 5_000;
  await watcher.poll();
  assert.deepEqual(service.restarts, []);
  assert.equal(calls.length, 
1);

  now += 5_000;
  statusType = 'retry';
  await watcher.poll();
  assert.deepEqual(service.restarts, []);
  assert.equal(calls.length, 2);

  now += 10_000;
  statusType = 'idle';
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1']);
});

test('defers while questions are pending and when the idle check fails', async (t) => {
  const root = await tempRoot(t);
  const service = new FakeService();
  service.workspaces = [view('ws1', 'running', 4300)];
  let now = 1_000;
  let questionPending = true;
  let failStatus = false;
  const { impl } = idleFetch(url => {
    if (url.pathname === '/session/status') {
      if (failStatus) throw new Error('connection refused');
      return jsonResponse({ s1: { type: 'idle' } });
    }
    if (url.pathname === '/question') {
      return jsonResponse(questionPending ? [{ id: 'q1' }] : []);
    }
    return null;
  });
  const watcher = makeWatcher(root, service, impl, { now: () => now, retryDelayMs: 10_000 });

  await appendEvents(root, publishEvent({ version: 'question-v2' }));
  await watcher.poll();
  assert.deepEqual(service.restarts, []);

  now += 10_000;
  failStatus = true;
  await watcher.poll();
  assert.deepEqual(service.restarts, []);

  now += 10_000;
  failStatus = false;
  questionPending = false;
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1']);
});

test('restarts running workspaces on rollback events that require restart', async (t) => {
  const root = await tempRoot(t);
  const service = new FakeService();
  service.workspaces = [view('ws1', 'running', 4400)];
  const { impl } = idleFetch();
  const watcher = makeWatcher(root, service, impl);

  await appendEvents(root, publishEvent({ event: 'rollback', version: 'v1', restartRequired: false }));
  await watcher.poll();
  assert.deepEqual(service.restarts, []);

  await appendEvents(root, publishEvent({ event: 'rollback', version: 'v1', restartRequired: true }));
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1']);
});

test('retries a failed restart on a later poll and never logs secrets', async (t) => {
  const root = await tempRoot(t);
  const service = new FakeService();
  service.workspaces = [view('ws1', 'running', 4500)];
  service.passwords.set('ws1', 'super-secret-password');
  service.restartError = new Error('docker failed with super-secret-password');
  let now = 1_000;
  const logs: string[] = [];
  const { impl } = idleFetch();
  const watcher = makeWatcher(root, service, impl, {
    now: () => now,
    retryDelayMs: 10_000,
    log: message => logs.push(message),
  });

  await appendEvents(root, publishEvent({ version: 'retry-v2' }));
  await watcher.poll();
  assert.deepEqual(service.restarts, []);
  assert.equal(service.restartAttempts, 1);

  now += 10_000;
  service.restartError = undefined;
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1']);
  assert.equal(service.restartAttempts, 2);
  assert.ok(logs.some(line => line.includes('status=restart-failed')));
  assert.ok(logs.some(line => line.includes('status=restarted')));
  assert.ok(logs.every(line => !line.includes('super-secret-password')));
});

test('handles missing, truncated, and malformed event logs safely', async (t) => {
  const root = await tempRoot(t);
  const service = new FakeService();
  service.workspaces = [view('ws1', 'running', 4600)];
  const { impl } = idleFetch();
  const watcher = makeWatcher(root, service, impl);

  await watcher.poll();
  assert.deepEqual(service.restarts, []);

  await writeFile(join(root, 'config-events.jsonl'), 'not json\n', 'utf8');
  await watcher.poll();
  assert.deepEqual(service.restarts, []);

  await appendEvents(root, publishEvent({ version: 'after-malformed' }));
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1']);

  await writeFile(
    join(root, 'config-events.jsonl'),
    `${JSON.stringify(publishEvent({ version: 'truncated' }))}\n`,
    'utf8',
  );
  await watcher.poll();
  assert.deepEqual(service.restarts, ['ws1', 'ws1']);
});

test('avoids overlapping polls', async (t) => {
  const root = await tempRoot(t);
  const service = new FakeService();
  service.workspaces = [view('ws1', 'running', 4700)];
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let statusCalls = 0;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/session/status') {
      statusCalls += 1;
      await gate;
      return jsonResponse({ s1: { type: 'idle' } });
    }
    return jsonResponse([]);
  }) as typeof fetch;
  const watcher = makeWatcher(root, service, fetchImpl);

  await appendEvents(root, publishEvent({ version: 'overlap' }));
  const first = watcher.poll();
  const second = watcher.poll();
  await new Promise(resolve => setTimeout(resolve, 5));
  release?.();
  await Promise.all([first, second]);
  assert.equal(statusCalls, 1);
  assert.deepEqual(service.restarts, ['ws1']);
});
