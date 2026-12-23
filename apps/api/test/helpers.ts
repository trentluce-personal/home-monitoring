import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { AgentWorkspace, AgentWorkspaceCreate, AgentWorkspacePatch, AgentWorkspaceStore } from '../src/backlog-store.ts';
import type { AgentHostWorkspace } from '../src/agent-host.ts';
import type {
  AuthPersistence,
  ForgeAuthAuditRecord,
  ForgeSessionPatch,
  ForgeSessionRecord,
  ForgeUserRecord,
} from '../src/auth-store.ts';
import type {
  AgentTokenPatch,
  AgentTokenRecord,
  SecretAuditRecord,
  SecretEnvironment,
  SecretRecord,
  SecretsPersistence,
} from '../src/secrets-store.ts';
import type {
  ReleaseAuditRecord,
  ReleasePersistence,
  ReleaseRequestPatch,
  ReleaseRequestRecord,
} from '../src/release-store.ts';
import type {
  HostAudit,
  HostPersistence,
  HostRequest,
  HostRequestPatch,
} from '../src/hostops-store.ts';
import type {
  BrowserProdAuditRecord,
  BrowserProdPersistence,
  BrowserProdRequestPatch,
  BrowserProdRequestRecord,
} from '../src/browser-prod-store.ts';
import { HttpError } from '../src/validation.ts';

export async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

export function close(server: Server): void {
  server.closeAllConnections();
  server.close();
}

export class FakeAgentStore implements AgentWorkspaceStore {
  records = new Map<string, AgentWorkspace>();

  async list(): Promise<AgentWorkspace[]> {
    return [...this.records.values()];
  }

  async get(id: string): Promise<AgentWorkspace> {
    const record = this.records.get(id);
    if (!record) throw new HttpError(404, 'Agent workspace not found.');
    return record;
  }

  async create(input: AgentWorkspaceCreate): Promise<AgentWorkspace> {
    if ([...this.records.values()].some(record => record.name.toLowerCase() === input.name.toLowerCase())) {
      throw new HttpError(400, 'An agent workspace with that name already exists.');
    }
    const now = new Date().toISOString();
    const record: AgentWorkspace = { ...input, createdAt: now, updatedAt: now, lastOpenedAt: now };
    this.records.set(record.id, record);
    return record;
  }

  async update(id: string, patch: AgentWorkspacePatch): Promise<AgentWorkspace> {
    const record = await this.get(id);
    const updated = { ...record, ...patch, updatedAt: new Date().toISOString() };
    this.records.set(id, updated);
    return updated;
  }

  async remove(id: string): Promise<void> {
    if (!this.records.delete(id)) throw new HttpError(404, 'Agent workspace not found.');
  }
}

export interface FakeAgentHost {
  server: Server;
  state: { workspace: AgentHostWorkspace; removed: boolean; lastCreate: unknown; refreshCalls: number; refreshFailure: { status: number; message: string } | null };
}

export function fakeAgentHost(token: string, id = randomUUID()): FakeAgentHost {
  const state: { workspace: AgentHostWorkspace; removed: boolean; lastCreate: unknown; refreshCalls: number; refreshFailure: { status: number; message: string } | null } = {
    workspace: {
      id,
      name: 'demo',
      containerName: `forge-agent-${id}`,
      status: 'running',
      folder: '/workspace',
      repoFullName: null,
      repoBranch: null,
      opencodePort: 41000,
      previewPort: 41001,
    },
    removed: false,
    lastCreate: null,
    refreshCalls: 0,
    refreshFailure: null,
  };
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401);
      response.end();
      return;
    }
    const url = request.url ?? '';
    response.setHeader('Content-Type', 'application/json');
    if (url === '/workspaces' && request.method === 'GET') {
      response.end(JSON.stringify({ workspaces: state.removed ? [] : [state.workspace] }));
      return;
    }
    if (url === '/workspaces' && request.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      try { state.lastCreate = raw ? JSON.parse(raw) : null; } catch { state.lastCreate = null; }
      response.writeHead(201);
      response.end(JSON.stringify({ workspace: state.workspace }));
      return;
    }
    if (url === `/workspaces/${state.workspace.id}` && request.method === 'GET') {
      if (state.removed) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      response.end(JSON.stringify({ workspace: state.workspace }));
      return;
    }
    if (url === `/workspaces/${state.workspace.id}/start` && request.method === 'POST') {
      state.workspace = { ...state.workspace, status: 'running' };
      response.end(JSON.stringify({ workspace: state.workspace }));
      return;
    }
    if (url === `/workspaces/${state.workspace.id}/stop` && request.method === 'POST') {
      state.workspace = { ...state.workspace, status: 'stopped', opencodePort: 0, previewPort: 0 };
      response.end(JSON.stringify({ workspace: state.workspace }));
      return;
    }
    if (url === `/workspaces/${state.workspace.id}/refresh` && request.method === 'POST') {
      state.refreshCalls += 1;
      if (state.refreshFailure) {
        response.writeHead(state.refreshFailure.status);
        response.end(JSON.stringify({ error: state.refreshFailure.message }));
        return;
      }
      state.workspace = { ...state.workspace, status: 'running' };
      response.end(JSON.stringify({
        workspace: state.workspace,
        refresh: {
          configVersion: 'config-version',
          imageUpdated: false,
          recreated: false,
          restarted: true,
          verified: true,
          skipped: false,
          agents: ['dispatcher'],
          skills: ['feature-dispatch'],
          missingAgents: [],
          missingSkills: [],
        },
      }));
      return;
    }
    if (url === `/workspaces/${state.workspace.id}` && request.method === 'DELETE') {
      state.removed = true;
      response.writeHead(204);
      response.end();
      return;
    }
    if (url.startsWith(`/workspaces/${state.workspace.id}/logs/opencode`) && request.method === 'GET') {
      const lines = Number(new URL(url, 'http://localhost').searchParams.get('lines') ?? 200);
      response.end(JSON.stringify({
        log: {
          lines: ['ProviderModelNotFoundError'],
          lineCount: 1,
          requestedLines: lines,
          maxLines: 500,
          maxBytes: 262_144,
          truncated: false,
          truncatedBy: null,
          empty: false,
        },
      }));
      return;
    }
    if (url.startsWith(`/api/agents/${state.workspace.id}/`)) {
      response.end(JSON.stringify({ healthy: true }));
      return;
    }
    if (url.startsWith(`/preview/${state.workspace.id}/`)) {
      response.setHeader('Content-Type', 'text/plain');
      response.end('preview');
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return { server, state };
}

export class MemorySecrets implements SecretsPersistence {
  environmentsById = new Map<string, SecretEnvironment>();
  secretsById = new Map<string, SecretRecord>();
  tokensById = new Map<string, AgentTokenRecord>();
  auditList: SecretAuditRecord[] = [];

  async environments() {
    return [...this.environmentsById.values()]
      .sort((a, b) => a.nameKey.localeCompare(b.nameKey))
      .map(environment => ({ ...environment }));
  }
  async environment(environmentId: string) {
    const environment = this.environmentsById.get(environmentId);
    return environment ? { ...environment } : null;
  }
  async createEnvironment(record: SecretEnvironment) {
    this.environmentsById.set(record.id, { ...record });
    return { ...record };
  }
  async updateEnvironment(record: SecretEnvironment) {
    if (!this.environmentsById.has(record.id)) return null;
    this.environmentsById.set(record.id, { ...record });
    return { ...record };
  }
  async deleteEnvironment(environmentId: string) {
    if (!this.environmentsById.delete(environmentId)) return false;
    for (const [secretId, secret] of this.secretsById) {
      if (secret.environmentId === environmentId) this.secretsById.delete(secretId);
    }
    return true;
  }
  async secrets(environmentId: string) {
    return [...this.secretsById.values()]
      .filter(secret => secret.environmentId === environmentId)
      .sort((a, b) => a.keyKey.localeCompare(b.keyKey))
      .map(secret => ({ ...secret }));
  }
  async secret(secretId: string) {
    const secret = this.secretsById.get(secretId);
    return secret ? { ...secret } : null;
  }
  async createSecret(record: SecretRecord) {
    this.secretsById.set(record.id, { ...record });
    return { ...record };
  }
  async updateSecret(record: SecretRecord) {
    if (!this.secretsById.has(record.id)) return null;
    this.secretsById.set(record.id, { ...record });
    return { ...record };
  }
  async deleteSecret(secretId: string) {
    return this.secretsById.delete(secretId);
  }
  async replaceSecrets(environmentId: string, records: SecretRecord[]) {
    for (const [secretId, secret] of this.secretsById) {
      if (secret.environmentId === environmentId) this.secretsById.delete(secretId);
    }
    for (const record of records) this.secretsById.set(record.id, { ...record });
    return records.map(record => ({ ...record }));
  }
  async tokens() { return [...this.tokensById.values()].map(token => ({ ...token, scopes: [...token.scopes], environmentIds: [...token.environmentIds] })); }
  async token(id: string) {
    const token = this.tokensById.get(id);
    return token ? { ...token, scopes: [...token.scopes], environmentIds: [...token.environmentIds] } : null;
  }
  async tokenByHash(tokenHash: string) {
    const token = [...this.tokensById.values()].find(candidate => candidate.tokenHash === tokenHash);
    return token ? { ...token, scopes: [...token.scopes], environmentIds: [...token.environmentIds] } : null;
  }
  async createToken(record: AgentTokenRecord) {
    this.tokensById.set(record.id, { ...record, scopes: [...record.scopes], environmentIds: [...record.environmentIds] });
    return { ...record, scopes: [...record.scopes], environmentIds: [...record.environmentIds] };
  }
  async updateToken(id: string, patch: AgentTokenPatch) {
    const token = this.tokensById.get(id);
    if (!token) return null;
    const next = { ...token, ...patch };
    this.tokensById.set(id, next);
    return { ...next, scopes: [...next.scopes], environmentIds: [...next.environmentIds] };
  }
  async deleteToken() { return false; }
  async audit(record: SecretAuditRecord) { this.auditList.push({ ...record }); }
  async audits(limit: number) { return this.auditList.slice(-limit).reverse().map(record => ({ ...record })); }
}

export class MemoryRelease implements ReleasePersistence {
  requestsById = new Map<string, ReleaseRequestRecord>();
  auditList: ReleaseAuditRecord[] = [];

  async requests(limit: number) {
    return [...this.requestsById.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(record => ({ ...record }));
  }

  async request(id: string) {
    const record = this.requestsById.get(id);
    return record ? { ...record } : null;
  }

  async createRequest(record: ReleaseRequestRecord) {
    this.requestsById.set(record.id, { ...record });
    return { ...record };
  }

  async updateRequest(id: string, patch: ReleaseRequestPatch, expect?: { status?: ReleaseRequestRecord['status']; consumedAt?: null }) {
    const current = this.requestsById.get(id);
    if (!current) return null;
    if (expect?.status !== undefined && current.status !== expect.status) return null;
    if (expect?.consumedAt === null && current.consumedAt !== null) return null;
    const next: ReleaseRequestRecord = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) (next as unknown as Record<string, unknown>)[key] = value;
    }
    this.requestsById.set(id, next);
    return { ...next };
  }

  async createAudit(record: ReleaseAuditRecord) {
    this.auditList.push({ ...record });
  }

  async audits(limit: number) {
    return this.auditList.slice(-limit).reverse().map(record => ({ ...record }));
  }
}

export class MemoryHostops implements HostPersistence {
  requestsById = new Map<string, HostRequest>();
  auditList: HostAudit[] = [];

  async requests(limit: number) {
    return [...this.requestsById.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(record => ({ ...record }));
  }

  async request(id: string) {
    const record = this.requestsById.get(id);
    return record ? { ...record } : null;
  }

  async createRequest(record: HostRequest) {
    this.requestsById.set(record.id, { ...record });
    return { ...record };
  }

  async updateRequest(id: string, patch: HostRequestPatch, expect?: { status?: HostRequest['status']; consumedAt?: null }) {
    const current = this.requestsById.get(id);
    if (!current) return null;
    if (expect?.status !== undefined && current.status !== expect.status) return null;
    if (expect?.consumedAt === null && current.consumedAt !== null) return null;
    const next: HostRequest = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) (next as unknown as Record<string, unknown>)[key] = value;
    }
    this.requestsById.set(id, next);
    return { ...next };
  }

  async createAudit(record: HostAudit) {
    this.auditList.push({ ...record });
  }

  async audits(limit: number) {
    return this.auditList.slice(-limit).reverse().map(record => ({ ...record }));
  }
}

export class MemoryBrowserProd implements BrowserProdPersistence {
  requestsById = new Map<string, BrowserProdRequestRecord>();
  auditList: BrowserProdAuditRecord[] = [];

  async requests(limit: number) {
    return [...this.requestsById.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(record => ({ ...record }));
  }

  async request(id: string) {
    const record = this.requestsById.get(id);
    return record ? { ...record } : null;
  }

  async createRequest(record: BrowserProdRequestRecord) {
    this.requestsById.set(record.id, { ...record });
    return { ...record };
  }

  async updateRequest(id: string, patch: BrowserProdRequestPatch, expect?: { status?: BrowserProdRequestRecord['status']; consumedAt?: null }) {
    const current = this.requestsById.get(id);
    if (!current) return null;
    if (expect?.status !== undefined && current.status !== expect.status) return null;
    if (expect?.consumedAt === null && current.consumedAt !== null) return null;
    const next: BrowserProdRequestRecord = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) (next as unknown as Record<string, unknown>)[key] = value;
    }
    this.requestsById.set(id, next);
    return { ...next };
  }

  async createAudit(record: BrowserProdAuditRecord) {
    this.auditList.push({ ...record });
  }

  async audits(limit: number) {
    return this.auditList.slice(-limit).reverse().map(record => ({ ...record }));
  }
}

export class MemoryAuth implements AuthPersistence {
  userRecords = new Map<string, ForgeUserRecord>();
  sessionRecords = new Map<string, ForgeSessionRecord>();
  auditRecords: ForgeAuthAuditRecord[] = [];

  async users() { return [...this.userRecords.values()]; }
  async user(id: string) { return this.userRecords.get(id) ?? null; }
  async userByUsernameKey(usernameKey: string) {
    return [...this.userRecords.values()].find(user => user.usernameKey === usernameKey) ?? null;
  }
  async createUser(record: ForgeUserRecord) {
    if ([...this.userRecords.values()].some(user => user.usernameKey === record.usernameKey)) throw new Error('duplicate username');
    this.userRecords.set(record.id, { ...record });
    return { ...record };
  }
  async updateUser(record: ForgeUserRecord) {
    if (!this.userRecords.has(record.id)) return null;
    this.userRecords.set(record.id, { ...record });
    return { ...record };
  }
  async session(id: string) { return this.sessionRecords.get(id) ?? null; }
  async sessionByTokenHash(tokenHash: string) {
    return [...this.sessionRecords.values()].find(session => session.tokenHash === tokenHash) ?? null;
  }
  async createSession(record: ForgeSessionRecord) {
    this.sessionRecords.set(record.id, { ...record });
    return { ...record };
  }
  async updateSession(id: string, patch: ForgeSessionPatch) {
    const current = this.sessionRecords.get(id);
    if (!current) return null;
    const next = {
      ...current,
      ...(patch.lastSeenAt === undefined ? {} : { lastSeenAt: patch.lastSeenAt }),
      ...(patch.expiresAt === undefined ? {} : { expiresAt: patch.expiresAt }),
      ...(patch.revokedAt === undefined ? {} : { revokedAt: patch.revokedAt }),
    };
    this.sessionRecords.set(id, next);
    return { ...next };
  }
  async deleteSession(id: string) { return this.sessionRecords.delete(id); }
  async deleteUserSessions(userId: string) {
    for (const [id, session] of this.sessionRecords) if (session.userId === userId) this.sessionRecords.delete(id);
  }
  async sessionsFor(userId: string) {
    return [...this.sessionRecords.values()].filter(session => session.userId === userId && session.revokedAt === null);
  }
  async audit(record: ForgeAuthAuditRecord) { this.auditRecords.push({ ...record }); }
  async audits(limit: number) {
    return [...this.auditRecords].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }
  expireAll() {
    for (const [id, session] of this.sessionRecords) this.sessionRecords.set(id, { ...session, expiresAt: new Date(0).toISOString() });
  }
}

export interface FakeReleaseArtifact {
  id: string;
  revision: string;
  verified?: boolean;
  evidence?: unknown;
}

export interface FakeReleaseCall {
  method: string;
  path: string;
  body: unknown;
}

export interface FakeReleaseState {
  artifacts: Map<string, FakeReleaseArtifact>;
  results: Map<string, unknown>;
  status: Record<string, unknown>;
  devStatus: Record<string, unknown>;
  devStatusCalls: number;
  onDevStatus?: (call: number) => void;
  calls: FakeReleaseCall[];
}

export function fakeReleaseService(token: string): { server: Server; state: FakeReleaseState } {
  const state: FakeReleaseState = {
    artifacts: new Map(),
    results: new Map(),
    status: { ok: true, status: 'ok', revision: 'dev-revision' },
    devStatus: {
      ok: true,
      dev: {
        artifactId: 'artifact-dev',
        evidenceAt: '2026-12-10T00:00:00.000Z',
        units: {
          'forge-dev.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
        },
        app: { ok: true, store: 'neo4j', graph: 'connected', environment: 'dev' },
        checkedAt: '2026-12-10T00:00:00.000Z',
      },
      fingerprint: 'fingerprint-dev',
    },
    devStatusCalls: 0,
    calls: [],
  };
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401);
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown = null;
    if (raw) {
      try { body = JSON.parse(raw); }
      catch { body = raw; }
    }
    state.calls.push({ method: request.method ?? '', path: url.pathname, body });
    response.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/status' && request.method === 'GET') {
      response.end(JSON.stringify(state.status));
      return;
    }
    if (url.pathname === '/dev-status' && request.method === 'GET') {
      state.devStatusCalls += 1;
      state.onDevStatus?.(state.devStatusCalls);
      response.end(JSON.stringify(state.devStatus));
      return;
    }
    const artifactMatch = /^\/artifacts\/([^/]+)$/.exec(url.pathname);
    if (artifactMatch && request.method === 'GET') {
      const artifact = state.artifacts.get(decodeURIComponent(artifactMatch[1]!));
      if (!artifact) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: 'artifact not found' }));
        return;
      }
      response.end(JSON.stringify({ artifact }));
      return;
    }
    const resultMatch = /^\/results\/([^/]+)$/.exec(url.pathname);
    if (resultMatch && request.method === 'GET') {
      const result = state.results.get(decodeURIComponent(resultMatch[1]!));
      if (result === undefined) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: 'result not found' }));
        return;
      }
      response.end(JSON.stringify(result));
      return;
    }
    const payload = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    if (url.pathname === '/build' && request.method === 'POST') {
      const revision = typeof payload.revision === 'string' ? payload.revision : '';
      const id = `artifact-${revision}`;
      const artifact: FakeReleaseArtifact = {
        id,
        revision,
        verified: true,
        evidence: { verifiedAt: new Date().toISOString(), checks: ['test:ui'] },
      };
      state.artifacts.set(id, artifact);
      response.end(JSON.stringify({ artifact }));
      return;
    }
    if (url.pathname === '/deploy-dev' && request.method === 'POST') {
      response.end(JSON.stringify({ ok: true, ...payload }));
      return;
    }
    if (url.pathname === '/promote' && request.method === 'POST') {
      response.end(JSON.stringify({ ok: true, ...payload }));
      return;
    }
    if (url.pathname === '/rollback' && request.method === 'POST') {
      response.end(JSON.stringify({ ok: true, ...payload }));
      return;
    }
    const devMatch = /^\/dev-(up|down|refresh)$/.exec(url.pathname);
    if (devMatch && request.method === 'POST') {
      response.end(JSON.stringify({
        ok: true,
        operation: `dev-${devMatch[1]}`,
        action: `dev-${devMatch[1]}`,
        dev: state.devStatus.dev,
        fingerprint: state.devStatus.fingerprint,
        ...payload,
      }));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: 'not found' }));
  });
  return { server, state };
}

export interface FakeHostopsUnit {
  fingerprint: string;
  status?: Record<string, unknown>;
  logs?: unknown;
}

export interface FakeHostopsCall {
  method: string;
  path: string;
  body: unknown;
}

export interface FakeHostopsState {
  units: Map<string, FakeHostopsUnit>;
  inventory: unknown;
  logs: unknown;
  restartResult: unknown;
  results: Map<string, unknown>;
  statusCalls: number;
  onStatus?: (call: number, host: string, unit: string) => void;
  calls: FakeHostopsCall[];
  failRestart: string | null;
}

export function fakeHostopsService(token: string): { server: Server; state: FakeHostopsState } {
  const state: FakeHostopsState = {
    units: new Map(),
    inventory: { hosts: [] },
    logs: { lines: [] },
    restartResult: null,
    results: new Map(),
    statusCalls: 0,
    calls: [],
    failRestart: null,
  };
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401);
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown = null;
    if (raw) {
      try { body = JSON.parse(raw); }
      catch { body = raw; }
    }
    state.calls.push({ method: request.method ?? '', path: `${url.pathname}${url.search}`, body });
    response.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/inventory' && request.method === 'GET') {
      response.end(JSON.stringify(state.inventory));
      return;
    }
    if (url.pathname === '/status' && request.method === 'GET') {
      const host = url.searchParams.get('host') ?? '';
      const unit = url.searchParams.get('unit') ?? '';
      state.statusCalls += 1;
      state.onStatus?.(state.statusCalls, host, unit);
      const record = state.units.get(`${host}/${unit}`);
      if (!record) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: 'unit not found' }));
        return;
      }
      response.end(JSON.stringify(record.status ?? { host, unit, fingerprint: record.fingerprint }));
      return;
    }
    if (url.pathname === '/logs' && request.method === 'GET') {
      const host = url.searchParams.get('host') ?? '';
      const unit = url.searchParams.get('unit') ?? '';
      const record = state.units.get(`${host}/${unit}`);
      response.end(JSON.stringify(record?.logs ?? state.logs));
      return;
    }
    if (url.pathname === '/restart' && request.method === 'POST') {
      if (state.failRestart) {
        response.writeHead(500);
        response.end(JSON.stringify({ error: state.failRestart }));
        return;
      }
      response.end(JSON.stringify(state.restartResult ?? { ok: true, ...(body && typeof body === 'object' ? body : {}) }));
      return;
    }
    const resultMatch = /^\/results\/([^/]+)$/.exec(url.pathname);
    if (resultMatch && request.method === 'GET') {
      const result = state.results.get(decodeURIComponent(resultMatch[1]!));
      if (result === undefined) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: 'result not found' }));
        return;
      }
      response.end(JSON.stringify(result));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: 'not found' }));
  });
  return { server, state };
}

export interface FakeBrowserCall {
  method: string;
  path: string;
  body: unknown;
}

export interface FakeBrowserError {
  status: number;
  body: unknown;
}

export interface FakeBrowserState {
  calls: FakeBrowserCall[];
  sessions: unknown[];
  responses: Record<string, unknown>;
  error: FakeBrowserError | null;
}

export function fakeBrowserService(token: string): { server: Server; state: FakeBrowserState } {
  const state: FakeBrowserState = {
    calls: [],
    sessions: [{
      id: 'session-1',
      target: 'forge-dev',
      path: '/',
      url: 'http://127.0.0.1:3101/',
      title: 'Forge',
      viewport: 'desktop',
      colorScheme: 'light',
      actions: 0,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      expiresAt: new Date().toISOString(),
    }],
    responses: {
      open: {
        session: {
          id: 'session-1',
          target: 'forge-dev',
          path: '/',
          url: 'http://127.0.0.1:3101/',
          title: 'Forge',
          viewport: 'desktop',
          colorScheme: 'light',
        },
      },
      screenshot: {
        screenshot: {
          mimeType: 'image/png',
          data: 'c2NyZWVuc2hvdA==',
          width: 1440,
          height: 900,
          bytes: 12,
          sha256: 'abc123',
        },
        page: { url: 'http://127.0.0.1:3101/', title: 'Forge' },
      },
      click: { sessionId: 'session-1', selector: '#go', action: 'click' },
      fill: { sessionId: 'session-1', selector: '#name', action: 'fill', valueLength: 4 },
      text: { sessionId: 'session-1', selector: null, text: 'Example Domain' },
      close: { ok: true, sessionId: 'session-1' },
    },
    error: null,
  };
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401);
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown = null;
    if (raw) {
      try { body = JSON.parse(raw); }
      catch { body = raw; }
    }
    state.calls.push({ method: request.method ?? '', path: url.pathname, body });
    response.setHeader('Content-Type', 'application/json');
    if (state.error) {
      response.writeHead(state.error.status);
      response.end(JSON.stringify(state.error.body));
      return;
    }
    if (url.pathname === '/sessions' && request.method === 'GET') {
      response.end(JSON.stringify({ sessions: state.sessions }));
      return;
    }
    const key = url.pathname.slice(1);
    if (request.method === 'POST' && state.responses[key] !== undefined) {
      response.end(JSON.stringify(state.responses[key]));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ ok: false, error: { code: 'not-found', message: 'Not found.' } }));
  });
  return { server, state };
}
