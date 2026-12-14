import { randomUUID } from 'node:crypto';
import type {
  BrowserProdActorType,
  BrowserProdAuditRecord,
  BrowserProdColorScheme,
  BrowserProdPersistence,
  BrowserProdRequestRecord,
  BrowserProdStatus,
  BrowserProdViewport,
} from './browser-prod-store.ts';
import type { BrowserServiceClient } from './browser-service.ts';
import { browserProdOpenInput } from './browser-service.ts';
import type { ReleaseServiceClient } from './release-service.ts';
import { findPendingConflict, findPendingRequest } from './pending-request.ts';
import { HttpError, object } from './validation.ts';

export interface BrowserProdActor {
  type: BrowserProdActorType;
  id: string;
  label: string;
}

export interface BrowserProdContext {
  ip?: string;
  userAgent?: string;
}

export interface BrowserProdOptions {
  now?: () => number;
  newId?: () => string;
  approvalTtlMs?: number;
}

const defaultApprovalTtlMs = 24 * 60 * 60 * 1000;
const maxReason = 1000;
const maxError = 1000;
const maxJson = 16000;
const maxJsonPreview = 8000;
const maxPath = 512;
const secretKeyPattern = /token|secret|password|passwd|authorization|api[-_]?key|credential/i;

function recordValue(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map(item => redact(item, depth + 1));
  const record = recordValue(value);
  if (record) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record).slice(0, 100)) {
      result[key] = secretKeyPattern.test(key) ? '[redacted]' : redact(item, depth + 1);
    }
    return result;
  }
  if (typeof value === 'string') return value.length > 1000 ? `${value.slice(0, 1000)}…` : value;
  return value;
}

function safeJson(value: unknown): string {
  let encoded: string;
  try {
    const json = JSON.stringify(redact(value));
    encoded = json === undefined ? 'null' : json;
  } catch {
    return '"[unserializable]"';
  }
  if (encoded.length <= maxJson) return encoded;
  return JSON.stringify({
    truncated: true,
    originalLength: encoded.length,
    preview: encoded.slice(0, maxJsonPreview),
  });
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, maxError);
}

function reasonInput(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, 'Reason must be text.');
  const reason = value.trim();
  if (reason.length > maxReason) throw new HttpError(400, `Reason must be at most ${maxReason} characters.`);
  return reason;
}

function targetInput(value: unknown): 'prod' {
  if (value === undefined || value === null) return 'prod';
  if (value !== 'prod') throw new HttpError(400, 'Only the prod browser target is supported.');
  return 'prod';
}

function pathInput(value: unknown): string {
  if (value === undefined || value === null || value === '') return '/';
  if (typeof value !== 'string') throw new HttpError(400, 'Path must be a string.');
  if (!value.startsWith('/') || value.length > maxPath) {
    throw new HttpError(400, `Path must start with / and be at most ${maxPath} characters.`);
  }
  if (value.includes('?') || value.includes('#')) {
    throw new HttpError(400, 'Path must not contain a query string or fragment.');
  }
  if (value.includes('//') || value.includes('..') || value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new HttpError(400, 'Path contains an unsafe segment.');
  }
  return value;
}

function viewportInput(value: unknown): BrowserProdViewport {
  if (value === undefined || value === null) return 'desktop';
  if (value !== 'desktop' && value !== 'mobile') throw new HttpError(400, 'Invalid viewport.');
  return value;
}

function colorSchemeInput(value: unknown): BrowserProdColorScheme {
  if (value === undefined || value === null) return 'light';
  if (value !== 'light' && value !== 'dark') throw new HttpError(400, 'Invalid colorScheme.');
  return value;
}

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function booleanValue(value: unknown): string | null {
  return typeof value === 'boolean' ? String(value) : null;
}

export function prodRevisionFromStatus(value: unknown): string {
  const root = recordValue(value);
  if (!root) throw new HttpError(502, 'The release service returned an invalid status.');
  // Current release status wraps prod state; the flat shape is a documented
  // fallback for older or partial release-service responses.
  const prod = recordValue(root.prod) ?? root;
  const revision = firstString(prod, ['revision', 'commit', 'sha', 'sourceRevision', 'gitRevision']);
  const artifactId = firstString(prod, ['currentUi', 'artifactId', 'artifact', 'uiId']);
  const app = recordValue(prod.status) ?? recordValue(root.status) ?? prod;
  const ok = booleanValue(app.ok);
  const store = stringValue(app.store);
  const graph = stringValue(app.graph);
  if (!revision && !artifactId) {
    throw new HttpError(502, 'The release service did not report a prod revision.');
  }
  return `revision=${revision ?? '-'} artifact=${artifactId ?? '-'} ok=${ok ?? '-'} store=${store ?? '-'} graph=${graph ?? '-'}`;
}

function sessionIdFrom(value: unknown): string | null {
  const root = recordValue(value);
  if (!root) return null;
  const session = recordValue(root.session);
  for (const candidate of [session?.id, root.sessionId, root.id]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

export class BrowserProdService {
  private readonly persistence: BrowserProdPersistence;
  private readonly browser: BrowserServiceClient;
  private readonly releases: ReleaseServiceClient;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly approvalTtlMs: number;

  constructor(
    persistence: BrowserProdPersistence,
    browser: BrowserServiceClient,
    releases: ReleaseServiceClient,
    options: BrowserProdOptions = {},
  ) {
    this.persistence = persistence;
    this.browser = browser;
    this.releases = releases;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.approvalTtlMs = options.approvalTtlMs ?? defaultApprovalTtlMs;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private async audit(
    actor: BrowserProdActor,
    action: string,
    request: BrowserProdRequestRecord | null,
    status: string | null,
    context: BrowserProdContext,
    requestJson: unknown,
    resultJson: unknown,
  ): Promise<void> {
    const record: BrowserProdAuditRecord = {
      id: this.newId(),
      actorType: actor.type,
      actorId: actor.id,
      actorLabel: actor.label,
      action,
      requestId: request?.id ?? null,
      target: request?.target ?? 'prod',
      status,
      requestJson: safeJson(requestJson),
      resultJson: safeJson(resultJson),
      ip: (context.ip ?? '').slice(0, 200),
      userAgent: (context.userAgent ?? '').slice(0, 500),
      createdAt: this.timestamp(),
    };
    await this.persistence.createAudit(record);
  }

  private async currentProdRevision(): Promise<string> {
    return prodRevisionFromStatus(await this.releases.status());
  }

  async list(actor: BrowserProdActor, limit: number, context: BrowserProdContext = {}): Promise<BrowserProdRequestRecord[]> {
    const requests = await this.persistence.requests(Math.min(200, Math.max(1, limit)));
    await this.audit(actor, 'browser.prod.list', null, 'ok', context, { limit }, { count: requests.length });
    return requests;
  }

  async get(actor: BrowserProdActor, requestId: string, context: BrowserProdContext = {}): Promise<BrowserProdRequestRecord> {
    const request = await this.requireRequest(requestId);
    await this.audit(actor, 'browser.prod.get', request, request.status, context, { id: requestId }, { status: request.status });
    return request;
  }

  async audits(limit: number): Promise<BrowserProdAuditRecord[]> {
    return this.persistence.audits(Math.min(200, Math.max(1, limit)));
  }

  async requestOpen(actor: BrowserProdActor, value: unknown, context: BrowserProdContext = {}): Promise<BrowserProdRequestRecord> {
    const input = object(value === undefined || value === null ? {} : value, ['target', 'path', 'viewport', 'colorScheme', 'reason']);
    const target = targetInput(input.target);
    const path = pathInput(input.path);
    const viewport = viewportInput(input.viewport);
    const colorScheme = colorSchemeInput(input.colorScheme);
    const reason = reasonInput(input.reason);
    const prodRevision = await this.currentProdRevision();
    const pending = await this.persistence.requests(200);
    const requestedByActor = (request: BrowserProdRequestRecord) => this.sameActor(actor, request);
    const matchesTarget = (request: BrowserProdRequestRecord) => requestedByActor(request)
      && request.action === 'open'
      && request.target === target
      && request.path === path
      && request.viewport === viewport
      && request.colorScheme === colorScheme;
    const existing = findPendingRequest(pending,
      request => matchesTarget(request) && request.prodRevision === prodRevision,
      request => this.isExpired(request));
    if (existing) return existing;
    const conflict = findPendingConflict(pending, matchesTarget, request => this.isExpired(request));
    if (conflict) {
      throw new HttpError(409,
        `A pending open request ${conflict.id} exists with a different revision; re-read status and reconcile instead of resubmitting.`);
    }
    const request = await this.createRequest({
      target,
      path,
      viewport,
      colorScheme,
      reason,
      actor,
      prodRevision,
    });
    await this.audit(actor, 'browser.prod.request', request, request.status, context,
      { target, path, viewport, colorScheme, reason },
      { approvalId: request.approvalId, prodRevision });
    return request;
  }

  async approve(actor: BrowserProdActor, requestId: string, context: BrowserProdContext = {}): Promise<BrowserProdRequestRecord> {
    const request = await this.requireRequest(requestId);
    if (request.status !== 'pending') throw new HttpError(409, 'Prod browser request is not pending.');
    if (request.consumedAt !== null) throw new HttpError(409, 'Prod browser request was already consumed.');
    if (request.action !== 'open') throw new HttpError(409, 'Only prod browser open requests require approval.');
    if (this.isExpired(request)) {
      const now = this.timestamp();
      const expired = await this.persistence.updateRequest(request.id, {
        status: 'expired',
        decidedAt: now,
        decidedByLabel: actor.label,
        updatedAt: now,
      }, { status: 'pending', consumedAt: null });
      await this.audit(actor, 'browser.prod.expire', expired ?? request, 'expired', context, { id: request.id }, { reason: 'expired' });
      throw new HttpError(409, 'Prod browser request expired.');
    }
    const currentRevision = await this.currentProdRevision();
    if (currentRevision !== request.prodRevision) {
      throw new HttpError(409, 'Prod revision changed since the browser request was created.');
    }
    const now = this.timestamp();
    const claimed = await this.persistence.updateRequest(request.id, {
      status: 'approved',
      decidedAt: now,
      decidedByLabel: actor.label,
      consumedAt: now,
      updatedAt: now,
    }, { status: 'pending', consumedAt: null });
    if (!claimed) throw new HttpError(409, 'Prod browser request was already decided.');
    return this.executeApproved(actor, claimed, context);
  }

  async reject(actor: BrowserProdActor, requestId: string, value: unknown, context: BrowserProdContext = {}): Promise<BrowserProdRequestRecord> {
    const input = value === undefined || value === null ? {} : object(value, ['reason']);
    const reason = reasonInput(input.reason);
    const request = await this.requireRequest(requestId);
    if (request.status !== 'pending') throw new HttpError(409, 'Prod browser request is not pending.');
    if (request.consumedAt !== null) throw new HttpError(409, 'Prod browser request was already consumed.');
    const now = this.timestamp();
    const updated = await this.persistence.updateRequest(request.id, {
      status: 'rejected',
      decidedAt: now,
      decidedByLabel: actor.label,
      updatedAt: now,
      ...(reason ? { resultJson: safeJson({ reason }) } : {}),
    }, { status: 'pending', consumedAt: null });
    if (!updated) throw new HttpError(409, 'Prod browser request was already decided.');
    await this.audit(actor, 'browser.prod.reject', updated, 'rejected', context, { id: request.id, reason }, { status: 'rejected' });
    return updated;
  }

  private async requireRequest(requestId: string): Promise<BrowserProdRequestRecord> {
    const request = await this.persistence.request(requestId);
    if (!request) throw new HttpError(404, 'Prod browser request not found.');
    return request;
  }

  private sameActor(actor: BrowserProdActor, request: BrowserProdRequestRecord): boolean {
    return request.requestedByType === actor.type && request.requestedById === actor.id;
  }

  private isExpired(request: BrowserProdRequestRecord): boolean {
    const created = Date.parse(request.createdAt);
    return Number.isFinite(created) && this.now() - created > this.approvalTtlMs;
  }

  private async createRequest(input: {
    target: 'prod';
    path: string;
    viewport: BrowserProdViewport;
    colorScheme: BrowserProdColorScheme;
    reason: string;
    actor: BrowserProdActor;
    prodRevision: string;
  }): Promise<BrowserProdRequestRecord> {
    const now = this.timestamp();
    const record: BrowserProdRequestRecord = {
      id: this.newId(),
      action: 'open',
      target: input.target,
      path: input.path,
      viewport: input.viewport,
      colorScheme: input.colorScheme,
      reason: input.reason,
      status: 'pending',
      requestedByType: input.actor.type,
      requestedById: input.actor.id,
      requestedByLabel: input.actor.label,
      approvalId: this.newId(),
      prodRevision: input.prodRevision,
      sessionId: null,
      resultJson: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      decidedAt: null,
      decidedByLabel: null,
      consumedAt: null,
    };
    return this.persistence.createRequest(record);
  }

  private async executeApproved(
    actor: BrowserProdActor,
    request: BrowserProdRequestRecord,
    context: BrowserProdContext,
  ): Promise<BrowserProdRequestRecord> {
    if (!request.approvalId) throw new HttpError(409, 'Prod browser request has no approval.');
    const runningAt = this.timestamp();
    await this.persistence.updateRequest(request.id, { status: 'running', updatedAt: runningAt });
    let result: unknown;
    let status: BrowserProdStatus = 'succeeded';
    let sessionId: string | null = null;
    let error: string | null = null;
    try {
      result = await this.browser.open(browserProdOpenInput({
        target: 'prod',
        path: request.path,
        viewport: request.viewport,
        colorScheme: request.colorScheme,
      }));
      sessionId = sessionIdFrom(result);
      if (!sessionId) throw new HttpError(502, 'The browser service did not return a session id.');
    } catch (cause) {
      status = 'failed';
      error = safeError(cause);
      result = { error };
    }
    const now = this.timestamp();
    const updated = await this.persistence.updateRequest(request.id, {
      status,
      sessionId,
      resultJson: safeJson(result),
      error,
      updatedAt: now,
    });
    const final = updated ?? { ...request, status, sessionId, resultJson: safeJson(result), error, updatedAt: now };
    await this.audit(actor, 'browser.prod.approve', final, status, context,
      { id: request.id, approvalId: request.approvalId, target: request.target },
      { status, sessionId, prodRevision: request.prodRevision });
    return final;
  }
}
