import { randomUUID } from 'node:crypto';
import type {
  ReleaseAction,
  ReleaseActorType,
  ReleaseAuditRecord,
  ReleasePersistence,
  ReleaseRequestRecord,
  ReleaseStatus,
} from './release-store.ts';
import type { ReleaseServiceClient } from './release-service.ts';
import {
  createAutonomyPolicy,
  riskClassFor,
  type AutonomyAction,
  type AutonomyPolicy,
  type AutonomyResult,
} from './autonomy-policy.ts';
import type { AutonomyAuditLog } from './autonomy-audit-log.ts';
import { findPendingConflict, findPendingRequest } from './pending-request.ts';
import { HttpError, object } from './validation.ts';

export interface ReleaseActor {
  type: ReleaseActorType;
  id: string;
  label: string;
}

export interface ReleaseContext {
  ip?: string;
  userAgent?: string;
}

export interface ReleaseServiceOptions {
  now?: () => number;
  newId?: () => string;
  approvalTtlMs?: number;
  devApprovalTtlMs?: number;
  reconcileIntervalMs?: number;
  reconcileTimeoutMs?: number;
  staleRunningMs?: number;
  autonomy?: AutonomyPolicy;
  autonomyAuditLog?: AutonomyAuditLog;
}

type DevAction = 'dev-up' | 'dev-down' | 'dev-refresh';

const devActions: readonly DevAction[] = ['dev-up', 'dev-down', 'dev-refresh'];

function isDevAction(action: ReleaseAction): action is DevAction {
  return (devActions as readonly ReleaseAction[]).includes(action);
}

function releaseActionKey(action: ReleaseAction): AutonomyAction {
  if (action === 'build') return 'release.build';
  if (action === 'deploy-dev') return 'release.deploy-dev';
  if (action === 'promote') return 'release.promote';
  if (action === 'rollback') return 'release.rollback';
  if (action === 'dev-up') return 'dev.up';
  if (action === 'dev-down') return 'dev.down';
  return 'dev.refresh';
}

function devActionKey(action: DevAction): AutonomyAction {
  return releaseActionKey(action);
}

const policyActor = { type: 'token' as const, id: 'autonomy-policy', label: 'autonomy-policy' };

const defaultApprovalTtlMs = 24 * 60 * 60 * 1000;
const defaultDevApprovalTtlMs = 24 * 60 * 60 * 1000;
const defaultReconcileIntervalMs = 2_000;
const defaultReconcileTimeoutMs = 60_000;
const defaultStaleRunningMs = 60 * 60 * 1000;
const maxReason = 1000;
const maxError = 1000;
const maxJson = 16000;
const maxJsonPreview = 8000;
const secretKeyPattern = /token|secret|password|passwd|authorization|api[-_]?key|credential/i;

function recordValue(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

function artifactValue(value: unknown): Record<string, unknown> {
  const record = recordValue(value);
  if (!record) throw new HttpError(502, 'The release service returned an invalid artifact.');
  return recordValue(record.artifact) ?? record;
}

function artifactIdentity(artifact: Record<string, unknown>): string | null {
  if (typeof artifact.id === 'string' && artifact.id.trim()) return artifact.id.trim();
  const manifest = recordValue(artifact.manifest);
  if (manifest && typeof manifest.id === 'string' && manifest.id.trim()) return manifest.id.trim();
  return null;
}

function revisionOf(value: Record<string, unknown>): string | null {
  for (const key of ['revision', 'commit', 'sha', 'sourceRevision', 'gitRevision']) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  for (const key of ['manifest', 'artifact', 'release', 'current', 'deployed', 'evidence', 'dev', 'prod']) {
    const nested = recordValue(value[key]);
    if (!nested) continue;
    const revision = revisionOf(nested);
    if (revision) return revision;
  }
  return null;
}

function hasDevEvidence(artifact: Record<string, unknown>): boolean {
  if (artifact.verified === true || artifact.devVerified === true) return true;
  for (const key of ['evidence', 'devEvidence', 'verification']) {
    const evidence = artifact[key];
    if (typeof evidence === 'boolean' && evidence) return true;
    const record = recordValue(evidence);
    if (record && Object.keys(record).length > 0) return true;
  }
  const manifest = recordValue(artifact.manifest);
  if (manifest) {
    if (manifest.verified === true || manifest.devVerified === true) return true;
    const evidence = recordValue(manifest.evidence) ?? recordValue(manifest.devEvidence);
    if (evidence && Object.keys(evidence).length > 0) return true;
  }
  return false;
}

function prodRevisionOf(value: Record<string, unknown>): string | null {
  for (const key of ['prod', 'production', 'promoted', 'currentProd', 'prodEvidence']) {
    const nested = recordValue(value[key]);
    if (!nested) continue;
    const revision = revisionOf(nested)
      ?? revisionOf(recordValue(nested.status) ?? {})
      ?? revisionOf(recordValue(nested.evidence) ?? {});
    if (revision) return revision;
  }
  return null;
}

function statusHealthy(value: unknown): { healthy: boolean; revision: string | null } {
  const record = recordValue(value);
  if (!record) throw new HttpError(502, 'The release service returned an invalid status.');
  const healthy = record.ok !== false && record.healthy !== false && record.status !== 'error' && record.status !== 'failed';
  return { healthy, revision: prodRevisionOf(record) ?? revisionOf(record) };
}

function devStatusFingerprint(value: unknown): string {
  const record = recordValue(value);
  const fingerprint = record?.fingerprint;
  if (typeof fingerprint !== 'string' || !fingerprint.trim()) {
    throw new HttpError(502, 'The release service returned an invalid dev status.');
  }
  return fingerprint.trim();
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

export function safeJson(value: unknown): string {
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

export class ReleaseService {
  private readonly persistence: ReleasePersistence;
  private readonly client: ReleaseServiceClient;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly approvalTtlMs: number;
  private readonly devApprovalTtlMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly reconcileTimeoutMs: number;
  private readonly staleRunningMs: number;
  private readonly autonomy: AutonomyPolicy;
  private readonly autonomyAuditLog?: AutonomyAuditLog;

  constructor(persistence: ReleasePersistence, client: ReleaseServiceClient, options: ReleaseServiceOptions = {}) {
    this.persistence = persistence;
    this.client = client;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.approvalTtlMs = options.approvalTtlMs ?? defaultApprovalTtlMs;
    this.devApprovalTtlMs = options.devApprovalTtlMs ?? defaultDevApprovalTtlMs;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? defaultReconcileIntervalMs;
    this.reconcileTimeoutMs = options.reconcileTimeoutMs ?? defaultReconcileTimeoutMs;
    this.staleRunningMs = options.staleRunningMs ?? defaultStaleRunningMs;
    this.autonomy = options.autonomy ?? createAutonomyPolicy();
    this.autonomyAuditLog = options.autonomyAuditLog;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private async audit(
    actor: ReleaseActor,
    action: string,
    request: ReleaseRequestRecord | null,
    status: string | null,
    context: ReleaseContext,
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
    const record: ReleaseAuditRecord = {
      id: this.newId(),
      actorType: actor.type,
      actorId: actor.id,
      actorLabel: actor.label,
      action,
      requestId: request?.id ?? null,
      artifactId: request?.artifactId ?? null,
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

  async list(actor: ReleaseActor, limit: number, context: ReleaseContext = {}): Promise<ReleaseRequestRecord[]> {
    const requests = await this.persistence.requests(Math.min(200, Math.max(1, limit)));
    await this.audit(actor, 'release.list', null, 'ok', context, { limit }, { count: requests.length });
    return requests;
  }

  async get(actor: ReleaseActor, requestId: string, context: ReleaseContext = {}): Promise<ReleaseRequestRecord> {
    const request = await this.requireRequest(requestId);
    await this.audit(actor, 'release.get', request, request.status, context, { id: requestId }, { status: request.status });
    return request;
  }

  async audits(limit: number): Promise<ReleaseAuditRecord[]> {
    return this.persistence.audits(Math.min(200, Math.max(1, limit)));
  }

  async reconcile(): Promise<void> {
    const requests = await this.persistence.requests(200);
    const actor: ReleaseActor = { type: 'token', id: 'release-reconciler', label: 'release reconciler' };
    await Promise.all(requests
      .filter(request => this.isReconcilable(request))
      .map(request => this.reconcileRequest(actor, request)));
  }

  private isReconcilable(request: ReleaseRequestRecord): boolean {
    return request.status === 'running'
      || (request.status === 'approved' && request.consumedAt !== null);
  }

  private isStaleRunning(request: ReleaseRequestRecord): boolean {
    const started = Date.parse(request.consumedAt ?? request.updatedAt ?? request.createdAt);
    return Number.isFinite(started) && this.now() - started > this.staleRunningMs;
  }

  private async reconcileRequest(actor: ReleaseActor, request: ReleaseRequestRecord): Promise<void> {
    let current = request;
    if (current.status === 'approved' && current.consumedAt !== null) {
      const running = await this.persistence.updateRequest(current.id, {
        status: 'running',
        updatedAt: this.timestamp(),
      }, { status: 'approved' });
      if (!running) return;
      current = running;
    }
    const deadline = this.now() + this.reconcileTimeoutMs;
    for (;;) {
      let outcome: unknown;
      try {
        outcome = await this.client.result(current.id);
      } catch {
        outcome = null;
      }
      const stored = recordValue(outcome);
      if (stored) {
        const status: ReleaseStatus = stored.status === 'failed' ? 'failed' : 'succeeded';
        const result = stored.result ?? null;
        const error = typeof stored.error === 'string' && stored.error ? stored.error : null;
        const updated = await this.persistence.updateRequest(current.id, {
          status,
          resultJson: safeJson(result),
          error,
          updatedAt: this.timestamp(),
        }, { status: 'running' });
        if (updated) {
          await this.audit(actor, 'release.reconcile', updated, status, {}, { id: current.id }, result);
        }
        return;
      }
      if (this.isStaleRunning(current)) {
        const error = 'No release result was recorded.';
        const updated = await this.persistence.updateRequest(current.id, {
          status: 'failed',
          resultJson: safeJson({ error }),
          error,
          updatedAt: this.timestamp(),
        }, { status: 'running' });
        if (updated) {
          await this.audit(actor, 'release.reconcile', updated, 'failed', {}, { id: current.id }, { error });
        }
        return;
      }
      if (this.now() + this.reconcileIntervalMs > deadline) return;
      await new Promise(resolve => setTimeout(resolve, this.reconcileIntervalMs));
    }
  }

  async build(actor: ReleaseActor, value: unknown, context: ReleaseContext = {}): Promise<ReleaseRequestRecord> {
    const input = object(value, ['revision']);
    const revision = identifierInput(input.revision, 'Revision');
    const request = await this.createRequest({
      action: 'build',
      artifactId: null,
      revision,
      status: 'running',
      reason: '',
      actor,
    });
    return this.executeImmediate(actor, request, context, 'release.build',
      () => this.client.build(revision, request.id));
  }

  async deployDev(actor: ReleaseActor, value: unknown, context: ReleaseContext = {}): Promise<ReleaseRequestRecord> {
    const input = object(value, ['artifactId']);
    const artifactId = identifierInput(input.artifactId, 'Artifact id');
    const request = await this.createRequest({
      action: 'deploy-dev',
      artifactId,
      revision: null,
      status: 'running',
      reason: '',
      actor,
    });
    return this.executeImmediate(actor, request, context, 'release.deploy-dev',
      () => this.client.deployDev(artifactId, request.id));
  }

  async promote(actor: ReleaseActor, value: unknown, context: ReleaseContext = {}): Promise<ReleaseRequestRecord> {
    const input = object(value, ['artifactId', 'reason']);
    const artifactId = identifierInput(input.artifactId, 'Artifact id');
    const reason = reasonInput(input.reason);
    const revision = await this.promotionRevision(artifactId);
    const pending = await this.persistence.requests(200);
    const existing = findPendingRequest(pending,
      request => this.sameActor(actor, request)
        && request.action === 'promote'
        && request.artifactId === artifactId
        && request.revision === revision,
      request => this.isExpired(request));
    if (existing) return existing;
    const request = await this.createRequest({
      action: 'promote',
      artifactId,
      revision,
      status: 'pending',
      reason,
      actor,
      approval: true,
    });
    await this.audit(actor, 'release.promote.request', request, request.status, context,
      { artifactId, reason }, { approvalId: request.approvalId, revision: request.revision });
    return request;
  }

  async rollback(actor: ReleaseActor, value: unknown, context: ReleaseContext = {}): Promise<ReleaseRequestRecord> {
    const input = object(value, ['backup', 'reason']);
    const backup = identifierInput(input.backup, 'Backup', 1000);
    const reason = reasonInput(input.reason);
    const revision = await this.rollbackRevision();
    const pending = await this.persistence.requests(200);
    const existing = findPendingRequest(pending,
      request => this.sameActor(actor, request)
        && request.action === 'rollback'
        && request.artifactId === backup
        && request.revision === revision,
      request => this.isExpired(request));
    if (existing) return existing;
    const request = await this.createRequest({
      action: 'rollback',
      artifactId: backup,
      revision,
      status: 'pending',
      reason,
      actor,
      approval: true,
    });
    await this.audit(actor, 'release.rollback.request', request, request.status, context,
      { backup, reason }, { approvalId: request.approvalId, revision: request.revision });
    return request;
  }

  async devStatus(actor: ReleaseActor, context: ReleaseContext = {}): Promise<unknown> {
    const status = await this.client.devStatus();
    await this.audit(actor, 'release.dev-status', null, 'ok', context, {}, status);
    return status;
  }

  async requestDevAction(
    actor: ReleaseActor,
    action: DevAction,
    value: unknown,
    context: ReleaseContext = {},
  ): Promise<ReleaseRequestRecord> {
    if (!isDevAction(action)) throw new HttpError(400, 'Unknown dev action.');
    const input = value === undefined || value === null ? {} : object(value, ['reason']);
    const reason = reasonInput(input.reason);
    const status = await this.client.devStatus();
    const fingerprint = devStatusFingerprint(status);
    await this.audit(actor, 'release.dev-status', null, 'ok', context, {}, status);
    const pending = await this.persistence.requests(200);
    const requestedByActor = (request: ReleaseRequestRecord) => this.sameActor(actor, request);
    const existing = findPendingRequest(pending,
      request => requestedByActor(request) && request.action === action && request.fingerprint === fingerprint,
      request => this.isExpired(request));
    if (existing) return existing;
    const conflict = findPendingConflict(pending,
      request => requestedByActor(request) && request.action === action,
      request => this.isExpired(request));
    if (conflict) {
      throw new HttpError(409,
        `A pending ${action} request ${conflict.id} exists with a different fingerprint; re-read status and reconcile instead of resubmitting.`);
    }
    const decision = this.autonomy.decide(devActionKey(action), actor, { fingerprint });
    const request = await this.createRequest({
      action,
      artifactId: null,
      revision: null,
      status: 'pending',
      reason,
      actor,
      approval: true,
      fingerprint,
    });
    await this.audit(actor, `release.${action}.request`, request, request.status, context,
      { reason }, { approvalId: request.approvalId, fingerprint }, decision);
    await this.recordAutonomyDecision(actor, request, decision);
    if (decision.decision === 'auto') {
      return this.autoApproveDev(actor, request, context, decision);
    }
    return request;
  }

  private async recordAutonomyDecision(
    actor: ReleaseActor,
    request: ReleaseRequestRecord,
    decision: AutonomyResult,
  ): Promise<void> {
    await this.autonomyAuditLog?.decision({
      timestamp: this.timestamp(),
      action: releaseActionKey(request.action),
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
    actor: ReleaseActor,
    request: ReleaseRequestRecord,
    status: ReleaseStatus,
    policy?: AutonomyResult | null,
  ): Promise<void> {
    const action = releaseActionKey(request.action);
    await this.autonomyAuditLog?.result({
      timestamp: this.timestamp(),
      action,
      requestId: request.id,
      riskClass: policy?.riskClass ?? riskClassFor(action),
      decision: policy?.decision ?? 'owner',
      reason: policy?.reason ?? 'owner-approved execution',
      fingerprint: request.fingerprint,
      revision: request.revision,
      actorType: actor.type,
      actorId: actor.id,
      actorLabel: actor.label,
      status,
    });
  }

  private async autoApproveDev(
    actor: ReleaseActor,
    request: ReleaseRequestRecord,
    context: ReleaseContext,
    decision: AutonomyResult,
  ): Promise<ReleaseRequestRecord> {
    if (this.isExpiredWithTtl(request, decision.ttlMs)) {
      const now = this.timestamp();
      const expired = await this.persistence.updateRequest(request.id, {
        status: 'expired',
        decidedAt: now,
        decidedByLabel: policyActor.label,
        updatedAt: now,
      }, { status: 'pending', consumedAt: null });
      await this.audit(actor, 'release.expire', expired ?? request, 'expired', context,
        { id: request.id }, { reason: 'autonomy approval expired' }, decision);
      throw new HttpError(409, 'Autonomy approval expired.');
    }
    try {
      await this.verifyDev(request);
    } catch {
      await this.audit(actor, 'release.autonomy-fallback', request, 'pending', context,
        { id: request.id },
        { reason: 'Dev status changed before the auto approval could be claimed.' },
        decision);
      return request;
    }
    const now = this.timestamp();
    const claimed = await this.persistence.updateRequest(request.id, {
      status: 'running',
      decidedAt: now,
      decidedByLabel: policyActor.label,
      consumedAt: now,
      updatedAt: now,
    }, { status: 'pending', consumedAt: null });
    if (!claimed) throw new HttpError(409, 'Release request was already decided.');
    return this.executeApproved(policyActor, claimed, context, decision);
  }

  async approve(actor: ReleaseActor, requestId: string, context: ReleaseContext = {}): Promise<ReleaseRequestRecord> {
    const request = await this.requireRequest(requestId);
    if (request.status !== 'pending') throw new HttpError(409, 'Release request is not pending.');
    if (request.consumedAt !== null) throw new HttpError(409, 'Release request was already consumed.');
    if (request.action !== 'promote' && request.action !== 'rollback' && !isDevAction(request.action)) {
      throw new HttpError(409, 'Only promote, rollback, and dev lifecycle requests require approval.');
    }
    if (this.isExpired(request)) {
      const now = this.timestamp();
      const expired = await this.persistence.updateRequest(request.id, {
        status: 'expired',
        decidedAt: now,
        decidedByLabel: actor.label,
        updatedAt: now,
      }, { status: 'pending', consumedAt: null });
      await this.audit(actor, 'release.expire', expired ?? request, 'expired', context, { id: request.id }, { reason: 'expired' });
      throw new HttpError(409, 'Release request expired.');
    }
    if (request.action === 'promote') await this.verifyPromotion(request);
    else if (request.action === 'rollback') await this.verifyRollback(request);
    else await this.verifyDev(request);
    const now = this.timestamp();
    const claimed = await this.persistence.updateRequest(request.id, {
      status: 'running',
      decidedAt: now,
      decidedByLabel: actor.label,
      consumedAt: now,
      updatedAt: now,
    }, { status: 'pending', consumedAt: null });
    if (!claimed) throw new HttpError(409, 'Release request was already decided.');
    return this.executeApproved(actor, claimed, context);
  }

  async reject(actor: ReleaseActor, requestId: string, value: unknown, context: ReleaseContext = {}): Promise<ReleaseRequestRecord> {
    const input = value === undefined || value === null ? {} : object(value, ['reason']);
    const reason = reasonInput(input.reason);
    const request = await this.requireRequest(requestId);
    if (request.status !== 'pending') throw new HttpError(409, 'Release request is not pending.');
    if (request.consumedAt !== null) throw new HttpError(409, 'Release request was already consumed.');
    const now = this.timestamp();
    const updated = await this.persistence.updateRequest(request.id, {
      status: 'rejected',
      decidedAt: now,
      decidedByLabel: actor.label,
      updatedAt: now,
      ...(reason ? { resultJson: safeJson({ reason }) } : {}),
    }, { status: 'pending', consumedAt: null });
    if (!updated) throw new HttpError(409, 'Release request was already decided.');
    await this.audit(actor, 'release.reject', updated, 'rejected', context, { id: request.id, reason }, { status: 'rejected' });
    return updated;
  }

  private async requireRequest(requestId: string): Promise<ReleaseRequestRecord> {
    const request = await this.persistence.request(requestId);
    if (!request) throw new HttpError(404, 'Release request not found.');
    return request;
  }

  private sameActor(actor: ReleaseActor, request: ReleaseRequestRecord): boolean {
    return request.requestedByType === actor.type && request.requestedById === actor.id;
  }

  private isExpired(request: ReleaseRequestRecord): boolean {
    const created = Date.parse(request.createdAt);
    const ttl = isDevAction(request.action) ? this.devApprovalTtlMs : this.approvalTtlMs;
    return Number.isFinite(created) && this.now() - created > ttl;
  }

  private isExpiredWithTtl(request: ReleaseRequestRecord, ttlMs: number): boolean {
    if (ttlMs <= 0) return false;
    const created = Date.parse(request.createdAt);
    return Number.isFinite(created) && this.now() - created > ttlMs;
  }

  private async createRequest(input: {
    action: ReleaseAction;
    artifactId: string | null;
    revision: string | null;
    status: ReleaseStatus;
    reason: string;
    actor: ReleaseActor;
    approval?: boolean;
    fingerprint?: string | null;
  }): Promise<ReleaseRequestRecord> {
    const now = this.timestamp();
    const record: ReleaseRequestRecord = {
      id: this.newId(),
      action: input.action,
      artifactId: input.artifactId,
      revision: input.revision,
      status: input.status,
      reason: input.reason,
      requestedByType: input.actor.type,
      requestedById: input.actor.id,
      requestedByLabel: input.actor.label,
      approvalId: input.approval ? this.newId() : null,
      fingerprint: input.fingerprint ?? null,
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

  private async executeImmediate(
    actor: ReleaseActor,
    request: ReleaseRequestRecord,
    context: ReleaseContext,
    action: string,
    execute: () => Promise<unknown>,
  ): Promise<ReleaseRequestRecord> {
    let result: unknown;
    let status: ReleaseStatus = 'succeeded';
    let error: string | null = null;
    try {
      result = await execute();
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
    }, { status: 'running' });
    const final = updated
      ?? await this.persistence.request(request.id)
      ?? { ...request, status, resultJson: safeJson(result), error, updatedAt: now };
    if (updated) {
      await this.audit(actor, action, final, status, context,
        { action: request.action, revision: request.revision, artifactId: request.artifactId }, result);
    }
    return final;
  }

  private async executeApproved(
    actor: ReleaseActor,
    request: ReleaseRequestRecord,
    context: ReleaseContext,
    policy?: AutonomyResult | null,
  ): Promise<ReleaseRequestRecord> {
    let result: unknown;
    let status: ReleaseStatus = 'succeeded';
    let error: string | null = null;
    try {
      if (request.action === 'promote') {
        result = await this.client.promote(request.artifactId!, request.approvalId!, request.id);
      } else if (request.action === 'rollback') {
        result = await this.client.rollback(request.artifactId!, request.approvalId!, request.id);
      } else if (request.action === 'dev-up') {
        result = await this.client.devUp(request.approvalId!, request.id);
      } else if (request.action === 'dev-down') {
        result = await this.client.devDown(request.approvalId!, request.id);
      } else if (request.action === 'dev-refresh') {
        result = await this.client.devRefresh(request.approvalId!, request.id);
      } else {
        throw new HttpError(409, 'Release request does not require execution.');
      }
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
    }, { status: 'running' });
    const final = updated
      ?? await this.persistence.request(request.id)
      ?? { ...request, status, resultJson: safeJson(result), error, updatedAt: now };
    if (updated) {
      await this.audit(actor, 'release.approve', final, status, context,
        { action: request.action, artifactId: request.artifactId, approvalId: request.approvalId }, result, policy);
      if (isDevAction(request.action)) {
        await this.recordAutonomyResult(actor, request, status, policy);
      }
    }
    return final;
  }

  private async promotionRevision(artifactId: string): Promise<string> {
    const artifact = artifactValue(await this.client.artifact(artifactId));
    const returnedId = artifactIdentity(artifact);
    if (returnedId && returnedId !== artifactId) {
      throw new HttpError(409, 'Release artifact does not match the requested artifact.');
    }
    if (!hasDevEvidence(artifact)) {
      throw new HttpError(409, 'Release artifact has no verified dev evidence.');
    }
    const revision = revisionOf(artifact);
    if (!revision) throw new HttpError(409, 'Release artifact has no revision to bind approval.');
    return revision;
  }

  private async verifyPromotion(request: ReleaseRequestRecord): Promise<void> {
    const artifact = artifactValue(await this.client.artifact(request.artifactId!));
    const returnedId = artifactIdentity(artifact);
    if (returnedId && returnedId !== request.artifactId) {
      throw new HttpError(409, 'Release artifact does not match the approved artifact.');
    }
    if (!hasDevEvidence(artifact)) {
      throw new HttpError(409, 'Release artifact has no verified dev evidence.');
    }
    const revision = revisionOf(artifact);
    if (!revision || revision !== request.revision) {
      throw new HttpError(409, 'Release artifact revision changed since approval was requested.');
    }
  }

  private async rollbackRevision(): Promise<string | null> {
    const status = statusHealthy(await this.client.status());
    if (!status.healthy) throw new HttpError(409, 'The release service is not healthy.');
    return status.revision;
  }

  private async verifyRollback(request: ReleaseRequestRecord): Promise<void> {
    const status = statusHealthy(await this.client.status());
    if (!status.healthy) throw new HttpError(409, 'The release service is not healthy.');
    if (request.revision && status.revision && status.revision !== request.revision) {
      throw new HttpError(409, 'Release service revision changed since approval was requested.');
    }
  }

  private async verifyDev(request: ReleaseRequestRecord): Promise<void> {
    const fingerprint = devStatusFingerprint(await this.client.devStatus());
    if (!request.fingerprint || request.fingerprint !== fingerprint) {
      throw new HttpError(409, 'Dev status changed since approval was requested.');
    }
  }
}
