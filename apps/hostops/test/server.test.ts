import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { loadConfig } from '../src/config.ts';
import { createHostopsServer } from '../src/server.ts';
import type { HostopsService } from '../src/runner.ts';

const auth = { authorization: 'Bearer test-token' };

function listen(server: Server): Promise<number> {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: Server): void {
  server.closeAllConnections();
  server.close();
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function service(overrides: Partial<HostopsService> = {}): HostopsService {
  return {
    inventory: async () => ({
      hosts: [{
        host: 'app-host',
        units: [{
          unit: 'forge.service',
          description: 'Forge',
          activeState: 'active',
          subState: 'running',
          restartAllowed: false,
        }],
      }],
    }),
    status: async (host, unit) => ({
      host,
      unit,
      status: { Id: unit, ActiveState: 'active', SubState: 'running' },
    }),
    logs: async (host, unit, lines, since) => ({
      host,
      unit,
      lines,
      since,
      text: 'hello\n',
      bytes: 6,
      truncated: false,
    }),
    restart: async (host, unit) => ({
      host,
      unit,
      restarted: true,
      status: { Id: unit, ActiveState: 'active' },
    }),
    ...overrides,
  };
}

async function setup(overrides: Partial<HostopsService> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hostops-server-'));
  const config = loadConfig({
    HOSTOPS_SERVICE_TOKEN: 'test-token',
    HOSTOPS_WORK_ROOT: join(root, 'hostops'),
  });
  const { server } = createHostopsServer(config, { service: service(overrides) });
  const port = await listen(server);
  return { root, config, server, port };
}

test('serves health without auth and protects every other endpoint', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'forge-hostops' });

  const unauthorized = await fetch(`http://127.0.0.1:${port}/inventory`);
  assert.equal(unauthorized.status, 401);
  const body = await unauthorized.json() as { ok: boolean; error: { code: string; message: string } };
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'unauthorized');
  assert.equal('operation' in body, false);

  const inventory = await fetch(`http://127.0.0.1:${port}/inventory`, { headers: auth });
  assert.equal(inventory.status, 200);
  assert.equal((await inventory.json() as { ok: boolean }).ok, true);
});

test('routes inventory, status, and logs with validated query parameters', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const inventory = await fetch(`http://127.0.0.1:${port}/inventory`, { headers: auth });
  const inventoryBody = await inventory.json() as { hosts: Array<{ host: string; units: unknown[] }> };
  assert.equal(inventoryBody.hosts[0]?.host, 'app-host');
  assert.equal(inventoryBody.hosts[0]?.units.length, 1);

  const status = await fetch(
    `http://127.0.0.1:${port}/status?host=app-host&unit=forge-dev.service`,
    { headers: auth },
  );
  assert.equal(status.status, 200);
  const statusBody = await status.json() as { host: string; unit: string; status: { ActiveState: string } };
  assert.equal(statusBody.host, 'app-host');
  assert.equal(statusBody.unit, 'forge-dev.service');
  assert.equal(statusBody.status.ActiveState, 'active');

  const logs = await fetch(
    `http://127.0.0.1:${port}/logs?host=app-host&unit=forge-dev.service&lines=100&since=1h`,
    { headers: auth },
  );
  assert.equal(logs.status, 200);
  const logsBody = await logs.json() as {
    host: string; unit: string; lines: number; since: string; text: string; bytes: number; truncated: boolean;
  };
  assert.equal(logsBody.lines, 100);
  assert.equal(logsBody.since, '1h');
  assert.equal(logsBody.text, 'hello\n');
  assert.equal(logsBody.bytes, 6);
  assert.equal(logsBody.truncated, false);

  const defaults = await fetch(
    `http://127.0.0.1:${port}/logs?host=app-host&unit=forge-dev.service`,
    { headers: auth },
  );
  const defaultsBody = await defaults.json() as { lines: number; since: string };
  assert.equal(defaultsBody.lines, 100);
  assert.equal(defaultsBody.since, '1h');
});

test('routes agent-host status, logs, and approved restart and audits host/unit', async t => {
  const { root, config, server, port } = await setup({
    inventory: async () => ({
      hosts: [
        {
          host: 'app-host',
          units: [{
            unit: 'forge.service',
            description: 'Forge',
            activeState: 'active',
            subState: 'running',
            restartAllowed: false,
          }],
        },
        {
          host: 'agent-host',
          units: [
            {
              unit: 'agent-host.service',
              description: 'Agent host',
              activeState: 'active',
              subState: 'running',
              restartAllowed: true,
            },
            {
              unit: 'docker.service',
              description: 'Docker',
              activeState: 'active',
              subState: 'running',
              restartAllowed: false,
            },
          ],
        },
      ],
    }),
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const inventory = await fetch(`http://127.0.0.1:${port}/inventory`, { headers: auth });
  assert.equal(inventory.status, 200);
  const inventoryBody = await inventory.json() as { hosts: Array<{ host: string }> };
  assert.deepEqual(inventoryBody.hosts.map(host => host.host), ['app-host', 'agent-host']);

  const status = await fetch(
    `http://127.0.0.1:${port}/status?host=agent-host&unit=agent-host.service`,
    { headers: auth },
  );
  assert.equal(status.status, 200);
  const statusBody = await status.json() as { host: string; unit: string };
  assert.equal(statusBody.host, 'agent-host');
  assert.equal(statusBody.unit, 'agent-host.service');

  const logs = await fetch(
    `http://127.0.0.1:${port}/logs?host=agent-host&unit=agent-host.service&lines=50&since=6h`,
    { headers: auth },
  );
  assert.equal(logs.status, 200);
  const logsBody = await logs.json() as { host: string; unit: string; lines: number; since: string };
  assert.equal(logsBody.host, 'agent-host');
  assert.equal(logsBody.unit, 'agent-host.service');
  assert.equal(logsBody.lines, 50);
  assert.equal(logsBody.since, '6h');

  const headers = { ...auth, 'content-type': 'application/json' };
  const restart = await fetch(`http://127.0.0.1:${port}/restart`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      host: 'agent-host',
      unit: 'agent-host.service',
      requestId: 'agent-request-1',
      approvalId: 'approval-1',
    }),
  });
  assert.equal(restart.status, 200);
  const restartBody = await restart.json() as { host: string; unit: string; restarted: boolean };
  assert.equal(restartBody.host, 'agent-host');
  assert.equal(restartBody.unit, 'agent-host.service');
  assert.equal(restartBody.restarted, true);

  const audit = await readFile(config.auditFile, 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    operation: string;
    host?: string;
    unit?: string;
    status: string;
  });
  assert.ok(entries.some(entry =>
    entry.operation === 'restart'
    && entry.status === 'ok'
    && entry.host === 'agent-host'
    && entry.unit === 'agent-host.service'));

  for (const unit of ['docker.service', 'ssh.service', 'sshd.service', 'forge-hostops.service']) {
    const denied = await fetch(`http://127.0.0.1:${port}/restart`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        host: 'agent-host',
        unit,
        requestId: `denied-${unit}`,
        approvalId: 'approval-1',
      }),
    });
    assert.equal(denied.status, 400, unit);
    assert.equal((await denied.json() as { error: { code: string } }).error.code, 'unit-not-allowed');
  }
});

test('rejects invalid queries and unknown routes', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const cases: Array<[string, string]> = [
    [`/status?host=app-host`, 'invalid-unit'],
    [`/status?host=localhost&unit=forge.service`, 'invalid-host'],
    [`/status?host=app-host&unit=forge-hostops.service`, 'unit-not-allowed'],
    [`/logs?host=app-host&unit=forge.service&lines=0`, 'invalid-lines'],
    [`/logs?host=app-host&unit=forge.service&lines=501`, 'invalid-lines'],
    [`/logs?host=app-host&unit=forge.service&since=2h`, 'invalid-since'],
    [`/logs?host=app-host&unit=forge.service&since=1H`, 'invalid-since'],
  ];
  for (const [path, code] of cases) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: auth });
    assert.equal(response.status, 400, path);
    const body = await response.json() as { ok: boolean; error: { code: string } };
    assert.equal(body.ok, false);
    assert.equal(body.error.code, code);
  }

  const unknown = await fetch(`http://127.0.0.1:${port}/nope`, { headers: auth });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json() as { error: { code: string } }).error.code, 'not-found');

  const wrongMethod = await fetch(`http://127.0.0.1:${port}/restart`, { headers: auth });
  assert.equal(wrongMethod.status, 405);

  const malformed = await fetch(`http://127.0.0.1:${port}/results/%E0%A4%A`, { headers: auth });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json() as { error: { code: string } }).error.code, 'invalid-request-id');
});

test('restart requires requestId, approvalId, and a restartable unit', async t => {
  const { root, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });
  const headers = { ...auth, 'content-type': 'application/json' };

  const restart = await fetch(`http://127.0.0.1:${port}/restart`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      host: 'app-host',
      unit: 'forge-mcp-dev.service',
      requestId: 'request-1',
      approvalId: 'approval-1',
    }),
  });
  assert.equal(restart.status, 200);
  const restartBody = await restart.json() as {
    ok: boolean; host: string; unit: string; restarted: boolean; status: { ActiveState: string };
  };
  assert.equal(restartBody.ok, true);
  assert.equal(restartBody.host, 'app-host');
  assert.equal(restartBody.unit, 'forge-mcp-dev.service');
  assert.equal(restartBody.restarted, true);
  assert.equal(restartBody.status.ActiveState, 'active');

  const cases: Array<[Record<string, unknown>, string]> = [
    [{ host: 'app-host', unit: 'forge-mcp-dev.service', approvalId: 'approval-1' }, 'invalid-request-id'],
    [{ host: 'app-host', unit: 'forge-mcp-dev.service', requestId: 'request-1' }, 'invalid-approval'],
    [{ host: 'app-host', unit: 'forge.service', requestId: 'request-1', approvalId: 'approval-1' }, 'unit-not-allowed'],
    [{ host: 'app-host', unit: 'forge-hostops.service', requestId: 'request-1', approvalId: 'approval-1' }, 'unit-not-allowed'],
    [{ host: 'localhost', unit: 'forge-mcp-dev.service', requestId: 'request-1', approvalId: 'approval-1' }, 'invalid-host'],
  ];
  for (const [body, code] of cases) {
    const response = await fetch(`http://127.0.0.1:${port}/restart`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((await response.json() as { error: { code: string } }).error.code, code);
  }

  const wrongContentType = await fetch(`http://127.0.0.1:${port}/restart`, {
    method: 'POST',
    headers: auth,
    body: '{}',
  });
  assert.equal(wrongContentType.status, 400);
  assert.equal(
    (await wrongContentType.json() as { error: { code: string } }).error.code,
    'invalid-content-type',
  );
});

test('stores restart results and audits the operation with 0600 files', async t => {
  const { root, config, server, port } = await setup();
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${port}/restart`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      host: 'app-host',
      unit: 'forge-mcp-dev.service',
      requestId: 'request-1',
      approvalId: 'approval-1',
    }),
  });
  assert.equal(response.status, 200);

  const resultPath = join(config.resultsRoot, 'request-1.json');
  const stored = JSON.parse(await readFile(resultPath, 'utf8')) as {
    requestId: string;
    operation: string;
    status: string;
    result: { host: string; unit: string; restarted: boolean };
    error: string | null;
    finishedAt: string;
  };
  assert.equal(stored.requestId, 'request-1');
  assert.equal(stored.operation, 'restart');
  assert.equal(stored.status, 'succeeded');
  assert.equal(stored.result.host, 'app-host');
  assert.equal(stored.result.unit, 'forge-mcp-dev.service');
  assert.equal(stored.result.restarted, true);
  assert.equal(stored.error, null);
  assert.ok(stored.finishedAt);
  assert.equal((await stat(resultPath)).mode & 0o777, 0o600);

  const result = await fetch(`http://127.0.0.1:${port}/results/request-1`, { headers: auth });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), stored);

  const missing = await fetch(`http://127.0.0.1:${port}/results/missing`, { headers: auth });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { error: { code: string } }).error.code, 'result-not-found');

  const audit = await readFile(config.auditFile, 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    operation: string;
    requestId?: string;
    approvalId?: string;
    host?: string;
    unit?: string;
    status: string;
  });
  assert.ok(entries.some(entry => entry.operation === 'restart' && entry.status === 'started'));
  assert.ok(entries.some(entry => entry.operation === 'restart' && entry.status === 'ok'));
  assert.ok(entries.some(entry =>
    entry.requestId === 'request-1'
    && entry.approvalId === 'approval-1'
    && entry.host === 'app-host'
    && entry.unit === 'forge-mcp-dev.service'));
  assert.equal((await stat(config.auditFile)).mode & 0o777, 0o600);
});

test('runs one mutating operation at a time and audits the rejection', async t => {
  const started = deferred();
  const gate = deferred();
  const { root, config, server, port } = await setup({
    restart: async (host, unit) => {
      started.resolve();
      await gate.promise;
      return { host, unit, restarted: true, status: { ActiveState: 'active' } };
    },
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });
  const headers = { ...auth, 'content-type': 'application/json' };

  const first = fetch(`http://127.0.0.1:${port}/restart`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      host: 'app-host', unit: 'forge-mcp-dev.service', requestId: 'first', approvalId: 'approval-1',
    }),
  });
  await started.promise;

  const concurrent = await fetch(`http://127.0.0.1:${port}/restart`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      host: 'app-host', unit: 'forge-mcp.service', requestId: 'second', approvalId: 'approval-1',
    }),
  });
  assert.equal(concurrent.status, 409);
  assert.equal((await concurrent.json() as { error: { code: string } }).error.code, 'busy');

  gate.resolve();
  const firstResponse = await first;
  assert.equal(firstResponse.status, 200);
  assert.equal((await firstResponse.json() as { restarted: boolean }).restarted, true);

  const audit = await readFile(config.auditFile, 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as {
    status: string; error?: string;
  });
  assert.ok(entries.some(entry => entry.status === 'rejected' && entry.error === 'operation in progress'));
});

test('writes a failed result and audits failures', async t => {
  const { root, config, server, port } = await setup({
    restart: async () => {
      throw new Error('boom');
    },
  });
  t.after(async () => {
    close(server);
    await rm(root, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${port}/restart`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      host: 'app-host', unit: 'forge-mcp-dev.service', requestId: 'failed', approvalId: 'approval-1',
    }),
  });
  assert.equal(response.status, 500);
  const body = await response.json() as { ok: boolean; error: { code: string; message: string } };
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'internal');

  const stored = JSON.parse(await readFile(join(config.resultsRoot, 'failed.json'), 'utf8')) as {
    status: string;
    result: unknown;
    error: string | null;
  };
  assert.equal(stored.status, 'failed');
  assert.equal(stored.result, null);
  assert.equal(stored.error, 'boom');

  const audit = await readFile(config.auditFile, 'utf8');
  const entries = audit.trim().split('\n').map(line => JSON.parse(line) as { status: string; error?: string });
  assert.ok(entries.some(entry => entry.status === 'error' && entry.error === 'boom'));
});
