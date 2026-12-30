import { randomUUID } from 'node:crypto';
import type {
  AgentBundle,
  AgentFile,
  AgentPermission,
  ConfigBundle,
  ConfigPersistence,
  ConfigPermission,
  ConfigSettings,
  ConfigSkillLink,
  ConfigWriteOptions,
  ConfigWriteResult,
  InstructionFile,
  McpHeader,
  McpServer,
  McpServerBundle,
  Model,
  OpenCodeConfig,
  Provider,
  SkillBundle,
  SkillFile,
  SkillResource,
  WorkflowFile,
} from '../src/config-store.ts';
import { countBundle } from '../src/config-store.ts';

interface BaseRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

function active<T extends BaseRecord>(records: T[]): T[] {
  return records.filter(record => record.deletedAt === undefined);
}

function reconcile<T extends BaseRecord, I>(
  existing: T[],
  incoming: I[],
  keyOfRecord: (record: T) => string,
  keyOfIncoming: (item: I) => string,
  build: (prior: T | undefined, id: string, createdAt: string, updatedAt: string, item: I) => T,
  tombstone: (record: T) => T,
  replace: boolean,
  timestamp: string,
  newId: () => string,
): { records: T[]; removed: number } {
  const result = existing.map(record => ({ ...record }));
  const byKey = new Map(active(result).map(record => [keyOfRecord(record), record]));
  const keptIds = new Set<string>();
  for (const item of incoming) {
    const prior = byKey.get(keyOfIncoming(item));
    const id = prior?.id ?? newId();
    const record = build(prior, id, prior?.createdAt ?? timestamp, timestamp, item);
    keptIds.add(id);
    const index = result.findIndex(entry => entry.id === id);
    if (index >= 0) result[index] = record;
    else result.push(record);
  }
  let removed = 0;
  if (replace) {
    for (let index = 0; index < result.length; index += 1) {
      const record = result[index]!;
      if (record.deletedAt !== undefined || keptIds.has(record.id)) continue;
      const tombstoned = { ...tombstone(record), deletedAt: timestamp, updatedAt: timestamp };
      result[index] = tombstoned;
      removed += 1;
    }
  }
  return { records: result, removed };
}

function softDeleteWhere<T extends BaseRecord>(records: T[], predicate: (record: T) => boolean, timestamp: string): { records: T[]; removed: number } {
  let removed = 0;
  const next = records.map(record => {
    if (record.deletedAt !== undefined || !predicate(record)) return record;
    removed += 1;
    return { ...record, deletedAt: timestamp, updatedAt: timestamp };
  });
  return { records: next, removed };
}

export class MemoryConfigPersistence implements ConfigPersistence {
  agents: AgentFile[] = [];
  agentPermissions: AgentPermission[] = [];
  skills: SkillFile[] = [];
  skillResources: SkillResource[] = [];
  models: Model[] = [];
  providers: Provider[] = [];
  workflows: WorkflowFile[] = [];
  instructions: InstructionFile[] = [];
  config: OpenCodeConfig | null = null;
  configPermissions: ConfigPermission[] = [];
  mcpServers: McpServer[] = [];
  mcpHeaders: McpHeader[] = [];
  agentSkillLinks = new Map<string, ConfigSkillLink[]>();
  agentModels = new Map<string, string | null>();
  defaultAgentKey: string | null = null;
  defaultModelKey: string | null = null;
  enabledProviders: string[] = [];
  disabledProviders: string[] = [];
  private now: () => string;
  private newId: () => string;

  constructor(options: { now?: () => string; newId?: () => string } = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? randomUUID;
  }

  async read(): Promise<ConfigBundle | null> {
    if (!this.config) return null;
    const activeAgents = active(this.agents).map(record => ({ ...record }));
    const activeSkills = active(this.skills).map(record => ({ ...record }));
    const activeModels = active(this.models).map(record => ({ ...record }));
    const activeProviders = active(this.providers).map(record => ({ ...record }));
    const activeServers = active(this.mcpServers).map(record => ({ ...record }));
    const agentBundles: AgentBundle[] = activeAgents.map(agent => ({
      ...agent,
      permissions: active(this.agentPermissions)
        .filter(permission => permission.agentFileId === agent.id)
        .sort((a, b) => a.order - b.order)
        .map(permission => ({ ...permission })),
      skillLinks: (this.agentSkillLinks.get(agent.id) ?? []).map(link => ({ ...link })).sort((a, b) => a.order - b.order),
      modelKey: this.agentModels.get(agent.id) ?? null,
    }));
    const skillBundles: SkillBundle[] = activeSkills.map(skill => ({
      ...skill,
      resources: active(this.skillResources)
        .filter(resource => resource.skillFileId === skill.id)
        .sort((a, b) => a.path.localeCompare(b.path))
        .map(resource => ({ ...resource })),
    }));
    const serverBundles: McpServerBundle[] = activeServers.map(server => ({
      ...server,
      headers: active(this.mcpHeaders)
        .filter(header => header.mcpServerId === server.id)
        .sort((a, b) => a.order - b.order)
        .map(header => ({ ...header })),
    }));
    const settings: ConfigSettings = {
      ...this.config,
      plugins: [...this.config.plugins],
      permissions: active(this.configPermissions)
        .sort((a, b) => a.order - b.order)
        .map(permission => ({ ...permission })),
      defaultAgentKey: this.defaultAgentKey,
      defaultModelKey: this.defaultModelKey,
      enabledProviders: [...this.enabledProviders],
      disabledProviders: [...this.disabledProviders],
    };
    return {
      settings,
      agents: agentBundles.sort((a, b) => a.nameKey.localeCompare(b.nameKey)),
      skills: skillBundles.sort((a, b) => a.nameKey.localeCompare(b.nameKey)),
      workflows: active(this.workflows).map(record => ({ ...record })).sort((a, b) => a.nameKey.localeCompare(b.nameKey)),
      instructions: active(this.instructions).map(record => ({ ...record })).sort((a, b) => a.nameKey.localeCompare(b.nameKey)),
      models: activeModels.sort((a, b) => a.modelKey.localeCompare(b.modelKey)),
      providers: activeProviders.sort((a, b) => a.name.localeCompare(b.name)),
      mcpServers: serverBundles.sort((a, b) => a.nameKey.localeCompare(b.nameKey)),
    };
  }

  async write(bundle: ConfigBundle, options: ConfigWriteOptions = {}): Promise<ConfigWriteResult> {
    const replace = options.replace === true;
    const timestamp = this.now();
    let softDeleted = 0;

    const providerResult = reconcile<Provider, Provider>(
      this.providers,
      bundle.providers,
      record => record.name,
      item => item.name,
      (prior, id, createdAt, updatedAt, item) => ({
        id,
        name: item.name,
        displayName: item.displayName,
        createdAt,
        updatedAt,
      }),
      record => ({ ...record, name: `deleted:${record.id}` }),
      replace,
      timestamp,
      this.newId,
    );
    this.providers = providerResult.records;
    softDeleted += providerResult.removed;

    const modelResult = reconcile<Model, Model>(
      this.models,
      bundle.models,
      record => record.modelKey,
      item => item.modelKey,
      (prior, id, createdAt, updatedAt, item) => ({ ...item, id, createdAt, updatedAt }),
      record => ({ ...record, modelKey: `deleted:${record.id}` }),
      replace,
      timestamp,
      this.newId,
    );
    this.models = modelResult.records;
    softDeleted += modelResult.removed;

    const skillResult = reconcile<SkillFile, SkillBundle>(
      this.skills,
      bundle.skills,
      record => record.nameKey,
      item => item.nameKey,
      (prior, id, createdAt, updatedAt, item) => ({
        id,
        name: item.name,
        nameKey: item.nameKey,
        description: item.description,
        body: item.body,
        createdAt,
        updatedAt,
      }),
      record => ({ ...record, nameKey: `deleted:${record.id}` }),
      replace,
      timestamp,
      this.newId,
    );
    this.skills = skillResult.records;
    softDeleted += skillResult.removed;
    const skillIdByKey = new Map(active(this.skills).map(record => [record.nameKey, record.id]));
    for (const skill of bundle.skills) {
      const skillId = skillIdByKey.get(skill.nameKey);
      if (!skillId) continue;
      const existingResources = this.skillResources.filter(resource => resource.skillFileId === skillId);
      const reconciled = reconcile<SkillResource, SkillResource>(
        existingResources,
        skill.resources,
        record => record.path,
        item => item.path,
        (prior, id, createdAt, updatedAt, item) => ({
          id,
          skillFileId: skillId,
          path: item.path,
          content: item.content,
          createdAt,
          updatedAt,
        }),
        record => ({ ...record }),
        true,
        timestamp,
        this.newId,
      );
      this.skillResources = [
        ...this.skillResources.filter(resource => resource.skillFileId !== skillId),
        ...reconciled.records,
      ];
      softDeleted += reconciled.removed;
    }
    if (replace) {
      const deletedSkillIds = new Set(this.skills.filter(skill => skill.deletedAt !== undefined).map(skill => skill.id));
      const cascade = softDeleteWhere(this.skillResources, resource => deletedSkillIds.has(resource.skillFileId), timestamp);
      this.skillResources = cascade.records;
      softDeleted += cascade.removed;
    }

    const agentResult = reconcile<AgentFile, AgentBundle>(
      this.agents,
      bundle.agents,
      record => record.nameKey,
      item => item.nameKey,
      (prior, id, createdAt, updatedAt, item) => ({
        id,
        name: item.name,
        nameKey: item.nameKey,
        description: item.description,
        mode: item.mode,
        body: item.body,
        builtin: item.builtin,
        createdAt,
        updatedAt,
      }),
      record => ({ ...record, nameKey: `deleted:${record.id}` }),
      replace,
      timestamp,
      this.newId,
    );
    this.agents = agentResult.records;
    softDeleted += agentResult.removed;
    const agentIdByKey = new Map(active(this.agents).map(record => [record.nameKey, record.id]));
    for (const agent of bundle.agents) {
      const agentId = agentIdByKey.get(agent.nameKey);
      if (!agentId) continue;
      const existingPermissions = this.agentPermissions.filter(permission => permission.agentFileId === agentId);
      const reconciled = reconcile<AgentPermission, AgentPermission>(
        existingPermissions,
        agent.permissions,
        record => `${record.tool}\u0000${record.pattern ?? ''}`,
        item => `${item.tool}\u0000${item.pattern ?? ''}`,
        (prior, id, createdAt, updatedAt, item) => ({
          id,
          agentFileId: agentId,
          tool: item.tool,
          ...(item.pattern === undefined ? {} : { pattern: item.pattern }),
          decision: item.decision,
          order: item.order,
          createdAt,
          updatedAt,
        }),
        record => ({ ...record }),
        true,
        timestamp,
        this.newId,
      );
      this.agentPermissions = [
        ...this.agentPermissions.filter(permission => permission.agentFileId !== agentId),
        ...reconciled.records,
      ];
      softDeleted += reconciled.removed;
      this.agentSkillLinks.set(agentId, agent.skillLinks.map(link => ({ ...link })).sort((a, b) => a.order - b.order));
      this.agentModels.set(agentId, agent.modelKey);
    }
    if (replace) {
      const deletedAgentIds = new Set(this.agents.filter(agent => agent.deletedAt !== undefined).map(agent => agent.id));
      const cascade = softDeleteWhere(this.agentPermissions, permission => deletedAgentIds.has(permission.agentFileId), timestamp);
      this.agentPermissions = cascade.records;
      softDeleted += cascade.removed;
    }

    const workflowResult = reconcile<WorkflowFile, WorkflowFile>(
      this.workflows,
      bundle.workflows,
      record => record.nameKey,
      item => item.nameKey,
      (prior, id, createdAt, updatedAt, item) => ({
        id,
        nameKey: item.nameKey,
        title: item.title,
        body: item.body,
        createdAt,
        updatedAt,
      }),
      record => ({ ...record, nameKey: `deleted:${record.id}` }),
      replace,
      timestamp,
      this.newId,
    );
    this.workflows = workflowResult.records;
    softDeleted += workflowResult.removed;

    const instructionResult = reconcile<InstructionFile, InstructionFile>(
      this.instructions,
      bundle.instructions,
      record => record.nameKey,
      item => item.nameKey,
      (prior, id, createdAt, updatedAt, item) => ({
        id,
        nameKey: item.nameKey,
        body: item.body,
        createdAt,
        updatedAt,
      }),
      record => ({ ...record, nameKey: `deleted:${record.id}` }),
      replace,
      timestamp,
      this.newId,
    );
    this.instructions = instructionResult.records;
    softDeleted += instructionResult.removed;

    const serverResult = reconcile<McpServer, McpServerBundle>(
      this.mcpServers,
      bundle.mcpServers,
      record => record.nameKey,
      item => item.nameKey,
      (prior, id, createdAt, updatedAt, item) => ({
        id,
        nameKey: item.nameKey,
        name: item.name,
        type: item.type,
        ...(item.url === undefined ? {} : { url: item.url }),
        ...(item.command === undefined ? {} : { command: [...item.command] }),
        oauth: item.oauth,
        createdAt,
        updatedAt,
      }),
      record => ({ ...record, nameKey: `deleted:${record.id}` }),
      replace,
      timestamp,
      this.newId,
    );
    this.mcpServers = serverResult.records;
    softDeleted += serverResult.removed;
    const serverIdByKey = new Map(active(this.mcpServers).map(record => [record.nameKey, record.id]));
    for (const server of bundle.mcpServers) {
      const serverId = serverIdByKey.get(server.nameKey);
      if (!serverId) continue;
      const existingHeaders = this.mcpHeaders.filter(header => header.mcpServerId === serverId);
      const reconciled = reconcile<McpHeader, McpHeader>(
        existingHeaders,
        server.headers,
        record => record.name,
        item => item.name,
        (prior, id, createdAt, updatedAt, item) => ({
          id,
          mcpServerId: serverId,
          name: item.name,
          valueTemplate: item.valueTemplate,
          order: item.order,
          createdAt,
          updatedAt,
        }),
        record => ({ ...record }),
        true,
        timestamp,
        this.newId,
      );
      this.mcpHeaders = [
        ...this.mcpHeaders.filter(header => header.mcpServerId !== serverId),
        ...reconciled.records,
      ];
      softDeleted += reconciled.removed;
    }
    if (replace) {
      const deletedServerIds = new Set(this.mcpServers.filter(server => server.deletedAt !== undefined).map(server => server.id));
      const cascade = softDeleteWhere(this.mcpHeaders, header => deletedServerIds.has(header.mcpServerId), timestamp);
      this.mcpHeaders = cascade.records;
      softDeleted += cascade.removed;
    }

    if (!this.config) {
      this.config = {
        id: bundle.settings.id || this.newId(),
        share: bundle.settings.share,
        compactionAuto: bundle.settings.compactionAuto,
        compactionPrune: bundle.settings.compactionPrune,
        compactionTailTurns: bundle.settings.compactionTailTurns,
        compactionPreserveRecentTokens: bundle.settings.compactionPreserveRecentTokens,
        compactionReserved: bundle.settings.compactionReserved,
        toolOutputMaxLines: bundle.settings.toolOutputMaxLines,
        toolOutputMaxBytes: bundle.settings.toolOutputMaxBytes,
        plugins: [...bundle.settings.plugins],
        createdAt: bundle.settings.createdAt || timestamp,
        updatedAt: timestamp,
      };
    } else {
      this.config = {
        ...this.config,
        share: bundle.settings.share,
        compactionAuto: bundle.settings.compactionAuto,
        compactionPrune: bundle.settings.compactionPrune,
        compactionTailTurns: bundle.settings.compactionTailTurns,
        compactionPreserveRecentTokens: bundle.settings.compactionPreserveRecentTokens,
        compactionReserved: bundle.settings.compactionReserved,
        toolOutputMaxLines: bundle.settings.toolOutputMaxLines,
        toolOutputMaxBytes: bundle.settings.toolOutputMaxBytes,
        plugins: [...bundle.settings.plugins],
        updatedAt: timestamp,
      };
    }
    const configId = this.config.id;
    const configPermissionResult = reconcile<ConfigPermission, ConfigPermission>(
      this.configPermissions,
      bundle.settings.permissions,
      record => `${record.tool}\u0000${record.pattern ?? ''}`,
      item => `${item.tool}\u0000${item.pattern ?? ''}`,
      (prior, id, createdAt, updatedAt, item) => ({
        id,
        configId,
        tool: item.tool,
        ...(item.pattern === undefined ? {} : { pattern: item.pattern }),
        decision: item.decision,
        order: item.order,
        createdAt,
        updatedAt,
      }),
      record => ({ ...record }),
      true,
      timestamp,
      this.newId,
    );
    this.configPermissions = configPermissionResult.records;
    softDeleted += configPermissionResult.removed;
    this.defaultAgentKey = bundle.settings.defaultAgentKey;
    this.defaultModelKey = bundle.settings.defaultModelKey;
    this.enabledProviders = [...bundle.settings.enabledProviders];
    this.disabledProviders = [...bundle.settings.disabledProviders];

    return { counts: { ...countBundle(bundle), softDeleted } };
  }
}
