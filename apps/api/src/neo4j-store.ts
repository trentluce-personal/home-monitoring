import { randomUUID } from 'node:crypto';
import neo4j, { type Driver, type ManagedTransaction, type Session } from 'neo4j-driver';
import {
  createBacklogEventDraft,
  projectEventSnapshot,
  resolveBacklogEnvironment,
  tagEventSnapshot,
  taskEventSnapshot,
  type BacklogEnvironment,
  type BacklogEventDraft,
  type BacklogEventPayload,
  type BacklogEventType,
} from './backlog-events.ts';
import { backlogSchemaStatements } from './backlog-schema.ts';
import type { AgentSession, AgentSessionInput, AgentSessionStore, AgentWorkspace, AgentWorkspaceCreate, AgentWorkspacePatch, AgentWorkspaceRepo, AgentWorkspaceStore, BacklogStore, Codespace, CodespaceCreate, CodespacePatch, CodespaceStore, SchemaApplyResult } from './backlog-store.ts';
import type { GitHubAuthRecord } from './github-auth-store.ts';
import type { AuthPersistence, ForgeAuthAuditRecord, ForgeRole, ForgeSessionRecord, ForgeUserRecord } from './auth-store.ts';
import type { CalendarEvent, CalendarEventInput, CalendarStore, CalendarTodo, CalendarTodoInput } from './calendar-store.ts';
import type { AgentTokenPatch, AgentTokenRecord, SecretAuditRecord, SecretEnvironment, SecretRecord, SecretsPersistence } from './secrets-store.ts';
import type { ReleaseAction, ReleaseActorType, ReleaseAuditRecord, ReleasePersistence, ReleaseRequestPatch, ReleaseRequestRecord, ReleaseStatus } from './release-store.ts';
import type { HostAction, HostActorType, HostAudit, HostPersistence, HostRequest, HostRequestPatch, HostStatus } from './hostops-store.ts';
import type { BrowserProdAction, BrowserProdActorType, BrowserProdAuditRecord, BrowserProdColorScheme, BrowserProdPersistence, BrowserProdRequestPatch, BrowserProdRequestRecord, BrowserProdStatus, BrowserProdTarget, BrowserProdViewport } from './browser-prod-store.ts';
import type { LedgerArtifact, LedgerBranch, LedgerFilter, LedgerPullRequest, LedgerRepo, LedgerSession, LedgerSessionInput, LedgerTask, LedgerTaskInput, LedgerTaskPatch, SessionLedgerStore } from './session-ledger.ts';
import { readGraphDatabases, readGraphMonitor, type GraphMonitorDatabase } from './graph-monitor.ts';
import { HttpError, resolveDueTime, tagColors, type Priority, type Status, type TagColor, type TagInput, type TaskInput, type TodoItem } from './validation.ts';
import type { Project, Tag, Task } from './store.ts';
import type { StoredVaultEntry, VaultConfigRecord } from './vault-store.ts';

export interface Neo4jConfig {
  uri: string;
  user: string;
  password: string;
  database: string;
  environment?: BacklogEnvironment;
  writeMode?: 'direct' | 'events';
  writeTimeoutMs?: number;
}

export interface Neo4jBacklogStore extends BacklogStore {
  ready(): Promise<void>;
  codespaces: CodespaceStore;
  agentWorkspaces: AgentWorkspaceStore;
  agentSessions: AgentSessionStore;
  ledger: SessionLedgerStore;
  secrets: SecretsPersistence;
  release: ReleasePersistence;
  hostops: HostPersistence;
  auth: AuthPersistence;
}

const priorities: Priority[] = ['low', 'medium', 'high'];
const statuses: Status[] = ['backlog', 'in_progress', 'done'];

function properties(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && 'properties' in value) {
    const candidate = (value as { properties?: unknown }).properties;
    if (candidate && typeof candidate === 'object') return candidate as Record<string, unknown>;
  }
  return {};
}

function projectSnapshot(value: unknown, updatedAt: string, deletedAt?: string): Record<string, unknown> {
  const p = properties(value);
  return projectEventSnapshot(
    { id: String(p.id), name: String(p.name), createdAt: String(p.createdAt) },
    updatedAt,
    deletedAt,
  );
}

function tagSnapshot(
  value: unknown,
  overrides: { nameKey?: string; updatedAt?: string; deletedAt?: string; deletedNameKey?: string } = {},
): Record<string, unknown> {
  const p = properties(value);
  const color = tagColors.includes(p.color as TagColor) ? p.color as TagColor : 'slate';
  const deletedAt = overrides.deletedAt ?? (p.deletedAt == null ? undefined : String(p.deletedAt));
  const deletedNameKey = overrides.deletedNameKey
    ?? (p.deletedNameKey == null ? undefined : String(p.deletedNameKey));
  return tagEventSnapshot(
    { id: String(p.id), name: String(p.name), color, createdAt: String(p.createdAt) },
    {
      nameKey: overrides.nameKey ?? String(p.nameKey ?? String(p.name).toLowerCase()),
      updatedAt: overrides.updatedAt ?? String(p.updatedAt ?? p.createdAt),
      ...(deletedAt === undefined ? {} : { deletedAt }),
      ...(deletedNameKey === undefined ? {} : { deletedNameKey }),
    },
  );
}

function taskSnapshot(task: Task, deletedAt?: string): Record<string, unknown> {
  return taskEventSnapshot(task, deletedAt);
}

export async function appendEvent(tx: ManagedTransaction, event: BacklogEventDraft): Promise<void> {
  await tx.run(`
    MERGE (c:EventCounter {id:'global'}) ON CREATE SET c.value = 0
    SET c.value = c.value + 1
    CREATE (e:AppEvent {
      id:$id, seq:c.value, type:$type, version:$version, source:$source,
      environment:$environment, subject:$subject, occurredAt:$occurredAt,
      correlationId:$correlationId, causationId:$causationId, payloadJson:$payloadJson
    })
  `, {
    id: event.id,
    type: event.type,
    version: event.version,
    source: event.source,
    environment: event.environment,
    subject: event.subject,
    occurredAt: event.occurredAt,
    correlationId: event.correlationId,
    causationId: event.causationId,
    payloadJson: JSON.stringify(event.payload),
  });
}

function projectFrom(value: unknown): Project {
  const p = properties(value);
  return { id: String(p.id), name: String(p.name), createdAt: String(p.createdAt) };
}

function tagFrom(value: unknown): Tag {
  const p = properties(value);
  const color = tagColors.includes(p.color as TagColor) ? p.color as TagColor : 'slate';
  return { id: String(p.id), name: String(p.name), color, createdAt: String(p.createdAt) };
}

function todoFrom(value: unknown): TodoItem & { position: number } {
  const p = properties(value);
  return {
    id: String(p.id),
    text: String(p.text),
    done: Boolean(p.done),
    position: Number(p.position ?? 0),
  };
}

function taskFrom(value: unknown, tagIds: unknown, todos: unknown, blockedBy: unknown): Task {
  const p = properties(value);
  const priority = priorities.includes(p.priority as Priority) ? p.priority as Priority : 'medium';
  const status = statuses.includes(p.status as Status) ? p.status as Status : 'backlog';
  return {
    id: String(p.id),
    projectId: String(p.projectId),
    title: String(p.title),
    description: p.description == null ? '' : String(p.description),
    priority,
    dueDate: p.dueDate == null ? null : String(p.dueDate),
    dueTime: p.dueTime == null ? null : String(p.dueTime),
    status,
    tagIds: Array.isArray(tagIds) ? tagIds.map(String).sort() : [],
    blockedBy: Array.isArray(blockedBy) ? blockedBy.map(String).sort() : [],
    todos: Array.isArray(todos)
      ? todos.map(todoFrom)
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
        .map(({ id, text, done }) => ({ id, text, done }))
      : [],
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function constraintFailure(error: unknown): { code: string; message: string } {
  return {
    code: String((error as { code?: unknown })?.code ?? ''),
    message: String((error as { message?: unknown })?.message ?? ''),
  };
}

function tagNameConflict(error: unknown): boolean {
  const { code, message } = constraintFailure(error);
  return code.includes('ConstraintValidationFailed') && message.includes('BacklogTag') && message.includes('nameKey');
}

function codespaceFrom(value: unknown): Codespace {
  const p = properties(value);
  return {
    id: String(p.id),
    name: String(p.name),
    description: p.description == null ? '' : String(p.description),
    containerName: String(p.containerName),
    workspaceVolume: String(p.workspaceVolume),
    codeVolume: String(p.codeVolume),
    opencodeVolume: String(p.opencodeVolume),
    port: Number(p.port ?? 0),
    folder: String(p.folder ?? '/workspace'),
    repoFullName: p.repoFullName == null ? null : String(p.repoFullName),
    repoUrl: p.repoUrl == null ? null : String(p.repoUrl),
    repoBranch: p.repoBranch == null ? null : String(p.repoBranch),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
    lastOpenedAt: p.lastOpenedAt == null ? null : String(p.lastOpenedAt),
  };
}

function codespaceConflict(error: unknown): boolean {
  const { code, message } = constraintFailure(error);
  return code.includes('ConstraintValidationFailed') && message.includes('IdeWorkspace')
    && (message.includes('nameKey') || message.includes('id') || message.includes('containerName') || message.includes('volume'));
}

function parseAgentWorkspaceRepos(p: Record<string, unknown>): AgentWorkspaceRepo[] {
  const raw = p.reposJson;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.flatMap((item): AgentWorkspaceRepo[] => {
          if (!item || typeof item !== 'object') return [];
          const repo = item as { fullName?: unknown; branch?: unknown; folder?: unknown };
          if (typeof repo.fullName !== 'string' || !repo.fullName) return [];
          const name = repo.fullName.split('/')[1] ?? repo.fullName;
          return [{
            fullName: repo.fullName,
            branch: typeof repo.branch === 'string' && repo.branch ? repo.branch : 'main',
            folder: typeof repo.folder === 'string' && repo.folder ? repo.folder : `/workspace/${name}`,
          }];
        });
      }
    } catch {
      /* fall back to the legacy single-repository properties */
    }
  }
  const repoFullName = p.repoFullName == null ? null : String(p.repoFullName);
  if (repoFullName) {
    const name = repoFullName.split('/')[1] ?? repoFullName;
    return [{
      fullName: repoFullName,
      branch: p.repoBranch == null ? 'main' : String(p.repoBranch),
      folder: p.folder == null ? `/workspace/${name}` : String(p.folder),
    }];
  }
  return [];
}

export function agentWorkspaceFrom(value: unknown): AgentWorkspace {
  const p = properties(value);
  const repos = parseAgentWorkspaceRepos(p);
  const harnessRepoFullName = p.harnessRepoFullName == null
    ? (p.repoFullName == null ? repos[0]?.fullName ?? null : String(p.repoFullName))
    : String(p.harnessRepoFullName);
  const harnessRepoBranch = p.harnessRepoBranch == null
    ? (p.repoBranch == null ? repos[0]?.branch ?? null : String(p.repoBranch))
    : String(p.harnessRepoBranch);
  return {
    id: String(p.id),
    name: String(p.name),
    description: p.description == null ? '' : String(p.description),
    containerName: String(p.containerName),
    folder: String(p.folder ?? '/workspace'),
    repoFullName: harnessRepoFullName,
    repoBranch: harnessRepoBranch,
    repos,
    harnessRepoFullName,
    harnessRepoBranch,
    taskId: p.taskId == null ? null : String(p.taskId),
    taskSlug: p.taskSlug == null ? null : String(p.taskSlug),
    opencodePort: Number(p.opencodePort ?? 0),
    previewPort: Number(p.previewPort ?? 0),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
    lastOpenedAt: p.lastOpenedAt == null ? null : String(p.lastOpenedAt),
  };
}

function agentSessionFrom(value: unknown): AgentSession {
  const p = properties(value);
  return {
    id: String(p.id),
    workspaceId: String(p.workspaceId),
    title: p.title == null ? '' : String(p.title),
    status: p.status == null ? 'idle' : String(p.status),
    model: p.model == null ? null : String(p.model),
    messageCount: Number(p.messageCount ?? 0),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function parseJsonArray<T>(raw: unknown, parse: (value: unknown) => T | null): T[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap(item => {
      const value = parse(item);
      return value === null ? [] : [value];
    });
  } catch {
    return [];
  }
}

function ledgerRepoFrom(value: unknown): LedgerRepo | null {
  if (!value || typeof value !== 'object') return null;
  const repo = value as { fullName?: unknown; branch?: unknown };
  if (typeof repo.fullName !== 'string' || !repo.fullName) return null;
  return {
    fullName: repo.fullName,
    ...(typeof repo.branch === 'string' && repo.branch ? { branch: repo.branch } : {}),
  };
}

function ledgerBranchFrom(value: unknown): LedgerBranch | null {
  if (!value || typeof value !== 'object') return null;
  const branch = value as { repo?: unknown; name?: unknown };
  if (typeof branch.repo !== 'string' || typeof branch.name !== 'string') return null;
  return { repo: branch.repo, name: branch.name };
}

function ledgerPullRequestFrom(value: unknown): LedgerPullRequest | null {
  if (!value || typeof value !== 'object') return null;
  const pull = value as { repo?: unknown; number?: unknown; url?: unknown; state?: unknown; title?: unknown };
  if (typeof pull.repo !== 'string' || typeof pull.number !== 'number') return null;
  return {
    repo: pull.repo,
    number: pull.number,
    state: (typeof pull.state === 'string' ? pull.state : 'open') as LedgerPullRequest['state'],
    ...(typeof pull.url === 'string' && pull.url ? { url: pull.url } : {}),
    ...(typeof pull.title === 'string' && pull.title ? { title: pull.title } : {}),
  };
}

function ledgerArtifactFrom(value: unknown): LedgerArtifact | null {
  if (!value || typeof value !== 'object') return null;
  const artifact = value as { kind?: unknown; ref?: unknown; label?: unknown; url?: unknown };
  if (typeof artifact.kind !== 'string' || typeof artifact.ref !== 'string') return null;
  return {
    kind: artifact.kind,
    ref: artifact.ref,
    ...(typeof artifact.label === 'string' && artifact.label ? { label: artifact.label } : {}),
    ...(typeof artifact.url === 'string' && artifact.url ? { url: artifact.url } : {}),
  };
}

export function ledgerSessionFrom(value: unknown, tasks: LedgerTask[] = []): LedgerSession {
  const p = properties(value);
  return {
    id: String(p.id),
    title: p.title == null ? String(p.id) : String(p.title),
    status: (p.status == null ? 'active' : String(p.status)) as LedgerSession['status'],
    summary: p.summary == null ? '' : String(p.summary),
    workspaceId: p.workspaceId == null ? null : String(p.workspaceId),
    agent: p.agent == null ? null : String(p.agent),
    startedAt: String(p.startedAt ?? p.createdAt ?? p.updatedAt ?? ''),
    createdAt: String(p.createdAt ?? p.startedAt ?? p.updatedAt ?? ''),
    updatedAt: String(p.updatedAt ?? p.createdAt ?? ''),
    endedAt: p.endedAt == null ? null : String(p.endedAt),
    tasks,
  };
}

export function ledgerTaskFrom(value: unknown): LedgerTask {
  const p = properties(value);
  return {
    id: String(p.id),
    key: p.key == null ? String(p.id) : String(p.key),
    sessionId: String(p.sessionId),
    slug: p.slug == null ? '' : String(p.slug),
    title: p.title == null ? '' : String(p.title),
    status: (p.status == null ? 'active' : String(p.status)) as LedgerTask['status'],
    summary: p.summary == null ? '' : String(p.summary),
    backlogTaskId: p.backlogTaskId == null ? null : String(p.backlogTaskId),
    workspaceId: p.workspaceId == null ? null : String(p.workspaceId),
    blockers: parseJsonArray(p.blockersJson, item => (typeof item === 'string' ? item : null)),
    repos: parseJsonArray(p.reposJson, ledgerRepoFrom),
    branches: parseJsonArray(p.branchesJson, ledgerBranchFrom),
    pullRequests: parseJsonArray(p.pullRequestsJson, ledgerPullRequestFrom),
    artifacts: parseJsonArray(p.artifactsJson, ledgerArtifactFrom),
    createdAt: String(p.createdAt ?? p.updatedAt ?? ''),
    updatedAt: String(p.updatedAt ?? p.createdAt ?? ''),
    endedAt: p.endedAt == null ? null : String(p.endedAt),
  };
}

function agentWorkspaceConflict(error: unknown): boolean {
  const { code, message } = constraintFailure(error);
  return code.includes('ConstraintValidationFailed') && message.includes('AgentWorkspace')
    && (message.includes('nameKey') || message.includes('id') || message.includes('containerName'));
}

function vaultConfigConflict(error: unknown): boolean {
  const { code, message } = constraintFailure(error);
  return code.includes('ConstraintValidationFailed') && message.includes('VaultConfig') && message.includes('id');
}

function vaultConfigFrom(value: unknown): VaultConfigRecord {
  const p = properties(value);
  return {
    salt: String(p.salt),
    verifier: String(p.verifier),
    kdf: p.kdf == null ? 'scrypt-v1' : String(p.kdf),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function vaultEntryFrom(value: unknown): StoredVaultEntry {
  const p = properties(value);
  return {
    id: String(p.id),
    secret: String(p.secret),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function githubAuthFrom(value: unknown): GitHubAuthRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    tokenCiphertext: String(p.tokenCiphertext),
    login: String(p.login),
    scopes: Array.isArray(p.scopes) ? p.scopes.map(String) : [],
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function secretEnvironmentFrom(value: unknown): SecretEnvironment {
  const p = properties(value);
  return {
    id: String(p.id),
    name: String(p.name),
    nameKey: String(p.nameKey),
    description: p.description == null ? '' : String(p.description),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function secretRecordFrom(value: unknown): SecretRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    environmentId: String(p.environmentId),
    key: String(p.key),
    keyKey: String(p.keyKey),
    valueCiphertext: String(p.valueCiphertext),
    description: p.description == null ? '' : String(p.description),
    shared: p.shared === true,
    source: p.source == null ? null : String(p.source),
    syncedAt: p.syncedAt == null ? null : String(p.syncedAt),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function agentTokenFrom(value: unknown): AgentTokenRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    name: String(p.name),
    tokenHash: String(p.tokenHash),
    tokenPrefix: String(p.tokenPrefix),
    scopes: Array.isArray(p.scopes) ? p.scopes.map(String) : [],
    environmentIds: Array.isArray(p.environmentIds) ? p.environmentIds.map(String) : [],
    createdAt: String(p.createdAt),
    lastUsedAt: p.lastUsedAt == null ? null : String(p.lastUsedAt),
    expiresAt: p.expiresAt == null ? null : String(p.expiresAt),
    revokedAt: p.revokedAt == null ? null : String(p.revokedAt),
  };
}

function forgeUserFrom(value: unknown): ForgeUserRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    username: String(p.username),
    usernameKey: String(p.usernameKey),
    passwordHash: String(p.passwordHash),
    role: String(p.role) as ForgeRole,
    firstName: p.firstName == null ? '' : String(p.firstName),
    lastName: p.lastName == null ? '' : String(p.lastName),
    email: p.email == null ? '' : String(p.email),
    disabledAt: p.disabledAt == null ? null : String(p.disabledAt),
    mustChangePassword: Boolean(p.mustChangePassword),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
    lastLoginAt: p.lastLoginAt == null ? null : String(p.lastLoginAt),
  };
}

function calendarEventFrom(value: unknown): CalendarEvent {
  const p = properties(value);
  return {
    id: String(p.id),
    title: String(p.title),
    description: String(p.description ?? ''),
    date: String(p.date),
    startTime: String(p.startTime ?? ''),
    endTime: String(p.endTime ?? ''),
    allDay: Boolean(p.allDay),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function calendarTodoFrom(value: unknown): CalendarTodo {
  const p = properties(value);
  return {
    id: String(p.id),
    text: String(p.text),
    done: Boolean(p.done),
    position: Number(p.position ?? 0),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
  };
}

function forgeSessionFrom(value: unknown): ForgeSessionRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    userId: String(p.userId),
    tokenHash: String(p.tokenHash),
    createdAt: String(p.createdAt),
    lastSeenAt: String(p.lastSeenAt),
    expiresAt: String(p.expiresAt),
    revokedAt: p.revokedAt == null ? null : String(p.revokedAt),
    ip: p.ip == null ? '' : String(p.ip),
    userAgent: p.userAgent == null ? '' : String(p.userAgent),
  };
}

function forgeAuthAuditFrom(value: unknown): ForgeAuthAuditRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    actorUserId: p.actorUserId == null ? null : String(p.actorUserId),
    actorLabel: String(p.actorLabel),
    action: String(p.action),
    targetUserId: p.targetUserId == null ? null : String(p.targetUserId),
    ip: p.ip == null ? '' : String(p.ip),
    userAgent: p.userAgent == null ? '' : String(p.userAgent),
    createdAt: String(p.createdAt),
    detail: p.detail == null ? '' : String(p.detail),
  };
}

function secretAuditFrom(value: unknown): SecretAuditRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    actor: String(p.actor),
    tokenId: p.tokenId == null ? null : String(p.tokenId),
    environmentId: p.environmentId == null ? null : String(p.environmentId),
    action: String(p.action),
    keyCount: Number(p.keyCount ?? 0),
    ip: p.ip == null ? '' : String(p.ip),
    userAgent: p.userAgent == null ? '' : String(p.userAgent),
    createdAt: String(p.createdAt),
  };
}

function releaseRequestFrom(value: unknown): ReleaseRequestRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    action: String(p.action) as ReleaseAction,
    artifactId: p.artifactId == null ? null : String(p.artifactId),
    revision: p.revision == null ? null : String(p.revision),
    status: String(p.status) as ReleaseStatus,
    reason: p.reason == null ? '' : String(p.reason),
    requestedByType: String(p.requestedByType) as ReleaseActorType,
    requestedById: String(p.requestedById),
    requestedByLabel: String(p.requestedByLabel),
    approvalId: p.approvalId == null ? null : String(p.approvalId),
    fingerprint: p.fingerprint == null ? null : String(p.fingerprint),
    resultJson: p.resultJson == null ? null : String(p.resultJson),
    error: p.error == null ? null : String(p.error),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
    decidedAt: p.decidedAt == null ? null : String(p.decidedAt),
    decidedByLabel: p.decidedByLabel == null ? null : String(p.decidedByLabel),
    consumedAt: p.consumedAt == null ? null : String(p.consumedAt),
  };
}

export function releaseAuditFrom(value: unknown): ReleaseAuditRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    actorType: String(p.actorType),
    actorId: String(p.actorId),
    actorLabel: String(p.actorLabel),
    action: String(p.action),
    requestId: p.requestId == null ? null : String(p.requestId),
    artifactId: p.artifactId == null ? null : String(p.artifactId),
    status: p.status == null ? null : String(p.status),
    requestJson: p.requestJson == null ? '' : String(p.requestJson),
    resultJson: p.resultJson == null ? '' : String(p.resultJson),
    ip: p.ip == null ? '' : String(p.ip),
    userAgent: p.userAgent == null ? '' : String(p.userAgent),
    createdAt: String(p.createdAt),
    riskClass: p.riskClass == null ? undefined : String(p.riskClass),
    decision: p.decision == null ? undefined : String(p.decision),
    policyReason: p.policyReason == null ? undefined : String(p.policyReason),
    fingerprint: p.fingerprint == null ? null : String(p.fingerprint),
    revision: p.revision == null ? null : String(p.revision),
  };
}

function hostRequestFrom(value: unknown): HostRequest {
  const p = properties(value);
  return {
    id: String(p.id),
    action: String(p.action) as HostAction,
    host: String(p.host),
    unit: String(p.unit),
    reason: p.reason == null ? '' : String(p.reason),
    status: String(p.status) as HostStatus,
    requestedByType: String(p.requestedByType) as HostActorType,
    requestedById: String(p.requestedById),
    requestedByLabel: String(p.requestedByLabel),
    approvalId: p.approvalId == null ? null : String(p.approvalId),
    unitFingerprint: p.unitFingerprint == null ? null : String(p.unitFingerprint),
    resultJson: p.resultJson == null ? null : String(p.resultJson),
    error: p.error == null ? null : String(p.error),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
    decidedAt: p.decidedAt == null ? null : String(p.decidedAt),
    decidedByLabel: p.decidedByLabel == null ? null : String(p.decidedByLabel),
    consumedAt: p.consumedAt == null ? null : String(p.consumedAt),
  };
}

export function releaseAuditParams(record: ReleaseAuditRecord): Record<string, unknown> {
  return {
    id: record.id,
    actorType: record.actorType,
    actorId: record.actorId,
    actorLabel: record.actorLabel,
    action: record.action,
    requestId: record.requestId,
    artifactId: record.artifactId,
    status: record.status,
    requestJson: record.requestJson,
    resultJson: record.resultJson,
    ip: record.ip,
    userAgent: record.userAgent,
    createdAt: record.createdAt,
    riskClass: record.riskClass ?? null,
    decision: record.decision ?? null,
    policyReason: record.policyReason ?? null,
    fingerprint: record.fingerprint ?? null,
    revision: record.revision ?? null,
  };
}

export function hostAuditParams(record: HostAudit): Record<string, unknown> {
  return {
    id: record.id,
    actorType: record.actorType,
    actorId: record.actorId,
    actorLabel: record.actorLabel,
    action: record.action,
    requestId: record.requestId,
    host: record.host,
    unit: record.unit,
    status: record.status,
    requestJson: record.requestJson,
    resultJson: record.resultJson,
    ip: record.ip,
    userAgent: record.userAgent,
    createdAt: record.createdAt,
    riskClass: record.riskClass ?? null,
    decision: record.decision ?? null,
    policyReason: record.policyReason ?? null,
    fingerprint: record.fingerprint ?? null,
    revision: record.revision ?? null,
  };
}

export function hostAuditFrom(value: unknown): HostAudit {
  const p = properties(value);
  return {
    id: String(p.id),
    actorType: String(p.actorType),
    actorId: String(p.actorId),
    actorLabel: String(p.actorLabel),
    action: String(p.action),
    requestId: p.requestId == null ? null : String(p.requestId),
    host: p.host == null ? null : String(p.host),
    unit: p.unit == null ? null : String(p.unit),
    status: p.status == null ? null : String(p.status),
    requestJson: p.requestJson == null ? '' : String(p.requestJson),
    resultJson: p.resultJson == null ? '' : String(p.resultJson),
    ip: p.ip == null ? '' : String(p.ip),
    userAgent: p.userAgent == null ? '' : String(p.userAgent),
    createdAt: String(p.createdAt),
    riskClass: p.riskClass == null ? undefined : String(p.riskClass),
    decision: p.decision == null ? undefined : String(p.decision),
    policyReason: p.policyReason == null ? undefined : String(p.policyReason),
    fingerprint: p.fingerprint == null ? null : String(p.fingerprint),
    revision: p.revision == null ? null : String(p.revision),
  };
}

function browserProdRequestFrom(value: unknown): BrowserProdRequestRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    action: String(p.action) as BrowserProdAction,
    target: String(p.target) as BrowserProdTarget,
    path: p.path == null ? '/' : String(p.path),
    viewport: String(p.viewport) as BrowserProdViewport,
    colorScheme: String(p.colorScheme) as BrowserProdColorScheme,
    reason: p.reason == null ? '' : String(p.reason),
    status: String(p.status) as BrowserProdStatus,
    requestedByType: String(p.requestedByType) as BrowserProdActorType,
    requestedById: String(p.requestedById),
    requestedByLabel: String(p.requestedByLabel),
    approvalId: p.approvalId == null ? null : String(p.approvalId),
    prodRevision: p.prodRevision == null ? '' : String(p.prodRevision),
    sessionId: p.sessionId == null ? null : String(p.sessionId),
    resultJson: p.resultJson == null ? null : String(p.resultJson),
    error: p.error == null ? null : String(p.error),
    createdAt: String(p.createdAt),
    updatedAt: String(p.updatedAt),
    decidedAt: p.decidedAt == null ? null : String(p.decidedAt),
    decidedByLabel: p.decidedByLabel == null ? null : String(p.decidedByLabel),
    consumedAt: p.consumedAt == null ? null : String(p.consumedAt),
  };
}

function browserProdAuditFrom(value: unknown): BrowserProdAuditRecord {
  const p = properties(value);
  return {
    id: String(p.id),
    actorType: String(p.actorType),
    actorId: String(p.actorId),
    actorLabel: String(p.actorLabel),
    action: String(p.action),
    requestId: p.requestId == null ? null : String(p.requestId),
    target: p.target == null ? null : String(p.target),
    status: p.status == null ? null : String(p.status),
    requestJson: p.requestJson == null ? '' : String(p.requestJson),
    resultJson: p.resultJson == null ? '' : String(p.resultJson),
    ip: p.ip == null ? '' : String(p.ip),
    userAgent: p.userAgent == null ? '' : String(p.userAgent),
    createdAt: String(p.createdAt),
  };
}

function secretEnvironmentConflict(error: unknown): boolean {
  const { code, message } = constraintFailure(error);
  return code.includes('ConstraintValidationFailed') && message.includes('SecretEnvironment') && message.includes('nameKey');
}

function secretKeyConflict(error: unknown): boolean {
  const { code, message } = constraintFailure(error);
  return code.includes('ConstraintValidationFailed') && message.includes('Secret') && message.includes('keyKey');
}

function agentTokenConflict(error: unknown): boolean {
  const { code, message } = constraintFailure(error);
  return code.includes('ConstraintValidationFailed') && message.includes('AgentToken')
    && (message.includes('tokenHash') || message.includes('id'));
}

function forgeUserConflict(error: unknown): boolean {
  const { code, message } = constraintFailure(error);
  return code.includes('ConstraintValidationFailed') && message.includes('ForgeUser') && message.includes('usernameKey');
}

function forgeSessionConflict(error: unknown): boolean {
  const { code, message } = constraintFailure(error);
  return code.includes('ConstraintValidationFailed') && message.includes('ForgeSession') && message.includes('tokenHash');
}

export function openNeo4jBacklogStore(config: Neo4jConfig): Neo4jBacklogStore {
  const environment = config.environment ?? 'dev';
  const driver: Driver = neo4j.driver(config.uri, neo4j.auth.basic(config.user, config.password), {
    disableLosslessIntegers: true,
    connectionTimeout: 10_000,
    maxConnectionPoolSize: 10,
  });
  const session = (database = config.database): Session => driver.session({ database });

  function event(
    type: BacklogEventType,
    subject: string,
    occurredAt: string,
    payload: BacklogEventPayload,
  ): BacklogEventDraft {
    return createBacklogEventDraft({ type, environment, subject, occurredAt, payload });
  }

  function fail(error: unknown): never {
    if (error instanceof HttpError) throw error;
    console.error('Neo4j request failed:', (error as Error)?.message ?? String(error));
    throw new HttpError(500, 'Graph database request failed.');
  }

  async function run<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (tagNameConflict(error)) throw new HttpError(400, 'A tag with that name already exists.');
      if (codespaceConflict(error)) throw new HttpError(400, 'A codespace with that name already exists.');
      if (agentWorkspaceConflict(error)) throw new HttpError(400, 'An agent workspace with that name already exists.');
      if (vaultConfigConflict(error)) throw new HttpError(409, 'A master password is already set.');
      if (secretEnvironmentConflict(error)) throw new HttpError(400, 'An environment with that name already exists.');
      if (secretKeyConflict(error)) throw new HttpError(400, 'A secret with that key already exists.');
      if (agentTokenConflict(error)) throw new HttpError(500, 'Agent token collision. Try again.');
      if (forgeUserConflict(error)) throw new HttpError(400, 'A user with that username already exists.');
      if (forgeSessionConflict(error)) throw new HttpError(500, 'Session collision. Try again.');
      return fail(error);
    }
  }

  async function assertProject(tx: ManagedTransaction, projectId: string) {
    const result = await tx.run(
      'MATCH (p:BacklogProject {id:$projectId}) WHERE p.deletedAt IS NULL RETURN p LIMIT 1',
      { projectId },
    );
    if (!result.records.length) throw new HttpError(400, 'Project does not exist.');
  }

  async function assertTags(tx: ManagedTransaction, tagIds: string[]) {
    if (!tagIds.length) return;
    const result = await tx.run(
      'MATCH (g:BacklogTag) WHERE g.id IN $tagIds AND g.deletedAt IS NULL RETURN count(g) AS count',
      { tagIds },
    );
    if (Number(result.records[0]?.get('count') ?? 0) !== tagIds.length) throw new HttpError(400, 'Tag does not exist.');
  }

  async function assertBlockers(tx: ManagedTransaction, taskId: string, blockedBy: string[]) {
    if (!blockedBy.length) return;
    if (blockedBy.includes(taskId)) throw new HttpError(400, 'A task cannot block itself.');
    const existing = await tx.run('MATCH (b:BacklogTask) WHERE b.id IN $blockedBy AND b.deletedAt IS NULL RETURN b.id', { blockedBy });
    if (existing.records.length !== blockedBy.length) throw new HttpError(400, 'Blocked-by task does not exist.');
    const cycle = await tx.run(`
      MATCH (b:BacklogTask)-[:BLOCKED_BY*1..]->(t:BacklogTask {id:$taskId})
      WHERE b.id IN $blockedBy
      RETURN b.id LIMIT 1
    `, { taskId, blockedBy });
    if (cycle.records.length) throw new HttpError(400, 'Blocked-by tasks would create a cycle.');
  }

  async function readTag(id: string): Promise<Tag> {
    return run(async () => {
      const current = session();
      try {
        const result = await current.executeRead(tx => tx.run(
          'MATCH (g:BacklogTag {id:$id}) WHERE g.deletedAt IS NULL RETURN g LIMIT 1',
          { id },
        ));
        if (!result.records.length) throw new HttpError(404, 'Tag not found.');
        return tagFrom(result.records[0]!.get('g'));
      } finally { await current.close(); }
    });
  }

  async function readTask(id: string): Promise<Task> {
    return run(async () => {
      const current = session();
      try {
        const result = await current.executeRead(tx => tx.run(`
          MATCH (t:BacklogTask {id:$id}) WHERE t.deletedAt IS NULL
          OPTIONAL MATCH (t)-[:TAGGED_WITH]->(g:BacklogTag) WHERE g.deletedAt IS NULL
          WITH t, collect(DISTINCT g.id) AS tagIds
          OPTIONAL MATCH (t)-[:HAS_TODO]->(todo:BacklogTodo)
          WITH t, tagIds, collect(todo) AS todos
          OPTIONAL MATCH (t)-[:BLOCKED_BY]->(blocker:BacklogTask) WHERE blocker.deletedAt IS NULL
          RETURN t, tagIds, todos, collect(DISTINCT blocker.id) AS blockedBy
          LIMIT 1
        `, { id }));
        if (!result.records.length) throw new HttpError(404, 'Task not found.');
        return taskFrom(result.records[0]!.get('t'), result.records[0]!.get('tagIds'), result.records[0]!.get('todos'), result.records[0]!.get('blockedBy'));
      } finally { await current.close(); }
    });
  }

  async function readCodespace(id: string): Promise<Codespace> {
    return run(async () => {
      const current = session();
      try {
        const result = await current.executeRead(tx => tx.run(
          'MATCH (w:IdeWorkspace {id:$id}) WHERE w.deletedAt IS NULL AND w.containerName IS NOT NULL RETURN w LIMIT 1',
          { id },
        ));
        if (!result.records.length) throw new HttpError(404, 'Codespace not found.');
        return codespaceFrom(result.records[0]!.get('w'));
      } finally { await current.close(); }
    });
  }

  async function readAgentWorkspace(id: string): Promise<AgentWorkspace> {
    return run(async () => {
      const current = session();
      try {
        const result = await current.executeRead(tx => tx.run(
          'MATCH (w:AgentWorkspace {id:$id}) WHERE w.deletedAt IS NULL RETURN w LIMIT 1',
          { id },
        ));
        if (!result.records.length) throw new HttpError(404, 'Agent workspace not found.');
        return agentWorkspaceFrom(result.records[0]!.get('w'));
      } finally { await current.close(); }
    });
  }

  async function readLedgerSession(id: string): Promise<LedgerSession> {
    return run(async () => {
      const current = session();
      try {
        const result = await current.executeRead(tx => tx.run(`
          MATCH (s:LedgerSession {id:$id})
          OPTIONAL MATCH (s)-[:HAS_TASK]->(t:LedgerTask)
          RETURN s, collect(DISTINCT t) AS tasks
        `, { id }));
        if (!result.records.length) throw new HttpError(404, 'Session not found.');
        const record = result.records[0]!;
        const rawTasks = record.get('tasks');
        const tasks = (Array.isArray(rawTasks) ? rawTasks : [])
          .filter(item => item !== null && item !== undefined)
          .map(item => ledgerTaskFrom(item))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return ledgerSessionFrom(record.get('s'), tasks);
      } finally { await current.close(); }
    });
  }

  async function readLedgerTask(id: string): Promise<LedgerTask> {
    return run(async () => {
      const current = session();
      try {
        const result = await current.executeRead(tx => tx.run(
          'MATCH (t:LedgerTask) WHERE t.id = $id OR t.key = $id RETURN t LIMIT 1',
          { id },
        ));
        if (!result.records.length) throw new HttpError(404, 'Task not found.');
        return ledgerTaskFrom(result.records[0]!.get('t'));
      } finally { await current.close(); }
    });
  }

  async function upsertLedgerTask(input: LedgerTaskInput): Promise<LedgerTask> {
    let taskId = input.id ?? '';
    await run(async () => {
      const current = session();
      try {
        const now = new Date().toISOString();
        const keyCandidate = `${input.sessionId}:${input.slug}`;
        await current.executeWrite(async (tx) => {
          const sessionResult = await tx.run(
            'MATCH (s:LedgerSession {id:$sessionId}) RETURN s.id AS id LIMIT 1',
            { sessionId: input.sessionId },
          );
          if (!sessionResult.records.length) throw new HttpError(404, 'Session not found. Write the session first.');

          let backlogTaskId = input.backlogTaskId;
          if (backlogTaskId && backlogTaskId.length < 36) {
            const matches = await tx.run(
              'MATCH (b:BacklogTask) WHERE b.deletedAt IS NULL AND b.id STARTS WITH $prefix RETURN b.id AS id LIMIT 2',
              { prefix: backlogTaskId },
            );
            if (matches.records.length > 1) throw new HttpError(400, 'Ambiguous backlog task id prefix.');
            if (matches.records.length === 1) backlogTaskId = String(matches.records[0]!.get('id'));
          }

          const existingResult = await tx.run(
            'MATCH (t:LedgerTask) WHERE ($id IS NOT NULL AND t.id = $id) OR t.key = $key RETURN t LIMIT 1',
            { id: input.id ?? null, key: keyCandidate },
          );
          const existing = existingResult.records.length
            ? ledgerTaskFrom(existingResult.records[0]!.get('t'))
            : null;
          taskId = existing?.id ?? input.id ?? randomUUID();
          const key = existing?.key ?? keyCandidate;

          const repos = new Map<string, LedgerRepo>();
          for (const repo of input.repos) repos.set(repo.fullName, repo);
          for (const branch of input.branches) {
            if (!repos.has(branch.repo)) repos.set(branch.repo, { fullName: branch.repo });
          }
          for (const pull of input.pullRequests) {
            if (!repos.has(pull.repo)) repos.set(pull.repo, { fullName: pull.repo });
          }

          await tx.run(`
            MERGE (t:LedgerTask {id:$id})
            ON CREATE SET t.createdAt=$now, t.key=$key
            SET t.sessionId=$sessionId, t.slug=$slug, t.title=$title, t.status=$status,
                t.summary=$summary, t.backlogTaskId=$backlogTaskId, t.workspaceId=$workspaceId,
                t.blockersJson=$blockersJson, t.reposJson=$reposJson, t.branchesJson=$branchesJson,
                t.pullRequestsJson=$pullRequestsJson, t.artifactsJson=$artifactsJson,
                t.updatedAt=$now,
                t.endedAt = CASE WHEN $status IN ['completed','abandoned'] THEN coalesce(t.endedAt, $now) ELSE null END
            WITH t
            MATCH (s:LedgerSession {id:$sessionId})
            MERGE (s)-[:HAS_TASK]->(t)
          `, {
            id: taskId,
            key,
            sessionId: input.sessionId,
            slug: input.slug,
            title: input.title,
            status: input.status,
            summary: input.summary,
            backlogTaskId,
            workspaceId: input.workspaceId,
            blockersJson: JSON.stringify(input.blockers),
            reposJson: JSON.stringify(input.repos),
            branchesJson: JSON.stringify(input.branches),
            pullRequestsJson: JSON.stringify(input.pullRequests),
            artifactsJson: JSON.stringify(input.artifacts),
            now,
          });

          await tx.run(`
            MATCH (t:LedgerTask {id:$id})
            OPTIONAL MATCH (t)-[r:TRACKS|IN_WORKSPACE]->()
            FOREACH (_ IN CASE WHEN r IS NULL THEN [] ELSE [1] END | DELETE r)
            WITH t
            OPTIONAL MATCH (b:BacklogTask {id:$backlogTaskId}) WHERE b.deletedAt IS NULL
            FOREACH (_ IN CASE WHEN b IS NULL THEN [] ELSE [1] END | MERGE (t)-[:TRACKS]->(b))
            WITH t
            OPTIONAL MATCH (w:AgentWorkspace {id:$workspaceId}) WHERE w.deletedAt IS NULL
            FOREACH (_ IN CASE WHEN w IS NULL THEN [] ELSE [1] END | MERGE (t)-[:IN_WORKSPACE]->(w))
          `, { id: taskId, backlogTaskId, workspaceId: input.workspaceId });

          await tx.run(`
            MATCH (t:LedgerTask {id:$id})
            OPTIONAL MATCH (t)-[:TOUCHES_REPO|USES_BRANCH|HAS_PULL_REQUEST|HAS_ARTIFACT]->(child)
            WITH t, collect(DISTINCT child) AS children
            FOREACH (child IN children | DETACH DELETE child)
          `, { id: taskId });

          if (repos.size) {
            await tx.run(`
              UNWIND $repos AS repo
              MATCH (t:LedgerTask {id:$id})
              MERGE (r:LedgerRepo {id: repo.id})
              SET r.fullName=repo.fullName, r.branch=repo.branch, r.taskId=$id, r.updatedAt=$now
              MERGE (t)-[:TOUCHES_REPO]->(r)
            `, {
              id: taskId,
              now,
              repos: [...repos.values()].map(repo => ({
                id: `${taskId}:repo:${repo.fullName}`,
                fullName: repo.fullName,
                branch: repo.branch ?? null,
              })),
            });
          }

          if (input.branches.length) {
            await tx.run(`
              UNWIND $branches AS branch
              MATCH (t:LedgerTask {id:$id})
              MERGE (b:LedgerBranch {id: branch.id})
              SET b.name=branch.name, b.repoFullName=branch.repo, b.taskId=$id, b.updatedAt=$now
              MERGE (t)-[:USES_BRANCH]->(b)
              WITH b, branch
              OPTIONAL MATCH (r:LedgerRepo {id: branch.repoId})
              FOREACH (_ IN CASE WHEN r IS NULL THEN [] ELSE [1] END | MERGE (b)-[:IN_REPO]->(r))
            `, {
              id: taskId,
              now,
              branches: input.branches.map(branch => ({
                id: `${taskId}:branch:${branch.repo}:${branch.name}`,
                name: branch.name,
                repo: branch.repo,
                repoId: `${taskId}:repo:${branch.repo}`,
              })),
            });
          }

          if (input.pullRequests.length) {
            await tx.run(`
              UNWIND $pulls AS pull
              MATCH (t:LedgerTask {id:$id})
              MERGE (p:LedgerPullRequest {id: pull.id})
              SET p.repoFullName=pull.repo, p.number=pull.number, p.url=pull.url, p.state=pull.state,
                  p.title=pull.title, p.taskId=$id, p.updatedAt=$now
              MERGE (t)-[:HAS_PULL_REQUEST]->(p)
              WITH p, pull
              OPTIONAL MATCH (r:LedgerRepo {id: pull.repoId})
              FOREACH (_ IN CASE WHEN r IS NULL THEN [] ELSE [1] END | MERGE (p)-[:IN_REPO]->(r))
            `, {
              id: taskId,
              now,
              pulls: input.pullRequests.map(pull => ({
                id: `${taskId}:pull:${pull.repo}:${pull.number}`,
                repo: pull.repo,
                repoId: `${taskId}:repo:${pull.repo}`,
                number: pull.number,
                url: pull.url ?? null,
                state: pull.state,
                title: pull.title ?? null,
              })),
            });
          }

          if (input.artifacts.length) {
            await tx.run(`
              UNWIND $artifacts AS artifact
              MATCH (t:LedgerTask {id:$id})
              MERGE (a:LedgerArtifact {id: artifact.id})
              SET a.kind=artifact.kind, a.ref=artifact.ref, a.label=artifact.label,
                  a.url=artifact.url, a.taskId=$id, a.updatedAt=$now
              MERGE (t)-[:HAS_ARTIFACT]->(a)
            `, {
              id: taskId,
              now,
              artifacts: input.artifacts.map(artifact => ({
                id: `${taskId}:artifact:${artifact.kind}:${artifact.ref}`,
                kind: artifact.kind,
                ref: artifact.ref,
                label: artifact.label ?? null,
                url: artifact.url ?? null,
              })),
            });
          }
        });
      } finally { await current.close(); }
    });
    if (!taskId) throw new HttpError(500, 'Could not write the ledger task.');
    return readLedgerTask(taskId);
  }

  return {
    async ready() {
      await driver.verifyConnectivity();
      const current = session();
      try {
        for (const statement of backlogSchemaStatements) await current.run(statement);
      } finally { await current.close(); }
    },

    projects() {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeRead(tx => tx.run(
            'MATCH (p:BacklogProject) WHERE p.deletedAt IS NULL RETURN p ORDER BY p.createdAt, p.id',
          ));
          return result.records.map(record => projectFrom(record.get('p')));
        } finally { await current.close(); }
      });
    },

    tags() {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeRead(tx => tx.run(
            'MATCH (g:BacklogTag) WHERE g.deletedAt IS NULL RETURN g ORDER BY g.nameKey, g.id',
          ));
          return result.records.map(record => tagFrom(record.get('g')));
        } finally { await current.close(); }
      });
    },

    tasks() {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeRead(tx => tx.run(`
            MATCH (t:BacklogTask) WHERE t.deletedAt IS NULL
            OPTIONAL MATCH (t)-[:TAGGED_WITH]->(g:BacklogTag) WHERE g.deletedAt IS NULL
            WITH t, collect(DISTINCT g.id) AS tagIds
            OPTIONAL MATCH (t)-[:HAS_TODO]->(todo:BacklogTodo)
            WITH t, tagIds, collect(todo) AS todos
            OPTIONAL MATCH (t)-[:BLOCKED_BY]->(blocker:BacklogTask) WHERE blocker.deletedAt IS NULL
            RETURN t, tagIds, todos, collect(DISTINCT blocker.id) AS blockedBy
            ORDER BY t.createdAt, t.id
          `));
          return result.records.map(record => taskFrom(record.get('t'), record.get('tagIds'), record.get('todos'), record.get('blockedBy')));
        } finally { await current.close(); }
      });
    },

    createProject(name: string) {
      return run(async () => {
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const current = session();
        try {
          await current.executeWrite(async tx => {
            await tx.run(
              'CREATE (p:BacklogProject {id:$id, name:$name, createdAt:$createdAt, updatedAt:$createdAt})',
              { id, name, createdAt },
            );
            await appendEvent(tx, event(
              'backlog.project.created',
              `project:${id}`,
              createdAt,
              { after: projectEventSnapshot({ id, name, createdAt }, createdAt) },
            ));
          });
          return { id, name, createdAt };
        } finally { await current.close(); }
      });
    },

    updateProject(id: string, name: string) {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeWrite(async tx => {
            const existing = await tx.run(
              'MATCH (p:BacklogProject {id:$id}) WHERE p.deletedAt IS NULL RETURN p LIMIT 1',
              { id },
            );
            if (!existing.records.length) throw new HttpError(404, 'Project not found.');
            const before = existing.records[0]!.get('p');
            const updatedAt = new Date().toISOString();
            const updated = await tx.run(
              'MATCH (p:BacklogProject {id:$id}) WHERE p.deletedAt IS NULL SET p.name=$name, p.updatedAt=$updatedAt RETURN p',
              { id, name, updatedAt },
            );
            const after = updated.records[0]!.get('p');
            await appendEvent(tx, event(
              'backlog.project.updated',
              `project:${id}`,
              updatedAt,
              {
                before: projectSnapshot(before, String(properties(before).updatedAt ?? properties(before).createdAt)),
                after: projectSnapshot(after, updatedAt),
              },
            ));
            return after;
          });
          return projectFrom(result);
        } finally { await current.close(); }
      });
    },

    deleteProject(id: string) {
      return run(async () => {
        const current = session();
        try {
          await current.executeWrite(async tx => {
            const existing = await tx.run(
              'MATCH (p:BacklogProject {id:$id}) WHERE p.deletedAt IS NULL RETURN p LIMIT 1',
              { id },
            );
            if (!existing.records.length) throw new HttpError(404, 'Project not found.');
            const projectNode = existing.records[0]!.get('p');
            const tasks = await tx.run(
              'MATCH (t:BacklogTask)-[:IN_PROJECT]->(p:BacklogProject {id:$id}) WHERE t.deletedAt IS NULL RETURN t.id AS id ORDER BY t.id',
              { id },
            );
            const taskIds = tasks.records.map(record => String(record.get('id')));
            const deletedAt = new Date().toISOString();
            await tx.run(
              'MATCH (p:BacklogProject {id:$id}) WHERE p.deletedAt IS NULL SET p.deletedAt=$deletedAt, p.updatedAt=$deletedAt',
              { id, deletedAt },
            );
            await tx.run(`
              MATCH (t:BacklogTask)-[:IN_PROJECT]->(p:BacklogProject {id:$id})
              WHERE t.deletedAt IS NULL
              SET t.deletedAt=$deletedAt, t.updatedAt=$deletedAt
            `, { id, deletedAt });
            await appendEvent(tx, event(
              'backlog.project.deleted',
              `project:${id}`,
              deletedAt,
              {
                after: projectSnapshot(projectNode, deletedAt, deletedAt),
                taskIds,
              },
            ));
          });
        } finally { await current.close(); }
      });
    },

    createTag(input: TagInput) {
      return run(async () => {
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const nameKey = input.name.toLowerCase();
        const current = session();
        try {
          await current.executeWrite(async tx => {
            const existing = await tx.run(
              'MATCH (g:BacklogTag {nameKey:$nameKey}) WHERE g.deletedAt IS NULL RETURN g LIMIT 1',
              { nameKey },
            );
            if (existing.records.length) throw new HttpError(400, 'A tag with that name already exists.');
            await tx.run(
              'CREATE (g:BacklogTag {id:$id, name:$name, nameKey:$nameKey, color:$color, createdAt:$createdAt, updatedAt:$createdAt})',
              { id, name: input.name, nameKey, color: input.color, createdAt },
            );
            await appendEvent(tx, event(
              'backlog.tag.created',
              `tag:${id}`,
              createdAt,
              {
                after: tagEventSnapshot(
                  { id, name: input.name, color: input.color, createdAt },
                  { nameKey, updatedAt: createdAt },
                ),
              },
            ));
          });
          return { id, name: input.name, color: input.color, createdAt };
        } finally { await current.close(); }
      });
    },

    updateTag(id: string, input: Partial<TagInput>) {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeWrite(async tx => {
            const existing = await tx.run(
              'MATCH (g:BacklogTag {id:$id}) WHERE g.deletedAt IS NULL RETURN g LIMIT 1',
              { id },
            );
            if (!existing.records.length) throw new HttpError(404, 'Tag not found.');
            const before = existing.records[0]!.get('g');
            const previous = tagFrom(before);
            const name = input.name ?? previous.name;
            const color = input.color ?? previous.color;
            const nameKey = name.toLowerCase();
            const collision = await tx.run(
              'MATCH (g:BacklogTag {nameKey:$nameKey}) WHERE g.id <> $id AND g.deletedAt IS NULL RETURN g LIMIT 1',
              { nameKey, id },
            );
            if (collision.records.length) throw new HttpError(400, 'A tag with that name already exists.');
            const updatedAt = new Date().toISOString();
            const updated = await tx.run(
              'MATCH (g:BacklogTag {id:$id}) WHERE g.deletedAt IS NULL SET g.name=$name, g.nameKey=$nameKey, g.color=$color, g.updatedAt=$updatedAt RETURN g',
              { id, name, nameKey, color, updatedAt },
            );
            const after = updated.records[0]!.get('g');
            await appendEvent(tx, event(
              'backlog.tag.updated',
              `tag:${id}`,
              updatedAt,
              { before: tagSnapshot(before), after: tagSnapshot(after) },
            ));
            return after;
          });
          return tagFrom(result);
        } finally { await current.close(); }
      });
    },

    deleteTag(id: string) {
      return run(async () => {
        const current = session();
        try {
          await current.executeWrite(async tx => {
            const existing = await tx.run(
              'MATCH (g:BacklogTag {id:$id}) WHERE g.deletedAt IS NULL RETURN g LIMIT 1',
              { id },
            );
            if (!existing.records.length) throw new HttpError(404, 'Tag not found.');
            const tagNode = existing.records[0]!.get('g');
            const nameKey = String(properties(tagNode).nameKey ?? String(properties(tagNode).name).toLowerCase());
            const deletedAt = new Date().toISOString();
            const deleted = await tx.run(
              'MATCH (g:BacklogTag {id:$id}) WHERE g.deletedAt IS NULL SET g.deletedAt=$deletedAt, g.updatedAt=$deletedAt, g.deletedNameKey=$nameKey, g.nameKey=$tombstone RETURN g',
              { id, deletedAt, nameKey, tombstone: `deleted:${id}` },
            );
            await appendEvent(tx, event(
              'backlog.tag.deleted',
              `tag:${id}`,
              deletedAt,
              { after: tagSnapshot(deleted.records[0]!.get('g')) },
            ));
          });
        } finally { await current.close(); }
      });
    },

    createTask(input: Partial<TaskInput>) {
      return run(async () => {
        const data = { description: '', priority: 'medium', dueDate: null, dueTime: null, status: 'backlog', tagIds: [], blockedBy: [], todos: [], ...input } as TaskInput;
        const dueTime = resolveDueTime(data.dueDate, input.dueTime);
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const tagIds = [...data.tagIds].sort();
        const blockedBy = [...data.blockedBy].sort();
        const todos = data.todos ?? [];
        const todoIds = todos.map(todo => todo.id);
        if (new Set(todoIds).size !== todoIds.length) throw new HttpError(400, 'To-do IDs must be unique.');
        const current = session();
        try {
          await current.executeWrite(async tx => {
            await assertProject(tx, data.projectId);
            await assertTags(tx, tagIds);
            await assertBlockers(tx, id, blockedBy);
            if (todoIds.length) {
              const existing = await tx.run('MATCH (todo:BacklogTodo) WHERE todo.id IN $todoIds RETURN todo.id LIMIT 1', { todoIds });
              if (existing.records.length) throw new HttpError(400, 'To-do ID is already in use.');
            }
            await tx.run(`
              MATCH (p:BacklogProject {id:$projectId}) WHERE p.deletedAt IS NULL
              CREATE (t:BacklogTask {
                id:$id, projectId:$projectId, title:$title, description:$description,
                priority:$priority, dueDate:$dueDate, dueTime:$dueTime, status:$status,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
              CREATE (t)-[:IN_PROJECT]->(p)
            `, {
              id, projectId: data.projectId, title: data.title, description: data.description,
              priority: data.priority, dueDate: data.dueDate, dueTime, status: data.status,
              createdAt, updatedAt: createdAt,
            });
            if (tagIds.length) {
              await tx.run(
                'MATCH (t:BacklogTask {id:$id}), (g:BacklogTag) WHERE g.id IN $tagIds AND g.deletedAt IS NULL MERGE (t)-[:TAGGED_WITH]->(g)',
                { id, tagIds },
              );
            }
            if (blockedBy.length) {
              await tx.run(`
                MATCH (t:BacklogTask {id:$id})
                UNWIND $blockedBy AS blockerId
                MATCH (blocker:BacklogTask {id:blockerId})
                MERGE (t)-[:BLOCKED_BY]->(blocker)
              `, { id, blockedBy });
            }
            if (todos.length) {
              await tx.run(`
                UNWIND $todos AS row
                CREATE (todo:BacklogTodo {
                  id: row.id, text: row.text, done: row.done, position: row.position,
                  createdAt: $createdAt, updatedAt: $createdAt
                })
                WITH todo
                MATCH (t:BacklogTask {id:$id})
                CREATE (t)-[:HAS_TODO]->(todo)
              `, { todos: todos.map((todo, position) => ({ ...todo, position })), id, createdAt });
            }
            await appendEvent(tx, event(
              'backlog.task.created',
              `task:${id}`,
              createdAt,
              {
                after: taskEventSnapshot({
                  id,
                  projectId: data.projectId,
                  title: data.title,
                  description: data.description,
                  priority: data.priority,
                  dueDate: data.dueDate,
                  dueTime,
                  status: data.status,
                  tagIds,
                  todos,
                  createdAt,
                  updatedAt: createdAt,
                }),
              },
            ));
          });
          return {
            id, projectId: data.projectId, title: data.title, description: data.description,
            priority: data.priority, dueDate: data.dueDate, dueTime, status: data.status,
            tagIds, blockedBy, todos, createdAt, updatedAt: createdAt,
          };
        } finally { await current.close(); }
      });
    },

    updateTask(id: string, input: Partial<TaskInput>) {
      return run(async () => {
        const previous = await readTask(id);
        const data = { ...previous, ...input };
        const tagIds = input.tagIds === undefined ? previous.tagIds : [...input.tagIds].sort();
        const blockedBy = input.blockedBy === undefined ? previous.blockedBy : [...input.blockedBy].sort();
        const todos = input.todos === undefined ? previous.todos : input.todos;
        const todoIds = todos.map(todo => todo.id);
        if (input.todos !== undefined && new Set(todoIds).size !== todoIds.length) throw new HttpError(400, 'To-do IDs must be unique.');
        const dueTime = resolveDueTime(data.dueDate, input.dueTime, previous.dueTime);
        const updatedAt = new Date().toISOString();
        const current = session();
        try {
          const after = await current.executeWrite(async tx => {
            await assertProject(tx, data.projectId);
            if (input.tagIds !== undefined) await assertTags(tx, tagIds);
            if (input.blockedBy !== undefined) await assertBlockers(tx, id, blockedBy);
            if (input.todos !== undefined && todoIds.length) {
              const conflict = await tx.run(`
                MATCH (other:BacklogTask)-[:HAS_TODO]->(todo:BacklogTodo)
                WHERE todo.id IN $todoIds AND other.id <> $id
                RETURN todo.id LIMIT 1
              `, { todoIds, id });
              if (conflict.records.length) throw new HttpError(400, 'To-do ID is already in use.');
            }
            await tx.run(`
              MATCH (t:BacklogTask {id:$id}) WHERE t.deletedAt IS NULL
              SET t.projectId=$projectId, t.title=$title, t.description=$description,
                  t.priority=$priority, t.dueDate=$dueDate, t.dueTime=$dueTime,
                  t.status=$status, t.updatedAt=$updatedAt
            `, {
              id, projectId: data.projectId, title: data.title, description: data.description,
              priority: data.priority, dueDate: data.dueDate, dueTime, status: data.status, updatedAt,
            });
            if (data.projectId !== previous.projectId) {
              await tx.run('MATCH (t:BacklogTask {id:$id}) OPTIONAL MATCH (t)-[r:IN_PROJECT]->() DELETE r', { id });
              await tx.run(
                'MATCH (t:BacklogTask {id:$id}), (p:BacklogProject {id:$projectId}) WHERE p.deletedAt IS NULL CREATE (t)-[:IN_PROJECT]->(p)',
                { id, projectId: data.projectId },
              );
            }
            if (input.tagIds !== undefined) {
              await tx.run('MATCH (t:BacklogTask {id:$id}) OPTIONAL MATCH (t)-[r:TAGGED_WITH]->() DELETE r', { id });
              if (tagIds.length) {
                await tx.run(
                  'MATCH (t:BacklogTask {id:$id}), (g:BacklogTag) WHERE g.id IN $tagIds AND g.deletedAt IS NULL MERGE (t)-[:TAGGED_WITH]->(g)',
                  { id, tagIds },
                );
              }
            }
            if (input.blockedBy !== undefined) {
              await tx.run('MATCH (t:BacklogTask {id:$id}) OPTIONAL MATCH (t)-[r:BLOCKED_BY]->() DELETE r', { id });
              if (blockedBy.length) {
                await tx.run(`
                  MATCH (t:BacklogTask {id:$id})
                  UNWIND $blockedBy AS blockerId
                  MATCH (blocker:BacklogTask {id:blockerId})
                  MERGE (t)-[:BLOCKED_BY]->(blocker)
                `, { id, blockedBy });
              }
            }
            if (input.todos !== undefined) {
              if (todos.length) {
                await tx.run(`
                  UNWIND $todos AS row
                  MERGE (todo:BacklogTodo {id: row.id})
                  ON CREATE SET todo.createdAt = $updatedAt
                  SET todo.text = row.text, todo.done = row.done, todo.position = row.position, todo.updatedAt = $updatedAt
                  WITH todo
                  MATCH (t:BacklogTask {id:$id})
                  MERGE (t)-[:HAS_TODO]->(todo)
                `, { todos: todos.map((todo, position) => ({ ...todo, position })), id, updatedAt });
              }
              await tx.run(`
                MATCH (t:BacklogTask {id:$id})-[:HAS_TODO]->(todo:BacklogTodo)
                WHERE NOT todo.id IN $todoIds
                DETACH DELETE todo
              `, { id, todoIds });
            }
            const result = {
              id, projectId: data.projectId, title: data.title, description: data.description,
              priority: data.priority, dueDate: data.dueDate, dueTime, status: data.status,
              tagIds, blockedBy, todos, createdAt: previous.createdAt, updatedAt,
            };
            await appendEvent(tx, event(
              'backlog.task.updated',
              `task:${id}`,
              updatedAt,
              {
                before: taskEventSnapshot(previous),
                after: taskEventSnapshot(result),
              },
            ));
            return result;
          });
          return after;
        } finally { await current.close(); }
      });
    },

    deleteTask(id: string) {
      return run(async () => {
        const current = session();
        try {
          await current.executeWrite(async tx => {
            const existing = await tx.run(`
              MATCH (t:BacklogTask {id:$id}) WHERE t.deletedAt IS NULL
              OPTIONAL MATCH (t)-[:TAGGED_WITH]->(g:BacklogTag) WHERE g.deletedAt IS NULL
              WITH t, collect(DISTINCT g.id) AS tagIds
              RETURN t, tagIds
              LIMIT 1
            `, { id });
            if (!existing.records.length) throw new HttpError(404, 'Task not found.');
            const before = taskFrom(
              existing.records[0]!.get('t'),
              existing.records[0]!.get('tagIds'),
              [],
              [],
            );
            const deletedAt = new Date().toISOString();
            await tx.run(
              'MATCH (t:BacklogTask {id:$id}) WHERE t.deletedAt IS NULL SET t.deletedAt=$deletedAt, t.updatedAt=$deletedAt',
              { id, deletedAt },
            );
            await appendEvent(tx, event(
              'backlog.task.deleted',
              `task:${id}`,
              deletedAt,
              { after: taskEventSnapshot(before, deletedAt) },
            ));
          });
        } finally { await current.close(); }
      });
    },

    codespaces: {
      list() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (w:IdeWorkspace) WHERE w.deletedAt IS NULL AND w.containerName IS NOT NULL RETURN w ORDER BY w.nameKey',
            ));
            return result.records.map(record => codespaceFrom(record.get('w')));
          } finally { await current.close(); }
        });
      },

      get(id: string) {
        return readCodespace(id);
      },

      create(input: CodespaceCreate) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (w:IdeWorkspace {
                id:$id, name:$name, nameKey:$nameKey, description:$description,
                containerName:$containerName, workspaceVolume:$workspaceVolume,
                codeVolume:$codeVolume, opencodeVolume:$opencodeVolume,
                port:$port, folder:$folder,
                repoFullName:$repoFullName, repoUrl:$repoUrl, repoBranch:$repoBranch,
                createdAt:$now, updatedAt:$now, lastOpenedAt:$now
              })
              RETURN w
            `, {
              id: input.id,
              name: input.name,
              nameKey: input.name.toLowerCase(),
              description: input.description,
              containerName: input.containerName,
              workspaceVolume: input.workspaceVolume,
              codeVolume: input.codeVolume,
              opencodeVolume: input.opencodeVolume,
              port: input.port,
              folder: input.folder,
              repoFullName: input.repoFullName,
              repoUrl: input.repoUrl,
              repoBranch: input.repoBranch,
              now,
            }));
            return codespaceFrom(result.records[0]!.get('w'));
          } finally { await current.close(); }
        });
      },

      update(id: string, patch: CodespacePatch) {
        return run(async () => {
          const previous = await readCodespace(id);
          const name = patch.name ?? previous.name;
          const nameKey = name.toLowerCase();
          const description = patch.description ?? previous.description;
          const port = patch.port ?? previous.port;
          const folder = patch.folder ?? previous.folder;
          const lastOpenedAt = patch.lastOpenedAt ?? previous.lastOpenedAt;
          const current = session();
          try {
            const result = await current.executeWrite(async (tx) => {
              const collision = await tx.run(
                'MATCH (w:IdeWorkspace {nameKey:$nameKey}) WHERE w.id <> $id AND w.deletedAt IS NULL RETURN w LIMIT 1',
                { nameKey, id },
              );
              if (collision.records.length) throw new HttpError(400, 'A codespace with that name already exists.');
              return tx.run(`
                MATCH (w:IdeWorkspace {id:$id})
                SET w.name=$name, w.nameKey=$nameKey, w.description=$description,
                    w.port=$port, w.folder=$folder, w.lastOpenedAt=$lastOpenedAt,
                    w.updatedAt=$now
                RETURN w
              `, { id, name, nameKey, description, port, folder, lastOpenedAt, now: new Date().toISOString() });
            });
            return codespaceFrom(result.records[0]!.get('w'));
          } finally { await current.close(); }
        });
      },

      remove(id: string) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (w:IdeWorkspace {id:$id}) WHERE w.deletedAt IS NULL
              SET w.deletedAt=$now, w.updatedAt=$now, w.nameKey=$nameKey
              RETURN w
            `, { id, now, nameKey: `deleted:${id}` }));
            if (!result.records.length) throw new HttpError(404, 'Codespace not found.');
          } finally { await current.close(); }
        });
      },
    },

    agentWorkspaces: {
      list() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (w:AgentWorkspace) WHERE w.deletedAt IS NULL RETURN w ORDER BY w.nameKey',
            ));
            return result.records.map(record => agentWorkspaceFrom(record.get('w')));
          } finally { await current.close(); }
        });
      },

      get(id: string) {
        return readAgentWorkspace(id);
      },

      create(input: AgentWorkspaceCreate) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            const repos = input.repos ?? (input.repoFullName ? [{
              fullName: input.repoFullName,
              branch: input.repoBranch ?? 'main',
              folder: input.folder,
            }] : []);
            const harnessRepoFullName = input.harnessRepoFullName ?? input.repoFullName ?? repos[0]?.fullName ?? null;
            const harnessRepoBranch = input.harnessRepoBranch ?? input.repoBranch ?? repos[0]?.branch ?? null;
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (w:AgentWorkspace {
                id:$id, name:$name, nameKey:$nameKey, description:$description,
                containerName:$containerName, folder:$folder,
                repoFullName:$repoFullName, repoBranch:$repoBranch,
                reposJson:$reposJson,
                harnessRepoFullName:$harnessRepoFullName, harnessRepoBranch:$harnessRepoBranch,
                taskId:$taskId, taskSlug:$taskSlug,
                opencodePort:$opencodePort, previewPort:$previewPort,
                createdAt:$now, updatedAt:$now, lastOpenedAt:$now
              })
              RETURN w
            `, {
              id: input.id,
              name: input.name,
              nameKey: input.name.toLowerCase(),
              description: input.description,
              containerName: input.containerName,
              folder: input.folder,
              repoFullName: harnessRepoFullName,
              repoBranch: harnessRepoBranch,
              reposJson: JSON.stringify(repos),
              harnessRepoFullName,
              harnessRepoBranch,
              taskId: input.taskId ?? null,
              taskSlug: input.taskSlug ?? null,
              opencodePort: input.opencodePort,
              previewPort: input.previewPort,
              now,
            }));
            return agentWorkspaceFrom(result.records[0]!.get('w'));
          } finally { await current.close(); }
        });
      },

      update(id: string, patch: AgentWorkspacePatch) {
        return run(async () => {
          const previous = await readAgentWorkspace(id);
          const name = patch.name ?? previous.name;
          const nameKey = name.toLowerCase();
          const description = patch.description ?? previous.description;
          const folder = patch.folder ?? previous.folder;
          const opencodePort = patch.opencodePort ?? previous.opencodePort;
          const previewPort = patch.previewPort ?? previous.previewPort;
          const lastOpenedAt = patch.lastOpenedAt ?? previous.lastOpenedAt;
          const repos = patch.repos ?? previous.repos;
          const harnessRepoFullName = patch.harnessRepoFullName ?? previous.harnessRepoFullName ?? previous.repoFullName;
          const harnessRepoBranch = patch.harnessRepoBranch ?? previous.harnessRepoBranch ?? previous.repoBranch;
          const taskId = patch.taskId === undefined ? previous.taskId : patch.taskId;
          const taskSlug = patch.taskSlug === undefined ? previous.taskSlug : patch.taskSlug;
          const current = session();
          try {
            const result = await current.executeWrite(async (tx) => {
              const collision = await tx.run(
                'MATCH (w:AgentWorkspace {nameKey:$nameKey}) WHERE w.id <> $id AND w.deletedAt IS NULL RETURN w LIMIT 1',
                { nameKey, id },
              );
              if (collision.records.length) throw new HttpError(400, 'An agent workspace with that name already exists.');
              return tx.run(`
                MATCH (w:AgentWorkspace {id:$id})
                SET w.name=$name, w.nameKey=$nameKey, w.description=$description,
                    w.folder=$folder, w.opencodePort=$opencodePort, w.previewPort=$previewPort,
                    w.repoFullName=$repoFullName, w.repoBranch=$repoBranch,
                    w.reposJson=$reposJson,
                    w.harnessRepoFullName=$harnessRepoFullName, w.harnessRepoBranch=$harnessRepoBranch,
                    w.taskId=$taskId, w.taskSlug=$taskSlug,
                    w.lastOpenedAt=$lastOpenedAt, w.updatedAt=$now
                RETURN w
              `, {
                id, name, nameKey, description, folder, opencodePort, previewPort,
                repoFullName: harnessRepoFullName, repoBranch: harnessRepoBranch,
                reposJson: JSON.stringify(repos),
                harnessRepoFullName, harnessRepoBranch,
                taskId, taskSlug,
                lastOpenedAt, now: new Date().toISOString(),
              });
            });
            return agentWorkspaceFrom(result.records[0]!.get('w'));
          } finally { await current.close(); }
        });
      },

      remove(id: string) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (w:AgentWorkspace {id:$id}) WHERE w.deletedAt IS NULL
              SET w.deletedAt=$now, w.updatedAt=$now, w.nameKey=$nameKey
              RETURN w
            `, { id, now, nameKey: `deleted:${id}` }));
            if (!result.records.length) throw new HttpError(404, 'Agent workspace not found.');
          } finally { await current.close(); }
        });
      },
    },

    agentSessions: {
      list(workspaceId: string) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (s:AgentSession {workspaceId:$workspaceId}) WHERE s.deletedAt IS NULL RETURN s ORDER BY s.updatedAt DESC',
              { workspaceId },
            ));
            return result.records.map(record => agentSessionFrom(record.get('s')));
          } finally { await current.close(); }
        });
      },

      upsert(input: AgentSessionInput) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (w:AgentWorkspace {id:$workspaceId}) WHERE w.deletedAt IS NULL
              MERGE (s:AgentSession {key:$key})
              ON CREATE SET s.createdAt=$now, s.messageCount=0
              SET s.id=$id, s.workspaceId=$workspaceId, s.title=coalesce($title, s.title, ''),
                  s.status='active', s.updatedAt=$now, s.deletedAt=null
              MERGE (w)-[:HAS_SESSION]->(s)
              RETURN s
            `, { key: `${input.workspaceId}:${input.id}`, id: input.id, workspaceId: input.workspaceId, title: input.title ?? null, now }));
            if (!result.records.length) throw new HttpError(404, 'Agent workspace not found.');
            return agentSessionFrom(result.records[0]!.get('s'));
          } finally { await current.close(); }
        });
      },

      rename(workspaceId: string, id: string, title: string) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (s:AgentSession {key:$key}) WHERE s.deletedAt IS NULL
              SET s.title=$title, s.updatedAt=$now
              RETURN s
            `, { key: `${workspaceId}:${id}`, title, now: new Date().toISOString() }));
            if (!result.records.length) throw new HttpError(404, 'Agent session not found.');
            return agentSessionFrom(result.records[0]!.get('s'));
          } finally { await current.close(); }
        });
      },

      prompted(workspaceId: string, id: string, model: string | null) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (w:AgentWorkspace {id:$workspaceId}) WHERE w.deletedAt IS NULL
              MERGE (s:AgentSession {key:$key})
              ON CREATE SET s.createdAt=$now, s.messageCount=0, s.title='', s.id=$id, s.workspaceId=$workspaceId
              SET s.messageCount=coalesce(s.messageCount,0)+1, s.status='active', s.updatedAt=$now,
                  s.model=coalesce($model, s.model), s.deletedAt=null
              MERGE (w)-[:HAS_SESSION]->(s)
              WITH s
              FOREACH (_ IN CASE WHEN $model IS NULL THEN [] ELSE [1] END |
                MERGE (m:AgentModel {id:$model})
                MERGE (s)-[:USES_MODEL]->(m)
              )
              RETURN s
            `, { key: `${workspaceId}:${id}`, id, workspaceId, model, now: new Date().toISOString() }));
            if (!result.records.length) throw new HttpError(404, 'Agent workspace not found.');
            return agentSessionFrom(result.records[0]!.get('s'));
          } finally { await current.close(); }
        });
      },

      remove(workspaceId: string, id: string) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(
              'MATCH (s:AgentSession {key:$key}) DETACH DELETE s',
              { key: `${workspaceId}:${id}` },
            ));
          } finally { await current.close(); }
        });
      },
    },

    ledger: {
      listSessions(filter: LedgerFilter = { limit: 50 }) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(`
              MATCH (s:LedgerSession)
              WHERE ($status IS NULL OR s.status = $status)
                AND ($sessionId IS NULL OR s.id = $sessionId)
                AND ($workspaceId IS NULL OR s.workspaceId = $workspaceId)
              OPTIONAL MATCH (s)-[:HAS_TASK]->(t:LedgerTask)
              WHERE t IS NULL OR (
                ($backlogTaskId IS NULL OR t.backlogTaskId = $backlogTaskId)
                AND ($repo IS NULL OR EXISTS { MATCH (t)-[:TOUCHES_REPO]->(:LedgerRepo {fullName: $repo}) })
              )
              WITH s, collect(DISTINCT t) AS tasks
              WHERE ($repo IS NULL AND $backlogTaskId IS NULL) OR size(tasks) > 0
              RETURN s, tasks
              ORDER BY s.updatedAt DESC
              LIMIT $limit
            `, {
              status: filter.status ?? null,
              sessionId: filter.sessionId ?? null,
              workspaceId: filter.workspaceId ?? null,
              backlogTaskId: filter.backlogTaskId ?? null,
              repo: filter.repo ?? null,
              limit: filter.limit ?? 50,
            }));
            return result.records.map(record => {
              const rawTasks = record.get('tasks');
              const tasks = (Array.isArray(rawTasks) ? rawTasks : [])
                .filter(item => item !== null && item !== undefined)
                .map(item => ledgerTaskFrom(item))
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
              return ledgerSessionFrom(record.get('s'), tasks);
            });
          } finally { await current.close(); }
        });
      },

      getSession(id: string) {
        return readLedgerSession(id);
      },

      upsertSession(input: LedgerSessionInput) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            await current.executeWrite(async (tx) => {
              await tx.run(`
                MERGE (s:LedgerSession {id:$id})
                ON CREATE SET s.createdAt=$now
                SET s.title=$title, s.status=$status, s.summary=$summary,
                    s.workspaceId=$workspaceId, s.agent=$agent,
                    s.startedAt=coalesce($startedAt, s.startedAt, $now),
                    s.updatedAt=$now,
                    s.endedAt = CASE WHEN $status IN ['completed','abandoned']
                      THEN coalesce($endedAt, s.endedAt, $now) ELSE null END
              `, {
                id: input.id,
                title: input.title,
                status: input.status,
                summary: input.summary,
                workspaceId: input.workspaceId,
                agent: input.agent,
                startedAt: input.startedAt,
                endedAt: input.endedAt,
                now,
              });
              await tx.run(`
                MATCH (s:LedgerSession {id:$id})
                OPTIONAL MATCH (s)-[r:IN_WORKSPACE]->()
                FOREACH (_ IN CASE WHEN r IS NULL THEN [] ELSE [1] END | DELETE r)
              `, { id: input.id });
              await tx.run(`
                MATCH (s:LedgerSession {id:$id})
                OPTIONAL MATCH (w:AgentWorkspace {id:$workspaceId}) WHERE w.deletedAt IS NULL
                FOREACH (_ IN CASE WHEN w IS NULL THEN [] ELSE [1] END | MERGE (s)-[:IN_WORKSPACE]->(w))
              `, { id: input.id, workspaceId: input.workspaceId });
            });
            return readLedgerSession(input.id);
          } finally { await current.close(); }
        });
      },

      listTasks(filter: LedgerFilter = { limit: 50 }) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(`
              MATCH (t:LedgerTask)
              WHERE ($status IS NULL OR t.status = $status)
                AND ($sessionId IS NULL OR t.sessionId = $sessionId)
                AND ($workspaceId IS NULL OR t.workspaceId = $workspaceId)
                AND ($backlogTaskId IS NULL OR t.backlogTaskId = $backlogTaskId)
                AND ($repo IS NULL OR EXISTS { MATCH (t)-[:TOUCHES_REPO]->(:LedgerRepo {fullName: $repo}) })
              RETURN t
              ORDER BY t.updatedAt DESC
              LIMIT $limit
            `, {
              status: filter.status ?? null,
              sessionId: filter.sessionId ?? null,
              workspaceId: filter.workspaceId ?? null,
              backlogTaskId: filter.backlogTaskId ?? null,
              repo: filter.repo ?? null,
              limit: filter.limit ?? 50,
            }));
            return result.records.map(record => ledgerTaskFrom(record.get('t')));
          } finally { await current.close(); }
        });
      },

      getTask(id: string) {
        return readLedgerTask(id);
      },

      upsertTask(input: LedgerTaskInput) {
        return upsertLedgerTask(input);
      },

      updateTask(id: string, patch: LedgerTaskPatch) {
        return run(async () => {
          const existing = await readLedgerTask(id);
          return upsertLedgerTask({
            ...existing,
            ...patch,
            id: existing.id,
            sessionId: existing.sessionId,
          });
        });
      },
    },

    ping() {
      return run(async () => {
        const current = session();
        try {
          const result = await current.executeRead(transaction => transaction.run('RETURN 1 AS ok'));
          return result.records.length > 0;
        } finally { await current.close(); }
      });
    },

    monitor(database?: string) {
      return run(async () => {
        const control = session();
        let databases: GraphMonitorDatabase[];
        try { databases = await readGraphDatabases(control); }
        finally { await control.close(); }
        const selected = database ?? config.database;
        const entry = databases.find(candidate => candidate.name === selected);
        if (!entry) throw new HttpError(400, 'Database not found.');
        const target = session(selected);
        try {
          return { selectedDatabase: selected, databases, snapshot: await readGraphMonitor(target, entry) };
        } catch (error) {
          console.error('Graph monitoring failed for database:', selected, (error as Error)?.message ?? String(error));
          return { selectedDatabase: selected, databases, error: `Could not read database "${selected}".` };
        } finally { await target.close(); }
      });
    },

    async applySchema(statements: string[]): Promise<SchemaApplyResult> {
      const current = session();
      let applied = 0;
      try {
        for (const statement of statements) {
          try {
            await current.run(statement);
            applied += 1;
          } catch (error) {
            return { applied, failure: { statement, message: (error as Error)?.message ?? String(error) } };
          }
        }
        return { applied };
      } finally { await current.close(); }
    },

    githubAuth: {
      get() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (a:GitHubAuth {id:$id}) RETURN a LIMIT 1',
              { id: 'default' },
            ));
            return result.records.length ? githubAuthFrom(result.records[0]!.get('a')) : null;
          } finally { await current.close(); }
        });
      },

      save(record) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              MERGE (a:GitHubAuth {id:$id})
              ON CREATE SET a.createdAt=$createdAt
              SET a.tokenCiphertext=$tokenCiphertext, a.login=$login,
                  a.scopes=$scopes, a.updatedAt=$updatedAt
            `, record));
          } finally { await current.close(); }
        });
      },

      clear() {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(
              'MATCH (a:GitHubAuth {id:$id}) DELETE a',
              { id: 'default' },
            ));
          } finally { await current.close(); }
        });
      },
    },

    secrets: {
      environments() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (e:SecretEnvironment) RETURN e ORDER BY e.nameKey',
            ));
            return result.records.map(record => secretEnvironmentFrom(record.get('e')));
          } finally { await current.close(); }
        });
      },

      environment(environmentId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (e:SecretEnvironment {id:$id}) RETURN e LIMIT 1',
              { id: environmentId },
            ));
            return result.records.length ? secretEnvironmentFrom(result.records[0]!.get('e')) : null;
          } finally { await current.close(); }
        });
      },

      createEnvironment(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (e:SecretEnvironment {
                id:$id, name:$name, nameKey:$nameKey, description:$description,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
              RETURN e
            `, record));
            return secretEnvironmentFrom(result.records[0]!.get('e'));
          } finally { await current.close(); }
        });
      },

      updateEnvironment(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (e:SecretEnvironment {id:$id})
              SET e.name=$name, e.nameKey=$nameKey, e.description=$description,
                  e.updatedAt=$updatedAt
              RETURN e
            `, record));
            return result.records.length ? secretEnvironmentFrom(result.records[0]!.get('e')) : null;
          } finally { await current.close(); }
        });
      },

      deleteEnvironment(environmentId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (e:SecretEnvironment {id:$id})
              OPTIONAL MATCH (s:Secret {environmentId:$id})
              WITH e, collect(s) AS existing
              FOREACH (s IN existing | DETACH DELETE s)
              DETACH DELETE e
              RETURN true AS deleted
            `, { id: environmentId }));
            return result.records.length > 0;
          } finally { await current.close(); }
        });
      },

      secrets(environmentId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (s:Secret {environmentId:$environmentId}) RETURN s ORDER BY s.keyKey',
              { environmentId },
            ));
            return result.records.map(record => secretRecordFrom(record.get('s')));
          } finally { await current.close(); }
        });
      },

      secret(secretId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (s:Secret {id:$id}) RETURN s LIMIT 1',
              { id: secretId },
            ));
            return result.records.length ? secretRecordFrom(result.records[0]!.get('s')) : null;
          } finally { await current.close(); }
        });
      },

      createSecret(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (s:Secret {
                id:$id, environmentId:$environmentId, key:$key, keyKey:$keyKey,
                valueCiphertext:$valueCiphertext, description:$description,
                shared:$shared, source:$source, syncedAt:$syncedAt,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
              RETURN s
            `, record));
            return secretRecordFrom(result.records[0]!.get('s'));
          } finally { await current.close(); }
        });
      },

      updateSecret(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (s:Secret {id:$id})
              SET s.key=$key, s.keyKey=$keyKey, s.valueCiphertext=$valueCiphertext,
                  s.description=$description, s.shared=$shared, s.source=$source,
                  s.syncedAt=$syncedAt, s.updatedAt=$updatedAt
              RETURN s
            `, record));
            return result.records.length ? secretRecordFrom(result.records[0]!.get('s')) : null;
          } finally { await current.close(); }
        });
      },

      deleteSecret(secretId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(
              'MATCH (s:Secret {id:$id}) WITH s DETACH DELETE s RETURN count(*) AS deleted',
              { id: secretId },
            ));
            return Number(result.records[0]?.get('deleted') ?? 0) > 0;
          } finally { await current.close(); }
        });
      },

      replaceSecrets(environmentId, records) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (e:SecretEnvironment {id:$environmentId})
              OPTIONAL MATCH (s:Secret {environmentId:$environmentId})
              WITH collect(s) AS existing
              FOREACH (s IN existing | DETACH DELETE s)
              UNWIND $records AS row
              CREATE (s:Secret {
                id: row.id, environmentId: row.environmentId, key: row.key,
                keyKey: row.keyKey, valueCiphertext: row.valueCiphertext,
                description: row.description, shared: row.shared, source: row.source,
                syncedAt: row.syncedAt, createdAt: row.createdAt,
                updatedAt: row.updatedAt
              })
              RETURN s ORDER BY s.keyKey
            `, { environmentId, records }));
            return result.records.map(record => secretRecordFrom(record.get('s')));
          } finally { await current.close(); }
        });
      },

      tokens() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (t:AgentToken) RETURN t ORDER BY t.createdAt DESC',
            ));
            return result.records.map(record => agentTokenFrom(record.get('t')));
          } finally { await current.close(); }
        });
      },

      token(tokenId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (t:AgentToken {id:$id}) RETURN t LIMIT 1',
              { id: tokenId },
            ));
            return result.records.length ? agentTokenFrom(result.records[0]!.get('t')) : null;
          } finally { await current.close(); }
        });
      },

      tokenByHash(tokenHash) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (t:AgentToken {tokenHash:$tokenHash}) RETURN t LIMIT 1',
              { tokenHash },
            ));
            return result.records.length ? agentTokenFrom(result.records[0]!.get('t')) : null;
          } finally { await current.close(); }
        });
      },

      createToken(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (t:AgentToken {
                id:$id, name:$name, tokenHash:$tokenHash, tokenPrefix:$tokenPrefix,
                scopes:$scopes, environmentIds:$environmentIds,
                createdAt:$createdAt, expiresAt:$expiresAt
              })
              RETURN t
            `, record));
            return agentTokenFrom(result.records[0]!.get('t'));
          } finally { await current.close(); }
        });
      },

      updateToken(tokenId, patch) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (t:AgentToken {id:$id})
              SET t.lastUsedAt = coalesce($lastUsedAt, t.lastUsedAt),
                  t.revokedAt = coalesce($revokedAt, t.revokedAt)
              RETURN t
            `, {
              id: tokenId,
              lastUsedAt: patch.lastUsedAt ?? null,
              revokedAt: patch.revokedAt ?? null,
            }));
            return result.records.length ? agentTokenFrom(result.records[0]!.get('t')) : null;
          } finally { await current.close(); }
        });
      },

      deleteToken(tokenId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(
              'MATCH (t:AgentToken {id:$id}) WITH t DETACH DELETE t RETURN count(*) AS deleted',
              { id: tokenId },
            ));
            return Number(result.records[0]?.get('deleted') ?? 0) > 0;
          } finally { await current.close(); }
        });
      },

      audit(record) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (a:SecretAudit {
                id:$id, actor:$actor, tokenId:$tokenId, environmentId:$environmentId,
                action:$action, keyCount:$keyCount, ip:$ip, userAgent:$userAgent,
                createdAt:$createdAt
              })
            `, record));
          } finally { await current.close(); }
        });
      },

      audits(limit) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (a:SecretAudit) RETURN a ORDER BY a.createdAt DESC LIMIT toInteger($limit)',
              { limit },
            ));
            return result.records.map(record => secretAuditFrom(record.get('a')));
          } finally { await current.close(); }
        });
      },
    },

    release: {
      requests(limit) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (r:ReleaseRequest) RETURN r ORDER BY r.createdAt DESC LIMIT toInteger($limit)',
              { limit },
            ));
            return result.records.map(record => releaseRequestFrom(record.get('r')));
          } finally { await current.close(); }
        });
      },

      request(requestId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (r:ReleaseRequest {id:$id}) RETURN r LIMIT 1',
              { id: requestId },
            ));
            return result.records.length ? releaseRequestFrom(result.records[0]!.get('r')) : null;
          } finally { await current.close(); }
        });
      },

      createRequest(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (r:ReleaseRequest {
                id:$id, action:$action, artifactId:$artifactId, revision:$revision,
                status:$status, reason:$reason, requestedByType:$requestedByType,
                requestedById:$requestedById, requestedByLabel:$requestedByLabel,
                approvalId:$approvalId, fingerprint:$fingerprint, resultJson:$resultJson, error:$error,
                createdAt:$createdAt, updatedAt:$updatedAt, decidedAt:$decidedAt,
                decidedByLabel:$decidedByLabel, consumedAt:$consumedAt
              })
              RETURN r
            `, record));
            return releaseRequestFrom(result.records[0]!.get('r'));
          } finally { await current.close(); }
        });
      },

      updateRequest(requestId, patch, expect) {
        return run(async () => {
          const current = session();
          try {
            const values: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(patch)) {
              if (value !== undefined) values[key] = value;
            }
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (r:ReleaseRequest {id:$id})
              WHERE ($expectStatus IS NULL OR r.status = $expectStatus)
                AND (NOT $expectUnconsumed OR r.consumedAt IS NULL)
              SET r += $values
              RETURN r
            `, {
              id: requestId,
              values,
              expectStatus: expect?.status ?? null,
              expectUnconsumed: expect?.consumedAt === null,
            }));
            return result.records.length ? releaseRequestFrom(result.records[0]!.get('r')) : null;
          } finally { await current.close(); }
        });
      },

      createAudit(record) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (a:ReleaseAudit {
                id:$id, actorType:$actorType, actorId:$actorId, actorLabel:$actorLabel,
                action:$action, requestId:$requestId, artifactId:$artifactId,
                status:$status, requestJson:$requestJson, resultJson:$resultJson,
                ip:$ip, userAgent:$userAgent, createdAt:$createdAt,
                riskClass:$riskClass, decision:$decision, policyReason:$policyReason,
                fingerprint:$fingerprint, revision:$revision
              })
            `, releaseAuditParams(record)));
          } finally { await current.close(); }
        });
      },

      audits(limit) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (a:ReleaseAudit) RETURN a ORDER BY a.createdAt DESC LIMIT toInteger($limit)',
              { limit },
            ));
            return result.records.map(record => releaseAuditFrom(record.get('a')));
          } finally { await current.close(); }
        });
      },
    },

    hostops: {
      requests(limit) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (r:HostRequest) RETURN r ORDER BY r.createdAt DESC LIMIT toInteger($limit)',
              { limit },
            ));
            return result.records.map(record => hostRequestFrom(record.get('r')));
          } finally { await current.close(); }
        });
      },

      request(requestId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (r:HostRequest {id:$id}) RETURN r LIMIT 1',
              { id: requestId },
            ));
            return result.records.length ? hostRequestFrom(result.records[0]!.get('r')) : null;
          } finally { await current.close(); }
        });
      },

      createRequest(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (r:HostRequest {
                id:$id, action:$action, host:$host, unit:$unit, reason:$reason,
                status:$status, requestedByType:$requestedByType, requestedById:$requestedById,
                requestedByLabel:$requestedByLabel, approvalId:$approvalId,
                unitFingerprint:$unitFingerprint, resultJson:$resultJson, error:$error,
                createdAt:$createdAt, updatedAt:$updatedAt, decidedAt:$decidedAt,
                decidedByLabel:$decidedByLabel, consumedAt:$consumedAt
              })
              RETURN r
            `, record));
            return hostRequestFrom(result.records[0]!.get('r'));
          } finally { await current.close(); }
        });
      },

      updateRequest(requestId, patch, expect) {
        return run(async () => {
          const current = session();
          try {
            const values: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(patch)) {
              if (value !== undefined) values[key] = value;
            }
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (r:HostRequest {id:$id})
              WHERE ($expectStatus IS NULL OR r.status = $expectStatus)
                AND (NOT $expectUnconsumed OR r.consumedAt IS NULL)
              SET r += $values
              RETURN r
            `, {
              id: requestId,
              values,
              expectStatus: expect?.status ?? null,
              expectUnconsumed: expect?.consumedAt === null,
            }));
            return result.records.length ? hostRequestFrom(result.records[0]!.get('r')) : null;
          } finally { await current.close(); }
        });
      },

      createAudit(record) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (a:HostAudit {
                id:$id, actorType:$actorType, actorId:$actorId, actorLabel:$actorLabel,
                action:$action, requestId:$requestId, host:$host, unit:$unit,
                status:$status, requestJson:$requestJson, resultJson:$resultJson,
                ip:$ip, userAgent:$userAgent, createdAt:$createdAt,
                riskClass:$riskClass, decision:$decision, policyReason:$policyReason,
                fingerprint:$fingerprint, revision:$revision
              })
            `, hostAuditParams(record)));
          } finally { await current.close(); }
        });
      },

      audits(limit) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (a:HostAudit) RETURN a ORDER BY a.createdAt DESC LIMIT toInteger($limit)',
              { limit },
            ));
            return result.records.map(record => hostAuditFrom(record.get('a')));
          } finally { await current.close(); }
        });
      },
    },

    browserProd: {
      requests(limit) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (r:BrowserProdRequest) RETURN r ORDER BY r.createdAt DESC LIMIT toInteger($limit)',
              { limit },
            ));
            return result.records.map(record => browserProdRequestFrom(record.get('r')));
          } finally { await current.close(); }
        });
      },

      request(requestId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (r:BrowserProdRequest {id:$id}) RETURN r LIMIT 1',
              { id: requestId },
            ));
            return result.records.length ? browserProdRequestFrom(result.records[0]!.get('r')) : null;
          } finally { await current.close(); }
        });
      },

      createRequest(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (r:BrowserProdRequest {
                id:$id, action:$action, target:$target, path:$path, viewport:$viewport,
                colorScheme:$colorScheme, reason:$reason, status:$status,
                requestedByType:$requestedByType, requestedById:$requestedById,
                requestedByLabel:$requestedByLabel, approvalId:$approvalId,
                prodRevision:$prodRevision, sessionId:$sessionId, resultJson:$resultJson,
                error:$error, createdAt:$createdAt, updatedAt:$updatedAt, decidedAt:$decidedAt,
                decidedByLabel:$decidedByLabel, consumedAt:$consumedAt
              })
              RETURN r
            `, record));
            return browserProdRequestFrom(result.records[0]!.get('r'));
          } finally { await current.close(); }
        });
      },

      updateRequest(requestId, patch, expect) {
        return run(async () => {
          const current = session();
          try {
            const values: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(patch)) {
              if (value !== undefined) values[key] = value;
            }
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (r:BrowserProdRequest {id:$id})
              WHERE ($expectStatus IS NULL OR r.status = $expectStatus)
                AND (NOT $expectUnconsumed OR r.consumedAt IS NULL)
              SET r += $values
              RETURN r
            `, {
              id: requestId,
              values,
              expectStatus: expect?.status ?? null,
              expectUnconsumed: expect?.consumedAt === null,
            }));
            return result.records.length ? browserProdRequestFrom(result.records[0]!.get('r')) : null;
          } finally { await current.close(); }
        });
      },

      createAudit(record) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (a:BrowserProdAudit {
                id:$id, actorType:$actorType, actorId:$actorId, actorLabel:$actorLabel,
                action:$action, requestId:$requestId, target:$target, status:$status,
                requestJson:$requestJson, resultJson:$resultJson, ip:$ip,
                userAgent:$userAgent, createdAt:$createdAt
              })
            `, record));
          } finally { await current.close(); }
        });
      },

      audits(limit) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (a:BrowserProdAudit) RETURN a ORDER BY a.createdAt DESC LIMIT toInteger($limit)',
              { limit },
            ));
            return result.records.map(record => browserProdAuditFrom(record.get('a')));
          } finally { await current.close(); }
        });
      },
    },

    auth: {
      users() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (u:ForgeUser) RETURN u ORDER BY u.usernameKey',
            ));
            return result.records.map(record => forgeUserFrom(record.get('u')));
          } finally { await current.close(); }
        });
      },

      user(userId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (u:ForgeUser {id:$id}) RETURN u LIMIT 1',
              { id: userId },
            ));
            return result.records.length ? forgeUserFrom(result.records[0]!.get('u')) : null;
          } finally { await current.close(); }
        });
      },

      userByUsernameKey(usernameKey) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (u:ForgeUser {usernameKey:$usernameKey}) RETURN u LIMIT 1',
              { usernameKey },
            ));
            return result.records.length ? forgeUserFrom(result.records[0]!.get('u')) : null;
          } finally { await current.close(); }
        });
      },

      createUser(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (u:ForgeUser {
                id:$id, username:$username, usernameKey:$usernameKey,
                passwordHash:$passwordHash, role:$role,
                firstName:$firstName, lastName:$lastName, email:$email,
                disabledAt:$disabledAt,
                mustChangePassword:$mustChangePassword, createdAt:$createdAt,
                updatedAt:$updatedAt, lastLoginAt:$lastLoginAt
              })
              RETURN u
            `, record));
            return forgeUserFrom(result.records[0]!.get('u'));
          } finally { await current.close(); }
        });
      },

      updateUser(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (u:ForgeUser {id:$id})
              SET u.username=$username, u.usernameKey=$usernameKey,
                  u.passwordHash=$passwordHash, u.role=$role,
                  u.firstName=$firstName, u.lastName=$lastName, u.email=$email,
                  u.disabledAt=$disabledAt, u.mustChangePassword=$mustChangePassword,
                  u.updatedAt=$updatedAt, u.lastLoginAt=$lastLoginAt
              RETURN u
            `, record));
            return result.records.length ? forgeUserFrom(result.records[0]!.get('u')) : null;
          } finally { await current.close(); }
        });
      },

      session(sessionId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (s:ForgeSession {id:$id}) RETURN s LIMIT 1',
              { id: sessionId },
            ));
            return result.records.length ? forgeSessionFrom(result.records[0]!.get('s')) : null;
          } finally { await current.close(); }
        });
      },

      sessionByTokenHash(hash) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (s:ForgeSession {tokenHash:$tokenHash}) RETURN s LIMIT 1',
              { tokenHash: hash },
            ));
            return result.records.length ? forgeSessionFrom(result.records[0]!.get('s')) : null;
          } finally { await current.close(); }
        });
      },

      createSession(record) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (s:ForgeSession {
                id:$id, userId:$userId, tokenHash:$tokenHash, createdAt:$createdAt,
                lastSeenAt:$lastSeenAt, expiresAt:$expiresAt, ip:$ip, userAgent:$userAgent
              })
              RETURN s
            `, record));
            return forgeSessionFrom(result.records[0]!.get('s'));
          } finally { await current.close(); }
        });
      },

      updateSession(sessionId, patch) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (s:ForgeSession {id:$id})
              SET s.lastSeenAt = coalesce($lastSeenAt, s.lastSeenAt),
                  s.expiresAt = coalesce($expiresAt, s.expiresAt),
                  s.revokedAt = coalesce($revokedAt, s.revokedAt)
              RETURN s
            `, {
              id: sessionId,
              lastSeenAt: patch.lastSeenAt ?? null,
              expiresAt: patch.expiresAt ?? null,
              revokedAt: patch.revokedAt ?? null,
            }));
            return result.records.length ? forgeSessionFrom(result.records[0]!.get('s')) : null;
          } finally { await current.close(); }
        });
      },

      deleteSession(sessionId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(
              'MATCH (s:ForgeSession {id:$id}) WITH s DETACH DELETE s RETURN count(*) AS deleted',
              { id: sessionId },
            ));
            return Number(result.records[0]?.get('deleted') ?? 0) > 0;
          } finally { await current.close(); }
        });
      },

      deleteUserSessions(userId) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(
              'MATCH (s:ForgeSession {userId:$userId}) DETACH DELETE s',
              { userId },
            ));
          } finally { await current.close(); }
        });
      },

      sessionsFor(userId) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (s:ForgeSession {userId:$userId}) WHERE s.revokedAt IS NULL RETURN s ORDER BY s.createdAt DESC',
              { userId },
            ));
            return result.records.map(record => forgeSessionFrom(record.get('s')));
          } finally { await current.close(); }
        });
      },

      audit(record) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (a:ForgeAuthAudit {
                id:$id, actorUserId:$actorUserId, actorLabel:$actorLabel,
                action:$action, targetUserId:$targetUserId, ip:$ip,
                userAgent:$userAgent, createdAt:$createdAt, detail:$detail
              })
            `, record));
          } finally { await current.close(); }
        });
      },

      audits(limit) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (a:ForgeAuthAudit) RETURN a ORDER BY a.createdAt DESC LIMIT toInteger($limit)',
              { limit },
            ));
            return result.records.map(record => forgeAuthAuditFrom(record.get('a')));
          } finally { await current.close(); }
        });
      },
    },

    vault: {
      config() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (c:VaultConfig {id:$id}) RETURN c LIMIT 1',
              { id: 'default' },
            ));
            return result.records.length ? vaultConfigFrom(result.records[0]!.get('c')) : null;
          } finally { await current.close(); }
        });
      },

      saveConfig(config) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (c:VaultConfig {
                id:$id, salt:$salt, verifier:$verifier, kdf:$kdf,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
            `, { id: 'default', ...config }));
          } finally { await current.close(); }
        });
      },

      entries() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (e:VaultEntry) RETURN e ORDER BY e.createdAt, e.id',
            ));
            return result.records.map(record => vaultEntryFrom(record.get('e')));
          } finally { await current.close(); }
        });
      },

      entry(id) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (e:VaultEntry {id:$id}) RETURN e LIMIT 1',
              { id },
            ));
            return result.records.length ? vaultEntryFrom(result.records[0]!.get('e')) : null;
          } finally { await current.close(); }
        });
      },

      createEntry(entry) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(tx => tx.run(`
              CREATE (e:VaultEntry {
                id:$id, secret:$secret,
                createdAt:$createdAt, updatedAt:$updatedAt
              })
            `, entry));
          } finally { await current.close(); }
        });
      },

      updateEntry(id, update) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (e:VaultEntry {id:$id})
              SET e.secret=$secret, e.updatedAt=$updatedAt
              RETURN e
            `, { id, ...update }));
            return result.records.length ? vaultEntryFrom(result.records[0]!.get('e')) : null;
          } finally { await current.close(); }
        });
      },

      deleteEntry(id) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(
              'MATCH (e:VaultEntry {id:$id}) WITH e DETACH DELETE e RETURN count(*) AS deleted',
              { id },
            ));
            return Number(result.records[0]?.get('deleted') ?? 0) > 0;
          } finally { await current.close(); }
        });
      },

      replaceSecrets(entries, config) {
        return run(async () => {
          const current = session();
          try {
            await current.executeWrite(async tx => {
              await tx.run(`
                MATCH (c:VaultConfig {id:$id})
                SET c.salt=$salt, c.verifier=$verifier, c.kdf=$kdf, c.updatedAt=$updatedAt
              `, { id: 'default', ...config });
              if (entries.length) {
                await tx.run(`
                  UNWIND $entries AS row
                  MATCH (e:VaultEntry {id: row.id})
                  SET e.secret=row.secret, e.updatedAt=row.updatedAt
                `, { entries });
              }
            });
          } finally { await current.close(); }
        });
      },
    },

    calendar: {
      events() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (e:CalendarEvent) RETURN e ORDER BY e.date, e.startTime, e.createdAt',
            ));
            return result.records.map(record => calendarEventFrom(record.get('e')));
          } finally { await current.close(); }
        });
      },
      createEvent(input) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (e:CalendarEvent {
                id:$id, title:$title, description:$description, date:$date,
                startTime:$startTime, endTime:$endTime, allDay:$allDay,
                createdAt:$now, updatedAt:$now
              })
              RETURN e
            `, { id: randomUUID(), now, ...input }));
            return calendarEventFrom(result.records[0]!.get('e'));
          } finally { await current.close(); }
        });
      },
      updateEvent(id, input) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (e:CalendarEvent {id:$id})
              SET e.title = coalesce($title, e.title),
                  e.description = coalesce($description, e.description),
                  e.date = coalesce($date, e.date),
                  e.startTime = coalesce($startTime, e.startTime),
                  e.endTime = coalesce($endTime, e.endTime),
                  e.allDay = coalesce($allDay, e.allDay),
                  e.updatedAt = $now
              RETURN e
            `, {
              id,
              now: new Date().toISOString(),
              title: input.title ?? null,
              description: input.description ?? null,
              date: input.date ?? null,
              startTime: input.startTime ?? null,
              endTime: input.endTime ?? null,
              allDay: input.allDay ?? null,
            }));
            if (!result.records.length) throw new HttpError(404, 'Event not found.');
            return calendarEventFrom(result.records[0]!.get('e'));
          } finally { await current.close(); }
        });
      },
      deleteEvent(id) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(
              'MATCH (e:CalendarEvent {id:$id}) WITH e DETACH DELETE e RETURN count(*) AS deleted',
              { id },
            ));
            if (!(Number(result.records[0]?.get('deleted') ?? 0) > 0)) throw new HttpError(404, 'Event not found.');
          } finally { await current.close(); }
        });
      },
      todos() {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeRead(tx => tx.run(
              'MATCH (t:CalendarTodo) RETURN t ORDER BY t.position, t.createdAt',
            ));
            return result.records.map(record => calendarTodoFrom(record.get('t')));
          } finally { await current.close(); }
        });
      },
      createTodo(input) {
        return run(async () => {
          const current = session();
          try {
            const now = new Date().toISOString();
            const result = await current.executeWrite(tx => tx.run(`
              CREATE (t:CalendarTodo {
                id:$id, text:$text, done:$done, position:$position,
                createdAt:$now, updatedAt:$now
              })
              RETURN t
            `, { id: randomUUID(), now, ...input }));
            return calendarTodoFrom(result.records[0]!.get('t'));
          } finally { await current.close(); }
        });
      },
      updateTodo(id, input) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(`
              MATCH (t:CalendarTodo {id:$id})
              SET t.text = coalesce($text, t.text),
                  t.done = coalesce($done, t.done),
                  t.position = coalesce($position, t.position),
                  t.updatedAt = $now
              RETURN t
            `, {
              id,
              now: new Date().toISOString(),
              text: input.text ?? null,
              done: input.done ?? null,
              position: input.position ?? null,
            }));
            if (!result.records.length) throw new HttpError(404, 'To-do not found.');
            return calendarTodoFrom(result.records[0]!.get('t'));
          } finally { await current.close(); }
        });
      },
      deleteTodo(id) {
        return run(async () => {
          const current = session();
          try {
            const result = await current.executeWrite(tx => tx.run(
              'MATCH (t:CalendarTodo {id:$id}) WITH t DETACH DELETE t RETURN count(*) AS deleted',
              { id },
            ));
            if (!(Number(result.records[0]?.get('deleted') ?? 0) > 0)) throw new HttpError(404, 'To-do not found.');
          } finally { await current.close(); }
        });
      },
    },

    close() {
      return driver.close();
    },
  };
}

export async function openConfiguredBacklogStore(env: NodeJS.ProcessEnv = process.env): Promise<Neo4jBacklogStore | undefined> {
  const mode = env.BACKLOG_STORE;
  if (mode !== undefined && mode !== 'sqlite' && mode !== 'neo4j') {
    throw new Error('BACKLOG_STORE must be sqlite or neo4j.');
  }
  const useNeo4j = mode === 'neo4j' || (mode === undefined && Boolean(env.NEO4J_URI));
  if (!useNeo4j) return undefined;
  const uri = env.NEO4J_URI;
  if (!uri) throw new Error('NEO4J_URI is required when BACKLOG_STORE=neo4j.');
  const password = env.NEO4J_PASSWORD;
  if (!password) throw new Error('NEO4J_PASSWORD is required when using the Neo4j backlog store.');
  const writeMode = env.BACKLOG_WRITE_MODE ?? 'direct';
  if (writeMode !== 'direct' && writeMode !== 'events') {
    throw new Error('BACKLOG_WRITE_MODE must be direct or events.');
  }
  const rawTimeout = env.BACKLOG_WRITE_TIMEOUT_MS;
  const writeTimeoutMs = rawTimeout === undefined ? 2000 : Number(rawTimeout);
  if (!Number.isInteger(writeTimeoutMs) || writeTimeoutMs < 100 || writeTimeoutMs > 30000) {
    throw new Error('BACKLOG_WRITE_TIMEOUT_MS must be an integer between 100 and 30000.');
  }
  const config: Neo4jConfig = {
    uri,
    user: env.NEO4J_USER || 'neo4j',
    password,
    database: env.NEO4J_DATABASE || 'neo4j',
    environment: resolveBacklogEnvironment(env.ENVIRONMENT),
    writeMode,
    writeTimeoutMs,
  };
  const store = openNeo4jBacklogStore(config);
  try {
    await store.ready();
  } catch (error) {
    await store.close();
    throw new Error(`Unable to initialize the Neo4j backlog store: ${(error as Error).message}`);
  }
  if (writeMode === 'events') {
    const { createEventsBacklogStore } = await import('./neo4j-events-store.ts');
    return createEventsBacklogStore(store, config);
  }
  return store;
}
