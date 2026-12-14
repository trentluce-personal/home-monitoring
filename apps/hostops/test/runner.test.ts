import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { loadConfig } from '../src/config.ts';
import {
  HostopsRunner,
  validateApprovalId,
  validateLines,
  validateRequestId,
  validateSince,
} from '../src/runner.ts';

interface FakeResult {
  stdout?: string;
  stderr?: string;
  code?: number;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: Record<string, unknown>;
}

function fakeSpawn(
  handler: (command: string, args: string[]) => FakeResult | Promise<FakeResult>,
) {
  const calls: SpawnCall[] = [];
  let killed = false;
  const impl = ((command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill: (signal?: string) => boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      killed = true;
      return true;
    };
    Promise.resolve(handler(command, args)).then(result => {
      setImmediate(() => {
        if (killed) return;
        if (result.stdout) child.stdout.write(result.stdout);
        child.stdout.end();
        if (result.stderr) child.stderr.write(result.stderr);
        child.stderr.end();
        child.emit('close', result.code ?? 0);
      });
    });
    return child;
  }) as unknown as typeof spawn;
  return { calls, impl, killed: () => killed };
}

async function config(overrides: NodeJS.ProcessEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hostops-runner-'));
  const loaded = loadConfig({
    HOSTOPS_SERVICE_TOKEN: 'secret',
    HOSTOPS_WORK_ROOT: join(root, 'hostops'),
    ...overrides,
  });
  return { root, config: loaded };
}

test('validates log line counts', () => {
  assert.equal(validateLines(undefined, 500), 100);
  assert.equal(validateLines(null, 500), 100);
  assert.equal(validateLines('', 500), 100);
  assert.equal(validateLines('1', 500), 1);
  assert.equal(validateLines(250, 500), 250);
  assert.equal(validateLines('500', 500), 500);
  for (const value of ['0', '501', '-1', '1.5', '1e2', ' 1', 'x', 0, 501]) {
    assert.throws(() => validateLines(value, 500), /lines/);
  }
});

test('validates log windows', () => {
  assert.equal(validateSince(undefined), '1h');
  assert.equal(validateSince(null), '1h');
  assert.equal(validateSince(''), '1h');
  for (const value of ['15m', '1h', '6h', '24h', '7d']) {
    assert.equal(validateSince(value), value);
  }
  for (const value of ['2h', '1H', '1h ', 'now', 1]) {
    assert.throws(() => validateSince(value), /since/);
  }
});

test('validates request and approval IDs', () => {
  assert.equal(validateRequestId('request-1._:'), 'request-1._:');
  for (const value of ['', 'a/b', 'a b', 'a\nb', 'a'.repeat(201), null, 1]) {
    assert.throws(() => validateRequestId(value), /requestId/);
  }
  assert.equal(validateApprovalId(' owner approval '), 'owner approval');
  for (const value of ['', '   ', 'bad\napproval', 'a'.repeat(201), null]) {
    assert.throws(() => validateApprovalId(value), /approvalId/);
  }
});

test('routes app-host status through the local sudo helper', async () => {
  const { root, config: loaded } = await config();
  try {
    const { calls, impl } = fakeSpawn(() => ({
      stdout: JSON.stringify({ ok: true, host: 'app-host', unit: 'forge.service', status: { ActiveState: 'active' } }),
    }));
    const runner = new HostopsRunner(loaded, { spawn: impl });
    const result = await runner.status('app-host', 'forge.service');
    assert.equal(result.host, 'app-host');
    assert.equal(result.unit, 'forge.service');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, 'sudo');
    assert.deepEqual(calls[0]!.args, ['-n', loaded.helper, 'status', 'app-host', 'forge.service']);
    assert.equal(calls[0]!.options.shell, false);
    assert.equal(calls[0]!.options.env && (calls[0]!.options.env as NodeJS.ProcessEnv).SSH_AUTH_SOCK, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('routes agent-host commands through forced-command SSH', async () => {
  const { root, config: loaded } = await config();
  try {
    const { calls, impl } = fakeSpawn(() => ({
      stdout: JSON.stringify({
        ok: true,
        host: 'agent-host',
        unit: 'agent-host.service',
        restarted: true,
        status: { ActiveState: 'active' },
      }),
    }));
    const runner = new HostopsRunner(loaded, { spawn: impl });
    await runner.restart('agent-host', 'agent-host.service');

    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.command, 'ssh');
    assert.deepEqual(call.args.slice(0, 15), [
      '-T',
      '-i', '/etc/forge-hostops/agent-host_ed25519',
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'UserKnownHostsFile=/etc/forge-hostops/known_hosts',
      '-o', 'ConnectTimeout=5',
      '-o', 'ClearAllForwardings=yes',
    ]);
    assert.equal(call.args[15], 'forge-hostops@192.168.1.12');
    assert.deepEqual(call.args.slice(16), ['restart', 'agent-host', 'agent-host.service']);
    assert.equal(call.options.shell, false);
    const env = call.options.env as NodeJS.ProcessEnv;
    assert.equal(env.SSH_AUTH_SOCK, undefined);
    assert.equal(env.HOME, undefined);
    assert.equal(env.PATH, '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('merges local and remote inventory', async () => {
  const { root, config: loaded } = await config();
  try {
    const local = {
      ok: true,
      hosts: [{ host: 'app-host', units: [{ unit: 'forge.service' }] }],
    };
    const remote = {
      ok: true,
      hosts: [{ host: 'agent-host', units: [{ unit: 'agent-host.service' }] }],
    };
    const { calls, impl } = fakeSpawn(command => ({
      stdout: JSON.stringify(command === 'ssh' ? remote : local),
    }));
    const runner = new HostopsRunner(loaded, { spawn: impl });
    const inventory = await runner.inventory();
    assert.deepEqual(inventory.hosts.map(host => host.host), ['app-host', 'agent-host']);
    assert.equal(inventory.errors, undefined);
    assert.equal(calls.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('returns partial inventory when the agent host is unreachable', async () => {
  const { root, config: loaded } = await config();
  try {
    const local = {
      ok: true,
      hosts: [{ host: 'app-host', units: [{ unit: 'forge.service' }] }],
    };
    const { impl } = fakeSpawn(command => (
      command === 'ssh'
        ? { stderr: 'ssh: connect to host 192.168.1.12 port 22: Connection refused', code: 255 }
        : { stdout: JSON.stringify(local) }
    ));
    const runner = new HostopsRunner(loaded, { spawn: impl });
    const inventory = await runner.inventory();
    assert.deepEqual(inventory.hosts.map(host => host.host), ['app-host']);
    assert.equal(inventory.errors?.length, 1);
    assert.equal(inventory.errors?.[0]?.host, 'agent-host');
    assert.match(inventory.errors?.[0]?.error ?? '', /Connection refused/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('returns partial inventory when the local helper fails', async () => {
  const { root, config: loaded } = await config();
  try {
    const remote = {
      ok: true,
      hosts: [{ host: 'agent-host', units: [{ unit: 'agent-host.service' }] }],
    };
    const { impl } = fakeSpawn(command => (
      command === 'ssh'
        ? { stdout: JSON.stringify(remote) }
        : { stderr: 'sudo: a password is required', code: 1 }
    ));
    const runner = new HostopsRunner(loaded, { spawn: impl });
    const inventory = await runner.inventory();
    assert.deepEqual(inventory.hosts.map(host => host.host), ['agent-host']);
    assert.equal(inventory.errors?.[0]?.host, 'app-host');
    assert.match(inventory.errors?.[0]?.error ?? '', /password/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects inventory when both hosts fail', async () => {
  const { root, config: loaded } = await config();
  try {
    const { impl } = fakeSpawn(() => ({ stderr: 'down', code: 1 }));
    const runner = new HostopsRunner(loaded, { spawn: impl });
    await assert.rejects(runner.inventory(), /down/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('kills a hanging helper after the timeout', async () => {
  const { root, config: loaded } = await config();
  try {
    const { calls, impl, killed } = fakeSpawn(() => new Promise<FakeResult>(() => {}));
    const runner = new HostopsRunner(loaded, { helperTimeoutMs: 20, spawn: impl });
    await assert.rejects(runner.status('app-host', 'forge.service'), /timed out/);
    assert.equal(calls.length, 1);
    assert.equal(killed(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects invalid hosts and units before invoking the helper', async () => {
  const { root, config: loaded } = await config();
  try {
    const { calls, impl } = fakeSpawn(() => ({ stdout: JSON.stringify({ ok: true }) }));
    const runner = new HostopsRunner(loaded, { spawn: impl });
    await assert.rejects(runner.status('localhost', 'forge.service'), /allowlisted host/);
    await assert.rejects(runner.status('app-host', 'forge.service;rm -rf /'), /unit/);
    await assert.rejects(runner.status('app-host', 'agent-host.service'), /allowlisted/);
    await assert.rejects(runner.logs('app-host', 'forge.service', 0, '1h'), /lines/);
    await assert.rejects(runner.logs('app-host', 'forge.service', 100, '2h'), /since/);
    await assert.rejects(runner.restart('app-host', 'forge.service'), /restart/);
    await assert.rejects(runner.restart('app-host', 'forge-hostops.service'), /allowlisted/);
    await assert.rejects(runner.restart('agent-host', 'docker.service'), /restart/);
    await assert.rejects(runner.restart('agent-host', 'ssh.service'), /allowlisted/);
    assert.equal(calls.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
