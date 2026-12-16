import type { Project, Tag, Task } from './store.ts';
import type { GitHubAuthPersistence } from './github-auth-store.ts';
import type { GraphMonitorResult } from './graph-monitor.ts';
import type { AuthPersistence } from './auth-store.ts';
import type { SecretsPersistence } from './secrets-store.ts';
import type { ReleasePersistence } from './release-store.ts';
import type { HostPersistence } from './hostops-store.ts';
import type { BrowserProdPersistence } from './browser-prod-store.ts';
import type { VaultPersistence } from './vault-store.ts';
import type { CalendarStore } from './calendar-store.ts';
import type { SessionLedgerStore } from './session-ledger.ts';
import type { TagInput, TaskInput } from './validation.ts';

export interface Codespace {
  id: string;
  name: string;
  description: string;
  containerName: string;
  workspaceVolume: string;
  codeVolume: string;
  opencodeVolume: string;
  port: number;
  folder: string;
  repoFullName: string | null;
  repoUrl: string | null;
  repoBranch: string | null;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
}

export interface CodespaceCreate {
  id: string;
  name: string;
  description: string;
  containerName: string;
  workspaceVolume: string;
  codeVolume: string;
  opencodeVolume: string;
  port: number;
  folder: string;
  repoFullName: string | null;
  repoUrl: string | null;
  repoBranch: string | null;
}

export interface CodespacePatch {
  name?: string;
  description?: string;
  port?: number;
  folder?: string;
  lastOpenedAt?: string;
}

export interface CodespaceStore {
  list(): Promise<Codespace[]>;
  get(id: string): Promise<Codespace>;
  create(input: CodespaceCreate): Promise<Codespace>;
  update(id: string, patch: CodespacePatch): Promise<Codespace>;
  remove(id: string): Promise<void>;
}

export interface SchemaApplyFailure {
  statement: string;
  message: string;
}

export interface SchemaApplyResult {
  applied: number;
  failure?: SchemaApplyFailure;
}

export interface AgentWorkspaceRepo {
  fullName: string;
  branch: string;
  folder: string;
}

export interface AgentWorkspace {
  id: string;
  name: string;
  description: string;
  containerName: string;
  folder: string;
  repoFullName: string | null;
  repoBranch: string | null;
  repos: AgentWorkspaceRepo[];
  harnessRepoFullName: string | null;
  harnessRepoBranch: string | null;
  taskId: string | null;
  taskSlug: string | null;
  opencodePort: number;
  previewPort: number;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
}

export interface AgentWorkspaceCreate {
  id: string;
  name: string;
  description: string;
  containerName: string;
  folder: string;
  repoFullName: string | null;
  repoBranch: string | null;
  repos?: AgentWorkspaceRepo[];
  harnessRepoFullName?: string | null;
  harnessRepoBranch?: string | null;
  taskId?: string | null;
  taskSlug?: string | null;
  opencodePort: number;
  previewPort: number;
}

export interface AgentWorkspacePatch {
  name?: string;
  description?: string;
  folder?: string;
  repos?: AgentWorkspaceRepo[];
  harnessRepoFullName?: string | null;
  harnessRepoBranch?: string | null;
  taskId?: string | null;
  taskSlug?: string | null;
  opencodePort?: number;
  previewPort?: number;
  lastOpenedAt?: string;
}

export interface AgentWorkspaceStore {
  list(): Promise<AgentWorkspace[]>;
  get(id: string): Promise<AgentWorkspace>;
  create(input: AgentWorkspaceCreate): Promise<AgentWorkspace>;
  update(id: string, patch: AgentWorkspacePatch): Promise<AgentWorkspace>;
  remove(id: string): Promise<void>;
}

export interface AgentSession {
  id: string;
  workspaceId: string;
  title: string;
  status: string;
  model: string | null;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSessionInput {
  id: string;
  workspaceId: string;
  title?: string;
}

export interface AgentSessionStore {
  list(workspaceId: string): Promise<AgentSession[]>;
  upsert(input: AgentSessionInput): Promise<AgentSession>;
  rename(workspaceId: string, id: string, title: string): Promise<AgentSession>;
  prompted(workspaceId: string, id: string, model: string | null): Promise<AgentSession>;
  remove(workspaceId: string, id: string): Promise<void>;
}

export interface BacklogStore {
  projects(): Project[] | Promise<Project[]>;
  tags(): Tag[] | Promise<Tag[]>;
  tasks(): Task[] | Promise<Task[]>;
  createProject(name: string): Project | Promise<Project>;
  updateProject(id: string, name: string): Project | Promise<Project>;
  deleteProject(id: string): void | Promise<void>;
  createTag(input: TagInput): Tag | Promise<Tag>;
  updateTag(id: string, input: Partial<TagInput>): Tag | Promise<Tag>;
  deleteTag(id: string): void | Promise<void>;
  createTask(input: Partial<TaskInput>): Task | Promise<Task>;
  updateTask(id: string, input: Partial<TaskInput>): Task | Promise<Task>;
  deleteTask(id: string): void | Promise<void>;
  codespaces?: CodespaceStore;
  agentWorkspaces?: AgentWorkspaceStore;
  agentSessions?: AgentSessionStore;
  ledger?: SessionLedgerStore;
  githubAuth?: GitHubAuthPersistence;
  secrets?: SecretsPersistence;
  release?: ReleasePersistence;
  hostops?: HostPersistence;
  browserProd?: BrowserProdPersistence;
  vault?: VaultPersistence;
  auth?: AuthPersistence;
  calendar?: CalendarStore;
  ping?(): Promise<boolean>;
  monitor?(database?: string): Promise<GraphMonitorResult>;
  applySchema?(statements: string[]): Promise<SchemaApplyResult>;
  close(): void | Promise<void>;
}
