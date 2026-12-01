import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { atomicWrite, formatExports, loadConfig, parseDotenv, pullOptions, request } from './forge-secrets.mjs';

test('parseDotenv handles quotes, escapes, comments, and export lines', () => {
  const entries = parseDotenv([
    '# comment',
    'PLAIN=value',
    'export QUOTED="line\\nnext \\"quoted\\""',
    "SINGLE='literal value'",
    '',
  ].join('\n'));
  assert.deepEqual(entries, [
    { key: 'PLAIN', value: 'value' },
    { key: 'QUOTED', value: 'line\nnext "quoted"' },
    { key: 'SINGLE', value: 'literal value' },
  ]);
});

test('formatExports shell-quotes values and sorts keys', () => {
  assert.equal(
    formatExports([
      { key: 'B', value: 'line one\nline two' },
      { key: 'A', value: "it's fine" },
    ]),
    "export A='it'\\''s fine'\nexport B='line one\nline two'\n",
  );
});

test('pullOptions parses output and force flags', () => {
  assert.deepEqual(pullOptions([]), { output: '.env', force: false });
  assert.deepEqual(pullOptions(['--output', 'custom.env', '--force']), { output: 'custom.env', force: true });
  assert.deepEqual(pullOptions(['-o', 'short.env', '-f']), { output: 'short.env', force: true });
  assert.throws(() => pullOptions(['--output']), /requires a path/);
  assert.throws(() => pullOptions(['--unknown']), /Unknown option/);
});

test('atomicWrite creates a 0600 file and requires force to replace', () => {
  const directory = mkdtempSync(join(tmpdir(), 'forge-secrets-test-'));
  const file = join(directory, '.env');
  try {
    atomicWrite(file, 'A=1\n');
    assert.equal(readFileSync(file, 'utf8'), 'A=1\n');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.throws(() => atomicWrite(file, 'A=2\n'), /Refusing to overwrite/);
    atomicWrite(file, 'A=2\n', true);
    assert.equal(readFileSync(file, 'utf8'), 'A=2\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('loadConfig prefers environment values and falls back to the config file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'forge-secrets-config-'));
  const file = join(directory, 'agent.env');
  try {
    writeFileSync(file, [
      'FORGE_AGENT_URL=http://config.example',
      'FORGE_AGENT_TOKEN=config-token',
      'FORGE_ACCESS_CLIENT_ID=config-id',
      'FORGE_ACCESS_CLIENT_SECRET=config-secret',
    ].join('\n'));
    chmodSync(file, 0o600);
    const merged = loadConfig({
      FORGE_AGENT_CONFIG: file,
      FORGE_AGENT_URL: 'http://env.example/',
      FORGE_AGENT_TOKEN: 'env-token',
    });
    assert.equal(merged.url, 'http://env.example');
    assert.equal(merged.token, 'env-token');
    assert.equal(merged.clientId, 'config-id');
    assert.equal(merged.clientSecret, 'config-secret');
    const fromFile = loadConfig({ FORGE_AGENT_CONFIG: file });
    assert.equal(fromFile.url, 'http://config.example');
    assert.equal(fromFile.token, 'config-token');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('request reports HTTP failures without exposing the token', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end('{"error":"unauthorized"}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    const url = `http://127.0.0.1:${address.port}`;
    await assert.rejects(request({ url, token: 'super-secret-token' }, '/api/agent/status'), (error) => {
      assert.match(error.message, /401/);
      assert.doesNotMatch(error.message, /super-secret-token/);
      return true;
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
