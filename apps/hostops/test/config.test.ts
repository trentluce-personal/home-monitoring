import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

const base = {
  HOSTOPS_SERVICE_TOKEN: 'secret',
};

test('requires HOSTOPS_SERVICE_TOKEN', () => {
  assert.throws(() => loadConfig({}), /HOSTOPS_SERVICE_TOKEN/);
});

test('applies the shared contract defaults', () => {
  const config = loadConfig(base);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3007);
  assert.equal(config.workRoot, '/srv/forge-hostops');
  assert.equal(config.resultsRoot, '/srv/forge-hostops/results');
  assert.equal(config.auditFile, '/srv/forge-hostops/audit.jsonl');
  assert.equal(config.helper, '/usr/local/sbin/forge-hostops-helper');
  assert.equal(config.logLinesMax, 500);
  assert.equal(config.logBytesMax, 262144);
});

test('reads overrides and derives result paths from the work root', () => {
  const config = loadConfig({
    ...base,
    HOST: '::1',
    PORT: '4000',
    HOSTOPS_WORK_ROOT: '/tmp/hostops',
    HOSTOPS_HELPER: '/tmp/helper',
    HOSTOPS_LOG_LINES_MAX: '250',
    HOSTOPS_LOG_BYTES_MAX: '1024',
  });
  assert.equal(config.host, '::1');
  assert.equal(config.port, 4000);
  assert.equal(config.workRoot, '/tmp/hostops');
  assert.equal(config.resultsRoot, '/tmp/hostops/results');
  assert.equal(config.auditFile, '/tmp/hostops/audit.jsonl');
  assert.equal(config.helper, '/tmp/helper');
  assert.equal(config.logLinesMax, 250);
  assert.equal(config.logBytesMax, 1024);
});

test('rejects non-loopback hosts and invalid ports', () => {
  assert.throws(() => loadConfig({ ...base, HOST: '0.0.0.0' }), /loopback/);
  assert.throws(() => loadConfig({ ...base, PORT: '0' }), /PORT/);
  assert.throws(() => loadConfig({ ...base, PORT: 'nope' }), /PORT/);
  assert.throws(() => loadConfig({ ...base, PORT: '70000' }), /PORT/);
});

test('rejects relative paths', () => {
  assert.throws(() => loadConfig({ ...base, HOSTOPS_WORK_ROOT: 'relative' }), /absolute/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_HELPER: 'relative' }), /absolute/);
});

test('rejects out-of-range log limits', () => {
  assert.throws(() => loadConfig({ ...base, HOSTOPS_LOG_LINES_MAX: '0' }), /HOSTOPS_LOG_LINES_MAX/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_LOG_LINES_MAX: '501' }), /HOSTOPS_LOG_LINES_MAX/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_LOG_BYTES_MAX: '0' }), /HOSTOPS_LOG_BYTES_MAX/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_LOG_BYTES_MAX: '262145' }), /HOSTOPS_LOG_BYTES_MAX/);
});

test('rejects control characters in the token', () => {
  assert.throws(() => loadConfig({ ...base, HOSTOPS_SERVICE_TOKEN: 'bad\u0000token' }), /HOSTOPS_SERVICE_TOKEN/);
});
