export type ConfigMode = 'primary' | 'subagent';
export type ConfigDecision = 'allow' | 'deny' | 'ask';
export type McpServerType = 'remote' | 'local';

export interface ConfigTimestamps {
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface AgentPermission extends ConfigTimestamps {
  id: string;
  agentFileId: string;
  tool: string;
  pattern?: string;
  decision: ConfigDecision;
  order: number;
}

export interface ConfigSkillLink {
  skillKey: string;
  order: number;
}

export interface AgentBundle extends ConfigTimestamps {
  id: string;
  name: string;
  nameKey: string;
  description: string;
  mode: ConfigMode;
  body: string;
  builtin: boolean;
  modelKey: string | null;
  permissions: AgentPermission[];
  skillLinks: ConfigSkillLink[];
}

export interface SkillResource extends ConfigTimestamps {
  id: string;
  skillFileId: string;
  path: string;
  content: string;
}

export interface SkillBundle extends ConfigTimestamps {
  id: string;
  name: string;
  nameKey: string;
  description: string;
  body: string;
  resources: SkillResource[];
}

export interface WorkflowFile extends ConfigTimestamps {
  id: string;
  nameKey: string;
  title: string;
  body: string;
}

export interface InstructionFile extends ConfigTimestamps {
  id: string;
  nameKey: string;
  body: string;
}

export interface Model extends ConfigTimestamps {
  id: string;
  modelKey: string;
  provider: string;
  modelId: string;
  displayName: string;
}

export interface Provider extends ConfigTimestamps {
  id: string;
  name: string;
  displayName: string;
}

export interface McpHeader extends ConfigTimestamps {
  id: string;
  mcpServerId: string;
  name: string;
  valueTemplate: string;
  order: number;
}

export interface McpServerBundle extends ConfigTimestamps {
  id: string;
  nameKey: string;
  name: string;
  type: McpServerType;
  url?: string;
  command?: string[];
  oauth: boolean;
  headers: McpHeader[];
}

export interface ConfigPermission extends ConfigTimestamps {
  id: string;
  configId: string;
  tool: string;
  pattern?: string;
  decision: ConfigDecision;
  order: number;
}

export interface ConfigSettings extends ConfigTimestamps {
  id: string;
  share: string;
  compactionAuto: boolean;
  compactionPrune: boolean;
  compactionTailTurns: number;
  compactionPreserveRecentTokens: number;
  compactionReserved: number;
  toolOutputMaxLines: number;
  toolOutputMaxBytes: number;
  plugins: string[];
  permissions: ConfigPermission[];
  defaultAgentKey: string | null;
  defaultModelKey: string | null;
  enabledProviders: string[];
  disabledProviders: string[];
}

export interface ConfigBundle {
  settings: ConfigSettings;
  agents: AgentBundle[];
  skills: SkillBundle[];
  workflows: WorkflowFile[];
  instructions: InstructionFile[];
  models: Model[];
  providers: Provider[];
  mcpServers: McpServerBundle[];
}

export interface ConfigCounts {
  agents: number;
  builtinAgents: number;
  agentPermissions: number;
  skillLinks: number;
  skills: number;
  skillResources: number;
  workflows: number;
  instructions: number;
  models: number;
  providers: number;
  mcpServers: number;
  mcpHeaders: number;
  configPermissions: number;
  softDeleted: number;
}

export interface ConfigFile {
  path: string;
  content: string;
  hash: string;
}

export interface ProviderCatalogModel {
  id?: string;
  modelID: string;
  name: string;
  providerID: string;
  limit?: { context?: number; output?: number };
}

export interface ProviderCatalogEntry {
  id: string;
  name: string;
  models: Record<string, ProviderCatalogModel>;
}

export class HarnessApiError extends Error {
  constructor(message: string, public readonly status: number) { super(message); }
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the local server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new HarnessApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export const harnessApi = {
  getConfig: () => request<ConfigBundle>('/config'),
  saveConfig: (bundle: ConfigBundle, options: { replace?: boolean } = {}) =>
    request<{ config: ConfigBundle; counts: ConfigCounts }>(`/config${options.replace ? '?replace=true' : ''}`, 'PUT', bundle),
  assembled: () => request<{ files: ConfigFile[] }>('/config/assembled'),
  providerModels: () => request<{ providers: ProviderCatalogEntry[] }>('/config/provider-models'),
};
