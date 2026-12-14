import { createHash, randomUUID } from 'node:crypto';
import type {
  HostAction,
  HostActorType,
  HostAudit,
  HostPersistence,
  HostRequest,
  HostStatus,
} from './hostops-store.ts';
import type { HostopsServiceClient } from './hostops-service.ts';
import {
  createAutonomyPolicy,
  riskClassFor,
  type AutonomyPolicy,
  type AutonomyResult,
} from './autonomy-policy.ts';
import type { AutonomyAuditLog } from './autonomy-audit-log.ts';
import { findPendingConflict, findPendingRequest } from './pending-request.ts';
import { HttpError, object } from './validation.ts';

export interface HostActor {
  type: HostActorType;
  id: string;
  label: string;
}

export interface HostContext {
  ip?: string;
  userAgent?: string;
}

export interface HostopsServiceOptions {
  now?: () => number;
  newId?: () => string;
  approvalTtlMs?: number;
  autonomy?: AutonomyPolicy;
  autonomyAuditLog?: AutonomyAuditLog;
}

const policyActor: HostActor = { type: 'token', id: 'autonomy-policy', label: 'autonomy-policy' };

const defaultApprovalTtlMs = 24 * 60 * 60 * 1000;
const maxReason = 1000;
const maxError = 1000;
const maxJson = 16000;
const maxJsonPreview = 8000;
const maxLines = 500;
const logWindows = new Set(['15m', '1h', '6h', '24h', '7d']);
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

function identifierInput(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string') throw new HttpError(400, `${field} is required.`);
  const result = value.trim();
  if (!result || result.length > max || /[\u0000-\u001f\u007f]/.test(result)) {
    throw new HttpError(400, `${field} must be nonblank text of at most ${max} characters.`);
  }
  return result;
}

function linesInput(value: unknown): number {
  if (value === undefined || value === null || value === '') return 200;
  const lines = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(lines) || lines < 1 || lines > maxLines) {
    throw new HttpError(400, `Lines must be an integer from 1 to ${maxLines}.`);
  }
  return lines;
}

function sinceInput(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !logWindows.has(value)) {
    throw new HttpError(400, `Since must be one of ${[...logWindows].join(', ')}.`);
  }
  return value;
}

export function unitFingerprint(value: unknown): string | null {
  const root = recordValue(value);
  if (!root) return null;
  const candidates = [root, recordValue(root.unit), recordValue(root.status), recordValue(root.service)];
  for (const candidate of candidates) {
    if (!candidate) continue;
    for (const key of ['fingerprint', 'unitFingerprint']) {
      const item = candidate[key];
      if (typeof item === 'string' && item.trim()) return item.trim();
    }
  }
  const status = recordValue(root.status) ?? recordValue(root.unit) ?? root;
  const picked: Record<string, unknown> = {};
  for (const key of ['host', 'unit']) {
    if (typeof root[key] === 'string') picked[key] = root[key];
  }
  let hasStatusField = false;
  for (const key of [
    'Id', 'id', 'FragmentPath', 'fragmentPath',
    'LoadState', 'loadState', 'UnitFileState', 'unitFileState',
  ]) {
    if (status[key] !== undefined) {
      picked[key] = status[key];
      hasStatusField = true;
    }
  }
  if (!hasStatusField) return null;
  return createHash('sha256').update(JSON.stringify(picked)).digest('hex').slice(0, 32);
}

function restartAllowedFromInventory(value: unknown, host: string, unit: string): boolean | null {
  const root = recordValue(value);
  if (!root) return null;
  const hosts = root.hosts;
  if (!Array.isArray(hosts)) return null;
  for (const hostValue of hosts) {
    const hostRecord = recordValue(hostValue);
    if (!hostRecord) continue;
    const hostName = hostRecord.host ?? hostRecord.name ?? hostRecord.hostName ?? hostRecord.id;
    if (hostName !== host) continue;
    const units = hostRecord.units ?? hostRecord.services;
    if (!Array.isArray(units)) return null;
    for (const unitValue of units) {
      const unitRecord = recordValue(unitValue);
      if (!unitRecord) continue;
      const unitName = unitRecord.unit ?? unitRecord.name ?? unitRecord.unitName ?? unitRecord.id;
      if (unitName !== unit) continue;
      const allowed = unitRecord.restartAllowed ?? unitRecord.restartable ?? unitRecord.allowRestart;
      if (typeof allowed === 'boolean') return allowed;
      if (allowed === 'true') return true;
      if (allowed === 'false') return false;
      return null;
    }
    return null;
  }
  return null;
}

export class HostopsService {
  private readonly persistence: HostPersistence;
  private readonly client: HostopsServiceClient;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly approvalTtlMs: number;
  private readonly autonomy: AutonomyPolicy;
  private readonly autonomyAuditLog?: AutonomyAuditLog;

  constructor(persistence: HostPersistence, client: HostopsServiceClient, options: HostopsServiceOptions = {}) {
    this.persistence = persistence;
    this.client = client;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.approvalTtlMs = options.approvalTtlMs ?? defaultApprovalTtlMs;
    this.autonomy = options.autonomy ?? createAutonomyPolicy();
    this.autonomyAuditLog = options.autonomyAuditLog;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private async audit(
    actor: HostActor,
    action: string,
    request: HostRequest | null,
    status: string | null,
    context: HostContext,
    requestJson: unknown,
    resultJson: unknown,
    policy?: AutonomyResult | null,
  ): Promise<void> {
    const policyFields = policy
      ? {
          riskClass: policy.riskClass,
          decision: policy.decision,
          policyReason: policy.reason,
          fingerprint: policy.fingerprint,
          revision: policy.revision,
        }
      : {};
    const withPolicy = (value: unknown): unknown => {
      if (!policy) return value;
      return {
        ...(recordValue(value) ?? { value }),
        policy: {
          riskClass: policy.riskClass,
          decision: policy.decision,
          reason: policy.reason,
          ttlMs: policy.ttlMs,
          fingerprint: policy.fingerprint,
          revision: policy.revision,
        },
      };
    };
    const record: HostAudit = {
      id: this.newId(),
      actorType: actor.type,
      actorId: actor.id,
      actorLabel: actor.label,
      action,
      requestId: request?.id ?? null,
      host: request?.host ?? null,
      unit: request?.unit ?? null,
      status,
      requestJson: safeJson(withPolicy(requestJson)),
      resultJson: safeJson(resultJson),
      ip: (context.ip ?? '').slice(0, 200),
      userAgent: (context.userAgent ?? '').slice(0, 500),
      createdAt: this.timestamp(),
      ...policyFields,
    };
    await this.persistence.createAudit(record);
  }

  private async recordAutonomyDecision(
    actor: HostActor,
    request: HostRequest,
    decision: AutonomyResult,
  ): Promise<void> {
    await this.autonomyAuditLog?.decision({
      timestamp: this.timestamp(),
      action: 'host.restart',
      requestId: request.id,
      riskClass: decision.riskClass,
      decision: decision.decision,
      reason: decision.reason,
      fingerprint: decision.fingerprint,
      revision: decision.revision,
      actorType: actor.type,
      actorId: actor.id,
      actorLabel: actor.label,
    });
  }

  private async recordAutonomyResult(
    actor: HostActor,
    request: HostRequest,
    status: HostStatus,
    policy?: AutonomyResult | null,
  ): Promise<void> {
    await this.autonomyAuditLog?.result({
      timestamp: this.timestamp(),
      action: 'host.restart',
      requestId: request.id,
      riskClass: policy?.riskClass ?? riskClassFor('host.restart'),
      decision: policy?.decision ?? 'owner',
      reason: policy?.reason ?? 'owner-approved execution',
      fingerprint: request.unitFingerprint,
      revision: null,
      actorType: actor.type,
      actorId: actor.id,
      actorLabel: actor.label,
      status,
    });
  }

  async list(actor: HostActor, limit: number, context: HostContext = {}): Promise<HostRequest[]> {
    const requests = await this.persistence.requests(Math.min(200, Math.max(1, limit)));
    await this.audit(actor, 'hostops.list', null, 'ok', context, { limit }, { count: requests.length });
    return requests;
  }

  async get(actor: HostActor, requestId: string, context: HostContext = {}): Promise<HostRequest> {
    const request = await this.requireRequest(requestId);
    await this.audit(actor, 'hostops.get', request, request.status, context, { id: requestId }, { status: request.status });
    return request;
  }

  async audits(limit: number): Promise<HostAudit[]> {
    return this.persistence.audits(Math.min(200, Math.max(1, limit)));
  }

  async inventory(actor: HostActor, context: HostContext = {}): Promise<unknown> {
    const inventory = await this.client.inventory();
    await this.audit(actor, 'hostops.inventory', null, 'ok', context, {}, { ok: true });
    return inventory;
  }

  async status(actor: HostActor, host: string, unit: string, context: HostContext = {}): Promise<unknown> {
    const hostName = identifierInput(host, 'Host');
    const unitName = identifierInput(unit, 'Unit');
    const status = await this.client.status(hostName, unitName);
    await this.audit(actor, 'hostops.status', null, 'ok', context, { host: hostName, unit: unitName }, { ok: true });
    return status;
  }

  async logs(
    actor: HostActor,
    host: string,
    unit: string,
    lines: unknown,
    since: unknown,
    context: HostContext = {},
  ): Promise<unknown> {
    const hostName = identifierInput(host, 'Host');
    const unitName = identifierInput(unit, 'Unit');
    const count = linesInput(lines);
    const window = sinceInput(since);
    const logs = await this.client.logs(hostName, unitName, count, window);
    await this.audit(actor, 'hostops.logs', null, 'ok', context,
      { host: hostName, unit: unitName, lines: count, ...(window ? { since: window } : {}) },
      { ok: true });
    return logs;
  }

  async requestRestart(actor: HostActor, value: unknown, context: HostContext = {}): Promise<HostRequest> {
    const input = object(value, ['host', 'unit', 'reason']);
    const host = identifierInput(input.host, 'Host');
    const unit = identifierInput(input.unit, 'Unit');
    const reason = reasonInput(input.reason);
    const inventory = await this.client.inventory();
    if (restartAllowedFromInventory(inventory, host, unit) !== true) {
      throw new HttpError(403, `Unit ${unit} is not allowed to restart.`);
    }
    const status = await this.client.status(host, unit);
    const fingerprint = unitFingerprint(status);
    if (!fingerprint) {
      throw new HttpError(502, 'The host operations service did not report a unit fingerprint.');
    }
    const pending = await this.persistence.requests(200);
    const requestedByActor = (request: HostRequest) => this.sameActor(actor, request);
    const existing = findPendingRequest(pending,
      request => requestedByActor(request)
        && request.action === 'restart'
        && request.host === host
        && request.unit === unit
        && request.unitFingerprint === fingerprint,
      request => this.isExpired(request));
    if (existing) return existing;
    const conflict = findPendingConflict(pending,
      request => requestedByActor(request)
        && request.action === 'restart'
        && request.host === host
        && request.unit === unit,
      request => this.isExpired(request));
    if (conflict) {
      throw new HttpError(409,
        `A pending restart request ${conflict.id} exists with a different fingerprint; re-read status and reconcile instead of resubmitting.`);
    }
    const decision = this.autonomy.decide('host.restart', actor, { host, unit, fingerprint });
    const request = await this.createRequest({
      action: 'restart',
      host,
      unit,
      reason,
      status: 'pending',
      actor,
      unitFingerprint: fingerprint,
      approval: true,
    });
    await this.audit(actor, 'hostops.restart.request', request, request.status, context,
      { host, unit, reason }, { approvalId: request.approvalId, unitFingerprint: fingerprint }, decision);
    await this.recordAutonomyDecision(actor, request, decision);
    if (decision.decision === 'auto') {
      return this.autoApproveRestart(actor, request, context, decision);
    }
    return request;
  }

  private async autoApproveRestart(
    actor: HostActor,
    request: HostRequest,
    context: HostContext,
    decision: AutonomyResult,
  ): Promise<HostRequest> {
    if (this.isExpiredWithTtl(request, decision.ttlMs)) {
      const now = this.timestamp();
      const expired = await this.persistence.updateRequest(request.id, {
        status: 'expired',
        decidedAt: now,
        decidedByLabel: policyActor.label,
        updatedAt: now,
      }, { status: 'pending', consumedAt: null });
      await this.audit(actor, 'hostops.expire', expired ?? request, 'expired', context,
        { id: request.id }, { reason: 'autonomy approval expired' }, decision);
      throw new HttpError(409, 'Autonomy approval expired.');
    }
    let currentFingerprint: string | null = null;
    try {
      currentFingerprint = unitFingerprint(await this.client.status(request.host, request.unit));
    } catch {
      currentFingerprint = null;
    }
    if (!request.unitFingerprint || !currentFingerprint || currentFingerprint !== request.unitFingerprint) {
      await this.audit(actor, 'hostops.autonomy-fallback', request, 'pending', context,
        { id: request.id },
        { reason: 'Host unit changed before the auto approval could be claimed.' },
        decision);
      return request;
    }
    const now = this.timestamp();
    const claimed = await this.persistence.updateRequest(request.id, {
      status: 'approved',
      decidedAt: now,
      decidedByLabel: policyActor.label,
      consumedAt: now,
      updatedAt: now,
    }, { status: 'pending', consumedAt: null });
    if (!claimed) throw new HttpError(409, 'Host operation request was already decided.');
    return this.executeApproved(policyActor, claimed, context, decision);
  }

  async approve(actor: HostActor, requestId: string, context: HostContext = {}): Promise<HostRequest> {
    const request = await this.requireRequest(requestId);
    if (request.status !== 'pending') throw new HttpError(409, 'Host operation request is not pending.');
    if (request.consumedAt !== null) throw new HttpError(409, 'Host operation request was already consumed.');
    if (request.action !== 'restart') throw new HttpError(409, 'Only restart requests require approval.');
    if (this.isExpired(request)) {
      const now = this.timestamp();
      const expired = await this.persistence.updateRequest(request.id, {
        status: 'expired',
        decidedAt: now,
        decidedByLabel: actor.label,
        updatedAt: now,
      }, { status: 'pending', consumedAt: null });
      await this.audit(actor, 'hostops.expire', expired ?? request, 'expired', context, { id: request.id }, { reason: 'expired' });
      throw new HttpError(409, 'Host operation request expired.');
    }
    const status = await this.client.status(request.host, request.unit);
    const currentFingerprint = unitFingerprint(status);
    if (!request.unitFingerprint || !currentFingerprint || currentFingerprint !== request.unitFingerprint) {
      throw new HttpError(409, 'Host unit changed since approval was requested.');
    }
    const now = this.timestamp();
    const claimed = await this.persistence.updateRequest(request.id, {
      status: 'approved',
      decidedAt: now,
      decidedByLabel: actor.label,
      consumedAt: now,
      updatedAt: now,
    }, { status: 'pending', consumedAt: null });
    if (!claimed) throw new HttpError(409, 'Host operation request was already decided.');
    return this.executeApproved(actor, claimed, context);
  }

  async reject(actor: HostActor, requestId: string, value: unknown, context: HostContext = {}): Promise<HostRequest> {
    const input = value === undefined || value === null ? {} : object(value, ['reason']);
    const reason = reasonInput(input.reason);
    const request = await this.requireRequest(requestId);
    if (request.status !== 'pending') throw new HttpError(409, 'Host operation request is not pending.');
    if (request.consumedAt !== null) throw new HttpError(409, 'Host operation request was already consumed.');
    const now = this.timestamp();
    const updated = await this.persistence.updateRequest(request.id, {
      status: 'rejected',
      decidedAt: now,
      decidedByLabel: actor.label,
      updatedAt: now,
      ...(reason ? { resultJson: safeJson({ reason }) } : {}),
    }, { status: 'pending', consumedAt: null });
    if (!updated) throw new HttpError(409, 'Host operation request was already decided.');
    await this.audit(actor, 'hostops.reject', updated, 'rejected', context, { id: request.id, reason }, { status: 'rejected' });
    return updated;
  }

  private async requireRequest(requestId: string): Promise<HostRequest> {
    const request = await this.persistence.request(requestId);
    if (!request) throw new HttpError(404, 'Host operation request not found.');
    return request;
  }

  private sameActor(actor: HostActor, request: HostRequest): boolean {
    return request.requestedByType === actor.type && request.requestedById === actor.id;
  }

  private isExpired(request: HostRequest): boolean {
    const created = Date.parse(request.createdAt);
    return Number.isFinite(created) && this.now() - created > this.approvalTtlMs;
  }

  private isExpiredWithTtl(request: HostRequest, ttlMs: number): boolean {
    if (ttlMs <= 0) return false;
    const created = Date.parse(request.createdAt);
    return Number.isFinite(created) && this.now() - created > ttlMs;
  }

  private async createRequest(input: {
    action: HostAction;
    host: string;
    unit: string;
    reason: string;
    status: HostStatus;
    actor: HostActor;
    unitFingerprint: string | null;
    approval?: boolean;
  }): Promise<HostRequest> {
    const now = this.timestamp();
    const record: HostRequest = {
      id: this.newId(),
      action: input.action,
      host: input.host,
      unit: input.unit,
      reason: input.reason,
      status: input.status,
      requestedByType: input.actor.type,
      requestedById: input.actor.id,
      requestedByLabel: input.actor.label,
      approvalId: input.approval ? this.newId() : null,
      unitFingerprint: input.unitFingerprint,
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
    actor: HostActor,
    request: HostRequest,
    context: HostContext,
    policy?: AutonomyResult | null,
  ): Promise<HostRequest> {
    if (!request.approvalId) throw new HttpError(409, 'Host operation request has no approval.');
    const runningAt = this.timestamp();
    await this.persistence.updateRequest(request.id, { status: 'running', updatedAt: runningAt });
    let result: unknown;
    let status: HostStatus = 'succeeded';
    let error: string | null = null;
    try {
      result = await this.client.restart(request.host, request.unit, request.id, request.approvalId);
    } catch (cause) {
      status = 'failed';
      error = safeError(cause);
      result = { error };
    }
    const now = this.timestamp();
    const updated = await this.persistence.updateRequest(request.id, {
      status,
      resultJson: safeJson(result),
      error,
      updatedAt: now,
    });
    const final = updated ?? { ...request, status, resultJson: safeJson(result), error, updatedAt: now };
    await this.audit(actor, 'hostops.approve', final, status, context,
      { id: request.id, approvalId: request.approvalId },
      { status, host: request.host, unit: request.unit }, policy);
    await this.recordAutonomyResult(actor, request, status, policy);
    return final;
  }
}
