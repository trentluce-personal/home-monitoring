import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ReleaseConfig } from './config.ts';
import { errorBody, HttpError, json, readJson } from './http.ts';
import {
  ReleaseRunner,
  validateApprovalId,
  validateArtifactId,
  validateBackup,
  validateRevision,
  type ReleaseService,
} from './runner.ts';

export interface ReleaseServerDependencies {
  service?: ReleaseService;
}

export interface ReleaseServer {
  server: Server;
  service: ReleaseService;
}

interface AuditEntry {
  at: string;
  operation: string;
  requestId?: string;
  artifactId?: string;
  revision?: string;
  status: string;
  error?: string;
}

interface OperationMeta {
  requestId?: string;
  artifactId?: string;
  revision?: string;
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization ?? '';
  const match = /^Bearer (.+)$/i.exec(header);
  if (!match) return false;
  const provided = Buffer.from(match[1]!);
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function operationFor(path: string, method: string): string {
  if (path === '/status' && method === 'GET') return 'status';
  if (/^\/artifacts\/[^/]+$/.test(path) && method === 'GET') return 'artifact';
  if (path === '/build' && method === 'POST') return 'build';
  if (path === '/deploy-dev' && method === 'POST') return 'deploy-dev';
  if (path === '/promote' && method === 'POST') return 'promote';
  if (path === '/rollback' && method === 'POST') return 'rollback';
  return 'request';
}

function objectBody(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid-body', 'Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

function requestIdOf(request: IncomingMessage): string | undefined {
  const header = request.headers['x-request-id'];
  if (typeof header !== 'string') return undefined;
  return /^[A-Za-z0-9._:-]{1,200}$/.test(header) ? header : undefined;
}

export function createReleaseServer(
  config: ReleaseConfig,
  dependencies: ReleaseServerDependencies = {},
): ReleaseServer {
  const service = dependencies.service ?? new ReleaseRunner(config);
  let busy: string | null = null;
  let auditQueue: Promise<void> = Promise.resolve();

  function redact(value: string): string {
    if (config.sudoPassword === '') return value;
    return value.split(config.sudoPassword).join('[redacted]');
  }

  function appendAudit(entry: AuditEntry): Promise<void> {
    auditQueue = auditQueue.then(async () => {
      await mkdir(config.workRoot, { recursive: true });
      await appendFile(join(config.workRoot, 'audit.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
    }).catch(error => {
      console.error('release audit write failed:', error);
    });
    return auditQueue;
  }

  async function exclusive<T>(operation: string, meta: OperationMeta, work: () => Promise<T>): Promise<T> {
    const at = () => new Date().toISOString();
    if (busy !== null) {
      await appendAudit({ at: at(), operation, ...meta, status: 'rejected', error: 'operation in progress' });
      throw new HttpError(409, 'busy', 'Another release operation is running.');
    }
    busy = operation;
    await appendAudit({ at: at(), operation, ...meta, status: 'started' });
    try {
      const result = await work();
      await appendAudit({ at: at(), operation, ...meta, status: 'ok' });
      return result;
    } catch (error) {
      const message = redact(error instanceof Error ? error.message : String(error));
      await appendAudit({ at: at(), operation, ...meta, status: 'error', error: message });
      throw error;
    } finally {
      busy = null;
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = request.method ?? 'GET';
    const operation = operationFor(path, method);

    if (path === '/healthz') {
      if (method !== 'GET') {
        json(response, 405, errorBody(operation, 'method-not-allowed', 'Method not allowed.'));
        return;
      }
      json(response, 200, { ok: true, service: 'forge-release' });
      return;
    }

    if (!authorized(request, config.token)) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      json(response, 401, errorBody(operation, 'unauthorized', 'Unauthorized.'));
      return;
    }

    const requestId = requestIdOf(request);

    try {
      if (path === '/status') {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const result = await service.status();
        json(response, 200, { ok: true, ...result });
        return;
      }

      const artifactMatch = /^\/artifacts\/([^/]+)$/.exec(path);
      if (artifactMatch) {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const id = validateArtifactId(artifactMatch[1]);
        const result = await service.artifact(id);
        json(response, 200, { ok: true, manifest: result.manifest, evidence: result.evidence });
        return;
      }

      if (path === '/build') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const revision = validateRevision(body.revision);
        const result = await exclusive('build', { requestId, revision }, () => service.build(revision));
        json(response, 200, { ok: true, operation: 'build', ...result });
        return;
      }

      if (path === '/deploy-dev') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const artifactId = validateArtifactId(body.artifactId);
        const result = await exclusive('deploy-dev', { requestId, artifactId }, () => service.deployDev(artifactId));
        json(response, 200, { ok: true, operation: 'deploy-dev', ...result });
        return;
      }

      if (path === '/promote') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const artifactId = validateArtifactId(body.artifactId);
        const approvalId = validateApprovalId(body.approvalId);
        const result = await exclusive('promote', { requestId, artifactId },
          () => service.promote(artifactId, approvalId));
        json(response, 200, { ok: true, operation: 'promote', ...result });
        return;
      }

      if (path === '/rollback') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const backup = validateBackup(body.backup, config.prodRoot);
        const approvalId = validateApprovalId(body.approvalId);
        const result = await exclusive('rollback', { requestId }, () => service.rollback(backup, approvalId));
        json(response, 200, { ok: true, operation: 'rollback', ...result });
        return;
      }

      throw new HttpError(404, 'not-found', 'Not found.');
    } catch (error) {
      if (error instanceof HttpError) {
        json(response, error.status, errorBody(operation, error.code, error.message));
        return;
      }
      console.error('release request failed:', redact(error instanceof Error ? error.message : String(error)));
      json(response, 500, errorBody(operation, 'internal', 'Internal server error.'));
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  return { server, service };
}
