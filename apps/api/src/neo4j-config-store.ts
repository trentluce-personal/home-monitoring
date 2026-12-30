import { randomUUID } from 'node:crypto';
import type { ManagedTransaction, Session } from 'neo4j-driver';
import type {
  AgentBundle,
  AgentFile,
  AgentPermission,
  ConfigBundle,
  ConfigDecision,
  ConfigMode,
  ConfigPermission,
  ConfigPersistence,
  ConfigSettings,
  ConfigWriteOptions,
  ConfigWriteResult,
  InstructionFile,
  McpHeader,
  McpServerBundle,
  McpServerType,
  Model,
  OpenCodeConfig,
  Provider,
  SkillBundle,
  SkillResource,
  WorkflowFile,
} from './config-store.ts';
import { countBundle } from './config-store.ts';

export interface Neo4jConfigDeps {
  session: () => Session;
  run: <T>(work: () => Promise<T>) => Promise<T>;
  newId?: () => string;
  now?: () => string;
}

function properties(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && 'properties' in value) {
    const candidate = (value as { properties?: unknown }).properties;
    if (candidate && typeof candidate === 'object') return candidate as Record<string, unknown>;
  }
  if (value && typeof value === 'object') return value as Record<string, unknown>;
  return {};
}

function stringValue(value: unknown, fallback = ''): string {
  return value === undefined || value === null ? fallback : String(value);
}

function optionalStringValue(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : String(value);
}

function numberValue(value: unknown, fallback = 0): number {
  if (value && typeof value === 'object' && 'toNumber' in value) {
    return (value as { toNumber: () => number }).toNumber();
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function booleanValue(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(item => String(item));
}

function agentFileFrom(value: unknown): AgentFile {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    name: stringValue(p.name),
    nameKey: stringValue(p.nameKey),
    description: stringValue(p.description),
    mode: (stringValue(p.mode, 'primary') === 'subagent' ? 'subagent' : 'primary') as ConfigMode,
    body: stringValue(p.body),
    builtin: booleanValue(p.builtin),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
  };
}

function agentPermissionFrom(value: unknown): AgentPermission {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    agentFileId: stringValue(p.agentFileId),
    tool: stringValue(p.tool),
    ...(p.pattern == null ? {} : { pattern: String(p.pattern) }),
    decision: (stringValue(p.decision, 'allow') as ConfigDecision),
    order: numberValue(p.order),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
  };
}

function skillFileFrom(value: unknown): SkillBundle {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    name: stringValue(p.name),
    nameKey: stringValue(p.nameKey),
    description: stringValue(p.description),
    body: stringValue(p.body),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
    resources: [],
  };
}

function skillResourceFrom(value: unknown): SkillResource {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    skillFileId: stringValue(p.skillFileId),
    path: stringValue(p.path),
    content: stringValue(p.content),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
  };
}

function modelFrom(value: unknown): Model {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    modelKey: stringValue(p.modelKey),
    provider: stringValue(p.provider),
    modelId: stringValue(p.modelId),
    displayName: stringValue(p.displayName),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
  };
}

function providerFrom(value: unknown): Provider {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    name: stringValue(p.name),
    displayName: stringValue(p.displayName),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
  };
}

function configFrom(value: unknown): OpenCodeConfig {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    share: stringValue(p.share, 'disabled'),
    compactionAuto: booleanValue(p.compactionAuto, true),
    compactionPrune: booleanValue(p.compactionPrune, true),
    compactionTailTurns: numberValue(p.compactionTailTurns, 15),
    compactionPreserveRecentTokens: numberValue(p.compactionPreserveRecentTokens, 8000),
    compactionReserved: numberValue(p.compactionReserved, 20000),
    toolOutputMaxLines: numberValue(p.toolOutputMaxLines, 1500),
    toolOutputMaxBytes: numberValue(p.toolOutputMaxBytes, 40960),
    plugins: stringList(p.plugins),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
  };
}

function mcpServerFrom(value: unknown): McpServerBundle {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    nameKey: stringValue(p.nameKey),
    name: stringValue(p.name),
    type: (stringValue(p.type, 'remote') === 'local' ? 'local' : 'remote') as McpServerType,
    ...(p.url == null ? {} : { url: String(p.url) }),
    ...(Array.isArray(p.command) ? { command: stringList(p.command) } : {}),
    oauth: booleanValue(p.oauth),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
    headers: [],
  };
}

function mcpHeaderFrom(value: unknown): McpHeader {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    mcpServerId: stringValue(p.mcpServerId),
    name: stringValue(p.name),
    valueTemplate: stringValue(p.valueTemplate),
    order: numberValue(p.order),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
  };
}

function workflowFrom(value: unknown): WorkflowFile {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    nameKey: stringValue(p.nameKey),
    title: stringValue(p.title),
    body: stringValue(p.body),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
  };
}

function instructionFrom(value: unknown): InstructionFile {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    nameKey: stringValue(p.nameKey),
    body: stringValue(p.body),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
  };
}

function configPermissionFrom(value: unknown): ConfigPermission {
  const p = properties(value);
  return {
    id: stringValue(p.id),
    configId: stringValue(p.configId),
    tool: stringValue(p.tool),
    ...(p.pattern == null ? {} : { pattern: String(p.pattern) }),
    decision: (stringValue(p.decision, 'allow') as ConfigDecision),
    order: numberValue(p.order),
    createdAt: stringValue(p.createdAt),
    updatedAt: stringValue(p.updatedAt),
    ...(p.deletedAt == null ? {} : { deletedAt: String(p.deletedAt) }),
  };
}

interface ExistingRow {
  id: string;
  createdAt: string;
}

export function createNeo4jConfigPersistence(deps: Neo4jConfigDeps): ConfigPersistence {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date().toISOString());

  async function activeByKey(
    tx: ManagedTransaction,
    label: string,
    keyProp: string,
    keys: string[],
  ): Promise<Map<string, ExistingRow>> {
    if (!keys.length) return new Map();
    const result = await tx.run(
      `MATCH (n:${label}) WHERE n.deletedAt IS NULL AND n.${keyProp} IN $keys RETURN n.id AS id, n.${keyProp} AS key, n.createdAt AS createdAt`,
      { keys },
    );
    return new Map(result.records.map(record => [
      stringValue(record.get('key')),
      { id: stringValue(record.get('id')), createdAt: stringValue(record.get('createdAt')) },
    ]));
  }

  async function upsertNode(
    tx: ManagedTransaction,
    label: string,
    id: string,
    createdAt: string,
    updatedAt: string,
    props: Record<string, unknown>,
  ): Promise<void> {
    await tx.run(
      `MERGE (n:${label} {id:$id})
       ON CREATE SET n.createdAt=$createdAt
       SET n += $props, n.updatedAt=$updatedAt`,
      { id, createdAt, updatedAt, props },
    );
  }

  async function softDeleteMissing(
    tx: ManagedTransaction,
    label: string,
    keyProp: string,
    keys: string[],
    timestamp: string,
    tombstone = true,
  ): Promise<number> {
    const result = await tx.run(
      `MATCH (n:${label})
       WHERE n.deletedAt IS NULL AND NOT n.${keyProp} IN $keys
       SET n.deletedAt=$now, n.updatedAt=$now${tombstone ? `, n.${keyProp} = 'deleted:' + n.id` : ''}
       RETURN count(n) AS count`,
      { keys, now: timestamp },
    );
    return numberValue(result.records[0]?.get('count'));
  }

  async function activeChildren(
    tx: ManagedTransaction,
    label: string,
    parentProp: string,
    parentId: string,
  ): Promise<Record<string, unknown>[]> {
    const result = await tx.run(
      `MATCH (n:${label}) WHERE n.${parentProp} = $parentId AND n.deletedAt IS NULL RETURN n`,
      { parentId },
    );
    return result.records.map(record => properties(record.get('n')));
  }

  async function softDeleteChild(tx: ManagedTransaction, label: string, id: string, timestamp: string): Promise<void> {
    await tx.run(
      `MATCH (n:${label} {id:$id}) WHERE n.deletedAt IS NULL SET n.deletedAt=$now, n.updatedAt=$now`,
      { id, now: timestamp },
    );
  }

  async function read(): Promise<ConfigBundle | null> {
    return deps.run(async () => {
      const current = deps.session();
      try {
        return await current.executeRead(async (tx) => {
          const configResult = await tx.run('MATCH (c:OpenCodeConfig) RETURN c ORDER BY c.createdAt LIMIT 1');
          if (!configResult.records.length) return null;
          const config = configFrom(configResult.records[0]!.get('c'));

          const providersResult = await tx.run('MATCH (p:Provider) WHERE p.deletedAt IS NULL RETURN p ORDER BY p.name');
          const providers = providersResult.records.map(record => providerFrom(record.get('p')));

          const modelsResult = await tx.run('MATCH (m:Model) WHERE m.deletedAt IS NULL RETURN m ORDER BY m.modelKey');
          const models = modelsResult.records.map(record => modelFrom(record.get('m')));

          const agentsResult = await tx.run('MATCH (a:AgentFile) WHERE a.deletedAt IS NULL RETURN a ORDER BY a.nameKey');
          const agentMap = new Map<string, AgentBundle>();
          for (const record of agentsResult.records) {
            const agent = agentFileFrom(record.get('a'));
            agentMap.set(agent.id, { ...agent, permissions: [], skillLinks: [], modelKey: null });
          }

          const permissionsResult = await tx.run(`
            MATCH (a:AgentFile)-[:HAS_PERMISSION]->(p:AgentPermission)
            WHERE a.deletedAt IS NULL AND p.deletedAt IS NULL
            RETURN a.id AS agentId, p ORDER BY p.order
          `);
          for (const record of permissionsResult.records) {
            const agent = agentMap.get(stringValue(record.get('agentId')));
            if (agent) agent.permissions.push(agentPermissionFrom(record.get('p')));
          }

          const skillLinksResult = await tx.run(`
            MATCH (a:AgentFile)-[r:ALLOWS_SKILL]->(s:SkillFile)
            WHERE a.deletedAt IS NULL AND s.deletedAt IS NULL
            RETURN a.id AS agentId, s.nameKey AS skillKey, r.order AS order
            ORDER BY r.order
          `);
          for (const record of skillLinksResult.records) {
            const agent = agentMap.get(stringValue(record.get('agentId')));
            if (agent) {
              agent.skillLinks.push({
                skillKey: stringValue(record.get('skillKey')),
                order: numberValue(record.get('order')),
              });
            }
          }

          const agentModelsResult = await tx.run(`
            MATCH (a:AgentFile)-[:USES_MODEL]->(m:Model)
            WHERE a.deletedAt IS NULL AND m.deletedAt IS NULL
            RETURN a.id AS agentId, m.modelKey AS modelKey
          `);
          for (const record of agentModelsResult.records) {
            const agent = agentMap.get(stringValue(record.get('agentId')));
            if (agent) agent.modelKey = stringValue(record.get('modelKey'));
          }

          const skillsResult = await tx.run('MATCH (s:SkillFile) WHERE s.deletedAt IS NULL RETURN s ORDER BY s.nameKey');
          const skillMap = new Map<string, SkillBundle>();
          for (const record of skillsResult.records) {
            const skill = skillFileFrom(record.get('s'));
            skillMap.set(skill.id, skill);
          }
          const resourcesResult = await tx.run(`
            MATCH (s:SkillFile)-[:HAS_RESOURCE]->(r:SkillResource)
            WHERE s.deletedAt IS NULL AND r.deletedAt IS NULL
            RETURN s.id AS skillId, r ORDER BY r.path
          `);
          for (const record of resourcesResult.records) {
            const skill = skillMap.get(stringValue(record.get('skillId')));
            if (skill) skill.resources.push(skillResourceFrom(record.get('r')));
          }

          const workflowsResult = await tx.run(`
            MATCH (c:OpenCodeConfig {id:$id})-[:HAS_WORKFLOW]->(w:WorkflowFile)
            WHERE w.deletedAt IS NULL RETURN w ORDER BY w.nameKey
          `, { id: config.id });
          const workflows = workflowsResult.records.map(record => workflowFrom(record.get('w')));

          const instructionsResult = await tx.run(`
            MATCH (c:OpenCodeConfig {id:$id})-[:HAS_INSTRUCTION]->(i:InstructionFile)
            WHERE i.deletedAt IS NULL RETURN i ORDER BY i.nameKey
          `, { id: config.id });
          const instructions = instructionsResult.records.map(record => instructionFrom(record.get('i')));

          const configPermissionsResult = await tx.run(`
            MATCH (c:OpenCodeConfig {id:$id})-[:HAS_CONFIG_PERMISSION]->(p:ConfigPermission)
            WHERE p.deletedAt IS NULL RETURN p ORDER BY p.order
          `, { id: config.id });
          const configPermissions = configPermissionsResult.records.map(record => configPermissionFrom(record.get('p')));

          const mcpServersResult = await tx.run(`
            MATCH (c:OpenCodeConfig {id:$id})-[:HAS_MCP_SERVER]->(s:McpServer)
            WHERE s.deletedAt IS NULL RETURN s ORDER BY s.nameKey
          `, { id: config.id });
          const mcpServerMap = new Map<string, McpServerBundle>();
          for (const record of mcpServersResult.records) {
            const server = mcpServerFrom(record.get('s'));
            mcpServerMap.set(server.id, server);
          }
          const headersResult = await tx.run(`
            MATCH (s:McpServer)-[:HAS_HEADER]->(h:McpHeader)
            WHERE s.deletedAt IS NULL AND h.deletedAt IS NULL
            RETURN s.id AS serverId, h ORDER BY h.order
          `);
          for (const record of headersResult.records) {
            const server = mcpServerMap.get(stringValue(record.get('serverId')));
            if (server) server.headers.push(mcpHeaderFrom(record.get('h')));
          }

          const defaultAgentResult = await tx.run(`
            MATCH (c:OpenCodeConfig {id:$id})-[:DEFAULT_AGENT]->(a:AgentFile)
            WHERE a.deletedAt IS NULL RETURN a.nameKey AS key LIMIT 1
          `, { id: config.id });
          const defaultAgentKey = defaultAgentResult.records.length
            ? stringValue(defaultAgentResult.records[0]!.get('key'))
            : null;

          const defaultModelResult = await tx.run(`
            MATCH (c:OpenCodeConfig {id:$id})-[:DEFAULT_MODEL]->(m:Model)
            WHERE m.deletedAt IS NULL RETURN m.modelKey AS key LIMIT 1
          `, { id: config.id });
          const defaultModelKey = defaultModelResult.records.length
            ? stringValue(defaultModelResult.records[0]!.get('key'))
            : null;

          const enabledResult = await tx.run(`
            MATCH (c:OpenCodeConfig {id:$id})-[:ENABLES_PROVIDER]->(p:Provider)
            WHERE p.deletedAt IS NULL RETURN p.name AS name ORDER BY p.name
          `, { id: config.id });
          const enabledProviders = enabledResult.records.map(record => stringValue(record.get('name')));

          const disabledResult = await tx.run(`
            MATCH (c:OpenCodeConfig {id:$id})-[:DISABLES_PROVIDER]->(p:Provider)
            WHERE p.deletedAt IS NULL RETURN p.name AS name ORDER BY p.name
          `, { id: config.id });
          const disabledProviders = disabledResult.records.map(record => stringValue(record.get('name')));

          const settings: ConfigSettings = {
            ...config,
            permissions: configPermissions,
            defaultAgentKey,
            defaultModelKey,
            enabledProviders,
            disabledProviders,
          };

          return {
            settings,
            agents: [...agentMap.values()].sort((a, b) => a.nameKey.localeCompare(b.nameKey)),
            skills: [...skillMap.values()].sort((a, b) => a.nameKey.localeCompare(b.nameKey)),
            workflows,
            instructions,
            models,
            providers,
            mcpServers: [...mcpServerMap.values()].sort((a, b) => a.nameKey.localeCompare(b.nameKey)),
          };
        });
      } finally {
        await current.close();
      }
    });
  }

  async function write(bundle: ConfigBundle, options: ConfigWriteOptions = {}): Promise<ConfigWriteResult> {
    const replace = options.replace === true;
    return deps.run(async () => {
      const current = deps.session();
      try {
        let softDeleted = 0;
        const timestamp = now();
        await current.executeWrite(async (tx) => {
          // Providers first so model/provider edges can resolve.
          const providerExisting = await activeByKey(tx, 'Provider', 'name', bundle.providers.map(item => item.name));
          const providerIds = new Map<string, string>();
          for (const provider of bundle.providers) {
            const existing = providerExisting.get(provider.name);
            const id = existing?.id ?? newId();
            providerIds.set(provider.name, id);
            await upsertNode(tx, 'Provider', id, existing?.createdAt ?? timestamp, timestamp, {
              id,
              name: provider.name,
              displayName: provider.displayName,
              deletedAt: null,
            });
          }
          if (replace) {
            softDeleted += await softDeleteMissing(tx, 'Provider', 'name', bundle.providers.map(item => item.name), timestamp);
          }

          // Models.
          const modelExisting = await activeByKey(tx, 'Model', 'modelKey', bundle.models.map(item => item.modelKey));
          const modelIds = new Map<string, string>();
          for (const model of bundle.models) {
            const existing = modelExisting.get(model.modelKey);
            const id = existing?.id ?? newId();
            modelIds.set(model.modelKey, id);
            await upsertNode(tx, 'Model', id, existing?.createdAt ?? timestamp, timestamp, {
              id,
              modelKey: model.modelKey,
              provider: model.provider,
              modelId: model.modelId,
              displayName: model.displayName,
              deletedAt: null,
            });
            const providerId = providerIds.get(model.provider);
            await tx.run(
              `MATCH (m:Model {id:$id})-[r:PROVIDED_BY]->(p:Provider)
               WHERE p.deletedAt IS NULL DELETE r`,
              { id },
            );
            if (providerId) {
              await tx.run(
                `MATCH (m:Model {id:$id}), (p:Provider {id:$providerId})
                 WHERE p.deletedAt IS NULL MERGE (m)-[:PROVIDED_BY]->(p)`,
                { id, providerId },
              );
            }
          }
          if (replace) {
            softDeleted += await softDeleteMissing(tx, 'Model', 'modelKey', bundle.models.map(item => item.modelKey), timestamp);
          }

          // Skills and resources.
          const skillExisting = await activeByKey(tx, 'SkillFile', 'nameKey', bundle.skills.map(item => item.nameKey));
          const skillIds = new Map<string, string>();
          for (const skill of bundle.skills) {
            const existing = skillExisting.get(skill.nameKey);
            const id = existing?.id ?? newId();
            skillIds.set(skill.nameKey, id);
            await upsertNode(tx, 'SkillFile', id, existing?.createdAt ?? timestamp, timestamp, {
              id,
              name: skill.name,
              nameKey: skill.nameKey,
              description: skill.description,
              body: skill.body,
              deletedAt: null,
            });
            const existingResources = await activeChildren(tx, 'SkillResource', 'skillFileId', id);
            const byPath = new Map(existingResources.map(row => [stringValue(row.path), row]));
            const kept = new Set<string>();
            for (const resource of skill.resources) {
              const prior = byPath.get(resource.path);
              const resourceId = prior ? stringValue(prior.id) : newId();
              kept.add(resourceId);
              await upsertNode(tx, 'SkillResource', resourceId, prior ? stringValue(prior.createdAt) : timestamp, timestamp, {
                id: resourceId,
                skillFileId: id,
                path: resource.path,
                content: resource.content,
                deletedAt: null,
              });
              await tx.run(
                'MATCH (s:SkillFile {id:$skillId}), (r:SkillResource {id:$resourceId}) MERGE (s)-[:HAS_RESOURCE]->(r)',
                { skillId: id, resourceId },
              );
            }
            for (const row of existingResources) {
              const resourceId = stringValue(row.id);
              if (!kept.has(resourceId)) {
                await softDeleteChild(tx, 'SkillResource', resourceId, timestamp);
                softDeleted += 1;
              }
            }
          }
          if (replace) {
            softDeleted += await softDeleteMissing(tx, 'SkillFile', 'nameKey', bundle.skills.map(item => item.nameKey), timestamp);
            const cascade = await tx.run(
              `MATCH (s:SkillFile)-[:HAS_RESOURCE]->(r:SkillResource)
               WHERE s.deletedAt IS NOT NULL AND r.deletedAt IS NULL
               SET r.deletedAt=$now, r.updatedAt=$now RETURN count(r) AS count`,
              { now: timestamp },
            );
            softDeleted += numberValue(cascade.records[0]?.get('count'));
          }

          // Agents, permissions, skill links, model edges.
          const agentExisting = await activeByKey(tx, 'AgentFile', 'nameKey', bundle.agents.map(item => item.nameKey));
          const agentIds = new Map<string, string>();
          for (const agent of bundle.agents) {
            const existing = agentExisting.get(agent.nameKey);
            const id = existing?.id ?? newId();
            agentIds.set(agent.nameKey, id);
            await upsertNode(tx, 'AgentFile', id, existing?.createdAt ?? timestamp, timestamp, {
              id,
              name: agent.name,
              nameKey: agent.nameKey,
              description: agent.description,
              mode: agent.mode,
              body: agent.body,
              builtin: agent.builtin,
              deletedAt: null,
            });
            const existingPermissions = await activeChildren(tx, 'AgentPermission', 'agentFileId', id);
            const byKey = new Map(existingPermissions.map(row => [
              `${stringValue(row.tool)}\u0000${optionalStringValue(row.pattern) ?? ''}`,
              row,
            ]));
            const kept = new Set<string>();
            for (const permission of agent.permissions) {
              const key = `${permission.tool}\u0000${permission.pattern ?? ''}`;
              const prior = byKey.get(key);
              const permissionId = prior ? stringValue(prior.id) : newId();
              kept.add(permissionId);
              await upsertNode(tx, 'AgentPermission', permissionId, prior ? stringValue(prior.createdAt) : timestamp, timestamp, {
                id: permissionId,
                agentFileId: id,
                tool: permission.tool,
                pattern: permission.pattern ?? null,
                decision: permission.decision,
                order: permission.order,
                deletedAt: null,
              });
              await tx.run(
                'MATCH (a:AgentFile {id:$agentId}), (p:AgentPermission {id:$permissionId}) MERGE (a)-[:HAS_PERMISSION]->(p)',
                { agentId: id, permissionId },
              );
            }
            for (const row of existingPermissions) {
              const permissionId = stringValue(row.id);
              if (!kept.has(permissionId)) {
                await softDeleteChild(tx, 'AgentPermission', permissionId, timestamp);
                softDeleted += 1;
              }
            }

            await tx.run(
              `MATCH (a:AgentFile {id:$agentId})-[r:ALLOWS_SKILL]->(s:SkillFile)
               WHERE s.deletedAt IS NULL DELETE r`,
              { agentId: id },
            );
            for (const link of agent.skillLinks) {
              const skillId = skillIds.get(link.skillKey);
              if (!skillId) continue;
              await tx.run(
                `MATCH (a:AgentFile {id:$agentId}), (s:SkillFile {id:$skillId})
                 MERGE (a)-[r:ALLOWS_SKILL]->(s) SET r.order=$order`,
                { agentId: id, skillId, order: link.order },
              );
            }

            await tx.run(
              `MATCH (a:AgentFile {id:$agentId})-[r:USES_MODEL]->(m:Model)
               WHERE m.deletedAt IS NULL DELETE r`,
              { agentId: id },
            );
            if (agent.modelKey) {
              const modelId = modelIds.get(agent.modelKey);
              if (modelId) {
                await tx.run(
                  'MATCH (a:AgentFile {id:$agentId}), (m:Model {id:$modelId}) MERGE (a)-[:USES_MODEL]->(m)',
                  { agentId: id, modelId },
                );
              }
            }
          }
          if (replace) {
            softDeleted += await softDeleteMissing(tx, 'AgentFile', 'nameKey', bundle.agents.map(item => item.nameKey), timestamp);
            const cascade = await tx.run(
              `MATCH (a:AgentFile)-[:HAS_PERMISSION]->(p:AgentPermission)
               WHERE a.deletedAt IS NOT NULL AND p.deletedAt IS NULL
               SET p.deletedAt=$now, p.updatedAt=$now RETURN count(p) AS count`,
              { now: timestamp },
            );
            softDeleted += numberValue(cascade.records[0]?.get('count'));
          }

          // Workflows and instructions.
          const workflowExisting = await activeByKey(tx, 'WorkflowFile', 'nameKey', bundle.workflows.map(item => item.nameKey));
          const workflowIds = new Map<string, string>();
          for (const workflow of bundle.workflows) {
            const existing = workflowExisting.get(workflow.nameKey);
            const id = existing?.id ?? newId();
            workflowIds.set(workflow.nameKey, id);
            await upsertNode(tx, 'WorkflowFile', id, existing?.createdAt ?? timestamp, timestamp, {
              id,
              nameKey: workflow.nameKey,
              title: workflow.title,
              body: workflow.body,
              deletedAt: null,
            });
          }
          if (replace) {
            softDeleted += await softDeleteMissing(tx, 'WorkflowFile', 'nameKey', bundle.workflows.map(item => item.nameKey), timestamp);
          }

          const instructionExisting = await activeByKey(tx, 'InstructionFile', 'nameKey', bundle.instructions.map(item => item.nameKey));
          const instructionIds = new Map<string, string>();
          for (const instruction of bundle.instructions) {
            const existing = instructionExisting.get(instruction.nameKey);
            const id = existing?.id ?? newId();
            instructionIds.set(instruction.nameKey, id);
            await upsertNode(tx, 'InstructionFile', id, existing?.createdAt ?? timestamp, timestamp, {
              id,
              nameKey: instruction.nameKey,
              body: instruction.body,
              deletedAt: null,
            });
          }
          if (replace) {
            softDeleted += await softDeleteMissing(tx, 'InstructionFile', 'nameKey', bundle.instructions.map(item => item.nameKey), timestamp);
          }

          // MCP servers and headers.
          const mcpExisting = await activeByKey(tx, 'McpServer', 'nameKey', bundle.mcpServers.map(item => item.nameKey));
          const mcpIds = new Map<string, string>();
          for (const server of bundle.mcpServers) {
            const existing = mcpExisting.get(server.nameKey);
            const id = existing?.id ?? newId();
            mcpIds.set(server.nameKey, id);
            await upsertNode(tx, 'McpServer', id, existing?.createdAt ?? timestamp, timestamp, {
              id,
              nameKey: server.nameKey,
              name: server.name,
              type: server.type,
              url: server.url ?? null,
              command: server.command ?? null,
              oauth: server.oauth,
              deletedAt: null,
            });
            const existingHeaders = await activeChildren(tx, 'McpHeader', 'mcpServerId', id);
            const byName = new Map(existingHeaders.map(row => [stringValue(row.name), row]));
            const kept = new Set<string>();
            for (const header of server.headers) {
              const prior = byName.get(header.name);
              const headerId = prior ? stringValue(prior.id) : newId();
              kept.add(headerId);
              await upsertNode(tx, 'McpHeader', headerId, prior ? stringValue(prior.createdAt) : timestamp, timestamp, {
                id: headerId,
                mcpServerId: id,
                name: header.name,
                valueTemplate: header.valueTemplate,
                order: header.order,
                deletedAt: null,
              });
              await tx.run(
                'MATCH (s:McpServer {id:$serverId}), (h:McpHeader {id:$headerId}) MERGE (s)-[:HAS_HEADER]->(h)',
                { serverId: id, headerId },
              );
            }
            for (const row of existingHeaders) {
              const headerId = stringValue(row.id);
              if (!kept.has(headerId)) {
                await softDeleteChild(tx, 'McpHeader', headerId, timestamp);
                softDeleted += 1;
              }
            }
          }
          if (replace) {
            softDeleted += await softDeleteMissing(tx, 'McpServer', 'nameKey', bundle.mcpServers.map(item => item.nameKey), timestamp);
            const cascade = await tx.run(
              `MATCH (s:McpServer)-[:HAS_HEADER]->(h:McpHeader)
               WHERE s.deletedAt IS NOT NULL AND h.deletedAt IS NULL
               SET h.deletedAt=$now, h.updatedAt=$now RETURN count(h) AS count`,
              { now: timestamp },
            );
            softDeleted += numberValue(cascade.records[0]?.get('count'));
          }

          // OpenCodeConfig singleton and its child config permissions.
          const configResult = await tx.run('MATCH (c:OpenCodeConfig) RETURN c ORDER BY c.createdAt LIMIT 1');
          const existingConfig = configResult.records.length ? configFrom(configResult.records[0]!.get('c')) : null;
          const configId = existingConfig?.id ?? (bundle.settings.id || newId());
          const configCreatedAt = existingConfig?.createdAt ?? (bundle.settings.createdAt || timestamp);
          await upsertNode(tx, 'OpenCodeConfig', configId, configCreatedAt, timestamp, {
            id: configId,
            share: bundle.settings.share,
            compactionAuto: bundle.settings.compactionAuto,
            compactionPrune: bundle.settings.compactionPrune,
            compactionTailTurns: bundle.settings.compactionTailTurns,
            compactionPreserveRecentTokens: bundle.settings.compactionPreserveRecentTokens,
            compactionReserved: bundle.settings.compactionReserved,
            toolOutputMaxLines: bundle.settings.toolOutputMaxLines,
            toolOutputMaxBytes: bundle.settings.toolOutputMaxBytes,
            plugins: bundle.settings.plugins,
          });

          const existingConfigPermissions = await activeChildren(tx, 'ConfigPermission', 'configId', configId);
          const byConfigKey = new Map(existingConfigPermissions.map(row => [
            `${stringValue(row.tool)}\u0000${optionalStringValue(row.pattern) ?? ''}`,
            row,
          ]));
          const keptConfigPermissions = new Set<string>();
          for (const permission of bundle.settings.permissions) {
            const key = `${permission.tool}\u0000${permission.pattern ?? ''}`;
            const prior = byConfigKey.get(key);
            const permissionId = prior ? stringValue(prior.id) : newId();
            keptConfigPermissions.add(permissionId);
            await upsertNode(tx, 'ConfigPermission', permissionId, prior ? stringValue(prior.createdAt) : timestamp, timestamp, {
              id: permissionId,
              configId,
              tool: permission.tool,
              pattern: permission.pattern ?? null,
              decision: permission.decision,
              order: permission.order,
              deletedAt: null,
            });
            await tx.run(
              'MATCH (c:OpenCodeConfig {id:$configId}), (p:ConfigPermission {id:$permissionId}) MERGE (c)-[:HAS_CONFIG_PERMISSION]->(p)',
              { configId, permissionId },
            );
          }
          for (const row of existingConfigPermissions) {
            const permissionId = stringValue(row.id);
            if (!keptConfigPermissions.has(permissionId)) {
              await softDeleteChild(tx, 'ConfigPermission', permissionId, timestamp);
              softDeleted += 1;
            }
          }

          // Config relationships.
          await tx.run(
            `MATCH (c:OpenCodeConfig {id:$configId})-[r:DEFAULT_MODEL]->(m:Model)
             WHERE m.deletedAt IS NULL DELETE r`,
            { configId },
          );
          if (bundle.settings.defaultModelKey) {
            const modelId = modelIds.get(bundle.settings.defaultModelKey);
            if (modelId) {
              await tx.run(
                'MATCH (c:OpenCodeConfig {id:$configId}), (m:Model {id:$modelId}) MERGE (c)-[:DEFAULT_MODEL]->(m)',
                { configId, modelId },
              );
            }
          }

          await tx.run(
            `MATCH (c:OpenCodeConfig {id:$configId})-[r:DEFAULT_AGENT]->(a:AgentFile)
             WHERE a.deletedAt IS NULL DELETE r`,
            { configId },
          );
          if (bundle.settings.defaultAgentKey) {
            const agentId = agentIds.get(bundle.settings.defaultAgentKey);
            if (agentId) {
              await tx.run(
                'MATCH (c:OpenCodeConfig {id:$configId}), (a:AgentFile {id:$agentId}) MERGE (c)-[:DEFAULT_AGENT]->(a)',
                { configId, agentId },
              );
            }
          }

          await tx.run(
            `MATCH (c:OpenCodeConfig {id:$configId})-[r:ENABLES_PROVIDER]->(p:Provider)
             WHERE p.deletedAt IS NULL DELETE r`,
            { configId },
          );
          for (const providerName of bundle.settings.enabledProviders) {
            const providerId = providerIds.get(providerName);
            if (!providerId) continue;
            await tx.run(
              'MATCH (c:OpenCodeConfig {id:$configId}), (p:Provider {id:$providerId}) MERGE (c)-[:ENABLES_PROVIDER]->(p)',
              { configId, providerId },
            );
          }

          await tx.run(
            `MATCH (c:OpenCodeConfig {id:$configId})-[r:DISABLES_PROVIDER]->(p:Provider)
             WHERE p.deletedAt IS NULL DELETE r`,
            { configId },
          );
          for (const providerName of bundle.settings.disabledProviders) {
            const providerId = providerIds.get(providerName);
            if (!providerId) continue;
            await tx.run(
              'MATCH (c:OpenCodeConfig {id:$configId}), (p:Provider {id:$providerId}) MERGE (c)-[:DISABLES_PROVIDER]->(p)',
              { configId, providerId },
            );
          }

          for (const server of bundle.mcpServers) {
            const serverId = mcpIds.get(server.nameKey);
            if (!serverId) continue;
            await tx.run(
              'MATCH (c:OpenCodeConfig {id:$configId}), (s:McpServer {id:$serverId}) MERGE (c)-[:HAS_MCP_SERVER]->(s)',
              { configId, serverId },
            );
          }
          for (const workflow of bundle.workflows) {
            const workflowId = workflowIds.get(workflow.nameKey);
            if (!workflowId) continue;
            await tx.run(
              'MATCH (c:OpenCodeConfig {id:$configId}), (w:WorkflowFile {id:$workflowId}) MERGE (c)-[:HAS_WORKFLOW]->(w)',
              { configId, workflowId },
            );
          }
          for (const instruction of bundle.instructions) {
            const instructionId = instructionIds.get(instruction.nameKey);
            if (!instructionId) continue;
            await tx.run(
              'MATCH (c:OpenCodeConfig {id:$configId}), (i:InstructionFile {id:$instructionId}) MERGE (c)-[:HAS_INSTRUCTION]->(i)',
              { configId, instructionId },
            );
          }
        });
        return { counts: { ...countBundle(bundle), softDeleted } };
      } finally {
        await current.close();
      }
    });
  }

  return { read, write };
}
