import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

test('requires AGENT_HOST_TOKEN', () => {
  assert.throws(() => loadConfig({}), /AGENT_HOST_TOKEN/);
});

test('applies defaults', () => {
  const config = loadConfig({ AGENT_HOST_TOKEN: 'secret' });
  assert.equal(config.port, 3003);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.image, 'forge-agent-runtime:latest');
  assert.equal(config.workspaceRoot, '/srv/agents');
  assert.equal(config.memoryLimit, '2g');
  assert.equal(config.cpuLimit, '1');
  assert.equal(config.pidsLimit, 512);
});

test('rejects invalid numbers', () => {
  assert.throws(() => loadConfig({ AGENT_HOST_TOKEN: 'secret', PORT: '0' }), /PORT/);
  assert.throws(() => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_PIDS_LIMIT: 'x' }), /AGENT_PIDS_LIMIT/);
});
