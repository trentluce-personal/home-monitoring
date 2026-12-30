import { parse as parseYaml } from 'yaml';
import { HttpError } from './validation.ts';
import {
  configModes,
  configDecisions,
  normalizeConfigBundle,
  validateHeaderTemplate,
  validateModelKey,
  validateNameKey,
  validateProviderName,
  validateResourcePath,
} from './config-validate.ts';
import type {
  AgentBundle,
  AgentPermission,
  ConfigBundle,
  ConfigDecision,
  ConfigPermission,
  ConfigSkillLink,
  InstructionFile,
  McpHeader,
  McpServerBundle,
  Model,
  Provider,
  SkillBundle,
  SkillResource,
  WorkflowFile,
} from './config-store.ts';

interface ParsedPermissionRow {
  tool: string;
  pattern?: string;
  decision: ConfigDecision;
  order: number;
}

interface ParsedPermissions {
  rows: ParsedPermissionRow[];
  skillLinks: ConfigSkillLink[];
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, `${field} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function parseDecision(value: unknown, field: string): ConfigDecision {
  if (typeof value !== 'string' || !configDecisions.includes(value as ConfigDecision)) {
    throw new HttpError(400, `${field} must be allow, deny, or ask.`);
  }
  return value as ConfigDecision;
}

function parsePermissionMap(value: unknown, field: string): ParsedPermissions {
  const rows: ParsedPermissionRow[] = [];
  const skillLinks: ConfigSkillLink[] = [];
  if (value === undefined || value === null) return { rows, skillLinks };
  const map = asRecord(value, field);
  let order = 0;
  for (const [tool, toolValue] of Object.entries(map)) {
    if (!tool || tool.length > 200) throw new HttpError(400, `${field} contains an invalid tool key.`);
    if (typeof toolValue === 'string') {
      rows.push({ tool, decision: parseDecision(toolValue, `${field}.${tool}`), order: order++ });
      continue;
    }
    const patterns = asRecord(toolValue, `${field}.${tool}`);
    if (tool === 'skill') {
      const seen = new Set<string>();
      let skillOrder = 0;
      for (const [skillKey, decisionValue] of Object.entries(patterns)) {
        const key = validateNameKey(skillKey, `${field}.skill.${skillKey}`, { lowercase: true });
        if (seen.has(key)) throw new HttpError(400, `Duplicate skill permission ${key}.`);
        seen.add(key);
        const parsedDecision = parseDecision(decisionValue, `${field}.skill.${key}`);
        if (parsedDecision !== 'allow') {
          throw new HttpError(400, `${field}.skill.${key} must be allow; skill grants are allow-only in v0.`);
        }
        rows.push({ tool, pattern: key, decision: parsedDecision, order: order++ });
        skillLinks.push({ skillKey: key, order: skillOrder++ });
      }
      continue;
    }
    for (const [pattern, decisionValue] of Object.entries(patterns)) {
      if (!pattern || pattern.length > 500) throw new HttpError(400, `${field}.${tool} contains an invalid pattern.`);
      rows.push({
        tool,
        pattern,
        decision: parseDecision(decisionValue, `${field}.${tool}.${pattern}`),
        order: order++,
      });
    }
  }
  return { rows, skillLinks };
}

function splitFrontmatter(content: string, label: string): { data: Record<string, unknown>; body: string } {
  if (!content.startsWith('---\n')) throw new HttpError(400, `${label} must start with YAML frontmatter.`);
  const rest = content.slice(4);
  const match = /^([\s\S]*?)\n---\n/.exec(rest);
  if (!match) throw new HttpError(400, `${label} has unterminated YAML frontmatter.`);
  let data: unknown;
  try {
    data = parseYaml(match[1]!);
  } catch {
    throw new HttpError(400, `${label} has invalid YAML frontmatter.`);
  }
  const body = rest.slice(match[0].length).replace(/^\n/, '');
  return { data: asRecord(data, `${label} frontmatter`), body };
}

function firstHeading(content: string): string | null {
  const match = /^#\s+(.+?)\s*$/m.exec(content);
  return match ? match[1]!.trim() : null;
}

function safePath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) {
    throw new HttpError(400, 'Seed file path must be a nonempty relative path.');
  }
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    throw new HttpError(400, `Unsafe seed file path: ${value}`);
  }
  const segments = value.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new HttpError(400, `Unsafe seed file path: ${value}`);
  }
  return value;
}

export function parseSeedFiles(value: unknown): ConfigBundle {
  if (!Array.isArray(value)) throw new HttpError(400, 'files must be an array.');
  if (value.length > 1000) throw new HttpError(400, 'files contains too many entries.');

  const files = new Map<string, string>();
  for (let index = 0; index < value.length; index += 1) {
    const item = asRecord(value[index], `files[${index}]`);
    const path = safePath(item.path);
    if (typeof item.content !== 'string' || item.content.length > 2_000_000) {
      throw new HttpError(400, `files[${index}].content must be a string of at most 2000000 characters.`);
    }
    if (files.has(path)) throw new HttpError(400, `Duplicate seed file path: ${path}`);
    files.set(path, item.content.replace(/\r\n/g, '\n'));
  }

  const agents = new Map<string, AgentBundle>();
  const skills = new Map<string, SkillBundle>();
  const skillResources = new Map<string, SkillResource[]>();
  const workflows: WorkflowFile[] = [];
  const instructions: InstructionFile[] = [];
  let opencodeRaw: Record<string, unknown> | null = null;

  for (const [path, content] of files) {
    if (path === 'AGENTS.md') {
      instructions.push({
        id: '',
        nameKey: 'AGENTS',
        body: content,
        createdAt: '',
        updatedAt: '',
      });
      continue;
    }
    if (path === 'opencode.json') {
      try {
        opencodeRaw = asRecord(JSON.parse(content), 'opencode.json');
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, 'opencode.json must contain valid JSON.');
      }
      continue;
    }
    const agentMatch = /^agents\/([^/]+)\.md$/.exec(path);
    if (agentMatch) {
      const name = validateNameKey(agentMatch[1]!, `Agent filename ${path}`, { lowercase: true });
      const { data, body } = splitFrontmatter(content, path);
      if (typeof data.description !== 'string') throw new HttpError(400, `${path} frontmatter description must be a string.`);
      if (typeof data.mode !== 'string' || !configModes.includes(data.mode as (typeof configModes)[number])) {
        throw new HttpError(400, `${path} frontmatter mode must be primary or subagent.`);
      }
      const parsed = parsePermissionMap(data.permission, `${path} permission`);
      const permissions: AgentPermission[] = parsed.rows.map(row => ({
        id: '',
        agentFileId: '',
        tool: row.tool,
        ...(row.pattern === undefined ? {} : { pattern: row.pattern }),
        decision: row.decision,
        order: row.order,
        createdAt: '',
        updatedAt: '',
      }));
      agents.set(name, {
        id: '',
        name,
        nameKey: name,
        description: data.description,
        mode: data.mode as AgentBundle['mode'],
        body,
        builtin: false,
        createdAt: '',
        updatedAt: '',
        permissions,
        skillLinks: parsed.skillLinks,
        modelKey: null,
      });
      continue;
    }
    const skillMainMatch = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (skillMainMatch) {
      const dir = validateNameKey(skillMainMatch[1]!, `Skill directory ${path}`, { lowercase: true });
      const { data, body } = splitFrontmatter(content, path);
      if (typeof data.name !== 'string' || data.name !== dir) {
        throw new HttpError(400, `${path} frontmatter name must match the skill directory.`);
      }
      if (typeof data.description !== 'string') throw new HttpError(400, `${path} frontmatter description must be a string.`);
      skills.set(dir, {
        id: '',
        name: data.name,
        nameKey: dir,
        description: data.description,
        body,
        createdAt: '',
        updatedAt: '',
        resources: [],
      });
      continue;
    }
    const resourceMatch = /^skills\/([^/]+)\/(.+)$/.exec(path);
    if (resourceMatch) {
      const dir = validateNameKey(resourceMatch[1]!, `Skill directory ${path}`, { lowercase: true });
      const relative = validateResourcePath(resourceMatch[2]!, `Skill resource ${path}`);
      const list = skillResources.get(dir) ?? [];
      list.push({
        id: '',
        skillFileId: '',
        path: relative,
        content,
        createdAt: '',
        updatedAt: '',
      });
      skillResources.set(dir, list);
      continue;
    }
    const workflowMatch = /^workflows\/([^/]+)\.md$/.exec(path);
    if (workflowMatch) {
      const nameKey = validateNameKey(workflowMatch[1]!, `Workflow filename ${path}`);
      workflows.push({
        id: '',
        nameKey,
        title: firstHeading(content) ?? nameKey,
        body: content,
        createdAt: '',
        updatedAt: '',
      });
      continue;
    }
    throw new HttpError(400, `Unsupported seed file path: ${path}`);
  }

  for (const [dir, resources] of skillResources) {
    const skill = skills.get(dir);
    if (!skill) throw new HttpError(400, `Skill resource ${dir} is missing skills/${dir}/SKILL.md.`);
    skill.resources = resources.sort((a, b) => a.path.localeCompare(b.path));
  }
  if (!opencodeRaw) throw new HttpError(400, 'Seed must include opencode.json.');

  const allowedTopLevel = new Set([
    '$schema', 'default_agent', 'model', 'enabled_providers', 'disabled_providers',
    'share', 'compaction', 'tool_output', 'plugin', 'permission', 'agent', 'mcp',
  ]);
  for (const key of Object.keys(opencodeRaw)) {
    if (!allowedTopLevel.has(key)) throw new HttpError(400, `Unsupported opencode.json field: ${key}`);
  }

  const providers = new Map<string, Provider>();
  const models = new Map<string, Model>();
  const addProvider = (name: unknown, field: string): string => {
    const providerName = validateProviderName(name, field);
    if (!providers.has(providerName)) {
      providers.set(providerName, {
        id: '',
        name: providerName,
        displayName: providerName,
        createdAt: '',
        updatedAt: '',
      });
    }
    return providerName;
  };
  const addModel = (value: unknown, field: string): string => {
    const modelKey = validateModelKey(value, field);
    if (!models.has(modelKey)) {
      const slash = modelKey.indexOf('/');
      const provider = addProvider(modelKey.slice(0, slash), `${field} provider`);
      const modelId = modelKey.slice(slash + 1);
      models.set(modelKey, {
        id: '',
        modelKey,
        provider,
        modelId,
        displayName: modelId,
        createdAt: '',
        updatedAt: '',
      });
    }
    return modelKey;
  };

  const enabledProviders = opencodeRaw.enabled_providers === undefined
    ? []
    : (() => {
        if (!Array.isArray(opencodeRaw.enabled_providers)) throw new HttpError(400, 'enabled_providers must be an array.');
        return opencodeRaw.enabled_providers.map((item, index) => addProvider(item, `enabled_providers[${index}]`));
      })();
  const disabledProviders = opencodeRaw.disabled_providers === undefined
    ? []
    : (() => {
        if (!Array.isArray(opencodeRaw.disabled_providers)) throw new HttpError(400, 'disabled_providers must be an array.');
        return opencodeRaw.disabled_providers.map((item, index) => addProvider(item, `disabled_providers[${index}]`));
      })();

  const defaultModelKey = opencodeRaw.model === undefined ? null : addModel(opencodeRaw.model, 'model');
  const defaultAgentKey = opencodeRaw.default_agent === undefined
    ? null
    : validateNameKey(opencodeRaw.default_agent, 'default_agent', { lowercase: true });

  const configPermissions: ConfigPermission[] = opencodeRaw.permission === undefined
    ? []
    : parsePermissionMap(opencodeRaw.permission, 'permission').rows.map(row => ({
        id: '',
        configId: '',
        tool: row.tool,
        ...(row.pattern === undefined ? {} : { pattern: row.pattern }),
        decision: row.decision,
        order: row.order,
        createdAt: '',
        updatedAt: '',
      }));

  if (opencodeRaw.agent !== undefined) {
    const agentBlock = asRecord(opencodeRaw.agent, 'agent');
    for (const [agentKeyRaw, agentValueRaw] of Object.entries(agentBlock)) {
      const agentKey = validateNameKey(agentKeyRaw, `agent.${agentKeyRaw}`, { lowercase: true });
      const entry = asRecord(agentValueRaw, `agent.${agentKey}`);
      for (const key of Object.keys(entry)) {
        if (key !== 'permission' && key !== 'model') {
          throw new HttpError(400, `Unsupported agent.${agentKey} field: ${key}`);
        }
      }
      const modelKey = entry.model === undefined ? null : addModel(entry.model, `agent.${agentKey}.model`);
      const builtinNames = ['build', 'plan', 'explore'];
      if (builtinNames.includes(agentKey)) {
        const parsed = parsePermissionMap(entry.permission, `agent.${agentKey}.permission`);
        agents.set(agentKey, {
          id: '',
          name: agentKey,
          nameKey: agentKey,
          description: '',
          mode: 'primary',
          body: '',
          builtin: true,
          createdAt: '',
          updatedAt: '',
          permissions: parsed.rows.map(row => ({
            id: '',
            agentFileId: '',
            tool: row.tool,
            ...(row.pattern === undefined ? {} : { pattern: row.pattern }),
            decision: row.decision,
            order: row.order,
            createdAt: '',
            updatedAt: '',
          })),
          skillLinks: parsed.skillLinks,
          modelKey,
        });
        continue;
      }
      const agent = agents.get(agentKey);
      if (!agent) throw new HttpError(400, `agent.${agentKey} does not match a markdown agent file.`);
      if (entry.permission !== undefined) {
        throw new HttpError(400, `agent.${agentKey} permission overrides must live in the markdown frontmatter.`);
      }
      agent.modelKey = modelKey;
    }
  }

  const mcpServers: McpServerBundle[] = [];
  if (opencodeRaw.mcp !== undefined) {
    const mcp = asRecord(opencodeRaw.mcp, 'mcp');
    for (const key of Object.keys(mcp)) {
      if (key !== 'servers') throw new HttpError(400, `Unsupported mcp field: ${key}`);
    }
    if (mcp.servers !== undefined) {
      const servers = asRecord(mcp.servers, 'mcp.servers');
      for (const [serverKeyRaw, serverValueRaw] of Object.entries(servers)) {
        const serverKey = validateNameKey(serverKeyRaw, `mcp.servers.${serverKeyRaw}`, { lowercase: true });
        const server = asRecord(serverValueRaw, `mcp.servers.${serverKey}`);
        for (const key of Object.keys(server)) {
          if (!['type', 'url', 'command', 'oauth', 'headers'].includes(key)) {
            throw new HttpError(400, `Unsupported mcp.servers.${serverKey} field: ${key}`);
          }
        }
        if (server.type !== 'remote' && server.type !== 'local') {
          throw new HttpError(400, `mcp.servers.${serverKey}.type must be remote or local.`);
        }
        let url: string | undefined;
        let command: string[] | undefined;
        if (server.type === 'remote') {
          if (typeof server.url !== 'string' || !/^https?:\/\//.test(server.url)) {
            throw new HttpError(400, `mcp.servers.${serverKey}.url must be an http(s) URL.`);
          }
          url = server.url;
        } else {
          if (!Array.isArray(server.command) || server.command.length === 0 || server.command.some(item => typeof item !== 'string' || !item)) {
            throw new HttpError(400, `mcp.servers.${serverKey}.command must be a nonempty string array.`);
          }
          command = server.command as string[];
        }
        if (server.oauth !== undefined && typeof server.oauth !== 'boolean') {
          throw new HttpError(400, `mcp.servers.${serverKey}.oauth must be a boolean.`);
        }
        const headers: McpHeader[] = [];
        if (server.headers !== undefined) {
          const headerMap = asRecord(server.headers, `mcp.servers.${serverKey}.headers`);
          let order = 0;
          const seen = new Set<string>();
          for (const [headerName, headerValue] of Object.entries(headerMap)) {
            if (!headerName || headerName.length > 200 || !/^[A-Za-z0-9-]+$/.test(headerName)) {
              throw new HttpError(400, `mcp.servers.${serverKey}.headers has an invalid header name.`);
            }
            if (seen.has(headerName.toLowerCase())) {
              throw new HttpError(400, `Duplicate MCP header ${headerName}.`);
            }
            seen.add(headerName.toLowerCase());
            headers.push({
              id: '',
              mcpServerId: '',
              name: headerName,
              valueTemplate: validateHeaderTemplate(headerValue, `mcp.servers.${serverKey}.headers.${headerName}`),
              order: order++,
              createdAt: '',
              updatedAt: '',
            });
          }
        }
        mcpServers.push({
          id: '',
          nameKey: serverKey,
          name: serverKey,
          type: server.type,
          ...(url === undefined ? {} : { url }),
          ...(command === undefined ? {} : { command }),
          oauth: server.oauth === true,
          createdAt: '',
          updatedAt: '',
          headers,
        });
      }
    }
  }

  const compaction = opencodeRaw.compaction === undefined ? {} : asRecord(opencodeRaw.compaction, 'compaction');
  const toolOutput = opencodeRaw.tool_output === undefined ? {} : asRecord(opencodeRaw.tool_output, 'tool_output');
  const plugins = opencodeRaw.plugin === undefined
    ? []
    : (() => {
        if (!Array.isArray(opencodeRaw.plugin) || opencodeRaw.plugin.some(item => typeof item !== 'string')) {
          throw new HttpError(400, 'plugin must be a string array.');
        }
        return opencodeRaw.plugin as string[];
      })();

  const settings = {
    id: '',
    share: opencodeRaw.share,
    compactionAuto: compaction.auto,
    compactionPrune: compaction.prune,
    compactionTailTurns: compaction.tail_turns,
    compactionPreserveRecentTokens: compaction.preserve_recent_tokens,
    compactionReserved: compaction.reserved,
    toolOutputMaxLines: toolOutput.max_lines,
    toolOutputMaxBytes: toolOutput.max_bytes,
    plugins,
    permissions: configPermissions,
    defaultAgentKey,
    defaultModelKey,
    enabledProviders,
    disabledProviders,
    createdAt: '',
    updatedAt: '',
  };

  return normalizeConfigBundle({
    settings,
    agents: [...agents.values()],
    skills: [...skills.values()],
    workflows,
    instructions,
    models: [...models.values()],
    providers: [...providers.values()],
    mcpServers,
  });
}
