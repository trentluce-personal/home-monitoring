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
  assert.deepEqual(config.agentHost, {
    address: '192.168.1.12',
    user: 'forge-hostops',
    key: '/etc/forge-hostops/agent-host_ed25519',
    knownHosts: '/etc/forge-hostops/known_hosts',
    connectTimeoutSec: 5,
  });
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
    HOSTOPS_AGENT_HOST_ADDR: 'agent-host.lan',
    HOSTOPS_AGENT_HOST_USER: 'hostops',
    HOSTOPS_AGENT_HOST_KEY: '/tmp/key',
    HOSTOPS_AGENT_HOST_KNOWN_HOSTS: '/tmp/known_hosts',
    HOSTOPS_AGENT_HOST_CONNECT_TIMEOUT: '9',
  });
  assert.equal(config.host, '::1');
  assert.equal(config.port, 4000);
  assert.equal(config.workRoot, '/tmp/hostops');
  assert.equal(config.resultsRoot, '/tmp/hostops/results');
  assert.equal(config.auditFile, '/tmp/hostops/audit.jsonl');
  assert.equal(config.helper, '/tmp/helper');
  assert.equal(config.logLinesMax, 250);
  assert.equal(config.logBytesMax, 1024);
  assert.deepEqual(config.agentHost, {
    address: 'agent-host.lan',
    user: 'hostops',
    key: '/tmp/key',
    knownHosts: '/tmp/known_hosts',
    connectTimeoutSec: 9,
  });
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
  assert.throws(() => loadConfig({ ...base, HOSTOPS_AGENT_HOST_KEY: 'relative' }), /absolute/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_AGENT_HOST_KNOWN_HOSTS: 'relative' }), /absolute/);
});

test('rejects unsafe agent-host addresses and users', () => {
  for (const value of ['-oProxyCommand=evil', 'host name', 'host\nname', '..', '.hidden']) {
    assert.throws(() => loadConfig({ ...base, HOSTOPS_AGENT_HOST_ADDR: value }), /HOSTOPS_AGENT_HOST_ADDR/);
  }
  for (const value of ['-root', 'Root', 'bad user', 'user;id', 'a'.repeat(33)]) {
    assert.throws(() => loadConfig({ ...base, HOSTOPS_AGENT_HOST_USER: value }), /HOSTOPS_AGENT_HOST_USER/);
  }
});

test('rejects out-of-range log limits and connect timeout', () => {
  assert.throws(() => loadConfig({ ...base, HOSTOPS_LOG_LINES_MAX: '0' }), /HOSTOPS_LOG_LINES_MAX/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_LOG_LINES_MAX: '501' }), /HOSTOPS_LOG_LINES_MAX/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_LOG_BYTES_MAX: '0' }), /HOSTOPS_LOG_BYTES_MAX/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_LOG_BYTES_MAX: '262145' }), /HOSTOPS_LOG_BYTES_MAX/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_AGENT_HOST_CONNECT_TIMEOUT: '0' }), /CONNECT_TIMEOUT/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_AGENT_HOST_CONNECT_TIMEOUT: '61' }), /CONNECT_TIMEOUT/);
  assert.throws(() => loadConfig({ ...base, HOSTOPS_AGENT_HOST_CONNECT_TIMEOUT: '1.5' }), /CONNECT_TIMEOUT/);
});

test('rejects control characters in the token', () => {
  assert.throws(() => loadConfig({ ...base, HOSTOPS_SERVICE_TOKEN: 'bad\u0000token' }), /HOSTOPS_SERVICE_TOKEN/);
});
