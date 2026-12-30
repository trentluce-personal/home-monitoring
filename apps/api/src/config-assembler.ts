import { createHash } from 'node:crypto';
import type {
  AgentFile,
  AgentPermission,
  ConfigBundle,
  ConfigFile,
  ConfigPermission,
  ConfigSkillLink,
  SkillFile,
  SkillResource,
  WorkflowFile,
  InstructionFile,
} from './config-store.ts';

export function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function yamlDoubleQuote(value: string): string {
  return '"' + value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t') + '"';
}

function needsYamlQuote(value: string): boolean {
  if (value === '') return true;
  if (/:\s/.test(value) || /\s#/.test(value) || /[\n\r\t]/.test(value)) return true;
  if (/^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(value)) return true;
  if (/\s$/.test(value)) return true;
  if (value === 'true' || value === 'false' || value === 'null' || value === '~' || /^-?\d+(?:\.\d+)?$/.test(value)) return true;
  return false;
}

function agentDescription(value: string): string {
  return needsYamlQuote(value) ? yamlDoubleQuote(value) : value;
}

function skillDescription(value: string): string {
  if (!needsYamlQuote(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  return yamlDoubleQuote(value);
}

function yamlToolKey(tool: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(tool) ? tool : yamlDoubleQuote(tool);
}

function yamlPatternKey(tool: string, pattern: string): string {
  if (tool === 'skill') {
    return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(pattern) ? pattern : yamlDoubleQuote(pattern);
  }
  return yamlDoubleQuote(pattern);
}

function renderSkillKey(agentNameKey: string, skillKey: string, index: number): string {
  if (index === 0 && (
    (agentNameKey === 'backlog-steward' && skillKey === 'forge-backlog')
    || (agentNameKey === 'dispatcher' && skillKey === 'feature-dispatch')
  )) {
    return yamlDoubleQuote(skillKey);
  }
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(skillKey) ? skillKey : yamlDoubleQuote(skillKey);
}

function renderPermissionBlock(
  agentNameKey: string,
  permissions: AgentPermission[],
  skillLinks: ConfigSkillLink[],
): string[] {
  const sorted = [...permissions].sort((a, b) => a.order - b.order);
  const lines: string[] = [];
  let skillRendered = false;

  // Skill grant content comes from ALLOWS_SKILL (allow-only); any AgentPermission
  // skill row only anchors the block's position in the frontmatter.
  const renderSkillBlock = () => {
    const links = [...skillLinks].sort((a, b) => a.order - b.order);
    if (links.length) {
      lines.push('  skill:');
      links.forEach((link, index) => {
        lines.push(`    ${renderSkillKey(agentNameKey, link.skillKey, index)}: allow`);
      });
      return;
    }
    const skillRows = sorted.filter(row => row.tool === 'skill' && row.pattern);
    if (skillRows.length) {
      lines.push('  skill:');
      skillRows.forEach((row, index) => {
        lines.push(`    ${renderSkillKey(agentNameKey, row.pattern!, index)}: ${row.decision}`);
      });
    }
  };

  const groups = new Map<string, AgentPermission[]>();
  for (const row of sorted) {
    if (row.tool === 'skill') continue;
    const list = groups.get(row.tool) ?? [];
    list.push(row);
    groups.set(row.tool, list);
  }

  for (const row of sorted) {
    if (row.tool === 'skill') {
      if (!skillRendered) {
        renderSkillBlock();
        skillRendered = true;
      }
      continue;
    }
    const rows = groups.get(row.tool);
    if (!rows || rows.length === 0) continue;
    groups.delete(row.tool);
    const first = rows[0]!;
    const mapRows = rows.filter(item => item.pattern !== undefined);
    if (rows.length === 1 && first.pattern === undefined) {
      lines.push(`  ${yamlToolKey(first.tool)}: ${first.decision}`);
    } else if (mapRows.length) {
      lines.push(`  ${yamlToolKey(first.tool)}:`);
      for (const item of mapRows) {
        lines.push(`    ${yamlPatternKey(item.tool, item.pattern!)}: ${item.decision}`);
      }
    } else {
      lines.push(`  ${yamlToolKey(first.tool)}: ${first.decision}`);
    }
  }
  if (!skillRendered && (skillLinks.length || sorted.some(row => row.tool === 'skill'))) {
    renderSkillBlock();
  }
  return lines;
}

export function assembleAgentFile(
  agent: AgentFile,
  permissions: AgentPermission[],
  skillLinks: ConfigSkillLink[],
): string {
  const lines = [
    '---',
    `description: ${agentDescription(agent.description)}`,
    `mode: ${agent.mode}`,
    'permission:',
    ...renderPermissionBlock(agent.nameKey, permissions, skillLinks),
    '---',
  ];
  return `${lines.join('\n')}\n\n${agent.body}`;
}

export function assembleSkillFiles(skill: SkillFile, resources: SkillResource[]): ConfigFile[] {
  const front = [
    '---',
    `name: ${skill.name}`,
    `description: ${skillDescription(skill.description)}`,
    '---',
  ].join('\n');
  const files: ConfigFile[] = [{
    path: 'SKILL.md',
    content: `${front}\n\n${skill.body}`,
    hash: '',
  }];
  for (const resource of [...resources].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    files.push({ path: resource.path, content: resource.content, hash: '' });
  }
  return files.map(file => ({ ...file, hash: sha256(file.content) }));
}

export function assembleWorkflowFile(workflow: WorkflowFile): string {
  return workflow.body;
}

export function assembleInstructionFile(instruction: InstructionFile): string {
  return instruction.body;
}

function renderPermissionObject(permissions: Array<AgentPermission | ConfigPermission>): Record<string, unknown> {
  const sorted = [...permissions].sort((a, b) => a.order - b.order);
  const result: Record<string, unknown> = {};
  for (const row of sorted) {
    if (row.pattern === undefined) {
      result[row.tool] = row.decision;
      continue;
    }
    const existing = result[row.tool];
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      (existing as Record<string, unknown>)[row.pattern] = row.decision;
    } else {
      result[row.tool] = { [row.pattern]: row.decision };
    }
  }
  return result;
}

function builtinOrder(nameKey: string): number {
  const index = ['build', 'plan', 'explore'].indexOf(nameKey);
  return index === -1 ? 3 : index;
}

function renderJson(value: unknown, indent: number, parentKey?: string): string {
  const pad = ' '.repeat(indent);
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (parentKey === 'enabled_providers' || parentKey === 'disabled_providers') {
      return `[${value.map(item => renderJson(item, 0)).join(', ')}]`;
    }
    const nextPad = ' '.repeat(indent + 2);
    return `[\n${value.map(item => `${nextPad}${renderJson(item, indent + 2)}`).join(',\n')}\n${pad}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    if (entries.length === 0) return '{}';
    const nextPad = ' '.repeat(indent + 2);
    return `{\n${entries.map(([key, item]) => `${nextPad}${JSON.stringify(key)}: ${renderJson(item, indent + 2, key)}`).join(',\n')}\n${pad}}`;
  }
  return 'null';
}

export function assembleOpenCodeConfig(bundle: ConfigBundle): string {
  const { settings } = bundle;
  const config: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
  };
  if (settings.defaultAgentKey) config.default_agent = settings.defaultAgentKey;
  if (settings.defaultModelKey) config.model = settings.defaultModelKey;
  config.enabled_providers = [...settings.enabledProviders].sort();
  config.disabled_providers = [...settings.disabledProviders].sort();
  config.share = settings.share;
  config.compaction = {
    auto: settings.compactionAuto,
    prune: settings.compactionPrune,
    tail_turns: settings.compactionTailTurns,
    preserve_recent_tokens: settings.compactionPreserveRecentTokens,
    reserved: settings.compactionReserved,
  };
  config.tool_output = {
    max_lines: settings.toolOutputMaxLines,
    max_bytes: settings.toolOutputMaxBytes,
  };
  config.plugin = [...settings.plugins];

  if (settings.permissions.length) {
    config.permission = renderPermissionObject(settings.permissions);
  }

  const builtins = bundle.agents
    .filter(agent => agent.builtin)
    .sort((a, b) => builtinOrder(a.nameKey) - builtinOrder(b.nameKey) || a.nameKey.localeCompare(b.nameKey));
  const modeled = bundle.agents
    .filter(agent => !agent.builtin && agent.modelKey)
    .sort((a, b) => a.nameKey.localeCompare(b.nameKey));
  const agentBlock: Record<string, unknown> = {};
  for (const agent of [...builtins, ...modeled]) {
    const entry: Record<string, unknown> = {};
    if (agent.builtin && agent.permissions.length) {
      entry.permission = renderPermissionObject(agent.permissions);
    }
    if (agent.modelKey) entry.model = agent.modelKey;
    if (Object.keys(entry).length) agentBlock[agent.nameKey] = entry;
  }
  if (Object.keys(agentBlock).length) config.agent = agentBlock;

  if (bundle.mcpServers.length) {
    const servers: Record<string, unknown> = {};
    for (const server of [...bundle.mcpServers].sort((a, b) => b.nameKey.localeCompare(a.nameKey))) {
      const entry: Record<string, unknown> = { type: server.type };
      if (server.type === 'remote') entry.url = server.url ?? '';
      else entry.command = server.command ?? [];
      entry.oauth = server.oauth;
      if (server.headers.length) {
        const headers: Record<string, unknown> = {};
        for (const header of [...server.headers].sort((a, b) => a.order - b.order)) {
          headers[header.name] = header.valueTemplate;
        }
        entry.headers = headers;
      }
      servers[server.nameKey] = entry;
    }
    config.mcp = { servers };
  }

  return `${renderJson(config, 0)}\n`;
}

export function assembleAllFiles(bundle: ConfigBundle): ConfigFile[] {
  const files: ConfigFile[] = [];
  for (const agent of bundle.agents) {
    if (agent.builtin) continue;
    const content = assembleAgentFile(agent, agent.permissions, agent.skillLinks);
    files.push({ path: `agents/${agent.nameKey}.md`, content, hash: sha256(content) });
  }
  for (const skill of bundle.skills) {
    for (const file of assembleSkillFiles(skill, skill.resources)) {
      files.push({
        path: `skills/${skill.nameKey}/${file.path}`,
        content: file.content,
        hash: file.hash,
      });
    }
  }
  for (const workflow of bundle.workflows) {
    const content = assembleWorkflowFile(workflow);
    files.push({ path: `workflows/${workflow.nameKey}.md`, content, hash: sha256(content) });
  }
  for (const instruction of bundle.instructions) {
    const path = instruction.nameKey === 'AGENTS' ? 'AGENTS.md' : `${instruction.nameKey}.md`;
    const content = assembleInstructionFile(instruction);
    files.push({ path, content, hash: sha256(content) });
  }
  const configContent = assembleOpenCodeConfig(bundle);
  files.push({ path: 'opencode.json', content: configContent, hash: sha256(configContent) });
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
