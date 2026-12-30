import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const origin = 'https://fixture.invalid';
const now = '2026-12-30T00:00:00.000Z';
const stamps = { createdAt: now, updatedAt: now };

const owner = {
  id: 'user-owner',
  username: 'owner',
  role: 'owner',
  firstName: 'Owner',
  lastName: 'User',
  email: '',
  disabled: false,
  mustChangePassword: false,
  createdAt: now,
  lastLoginAt: now,
};

function sampleBundle() {
  return {
    settings: {
      id: 'config-1',
      share: 'disabled',
      compactionAuto: true,
      compactionPrune: true,
      compactionTailTurns: 15,
      compactionPreserveRecentTokens: 8000,
      compactionReserved: 20000,
      toolOutputMaxLines: 1500,
      toolOutputMaxBytes: 40960,
      plugins: ['plugin/redact.ts'],
      permissions: [
        { id: 'cfg-perm-1', configId: 'config-1', tool: 'bash', pattern: 'rm -rf *', decision: 'ask', order: 0, ...stamps },
      ],
      defaultAgentKey: 'dispatcher',
      defaultModelKey: 'deepinfra/model-a',
      enabledProviders: ['deepinfra'],
      disabledProviders: ['github-copilot'],
      ...stamps,
    },
    agents: [
      {
        id: 'agent-dispatcher',
        name: 'Dispatcher',
        nameKey: 'dispatcher',
        description: 'Primary coordinator',
        mode: 'primary',
        body: 'Coordinate work.',
        builtin: false,
        modelKey: 'deepinfra/model-a',
        permissions: [
          { id: 'agent-perm-1', agentFileId: 'agent-dispatcher', tool: '*', decision: 'deny', order: 0, ...stamps },
        ],
        skillLinks: [{ skillKey: 'feature-dispatch', order: 0 }],
        ...stamps,
      },
      {
        id: 'agent-explore',
        name: 'Explore',
        nameKey: 'explore',
        description: 'Read-only explorer',
        mode: 'subagent',
        body: 'Explore the repo.',
        builtin: true,
        modelKey: 'deepinfra/model-a',
        permissions: [
          { id: 'agent-perm-2', agentFileId: 'agent-explore', tool: 'read', decision: 'allow', order: 0, ...stamps },
        ],
        skillLinks: [],
        ...stamps,
      },
    ],
    skills: [
      {
        id: 'skill-dispatch',
        name: 'feature-dispatch',
        nameKey: 'feature-dispatch',
        description: 'Route work to the right workflow.',
        body: 'Dispatch body.',
        resources: [
          { id: 'resource-1', skillFileId: 'skill-dispatch', path: 'template.md', content: 'Template body.', ...stamps },
        ],
        ...stamps,
      },
    ],
    workflows: [
      {
        id: 'workflow-delivery',
        nameKey: 'feature-delivery',
        title: 'Feature delivery',
        body: '# Feature delivery\n\nDo the work.\n',
        ...stamps,
      },
    ],
    instructions: [
      { id: 'instruction-agents', nameKey: 'AGENTS', body: '# Instructions\n\nBe concise.\n', ...stamps },
    ],
    models: [
      { id: 'model-a', modelKey: 'deepinfra/model-a', provider: 'deepinfra', modelId: 'model-a', displayName: 'Model A', ...stamps },
    ],
    providers: [
      { id: 'provider-deepinfra', name: 'deepinfra', displayName: 'DeepInfra', ...stamps },
      { id: 'provider-copilot', name: 'github-copilot', displayName: 'GitHub Copilot', ...stamps },
    ],
    mcpServers: [
      {
        id: 'mcp-forge',
        nameKey: 'forge',
        name: 'Forge',
        type: 'remote',
        url: 'https://forge.example/mcp',
        oauth: false,
        headers: [
          { id: 'header-1', mcpServerId: 'mcp-forge', name: 'Authorization', valueTemplate: 'Bearer {env:FORGE_TOKEN}', order: 0, ...stamps },
        ],
        ...stamps,
      },
    ],
  };
}

function sampleAssembled() {
  return [
    { path: 'AGENTS.md', content: '# Instructions\n\nBe concise.\n', hash: 'a'.repeat(64) },
    {
      path: 'agents/dispatcher.md',
      content: '---\ndescription: Primary coordinator\nmode: primary\npermission:\n  "*": deny\n---\n\nCoordinate work.\n',
      hash: 'b'.repeat(64),
    },
    { path: 'opencode.json', content: '{\n  "share": "disabled"\n}\n', hash: 'c'.repeat(64) },
  ];
}

function sampleProviders() {
  const deepinfraModel = (id, name, context, output) => ({
    id,
    modelID: id,
    name,
    providerID: 'deepinfra',
    limit: { context, output },
  });
  return [
    {
      id: 'deepinfra',
      name: 'DeepInfra',
      models: {
        'deepseek-ai/DeepSeek-V4.1-Flash-1017': deepinfraModel('deepseek-ai/DeepSeek-V4.1-Flash-1017', 'DeepSeek V4.1 Flash', 128000, 8192),
        'deepseek-ai/DeepSeek-V4-Flash-0731': deepinfraModel('deepseek-ai/DeepSeek-V4-Flash-0731', 'DeepSeek V4 Flash', 128000, 8192),
        'Qwen/Qwen3-235B-A22B-Instruct-2507': deepinfraModel('Qwen/Qwen3-235B-A22B-Instruct-2507', 'Qwen3 235B A22B Instruct 2507', 131072, 16384),
      },
    },
    {
      id: 'openai',
      name: 'OpenAI',
      models: {
        'gpt-5': { id: 'gpt-5', modelID: 'gpt-5', name: 'GPT-5', providerID: 'openai', limit: { context: 400000, output: 128000 } },
      },
    },
    {
      id: 'github-copilot',
      name: 'GitHub Copilot',
      models: {
        'gpt-6.1-sol': { id: 'gpt-6.1-sol', modelID: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', providerID: 'github-copilot' },
      },
    },
  ];
}

function countsFor(bundle) {
  const builtin = bundle.agents.filter(agent => agent.builtin).length;
  return {
    agents: bundle.agents.length - builtin,
    builtinAgents: builtin,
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
    softDeleted: 0,
  };
}

function assignIds(bundle, nextId) {
  const next = structuredClone(bundle);
  const fill = list => { for (const item of list) if (!item.id) item.id = nextId(); };
  fill(next.agents);
  for (const agent of next.agents) fill(agent.permissions);
  fill(next.skills);
  for (const skill of next.skills) fill(skill.resources);
  fill(next.workflows);
  fill(next.instructions);
  fill(next.models);
  fill(next.providers);
  fill(next.mcpServers);
  for (const server of next.mcpServers) fill(server.headers);
  fill(next.settings.permissions);
  if (!next.settings.id) next.settings.id = nextId();
  for (const workflow of next.workflows) {
    const match = /^#\s+(.+?)\s*$/m.exec(workflow.body);
    workflow.title = match ? match[1].trim() : workflow.nameKey;
  }
  return next;
}

export async function harnessFixture(t, browser, {
  theme = 'dark',
  viewport = { width: 1280, height: 900 },
  configStatus = 200,
  emptySections = [],
} = {}) {
  const context = await browser.newContext({ viewport, colorScheme: theme, serviceWorkers: 'block' });
  const errors = [];
  const unknown = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual({ unknown, errors }, { unknown: [], errors: [] });
  });
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  await context.addInitScript(({ origin, theme }) => {
    if (location.origin === origin) localStorage.setItem('home-monitoring-theme', theme);
    window.EventSource = class extends EventTarget {
      constructor(url) {
        super();
        if (new URL(url, location.href).pathname !== '/api/events') void window.unexpectedStream?.(url);
      }
      close() {}
    };
  }, { origin, theme });
  await context.exposeBinding('unexpectedStream', (_, url) => unknown.push(`EventSource ${url}`));

  const initialBundle = sampleBundle();
  for (const key of emptySections) {
    if (Array.isArray(initialBundle[key])) initialBundle[key] = [];
  }

  const state = {
    bundle: initialBundle,
    assembled: sampleAssembled(),
    getConfigCalls: 0,
    providerModelsCalls: 0,
    assembledCalls: 0,
    putBodies: [],
    failPut: false,
    putError: '',
    assembledDelayMs: 0,
    idCounter: 0,
  };

  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    const deny = () => { unknown.push(`${method} ${url.href}`); return route.abort(); };
    if (url.origin !== origin) return deny();
    if (method === 'GET' && (path === '/' || path === '/forge-logo.svg' || /^\/assets\/[\w.-]+\.(js|css)$/.test(path))) {
      return route.fulfill({ path: fileURLToPath(new URL('../dist' + (path === '/' ? '/index.html' : path), import.meta.url)) });
    }
    if (method === 'GET' && path === '/api/auth/status') return json({ enabled: true, setupRequired: false, user: owner });
    if (method === 'GET' && path === '/api/auth/me') return json({ enabled: true, user: owner });
    if (method === 'GET' && path === '/api/status') return json({ ok: true, store: 'neo4j', graph: 'connected' });
    if (method === 'GET' && /^\/api\/(projects|tasks|tags)$/.test(path)) return json({ [path.slice(5)]: [] });
    if (method === 'GET' && path === '/api/config/provider-models') {
      state.providerModelsCalls += 1;
      return json({ providers: sampleProviders() });
    }
    if (method === 'GET' && path === '/api/config') {
      state.getConfigCalls += 1;
      if (configStatus !== 200) return json({ error: 'You do not have access to this action.' }, configStatus);
      return json(state.bundle);
    }
    if (method === 'PUT' && path === '/api/config') {
      const body = request.postDataJSON();
      state.putBodies.push({ replace: url.searchParams.get('replace'), body });
      if (state.failPut) return json({ error: state.putError || 'Invalid config.' }, 400);
      state.bundle = assignIds(body, () => `generated-${++state.idCounter}`);
      return json({ config: state.bundle, counts: countsFor(state.bundle) });
    }
    if (method === 'GET' && path === '/api/config/assembled') {
      state.assembledCalls += 1;
      if (state.assembledDelayMs) await new Promise(resolve => setTimeout(resolve, state.assembledDelayMs));
      return json({ files: state.assembled });
    }
    return deny();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const b = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  async function openHarness() {
    await page.goto(origin);
    await page.locator('.app-shell').waitFor();
    const menu = page.getByRole('button', { name: 'Open navigation', exact: true });
    if (await menu.isVisible()) await menu.click();
    await b('Harness').click();
    await page.getByRole('heading', { name: 'Harness', exact: true }).waitFor();
  }
  return { page, context, state, b, openHarness };
}
