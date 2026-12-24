import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOfflineMockStack } from './offline-mocks/index.mjs';
import { createAgentHostMock, DEMO_WORKSPACE_ID } from './offline-mocks/agent-host.mjs';
import { createGitHubService } from '../apps/api/src/github.ts';
import { ReleaseServiceClient } from '../apps/api/src/release-service.ts';
import { HostopsServiceClient } from '../apps/api/src/hostops-service.ts';
import { BrowserServiceClient } from '../apps/api/src/browser-service.ts';
import { AgentHostClient } from '../apps/api/src/agent-host.ts';
import { cleanupTaskBranches, ensureTaskBranches } from '../apps/api/src/task-branches.ts';

async function stackFor(t, options = {}) {
  const stack = await startOfflineMockStack({
    ports: { agentHost: 0, release: 0, hostops: 0, browser: 0, github: 0 },
    ...options,
  });
  t.after(() => stack.close());
  return stack;
}

function auth(token) {
  return { Authorization: `Bearer ${token}` };
}

function jsonHeaders(token) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function formBody(values) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values).toString(),
  };
}

test('offline mocks enforce bearer auth on service endpoints', async (t) => {
  const stack = await stackFor(t);
  assert.equal((await fetch(`${stack.urls.release}/status`)).status, 401);
  assert.equal((await fetch(`${stack.urls.hostops}/inventory`)).status, 401);
  assert.equal((await fetch(`${stack.urls.browser}/sessions`)).status, 401);
  assert.equal((await fetch(`${stack.urls.agentHost}/healthz`)).status, 401);
  assert.equal((await fetch(`${stack.urls.github}/user`)).status, 401);

  assert.equal((await fetch(`${stack.urls.release}/healthz`)).status, 200);
  assert.equal((await fetch(`${stack.urls.hostops}/healthz`)).status, 200);
  assert.equal((await fetch(`${stack.urls.browser}/healthz`)).status, 200);
  assert.equal((await fetch(`${stack.urls.github}/healthz`)).status, 200);
  assert.equal((await fetch(`${stack.urls.agentHost}/healthz`, { headers: auth(stack.tokens.agentHost) })).status, 200);
});

test('release mock supports build, deploy, promote, rollback, and dev transitions', async (t) => {
  const stack = await stackFor(t);
  const client = new ReleaseServiceClient({ baseUrl: stack.urls.release, token: stack.tokens.release });

  const status = await client.status();
  assert.equal(status.ok, true);
  assert.ok(status.prod.currentUi);
  assert.ok(status.prod.revision);

  const initialDev = await client.devStatus();
  assert.equal(initialDev.ok, true);
  assert.match(initialDev.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(initialDev.dev.app.environment, 'dev');
  assert.equal(initialDev.dev.app.ok, true);
  assert.deepEqual(Object.keys(initialDev.dev.units), [
    'forge-dev.service',
    'forge-agent-host-dev.service',
    'forge-mcp-dev.service',
    'graph-db-dev-tunnel.service',
    'forge-browser.service',
  ]);
  for (const unit of Object.values(initialDev.dev.units)) {
    assert.deepEqual(unit, { loadState: 'loaded', activeState: 'active', subState: 'running' });
  }

  const demoArtifact = await client.artifact(status.prod.currentUi);
  assert.ok(demoArtifact.manifest.id);
  assert.ok(demoArtifact.evidence);

  const built = await client.build('rev-client-test', 'req-build-1');
  assert.equal(built.ok, true);
  assert.equal(built.operation, 'build');
  assert.match(built.artifactId, /^[0-9a-f]{64}$/);
  const builtArtifact = await client.artifact(built.artifactId);
  assert.equal(builtArtifact.manifest.revision, 'rev-client-test');
  assert.equal(builtArtifact.evidence, null);

  const deployed = await client.deployDev(built.artifactId, 'req-deploy-1');
  assert.equal(deployed.ok, true);
  assert.equal(deployed.current, built.artifactId);
  assert.ok(deployed.evidence.verifiedAt);
  const verifiedArtifact = await client.artifact(built.artifactId);
  assert.equal(verifiedArtifact.evidence.status, 'ok');

  const buildResult = await client.result('req-build-1');
  assert.equal(buildResult.status, 'succeeded');
  assert.equal(buildResult.operation, 'build');
  const deployResult = await client.result('req-deploy-1');
  assert.equal(deployResult.operation, 'deploy-dev');
  assert.equal(await client.result('missing-request'), null);

  const beforeDown = await client.devStatus();
  const down = await client.devDown('approval-down', 'req-dev-down');
  assert.equal(down.ok, true);
  assert.equal(down.dev.units['forge-dev.service'].activeState, 'inactive');
  for (const unit of Object.values(down.dev.units)) {
    assert.equal(unit.activeState, 'inactive');
    assert.equal(unit.subState, 'dead');
  }
  assert.notEqual(down.fingerprint, beforeDown.fingerprint);
  const afterDown = await client.devStatus();
  assert.equal(afterDown.fingerprint, down.fingerprint);
  assert.equal(afterDown.dev.app.ok, false);

  const up = await client.devUp('approval-up', 'req-dev-up');
  assert.equal(up.dev.units['forge-dev.service'].activeState, 'active');
  assert.equal(up.fingerprint, beforeDown.fingerprint);

  const refreshed = await client.devRefresh('approval-refresh', 'req-dev-refresh');
  assert.equal(refreshed.operation, 'dev-refresh');
  assert.equal(refreshed.dev.app.ok, true);

  const promoted = await client.promote(built.artifactId, 'approval-promote', 'req-promote-1');
  assert.equal(promoted.ok, true);
  assert.equal(promoted.uiId, built.artifactId);
  assert.equal(promoted.verified, true);
  const afterPromote = await client.status();
  assert.equal(afterPromote.prod.currentUi, built.artifactId);
  assert.equal(afterPromote.prod.revision, 'rev-client-test');

  const rolledBack = await client.rollback('/srv/forge-pre-promotion-demo.tar.gz', 'approval-rollback', 'req-rollback-1');
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.backup, '/srv/forge-pre-promotion-demo.tar.gz');
  assert.equal((await client.result('req-promote-1')).operation, 'promote');
  assert.equal((await client.result('req-rollback-1')).operation, 'rollback');

  const shared = await fetch(`${stack.urls.release}/api/internal/secrets/shared`, { headers: auth(stack.tokens.release) });
  assert.equal(shared.status, 200);
  const sharedBody = await shared.json();
  assert.equal(sharedBody.environment.id, 'offline-forge-environment');
  assert.deepEqual(sharedBody.secrets, []);

  await assert.rejects(() => client.artifact('missing'), /release service returned 404/);
});

test('hostops mock serves inventory, status, logs, and restart flow', async (t) => {
  const stack = await stackFor(t);
  const client = new HostopsServiceClient({ baseUrl: stack.urls.hostops, token: stack.tokens.hostops });

  const inventory = await client.inventory();
  assert.equal(inventory.ok, true);
  const hosts = inventory.hosts.map((host) => host.host);
  assert.deepEqual(hosts, ['app-host', 'agent-host']);
  const appHost = inventory.hosts.find((host) => host.host === 'app-host');
  assert.ok(appHost.units.some((unit) => unit.unit === 'forge-mcp-dev.service' && unit.restartAllowed === true));
  assert.ok(appHost.units.some((unit) => unit.unit === 'forge.service' && unit.restartAllowed === false));

  const status = await client.status('app-host', 'forge-mcp-dev.service');
  assert.equal(status.ok, true);
  assert.equal(status.host, 'app-host');
  assert.equal(status.unit, 'forge-mcp-dev.service');
  assert.match(status.fingerprint, /^[0-9a-f]{32}$/);
  assert.equal(status.status.restartAllowed, true);

  const logs = await client.logs('app-host', 'forge-mcp-dev.service', 5, '1h');
  assert.equal(logs.ok, true);
  assert.equal(logs.host, 'app-host');
  assert.match(logs.text, /forge-mcp-dev\.service/);
  assert.equal(logs.lines, 5);

  const restarted = await client.restart('app-host', 'forge-mcp-dev.service', 'host-req-1', 'host-appr-1');
  assert.equal(restarted.ok, true);
  assert.equal(restarted.restarted, true);
  assert.equal(restarted.status.restarts, 1);
  const result = await client.result('host-req-1');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.operation, 'restart');
  const after = await client.status('app-host', 'forge-mcp-dev.service');
  assert.notEqual(after.fingerprint, status.fingerprint);

  await assert.rejects(
    () => client.restart('app-host', 'forge.service', 'host-req-2', 'host-appr-2'),
    (error) => error instanceof Error && error.status === 403 && /not allowed to restart/.test(error.message),
  );
  await assert.rejects(
    () => client.status('app-host', 'missing.service'),
    (error) => error instanceof Error && error.status === 404,
  );
  assert.equal(await client.result('missing-host-result'), null);
});

test('browser mock serves sessions, valid screenshots, and read-only prod flow', async (t) => {
  const stack = await stackFor(t);
  const client = new BrowserServiceClient({ baseUrl: stack.urls.browser, token: stack.tokens.browser });

  assert.deepEqual(await client.sessions(), { sessions: [] });
  const opened = await client.open({ target: 'forge-dev', path: '/releases', viewport: 'mobile', colorScheme: 'dark' });
  const sessionId = opened.session.id;
  assert.match(sessionId, /^session-/);
  assert.equal(opened.session.url, 'http://127.0.0.1:3101/releases');
  assert.equal(opened.session.viewport, 'mobile');
  const listed = await client.sessions();
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].id, sessionId);

  const png = await client.screenshot({ sessionId, format: 'png' });
  assert.equal(png.screenshot.mimeType, 'image/png');
  const pngBuffer = Buffer.from(png.screenshot.data, 'base64');
  assert.deepEqual([...pngBuffer.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.screenshot.width, 320);
  assert.equal(png.screenshot.height, 200);
  assert.equal(png.screenshot.bytes, pngBuffer.length);
  assert.equal(png.screenshot.sha256, createHash('sha256').update(pngBuffer).digest('hex'));
  assert.equal(png.page.url, 'http://127.0.0.1:3101/releases');

  const jpeg = await client.screenshot({ sessionId, format: 'jpeg' });
  assert.equal(jpeg.screenshot.mimeType, 'image/jpeg');
  assert.deepEqual([...Buffer.from(jpeg.screenshot.data, 'base64').subarray(0, 2)], [0xff, 0xd8]);

  const clicked = await client.click({ sessionId, selector: '#go' });
  assert.equal(clicked.action, 'click');
  const filled = await client.fill({ sessionId, selector: '#name', value: 'offline' });
  assert.equal(filled.action, 'fill');
  assert.equal(filled.valueLength, 7);
  const text = await client.text({ sessionId, selector: 'main' });
  assert.match(text.text, /offline mock browser page/i);
  assert.equal(text.selector, 'main');

  const prodOpen = await fetch(`${stack.urls.browser}/open`, {
    method: 'POST',
    headers: jsonHeaders(stack.tokens.browser),
    body: JSON.stringify({ target: 'prod', path: '/releases', viewport: 'desktop', colorScheme: 'light' }),
  });
  assert.equal(prodOpen.status, 200);
  const prodSession = (await prodOpen.json()).session;
  assert.equal(prodSession.url, 'http://127.0.0.1:3001/releases');
  const prodClick = await fetch(`${stack.urls.browser}/click`, {
    method: 'POST',
    headers: jsonHeaders(stack.tokens.browser),
    body: JSON.stringify({ sessionId: prodSession.id, selector: 'body' }),
  });
  assert.equal(prodClick.status, 403);
  assert.equal((await prodClick.json()).error.code, 'target-read-only');
  const prodShot = await client.screenshot({ sessionId: prodSession.id, format: 'png' });
  assert.equal(prodShot.screenshot.mimeType, 'image/png');
  const prodText = await client.text({ sessionId: prodSession.id });
  assert.match(prodText.text, /\(prod\)/);
  assert.equal((await client.close({ sessionId: prodSession.id })).ok, true);
  assert.equal((await client.close({ sessionId })).ok, true);
  assert.deepEqual(await client.sessions(), { sessions: [] });

  await assert.rejects(
    () => client.screenshot({ sessionId: 'missing', format: 'png' }),
    (error) => error instanceof Error && error.status === 404,
  );
});

test('agent-host mock manages workspaces, OpenCode chat SSE, and preview', async (t) => {
  const stack = await stackFor(t);
  const client = new AgentHostClient(stack.urls.agentHost, stack.tokens.agentHost);
  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(health.docker, false);
  assert.equal(health.workspaces, 1);

  const listed = await client.list();
  assert.equal(listed.length, 1);
  const demo = listed[0];
  assert.equal(demo.id, DEMO_WORKSPACE_ID);
  assert.equal(demo.status, 'running');
  assert.equal(demo.taskId, '77777777-7777-4777-8777-777777777771');
  assert.equal(demo.taskSlug, 'offline-demo');
  assert.equal(demo.harnessRepoFullName, 'trentluce-personal/home-monitoring');
  assert.match(demo.repoBranch, /^agent\/77777777-7777-4777-8777-777777777771\/offline-demo$/);

  const log = await client.logs(demo.id, 2);
  assert.equal(log.lines.length, 2);
  assert.equal(log.requestedLines, 2);
  assert.equal(log.maxLines, 500);
  assert.equal(log.truncatedBy, null);

  const preview = await fetch(`${stack.urls.agentHost}/preview/${demo.id}/`, { headers: auth(stack.tokens.agentHost) });
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /Offline mock preview/);
  const previewHead = await fetch(`${stack.urls.agentHost}/preview/${demo.id}/`, { method: 'HEAD', headers: auth(stack.tokens.agentHost) });
  assert.equal(previewHead.status, 200);

  const opencodeHeaders = auth(stack.tokens.agentHost);
  const healthResponse = await fetch(`${stack.urls.agentHost}/api/agents/${demo.id}/global/health`, { headers: opencodeHeaders });
  assert.deepEqual(await healthResponse.json(), { healthy: true });
  const providers = await (await fetch(`${stack.urls.agentHost}/api/agents/${demo.id}/config/providers`, { headers: opencodeHeaders })).json();
  assert.equal(providers.providers[0].id, 'deepinfra');
  assert.ok(providers.providers[0].models['deepseek-ai/DeepSeek-V4.1-Flash-1017']);
  const sessions = await (await fetch(`${stack.urls.agentHost}/api/agents/${demo.id}/session`, { headers: opencodeHeaders })).json();
  assert.equal(sessions[0].id, 's1');
  const history = await (await fetch(`${stack.urls.agentHost}/api/agents/${demo.id}/session/s1/message`, { headers: opencodeHeaders })).json();
  assert.equal(history[1].info.role, 'assistant');
  assert.match(history[1].parts[0].text, /offline mock agent host/i);

  const controller = new AbortController();
  const sse = await fetch(`${stack.urls.agentHost}/api/agents/${demo.id}/event`, {
    headers: opencodeHeaders,
    signal: controller.signal,
  });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = sse.body.getReader();
  const decoder = new TextDecoder();
  async function readUntil(predicate, timeoutMs = 3000) {
    let text = '';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`SSE timed out. Received: ${text.slice(0, 500)}`)), remaining);
      });
      let result;
      try {
        result = await Promise.race([reader.read(), timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (result.done) break;
      text += decoder.decode(result.value, { stream: true });
      if (predicate(text)) return text;
    }
    throw new Error(`SSE condition not met. Received: ${text.slice(0, 500)}`);
  }
  await readUntil((text) => text.includes('server.connected'));
  const promptResponse = await fetch(`${stack.urls.agentHost}/api/agents/${demo.id}/session/s1/prompt_async`, {
    method: 'POST',
    headers: jsonHeaders(stack.tokens.agentHost),
    body: JSON.stringify({ parts: [{ type: 'text', text: 'Hello offline mock' }], model: { providerID: 'deepinfra', modelID: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' } }),
  });
  assert.equal(promptResponse.status, 204);
  const events = await readUntil((text) => text.includes('session.idle'));
  assert.match(events, /message\.updated/);
  assert.match(events, /Offline mock reply/);
  controller.abort();
  const afterPrompt = await (await fetch(`${stack.urls.agentHost}/api/agents/${demo.id}/session/s1/message`, { headers: opencodeHeaders })).json();
  assert.match(afterPrompt.at(-1).parts[0].text, /Offline mock reply: I received "Hello offline mock"/);

  const createdSession = await (await fetch(`${stack.urls.agentHost}/api/agents/${demo.id}/session`, {
    method: 'POST',
    headers: jsonHeaders(stack.tokens.agentHost),
    body: '{}',
  })).json();
  assert.match(createdSession.id, /^s\d+$/);

  const created = await client.create({
    name: 'local-test',
    repo: { fullName: 'trentluce-personal/home-monitoring', branch: 'main' },
    taskId: 'd50fac17-3913-4797-8d6c-0b69db70a65a',
    taskSlug: 'local-test',
  });
  assert.equal(created.name, 'local-test');
  assert.equal(created.status, 'running');
  assert.equal(created.folder, '/workspace/home-monitoring');
  assert.equal(created.taskSlug, 'local-test');
  assert.equal((await client.get(created.id)).id, created.id);
  const stopped = await client.stop(created.id);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.opencodePort, 0);
  assert.equal(stopped.previewPort, 0);
  const stoppedPreview = await fetch(`${stack.urls.agentHost}/preview/${created.id}/`, { headers: auth(stack.tokens.agentHost) });
  assert.equal(stoppedPreview.status, 409);
  const started = await client.start(created.id);
  assert.equal(started.status, 'running');
  assert.ok(started.opencodePort > 0);
  assert.ok(started.previewPort > 0);
  await client.remove(created.id);
  await assert.rejects(() => client.get(created.id), (error) => error instanceof Error && error.status === 404);
});

test('github mock serves user, repos, OAuth flows, and branch refs', async (t) => {
  const stack = await stackFor(t);
  const base = stack.urls.github;
  const token = stack.tokens.github;

  const userResponse = await fetch(`${base}/user`, { headers: auth(token) });
  assert.equal(userResponse.status, 200);
  assert.equal(userResponse.headers.get('x-oauth-scopes'), 'repo, read:org');
  assert.equal((await userResponse.json()).login, 'trentluce-personal');

  const repos = await (await fetch(`${base}/user/repos?per_page=100&page=1`, { headers: auth(token) })).json();
  assert.equal(repos.length, 3);
  assert.equal(repos[1].full_name, 'trentluce-personal/home-monitoring');
  assert.match(repos[1].clone_url, /^http:\/\/127\.0\.0\.1:/);

  const deviceStart = await fetch(`${base}/login/device/code`, formBody({
    client_id: stack.clientId,
    scope: 'repo read:org',
  }));
  assert.equal(deviceStart.status, 200);
  const device = await deviceStart.json();
  assert.ok(device.device_code);
  assert.equal(device.interval, 1);
  assert.match(device.verification_uri, /^http:\/\/127\.0\.0\.1:/);
  const pending = await (await fetch(`${base}/login/oauth/access_token`, formBody({ device_code: device.device_code }))).json();
  assert.equal(pending.error, 'authorization_pending');
  const connected = await (await fetch(`${base}/login/oauth/access_token`, formBody({ device_code: device.device_code }))).json();
  assert.equal(connected.access_token, token);
  assert.equal(connected.token_type, 'bearer');

  const webToken = await (await fetch(`${base}/login/oauth/access_token`, formBody({
    client_id: stack.clientId,
    client_secret: stack.clientSecret,
    code: 'offline-web-code',
  }))).json();
  assert.equal(webToken.access_token, token);

  const authorize = await fetch(`${base}/login/oauth/authorize?client_id=${encodeURIComponent(stack.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:3001/api/github/oauth/callback')}&state=state-1`, { redirect: 'manual' });
  assert.equal(authorize.status, 302);
  const location = new URL(authorize.headers.get('location'));
  assert.equal(location.origin, 'http://127.0.0.1:3001');
  assert.equal(location.searchParams.get('state'), 'state-1');
  assert.ok(location.searchParams.get('code'));

  const refMain = await fetch(`${base}/repos/trentluce-personal/home-monitoring/git/ref/heads/main`, { headers: auth(token) });
  assert.equal(refMain.status, 200);
  const mainSha = (await refMain.json()).object.sha;
  const branch = 'agent/d50fac17-3913-4797-8d6c-0b69db70a65a/mock-branch';
  const created = await fetch(`${base}/repos/trentluce-personal/home-monitoring/git/refs`, {
    method: 'POST',
    headers: jsonHeaders(token),
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: mainSha }),
  });
  assert.equal(created.status, 201);
  const existing = await fetch(`${base}/repos/trentluce-personal/home-monitoring/git/ref/heads/${branch}`, { headers: auth(token) });
  assert.equal(existing.status, 200);
  const duplicate = await fetch(`${base}/repos/trentluce-personal/home-monitoring/git/refs`, {
    method: 'POST',
    headers: jsonHeaders(token),
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: mainSha }),
  });
  assert.equal(duplicate.status, 422);
  const deleted = await fetch(`${base}/repos/trentluce-personal/home-monitoring/git/refs/heads/${branch}`, { method: 'DELETE', headers: auth(token) });
  assert.equal(deleted.status, 204);
  assert.equal((await fetch(`${base}/repos/trentluce-personal/home-monitoring/git/ref/heads/${branch}`, { headers: auth(token) })).status, 404);
  const compare = await fetch(`${base}/repos/trentluce-personal/home-monitoring/compare/main...${branch}`, { headers: auth(token) });
  assert.equal(compare.status, 200);
  assert.equal((await compare.json()).ahead_by, 0);

  const taskId = 'd50fac17-3913-4797-8d6c-0b69db70a65a';
  const slug = 'mock-branch';
  const ensured = await ensureTaskBranches({
    taskId,
    slug,
    repos: [{ fullName: 'trentluce-personal/home-monitoring', branch: `agent/${taskId}/${slug}` }],
    token,
    apiBase: base,
  });
  assert.deepEqual(ensured, [{
    repo: 'trentluce-personal/home-monitoring',
    branch: `agent/${taskId}/${slug}`,
    created: true,
    existed: false,
  }]);
  const again = await ensureTaskBranches({
    taskId,
    slug,
    repos: [{ fullName: 'trentluce-personal/home-monitoring', branch: `agent/${taskId}/${slug}` }],
    token,
    apiBase: base,
  });
  assert.equal(again[0].created, false);
  assert.equal(again[0].existed, true);
  const cleaned = await cleanupTaskBranches({
    taskId,
    slug,
    repos: [{ fullName: 'trentluce-personal/home-monitoring', branch: `agent/${taskId}/${slug}` }],
    mode: 'merged',
    token,
    apiBase: base,
  });
  assert.equal(cleaned[0].remoteDeleted, true);
});

test('GitHub service honors GITHUB_API_BASE_URL and GITHUB_OAUTH_BASE_URL', async (t) => {
  const stack = await stackFor(t);
  const directory = await mkdtemp(join(tmpdir(), 'forge-github-offline-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const records = new Map();
  const auth = {
    async get() {
      const record = records.get('default');
      return record ? { ...record, scopes: [...record.scopes] } : null;
    },
    async save(record) {
      records.set('default', { ...record, scopes: [...record.scopes] });
    },
    async clear() {
      records.delete('default');
    },
  };
  const github = createGitHubService({
    env: {
      GITHUB_TOKEN: stack.tokens.github,
      GITHUB_CLIENT_ID: stack.clientId,
      GITHUB_CLIENT_SECRET: stack.clientSecret,
      GITHUB_OAUTH_REDIRECT_URI: 'http://127.0.0.1:3001/api/github/oauth/callback',
      GITHUB_API_BASE_URL: stack.urls.github,
      GITHUB_OAUTH_BASE_URL: stack.urls.github,
    },
    auth,
    keyPath: join(directory, 'github-auth.key'),
  });

  const status = await github.status();
  assert.equal(status.connected, true);
  assert.equal(status.login, 'trentluce-personal');
  assert.equal(status.source, 'environment');
  assert.equal(status.webFlowAvailable, true);
  assert.equal(status.deviceFlowAvailable, true);

  const repos = await github.repos();
  assert.equal(repos.length, 3);
  assert.ok(repos.some((repo) => repo.fullName === 'trentluce-personal/home-monitoring'));

  const device = await github.beginDeviceFlow();
  assert.ok(device.flowId);
  assert.match(device.verificationUri, /^http:\/\/127\.0\.0\.1:/);
  assert.deepEqual(await github.pollDeviceFlow(device.flowId), { status: 'pending', interval: 1 });
  const connected = await github.pollDeviceFlow(device.flowId);
  assert.equal(connected.status, 'connected');
  assert.equal(connected.github.login, 'trentluce-personal');
  assert.equal(connected.github.source, 'account');
  assert.equal((await auth.get())?.login, 'trentluce-personal');

  const authorize = new URL(await github.beginWebFlow('/agents'));
  assert.equal(authorize.origin, stack.urls.github);
  assert.equal(authorize.pathname, '/login/oauth/authorize');
  const state = authorize.searchParams.get('state');
  const web = await github.completeWebFlow('offline-web-code', state);
  assert.equal(web.github.connected, true);
  assert.equal(web.returnTo, 'http://127.0.0.1/agents');
  assert.equal(await github.token(), stack.tokens.github);
});

test('agent-host mock can be constructed independently for health checks', async (t) => {
  const mock = createAgentHostMock({ token: 'custom-token' });
  t.after(async () => {
    mock.close();
    await new Promise((resolve) => mock.server.close(() => resolve()));
  });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const { port } = mock.server.address();
  const response = await fetch(`http://127.0.0.1:${port}/workspaces`, { headers: auth('custom-token') });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).workspaces[0].id, DEMO_WORKSPACE_ID);
});
