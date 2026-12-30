export interface SecretEnvironment {
  id: string;
  name: string;
  nameKey: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface SecretRecord {
  id: string;
  environmentId: string;
  key: string;
  keyKey: string;
  valueCiphertext: string;
  description: string;
  shared: boolean;
  source: string | null;
  syncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentTokenRecord {
  id: string;
  name: string;
  tokenHash: string;
  tokenPrefix: string;
  scopes: string[];
  environmentIds: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface SecretAuditRecord {
  id: string;
  actor: string;
  tokenId: string | null;
  environmentId: string | null;
  action: string;
  keyCount: number;
  detail: string;
  ip: string;
  userAgent: string;
  createdAt: string;
}

export interface AgentTokenPatch {
  scopes?: string[];
  environmentIds?: string[];
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface SecretsPersistence {
  environments(): Promise<SecretEnvironment[]>;
  environment(id: string): Promise<SecretEnvironment | null>;
  createEnvironment(record: SecretEnvironment): Promise<SecretEnvironment>;
  updateEnvironment(record: SecretEnvironment): Promise<SecretEnvironment | null>;
  deleteEnvironment(id: string): Promise<boolean>;
  secrets(environmentId: string): Promise<SecretRecord[]>;
  secret(id: string): Promise<SecretRecord | null>;
  createSecret(record: SecretRecord): Promise<SecretRecord>;
  updateSecret(record: SecretRecord): Promise<SecretRecord | null>;
  deleteSecret(id: string): Promise<boolean>;
  replaceSecrets(environmentId: string, records: SecretRecord[]): Promise<SecretRecord[]>;
  tokens(): Promise<AgentTokenRecord[]>;
  token(id: string): Promise<AgentTokenRecord | null>;
  tokenByHash(tokenHash: string): Promise<AgentTokenRecord | null>;
  createToken(record: AgentTokenRecord): Promise<AgentTokenRecord>;
  updateToken(id: string, patch: AgentTokenPatch): Promise<AgentTokenRecord | null>;
  deleteToken(id: string): Promise<boolean>;
  audit(record: SecretAuditRecord): Promise<void>;
  audits(limit: number): Promise<SecretAuditRecord[]>;
}
