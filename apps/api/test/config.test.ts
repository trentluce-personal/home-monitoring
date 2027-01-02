import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { SecretsService } from '../src/secrets.ts';
import { ConfigService } from '../src/config-service.ts';
import { assembleAgentFile, assembleOpenCodeConfig, assembleSkillFiles, assembleWorkflowFile, assembleInstructionFile, sha256 } from '../src/config-assembler.ts';
import { normalizeConfigBundle } from '../src/config-validate.ts';
import { configSchemaStatements } from '../src/config-schema.ts';
import { HttpError } from '../src/validation.ts';
import { MemorySecrets } from './helpers.ts';
import { MemoryConfigPersistence } from './config-fake.ts';
import { assert } from './expected-v3.ts';

const fixtureRoot = fileURLToPath(new URL('./fixtures/opencode-config/', import.meta.url));

async function walk(base: string, relative = ''): Promise<string[]> {
  const entries = await readdir(join(base, relative), { withFileTypes: true });
  const paths: string[] = [];
  for (const entry of entries) {
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) paths.push(...await walk(base, next));
    else paths.push(next);
  }
  return paths;
}

async function fixtureFiles(): Promise<Array<{ path: string; content: string }>> {
  const paths = (await walk(fixtureRoot)).sort();
  return Promise.all(paths.map(async path => ({
    path,
    content: await readFile(join(fixtureRoot, path), 'utf8'),
  })));
}

async function expect400(action: () => unknown): Promise<void> {
  await assert.rejects(
    async () => action(),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
}

async function expect400Message(action: () => unknown, pattern: RegExp): Promise<void> {
  await assert.rejects(
    async () => action(),
    (error: unknown) => error instanceof HttpError && error.status === 400 && pattern.test(error.message),
  );
}

test('golden: seed from config/opencode fixtures and assemble byte-equal files', async () => {
  const files = await fixtureFiles();
  const persistence = new MemoryConfigPersistence();
  const service = new ConfigService(persistence);
  const seeded = await service.seed({ files });

  assert.equal(seeded.counts.agents, 6);
  assert.equal(seeded.counts.builtinAgents, 3);
  assert.equal(seeded.counts.skills, 11);
  assert.equal(seeded.counts.skillResources, 1);
  assert.equal(seeded.counts.workflows, 9);
  assert.equal(seeded.counts.instructions, 1);
  assert.equal(seeded.counts.models, 2);
  assert.equal(seeded.counts.providers, 2);
  assert.equal(seeded.counts.mcpServers, 2);
  assert.equal(seeded.counts.mcpHeaders, 4);
  assert.equal(seeded.counts.configPermissions, 8);
  assert.equal(seeded.counts.softDeleted, 0);

  const bundle = await service.getConfig();
  const dispatcher = bundle.agents.find(agent => agent.nameKey === 'dispatcher');
  assert.ok(dispatcher);
  assert.equal(dispatcher.mode, 'primary');
  assert.deepEqual(dispatcher.skillLinks.map(link => link.skillKey), [
    'feature-dispatch',
    'session-ledger',
    'i-have-adhd',
    'harness-evolution',
  ]);
  assert.equal(dispatcher.modelKey, null);
  const explore = bundle.agents.find(agent => agent.nameKey === 'explore');
  assert.ok(explore);
  assert.equal(explore.builtin, true);
  assert.equal(explore.modelKey, 'deepinfra/deepseek-ai/DeepSeek-V4-Flash-0731');
  const backlogSteward = bundle.agents.find(agent => agent.nameKey === 'backlog-steward');
  assert.equal(backlogSteward?.modelKey, 'deepinfra/deepseek-ai/DeepSeek-V4-Flash-0731');
  assert.equal(bundle.settings.defaultAgentKey, 'dispatcher');
  assert.equal(bundle.settings.defaultModelKey, 'deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017');
  assert.deepEqual(bundle.settings.enabledProviders, ['deepinfra']);
  assert.deepEqual(bundle.settings.disabledProviders, ['github-copilot']);
  const projectPlan = bundle.skills.find(skill => skill.nameKey === 'project-plan');
  assert.equal(projectPlan?.resources[0]?.path, 'template.md');
  const forgeMcp = bundle.mcpServers.find(server => server.nameKey === 'forge');
  assert.equal(forgeMcp?.headers.length, 3);

  const assembled = await service.assembled();
  assert.equal(assembled.files.length, files.length);
  const expected = new Map(files.map(file => [file.path, file.content]));
  for (const file of assembled.files) {
    assert.equal(file.content, expected.get(file.path), `mismatch for ${file.path}`);
    assert.equal(file.hash, sha256(file.content));
  }
  const sortedPaths = assembled.files.map(file => file.path);
  assert.deepEqual(sortedPaths, [...sortedPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.deepEqual(JSON.parse(assembled.files.find(file => file.path === 'opencode.json')!.content), JSON.parse(expected.get('opencode.json')!));
});

test('assembler pure functions render agents, skills, workflows, instructions, and config', async () => {
  const persistence = new MemoryConfigPersistence();
  const service = new ConfigService(persistence);
  await service.seed({ files: await fixtureFiles() });
  const bundle = await service.getConfig();

  const dispatcher = bundle.agents.find(agent => agent.nameKey === 'dispatcher')!;
  const agentFile = assembleAgentFile(dispatcher, dispatcher.permissions, dispatcher.skillLinks);
  assert.match(agentFile, /^---\ndescription: Primary coordinator[^\n]*\nmode: primary\npermission:\n  "\*": deny\n/);
  assert.match(agentFile, /  skill:\n    "feature-dispatch": allow\n    session-ledger: allow\n/);

  const skill = bundle.skills.find(item => item.nameKey === 'i-have-adhd')!;
  const skillFiles = assembleSkillFiles(skill, skill.resources);
  assert.equal(skillFiles[0]?.path, 'SKILL.md');
  assert.match(skillFiles[0]!.content, /^---\nname: i-have-adhd\ndescription: 'Shape output for user: lead/);

  const workflow = bundle.workflows.find(item => item.nameKey === 'feature-delivery')!;
  assert.equal(assembleWorkflowFile(workflow), workflow.body);
  const instruction = bundle.instructions.find(item => item.nameKey === 'AGENTS')!;
  assert.equal(assembleInstructionFile(instruction), instruction.body);

  const config = assembleOpenCodeConfig(bundle);
  assert.match(config, /"enabled_providers": \["deepinfra"\]/);
  assert.match(config, /"plugin": \[\n    "\.\/plugin\/redact\.ts",/);
  assert.equal(config.endsWith('}\n'), true);
});

test('seed is idempotent, updates values, and soft-deletes missing entities', async () => {
  const files = await fixtureFiles();
  const persistence = new MemoryConfigPersistence();
  const service = new ConfigService(persistence);
  await service.seed({ files });
  const firstAssembled = await service.assembled();
  const agentIds = new Map(persistence.agents.map(agent => [agent.nameKey, agent.id]));
  const activeCounts = {
    agents: persistence.agents.length,
    skills: persistence.skills.length,
    workflows: persistence.workflows.length,
  };

  const second = await service.seed({ files });
  assert.equal(second.counts.softDeleted, 0);
  assert.equal(persistence.agents.length, activeCounts.agents);
  assert.equal(persistence.skills.length, activeCounts.skills);
  assert.equal(persistence.workflows.length, activeCounts.workflows);
  for (const agent of persistence.agents) assert.equal(agentIds.get(agent.nameKey), agent.id);
  assert.deepEqual(await service.assembled(), firstAssembled);

  const updated = files.map(file => {
    if (file.path === 'agents/dispatcher.md') {
      return {
        ...file,
        content: file.content.replace(
          'Primary coordinator for features that benefit from scoped workers, one shared contract, and independent verification; read-only in Workbench, full-access in Forge workspaces.',
          'Updated coordinator description.',
        ),
      };
    }
    if (file.path === 'AGENTS.md') return { ...file, content: `${file.content}\nUpdated instruction.\n` };
    return file;
  });
  await service.seed({ files: updated });
  const changedBundle = await service.getConfig();
  const changedDispatcher = changedBundle.agents.find(agent => agent.nameKey === 'dispatcher')!;
  assert.equal(changedDispatcher.description, 'Updated coordinator description.');
  assert.equal(changedDispatcher.id, agentIds.get('dispatcher'));
  assert.match((await service.assembled()).files.find(file => file.path === 'AGENTS.md')!.content, /Updated instruction\./);

  const missing = updated.filter(file => file.path !== 'workflows/pr-delivery.md' && file.path !== 'skills/project-plan/template.md');
  const removed = await service.seed({ files: missing });
  assert.equal(removed.counts.softDeleted, 2);
  const afterRemoval = await service.getConfig();
  assert.equal(afterRemoval.workflows.some(workflow => workflow.nameKey === 'pr-delivery'), false);
  assert.equal(afterRemoval.skills.find(skill => skill.nameKey === 'project-plan')?.resources.length, 0);
  const tombstone = persistence.workflows.find(workflow => workflow.nameKey.startsWith('deleted:'));
  assert.ok(tombstone?.deletedAt);
  assert.equal(tombstone?.title, 'PR delivery workflow');
  const assembledAfterRemoval = await service.assembled();
  assert.equal(assembledAfterRemoval.files.some(file => file.path === 'workflows/pr-delivery.md'), false);
  assert.equal(assembledAfterRemoval.files.some(file => file.path === 'skills/project-plan/template.md'), false);
});

test('validates bundle fields, references, resource paths, and header templates', async () => {
  const persistence = new MemoryConfigPersistence();
  const service = new ConfigService(persistence);
  await service.seed({ files: await fixtureFiles() });
  const base = await service.getConfig();
  const clone = () => JSON.parse(JSON.stringify(base)) as Record<string, any>;

  const badNameKey = clone();
  badNameKey.agents[0].nameKey = 'Bad Key';
  await expect400(() => normalizeConfigBundle(badNameKey));

  const badDecision = clone();
  badDecision.agents[0].permissions[0].decision = 'maybe';
  await expect400(() => normalizeConfigBundle(badDecision));

  const danglingSkill = clone();
  danglingSkill.agents[0].skillLinks[0].skillKey = 'missing-skill';
  await expect400(() => normalizeConfigBundle(danglingSkill));

  const danglingModel = clone();
  danglingModel.agents[0].modelKey = 'deepinfra/missing-model';
  await expect400(() => normalizeConfigBundle(danglingModel));

  const danglingProvider = clone();
  danglingProvider.models[0].provider = 'missing-provider';
  await expect400(() => normalizeConfigBundle(danglingProvider));

  for (const path of ['../escape.md', '/absolute.md', 'nested/../escape.md', 'SKILL.md']) {
    const unsafePath = clone();
    unsafePath.skills[0].resources.push({ path, content: 'x' });
    await expect400(() => normalizeConfigBundle(unsafePath));
  }

  const literalHeader = clone();
  literalHeader.mcpServers[0].headers[0].valueTemplate = 'Bearer literal-secret';
  await expect400(() => normalizeConfigBundle(literalHeader));

  const valid = clone();
  valid.mcpServers[0].headers[0].valueTemplate = 'Bearer {env:TOKEN}';
  valid.skills[0].resources.push({ path: 'nested/guide.md', content: 'guide' });
  const normalized = normalizeConfigBundle(valid);
  assert.equal(normalized.skills.find(skill => skill.nameKey === base.skills[0]!.nameKey)!.resources.some(resource => resource.path === 'nested/guide.md'), true);
});

test('enforces kebab-case agent, skill, and MCP name keys and derives display names', async () => {
  const persistence = new MemoryConfigPersistence();
  const service = new ConfigService(persistence);
  await service.seed({ files: await fixtureFiles() });
  const base = await service.getConfig();
  const clone = () => JSON.parse(JSON.stringify(base)) as Record<string, any>;
  const nameMessage = /must be lowercase letters, digits, or dashes\./;

  for (const invalid of ['Bad', 'bad_name', 'bad.name', 'bad name']) {
    const badAgent = clone();
    badAgent.agents.push({ ...badAgent.agents[0], id: '', nameKey: invalid, name: 'Ignored', skillLinks: [], permissions: [] });
    await expect400Message(() => normalizeConfigBundle(badAgent), nameMessage);

    const badSkill = clone();
    badSkill.skills.push({ ...badSkill.skills[0], id: '', nameKey: invalid, name: 'Ignored', resources: [] });
    await expect400Message(() => normalizeConfigBundle(badSkill), nameMessage);

    const badMcp = clone();
    badMcp.mcpServers.push({ ...badMcp.mcpServers[0], id: '', nameKey: invalid, name: 'Ignored', headers: [] });
    await expect400Message(() => normalizeConfigBundle(badMcp), nameMessage);
  }

  const valid = clone();
  valid.agents.push({
    id: '', nameKey: 'my-agent', name: 'Ignored display name', description: 'desc', mode: 'primary', body: 'body',
    builtin: false, permissions: [], skillLinks: [], modelKey: null,
  });
  valid.skills.push({
    id: '', nameKey: 'my-skill', name: 'Ignored display name', description: 'desc', body: 'body', resources: [],
  });
  valid.mcpServers.push({
    id: '', nameKey: 'my-mcp', name: 'Ignored display name', type: 'remote', url: 'https://example.com/mcp',
    oauth: false, headers: [],
  });
  const normalized = normalizeConfigBundle(valid);
  assert.equal(normalized.agents.find(agent => agent.nameKey === 'my-agent')?.name, 'my-agent');
  assert.equal(normalized.skills.find(skill => skill.nameKey === 'my-skill')?.name, 'my-skill');
  assert.equal(normalized.mcpServers.find(server => server.nameKey === 'my-mcp')?.name, 'my-mcp');
  assert.ok(normalized.workflows.some(workflow => workflow.nameKey === 'INDEX'));
  assert.ok(normalized.instructions.some(instruction => instruction.nameKey === 'AGENTS'));
});

test('rejects non-allow skill permission decisions in seed and PUT validation', async () => {
  const files = await fixtureFiles();
  const service = new ConfigService(new MemoryConfigPersistence());
  const deniedSeed = files.map(file => file.path === 'agents/backlog-steward.md'
    ? { ...file, content: file.content.replace('"forge-backlog": allow', '"forge-backlog": deny') }
    : file);
  await assert.rejects(
    () => service.seed({ files: deniedSeed }),
    (error: unknown) => error instanceof HttpError && error.status === 400 && /skill grants are allow-only/.test(error.message),
  );

  await service.seed({ files });
  const bundle = JSON.parse(JSON.stringify(await service.getConfig())) as Record<string, any>;
  const agent = bundle.agents.find((item: { nameKey: string }) => item.nameKey === 'backlog-steward');
  const skillPermission = agent.permissions.find((permission: { tool: string }) => permission.tool === 'skill');
  skillPermission.decision = 'deny';
  await expect400(() => service.updateConfig(bundle));
});

test('seed rejects unsafe paths, invalid decisions, and literal secret headers', async () => {
  const files = await fixtureFiles();
  const service = new ConfigService(new MemoryConfigPersistence());

  const unsafe = files.map(file => file.path === 'skills/project-plan/SKILL.md'
    ? file
    : file).concat([{ path: 'skills/project-plan/../escape.md', content: 'nope' }]);
  await expect400(() => service.seed({ files: unsafe }));

  const badDecision = files.map(file => file.path === 'agents/dispatcher.md'
    ? { ...file, content: file.content.replace('  "*": deny', '  "*": maybe') }
    : file);
  await expect400(() => service.seed({ files: badDecision }));

  const literalHeader = files.map(file => file.path === 'opencode.json'
    ? { ...file, content: file.content.replace('Bearer {env:GITHUB_MCP_TOKEN}', 'Bearer literal-secret') }
    : file);
  await expect400(() => service.seed({ files: literalHeader }));
});

test('config schema declares all 19 constraints and 4 indexes', () => {
  const constraints = configSchemaStatements.filter(statement => statement.startsWith('CREATE CONSTRAINT'));
  const indexes = configSchemaStatements.filter(statement => statement.startsWith('CREATE RANGE INDEX'));
  assert.equal(constraints.length, 19);
  assert.equal(indexes.length, 4);
  for (const name of [
    'agent_file_id_unique', 'agent_file_name_key_unique', 'agent_permission_id_unique',
    'skill_file_id_unique', 'skill_file_name_key_unique', 'skill_resource_id_unique',
    'model_id_unique', 'model_model_key_unique', 'provider_id_unique', 'provider_name_unique',
    'opencode_config_id_unique', 'mcp_server_id_unique', 'mcp_server_name_key_unique',
    'mcp_header_id_unique', 'workflow_file_id_unique', 'workflow_file_name_key_unique',
    'instruction_file_id_unique', 'instruction_file_name_key_unique', 'config_permission_id_unique',
  ]) {
    assert.match(configSchemaStatements.join('\n'), new RegExp(name));
  }
  for (const name of ['agent_permission_agent_file', 'skill_resource_skill_file', 'mcp_header_mcp_server', 'config_permission_config']) {
    assert.match(configSchemaStatements.join('\n'), new RegExp(name));
  }
});

test('config API routes enforce read:config and write:config and audit writes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-config-'));
  const dbPath = join(directory, 'test.sqlite');
  const backlog = openStore(dbPath, false);
  const secretsPersistence = new MemorySecrets();
  const configPersistence = new MemoryConfigPersistence();
  const secrets = new SecretsService(secretsPersistence, { keyPath: join(directory, 'secrets.key') });
  const defaultToken = (await secrets.createToken({ name: 'default' })).token;
  const readerToken = (await secrets.createToken({ name: 'reader', scopes: ['read:config'] })).token;
  const writerToken = (await secrets.createToken({ name: 'writer', scopes: ['write:config'] })).token;
  const otherToken = (await secrets.createToken({ name: 'other', scopes: ['read:backlog'] })).token;
  const server = createApp({
    dbPath,
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: { ...backlog, secrets: secretsPersistence, config: configPersistence },
    env: { AUTH_MODE: 'off' },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });

  async function request(path: string, method = 'GET', body?: unknown, token?: string) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
  }

  const files = await fixtureFiles();
  assert.equal((await request('/api/agent/config/seed', 'POST', { files }, otherToken)).status, 403);
  assert.equal((await request('/api/agent/config/seed', 'POST', { files }, readerToken)).status, 403);
  assert.equal((await request('/api/agent/config/seed', 'POST', { files }, defaultToken)).status, 403);
  const seeded = await request('/api/agent/config/seed', 'POST', { files }, writerToken);
  assert.equal(seeded.status, 200);
  assert.equal(seeded.data.counts.agents, 6);

  assert.equal((await request('/api/agent/config', 'GET', undefined, otherToken)).status, 403);
  assert.equal((await request('/api/agent/config', 'GET', undefined, defaultToken)).status, 200);
  assert.equal((await request('/api/agent/config', 'GET', undefined, writerToken)).status, 200);
  assert.equal((await request('/api/agent/config/assembled', 'GET', undefined, defaultToken)).status, 200);
  assert.equal((await request('/api/agent/config/assembled', 'GET', undefined, writerToken)).status, 200);

  const bundle = (await request('/api/agent/config', 'GET', undefined, defaultToken)).data;
  const updated = JSON.parse(JSON.stringify(bundle));
  updated.instructions[0].body = `${updated.instructions[0].body}\nAPI update.\n`;
  assert.equal((await request('/api/agent/config', 'PUT', updated, defaultToken)).status, 403);
  assert.equal((await request('/api/agent/config', 'PUT', updated, readerToken)).status, 403);
  const put = await request('/api/agent/config', 'PUT', updated, writerToken);
  assert.equal(put.status, 200);
  assert.equal(put.data.config.instructions[0].body.endsWith('API update.\n'), true);
  assert.equal(put.data.counts.instructions, 1);

  const assembled = await request('/api/agent/config/assembled', 'GET', undefined, defaultToken);
  assert.equal(assembled.data.files.find((file: { path: string }) => file.path === 'AGENTS.md').content.endsWith('API update.\n'), true);

  const withoutWorkflow = JSON.parse(JSON.stringify(bundle));
  withoutWorkflow.workflows = withoutWorkflow.workflows.filter((workflow: { nameKey: string }) => workflow.nameKey !== 'pr-delivery');
  const upsertOnly = await request('/api/agent/config', 'PUT', withoutWorkflow, writerToken);
  assert.equal(upsertOnly.status, 200);
  assert.equal(upsertOnly.data.config.workflows.some((workflow: { nameKey: string }) => workflow.nameKey === 'pr-delivery'), true);
  const replaced = await request('/api/agent/config?replace=true', 'PUT', withoutWorkflow, writerToken);
  assert.equal(replaced.status, 200);
  assert.equal(replaced.data.config.workflows.some((workflow: { nameKey: string }) => workflow.nameKey === 'pr-delivery'), false);

  const invalid = JSON.parse(JSON.stringify(bundle));
  invalid.agents[0].permissions[0].decision = 'maybe';
  assert.equal((await request('/api/agent/config', 'PUT', invalid, writerToken)).status, 400);

  const deniedSkill = JSON.parse(JSON.stringify(bundle));
  const steward = deniedSkill.agents.find((item: { nameKey: string }) => item.nameKey === 'backlog-steward');
  steward.permissions.find((permission: { tool: string }) => permission.tool === 'skill').decision = 'deny';
  const deniedResponse = await request('/api/agent/config', 'PUT', deniedSkill, writerToken);
  assert.equal(deniedResponse.status, 400);
  assert.match(deniedResponse.data.error, /skill grants are allow-only/);

  const actions = secretsPersistence.auditList.map(record => record.action);
  assert.ok(actions.includes('config.seed'));
  assert.ok(actions.includes('config.update'));
  assert.ok(actions.includes('config.get'));
  assert.ok(actions.includes('config.assembled'));
  for (const record of secretsPersistence.auditList.filter(item => item.action.startsWith('config.'))) {
    assert.equal(record.detail, '');
    assert.equal(record.detail.includes('FORGE_AGENT_TOKEN'), false);
  }
});
