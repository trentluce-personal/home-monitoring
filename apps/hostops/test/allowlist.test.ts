import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOSTS,
  RESTART_UNITS,
  STATUS_UNITS,
  restartAllowed,
  validateHost,
  validateUnit,
} from '../src/allowlist.ts';

test('accepts both allowlisted hosts', () => {
  for (const host of HOSTS) {
    assert.equal(validateHost(host), host);
  }
});

test('accepts each host status allowlist and its restart subset', () => {
  for (const host of HOSTS) {
    for (const unit of STATUS_UNITS[host]) {
      assert.equal(validateUnit(host, unit, 'status'), unit);
    }
    for (const unit of RESTART_UNITS[host]) {
      assert.equal(validateUnit(host, unit, 'restart'), unit);
      assert.equal(restartAllowed(host, unit), true);
    }
  }
});

test('app-host keeps its restart subset', () => {
  for (const unit of ['forge.service', 'forge-dev.service', 'forge-release.service', 'forge-browser.service']) {
    assert.equal(restartAllowed('app-host', unit), false);
    assert.throws(() => validateUnit('app-host', unit, 'restart'), /restart/);
  }
  assert.equal(restartAllowed('app-host', 'forge-hostops.service'), false);
  assert.throws(() => validateUnit('app-host', 'forge-hostops.service', 'restart'), /allowlisted/);
});

test('agent-host allows status for its units but restarts only agent-host.service', () => {
  assert.equal(validateUnit('agent-host', 'agent-host.service', 'status'), 'agent-host.service');
  assert.equal(validateUnit('agent-host', 'agent-host.service', 'restart'), 'agent-host.service');
  assert.equal(restartAllowed('agent-host', 'agent-host.service'), true);

  assert.equal(validateUnit('agent-host', 'docker.service', 'status'), 'docker.service');
  assert.equal(restartAllowed('agent-host', 'docker.service'), false);
  assert.throws(() => validateUnit('agent-host', 'docker.service', 'restart'), /restart/);
});

test('agent-host denies ssh, self, systemd, and app-host units', () => {
  const denied = [
    'ssh.service',
    'sshd.service',
    'forge-hostops.service',
    'systemd-journald.service',
    'systemd-logind.service',
    'forge.service',
    'forge-dev.service',
    'forge-mcp-dev.service',
    'forge-agent-host-dev.service',
  ];
  for (const unit of denied) {
    assert.equal(restartAllowed('agent-host', unit), false);
    assert.throws(() => validateUnit('agent-host', unit, 'status'), /allowlisted/);
    assert.throws(() => validateUnit('agent-host', unit, 'restart'), /allowlisted/);
  }
});

test('units are scoped to their host', () => {
  assert.throws(() => validateUnit('app-host', 'agent-host.service', 'status'), /allowlisted/);
  assert.throws(() => validateUnit('app-host', 'docker.service', 'status'), /allowlisted/);
  assert.throws(() => validateUnit('agent-host', 'forge.service', 'status'), /allowlisted/);
});

test('rejects unknown hosts', () => {
  for (const value of ['localhost', 'app-host ', '', 'APP-HOST', null, undefined, 1]) {
    assert.throws(() => validateHost(value), /allowlisted host/);
  }
  assert.throws(() => validateUnit('localhost' as never, 'forge.service', 'status'), /allowlisted host/);
});

test('rejects paths, globs, whitespace, control characters, and shell injection', () => {
  const invalid = [
    '../../etc/passwd',
    '/etc/systemd/system/forge.service',
    'forge.*.service',
    'forge?.service',
    'forge.service ',
    ' forge.service',
    'forge.service\n',
    'forge.service\t',
    'forge.service;rm -rf /',
    'forge.service$(id)',
    'forge.service`id`',
    'forge.service|cat',
    'forge.service&&id',
    'forge.service>out',
    "forge.service'",
    'forge.service"',
    'a'.repeat(129),
    '',
    null,
    42,
  ];
  for (const value of invalid) {
    assert.throws(() => validateUnit('app-host', value, 'status'), /unit/);
    assert.throws(() => validateUnit('agent-host', value, 'status'), /unit/);
  }
});
