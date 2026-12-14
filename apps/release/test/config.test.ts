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
  assert.equal(config.devPort, 3101);
  assert.equal(config.devHost, 'forge-dev.thelucelab.com');
  assert.equal(config.devAgentHostPort, 3004);
  assert.equal(config.devGraph.host, '192.168.1.10');
  assert.equal(config.devGraph.user, 'trent');
  assert.equal(config.devGraph.sshKey, '/home/forge/.ssh/graph_db_ed25519');
  assert.equal(config.devGraph.knownHosts, '/home/forge/.ssh/known_hosts');
  assert.equal(config.devGraph.refreshScript, '/srv/forge-release/app/scripts/refresh-dev.sh');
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
    DEV_PORT: '4101',
    DEV_HOST: 'dev.example.test',
    DEV_AGENT_HOST_PORT: '4004',
    DEV_GRAPH_HOST: 'graph.example.test',
    DEV_GRAPH_USER: 'forge',
    DEV_GRAPH_SSH_KEY: '/tmp/key',
    DEV_GRAPH_KNOWN_HOSTS: '/tmp/known_hosts',
    DEV_GRAPH_REFRESH_SCRIPT: '/tmp/refresh-dev.sh',
    PROD_ROOT: '/tmp/prod',
  });
  assert.equal(config.host, '::1');
  assert.equal(config.port, 4000);
  assert.equal(config.resultsRoot, '/tmp/results');
  assert.equal(config.repo, '/tmp/release/home-monitoring');
  assert.equal(config.artifactRoot, '/tmp/release/artifacts');
  assert.equal(config.devRoot, '/tmp/dev');
  assert.equal(config.devPort, 4101);
  assert.equal(config.devHost, 'dev.example.test');
  assert.equal(config.devAgentHostPort, 4004);
  assert.equal(config.devGraph.host, 'graph.example.test');
  assert.equal(config.devGraph.user, 'forge');
  assert.equal(config.devGraph.sshKey, '/tmp/key');
  assert.equal(config.devGraph.knownHosts, '/tmp/known_hosts');
  assert.equal(config.devGraph.refreshScript, '/tmp/refresh-dev.sh');
  assert.equal(config.prodRoot, '/tmp/prod');
});

test('rejects dev paths that overlap production', () => {
  for (const devRoot of ['/srv/forge', '/srv/forge/data', '/var/lib/forge', '/etc/forge', '/srv']) {
    assert.throws(() => loadConfig({ ...base, DEV_ROOT: devRoot }), /DEV_ROOT/);
  }
  assert.throws(() => loadConfig({ ...base, PROD_ROOT: '/tmp/prod', DEV_ROOT: '/tmp' }), /DEV_ROOT/);
  assert.throws(() => loadConfig({ ...base, DEV_GRAPH_REFRESH_SCRIPT: '/srv/forge/refresh.sh' }),
    /DEV_GRAPH_REFRESH_SCRIPT/);
  assert.throws(() => loadConfig({ ...base, DEV_GRAPH_SSH_KEY: '/var/lib/forge/key' }), /DEV_GRAPH_SSH_KEY/);
});

test('rejects unsafe dev hosts, users, paths, and ports', () => {
  assert.throws(() => loadConfig({ ...base, DEV_HOST: 'https://dev.example/path' }), /DEV_HOST/);
  assert.throws(() => loadConfig({ ...base, DEV_GRAPH_HOST: 'host;rm -rf /' }), /DEV_GRAPH_HOST/);
  assert.throws(() => loadConfig({ ...base, DEV_GRAPH_USER: 'user name' }), /DEV_GRAPH_USER/);
  assert.throws(() => loadConfig({ ...base, DEV_GRAPH_SSH_KEY: 'relative' }), /DEV_GRAPH_SSH_KEY/);
  assert.throws(() => loadConfig({ ...base, DEV_GRAPH_KNOWN_HOSTS: 'relative' }), /DEV_GRAPH_KNOWN_HOSTS/);
  assert.throws(() => loadConfig({ ...base, DEV_GRAPH_REFRESH_SCRIPT: 'relative' }), /DEV_GRAPH_REFRESH_SCRIPT/);
  assert.throws(() => loadConfig({ ...base, DEV_PORT: '0' }), /DEV_PORT/);
  assert.throws(() => loadConfig({ ...base, DEV_AGENT_HOST_PORT: '70000' }), /DEV_AGENT_HOST_PORT/);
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
