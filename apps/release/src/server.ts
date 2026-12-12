import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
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
  approvalId?: string;
  status: string;
  error?: string;
}

interface OperationMeta {
  requestId?: string;
  artifactId?: string;
  revision?: string;
  approvalId?: string;
}

interface StoredResult {
  requestId: string;
  operation: string;
  status: 'succeeded' | 'failed';
  result: unknown;
  error: string | null;
  finishedAt: string;
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,200}$/;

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
  if (/^\/results\/[^/]+$/.test(path) && method === 'GET') return 'result';
  if (path === '/build' && method === 'POST') return 'build';
  if (path === '/deploy-dev' && method === 'POST') return 'deploy-dev';
  if (path === '/promote' && method === 'POST') return 'promote';
  if (path === '/rollback' && method === 'POST') return 'rollback';
  if (path === '/dev-status' && method === 'GET') return 'dev-status';
  if (path === '/dev-up' && method === 'POST') return 'dev-up';
  if (path === '/dev-down' && method === 'POST') return 'dev-down';
  if (path === '/dev-refresh' && method === 'POST') return 'dev-refresh';
  return 'request';
}

function objectBody(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid-body', 'Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

function headerRequestId(request: IncomingMessage): string | undefined {
  const header = request.headers['x-request-id'];
  if (typeof header !== 'string') return undefined;
  return REQUEST_ID.test(header) ? header : undefined;
}

function validateRequestId(value: unknown): string {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) {
    throw new HttpError(400, 'invalid-request-id', 'requestId must be 1-200 safe characters.');
  }
  return value;
}

function bodyRequestId(body: Record<string, unknown>, request: IncomingMessage): string | undefined {
  if (body.requestId === undefined) return headerRequestId(request);
  return validateRequestId(body.requestId);
}

function resultPath(config: ReleaseConfig, requestId: string): string {
  return join(config.resultsRoot, `${requestId}.json`);
}

async function writeResult(config: ReleaseConfig, entry: StoredResult): Promise<void> {
  await mkdir(config.resultsRoot, { recursive: true });
  await writeFile(resultPath(config, entry.requestId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

async function readResult(config: ReleaseConfig, requestId: string): Promise<StoredResult | null> {
  try {
    return JSON.parse(await readFile(resultPath(config, requestId), 'utf8')) as StoredResult;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new HttpError(500, 'invalid-state', 'Stored result is invalid JSON.');
    throw error;
  }
}

export function createReleaseServer(
  config: ReleaseConfig,
  dependencies: ReleaseServerDependencies = {},
): ReleaseServer {
  const service = dependencies.service ?? new ReleaseRunner(config);
  let busy: string | null = null;
  let auditQueue: Promise<void> = Promise.resolve();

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
      const message = error instanceof Error ? error.message : String(error);
      await appendAudit({ at: at(), operation, ...meta, status: 'error', error: message });
      throw error;
    } finally {
      busy = null;
    }
  }

  async function runOperation<T>(
    operation: string,
    requestId: string | undefined,
    meta: OperationMeta,
    work: () => Promise<T>,
  ): Promise<T> {
    let status: StoredResult['status'] = 'succeeded';
    let result: unknown = null;
    let error: string | null = null;
    try {
      result = await exclusive(operation, meta, work);
      return result as T;
    } catch (cause) {
      status = 'failed';
      error = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    } finally {
      if (requestId) {
        await writeResult(config, {
          requestId,
          operation,
          status,
          result: status === 'succeeded' ? result : null,
          error,
          finishedAt: new Date().toISOString(),
        }).catch(writeError => {
          console.error('release result write failed:', writeError);
        });
      }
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

    try {
      if (path === '/status') {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const result = await service.status();
        json(response, 200, { ok: true, ...result });
        return;
      }

      if (path === '/dev-status') {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const result = await service.devStatus();
        json(response, 200, { ok: true, dev: result.dev, fingerprint: result.fingerprint });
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

      const resultMatch = /^\/results\/([^/]+)$/.exec(path);
      if (resultMatch) {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const id = validateRequestId(decodeURIComponent(resultMatch[1]!));
        const stored = await readResult(config, id);
        if (!stored) throw new HttpError(404, 'result-not-found', 'Result not found.');
        json(response, 200, stored);
        return;
      }

      if (path === '/build') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const requestId = bodyRequestId(body, request);
        const revision = validateRevision(body.revision);
        const result = await runOperation('build', requestId, { requestId, revision },
          () => service.build(revision));
        json(response, 200, { ok: true, operation: 'build', ...result });
        return;
      }

      if (path === '/deploy-dev') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const requestId = bodyRequestId(body, request);
        const artifactId = validateArtifactId(body.artifactId);
        const result = await runOperation('deploy-dev', requestId, { requestId, artifactId },
          () => service.deployDev(artifactId));
        json(response, 200, { ok: true, operation: 'deploy-dev', ...result });
        return;
      }

      if (path === '/promote') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const requestId = bodyRequestId(body, request);
        const artifactId = validateArtifactId(body.artifactId);
        const approvalId = validateApprovalId(body.approvalId);
        const result = await runOperation('promote', requestId, { requestId, artifactId },
          () => service.promote(artifactId, approvalId));
        json(response, 200, { ok: true, operation: 'promote', ...result });
        return;
      }

      if (path === '/rollback') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const requestId = bodyRequestId(body, request);
        const backup = validateBackup(body.backup, config.prodRoot);
        const approvalId = validateApprovalId(body.approvalId);
        const result = await runOperation('rollback', requestId, { requestId },
          () => service.rollback(backup, approvalId));
        json(response, 200, { ok: true, operation: 'rollback', ...result });
        return;
      }

      const devOperation = /^\/dev-(up|down|refresh)$/.exec(path);
      if (devOperation) {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const operation = `dev-${devOperation[1]}` as 'dev-up' | 'dev-down' | 'dev-refresh';
        const body = objectBody(await readJson(request));
        const requestId = bodyRequestId(body, request);
        const approvalId = validateApprovalId(body.approvalId);
        const work = operation === 'dev-up'
          ? () => service.devUp(approvalId, requestId)
          : operation === 'dev-down'
            ? () => service.devDown(approvalId, requestId)
            : () => service.devRefresh(approvalId, requestId);
        const result = await runOperation(operation, requestId, { requestId, approvalId }, work);
        json(response, 200, { ok: true, operation, ...result });
        return;
      }

      throw new HttpError(404, 'not-found', 'Not found.');
    } catch (error) {
      if (error instanceof HttpError) {
        json(response, error.status, errorBody(operation, error.code, error.message));
        return;
      }
      console.error('release request failed:', error instanceof Error ? error.message : String(error));
      json(response, 500, errorBody(operation, 'internal', 'Internal server error.'));
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  return { server, service };
}
