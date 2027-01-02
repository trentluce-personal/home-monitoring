import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { Duplex } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openStore, type Task } from './store.ts';
import { openConfiguredBacklogStore } from './neo4j-store.ts';
import { resolveBacklogEnvironment, type EventSink } from './backlog-events.ts';
import type { BacklogStore } from './backlog-store.ts';
import { body, json, optionalBody } from './http.ts';
import { createGitHubService } from './github.ts';
import { AgentHostClient, type ProviderAuth } from './agent-host.ts';
import { centralChats } from './central-chats.ts';
import { createAgentWorkspaceService, type AgentWorkspaceService } from './agent-workspaces.ts';
import { createAgentSessionService, type AgentSessionService } from './agent-sessions.ts';
import { assertSecretsKeyAllowed, SecretsService } from './secrets.ts';
import { ConfigService } from './config-service.ts';
import { createSharedSecretsSync } from './shared-secrets-sync.ts';
import { ReleaseService, type ReleaseServiceOptions } from './release.ts';
import { ReleaseServiceClient } from './release-service.ts';
import { HostopsService, type HostopsServiceOptions } from './hostops.ts';
import { HostopsServiceClient } from './hostops-service.ts';
import { createAutonomyPolicy, type AutonomyPolicy } from './autonomy-policy.ts';
import { autonomyAuditLogPath, createAutonomyAuditLog, type AutonomyAuditLog } from './autonomy-audit-log.ts';
import { BrowserProdService } from './browser-prod.ts';
import {
  BrowserServiceClient,
  browserClickInput,
  browserCloseInput,
  browserFillInput,
  browserOpenInput,
  browserScreenshotInput,
  browserTextInput,
  redactFillResult,
} from './browser-service.ts';
import { VaultService } from './vault.ts';
import { AuthService, sessionCookie, type AuthRequestMeta, type ForgeCapability } from './auth.ts';
import type { AuthPersistence, ForgeUserRecord } from './auth-store.ts';
import { openModelStore, openNamedModelStore } from './model-store.ts';
import { MODEL_BODY_LIMIT } from './model-schema.ts';
import { candidate, compose } from './model-validation.ts';
import { exportModel, modelSchemaStatements } from './model-export.ts';
import { calendarEventInput, calendarTodoInput } from './calendar-input.ts';
import type { CalendarEventInput, CalendarTodoInput } from './calendar-store.ts';
import { HttpError, id, projectInput, tagInput, type TagInput, taskInput } from './validation.ts';
import { sharedLedger, validateChatDetails } from './ledger-sharing.ts';
import { validateLedgerFilter, validateLedgerSessionInput, validateLedgerTaskInput, validateLedgerTaskPatch } from './session-ledger.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json',
};
type LiveDomain = 'backlog' | 'models' | 'secrets' | 'release' | 'hostops' | 'browser' | 'vault' | 'graph' | 'github';
function liveDomains(path: string): LiveDomain[] {
  if (path === '/api/model-validation' || path === '/api/model-export') return [];
  if (path === '/api/github/device/poll' || path === '/api/vault/touch') return [];
  if (/^\/api\/(agent\/)?releases(\/|$)/.test(path)) return ['release'];
  if (/^\/api\/(agent\/)?hostops(\/|$)/.test(path)) return ['hostops'];
  if (/^\/api\/(agent\/)?browser-prod(\/|$)/.test(path)) return ['browser'];
  if (/^\/api\/agent\/browser(\/|$)/.test(path)) return ['browser'];
  if (/^\/api\/(projects|tasks|tags)(\/|$)/.test(path) || /^\/api\/agent\/backlog(\/|$)/.test(path)) return ['backlog'];
  if (/^\/api\/model(-|\/|$)/.test(path) || /^\/api\/models(\/|$)/.test(path) || /^\/api\/agent\/models?(\/|$)/.test(path)) {
    return path === '/api/model-apply' ? ['models', 'graph'] : ['models'];
  }
  if (/^\/api\/(agent\/)?secrets(\/|$)/.test(path)) return ['secrets'];
  if (/^\/api\/vault(\/|$)/.test(path)) return ['vault'];
  if (/^\/api\/github(\/|$)/.test(path)) return ['github'];
  return [];
}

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

interface AgentProxyCapture {
  onBody?: (status: number, payload: Buffer) => void;
  onStatus?: (status: number) => void;
  onRequest?: (payload: Buffer) => void;
}

function proxyToAgentHost(request: IncomingMessage, response: ServerResponse, path: string, base: string, token: string, capture?: AgentProxyCapture): void {
  const target = new URL(base);
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  const headers: OutgoingHttpHeaders = {
    ...request.headers,
    host: target.host,
    authorization: `Bearer ${token}`,
  };
  delete headers.cookie;
  const options = { hostname: target.hostname, port, method: request.method, path, headers };
  const onResponse = (incoming: IncomingMessage) => {
    const status = incoming.statusCode ?? 502;
    const contentType = String(incoming.headers['content-type'] ?? '');
    if (capture?.onBody && /application\/json/i.test(contentType)) {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('end', () => {
        const payload = Buffer.concat(chunks);
        try { capture.onBody!(status, payload); } catch { /* best effort */ }
        response.writeHead(status, { ...incoming.headers, 'x-accel-buffering': 'no' });
        response.end(payload);
      });
      incoming.on('error', () => response.destroy());
      return;
    }
    if (capture?.onStatus) incoming.on('end', () => { try { capture.onStatus!(status); } catch { /* best effort */ } });
    response.writeHead(status, { ...incoming.headers, 'x-accel-buffering': 'no' });
    response.flushHeaders();
    incoming.pipe(response);
  };
  const upstream = target.protocol === 'https:' ? httpsRequest(options, onResponse) : httpRequest(options, onResponse);
  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('The agent host is unavailable.');
  });
  if (capture?.onRequest) {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const payload = Buffer.concat(chunks);
      try { capture.onRequest!(payload); } catch { /* best effort */ }
      upstream.write(payload);
      upstream.end();
    });
    request.on('error', () => upstream.destroy());
  } else {
    request.pipe(upstream);
  }
}

function parseAgentSession(payload: Buffer): { id: string; title?: string } | null {
  try {
    const value = JSON.parse(payload.toString('utf8')) as { id?: unknown; title?: unknown };
    if (typeof value.id !== 'string' || !value.id) return null;
    return { id: value.id, ...(typeof value.title === 'string' ? { title: value.title } : {}) };
  } catch { return null; }
}

function parseAgentModel(payload: Buffer): string | null {
  try {
    const value = JSON.parse(payload.toString('utf8')) as { model?: { providerID?: unknown; modelID?: unknown } };
    const provider = typeof value.model?.providerID === 'string' ? value.model.providerID : '';
    const modelID = typeof value.model?.modelID === 'string' ? value.model.modelID : '';
    return provider && modelID ? `${provider}/${modelID}` : null;
  } catch { return null; }
}

const MAX_AGENT_LOG_LINES = 500;

function agentLogLines(value: string | null): number {
  if (value === null || value === '') return 200;
  if (!/^\d+$/.test(value)) {
    throw new HttpError(400, `lines must be an integer between 1 and ${MAX_AGENT_LOG_LINES}.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_AGENT_LOG_LINES) {
    throw new HttpError(400, `lines must be an integer between 1 and ${MAX_AGENT_LOG_LINES}.`);
  }
  return parsed;
}

function agentSessionCapture(pathname: string, method: string, sessions: AgentSessionService): AgentProxyCapture | undefined {
  const match = /^\/api\/agents\/([0-9a-f-]{36})\/session(?:\/([^/]+))?(\/prompt_async)?$/.exec(pathname);
  if (!match) return undefined;
  const workspaceId = match[1]!;
  const sessionId = match[2];
  const action = match[3];
  if (method === 'POST' && !sessionId) {
    return {
      onBody: (status, payload) => {
        if (status < 200 || status >= 300) return;
        const session = parseAgentSession(payload);
        if (session) void sessions.created(workspaceId, session);
      },
    };
  }
  if (method === 'PATCH' && sessionId && !action) {
    return {
      onBody: (status, payload) => {
        if (status < 200 || status >= 300) return;
        const session = parseAgentSession(payload);
        if (session?.title) void sessions.renamed(workspaceId, session.id, session.title);
      },
    };
  }
  if (method === 'DELETE' && sessionId && !action) {
    return { onStatus: status => { if (status >= 200 && status < 300) void sessions.removed(workspaceId, sessionId); } };
  }
  if (method === 'POST' && sessionId && action === '/prompt_async') {
    let model: string | null = null;
    return {
      onRequest: payload => { model = parseAgentModel(payload); },
      onStatus: status => { if (status >= 200 && status < 300) void sessions.prompted(workspaceId, sessionId, model); },
    };
  }
  return undefined;
}

function proxyAgentHostUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, path: string, base: string, token: string): void {
  const target = new URL(base);
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  const headers: Record<string, string | string[] | undefined> = {
    ...request.headers,
    host: target.host,
    authorization: `Bearer ${token}`,
  };
  delete headers.cookie;
  let upstream: Duplex;
  const onConnect = () => {
    const lines = [`${request.method} ${path} HTTP/${request.httpVersion}`];
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) lines.push(`${key}: ${item}`);
      else lines.push(`${key}: ${value}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  };
  upstream = target.protocol === 'https:'
    ? tlsConnect({ host: target.hostname, port }, onConnect)
    : netConnect({ host: target.hostname, port }, onConnect);
  upstream.on('error', () => socket.destroy());
  upstream.on('close', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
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

function pathParam(value: string): string {
  try { return decodeURIComponent(value); }
  catch { throw new HttpError(400, 'Invalid path parameter.'); }
}

function sessionToken(request: IncomingMessage): string | null {
  const header = request.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== sessionCookie) continue;
    try { return decodeURIComponent(rest.join('=')); }
    catch { return null; }
  }
  return null;
}

function requestMeta(request: IncomingMessage): AuthRequestMeta {
  return {
    ip: request.socket.remoteAddress ?? '',
    userAgent: String(request.headers['user-agent'] ?? ''),
  };
}

function authPublicPath(pathname: string): boolean {
  return pathname === '/api/status' || pathname.startsWith('/api/auth/') || pathname === '/api/internal/secrets/shared';
}

function requiredCapability(method: string | undefined, pathname: string): ForgeCapability {
  if (pathname.startsWith('/api/admin/')) return 'admin';
  if (pathname === '/api/config' || pathname.startsWith('/api/config/')) return 'admin';
  if (pathname.startsWith('/api/github/oauth/')) return 'write';
  if (pathname === '/api/central-chats' || pathname.startsWith('/api/central-chats/')) return 'admin';
  // Linking chats and freeing another chat's task is owner/admin.
  if (/^\/api\/ledger\/tasks\/[^/]+\/(link|claim|release)$/.test(pathname)) return 'admin';
  if (pathname === '/api/secrets' || pathname.startsWith('/api/secrets/') || pathname === '/api/vault' || pathname.startsWith('/api/vault/')) return 'secrets';
  if (pathname === '/api/calendar' || pathname.startsWith('/api/calendar/')) return method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : 'write';
  if (pathname === '/api/releases' || pathname.startsWith('/api/releases/')) {
    return /^\/api\/releases\/[0-9a-f-]{36}\/(approve|reject)$/.test(pathname) ? 'owner' : 'admin';
  }
  if (pathname === '/api/hostops' || pathname.startsWith('/api/hostops/')) {
    return /^\/api\/hostops\/[0-9a-f-]{36}\/(approve|reject)$/.test(pathname) ? 'owner' : 'admin';
  }
  if (pathname === '/api/browser-prod' || pathname.startsWith('/api/browser-prod/')) {
    return /^\/api\/browser-prod\/[0-9a-f-]{36}\/(approve|reject)$/.test(pathname) ? 'owner' : 'admin';
  }
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return 'read';
  return 'write';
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

interface SecretReader {
  environments(): Promise<Array<{ id: string; name: string }>>;
  secrets(environmentId: string): Promise<Array<{ id: string; key: string }>>;
  revealSecret(secretId: string): Promise<{ value: string }>;
}

export function createAgentProviderAuth(secrets: SecretReader | undefined): () => Promise<ProviderAuth | null> {
  return async () => {
    if (!secrets) return null;
    try {
      const forge = (await secrets.environments()).find(environment => environment.name.toLowerCase() === 'forge');
      if (!forge) return null;
      const secret = (await secrets.secrets(forge.id)).find(item => item.key === 'DEEP_INFRA_API_KEY');
      if (!secret) return null;
      const value = (await secrets.revealSecret(secret.id)).value;
      if (!value) return null;
      return { providerId: 'deepinfra', apiKey: value };
    } catch {
      console.warn('agent provider auth lookup failed; creating the workspace without provider auth.');
      return null;
    }
  };
}

export function createApp(options: { dbPath: string; modelPath?: string; webRoot?: string; publicSiteRoot?: string; namedModelStorage?: 'file' | 'sqlite'; backlogStore?: BacklogStore; authStore?: AuthPersistence; env?: NodeJS.ProcessEnv; secretsKeyPath?: string; eventSink?: EventSink; releaseOptions?: ReleaseServiceOptions; hostopsOptions?: HostopsServiceOptions; autonomy?: AutonomyPolicy; autonomyAuditLog?: AutonomyAuditLog }) {
  const sqliteModels = options.namedModelStorage === 'sqlite';
  const env = options.env ?? process.env;
  const backlogEnvironment = resolveBacklogEnvironment(env.ENVIRONMENT);
  const canShare = backlogEnvironment === 'prod';
  const secretsKeyPath = options.secretsKeyPath ?? env.SECRETS_KEY_PATH ?? resolve(dirname(options.dbPath), 'secrets.key');
  if (options.backlogStore?.secrets) assertSecretsKeyAllowed(backlogEnvironment, secretsKeyPath);
  const publicOrigins = configuredPublicOrigins(env);
  const agentOrigin = configuredAgentOrigin(env);
  if (agentOrigin && !publicOrigins.includes(agentOrigin)) publicOrigins.push(agentOrigin);
  const agentHost = agentOrigin ? new URL(agentOrigin).host : '';
  const store = openStore(options.dbPath, sqliteModels, {
    sink: options.eventSink,
    environment: backlogEnvironment,
  });
  const backlog: BacklogStore = options.backlogStore ?? store;
  async function resolveAgentTask(value: string): Promise<{ id: string; task: Task | null }> {
    if (value.length === 36) return { id: id(value), task: null };
    if (value.length < 8) throw new HttpError(404, 'Task not found.');
    const prefix = value.toLowerCase();
    const tasks = await backlog.tasks();
    const matches = tasks.filter(task => task.id.toLowerCase().startsWith(prefix));
    if (matches.length === 0) throw new HttpError(404, 'Task not found.');
    if (matches.length > 1) throw new HttpError(400, 'Ambiguous task id prefix; provide more characters.');
    return { id: matches[0]!.id, task: matches[0]! };
  }
  const modelPath = options.modelPath ?? resolve(root, 'data/models/model.json');
  const namedModelStore = openNamedModelStore(modelPath, { documents: store.modelDocuments?.graphs });
  const modelStore = openModelStore(modelPath, namedModelStore);
  const github = createGitHubService({
    env,
    auth: backlog.githubAuth,
    keyPath: resolve(dirname(options.dbPath), 'github-auth.key'),
  });
  const secrets = backlog.secrets
    ? new SecretsService(backlog.secrets, {
        keyPath: secretsKeyPath,
        canShare,
      })
    : undefined;
  const config = backlog.config ? new ConfigService(backlog.config) : undefined;
  const sharedSecretsSync = secrets && !canShare
    ? createSharedSecretsSync(secrets, {
        prodApiUrl: env.PROD_API_URL,
        token: env.RELEASE_SERVICE_TOKEN,
        timeoutMs: 2000,
      })
    : undefined;
  const autonomy = options.autonomy ?? createAutonomyPolicy(env);
  const autonomyAuditLog = options.autonomyAuditLog ?? createAutonomyAuditLog(autonomyAuditLogPath(env));
  const releaseClient = new ReleaseServiceClient({
    baseUrl: env.RELEASE_SERVICE_URL,
    token: env.RELEASE_SERVICE_TOKEN,
  });
  const releases = backlog.release
    ? new ReleaseService(backlog.release, releaseClient, options.releaseOptions)
    : undefined;
  if (releases) {
    void releases.reconcile().catch(error => {
      console.error('release reconcile failed:', error instanceof Error ? error.message : String(error));
    });
  }
  const hostopsClient = new HostopsServiceClient({
    baseUrl: env.HOSTOPS_SERVICE_URL,
    token: env.HOSTOPS_SERVICE_TOKEN,
  });
  const hostops = backlog.hostops
    ? new HostopsService(backlog.hostops, hostopsClient, {
        ...options.hostopsOptions,
        autonomy: options.hostopsOptions?.autonomy ?? autonomy,
        autonomyAuditLog: options.hostopsOptions?.autonomyAuditLog ?? autonomyAuditLog,
      })
    : undefined;
  const browserClient = new BrowserServiceClient({
    baseUrl: env.BROWSER_SERVICE_URL,
    token: env.BROWSER_SERVICE_TOKEN,
  });
  const browserProd = backlog.browserProd
    ? new BrowserProdService(backlog.browserProd, browserClient, releaseClient)
    : undefined;
  async function agentSecretFiles(): Promise<Record<string, string>> {
    if (!secrets) return {};
    const environments = await secrets.environments();
    const forge = environments.find(environment => environment.name.toLowerCase() === 'forge');
    if (!forge) return {};
    const wanted: Record<string, string> = {
      GITHUB_TOKEN: 'github-token',
      GITHUB_PUSH_TOKEN: 'github-push-token',
      FORGE_ACCESS_CLIENT_ID: 'forge-access-client-id',
      FORGE_ACCESS_CLIENT_SECRET: 'forge-access-client-secret',
      FORGE_AGENT_TOKEN: 'forge-agent-token',
    };
    const files: Record<string, string> = {};
    for (const secret of await secrets.secrets(forge.id)) {
      const name = wanted[secret.key];
      if (!name) continue;
      files[name] = (await secrets.revealSecret(secret.id)).value;
    }
    return files;
  }
  async function agentSecretFilesForWorkspace(): Promise<Record<string, string>> {
    if (sharedSecretsSync) {
      try {
        await sharedSecretsSync.sync({ actor: 'workspace' });
      } catch (error) {
        console.warn('shared secret sync before workspace creation failed:', error instanceof Error ? error.message : String(error));
      }
    }
    return agentSecretFiles();
  }
  const agentHostUrl = env.AGENT_HOST_URL?.trim() ?? '';
  const agentHostToken = env.AGENT_HOST_TOKEN?.trim() ?? '';
  const agentHostClient = agentHostUrl && agentHostToken ? new AgentHostClient(agentHostUrl, agentHostToken) : undefined;
  const agentWorkspacesEnabled = env.AGENT_WORKSPACES_ENABLED === 'true';
  const agentDefaultRepo = env.AGENT_DEFAULT_REPO === undefined
    ? undefined
    : env.AGENT_DEFAULT_REPO.trim() || null;
  const agentWorkspaces: AgentWorkspaceService | undefined = agentHostClient
    ? createAgentWorkspaceService(backlog.agentWorkspaces, agentHostClient, agentDefaultRepo, agentSecretFilesForWorkspace, async () => {
        try { return await github.token(); } catch { return ''; }
      }, createAgentProviderAuth(secrets))
    : undefined;
  const agentSessions = createAgentSessionService(backlog.agentSessions);
  function requireAgentWorkspaces(): AgentWorkspaceService {
    if (!agentWorkspaces) throw new HttpError(503, 'Agent workspaces are not configured.');
    return agentWorkspaces;
  }
  // Chats and tasks shared many-to-many, with one editing chat per task. Off by default.
  const centralSessions = env.AGENT_CENTRAL_SESSIONS === '1';
  function requireSharedLedger() {
    if (!backlog.ledger) throw new HttpError(503, 'The session ledger requires the Neo4j store.');
    return sharedLedger(backlog.ledger);
  }
  /** Reads go through the sharing rules when they are on, and are untouched otherwise. */
  function ledgerReader() {
    return centralSessions ? requireSharedLedger() : requireLedger();
  }
  function requireLedger() {
    if (!backlog.ledger) throw new HttpError(503, 'The session ledger requires the Neo4j store.');
    return backlog.ledger;
  }
  const vault = backlog.vault ? new VaultService(backlog.vault) : undefined;
  const authPersistence = options.authStore ?? backlog.auth;
  const authDisabled = env.AUTH_MODE === 'off';
  const authEnabled = Boolean(authPersistence) && !authDisabled;
  const sessionTtlHours = Number(env.SESSION_TTL_HOURS ?? 12);
  if (!Number.isFinite(sessionTtlHours) || sessionTtlHours <= 0 || sessionTtlHours > 24 * 365) {
    throw new Error('SESSION_TTL_HOURS must be a positive number of hours.');
  }
  const sessionTtlMs = sessionTtlHours * 60 * 60 * 1000;
  const auth = authPersistence ? new AuthService({ persistence: authPersistence, sessionTtlMs }) : undefined;
  function requireAuth() {
    if (!auth) throw new HttpError(503, 'User management requires the Neo4j store.');
    return auth;
  }
  function setSessionCookie(response: ServerResponse, request: IncomingMessage, token: string) {
    const secure = requestProtocol(request) === 'https' || env.COOKIE_SECURE === 'true';
    response.setHeader('Set-Cookie', `${sessionCookie}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(sessionTtlMs / 1000)}${secure ? '; Secure' : ''}`);
  }
  function clearSessionCookie(response: ServerResponse, request: IncomingMessage) {
    const secure = requestProtocol(request) === 'https' || env.COOKIE_SECURE === 'true';
    response.setHeader('Set-Cookie', `${sessionCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
  }
  const webRoot = resolve(options.webRoot ?? resolve(root, 'apps/web/dist'));
  const publicSiteRoot = resolve(options.publicSiteRoot ?? resolve(root, 'site'));
  const publicSiteHosts = new Set((env.PUBLIC_SITE_HOSTS ?? 'thelucelab.com,www.thelucelab.com')
    .split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
  for (const siteHost of publicSiteHosts) {
    const origin = `https://${siteHost}`;
    if (!publicOrigins.includes(origin)) publicOrigins.push(origin);
  }
  async function servePublicSite(request: IncomingMessage, response: ServerResponse, url: URL) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' });
      response.end();
      return;
    }
    let pathname: string;
    try { pathname = decodeURIComponent(url.pathname); }
    catch { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end('Bad request'); return; }
    if (pathname === '/settings') {
      response.writeHead(302, { Location: '/profile', 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    const publicAsset = pathname === '/login' || pathname === '/login.html' || pathname === '/login.js'
      || pathname === '/styles.css' || pathname === '/main.js' || pathname === '/links.js' || pathname === '/mark.svg';
    if (!publicAsset && authEnabled && auth) {
      let user: Awaited<ReturnType<AuthService['authenticate']>> = null;
      try { user = await auth.authenticate(sessionToken(request)); }
      catch { user = null; }
      if (!user) {
        response.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (user.mustChangePassword && pathname !== '/profile' && pathname !== '/profile.js') {
        response.writeHead(302, { Location: '/profile', 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
    }
    const relative = pathname === '/' ? 'index.html'
      : pathname === '/login' ? 'login.html'
        : pathname === '/profile' ? 'profile.html'
          : pathname === '/calendar' ? 'calendar.html'
            : pathname.replace(/^\/+/, '');
    const file = resolve(publicSiteRoot, relative);
    if (file !== publicSiteRoot && !file.startsWith(publicSiteRoot + sep)) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }
    try {
      const content = await readFile(file);
      response.writeHead(200, {
        'Content-Type': mime[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found');
    }
  }
  function requireVault() {
    if (!vault) throw new HttpError(503, 'The password vault requires the Neo4j store.');
    return vault;
  }
  function requireSecrets() {
    if (!secrets) throw new HttpError(503, 'Secrets require the Neo4j store.');
    return secrets;
  }
  function requireConfig() {
    if (!config) throw new HttpError(503, 'OpenCode config requires the Neo4j store.');
    return config;
  }
  function hostHeader(request: IncomingMessage): string {
    return String(request.headers.host ?? '');
  }
  function internalHostAllowed(host: string): boolean {
    return /^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host);
  }
  function loopbackRemoteAddress(address: string | undefined): boolean {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  }
  function forwardedHeadersPresent(request: IncomingMessage): boolean {
    return request.headers['x-forwarded-for'] !== undefined || request.headers['x-forwarded-host'] !== undefined;
  }
  async function auditInternalExportDenied(request: IncomingMessage, action: string): Promise<void> {
    if (!secrets) return;
    try {
      await secrets.audit({
        actor: 'dev-sync',
        environmentId: null,
        action,
        keyCount: 0,
        ip: request.socket.remoteAddress ?? '',
        userAgent: String(request.headers['user-agent'] ?? '').slice(0, 500),
      });
    } catch (error) {
      console.warn('shared secret export denial audit failed:', error instanceof Error ? error.message : String(error));
    }
  }
  function requireReleaseServiceToken(request: IncomingMessage): void {
    const expected = env.RELEASE_SERVICE_TOKEN?.trim() ?? '';
    if (!expected) throw new HttpError(503, 'Shared secret export is not configured.');
    const header = request.headers.authorization ?? '';
    if (!header.startsWith('Bearer ')) throw new HttpError(401, 'Release service token is required.');
    const provided = Buffer.from(header.slice('Bearer '.length).trim());
    const expectedBytes = Buffer.from(expected);
    if (provided.length !== expectedBytes.length || !timingSafeEqual(provided, expectedBytes)) {
      throw new HttpError(401, 'Release service token is required.');
    }
  }
  function requireCalendar() {
    if (!backlog.calendar) throw new HttpError(503, 'The calendar requires the Neo4j store.');
    return backlog.calendar;
  }
  function requireReleases() {
    if (!releases) throw new HttpError(503, 'Release requests require the Neo4j store.');
    return releases;
  }
  function userReleaseActor(user: ForgeUserRecord | null) {
    return { type: 'user' as const, id: user?.id ?? 'anonymous', label: user?.username ?? 'anonymous' };
  }
  function tokenReleaseActor(record: { id: string; name: string }) {
    return { type: 'token' as const, id: record.id, label: record.name };
  }
  function requireHostops() {
    if (!hostops) throw new HttpError(503, 'Host operation requests require the Neo4j store.');
    return hostops;
  }
  function userHostActor(user: ForgeUserRecord | null) {
    return { type: 'user' as const, id: user?.id ?? 'anonymous', label: user?.username ?? 'anonymous' };
  }
  function tokenHostActor(record: { id: string; name: string }) {
    return { type: 'token' as const, id: record.id, label: record.name };
  }
  function requireBrowserProd() {
    if (!browserProd) throw new HttpError(503, 'Prod browser requests require the Neo4j store.');
    return browserProd;
  }
  function userBrowserProdActor(user: ForgeUserRecord | null) {
    return { type: 'user' as const, id: user?.id ?? 'anonymous', label: user?.username ?? 'anonymous' };
  }
  function tokenBrowserProdActor(record: { id: string; name: string }) {
    return { type: 'token' as const, id: record.id, label: record.name };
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
  async function uiConfigAudit(request: IncomingMessage, action: string, keyCount = 0) {
    await requireSecrets().audit({
      actor: 'ui',
      environmentId: null,
      action,
      keyCount,
      ip: request.socket.remoteAddress ?? '',
      userAgent: String(request.headers['user-agent'] ?? '').slice(0, 500),
    });
  }
  const liveClients = new Set<ServerResponse>();
  const liveHeartbeat = setInterval(() => {
    for (const client of liveClients) {
      try { client.write(': ping\n\n'); }
      catch { liveClients.delete(client); }
    }
  }, 25_000);
  liveHeartbeat.unref();
  function broadcast(domains: LiveDomain[], path: string) {
    if (!domains.length) return;
    const payload = `event: change\ndata: ${JSON.stringify({ domains, path, at: new Date().toISOString() })}\n\n`;
    for (const client of liveClients) {
      try { client.write(payload); }
      catch { liveClients.delete(client); }
    }
  }
  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(request.url || '/', 'http://localhost');
      const host = requestHost(request);
      const hostname = host.split(':')[0]!.toLowerCase();
      if (publicSiteHosts.has(hostname) && !url.pathname.startsWith('/api/')) {
        await servePublicSite(request, response, url);
        return;
      }
      protect(request, publicOrigins);
      const publicAccess = publicRequest(request, publicOrigins);
      const method = request.method;
      const onAgentHost = Boolean(agentHost && host === agentHost);
      const onLocalHost = localHost(host);
      if (url.pathname.startsWith('/api/agent/')) {
        if (!onAgentHost && !onLocalHost) throw new HttpError(404, 'API route not found.');
      } else if (onAgentHost) {
        throw new HttpError(404, 'API route not found.');
      }
      if (publicSiteHosts.has(hostname) && url.pathname.startsWith('/api/')) {
        const allowed = new Set(['/api/auth/status', '/api/auth/login', '/api/auth/logout', '/api/auth/me', '/api/auth/password', '/api/auth/profile']);
        if (!allowed.has(url.pathname) && url.pathname !== '/api/calendar' && !url.pathname.startsWith('/api/calendar/')) throw new HttpError(404, 'API route not found.');
      }
      const meta = requestMeta(request);
      if (url.pathname === '/api/auth/status' && method === 'GET') {
        if (!auth) return json(response, 200, { enabled: false, setupRequired: false, user: null });
        const status = await auth.status(sessionToken(request));
        return json(response, 200, { ...status, enabled: authEnabled });
      }
      if (url.pathname === '/api/auth/setup' && method === 'POST') {
        const result = await requireAuth().setup(await body(request), meta);
        setSessionCookie(response, request, result.token);
        return json(response, 201, { user: result.user });
      }
      if (url.pathname === '/api/auth/login' && method === 'POST') {
        const result = await requireAuth().login(await body(request), meta);
        setSessionCookie(response, request, result.token);
        return json(response, 200, { user: result.user });
      }
      if (url.pathname === '/api/auth/logout' && method === 'POST') {
        if (auth) await auth.logout(sessionToken(request), meta);
        clearSessionCookie(response, request);
        return json(response, 200, { ok: true });
      }
      if (url.pathname === '/api/auth/me' && method === 'GET') {
        if (!authEnabled) return json(response, 200, { enabled: false, user: null });
        return json(response, 200, { enabled: true, user: await requireAuth().me(sessionToken(request)) });
      }
      if (url.pathname === '/api/auth/password' && method === 'POST') {
        const result = await requireAuth().changePassword(sessionToken(request), await body(request), meta);
        setSessionCookie(response, request, result.token);
        return json(response, 200, { user: result.user });
      }
      if (url.pathname === '/api/auth/profile' && method === 'PATCH') {
        const user = await requireAuth().updateProfile(sessionToken(request), await body(request), meta);
        return json(response, 200, { user });
      }
      const isApiPath = url.pathname === '/api' || url.pathname.startsWith('/api/');
      const protectedPath = url.pathname.startsWith('/preview/') || (isApiPath && !url.pathname.startsWith('/api/agent/') && !authPublicPath(url.pathname));
      let currentUser: ForgeUserRecord | null = null;
      if (authEnabled && protectedPath) {
        currentUser = await requireAuth().authenticate(sessionToken(request));
        if (!currentUser) throw new HttpError(401, 'Sign in to continue.');
        if (currentUser.mustChangePassword) throw new HttpError(403, 'Change your password to continue.');
        requireAuth().requireCapability(currentUser, requiredCapability(method, url.pathname));
      }
      if (url.pathname === '/api/admin/users' && (method === 'GET' || method === 'POST')) {
        const actor = currentUser ?? await requireAuth().requireUser(sessionToken(request));
        if (method === 'GET') {
          requireAuth().requireCapability(actor, 'admin');
          return json(response, 200, { users: await requireAuth().listUsers() });
        }
        return json(response, 201, { user: await requireAuth().createUser(actor, await body(request), meta) });
      }
      const adminPasswordMatch = /^\/api\/admin\/users\/([0-9a-f-]{36})\/password$/.exec(url.pathname);
      if (adminPasswordMatch && method === 'POST') {
        const actor = currentUser ?? await requireAuth().requireUser(sessionToken(request));
        await requireAuth().resetPassword(actor, adminPasswordMatch[1]!, await body(request), meta);
        return json(response, 204);
      }
      const adminSessionsMatch = /^\/api\/admin\/users\/([0-9a-f-]{36})\/sessions$/.exec(url.pathname);
      if (adminSessionsMatch && method === 'GET') {
        const actor = currentUser ?? await requireAuth().requireUser(sessionToken(request));
        return json(response, 200, { sessions: await requireAuth().listSessions(actor, adminSessionsMatch[1]!) });
      }
      const adminRevokeMatch = /^\/api\/admin\/users\/([0-9a-f-]{36})\/sessions\/revoke$/.exec(url.pathname);
      if (adminRevokeMatch && method === 'POST') {
        const actor = currentUser ?? await requireAuth().requireUser(sessionToken(request));
        await requireAuth().revokeSessions(actor, adminRevokeMatch[1]!, meta);
        return json(response, 204);
      }
      const adminUserMatch = /^\/api\/admin\/users\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (adminUserMatch && method === 'PATCH') {
        const actor = currentUser ?? await requireAuth().requireUser(sessionToken(request));
        return json(response, 200, { user: await requireAuth().updateUser(actor, adminUserMatch[1]!, await body(request), meta) });
      }
      if (url.pathname === '/api/admin/audit' && method === 'GET') {
        const actor = currentUser ?? await requireAuth().requireUser(sessionToken(request));
        requireAuth().requireCapability(actor, 'admin');
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
        return json(response, 200, { audit: await requireAuth().audits(limit) });
      }
      if (url.pathname === '/api/events' && method === 'GET') {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        response.write('retry: 3000\n\n');
        response.write('event: ready\ndata: {}\n\n');
        liveClients.add(response);
        response.on('close', () => { liveClients.delete(response); });
        return;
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
      if (url.pathname === '/api/ledger/sessions' && method === 'GET') {
        json(response, 200, { sessions: await ledgerReader().listSessions(validateLedgerFilter(url.searchParams, 'session')) });
        return;
      }
      const ledgerSessionMatch = /^\/api\/ledger\/sessions\/([^/]+)$/.exec(url.pathname);
      if (ledgerSessionMatch && method === 'GET') {
        json(response, 200, { session: await ledgerReader().getSession(pathParam(ledgerSessionMatch[1]!)) });
        return;
      }
      if (url.pathname === '/api/ledger/tasks' && method === 'GET') {
        json(response, 200, { tasks: await ledgerReader().listTasks(validateLedgerFilter(url.searchParams, 'task')) });
        return;
      }
      if (centralSessions && /^\/api\/central-chats(\/|$)/.test(url.pathname)) {
        if (!agentHostClient) throw new HttpError(503, 'The agent host is not configured.');
        const chats = centralChats(agentHostClient, requireSharedLedger());
        const match = /^\/api\/central-chats\/([0-9a-f-]{36})(?:\/(messages|reply|stop))?$/.exec(url.pathname);
        if (url.pathname === '/api/central-chats' && method === 'GET') return json(response, 200, { chats: await chats.list() });
        if (url.pathname === '/api/central-chats' && method === 'POST') {
          return json(response, 201, { chat: await chats.create(await body(request, 64 * 1024)) });
        }
        if (match && !match[2] && method === 'GET') return json(response, 200, await chats.get(match[1]!));
        if (match?.[2] && method === 'POST') {
          const action = match[2] as 'messages' | 'reply' | 'stop';
          return json(response, 200, { chat: await chats.act(match[1]!, action, await body(request, 64 * 1024)) });
        }
        throw new HttpError(404, 'API route not found.');
      }
      const ledgerShareMatch = centralSessions
        ? /^\/api\/ledger\/tasks\/([^/]+)\/(link|claim|release)$/.exec(url.pathname) : null;
      if (ledgerShareMatch && method === 'POST') {
        const id = pathParam(ledgerShareMatch[1]!);
        const input = await body(request) as { sessionId?: unknown; force?: unknown };
        const ledger = requireSharedLedger();
        const task = ledgerShareMatch[2] === 'release'
          ? await ledger.release(id, input?.force === true ? null : validateChatDetails(input).sessionId)
          : await ledger[ledgerShareMatch[2] as 'link' | 'claim'](id, validateChatDetails(input));
        json(response, 200, { task });
        return;
      }
      const ledgerTaskMatch = /^\/api\/ledger\/tasks\/([^/]+)$/.exec(url.pathname);
      if (ledgerTaskMatch && method === 'GET') {
        json(response, 200, { task: await ledgerReader().getTask(pathParam(ledgerTaskMatch[1]!)) });
        return;
      }
      if (agentWorkspacesEnabled && url.pathname === '/api/agents' && method === 'GET') {
        json(response, 200, await requireAgentWorkspaces().list());
        return;
      }
      if (agentWorkspacesEnabled && url.pathname === '/api/agents' && method === 'POST') {
        const input = await body(request) as {
          name?: unknown;
          description?: unknown;
          repo?: { fullName?: unknown; branch?: unknown };
          repos?: unknown;
          harnessRepo?: unknown;
          harnessRepoFullName?: unknown;
          harnessRepoBranch?: unknown;
          taskId?: unknown;
          taskSlug?: unknown;
        };
        let repos: Array<{ fullName?: string; branch?: string }> | undefined;
        if (input.repos !== undefined) {
          if (!Array.isArray(input.repos)) throw new HttpError(400, 'Repositories must be an array.');
          repos = input.repos.map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) throw new HttpError(400, 'Repository is invalid.');
            const repo = item as { fullName?: unknown; branch?: unknown };
            return {
              ...(typeof repo.fullName === 'string' ? { fullName: repo.fullName } : {}),
              ...(typeof repo.branch === 'string' ? { branch: repo.branch } : {}),
            };
          });
        }
        if (input.harnessRepo !== undefined && typeof input.harnessRepo !== 'string') {
          throw new HttpError(400, 'Harness repository must be a string.');
        }
        if (input.harnessRepoFullName !== undefined && typeof input.harnessRepoFullName !== 'string') {
          throw new HttpError(400, 'Harness repository must be a string.');
        }
        if (input.harnessRepoBranch !== undefined && typeof input.harnessRepoBranch !== 'string') {
          throw new HttpError(400, 'Harness branch must be a string.');
        }
        const explicitHarness = typeof input.harnessRepo === 'string' ? input.harnessRepo : undefined;
        const aliasHarness = typeof input.harnessRepoFullName === 'string' ? input.harnessRepoFullName : undefined;
        const harnessRepo = explicitHarness ?? aliasHarness;
        const harnessRepoBranch = typeof input.harnessRepoBranch === 'string' ? input.harnessRepoBranch : undefined;
        if (repos !== undefined && explicitHarness === undefined && aliasHarness?.trim()
          && !repos.some(repo => repo.fullName?.trim().toLowerCase() === aliasHarness.trim().toLowerCase())) {
          repos = [{ fullName: aliasHarness, ...(harnessRepoBranch ? { branch: harnessRepoBranch } : {}) }, ...repos];
        }
        if (repos !== undefined && repos.length > 6) {
          throw new HttpError(400, 'At most 6 repositories are supported.');
        }
        json(response, 201, {
          workspace: await requireAgentWorkspaces().create({
            name: typeof input.name === 'string' ? input.name : '',
            ...(typeof input.description === 'string' ? { description: input.description } : {}),
            ...(input.repo === null ? { repo: null } : input.repo && typeof input.repo === 'object' ? {
              repo: {
                ...(typeof input.repo.fullName === 'string' ? { fullName: input.repo.fullName } : {}),
                ...(typeof input.repo.branch === 'string' ? { branch: input.repo.branch } : {}),
              },
            } : {}),
            ...(repos !== undefined ? { repos } : {}),
            ...(harnessRepo ? { harnessRepo } : {}),
            ...(typeof input.taskId === 'string' ? { taskId: input.taskId } : {}),
            ...(typeof input.taskSlug === 'string' ? { taskSlug: input.taskSlug } : {}),
          }),
        });
        return;
      }
      const agentWorkspaceLogMatch = agentWorkspacesEnabled
        ? /^\/api\/agents\/([0-9a-f-]{36})\/logs\/opencode$/.exec(url.pathname)
        : null;
      if (agentWorkspaceLogMatch) {
        if (method !== 'GET') throw new HttpError(404, 'API route not found.');
        const lines = agentLogLines(url.searchParams.get('lines'));
        json(response, 200, { log: await requireAgentWorkspaces().logs(agentWorkspaceLogMatch[1]!, lines) });
        return;
      }
      const agentWorkspaceMatch = agentWorkspacesEnabled
        ? /^\/api\/agents\/([0-9a-f-]{36})(?:\/(start|stop|open|cleanup|refresh))?$/.exec(url.pathname)
        : null;
      if (agentWorkspaceMatch) {
        const workspaceId = agentWorkspaceMatch[1]!;
        const action = agentWorkspaceMatch[2];
        if (!action && method === 'GET') {
          json(response, 200, { workspace: await requireAgentWorkspaces().get(workspaceId) });
          return;
        }
        if (!action && method === 'PATCH') {
          const input = await body(request) as { name?: unknown; description?: unknown };
          json(response, 200, {
            workspace: await requireAgentWorkspaces().update(workspaceId, {
              ...(typeof input.name === 'string' ? { name: input.name } : {}),
              ...(typeof input.description === 'string' ? { description: input.description } : {}),
            }),
          });
          return;
        }
        if (!action && method === 'DELETE') {
          await requireAgentWorkspaces().remove(workspaceId);
          json(response, 204);
          return;
        }
        if (action === 'start' && method === 'POST') {
          json(response, 200, { workspace: await requireAgentWorkspaces().start(workspaceId) });
          return;
        }
        if (action === 'stop' && method === 'POST') {
          json(response, 200, { workspace: await requireAgentWorkspaces().stop(workspaceId) });
          return;
        }
        if (action === 'open' && method === 'POST') {
          json(response, 200, { workspace: await requireAgentWorkspaces().open(workspaceId) });
          return;
        }
        if (action === 'refresh' && method === 'POST') {
          json(response, 200, await requireAgentWorkspaces().refresh(workspaceId));
          return;
        }
        if (action === 'cleanup' && method === 'POST') {
          const input = await body(request) as { mode?: unknown };
          if (input.mode !== 'merged' && input.mode !== 'abandon') {
            throw new HttpError(400, 'Cleanup mode must be merged or abandon.');
          }
          json(response, 200, { cleanup: await requireAgentWorkspaces().cleanup(workspaceId, input.mode) });
          return;
        }
      }
      if (agentWorkspacesEnabled && (url.pathname.startsWith('/api/agents/') || url.pathname.startsWith('/preview/'))) {
        if (!agentHostClient || !agentHostUrl) throw new HttpError(503, 'Agent workspaces are not configured.');
        proxyToAgentHost(request, response, url.pathname + url.search, agentHostUrl, agentHostToken, agentSessionCapture(url.pathname, method ?? 'GET', agentSessions));
        return;
      }
      if (url.pathname === '/api/internal/secrets/shared' && method === 'GET') {
        if (!canShare) throw new HttpError(404, 'API route not found.');
        if (forwardedHeadersPresent(request) || !internalHostAllowed(hostHeader(request)) || !loopbackRemoteAddress(request.socket.remoteAddress)) {
          await auditInternalExportDenied(request, 'export.denied.host');
          throw new HttpError(403, 'Only localhost is allowed.');
        }
        try {
          requireReleaseServiceToken(request);
        } catch (error) {
          await auditInternalExportDenied(request, 'export.denied.token');
          throw error;
        }
        const result = await requireSecrets().exportSharedSecrets();
        if (result.environment) {
          await requireSecrets().audit({
            actor: 'dev-sync',
            environmentId: result.environment.id,
            action: 'export',
            keyCount: result.secrets.length,
            ip: request.socket.remoteAddress ?? '',
            userAgent: String(request.headers['user-agent'] ?? '').slice(0, 500),
          });
        }
        json(response, 200, result);
        return;
      }
      if (url.pathname === '/api/secrets/status' && method === 'GET') {
        const lastSyncedAt = secrets ? await secrets.lastSharedSyncAt() : null;
        json(response, 200, { available: Boolean(secrets), canShare, lastSyncedAt });
        return;
      }
      if (url.pathname === '/api/secrets/sync' && method === 'POST') {
        if (canShare) throw new HttpError(400, 'Shared secret sync is only available in dev.');
        if (!sharedSecretsSync) throw new HttpError(503, 'Shared secret sync is not configured.');
        const result = await sharedSecretsSync.sync({ force: true, actor: 'dev-sync' });
        json(response, 200, result);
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
        if (method === 'GET') return json(response, 200, { secrets: await requireSecrets().secrets(environmentId), canShare });
        if (method === 'POST') {
          const input = await body(request, 128 * 1024) as { key?: unknown; value?: unknown; description?: unknown; shared?: unknown };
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
      if (secretsTokenMatch) {
        if (method === 'PATCH') {
          const input = await body(request) as { scopes?: unknown; environmentIds?: unknown };
          const updated = await requireSecrets().updateToken(secretsTokenMatch[1]!, { scopes: input.scopes, environmentIds: input.environmentIds });
          await requireSecrets().audit({ actor: 'ui', tokenId: updated.id, action: 'token.scopes.update', detail: updated.scopes.join(' '), keyCount: updated.scopes.length });
          json(response, 200, { token: updated });
          return;
        }
        if (method === 'DELETE') {
          await requireSecrets().deleteToken(secretsTokenMatch[1]!);
          await requireSecrets().audit({ actor: 'ui', tokenId: secretsTokenMatch[1]!, action: 'token.delete' });
          json(response, 204);
          return;
        }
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
          const input = await body(request, 128 * 1024) as { key?: unknown; value?: unknown; description?: unknown; shared?: unknown };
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
      if (url.pathname === '/api/config' && method === 'GET') {
        const bundle = await requireConfig().getConfig();
        await uiConfigAudit(request, 'config.get');
        json(response, 200, bundle);
        return;
      }
      if (url.pathname === '/api/config' && method === 'PUT') {
        const replace = url.searchParams.get('replace') === 'true';
        const result = await requireConfig().updateConfig(await body(request, 4 * 1024 * 1024), { replace });
        const entityCount = result.counts.agents + result.counts.builtinAgents + result.counts.skills
          + result.counts.workflows + result.counts.instructions + result.counts.models
          + result.counts.providers + result.counts.mcpServers;
        await uiConfigAudit(request, 'config.update', entityCount);
        json(response, 200, result);
        return;
      }
      if (url.pathname === '/api/config/assembled' && method === 'GET') {
        const result = await requireConfig().assembled();
        await uiConfigAudit(request, 'config.assembled', result.files.length);
        json(response, 200, result);
        return;
      }
      if (url.pathname === '/api/config/provider-models' && method === 'GET') {
        let providers: unknown[] = [];
        if (agentHostClient) {
          try {
            const workspaces = await agentHostClient.list();
            const running = workspaces.filter(workspace => workspace.status === 'running' && workspace.opencodePort > 0);
            for (const workspace of running) {
              try {
                const payload = await agentHostClient.providers(workspace.id) as { providers?: unknown } | null;
                providers = Array.isArray(payload?.providers) ? payload.providers : [];
                break;
              } catch {
                /* try the next running workspace */
              }
            }
          } catch {
            providers = [];
          }
        }
        json(response, 200, { providers });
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
      if (url.pathname === '/api/agent/backlog/projects' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const project = await backlog.createProject(projectInput(await body(request)));
        await agentAudit(record, request, 'backlog.project.create', null, 1);
        return json(response, 201, { project });
      }
      const agentProjectMatch = /^\/api\/agent\/backlog\/projects\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (agentProjectMatch && method === 'PATCH') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const project = await backlog.updateProject(id(agentProjectMatch[1]!), projectInput(await body(request)));
        await agentAudit(record, request, 'backlog.project.update', null, 1);
        return json(response, 200, { project });
      }
      if (url.pathname === '/api/agent/backlog/tags' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const tag = await backlog.createTag(tagInput(await body(request)) as TagInput);
        await agentAudit(record, request, 'backlog.tag.create', null, 1);
        return json(response, 201, { tag });
      }
      const agentTagMatch = /^\/api\/agent\/backlog\/tags\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (agentTagMatch && method === 'PATCH') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const tag = await backlog.updateTag(id(agentTagMatch[1]!), tagInput(await body(request), true));
        await agentAudit(record, request, 'backlog.tag.update', null, 1);
        return json(response, 200, { tag });
      }
      const agentTaskMatch = /^\/api\/agent\/backlog\/tasks\/([^/]+)$/.exec(url.pathname);
      if (agentTaskMatch && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:backlog');
        const resolved = await resolveAgentTask(agentTaskMatch[1]!);
        const task = resolved.task ?? (await backlog.tasks()).find(candidate => candidate.id === resolved.id);
        if (!task) throw new HttpError(404, 'Task not found.');
        await agentAudit(record, request, 'backlog.task.get', null, 1);
        return json(response, 200, { task });
      }
      if (url.pathname === '/api/agent/backlog/tasks' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const task = await backlog.createTask(taskInput(await body(request)));
        await agentAudit(record, request, 'backlog.task.create', null, 1);
        return json(response, 201, { task });
      }
      if (agentTaskMatch && method === 'PATCH') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const { id: taskId } = await resolveAgentTask(agentTaskMatch[1]!);
        const task = await backlog.updateTask(taskId, taskInput(await body(request), true));
        await agentAudit(record, request, 'backlog.task.update', null, 1);
        return json(response, 200, { task });
      }
      if (url.pathname === '/api/agent/ledger/sessions' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:backlog');
        const sessions = await ledgerReader().listSessions(validateLedgerFilter(url.searchParams, 'session'));
        await agentAudit(record, request, 'ledger.sessions.list', null, sessions.length);
        return json(response, 200, { sessions });
      }
      const agentLedgerSessionMatch = /^\/api\/agent\/ledger\/sessions\/([^/]+)$/.exec(url.pathname);
      if (agentLedgerSessionMatch && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:backlog');
        const session = await ledgerReader().getSession(pathParam(agentLedgerSessionMatch[1]!));
        await agentAudit(record, request, 'ledger.session.get', null, 1);
        return json(response, 200, { session });
      }
      if (url.pathname === '/api/agent/ledger/sessions' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const session = await requireLedger().upsertSession(validateLedgerSessionInput(await body(request)));
        await agentAudit(record, request, 'ledger.session.write', null, 1);
        return json(response, 201, { session });
      }
      if (agentLedgerSessionMatch && method === 'PATCH') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const current = await ledgerReader().getSession(pathParam(agentLedgerSessionMatch[1]!));
        const session = await requireLedger().upsertSession(validateLedgerSessionInput({
          ...current,
          ...(await body(request) as Record<string, unknown>),
          id: current.id,
        }));
        await agentAudit(record, request, 'ledger.session.update', null, 1);
        return json(response, 200, { session });
      }
      const agentShareMatch = centralSessions
        ? /^\/api\/agent\/ledger\/tasks\/([^/]+)\/(link|claim|release)$/.exec(url.pathname) : null;
      if (agentShareMatch && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const id = pathParam(agentShareMatch[1]!);
        // Agents can only free their own chat's task.
        const chat = validateChatDetails(await body(request));
        const ledger = requireSharedLedger();
        const action = agentShareMatch[2] as 'link' | 'claim' | 'release';
        const task = action === 'release' ? await ledger.release(id, chat.sessionId) : await ledger[action](id, chat);
        await agentAudit(record, request, `ledger.task.${action}`, null, 1);
        json(response, 200, { task });
        return;
      }
      if (url.pathname === '/api/agent/ledger/tasks' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:backlog');
        const tasks = await ledgerReader().listTasks(validateLedgerFilter(url.searchParams, 'task'));
        await agentAudit(record, request, 'ledger.tasks.list', null, tasks.length);
        return json(response, 200, { tasks });
      }
      const agentLedgerTaskMatch = /^\/api\/agent\/ledger\/tasks\/([^/]+)(?:\/(summary))?$/.exec(url.pathname);
      if (agentLedgerTaskMatch && method === 'GET' && !agentLedgerTaskMatch[2]) {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:backlog');
        const task = await ledgerReader().getTask(pathParam(agentLedgerTaskMatch[1]!));
        await agentAudit(record, request, 'ledger.task.get', null, 1);
        return json(response, 200, { task });
      }
      if (url.pathname === '/api/agent/ledger/tasks' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const input = validateLedgerTaskInput(await body(request));
        const task = centralSessions
          ? await requireSharedLedger().upsertTask(input)
          : await requireLedger().upsertTask(input);
        await agentAudit(record, request, 'ledger.task.write', null, 1);
        return json(response, 201, { task });
      }
      if (agentLedgerTaskMatch && method === 'PATCH' && !agentLedgerTaskMatch[2]) {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const raw = await body(request) as { sessionId?: unknown };
        const id = pathParam(agentLedgerTaskMatch[1]!);
        const patch = validateLedgerTaskPatch(raw);
        const writer = typeof raw.sessionId === 'string' ? raw.sessionId : null;
        const task = centralSessions
          ? await requireSharedLedger().updateTask(id, patch, writer)
          : await requireLedger().updateTask(id, patch);
        await agentAudit(record, request, 'ledger.task.update', null, 1);
        return json(response, 200, { task });
      }
      if (agentLedgerTaskMatch && method === 'PATCH' && agentLedgerTaskMatch[2] === 'summary') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:backlog');
        const raw = await body(request) as { sessionId?: unknown };
        const patch = validateLedgerTaskPatch(raw);
        if (!('summary' in patch)) throw new HttpError(400, 'Summary is required.');
        const id = pathParam(agentLedgerTaskMatch[1]!);
        const writer = typeof raw.sessionId === 'string' ? raw.sessionId : null;
        const task = centralSessions
          ? await requireSharedLedger().updateTask(id, patch, writer)
          : await requireLedger().updateTask(id, patch);
        await agentAudit(record, request, 'ledger.task.summary', null, 1);
        return json(response, 200, { task });
      }
      if (url.pathname === '/api/agent/models' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:models');
        const models = await namedModelStore.list();
        await agentAudit(record, request, 'models.list', null, models.length);
        json(response, 200, { models });
        return;
      }
      if (url.pathname === '/api/agent/models' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:models');
        const model = await namedModelStore.create(await body(request, MODEL_BODY_LIMIT));
        await agentAudit(record, request, 'models.create', null, 1);
        return json(response, 201, model);
      }
      const agentModelMatch = /^\/api\/agent\/models\/([^/]+)$/.exec(url.pathname);
      if (agentModelMatch && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:models');
        const model = await namedModelStore.read(agentModelMatch[1]!);
        await agentAudit(record, request, 'models.get', null, 1);
        json(response, 200, model);
        return;
      }
      if (agentModelMatch && method === 'PUT') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:models');
        const modelId = agentModelMatch[1]!;
        if (modelId === 'legacy') throw new HttpError(400, 'Agents cannot overwrite the legacy model.');
        const model = await namedModelStore.save(modelId, await body(request, MODEL_BODY_LIMIT));
        await agentAudit(record, request, 'models.save', null, 1);
        return json(response, 200, model);
      }
      if (url.pathname === '/api/agent/model' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:models');
        const model = await modelStore.read();
        await agentAudit(record, request, 'model.get', null, 1);
        json(response, 200, { model });
        return;
      }
      if (url.pathname === '/api/agent/config' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:config');
        const bundle = await requireConfig().getConfig();
        await agentAudit(record, request, 'config.get');
        json(response, 200, bundle);
        return;
      }
      if (url.pathname === '/api/agent/config' && method === 'PUT') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:config');
        const replace = url.searchParams.get('replace') === 'true';
        const result = await requireConfig().updateConfig(await body(request, 4 * 1024 * 1024), { replace });
        const entityCount = result.counts.agents + result.counts.builtinAgents + result.counts.skills
          + result.counts.workflows + result.counts.instructions + result.counts.models
          + result.counts.providers + result.counts.mcpServers;
        await agentAudit(record, request, 'config.update', null, entityCount);
        json(response, 200, result);
        return;
      }
      if (url.pathname === '/api/agent/config/assembled' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:config');
        const result = await requireConfig().assembled();
        await agentAudit(record, request, 'config.assembled', null, result.files.length);
        json(response, 200, result);
        return;
      }
      if (url.pathname === '/api/agent/config/seed' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'write:config');
        const result = await requireConfig().seed(await body(request, 4 * 1024 * 1024));
        const entityCount = result.counts.agents + result.counts.builtinAgents + result.counts.skills
          + result.counts.workflows + result.counts.instructions + result.counts.models
          + result.counts.providers + result.counts.mcpServers;
        await agentAudit(record, request, 'config.seed', null, entityCount);
        json(response, 200, result);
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
      if (url.pathname === '/api/agent/releases' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:release');
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
        const requests = await requireReleases().list(tokenReleaseActor(record), limit, meta);
        await agentAudit(record, request, 'release.list', null, requests.length);
        return json(response, 200, { requests });
      }
      const agentReleaseMatch = /^\/api\/agent\/releases\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (agentReleaseMatch && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:release');
        const release = await requireReleases().get(tokenReleaseActor(record), agentReleaseMatch[1]!, meta);
        await agentAudit(record, request, 'release.get', null, 1);
        return json(response, 200, { request: release });
      }
      const agentReleaseDecisionMatch = /^\/api\/agent\/releases\/([0-9a-f-]{36})\/(approve|reject)$/.exec(url.pathname);
      if (agentReleaseDecisionMatch && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'release:operate');
        const requestId = agentReleaseDecisionMatch[1]!;
        if (agentReleaseDecisionMatch[2] === 'approve') {
          const release = await requireReleases().approve(tokenReleaseActor(record), requestId, meta);
          await agentAudit(record, request, 'release.approve', null, 1);
          return json(response, 200, { request: release });
        }
        const release = await requireReleases().reject(tokenReleaseActor(record), requestId, await optionalBody(request), meta);
        await agentAudit(record, request, 'release.reject', null, 1);
        return json(response, 200, { request: release });
      }
      if (url.pathname === '/api/agent/releases/build' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'release:operate');
        const release = await requireReleases().build(tokenReleaseActor(record), await body(request), meta);
        await agentAudit(record, request, 'release.build', null, 1);
        return json(response, 200, { request: release });
      }
      if (url.pathname === '/api/agent/releases/promote' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'release:operate');
        const release = await requireReleases().promote(tokenReleaseActor(record), await body(request), meta);
        await agentAudit(record, request, 'release.promote', null, 1);
        return json(response, 200, { request: release });
      }
      if (url.pathname === '/api/agent/releases/rollback' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'release:operate');
        const release = await requireReleases().rollback(tokenReleaseActor(record), await body(request), meta);
        await agentAudit(record, request, 'release.rollback', null, 1);
        return json(response, 200, { request: release });
      }
      if (url.pathname === '/api/agent/hostops' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:host');
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
        const requests = await requireHostops().list(tokenHostActor(record), limit, meta);
        await agentAudit(record, request, 'hostops.list', null, requests.length);
        return json(response, 200, { requests });
      }
      if (url.pathname === '/api/agent/hostops/inventory' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:host');
        const inventory = await requireHostops().inventory(tokenHostActor(record), meta);
        await agentAudit(record, request, 'hostops.inventory', null, 0);
        return json(response, 200, { inventory });
      }
      if (url.pathname === '/api/agent/hostops/status' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:host');
        const status = await requireHostops().status(
          tokenHostActor(record),
          url.searchParams.get('host') ?? '',
          url.searchParams.get('unit') ?? '',
          meta,
        );
        await agentAudit(record, request, 'hostops.status', null, 1);
        return json(response, 200, { status });
      }
      if (url.pathname === '/api/agent/hostops/logs' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:host');
        const logs = await requireHostops().logs(
          tokenHostActor(record),
          url.searchParams.get('host') ?? '',
          url.searchParams.get('unit') ?? '',
          url.searchParams.get('lines') ?? undefined,
          url.searchParams.get('since') ?? undefined,
          meta,
        );
        await agentAudit(record, request, 'hostops.logs', null, 1);
        return json(response, 200, { logs });
      }
      if (url.pathname === '/api/agent/hostops/restart' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'host:operate');
        const hostRequest = await requireHostops().requestRestart(tokenHostActor(record), await body(request), meta);
        await agentAudit(record, request, 'hostops.restart.request', null, 1);
        return json(response, 200, { request: hostRequest });
      }
      const agentHostopMatch = /^\/api\/agent\/hostops\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (agentHostopMatch && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:host');
        const hostRequest = await requireHostops().get(tokenHostActor(record), agentHostopMatch[1]!, meta);
        await agentAudit(record, request, 'hostops.get', null, 1);
        return json(response, 200, { request: hostRequest });
      }
      const agentHostopDecisionMatch = /^\/api\/agent\/hostops\/([0-9a-f-]{36})\/(approve|reject)$/.exec(url.pathname);
      if (agentHostopDecisionMatch && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'host:operate');
        const requestId = agentHostopDecisionMatch[1]!;
        if (agentHostopDecisionMatch[2] === 'approve') {
          const hostRequest = await requireHostops().approve(tokenHostActor(record), requestId, meta);
          await agentAudit(record, request, 'hostops.approve', null, 1);
          return json(response, 200, { request: hostRequest });
        }
        const hostRequest = await requireHostops().reject(tokenHostActor(record), requestId, await optionalBody(request), meta);
        await agentAudit(record, request, 'hostops.reject', null, 1);
        return json(response, 200, { request: hostRequest });
      }
      if (url.pathname === '/api/agent/browser/open' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:browser');
        const result = await browserClient.open(browserOpenInput(await optionalBody(request)));
        await agentAudit(record, request, 'browser.open');
        return json(response, 200, result);
      }
      if (url.pathname === '/api/agent/browser/screenshot' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:browser');
        const result = await browserClient.screenshot(browserScreenshotInput(await optionalBody(request)));
        await agentAudit(record, request, 'browser.screenshot');
        return json(response, 200, result);
      }
      if (url.pathname === '/api/agent/browser/text' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:browser');
        const result = await browserClient.text(browserTextInput(await optionalBody(request)));
        await agentAudit(record, request, 'browser.text');
        return json(response, 200, result);
      }
      if (url.pathname === '/api/agent/browser/close' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:browser');
        const result = await browserClient.close(browserCloseInput(await optionalBody(request)));
        await agentAudit(record, request, 'browser.close');
        return json(response, 200, result);
      }
      if (url.pathname === '/api/agent/browser/click' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'browser:use');
        const result = await browserClient.click(browserClickInput(await optionalBody(request)));
        await agentAudit(record, request, 'browser.click');
        return json(response, 200, result);
      }
      if (url.pathname === '/api/agent/browser/fill' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'browser:use');
        const input = browserFillInput(await optionalBody(request, 256 * 1024));
        const result = await browserClient.fill(input);
        await agentAudit(record, request, 'browser.fill');
        return json(response, 200, redactFillResult(result, input.value));
      }
      if (url.pathname === '/api/agent/browser/sessions' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'read:browser');
        const result = await browserClient.sessions();
        await agentAudit(record, request, 'browser.sessions');
        return json(response, 200, result);
      }
      if (url.pathname === '/api/agent/browser/prod/open' && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'browser:prod');
        const browserRequest = await requireBrowserProd().requestOpen(
          tokenBrowserProdActor(record),
          await optionalBody(request),
          meta,
        );
        await agentAudit(record, request, 'browser.prod.request', null, 1);
        return json(response, 200, { request: browserRequest });
      }
      if (url.pathname === '/api/agent/browser/prod' && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'browser:prod');
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
        const requests = await requireBrowserProd().list(tokenBrowserProdActor(record), limit, meta);
        await agentAudit(record, request, 'browser.prod.list', null, requests.length);
        return json(response, 200, { requests });
      }
      const agentBrowserProdMatch = /^\/api\/agent\/browser\/prod\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (agentBrowserProdMatch && method === 'GET') {
        const record = await requireSecrets().authorize(bearerToken(request), 'browser:prod');
        const browserRequest = await requireBrowserProd().get(tokenBrowserProdActor(record), agentBrowserProdMatch[1]!, meta);
        await agentAudit(record, request, 'browser.prod.get', null, 1);
        return json(response, 200, { request: browserRequest });
      }
      const agentBrowserProdDecisionMatch = /^\/api\/agent\/browser\/prod\/([0-9a-f-]{36})\/(approve|reject)$/.exec(url.pathname);
      if (agentBrowserProdDecisionMatch && method === 'POST') {
        const record = await requireSecrets().authorize(bearerToken(request), 'browser:prod');
        const requestId = agentBrowserProdDecisionMatch[1]!;
        if (agentBrowserProdDecisionMatch[2] === 'approve') {
          const browserRequest = await requireBrowserProd().approve(tokenBrowserProdActor(record), requestId, meta);
          await agentAudit(record, request, 'browser.prod.approve', null, 1);
          return json(response, 200, { request: browserRequest });
        }
        const browserRequest = await requireBrowserProd().reject(tokenBrowserProdActor(record), requestId, await optionalBody(request), meta);
        await agentAudit(record, request, 'browser.prod.reject', null, 1);
        return json(response, 200, { request: browserRequest });
      }
      if (url.pathname === '/api/releases' && method === 'GET') {
        const user = currentUser ?? (authEnabled ? await requireAuth().requireUser(sessionToken(request)) : null);
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
        const requests = await requireReleases().list(userReleaseActor(user), limit, meta);
        return json(response, 200, { requests });
      }
      const releaseMatch = /^\/api\/releases\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (releaseMatch && method === 'GET') {
        const user = currentUser ?? (authEnabled ? await requireAuth().requireUser(sessionToken(request)) : null);
        const release = await requireReleases().get(userReleaseActor(user), releaseMatch[1]!, meta);
        return json(response, 200, { request: release });
      }
      const releaseDecisionMatch = /^\/api\/releases\/([0-9a-f-]{36})\/(approve|reject)$/.exec(url.pathname);
      if (releaseDecisionMatch && method === 'POST') {
        if (!authEnabled || !auth) throw new HttpError(403, 'Release approval requires an authenticated owner.');
        const user = currentUser ?? await requireAuth().requireUser(sessionToken(request));
        requireAuth().requireCapability(user, 'owner');
        const requestId = releaseDecisionMatch[1]!;
        if (releaseDecisionMatch[2] === 'approve') {
          const release = await requireReleases().approve(userReleaseActor(user), requestId, meta);
          return json(response, 200, { request: release });
        }
        const release = await requireReleases().reject(userReleaseActor(user), requestId, await optionalBody(request), meta);
        return json(response, 200, { request: release });
      }
      if (url.pathname === '/api/hostops' && method === 'GET') {
        const user = currentUser ?? (authEnabled ? await requireAuth().requireUser(sessionToken(request)) : null);
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
        const requests = await requireHostops().list(userHostActor(user), limit, meta);
        return json(response, 200, { requests });
      }
      if (url.pathname === '/api/hostops/inventory' && method === 'GET') {
        const user = currentUser ?? (authEnabled ? await requireAuth().requireUser(sessionToken(request)) : null);
        const inventory = await requireHostops().inventory(userHostActor(user), meta);
        return json(response, 200, { inventory });
      }
      if (url.pathname === '/api/hostops/status' && method === 'GET') {
        const user = currentUser ?? (authEnabled ? await requireAuth().requireUser(sessionToken(request)) : null);
        const status = await requireHostops().status(
          userHostActor(user),
          url.searchParams.get('host') ?? '',
          url.searchParams.get('unit') ?? '',
          meta,
        );
        return json(response, 200, { status });
      }
      if (url.pathname === '/api/hostops/logs' && method === 'GET') {
        const user = currentUser ?? (authEnabled ? await requireAuth().requireUser(sessionToken(request)) : null);
        const logs = await requireHostops().logs(
          userHostActor(user),
          url.searchParams.get('host') ?? '',
          url.searchParams.get('unit') ?? '',
          url.searchParams.get('lines') ?? undefined,
          url.searchParams.get('since') ?? undefined,
          meta,
        );
        return json(response, 200, { logs });
      }
      const hostopMatch = /^\/api\/hostops\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (hostopMatch && method === 'GET') {
        const user = currentUser ?? (authEnabled ? await requireAuth().requireUser(sessionToken(request)) : null);
        const hostRequest = await requireHostops().get(userHostActor(user), hostopMatch[1]!, meta);
        return json(response, 200, { request: hostRequest });
      }
      const hostopDecisionMatch = /^\/api\/hostops\/([0-9a-f-]{36})\/(approve|reject)$/.exec(url.pathname);
      if (hostopDecisionMatch && method === 'POST') {
        if (!authEnabled || !auth) throw new HttpError(403, 'Host operation approval requires an authenticated owner.');
        const user = currentUser ?? await requireAuth().requireUser(sessionToken(request));
        requireAuth().requireCapability(user, 'owner');
        const requestId = hostopDecisionMatch[1]!;
        if (hostopDecisionMatch[2] === 'approve') {
          const hostRequest = await requireHostops().approve(userHostActor(user), requestId, meta);
          return json(response, 200, { request: hostRequest });
        }
        const hostRequest = await requireHostops().reject(userHostActor(user), requestId, await optionalBody(request), meta);
        return json(response, 200, { request: hostRequest });
      }
      if (url.pathname === '/api/browser-prod' && method === 'GET') {
        const user = currentUser ?? (authEnabled ? await requireAuth().requireUser(sessionToken(request)) : null);
        const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
        const requests = await requireBrowserProd().list(userBrowserProdActor(user), limit, meta);
        return json(response, 200, { requests });
      }
      const browserProdMatch = /^\/api\/browser-prod\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (browserProdMatch && method === 'GET') {
        const user = currentUser ?? (authEnabled ? await requireAuth().requireUser(sessionToken(request)) : null);
        const browserRequest = await requireBrowserProd().get(userBrowserProdActor(user), browserProdMatch[1]!, meta);
        return json(response, 200, { request: browserRequest });
      }
      const browserProdDecisionMatch = /^\/api\/browser-prod\/([0-9a-f-]{36})\/(approve|reject)$/.exec(url.pathname);
      if (browserProdDecisionMatch && method === 'POST') {
        if (!authEnabled || !auth) throw new HttpError(403, 'Prod browser approval requires an authenticated owner.');
        const user = currentUser ?? await requireAuth().requireUser(sessionToken(request));
        requireAuth().requireCapability(user, 'owner');
        const requestId = browserProdDecisionMatch[1]!;
        if (browserProdDecisionMatch[2] === 'approve') {
          const browserRequest = await requireBrowserProd().approve(userBrowserProdActor(user), requestId, meta);
          return json(response, 200, { request: browserRequest });
        }
        const browserRequest = await requireBrowserProd().reject(userBrowserProdActor(user), requestId, await optionalBody(request), meta);
        return json(response, 200, { request: browserRequest });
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
        const environment = env.ENVIRONMENT ?? 'prod';
        const features = centralSessions ? { centralSessions: true } : {};
        if (!backlog.ping) return json(response, 200, { ok: true, store: 'sqlite', graph: 'not-applicable', publicAccess, environment, ...features });
        try {
          const connected = await backlog.ping();
          return json(response, 200, { ok: true, store: 'neo4j', graph: connected ? 'connected' : 'disconnected', publicAccess, environment, ...features });
        } catch {
          return json(response, 200, { ok: true, store: 'neo4j', graph: 'disconnected', publicAccess, environment, ...features });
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
      if (url.pathname === '/api/model-apply' && method === 'POST') {
        const applySchema = backlog.applySchema;
        if (!applySchema) throw new HttpError(503, 'Applying model schema requires the Neo4j store.');
        const input = candidate(await body(request, MODEL_BODY_LIMIT), false, true);
        const composition = await compose(input, namedModelStore);
        const exported = exportModel(composition, input.modelId, 'cypher');
        if (exported.status !== 200) return json(response, exported.status, exported.body);
        const preview = {
          statements: modelSchemaStatements(composition),
          validation: composition.validation,
          requirements: (exported.body as { requirements: string[] }).requirements,
        };
        if (input.mode === 'preview') return json(response, 200, preview);
        const result = await applySchema(preview.statements);
        return json(response, 200, { ...preview, ...result });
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
      if (url.pathname === '/api/calendar/events') {
        const calendar = requireCalendar();
        if (method === 'GET') return json(response, 200, { events: await calendar.events() });
        if (method === 'POST') return json(response, 201, { event: await calendar.createEvent(calendarEventInput(await body(request)) as CalendarEventInput) });
      }
      const calendarEventMatch = /^\/api\/calendar\/events\/([^/]+)$/.exec(url.pathname);
      if (calendarEventMatch) {
        const calendar = requireCalendar();
        const eventId = id(calendarEventMatch[1]);
        if (method === 'PATCH') return json(response, 200, { event: await calendar.updateEvent(eventId, calendarEventInput(await body(request), true)) });
        if (method === 'DELETE') { await calendar.deleteEvent(eventId); return json(response, 204); }
      }
      if (url.pathname === '/api/calendar/todos') {
        const calendar = requireCalendar();
        if (method === 'GET') return json(response, 200, { todos: await calendar.todos() });
        if (method === 'POST') return json(response, 201, { todo: await calendar.createTodo(calendarTodoInput(await body(request)) as CalendarTodoInput) });
      }
      const calendarTodoMatch = /^\/api\/calendar\/todos\/([^/]+)$/.exec(url.pathname);
      if (calendarTodoMatch) {
        const calendar = requireCalendar();
        const todoId = id(calendarTodoMatch[1]);
        if (method === 'PATCH') return json(response, 200, { todo: await calendar.updateTodo(todoId, calendarTodoInput(await body(request), true)) });
        if (method === 'DELETE') { await calendar.deleteTodo(todoId); return json(response, 204); }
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
    } finally {
      const method = request.method;
      if (method && method !== 'GET' && method !== 'HEAD' && response.statusCode >= 200 && response.statusCode < 400) {
        const path = (request.url ?? '').split('?')[0] ?? '';
        const domains = liveDomains(path);
        if (domains.length) broadcast(domains, path);
      }
    }
  });
  server.on('upgrade', (request, socket, head) => {
    void (async () => {
      try {
        protect(request, publicOrigins);
        const host = requestHost(request);
        if (agentHost && host === agentHost) throw new Error('Agent host.');
        const url = new URL(request.url || '/', 'http://localhost');
        if (agentWorkspacesEnabled && agentHostClient && agentHostUrl && (url.pathname.startsWith('/api/agents/') || url.pathname.startsWith('/preview/'))) {
          if (authEnabled) {
            const user = await requireAuth().authenticate(sessionToken(request));
            if (!user) throw new Error('Sign in required.');
            requireAuth().requireCapability(user, 'write');
          }
          proxyAgentHostUpgrade(request, socket, head, url.pathname + url.search, agentHostUrl, agentHostToken);
          return;
        }
        socket.destroy();
      } catch {
        socket.destroy();
      }
    })();
  });
  server.on('close', () => {
    clearInterval(liveHeartbeat);
    for (const client of liveClients) { try { client.end(); } catch { /* ignore */ } }
    liveClients.clear();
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
  let shuttingDown = false;
  const stop = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    server.closeAllConnections();
    const force = setTimeout(() => process.exit(0), 2000);
    force.unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
