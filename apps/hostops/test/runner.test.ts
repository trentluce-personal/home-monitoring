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

test('kills a hanging helper after the timeout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hostops-runner-'));
  try {
    const config = loadConfig({
      HOSTOPS_SERVICE_TOKEN: 'secret',
      HOSTOPS_WORK_ROOT: join(root, 'hostops'),
    });
    let killed = false;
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
    const runner = new HostopsRunner(config, {
      helperTimeoutMs: 20,
      spawn: (() => child) as unknown as typeof spawn,
    });
    await assert.rejects(runner.inventory(), /timed out/);
    assert.equal(killed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects invalid hosts and units before invoking the helper', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hostops-runner-'));
  try {
    const config = loadConfig({
      HOSTOPS_SERVICE_TOKEN: 'secret',
      HOSTOPS_WORK_ROOT: join(root, 'hostops'),
    });
    const runner = new HostopsRunner(config);
    await assert.rejects(runner.status('localhost', 'forge.service'), /allowlisted host/);
    await assert.rejects(runner.status('app-host', 'forge.service;rm -rf /'), /unit/);
    await assert.rejects(runner.logs('app-host', 'forge.service', 0, '1h'), /lines/);
    await assert.rejects(runner.logs('app-host', 'forge.service', 100, '2h'), /since/);
    await assert.rejects(runner.restart('app-host', 'forge.service'), /restart/);
    await assert.rejects(runner.restart('app-host', 'forge-hostops.service'), /allowlisted/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
