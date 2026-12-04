export const forgeRoles = ['owner', 'admin', 'member', 'viewer'] as const;
export type ForgeRole = (typeof forgeRoles)[number];

export interface ForgeUserRecord {
  id: string;
  username: string;
  usernameKey: string;
  passwordHash: string;
  role: ForgeRole;
  firstName: string;
  lastName: string;
  email: string;
  disabledAt: string | null;
  mustChangePassword: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
}

export interface ForgeSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt: string | null;
  ip: string;
  userAgent: string;
}

export interface ForgeAuthAuditRecord {
  id: string;
  actorUserId: string | null;
  actorLabel: string;
  action: string;
  targetUserId: string | null;
  ip: string;
  userAgent: string;
  createdAt: string;
  detail: string;
}

export interface ForgeSessionPatch {
  lastSeenAt?: string;
  expiresAt?: string;
  revokedAt?: string;
}

export interface AuthPersistence {
  users(): Promise<ForgeUserRecord[]>;
  user(id: string): Promise<ForgeUserRecord | null>;
  userByUsernameKey(usernameKey: string): Promise<ForgeUserRecord | null>;
  createUser(record: ForgeUserRecord): Promise<ForgeUserRecord>;
  updateUser(record: ForgeUserRecord): Promise<ForgeUserRecord | null>;
  session(id: string): Promise<ForgeSessionRecord | null>;
  sessionByTokenHash(tokenHash: string): Promise<ForgeSessionRecord | null>;
  createSession(record: ForgeSessionRecord): Promise<ForgeSessionRecord>;
  updateSession(id: string, patch: ForgeSessionPatch): Promise<ForgeSessionRecord | null>;
  deleteSession(id: string): Promise<boolean>;
  deleteUserSessions(userId: string): Promise<void>;
  sessionsFor(userId: string): Promise<ForgeSessionRecord[]>;
  audit(record: ForgeAuthAuditRecord): Promise<void>;
  audits(limit: number): Promise<ForgeAuthAuditRecord[]>;
}
