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
  assert.equal(config.repoCacheRoot, '/srv/agents/_cache');
  assert.equal(config.globalConfigRoot, '/home/agent/.config/opencode');
  assert.equal(config.memoryLimit, '2g');
  assert.equal(config.cpuLimit, '1');
  assert.equal(config.pidsLimit, 512);
  assert.equal(config.model, 'deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017');
  assert.equal(config.defaultAgent, 'dispatcher');
  assert.equal(config.forgeMcpUrl, undefined);
});

test('reads and validates the global config root', () => {
  assert.equal(
    loadConfig({ AGENT_HOST_TOKEN: 'secret', HOME: '/home/tester' }).globalConfigRoot,
    '/home/tester/.config/opencode',
  );
  assert.equal(
    loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_GLOBAL_CONFIG_ROOT: '/srv/opencode/' }).globalConfigRoot,
    '/srv/opencode',
  );
  assert.throws(
    () => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_GLOBAL_CONFIG_ROOT: 'relative/config' }),
    /AGENT_GLOBAL_CONFIG_ROOT/,
  );
  assert.throws(
    () => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_GLOBAL_CONFIG_ROOT: '/srv/bad\u0000config' }),
    /AGENT_GLOBAL_CONFIG_ROOT/,
  );
});

test('reads the model and default agent from the environment', () => {
  const config = loadConfig({
    AGENT_HOST_TOKEN: 'secret',
    AGENT_MODEL: 'deepinfra/other-model',
    AGENT_DEFAULT_AGENT: 'builder',
  });
  assert.equal(config.model, 'deepinfra/other-model');
  assert.equal(config.defaultAgent, 'builder');
});

test('reads and validates FORGE_MCP_URL', () => {
  assert.equal(
    loadConfig({ AGENT_HOST_TOKEN: 'secret', FORGE_MCP_URL: 'https://forge.example.com/mcp' }).forgeMcpUrl,
    'https://forge.example.com/mcp',
  );
  assert.equal(
    loadConfig({ AGENT_HOST_TOKEN: 'secret', FORGE_MCP_URL: 'http://127.0.0.1:3000/mcp' }).forgeMcpUrl,
    'http://127.0.0.1:3000/mcp',
  );
  assert.throws(() => loadConfig({ AGENT_HOST_TOKEN: 'secret', FORGE_MCP_URL: 'not a url' }), /FORGE_MCP_URL/);
  assert.throws(() => loadConfig({ AGENT_HOST_TOKEN: 'secret', FORGE_MCP_URL: 'file:///tmp/mcp' }), /http/);
  assert.throws(
    () => loadConfig({ AGENT_HOST_TOKEN: 'secret', FORGE_MCP_URL: 'https://forge.example.com/\u0000' }),
    /FORGE_MCP_URL/,
  );
});

test('reads and validates the shared repo cache root', () => {
  assert.equal(
    loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_REPO_CACHE: '/srv/agents-dev/_cache' }).repoCacheRoot,
    '/srv/agents-dev/_cache',
  );
  assert.equal(
    loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_WORKSPACE_ROOT: '/srv/other' }).repoCacheRoot,
    '/srv/other/_cache',
  );
  assert.equal(
    loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_REPO_CACHE: '/srv/cache/' }).repoCacheRoot,
    '/srv/cache',
  );
  assert.equal(
    loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_REPO_CACHE: '/srv/agents/_cache' }).repoCacheRoot,
    '/srv/agents/_cache',
  );
  assert.throws(
    () => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_REPO_CACHE: '/srv/agents/abc/_cache' }),
    /must be exactly/,
  );
  assert.throws(
    () => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_REPO_CACHE: '/srv/agents/abc' }),
    /must be exactly/,
  );
  assert.throws(
    () => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_REPO_CACHE: 'relative/cache' }),
    /AGENT_REPO_CACHE/,
  );
  assert.throws(
    () => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_REPO_CACHE: '/srv/agents' }),
    /must not equal/,
  );
  assert.throws(
    () => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_REPO_CACHE: '/srv' }),
    /must not contain/,
  );
  assert.throws(
    () => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_REPO_CACHE: '/srv/agents/\u0000cache' }),
    /AGENT_REPO_CACHE/,
  );
});

test('rejects invalid numbers', () => {
  assert.throws(() => loadConfig({ AGENT_HOST_TOKEN: 'secret', PORT: '0' }), /PORT/);
  assert.throws(() => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_PIDS_LIMIT: 'x' }), /AGENT_PIDS_LIMIT/);
});

test('rejects invalid model and default agent values', () => {
  assert.throws(() => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_MODEL: 'bad\u0000model' }), /AGENT_MODEL/);
  assert.throws(() => loadConfig({ AGENT_HOST_TOKEN: 'secret', AGENT_DEFAULT_AGENT: 'bad\nagent' }), /AGENT_DEFAULT_AGENT/);
});
