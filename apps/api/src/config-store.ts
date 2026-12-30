export type ConfigMode = 'primary' | 'subagent';
export type ConfigDecision = 'allow' | 'deny' | 'ask';
export type McpServerType = 'remote' | 'local';

export interface CreatedUpdated {
  createdAt: string;
  updatedAt: string;
}

export interface SoftDeleteFields {
  deletedAt?: string;
}

export interface AgentFile extends CreatedUpdated, SoftDeleteFields {
  id: string;
  name: string;
  nameKey: string;
  description: string;
  mode: ConfigMode;
  body: string;
  builtin: boolean;
}

export interface AgentPermission extends CreatedUpdated, SoftDeleteFields {
  id: string;
  agentFileId: string;
  tool: string;
  pattern?: string;
  decision: ConfigDecision;
  order: number;
}

export interface SkillFile extends CreatedUpdated, SoftDeleteFields {
  id: string;
  name: string;
  nameKey: string;
  description: string;
  body: string;
}

export interface SkillResource extends CreatedUpdated, SoftDeleteFields {
  id: string;
  skillFileId: string;
  path: string;
  content: string;
}

export interface Model extends CreatedUpdated, SoftDeleteFields {
  id: string;
  modelKey: string;
  provider: string;
  modelId: string;
  displayName: string;
}

export interface Provider extends CreatedUpdated, SoftDeleteFields {
  id: string;
  name: string;
  displayName: string;
}

export interface OpenCodeConfig extends CreatedUpdated {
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
}

export interface McpServer extends CreatedUpdated, SoftDeleteFields {
  id: string;
  nameKey: string;
  name: string;
  type: McpServerType;
  url?: string;
  command?: string[];
  oauth: boolean;
}

export interface McpHeader extends CreatedUpdated, SoftDeleteFields {
  id: string;
  mcpServerId: string;
  name: string;
  valueTemplate: string;
  order: number;
}

export interface WorkflowFile extends CreatedUpdated, SoftDeleteFields {
  id: string;
  nameKey: string;
  title: string;
  body: string;
}

export interface InstructionFile extends CreatedUpdated, SoftDeleteFields {
  id: string;
  nameKey: string;
  body: string;
}

export interface ConfigPermission extends CreatedUpdated, SoftDeleteFields {
  id: string;
  configId: string;
  tool: string;
  pattern?: string;
  decision: ConfigDecision;
  order: number;
}

export interface ConfigSkillLink {
  skillKey: string;
  order: number;
}

export interface AgentBundle extends AgentFile {
  permissions: AgentPermission[];
  skillLinks: ConfigSkillLink[];
  modelKey: string | null;
}

export interface SkillBundle extends SkillFile {
  resources: SkillResource[];
}

export interface McpServerBundle extends McpServer {
  headers: McpHeader[];
}

export interface ConfigSettings extends OpenCodeConfig {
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

export interface ConfigWriteResult {
  counts: ConfigCounts;
}

export interface ConfigFile {
  path: string;
  content: string;
  hash: string;
}

export interface ConfigWriteOptions {
  replace?: boolean;
}

export interface ConfigPersistence {
  read(): Promise<ConfigBundle | null>;
  write(bundle: ConfigBundle, options?: ConfigWriteOptions): Promise<ConfigWriteResult>;
}

export function countBundle(bundle: ConfigBundle): Omit<ConfigCounts, 'softDeleted'> {
  const builtinAgents = bundle.agents.filter(agent => agent.builtin).length;
  return {
    agents: bundle.agents.length - builtinAgents,
    builtinAgents,
    agentPermissions: bundle.agents.reduce((total, agent) => total + agent.permissions.length, 0),
    skillLinks: bundle.agents.reduce((total, agent) => total + agent.skillLinks.length, 0),
    skills: bundle.skills.length,
    skillResources: bundle.skills.reduce((total, skill) => total + skill.resources.length, 0),
    workflows: bundle.workflows.length,
    instructions: bundle.instructions.length,
    models: bundle.models.length,
    providers: bundle.providers.length,
    mcpServers: bundle.mcpServers.length,
    mcpHeaders: bundle.mcpServers.reduce((total, server) => total + server.headers.length, 0),
    configPermissions: bundle.settings.permissions.length,
  };
}
