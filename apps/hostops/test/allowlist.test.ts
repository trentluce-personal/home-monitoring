import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESTART_UNITS,
  STATUS_UNITS,
  restartAllowed,
  validateHost,
  validateUnit,
} from '../src/allowlist.ts';

test('accepts the allowlisted host and status units', () => {
  assert.equal(validateHost('app-host'), 'app-host');
  for (const unit of STATUS_UNITS) {
    assert.equal(validateUnit(unit, 'status'), unit);
  }
});

test('accepts only the restart subset', () => {
  for (const unit of RESTART_UNITS) {
    assert.equal(validateUnit(unit, 'restart'), unit);
    assert.equal(restartAllowed(unit), true);
  }
  for (const unit of ['forge.service', 'forge-dev.service', 'forge-release.service', 'forge-browser.service']) {
    assert.equal(restartAllowed(unit), false);
    assert.throws(() => validateUnit(unit, 'restart'), /restart/);
  }
  assert.equal(restartAllowed('forge-hostops.service'), false);
  assert.throws(() => validateUnit('forge-hostops.service', 'restart'), /allowlisted/);
});

test('rejects unknown hosts', () => {
  for (const value of ['localhost', 'app-host ', '', 'APP-HOST', null, undefined, 1]) {
    assert.throws(() => validateHost(value), /allowlisted host/);
  }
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
    assert.throws(() => validateUnit(value, 'status'), /unit/);
  }
});

test('rejects units outside the exact allowlist', () => {
  for (const value of ['forge-hostops.service', 'docker.service', 'ssh.service', 'not-a-unit.service']) {
    assert.throws(() => validateUnit(value, 'status'), /allowlisted/);
  }
});
