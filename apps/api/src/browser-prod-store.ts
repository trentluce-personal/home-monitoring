export type BrowserProdAction = 'open';
export type BrowserProdTarget = 'prod';
export type BrowserProdViewport = 'desktop' | 'mobile';
export type BrowserProdColorScheme = 'light' | 'dark';
export type BrowserProdStatus = 'pending' | 'approved' | 'rejected' | 'running' | 'succeeded' | 'failed' | 'expired';
export type BrowserProdActorType = 'token' | 'user';

export interface BrowserProdRequestRecord {
  id: string;
  action: BrowserProdAction;
  target: BrowserProdTarget;
  path: string;
  viewport: BrowserProdViewport;
  colorScheme: BrowserProdColorScheme;
  reason: string;
  status: BrowserProdStatus;
  requestedByType: BrowserProdActorType;
  requestedById: string;
  requestedByLabel: string;
  approvalId: string | null;
  prodRevision: string;
  sessionId: string | null;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  decidedByLabel: string | null;
  consumedAt: string | null;
}

export interface BrowserProdRequestPatch {
  path?: string;
  viewport?: BrowserProdViewport;
  colorScheme?: BrowserProdColorScheme;
  reason?: string;
  status?: BrowserProdStatus;
  approvalId?: string | null;
  prodRevision?: string;
  sessionId?: string | null;
  resultJson?: string | null;
  error?: string | null;
  updatedAt?: string;
  decidedAt?: string | null;
  decidedByLabel?: string | null;
  consumedAt?: string | null;
}

export interface BrowserProdRequestExpectation {
  status?: BrowserProdStatus;
  consumedAt?: null;
}

export interface BrowserProdAuditRecord {
  id: string;
  actorType: string;
  actorId: string;
  actorLabel: string;
  action: string;
  requestId: string | null;
  target: string | null;
  status: string | null;
  requestJson: string;
  resultJson: string;
  ip: string;
  userAgent: string;
  createdAt: string;
}

export interface BrowserProdPersistence {
  requests(limit: number): Promise<BrowserProdRequestRecord[]>;
  request(id: string): Promise<BrowserProdRequestRecord | null>;
  createRequest(record: BrowserProdRequestRecord): Promise<BrowserProdRequestRecord>;
  updateRequest(id: string, patch: BrowserProdRequestPatch, expect?: BrowserProdRequestExpectation): Promise<BrowserProdRequestRecord | null>;
  createAudit(record: BrowserProdAuditRecord): Promise<void>;
  audits(limit: number): Promise<BrowserProdAuditRecord[]>;
}
