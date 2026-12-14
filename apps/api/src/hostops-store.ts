export type HostAction = 'restart';
export type HostStatus = 'pending' | 'approved' | 'rejected' | 'running' | 'succeeded' | 'failed' | 'expired';
export type HostActorType = 'token' | 'user';

export interface HostRequest {
  id: string;
  action: HostAction;
  host: string;
  unit: string;
  reason: string;
  status: HostStatus;
  requestedByType: HostActorType;
  requestedById: string;
  requestedByLabel: string;
  approvalId: string | null;
  unitFingerprint: string | null;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  decidedByLabel: string | null;
  consumedAt: string | null;
}

export interface HostRequestPatch {
  host?: string;
  unit?: string;
  reason?: string;
  status?: HostStatus;
  approvalId?: string | null;
  unitFingerprint?: string | null;
  resultJson?: string | null;
  error?: string | null;
  updatedAt?: string;
  decidedAt?: string | null;
  decidedByLabel?: string | null;
  consumedAt?: string | null;
}

export interface HostRequestExpectation {
  status?: HostStatus;
  consumedAt?: null;
}

export interface HostAudit {
  id: string;
  actorType: string;
  actorId: string;
  actorLabel: string;
  action: string;
  requestId: string | null;
  host: string | null;
  unit: string | null;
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

export interface HostPersistence {
  requests(limit: number): Promise<HostRequest[]>;
  request(id: string): Promise<HostRequest | null>;
  createRequest(record: HostRequest): Promise<HostRequest>;
  updateRequest(id: string, patch: HostRequestPatch, expect?: HostRequestExpectation): Promise<HostRequest | null>;
  createAudit(record: HostAudit): Promise<void>;
  audits(limit: number): Promise<HostAudit[]>;
}
