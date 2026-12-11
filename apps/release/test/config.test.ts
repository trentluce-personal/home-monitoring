import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

const base = {
  RELEASE_SERVICE_TOKEN: 'secret',
};

test('requires RELEASE_SERVICE_TOKEN', () => {
  assert.throws(() => loadConfig({}), /RELEASE_SERVICE_TOKEN/);
});

test('does not require an app-host sudo password', () => {
  assert.doesNotThrow(() => loadConfig({ RELEASE_SERVICE_TOKEN: 'secret' }));
});

test('applies the shared contract defaults', () => {
  const config = loadConfig(base);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3005);
  assert.equal(config.workRoot, '/srv/forge-release');
  assert.equal(config.resultsRoot, '/srv/forge-release/results');
  assert.equal(config.repo, '/srv/forge-release/home-monitoring');
  assert.equal(config.repoUrl, 'https://github.com/trentluce-personal/home-monitoring.git');
  assert.equal(config.artifactRoot, '/srv/forge-release/artifacts');
  assert.equal(config.devRoot, '/srv/forge-dev');
  assert.equal(config.prodRoot, '/srv/forge');
});

test('reads overrides and derives repo paths from the work root', () => {
  const config = loadConfig({
    ...base,
    HOST: '::1',
    PORT: '4000',
    RELEASE_WORK_ROOT: '/tmp/release',
    RELEASE_RESULTS_ROOT: '/tmp/results',
    RELEASE_REPO_URL: 'https://example.com/repo.git',
    DEV_ROOT: '/tmp/dev',
    PROD_ROOT: '/tmp/prod',
  });
  assert.equal(config.host, '::1');
  assert.equal(config.port, 4000);
  assert.equal(config.resultsRoot, '/tmp/results');
  assert.equal(config.repo, '/tmp/release/home-monitoring');
  assert.equal(config.artifactRoot, '/tmp/release/artifacts');
  assert.equal(config.devRoot, '/tmp/dev');
  assert.equal(config.prodRoot, '/tmp/prod');
});

test('rejects non-loopback hosts and invalid ports', () => {
  assert.throws(() => loadConfig({ ...base, HOST: '0.0.0.0' }), /loopback/);
  assert.throws(() => loadConfig({ ...base, PORT: '0' }), /PORT/);
  assert.throws(() => loadConfig({ ...base, PORT: 'nope' }), /PORT/);
  assert.throws(() => loadConfig({ ...base, PORT: '70000' }), /PORT/);
});

test('rejects relative paths and invalid repo URLs', () => {
  assert.throws(() => loadConfig({ ...base, RELEASE_WORK_ROOT: 'relative' }), /absolute/);
  assert.throws(() => loadConfig({ ...base, DEV_ROOT: 'relative' }), /absolute/);
  assert.throws(() => loadConfig({ ...base, RELEASE_REPO_URL: 'file:///tmp/repo' }), /http/);
  assert.throws(() => loadConfig({ ...base, RELEASE_REPO_URL: 'not a url' }), /valid URL/);
});

test('rejects control characters in the token', () => {
  assert.throws(() => loadConfig({ ...base, RELEASE_SERVICE_TOKEN: 'bad\u0000token' }), /RELEASE_SERVICE_TOKEN/);
});
