export type ReleaseAction = 'build' | 'deploy-dev' | 'promote' | 'rollback' | 'dev-up' | 'dev-down' | 'dev-refresh';
export type ReleaseStatus = 'pending' | 'approved' | 'rejected' | 'running' | 'succeeded' | 'failed' | 'expired';
export type ReleaseActorType = 'token' | 'user';

export interface ReleaseRequestRecord {
  id: string;
  action: ReleaseAction;
  artifactId: string | null;
  revision: string | null;
  status: ReleaseStatus;
  reason: string;
  requestedByType: ReleaseActorType;
  requestedById: string;
  requestedByLabel: string;
  approvalId: string | null;
  fingerprint: string | null;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  decidedByLabel: string | null;
  consumedAt: string | null;
}

export interface ReleaseRequestPatch {
  artifactId?: string | null;
  revision?: string | null;
  status?: ReleaseStatus;
  reason?: string;
  approvalId?: string | null;
  fingerprint?: string | null;
  resultJson?: string | null;
  error?: string | null;
  updatedAt?: string;
  decidedAt?: string | null;
  decidedByLabel?: string | null;
  consumedAt?: string | null;
}

export interface ReleaseRequestExpectation {
  status?: ReleaseStatus;
  consumedAt?: null;
}

export interface ReleaseAuditRecord {
  id: string;
  actorType: string;
  actorId: string;
  actorLabel: string;
  action: string;
  requestId: string | null;
  artifactId: string | null;
  status: string | null;
  requestJson: string;
  resultJson: string;
  ip: string;
  userAgent: string;
  createdAt: string;
  riskClass?: string;
  decision?: string;
  policyReason?: string;
  fingerprint?: string | null;
  revision?: string | null;
}

export interface ReleasePersistence {
  requests(limit: number): Promise<ReleaseRequestRecord[]>;
  request(id: string): Promise<ReleaseRequestRecord | null>;
  createRequest(record: ReleaseRequestRecord): Promise<ReleaseRequestRecord>;
  updateRequest(id: string, patch: ReleaseRequestPatch, expect?: ReleaseRequestExpectation): Promise<ReleaseRequestRecord | null>;
  createAudit(record: ReleaseAuditRecord): Promise<void>;
  audits(limit: number): Promise<ReleaseAuditRecord[]>;
}
