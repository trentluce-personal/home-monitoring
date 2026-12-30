import { HttpError } from './validation.ts';
import type {
  AgentBundle,
  AgentPermission,
  ConfigBundle,
  ConfigDecision,
  ConfigMode,
  ConfigPermission,
  ConfigSettings,
  InstructionFile,
  McpHeader,
  McpServerBundle,
  McpServerType,
  Model,
  Provider,
  SkillBundle,
  SkillResource,
  WorkflowFile,
} from './config-store.ts';

export const configDecisions = ['allow', 'deny', 'ask'] as const;
export const configModes = ['primary', 'subagent'] as const;
export const mcpServerTypes = ['remote', 'local'] as const;

const nameKeyPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const modelKeyPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/;
const providerPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const headerTemplatePattern = /^(?:Bearer\s+)?(?:\{(?:env:[A-Za-z_][A-Za-z0-9_]*|file:[^}\s]+)\})+$/;

function asObject(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, `${field} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, field: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new HttpError(400, `${field} must be an array.`);
  return value;
}

function optionalString(value: unknown, field: string, fallback = '', max = 500_000): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > max) {
    throw new HttpError(400, `${field} must be a string of at most ${max} characters.`);
  }
  return value;
}

function requiredString(value: unknown, field: string, max = 500): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new HttpError(400, `${field} must be nonblank text of at most ${max} characters.`);
  }
  return value.trim();
}

function optionalBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new HttpError(400, `${field} must be a boolean.`);
  return value;
}

function optionalInteger(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, `${field} must be a non-negative integer.`);
  }
  return value;
}

export function validateNameKey(value: unknown, field: string, options: { lowercase?: boolean } = {}): string {
  if (typeof value !== 'string' || !nameKeyPattern.test(value) || value.includes('..')) {
    throw new HttpError(400, `${field} must be a safe key using letters, numbers, dot, underscore, or hyphen.`);
  }
  if (options.lowercase && value !== value.toLowerCase()) {
    throw new HttpError(400, `${field} must be lowercase.`);
  }
  return value;
}

export function validateModelKey(value: unknown, field = 'modelKey'): string {
  if (typeof value !== 'string' || value.length > 300 || !modelKeyPattern.test(value) || value.includes('..')) {
    throw new HttpError(400, `${field} must be a provider/model selector such as deepinfra/model-id.`);
  }
  return value;
}

export function validateProviderName(value: unknown, field = 'provider'): string {
  if (typeof value !== 'string' || !providerPattern.test(value) || value.includes('..')) {
    throw new HttpError(400, `${field} must be a lowercase provider id.`);
  }
  return value;
}

export function validateResourcePath(value: unknown, field = 'resource path'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) {
    throw new HttpError(400, `${field} must be a relative path of at most 500 characters.`);
  }
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    throw new HttpError(400, `${field} must be a safe relative path.`);
  }
  const segments = value.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new HttpError(400, `${field} must be a safe relative path.`);
  }
  if (value.toLowerCase() === 'skill.md') {
    throw new HttpError(400, `${field} cannot be SKILL.md.`);
  }
  return value;
}

export function validateHeaderTemplate(value: unknown, field = 'header value'): string {
  if (typeof value !== 'string' || value.length > 1000 || !headerTemplatePattern.test(value)) {
    throw new HttpError(400, `${field} must use {env:...} or {file:...} templates, not a literal secret.`);
  }
  return value;
}

function decision(value: unknown, field: string): ConfigDecision {
  if (typeof value !== 'string' || !configDecisions.includes(value as ConfigDecision)) {
    throw new HttpError(400, `${field} must be allow, deny, or ask.`);
  }
  return value as ConfigDecision;
}

function mode(value: unknown, field: string, fallback: ConfigMode = 'primary'): ConfigMode {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !configModes.includes(value as ConfigMode)) {
    throw new HttpError(400, `${field} must be primary or subagent.`);
  }
  return value as ConfigMode;
}

function serverType(value: unknown, field: string): McpServerType {
  if (typeof value !== 'string' || !mcpServerTypes.includes(value as McpServerType)) {
    throw new HttpError(400, `${field} must be remote or local.`);
  }
  return value as McpServerType;
}

function normalizeTimestamps(value: Record<string, unknown>): { createdAt: string; updatedAt: string } {
  return {
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
  };
}

function normalizePermission(
  value: unknown,
  field: string,
  ownerField: 'agentFileId' | 'configId',
  ownerId: string,
  index: number,
): AgentPermission | ConfigPermission {
  const body = asObject(value, field);
  const tool = requiredString(body.tool, `${field}.tool`, 200);
  let pattern: string | undefined;
  if (body.pattern !== undefined && body.pattern !== null && body.pattern !== '') {
    pattern = requiredString(body.pattern, `${field}.pattern`, 500);
  }
  const decisionValue = decision(body.decision, `${field}.decision`);
  if (tool === 'skill' && decisionValue !== 'allow') {
    throw new HttpError(400, `${field}.decision must be allow; skill grants are allow-only in v0.`);
  }
  const order = optionalInteger(body.order, `${field}.order`, index);
  const timestamps = normalizeTimestamps(body);
  const base = {
    id: typeof body.id === 'string' ? body.id : '',
    tool,
    ...(pattern === undefined ? {} : { pattern }),
    decision: decisionValue,
    order,
    ...timestamps,
  };
  return ownerField === 'agentFileId'
    ? { ...base, agentFileId: ownerId }
    : { ...base, configId: ownerId };
}

function normalizePermissionList(
  value: unknown,
  field: string,
  ownerField: 'agentFileId' | 'configId',
  ownerId: string,
): Array<AgentPermission | ConfigPermission> {
  const list = asArray(value, field).map((item, index) => normalizePermission(item, `${field}[${index}]`, ownerField, ownerId, index));
  return list.sort((a, b) => a.order - b.order);
}

function normalizeSettings(value: unknown): ConfigSettings {
  const body = asObject(value, 'settings');
  const compaction = body.compaction && typeof body.compaction === 'object' && !Array.isArray(body.compaction)
    ? body.compaction as Record<string, unknown>
    : {};
  const toolOutput = body.toolOutput && typeof body.toolOutput === 'object' && !Array.isArray(body.toolOutput)
    ? body.toolOutput as Record<string, unknown>
    : {};
  const permissions = normalizePermissionList(body.permissions, 'settings.permissions', 'configId', '') as ConfigPermission[];
  const enabledProviders = [...new Set(asArray(body.enabledProviders, 'settings.enabledProviders').map((item, index) => validateProviderName(item, `settings.enabledProviders[${index}]`)))];
  const disabledProviders = [...new Set(asArray(body.disabledProviders, 'settings.disabledProviders').map((item, index) => validateProviderName(item, `settings.disabledProviders[${index}]`)))];
  const overlap = enabledProviders.filter(name => disabledProviders.includes(name));
  if (overlap.length) throw new HttpError(400, `Provider ${overlap[0]} cannot be both enabled and disabled.`);
  const defaultAgentKey = body.defaultAgentKey === undefined || body.defaultAgentKey === null || body.defaultAgentKey === ''
    ? null
    : validateNameKey(body.defaultAgentKey, 'settings.defaultAgentKey', { lowercase: true });
  const defaultModelKey = body.defaultModelKey === undefined || body.defaultModelKey === null || body.defaultModelKey === ''
    ? null
    : validateModelKey(body.defaultModelKey, 'settings.defaultModelKey');
  const plugins = asArray(body.plugins, 'settings.plugins').map((item, index) => {
    const plugin = requiredString(item, `settings.plugins[${index}]`, 500);
    if (plugin.startsWith('/') || plugin.includes('\\') || plugin.includes('..')) {
      throw new HttpError(400, `settings.plugins[${index}] must be a safe relative path.`);
    }
    return plugin;
  });
  return {
    id: typeof body.id === 'string' ? body.id : '',
    share: optionalString(body.share, 'settings.share', 'disabled', 100),
    compactionAuto: optionalBoolean(body.compactionAuto ?? compaction.auto, 'settings.compactionAuto', true),
    compactionPrune: optionalBoolean(body.compactionPrune ?? compaction.prune, 'settings.compactionPrune', true),
    compactionTailTurns: optionalInteger(body.compactionTailTurns ?? compaction.tail_turns, 'settings.compactionTailTurns', 15),
    compactionPreserveRecentTokens: optionalInteger(body.compactionPreserveRecentTokens ?? compaction.preserve_recent_tokens, 'settings.compactionPreserveRecentTokens', 8000),
    compactionReserved: optionalInteger(body.compactionReserved ?? compaction.reserved, 'settings.compactionReserved', 20000),
    toolOutputMaxLines: optionalInteger(body.toolOutputMaxLines ?? toolOutput.max_lines, 'settings.toolOutputMaxLines', 1500),
    toolOutputMaxBytes: optionalInteger(body.toolOutputMaxBytes ?? toolOutput.max_bytes, 'settings.toolOutputMaxBytes', 40960),
    plugins,
    permissions,
    defaultAgentKey,
    defaultModelKey,
    enabledProviders: enabledProviders.sort(),
    disabledProviders: disabledProviders.sort(),
    ...normalizeTimestamps(body),
  };
}

function normalizeAgent(value: unknown, index: number): AgentBundle {
  const field = `agents[${index}]`;
  const body = asObject(value, field);
  const nameKey = validateNameKey(body.nameKey, `${field}.nameKey`, { lowercase: true });
  const name = body.name === undefined ? nameKey : requiredString(body.name, `${field}.name`, 200);
  const description = optionalString(body.description, `${field}.description`, '', 5000);
  const modeValue = mode(body.mode, `${field}.mode`);
  const content = optionalString(body.body, `${field}.body`, '', 2_000_000);
  const builtin = optionalBoolean(body.builtin, `${field}.builtin`, false);
  const permissions = normalizePermissionList(body.permissions, `${field}.permissions`, 'agentFileId', '') as AgentPermission[];
  const skillLinksInput = asArray(body.skillLinks, `${field}.skillLinks`);
  const seenSkills = new Set<string>();
  const skillLinks = skillLinksInput.map((item, linkIndex) => {
    const link = asObject(item, `${field}.skillLinks[${linkIndex}]`);
    const skillKey = validateNameKey(link.skillKey, `${field}.skillLinks[${linkIndex}].skillKey`, { lowercase: true });
    if (seenSkills.has(skillKey)) throw new HttpError(400, `Duplicate skill link ${skillKey}.`);
    seenSkills.add(skillKey);
    return { skillKey, order: optionalInteger(link.order, `${field}.skillLinks[${linkIndex}].order`, linkIndex) };
  }).sort((a, b) => a.order - b.order);
  const modelKey = body.modelKey === undefined || body.modelKey === null || body.modelKey === ''
    ? null
    : validateModelKey(body.modelKey, `${field}.modelKey`);
  return {
    id: typeof body.id === 'string' ? body.id : '',
    name,
    nameKey,
    description,
    mode: modeValue,
    body: content,
    builtin,
    ...normalizeTimestamps(body),
    permissions,
    skillLinks,
    modelKey,
  };
}

function normalizeSkill(value: unknown, index: number): SkillBundle {
  const field = `skills[${index}]`;
  const body = asObject(value, field);
  const nameKey = validateNameKey(body.nameKey, `${field}.nameKey`, { lowercase: true });
  const name = body.name === undefined ? nameKey : requiredString(body.name, `${field}.name`, 200);
  const description = optionalString(body.description, `${field}.description`, '', 5000);
  const content = optionalString(body.body, `${field}.body`, '', 2_000_000);
  const seenPaths = new Set<string>();
  const resources = asArray(body.resources, `${field}.resources`).map((item, resourceIndex) => {
    const resourceField = `${field}.resources[${resourceIndex}]`;
    const resource = asObject(item, resourceField);
    const path = validateResourcePath(resource.path, `${resourceField}.path`);
    if (seenPaths.has(path)) throw new HttpError(400, `Duplicate skill resource path ${path}.`);
    seenPaths.add(path);
    const resourceContent = optionalString(resource.content, `${resourceField}.content`, '', 2_000_000);
    return {
      id: typeof resource.id === 'string' ? resource.id : '',
      skillFileId: '',
      path,
      content: resourceContent,
      ...normalizeTimestamps(resource),
    } satisfies SkillResource;
  }).sort((a, b) => a.path.localeCompare(b.path));
  return {
    id: typeof body.id === 'string' ? body.id : '',
    name,
    nameKey,
    description,
    body: content,
    ...normalizeTimestamps(body),
    resources,
  };
}

function firstHeading(content: string): string | null {
  const match = /^#\s+(.+?)\s*$/m.exec(content);
  return match ? match[1]!.trim() : null;
}

function normalizeWorkflow(value: unknown, index: number): WorkflowFile {
  const field = `workflows[${index}]`;
  const body = asObject(value, field);
  const nameKey = validateNameKey(body.nameKey, `${field}.nameKey`);
  const content = optionalString(body.body, `${field}.body`, '', 2_000_000);
  const title = body.title === undefined
    ? firstHeading(content) ?? nameKey
    : requiredString(body.title, `${field}.title`, 500);
  return {
    id: typeof body.id === 'string' ? body.id : '',
    nameKey,
    title,
    body: content,
    ...normalizeTimestamps(body),
  };
}

function normalizeInstruction(value: unknown, index: number): InstructionFile {
  const field = `instructions[${index}]`;
  const body = asObject(value, field);
  const nameKey = validateNameKey(body.nameKey, `${field}.nameKey`);
  const content = optionalString(body.body, `${field}.body`, '', 2_000_000);
  return {
    id: typeof body.id === 'string' ? body.id : '',
    nameKey,
    body: content,
    ...normalizeTimestamps(body),
  };
}

function normalizeModel(value: unknown, index: number): Model {
  const field = `models[${index}]`;
  const body = asObject(value, field);
  const modelKey = validateModelKey(body.modelKey, `${field}.modelKey`);
  const slash = modelKey.indexOf('/');
  const provider = body.provider === undefined
    ? validateProviderName(modelKey.slice(0, slash), `${field}.provider`)
    : validateProviderName(body.provider, `${field}.provider`);
  const modelId = body.modelId === undefined
    ? modelKey.slice(slash + 1)
    : requiredString(body.modelId, `${field}.modelId`, 300);
  const displayName = body.displayName === undefined
    ? modelId
    : requiredString(body.displayName, `${field}.displayName`, 300);
  return {
    id: typeof body.id === 'string' ? body.id : '',
    modelKey,
    provider,
    modelId,
    displayName,
    ...normalizeTimestamps(body),
  };
}

function normalizeProvider(value: unknown, index: number): Provider {
  const field = `providers[${index}]`;
  const body = asObject(value, field);
  const name = validateProviderName(body.name, `${field}.name`);
  const displayName = body.displayName === undefined ? name : requiredString(body.displayName, `${field}.displayName`, 200);
  return {
    id: typeof body.id === 'string' ? body.id : '',
    name,
    displayName,
    ...normalizeTimestamps(body),
  };
}

function normalizeMcpServer(value: unknown, index: number): McpServerBundle {
  const field = `mcpServers[${index}]`;
  const body = asObject(value, field);
  const nameKey = validateNameKey(body.nameKey, `${field}.nameKey`, { lowercase: true });
  const name = body.name === undefined ? nameKey : requiredString(body.name, `${field}.name`, 200);
  const type = serverType(body.type, `${field}.type`);
  let url: string | undefined;
  let command: string[] | undefined;
  if (type === 'remote') {
    url = requiredString(body.url, `${field}.url`, 2000);
    if (!/^https?:\/\//.test(url)) throw new HttpError(400, `${field}.url must be an http(s) URL.`);
  } else {
    const rawCommand = asArray(body.command, `${field}.command`);
    if (rawCommand.length === 0) throw new HttpError(400, `${field}.command is required for local servers.`);
    command = rawCommand.map((item, commandIndex) => requiredString(item, `${field}.command[${commandIndex}]`, 500));
  }
  const oauth = optionalBoolean(body.oauth, `${field}.oauth`, false);
  const seenHeaders = new Set<string>();
  const headers = asArray(body.headers, `${field}.headers`).map((item, headerIndex) => {
    const headerField = `${field}.headers[${headerIndex}]`;
    const header = asObject(item, headerField);
    const headerName = requiredString(header.name, `${headerField}.name`, 200);
    if (!/^[A-Za-z0-9-]+$/.test(headerName)) throw new HttpError(400, `${headerField}.name must be an HTTP header name.`);
    if (seenHeaders.has(headerName.toLowerCase())) throw new HttpError(400, `Duplicate MCP header ${headerName}.`);
    seenHeaders.add(headerName.toLowerCase());
    const valueTemplate = validateHeaderTemplate(header.valueTemplate, `${headerField}.valueTemplate`);
    const order = optionalInteger(header.order, `${headerField}.order`, headerIndex);
    return {
      id: typeof header.id === 'string' ? header.id : '',
      mcpServerId: '',
      name: headerName,
      valueTemplate,
      order,
      ...normalizeTimestamps(header),
    } satisfies McpHeader;
  }).sort((a, b) => a.order - b.order);
  return {
    id: typeof body.id === 'string' ? body.id : '',
    nameKey,
    name,
    type,
    ...(url === undefined ? {} : { url }),
    ...(command === undefined ? {} : { command }),
    oauth,
    ...normalizeTimestamps(body),
    headers,
  };
}

function assertUnique<T>(items: T[], key: (item: T) => string, field: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const value = key(item);
    if (seen.has(value)) throw new HttpError(400, `Duplicate ${field} ${value}.`);
    seen.add(value);
  }
}

export function normalizeConfigBundle(value: unknown): ConfigBundle {
  const input = asObject(value, 'config');
  const settings = normalizeSettings(input.settings);
  const agents = asArray(input.agents, 'agents').map(normalizeAgent);
  const skills = asArray(input.skills, 'skills').map(normalizeSkill);
  const workflows = asArray(input.workflows, 'workflows').map(normalizeWorkflow);
  const instructions = asArray(input.instructions, 'instructions').map(normalizeInstruction);
  const models = asArray(input.models, 'models').map(normalizeModel);
  const providers = asArray(input.providers, 'providers').map(normalizeProvider);
  const mcpServers = asArray(input.mcpServers, 'mcpServers').map(normalizeMcpServer);

  assertUnique(agents, item => item.nameKey, 'agent nameKey');
  assertUnique(skills, item => item.nameKey, 'skill nameKey');
  assertUnique(workflows, item => item.nameKey, 'workflow nameKey');
  assertUnique(instructions, item => item.nameKey, 'instruction nameKey');
  assertUnique(models, item => item.modelKey, 'modelKey');
  assertUnique(providers, item => item.name, 'provider');
  assertUnique(mcpServers, item => item.nameKey, 'MCP server nameKey');

  const agentKeys = new Set(agents.map(item => item.nameKey));
  const skillKeys = new Set(skills.map(item => item.nameKey));
  const modelKeys = new Set(models.map(item => item.modelKey));
  const providerNames = new Set(providers.map(item => item.name));

  if (settings.defaultAgentKey !== null && !agentKeys.has(settings.defaultAgentKey)) {
    throw new HttpError(400, `Default agent ${settings.defaultAgentKey} does not exist.`);
  }
  if (settings.defaultModelKey !== null && !modelKeys.has(settings.defaultModelKey)) {
    throw new HttpError(400, `Default model ${settings.defaultModelKey} does not exist.`);
  }
  for (const name of [...settings.enabledProviders, ...settings.disabledProviders]) {
    if (!providerNames.has(name)) throw new HttpError(400, `Provider ${name} does not exist.`);
  }
  for (const model of models) {
    if (!providerNames.has(model.provider)) throw new HttpError(400, `Model ${model.modelKey} references missing provider ${model.provider}.`);
  }
  for (const agent of agents) {
    if (agent.modelKey !== null && !modelKeys.has(agent.modelKey)) {
      throw new HttpError(400, `Agent ${agent.nameKey} references missing model ${agent.modelKey}.`);
    }
    for (const link of agent.skillLinks) {
      if (!skillKeys.has(link.skillKey)) {
        throw new HttpError(400, `Agent ${agent.nameKey} references missing skill ${link.skillKey}.`);
      }
    }
    for (const permission of agent.permissions) {
      if (permission.tool === 'skill' && permission.pattern && !skillKeys.has(permission.pattern)) {
        throw new HttpError(400, `Agent ${agent.nameKey} permission references missing skill ${permission.pattern}.`);
      }
    }
  }

  agents.sort((a, b) => a.nameKey.localeCompare(b.nameKey));
  skills.sort((a, b) => a.nameKey.localeCompare(b.nameKey));
  workflows.sort((a, b) => a.nameKey.localeCompare(b.nameKey));
  instructions.sort((a, b) => a.nameKey.localeCompare(b.nameKey));
  models.sort((a, b) => a.modelKey.localeCompare(b.modelKey));
  providers.sort((a, b) => a.name.localeCompare(b.name));
  mcpServers.sort((a, b) => a.nameKey.localeCompare(b.nameKey));

  return { settings, agents, skills, workflows, instructions, models, providers, mcpServers };
}
