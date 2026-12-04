import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openStore } from './store.ts';
import { openConfiguredBacklogStore } from './neo4j-store.ts';
import { resolveBacklogEnvironment, type EventSink } from './backlog-events.ts';
import type { BacklogStore } from './backlog-store.ts';
import { body, json } from './http.ts';
import { createGitHubService } from './github.ts';
import { createCodespaceService } from './codespaces.ts';
import { SecretsService } from './secrets.ts';
import { VaultService } from './vault.ts';
import { openModelStore, openNamedModelStore } from './model-store.ts';
import { MODEL_BODY_LIMIT } from './model-schema.ts';
import { candidate, compose } from './model-validation.ts';
import { exportModel } from './model-export.ts';
import { HttpError, id, projectInput, tagInput, type TagInput, taskInput } from './validation.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json',
};

function parseOrigin(value: string, field: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
    return url.origin;
  } catch {
    throw new Error(`${field} must be an absolute http(s) URL.`);
  }
}

function configuredPublicOrigins(env: NodeJS.ProcessEnv): string[] {
  const value = env.PUBLIC_ORIGINS?.trim() || env.PUBLIC_ORIGIN?.trim();
  if (!value) return [];
  return value.split(',').map(part => part.trim()).filter(Boolean).map(part => parseOrigin(part, 'PUBLIC_ORIGINS'));
}

function configuredAgentOrigin(env: NodeJS.ProcessEnv): string | null {
  const value = env.AGENT_ORIGIN?.trim();
  return value ? parseOrigin(value, 'AGENT_ORIGIN') : null;
}

function forwardedValue(value: string | string[] | undefined): string {
  if (!value) return '';
  const first = Array.isArray(value) ? value[0] : value;
  return (first ?? '').split(',')[0]!.trim();
}

function requestHost(request: IncomingMessage): string {
  return forwardedValue(request.headers['x-forwarded-host']) || request.headers.host || '';
}

function requestProtocol(request: IncomingMessage): string {
  return forwardedValue(request.headers['x-forwarded-proto']) || 'http';
}

function localHost(host: string): boolean {
  return /^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host);
}

function protect(request: IncomingMessage, publicOrigins: string[]) {
  const host = requestHost(request);
  const publicHosts = new Set(publicOrigins.map(origin => new URL(origin).host));
  if (!host || (!localHost(host) && !publicHosts.has(host))) {
    throw new HttpError(403, 'Only localhost or the configured public hosts are allowed.');
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method || '')) {
    if (request.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Cross-origin mutations are not allowed.');
    const origin = request.headers.origin;
    if (origin) {
      const expected = `${requestProtocol(request)}://${host}`;
      if (origin !== expected && !publicOrigins.includes(origin)) throw new HttpError(403, 'Cross-origin mutations are not allowed.');
    }
  }
}

function publicRequest(request: IncomingMessage, publicOrigins: string[]): boolean {
  const host = requestHost(request);
  return publicOrigins.some(origin => host === new URL(origin).host);
}

function bearerToken(request: IncomingMessage): string {
  const header = request.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) throw new HttpError(401, 'Agent token is required.');
  const token = header.slice('Bearer '.length).trim();
  if (!token) throw new HttpError(401, 'Agent token is required.');
  return token;
}

function redirect(response: ServerResponse, location: string) {
  response.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  response.end();
}

function plain(response: ServerResponse, status: number, body: string) {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(body);
}

function errorRedirect(response: ServerResponse, request: IncomingMessage, returnTo: string, message: string) {
  const target = new URL(returnTo, `http://${request.headers.host ?? '127.0.0.1:3001'}`);
  target.searchParams.set('github', 'error');
  target.searchParams.set('message', message);
  redirect(response, target.toString());
}

export function createApp(options: { dbPath: string; modelPath?: string; webRoot?: string; namedModelStorage?: 'file' | 'sqlite'; backlogStore?: BacklogStore; env?: NodeJS.ProcessEnv; secretsKeyPath?: string; eventSink?: EventSink }) {
  const sqliteModels = options.namedModelStorage === 'sqlite';
  const env = options.env ?? process.env;
  const publicOrigins = configuredPublicOrigins(env);
  const agentOrigin = configuredAgentOrigin(env);
  if (agentOrigin && !publicOrigins.includes(agentOrigin)) publicOrigins.push(agentOrigin);
  const agentHost = agentOrigin ? new URL(agentOrigin).host : '';
  const store = openStore(options.dbPath, sqliteModels, {
    sink: options.eventSink,
    environment: resolveBacklogEnvironment(env.ENVIRONMENT),
  });
  const backlog: BacklogStore = options.backlogStore ?? store;
  const modelPath = options.modelPath ?? resolve(root, 'data/models/model.json');
  const namedModelStore = openNamedModelStore(modelPath, { documents: store.modelDocuments?.graphs });
  const modelStore = openModelStore(modelPath, namedModelStore);
  const github = createGitHubService({
    env,
    auth: backlog.githubAuth,
    keyPath: resolve(dirname(options.dbPath), 'github-auth.key'),
  });
  const codespaces = createCodespaceService(backlog.codespaces, env, () => github.token());
  const secrets = backlog.secrets
    ? new SecretsService(backlog.secrets, {
        keyPath: options.secretsKeyPath ?? env.SECRETS_KEY_PATH ?? resolve(dirname(options.dbPath), 'secrets.key'),
      })
    : undefined;
  const vault = backlog.vault ? new VaultService(backlog.vault) : undefined;
  const webRoot = resolve(options.webRoot ?? resolve(root, 'apps/web/dist'));
  function requireVault() {
    if (!vault) throw new HttpError(503, 'The password vault requires the Neo4j store.');
    return vault;
  }
  function requireSecrets() {
    if (!secrets) throw new HttpError(503, 'Secrets require the Neo4j store.');
    return secrets;
  }
  async function agentAudit(record: { id: string; name: string }, request: IncomingMessage, action: string, environmentId: string | null = null, keyCount = 0) {
    await requireSecrets().audit({
      actor: `token:${record.name}`,
      tokenId: record.id,
      environmentId,
      action,
      keyCount,
      ip: request.socket.remoteAddress ?? '',
      userAgent: String(request.headers['user-agent'] ?? '').slice(0, 500),
    });
  }
  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    try {
      protect(request, publicOrigins);
      const publicAccess = publicRequest(request, publicOrigins);
      const url = new URL(request.url || '/', 'http://localhost');
      const method = request.method;
      const host = requestHost(request);
      const onAgentHost = Boolean(agentHost && host === agentHost);
      const onLocalHost = localHost(host);
      if (url.pathname.startsWith('/api/agent/')) {
        if (!onAgentHost && !onLocalHost) throw new HttpError(404, 'API route not found.');
      } else if (onAgentHost) {
        throw new HttpError(404, 'API route not found.');
      }
      if (publicAccess && (url.pathname === '/api/codespaces' || url.pathname.startsWith('/api/codespaces/'))) {
        throw new HttpError(403, 'Codespaces are only available from localhost.');
      }
      if (url.pathname === '/api/github/status' && method === 'GET') {
        json(response, 200, await github.status());
        return;
      }
      if (url.pathname === '/api/github/repos' && method === 'GET') {
        const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
        const perPage = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('per_page') ?? '100', 10) || 100));
        json(response, 200, { repos: await github.repos(page, perPage) });
        return;
      }
      if (url.pathname === '/api/github/device/start' && method === 'POST') {
        json(response, 201, await github.beginDeviceFlow());
        return;
      }
      if (url.pathname === '/api/github/device/poll' && method === 'POST') {
        const input = await body(request) as { flowId?: unknown };
        if (typeof input.flowId !== 'string' || !input.flowId) throw new HttpError(400, 'flowId is required.');
        json(response, 200, await github.pollDeviceFlow(input.flowId));
        return;
      }
      if (url.pathname === '/api/github/token' && method === 'POST') {
        const input = await body(request) as { token?: unknown };
        json(response, 200, await github.signInWithToken(input.token));
        return;
      }
      if (url.pathname === '/api/github/logout' && method === 'POST') {
        json(response, 200, await github.signOut());
        return;
      }
      if (url.pathname === '/api/github/oauth/start' && method === 'GET') {
        redirect(response, await github.beginWebFlow(url.searchParams.get('returnTo')));
        return;
      }
      if (url.pathname === '/api/github/oauth/callback' && method === 'GET') {
        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        const error = url.searchParams.get('error');
        if (error) {
          errorRedirect(response, request, github.abortWebFlow(state), url.searchParams.get('error_description') || 'GitHub sign-in was cancelled.');
          return;
        }
        try {
          const result = await github.completeWebFlow(code, state);
          redirect(response, result.returnTo);
        } catch (cause) {
          errorRedirect(response, request, github.abortWebFlow(state), cause instanceof HttpError ? cause.message : 'GitHub sign-in failed.');
        }
        return;
      }
      if (url.pathname === '/api/codespaces' && method === 'GET') {
        json(response, 200, { codespaces: await codespaces.list() });
        return;
      }
      if (url.pathname === '/api/codespaces' && method === 'POST') {
        const input = await body(request) as {
          name?: unknown;
          description?: unknown;
          repo?: { fullName?: unknown; branch?: unknown; defaultBranch?: unknown };
        };
        json(response, 201, {
          codespace: await codespaces.create({
            name: typeof input.name === 'string' ? input.name : '',
            ...(typeof input.description === 'string' ? { description: input.description } : {}),
            ...(input.repo && typeof input.repo.fullName === 'string' ? {
              repo: {
                fullName: input.repo.fullName,
                ...(typeof input.repo.branch === 'string' ? { branch: input.repo.branch } : {}),
                ...(typeof input.repo.defaultBranch === 'string' ? { defaultBranch: input.repo.defaultBranch } : {}),
              },
            } : {}),
          }),
        });
        return;
      }
      const codespaceMatch = /^\/api\/codespaces\/([0-9a-f-]{36})(?:\/(start|stop|open))?$/.exec(url.pathname);
      if (codespaceMatch) {
        const codespaceId = codespaceMatch[1]!;
        const action = codespaceMatch[2];
        if (!action && method === 'GET') {
          json(response, 200, { codespace: await codespaces.get(codespaceId) });
          return;
        }
        if (!action && method === 'PATCH') {
          const input = await body(request) as { name?: unknown; description?: unknown };
          json(response, 200, {
            codespace: await codespaces.update(codespaceId, {
              ...(typeof input.name === 'string' ? { name: input.name } : {}),
              ...(typeof input.description === 'string' ? { description: input.description } : {}),
            }),
          });
          return;
        }
        if (!action && method === 'DELETE') {
          await codespaces.remove(codespaceId);
          json(response, 204);
          return;
        }
        if (action === 'start' && method === 'POST') {
          json(response, 200, { codespace: await codespaces.start(codespaceId) });
          return;
        }
        if (action === 'stop' && method === 'POST') {
          json(response, 200, { codespace: await codespaces.stop(codespaceId) });
          return;
        }
        if (action === 'open' && method === 'POST') {
          json(response, 200, { codespace: await codespaces.open(codespaceId) });
          return;
        }
      }
      if (url.pathname === '/api/secrets/status' && method === 'GET') {
        json(response, 200, { available: Boolean(secrets) });
        return;
      }
      if (url.pathname === '/api/secrets/environments') {
        if (method === 'GET') return json(response, 200, { environments: await requireSecrets().environments() });
        if (method === 'POST') {
          const input = await body(request) as { name?: unknown; description?: unknown };
          return json(response, 201, { environment: await requireSecrets().createEnvironment(input) });
        }
      }
      const secretsEnvironmentMatch = /^\/api\/secrets\/environments\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (secretsEnvironmentMatch) {
        const environmentId = secretsEnvironmentMatch[1]!;
        if (method === 'PATCH') {
          const input = await body(request) as { name?: unknown; description?: unknown };
          return json(response, 200, { environment: await requireSecrets().updateEnvironment(environmentId, input) });
        }
        if (method === 'DELETE') {
          await requireSecrets().deleteEnvironment(environmentId);
          json(response, 204);
          return;
        }
      }
      const secretsListMatch = /^\/api\/secrets\/environments\/([0-9a-f-]{36})\/secrets$/.exec(url.pathname);
      if (secretsListMatch) {
        const environmentId = secretsListMatch[1]!;
        if (method === 'GET') return json(response, 200, { secrets: await requireSecrets().secrets(environmentId) });
        if (method === 'POST') {
          const input = await body(request, 128 * 1024) as { key?: unknown; value?: unknown; description?: unknown };
          return json(response, 201, { secret: await requireSecrets().createSecret(environmentId, input) });
        }
      }
      const secretsExportMatch = /^\/api\/secrets\/environments\/([0-9a-f-]{36})\/export$/.exec(url.pathname);
      if (secretsExportMatch && method === 'GET') {
        const format = url.searchParams.get('format') === 'shell' ? 'shell' : 'dotenv';
        plain(response, 200, await requireSecrets().exportEnvironment(secretsExportMatch[1]!, format));
        return;
      }
      const secretsImportMatch = /^\/api\/secrets\/environments\/([0-9a-f-]{36})\/import$/.exec(url.pathname);
      if (secretsImportMatch && method === 'POST') {
        const input = await body(request, 256 * 1024) as { text?: unknown };
        const environmentId = secretsImportMatch[1]!;
        const imported = await requireSecrets().importEnvironment(environmentId, input.text);
        await requireSecrets().audit({ actor: 'ui', environmentId, action: 'import', keyCount: imported.length });
        json(response, 200, { secrets: imported });
        return;
      }
      if (url.pathname === '/api/secrets/tokens') {
        if (method === 'GET') return json(response, 200, { tokens: await requireSecrets().tokens() });
        if (method === 'POST') {
          const input = await body(request) as { name?: unknown; scopes?: unknown; environmentIds?: unknown; expiresAt?: unknown };
          const created = await requireSecrets().createToken(input);
          await requireSecrets().audit({ actor: 'ui', tokenId: created.id, action: 'token.create' });
          json(response, 201, { token: created });
          return;
        }
      }
      const secretsTokenRevokeMatch = /^\/api\/secrets\/tokens\/([0-9a-f-]{36})\/revoke$/.exec(url.pathname);
      if (secretsTokenRevokeMatch && method === 'POST') {
        const revoked = await requireSecrets().revokeToken(secretsTokenRevokeMatch[1]!);
        await requireSecrets().audit({ actor: 'ui', tokenId: revoked.id, action: 'token.revoke' });
        json(response, 200, { token: revoked });
        return;
      }
      const secretsTokenMatch = /^\/api\/secrets\/tokens\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (secretsTokenMatch && method === 'DELETE') {
        await requireSecrets().deleteToken(secretsTokenMatch[1]!);
        await requireSecrets().audit({ actor: 'ui', tokenId: secretsTokenMatch[1]!, action: 'token.delete' });
        json(response, 204);
        return;
      }
      const secretsRevealMatch = /^\/api\/secrets\/([0-9a-f-]{36})\/reveal$/.exec(url.pathname);
      if (secretsRevealMatch && method === 'GET') {
        json(response, 200, { secret: await requireSecrets().revealSecret(secretsRevealMatch[1]!) });
        return;
      }
      const secretsSecretMatch = /^\/api\/secrets\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (secretsSecretMatch) {
        const secretId = secretsSecretMatch[1]!;
        if (method === 'PATCH') {
          const input = await body(request, 128 * 1024) as { key?: unknown; value?: unknown; description?: unknown };
          return json(response, 200, { secret: await requireSecrets().updateSecret(secretId, input) });
        }
        if (method === 'DELETE') {
          await requireSecrets().deleteSecret(secretId);
          json(response, 204);
          return;
        }
      }
      if (url.pathname === '/api/secrets/audit' && method === 'GET') {
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
        json(response, 200, { audit: await requireSecrets().audits(limit) });
        return;
      }
      if (url.pathname === '/api/agent/status' && method === 'GET') {
        const view = await requireSecrets().tokenStatus(bearerToken(request));
        await agentAudit(view, request, 'agent.status');
        json(response, 200, view);
        return;
      }
      if (url.pathname === '/api/agent/secrets/environments' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:secrets');
        const all = await requireSecrets().environments();
        const environments = record.environmentIds.length
          ? all.filter(environment => record.environmentIds.includes(environment.id))
          : all;
        await agentAudit(record, request, 'secrets.environments', null, environments.length);
        json(response, 200, { environments });
        return;
      }
      const agentSecretsListMatch = /^\/api\/agent\/secrets\/environments\/([0-9a-f-]{36})\/secrets$/.exec(url.pathname);
      if (agentSecretsListMatch && method === 'GET') {
        const environmentId = agentSecretsListMatch[1]!;
        const record = await requireSecrets().authorize(bearerToken(request), 'read:secrets', environmentId);
        const secrets = await requireSecrets().secrets(environmentId);
        await agentAudit(record, request, 'secrets.list', environmentId, secrets.length);
        json(response, 200, { secrets });
        return;
      }
      const agentEnvMatch = /^\/api\/agent\/secrets\/environments\/([0-9a-f-]{36})\/env$/.exec(url.pathname);
      if (agentEnvMatch && method === 'GET') {
        const environmentId = agentEnvMatch[1]!;
        const record = await requireSecrets().authorize(bearerToken(request), 'read:secrets', environmentId);
        const secrets = await requireSecrets().secrets(environmentId);
        const text = await requireSecrets().exportEnvironment(environmentId, 'dotenv');
        await agentAudit(record, request, 'secrets.env', environmentId, secrets.length);
        plain(response, 200, text);
        return;
      }
      const agentRevealMatch = /^\/api\/agent\/secrets\/([0-9a-f-]{36})\/reveal$/.exec(url.pathname);
      if (agentRevealMatch && method === 'GET') {
        const secretId = agentRevealMatch[1]!;
        const info = await requireSecrets().secretMetadata(secretId);
        const record = await requireSecrets().authorize(bearerToken(request), 'read:secrets', info.environmentId);
        const secret = await requireSecrets().revealSecret(secretId);
        await agentAudit(record, request, 'secrets.get', info.environmentId, 1);
        json(response, 200, { secret });
        return;
      }
      if (url.pathname === '/api/agent/backlog/projects' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:backlog');
        const projects = await backlog.projects();
        await agentAudit(record, request, 'backlog.projects', null, projects.length);
        json(response, 200, { projects });
        return;
      }
      if (url.pathname === '/api/agent/backlog/tasks' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:backlog');
        const tasks = await backlog.tasks();
        await agentAudit(record, request, 'backlog.tasks', null, tasks.length);
        json(response, 200, { tasks });
        return;
      }
      if (url.pathname === '/api/agent/backlog/tags' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:backlog');
        const tags = await backlog.tags();
        await agentAudit(record, request, 'backlog.tags', null, tags.length);
        json(response, 200, { tags });
        return;
      }
      if (url.pathname === '/api/agent/models' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:models');
        const models = await namedModelStore.list();
        await agentAudit(record, request, 'models.list', null, models.length);
        json(response, 200, { models });
        return;
      }
      const agentModelMatch = /^\/api\/agent\/models\/([^/]+)$/.exec(url.pathname);
      if (agentModelMatch && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:models');
        const model = await namedModelStore.read(agentModelMatch[1]!);
        await agentAudit(record, request, 'models.get', null, 1);
        json(response, 200, model);
        return;
      }
      if (url.pathname === '/api/agent/model' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:models');
        const model = await modelStore.read();
        await agentAudit(record, request, 'model.get', null, 1);
        json(response, 200, { model });
        return;
      }
      if (url.pathname === '/api/agent/graph/monitor' && method === 'GET') {
        if (!backlog.monitor) throw new HttpError(503, 'Graph monitoring requires the Neo4j store.');
        const record = await requireSecrets().authorize(bearerToken(request), 'read:graph');
        const requested = url.searchParams.get('database')?.trim() || undefined;
        if (requested != null && requested.length > 63) throw new HttpError(400, 'Invalid database name.');
        const result = await backlog.monitor(requested);
        await agentAudit(record, request, 'graph.monitor', null, 0);
        json(response, 200, { available: true, connected: !result.error, ...result });
        return;
      }
      if (url.pathname === '/api/vault/status' && method === 'GET') {
        if (!vault) return json(response, 200, { available: false, configured: false, unlocked: false, idleTimeoutMs: 0 });
        return json(response, 200, await vault.status());
      }
      if (url.pathname === '/api/vault/setup' && method === 'POST') {
        return json(response, 201, await requireVault().setup(await body(request)));
      }
      if (url.pathname === '/api/vault/unlock' && method === 'POST') {
        return json(response, 200, await requireVault().unlock(await body(request)));
      }
      if (url.pathname === '/api/vault/lock' && method === 'POST') {
        return json(response, 200, requireVault().lock());
      }
      if (url.pathname === '/api/vault/touch' && method === 'POST') {
        return json(response, 200, requireVault().keepAlive());
      }
      if (url.pathname === '/api/vault/password' && method === 'POST') {
        return json(response, 200, await requireVault().changePassword(await body(request)));
      }
      if (url.pathname === '/api/vault/entries') {
        if (method === 'GET') return json(response, 200, { entries: await requireVault().entries() });
        if (method === 'POST') return json(response, 201, { entry: await requireVault().create(await body(request)) });
      }
      const vaultMatch = /^\/api\/vault\/entries\/([^/]+)$/.exec(url.pathname);
      if (vaultMatch) {
        const entryId = vaultMatch[1]!;
        if (method === 'PATCH') return json(response, 200, { entry: await requireVault().update(entryId, await body(request)) });
        if (method === 'DELETE') {
          await requireVault().remove(entryId);
          return json(response, 204);
        }
      }
      if (url.pathname === '/api/status' && method === 'GET') {
        if (!backlog.ping) return json(response, 200, { ok: true, store: 'sqlite', graph: 'not-applicable', publicAccess });
        try {
          const connected = await backlog.ping();
          return json(response, 200, { ok: true, store: 'neo4j', graph: connected ? 'connected' : 'disconnected', publicAccess });
        } catch {
          return json(response, 200, { ok: true, store: 'neo4j', graph: 'disconnected', publicAccess });
        }
      }
      if (url.pathname === '/api/graph/monitor' && method === 'GET') {
        if (!backlog.monitor) return json(response, 200, { available: false, connected: false });
        const requested = url.searchParams.get('database')?.trim() || undefined;
        if (requested != null && requested.length > 63) throw new HttpError(400, 'Invalid database name.');
        try {
          const result = await backlog.monitor(requested);
          if (result.error) return json(response, 200, {
            available: true, connected: false, selectedDatabase: result.selectedDatabase,
            databases: result.databases, checkedAt: new Date().toISOString(), error: result.error,
          });
          return json(response, 200, {
            available: true, connected: true, selectedDatabase: result.selectedDatabase,
            databases: result.databases, snapshot: result.snapshot,
          });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          console.error('Graph monitoring failed:', (error as Error)?.message ?? String(error));
          return json(response, 200, {
            available: true, connected: false, checkedAt: new Date().toISOString(),
            error: 'Could not reach the graph database.',
          });
        }
      }
      if (url.pathname === '/api/model-catalog' && method === 'GET') {
        return json(response, 200, { models: await namedModelStore.definitions(true) });
      }
      if ((url.pathname === '/api/model-validation' || url.pathname === '/api/model-export') && method === 'POST') {
        const exporting = url.pathname === '/api/model-export';
        const input = candidate(await body(request, MODEL_BODY_LIMIT), exporting);
        const composition = await compose(input, namedModelStore);
        if (!exporting) return json(response, 200, composition.validation);
        const result = exportModel(composition, input.modelId, input.format!, input.acknowledgeGraphTypeReplacement);
        return json(response, result.status, result.body);
      }
      if (url.pathname === '/api/model-node-definitions' && method === 'GET') {
        return json(response, 200, { models: await namedModelStore.definitions() });
      }
      if (url.pathname === '/api/model') {
        if (method === 'GET') return json(response, 200, { model: await modelStore.read() });
        if (method === 'PUT') return json(response, 200, { model: await modelStore.save(await body(request, MODEL_BODY_LIMIT)) });
      }
      if (url.pathname === '/api/models') {
        if (method === 'GET') return json(response, 200, { models: await namedModelStore.list() });
        if (method === 'POST') return json(response, 201, await namedModelStore.create(await body(request, MODEL_BODY_LIMIT)));
      }
      const modelMatch = /^\/api\/models\/([^/]+)$/.exec(url.pathname);
      if (modelMatch) {
        const modelId = modelMatch[1]!;
        if (method === 'GET') return json(response, 200, await namedModelStore.read(modelId));
        if (method === 'DELETE') {
          await namedModelStore.delete(modelId, await body(request));
          return json(response, 204);
        }
        if (method === 'PUT' && modelId !== 'legacy') {
          return json(response, 200, await namedModelStore.save(modelId, await body(request, MODEL_BODY_LIMIT)));
        }
      }
      if (url.pathname === '/api/tags') {
        if (method === 'GET') return json(response, 200, { tags: await backlog.tags() });
        if (method === 'POST') return json(response, 201, { tag: await backlog.createTag(tagInput(await body(request)) as TagInput) });
      }
      const tagMatch = /^\/api\/tags\/([^/]+)$/.exec(url.pathname);
      if (tagMatch) {
        const tagId = id(tagMatch[1]);
        if (method === 'PATCH') return json(response, 200, { tag: await backlog.updateTag(tagId, tagInput(await body(request), true)) });
        if (method === 'DELETE') {
          await backlog.deleteTag(tagId);
          return json(response, 204);
        }
      }
      if (url.pathname === '/api/projects') {
        if (method === 'GET') return json(response, 200, { projects: await backlog.projects() });
        if (method === 'POST') return json(response, 201, { project: await backlog.createProject(projectInput(await body(request))) });
      }
      if (url.pathname === '/api/tasks') {
        if (method === 'GET') return json(response, 200, { tasks: await backlog.tasks() });
        if (method === 'POST') return json(response, 201, { task: await backlog.createTask(taskInput(await body(request))) });
      }
      const match = /^\/api\/(projects|tasks)\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const resourceId = id(match[2]);
        if (method === 'PATCH') {
          if (match[1] === 'projects') return json(response, 200, { project: await backlog.updateProject(resourceId, projectInput(await body(request))) });
          return json(response, 200, { task: await backlog.updateTask(resourceId, taskInput(await body(request), true)) });
        }
        if (method === 'DELETE') {
          if (match[1] === 'projects') await backlog.deleteProject(resourceId);
          else await backlog.deleteTask(resourceId);
          return json(response, 204);
        }
      }
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) throw new HttpError(404, 'API route not found.');
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(404, 'Route not found.');
      let pathname: string;
      try { pathname = decodeURIComponent(url.pathname); }
      catch { throw new HttpError(400, 'Invalid URL.'); }
      const file = resolve(webRoot, `.${pathname === '/' ? '/index.html' : pathname}`);
      if (!file.startsWith(webRoot + sep)) throw new HttpError(404, 'File not found.');
      try {
        const content = await readFile(file);
        response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
        response.end(method === 'HEAD' ? undefined : content);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EISDIR') throw new HttpError(404, 'Frontend file not found. Run npm run build, or use npm run dev.');
        throw error;
      }
    } catch (error) {
      if (error instanceof HttpError) return json(response, error.status, { error: error.message });
      console.error('Request failed:', error);
      json(response, 500, { error: 'An unexpected server error occurred.' });
    }
  });
  server.on('close', () => {
    store.close();
    if (backlog !== store) void backlog.close();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.loadEnvFile(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const port = Number(process.env.PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535.');
  const host = process.env.BACKLOG_HOST ?? '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('BACKLOG_HOST must be 127.0.0.1 or 0.0.0.0.');
  const namedModelStorage = process.env.BACKLOG_NAMED_MODEL_STORAGE ?? 'file';
  if (namedModelStorage !== 'file' && namedModelStorage !== 'sqlite') throw new Error('BACKLOG_NAMED_MODEL_STORAGE must be file or sqlite.');
  const backlogStore = await openConfiguredBacklogStore();
  let server: ReturnType<typeof createApp>;
  try {
    server = createApp({
      dbPath: process.env.BACKLOG_DB_PATH ? resolve(process.env.BACKLOG_DB_PATH) : resolve(root, 'data/backlog.sqlite'),
      modelPath: process.env.BACKLOG_MODEL_PATH ? resolve(process.env.BACKLOG_MODEL_PATH) : resolve(root, 'data/models/model.json'),
      namedModelStorage,
      backlogStore,
    });
  } catch (error) {
    if (backlogStore) await backlogStore.close();
    throw error;
  }
  server.on('error', (error) => { console.error(error.message); server.close(); process.exitCode = 1; });
  server.listen(port, host, () => {
    console.log(`The Forge listening at http://${host}:${port}`);
    if (process.send) process.send({ type: 'backlog:listening' });
  });
  const stop = () => { server.close(); server.closeAllConnections(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
