import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HostopsConfig } from './config.ts';
import { errorBody, HttpError, json, readJson } from './http.ts';
import { AllowlistError, validateHost, validateUnit } from './allowlist.ts';
import {
  HostopsRunner,
  validateApprovalId,
  validateLines,
  validateRequestId,
  validateSince,
  type HostopsService,
} from './runner.ts';

export interface HostopsServerDependencies {
  service?: HostopsService;
}

export interface HostopsServer {
  server: Server;
  service: HostopsService;
}

interface AuditEntry {
  at: string;
  operation: string;
  requestId?: string;
  approvalId?: string;
  host?: string;
  unit?: string;
  status: string;
  error?: string;
}

interface OperationMeta {
  requestId?: string;
  approvalId?: string;
  host?: string;
  unit?: string;
}

interface StoredResult {
  requestId: string;
  operation: string;
  status: 'succeeded' | 'failed';
  result: unknown;
  error: string | null;
  finishedAt: string;
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization ?? '';
  const match = /^Bearer (.+)$/i.exec(header);
  if (!match) return false;
  const provided = Buffer.from(match[1]!);
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function objectBody(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid-body', 'Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

function resultPath(config: HostopsConfig, requestId: string): string {
  return join(config.resultsRoot, `${requestId}.json`);
}

async function writeResult(config: HostopsConfig, entry: StoredResult): Promise<void> {
  await mkdir(config.resultsRoot, { recursive: true });
  await writeFile(resultPath(config, entry.requestId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

async function readResult(config: HostopsConfig, requestId: string): Promise<StoredResult | null> {
  try {
    return JSON.parse(await readFile(resultPath(config, requestId), 'utf8')) as StoredResult;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new HttpError(500, 'invalid-state', 'Stored result is invalid JSON.');
    throw error;
  }
}

export function createHostopsServer(
  config: HostopsConfig,
  dependencies: HostopsServerDependencies = {},
): HostopsServer {
  const service = dependencies.service ?? new HostopsRunner(config);
  let busy: string | null = null;
  let auditQueue: Promise<void> = Promise.resolve();

  function appendAudit(entry: AuditEntry): Promise<void> {
    auditQueue = auditQueue.then(async () => {
      await mkdir(config.workRoot, { recursive: true });
      await appendFile(config.auditFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
    }).catch(error => {
      console.error('hostops audit write failed:', error);
    });
    return auditQueue;
  }

  async function exclusive<T>(operation: string, meta: OperationMeta, work: () => Promise<T>): Promise<T> {
    const at = (): string => new Date().toISOString();
    if (busy !== null) {
      await appendAudit({ at: at(), operation, ...meta, status: 'rejected', error: 'operation in progress' });
      throw new HttpError(409, 'busy', 'Another host operation is running.');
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
    requestId: string,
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
      await writeResult(config, {
        requestId,
        operation,
        status,
        result: status === 'succeeded' ? result : null,
        error,
        finishedAt: new Date().toISOString(),
      }).catch(writeError => {
        console.error('hostops result write failed:', writeError);
      });
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = request.method ?? 'GET';

    if (path === '/healthz') {
      if (method !== 'GET') {
        json(response, 405, errorBody('method-not-allowed', 'Method not allowed.'));
        return;
      }
      json(response, 200, { ok: true, service: 'forge-hostops' });
      return;
    }

    if (!authorized(request, config.token)) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      json(response, 401, errorBody('unauthorized', 'Unauthorized.'));
      return;
    }

    try {
      if (path === '/inventory') {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const result = await service.inventory();
        json(response, 200, { ok: true, ...result });
        return;
      }

      if (path === '/status') {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const host = validateHost(url.searchParams.get('host'));
        const unit = validateUnit(host, url.searchParams.get('unit'), 'status');
        const result = await service.status(host, unit);
        json(response, 200, { ok: true, ...result });
        return;
      }

      if (path === '/logs') {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const host = validateHost(url.searchParams.get('host'));
        const unit = validateUnit(host, url.searchParams.get('unit'), 'status');
        const lines = validateLines(url.searchParams.get('lines'), config.logLinesMax);
        const since = validateSince(url.searchParams.get('since'));
        const result = await service.logs(host, unit, lines, since);
        json(response, 200, { ok: true, ...result });
        return;
      }

      if (path === '/restart') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const host = validateHost(body.host);
        const unit = validateUnit(host, body.unit, 'restart');
        const requestId = validateRequestId(body.requestId);
        const approvalId = validateApprovalId(body.approvalId);
        const result = await runOperation(
          'restart',
          requestId,
          { requestId, approvalId, host, unit },
          () => service.restart(host, unit),
        );
        json(response, 200, { ok: true, ...result });
        return;
      }

      const resultMatch = /^\/results\/([^/]+)$/.exec(path);
      if (resultMatch) {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        let rawId: string;
        try {
          rawId = decodeURIComponent(resultMatch[1]!);
        } catch {
          throw new HttpError(400, 'invalid-request-id', 'requestId must be 1-200 safe characters.');
        }
        const id = validateRequestId(rawId);
        const stored = await readResult(config, id);
        if (!stored) throw new HttpError(404, 'result-not-found', 'Result not found.');
        json(response, 200, stored);
        return;
      }

      throw new HttpError(404, 'not-found', 'Not found.');
    } catch (error) {
      if (error instanceof HttpError) {
        json(response, error.status, errorBody(error.code, error.message));
        return;
      }
      if (error instanceof AllowlistError) {
        json(response, 400, errorBody(error.code, error.message));
        return;
      }
      console.error('hostops request failed:', error instanceof Error ? error.message : String(error));
      json(response, 500, errorBody('internal', 'Internal server error.'));
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  return { server, service };
}
