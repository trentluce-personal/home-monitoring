import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const origin = 'https://fixture.invalid';
export const asked = { id: 'q1', sessionID: 's1', questions: [
  { header: 'Size', question: 'Choose size', options: [{ label: 'Small', description: 'Compact' }], custom: true },
  { header: 'Days', question: 'Choose days', multiple: true, custom: false, options: [{ label: 'Mon', description: '' }, { label: 'Tue', description: '' }] },
] };
const history = [{ info: { id: 'm1', role: 'assistant' }, parts: [
  { type: 'text', text: '```js\nlet n = 1;\n```' }, { type: 'reasoning', text: 'Fixture detail', time: { end: 1 } },
] }];
const ledgerTask = {
  id: 'task-1', key: 'HM-1', sessionId: 'session-1', slug: 'panel-work', title: 'Panel work',
  status: 'active', summary: 'Making side panels collapsible and resizable.', backlogTaskId: null, workspaceId: 'agent1',
  blockers: [], repos: [{ fullName: 'trentluce-personal/home-monitoring', branch: 'feature/panels' }],
  branches: [{ repo: 'trentluce-personal/home-monitoring', name: 'feature/panels' }],
  pullRequests: [], artifacts: [], createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T01:00:00Z', endedAt: null,
};
const ledgerSessions = [
  {
    id: 'session-1', title: 'Panel work', status: 'active', summary: 'Working on panel layout.', workspaceId: 'agent1',
    agent: 'opencode', startedAt: '2026-12-07T00:00:00Z', createdAt: '2026-12-07T00:00:00Z',
    updatedAt: '2026-12-07T01:00:00Z', endedAt: null, tasks: [ledgerTask],
  },
  {
    id: 'session-2', title: 'Older session', status: 'completed', summary: 'Finished earlier work.', workspaceId: 'agent1',
    agent: 'opencode', startedAt: '2026-12-06T00:00:00Z', createdAt: '2026-12-06T00:00:00Z',
    updatedAt: '2026-12-06T02:00:00Z', endedAt: '2026-12-06T02:00:00Z', tasks: [],
  },
];

export async function agentsFixture(t, browser, {
  scene = 'normal',
  theme = 'dark',
  viewport = { width: 1280, height: 900 },
  github = { connected: true, login: 'fixture' },
  sessionModel = { providerID: 'github-copilot', id: 'gpt-6.1-sol' },
  providerModelPrefix = false,
  storedSelection = null,
  central = null,
} = {}) {
  assert.ok(['normal', 'empty', 'question', 'error'].includes(scene));
  const context = await browser.newContext({ viewport, colorScheme: theme, serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] });
  const errors = [], unknown = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual({ unknown, errors }, { unknown: [], errors: [] });
  });
  context.on('page', page => page.on('pageerror', e => errors.push(e.message)));
  await context.exposeBinding('unexpectedStream', (_, url) => unknown.push(`EventSource ${url}`));
  await context.addInitScript(({ origin, theme, storedSelection }) => {
    if (location.origin === origin) localStorage.setItem('home-monitoring-theme', theme);
    if (location.origin === origin && storedSelection) localStorage.setItem('home-monitoring-agent-model:agent1', storedSelection);
    window.EventSource = class extends EventTarget {
      constructor(url) {
        super();
        const u = new URL(url, location.href);
        if (u.origin === origin && /^\/api\/agents\/agent[12]\/event$/.test(u.pathname)) { window.agentEvents = this; window.agentEventsPath = u.pathname; }
        else if (u.href !== `${origin}/api/events`) void window.unexpectedStream(u.href);
      }
      close() {}
    };
  }, { origin, theme, storedSelection });
  const taskId = '11111111-1111-4111-8111-111111111111';
  const taskSlug = 'first-chat';
  const taskBranch = `agent/${taskId}/${taskSlug}`;
  const workspace = {
    id: 'agent1', name: taskSlug, status: 'running', folder: '/workspace/home-monitoring',
    repoFullName: 'trentluce-personal/home-monitoring', repoBranch: taskBranch,
    repos: [{ fullName: 'trentluce-personal/home-monitoring', branch: taskBranch, folder: '/workspace/home-monitoring' }],
    harnessRepoFullName: 'trentluce-personal/home-monitoring', harnessRepoBranch: taskBranch,
    taskId, taskSlug, createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z', lastOpenedAt: null,
  };
  const sessionsByAgent = {
    agent1: [{ id: 's1', title: 'First chat', model: sessionModel }],
    agent2: [],
  };
  const state = {
    workspaces: scene === 'empty' ? [] : [workspace], sessionsByAgent,
    pending: scene === 'question' ? [asked] : [], failList: scene === 'error',
    rejectReply: true, abortError: true, failTicket: true, failPrompt: false,
    previewLoads: 0, previewAvailable: true, posts: [], ptyClosed: false, heldHistory: null, heldSessions: null, heldList: null, storedAnswers: null,
    githubPollResult: { status: 'pending', interval: 1 }, githubPolls: 0, failGithubDeviceStart: false,
    busySessions: new Set(), workspaceCreates: [], sessionDirectories: [], promptDirectories: [], ptyDirectories: [], nextSessionId: 2,
    promptBodies: [], failProviders: false, failPromptModel: false, heldProviders: null,
    logs: [
      '2026-12-16T00:00:00Z INFO service=session model=deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017',
      '2026-12-16T00:00:01Z ERROR service=session ProviderModelNotFoundError: model not found',
    ],
    failLogs: false, logRequests: [], logTruncatedBy: null,
    shares: [], central,
    refreshes: [], failRefresh: false, failRefreshRaw: false, refreshDelayMs: 0, refreshTransient: false, refreshing: false,
  };
  await context.routeWebSocket('**/*', ws => {
    if (ws.url() === 'wss://fixture.invalid/api/agents/agent1/pty/p1/connect?ticket=fixture') ws.onMessage(data => ws.send(data));
    else { unknown.push(`WebSocket ${ws.url()}`); ws.close(); }
  });
  await context.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url()), path = u.pathname, method = req.method();
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    const ack = (status = 204) => route.fulfill({ status, body: '' });
    const deny = () => { unknown.push(`${method} ${u.href}`); return route.abort(); };
    if (u.origin !== origin) return deny();
    if (method === 'GET' && (path === '/' || path === '/forge-logo.svg' || /^\/assets\/[\w.-]+\.(js|css)$/.test(path))) {
      return route.fulfill({ path: fileURLToPath(new URL('../dist' + (path === '/' ? '/index.html' : path), import.meta.url)) });
    }
    if ((method === 'GET' || method === 'HEAD') && state.workspaces.some(w => path === `/preview/${w.id}/`)) {
      state.previewLoads++;
      if (!state.previewAvailable) return route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad gateway' });
      return route.fulfill({ contentType: 'text/html', body: method === 'HEAD' ? '' : '<title>Fixture preview</title><p>Preview ready</p>' });
    }
    if (method === 'GET' && path === '/api/auth/status') return json({ enabled: false, setupRequired: false, user: null });
    if (method === 'GET' && path === '/api/status') {
      return json({ ok: true, store: 'sqlite', graph: 'not-applicable', ...(central ? { centralSessions: true } : {}) });
    }
    const share = central && method === 'POST' && /^\/api\/ledger\/tasks\/([\w-]+)\/(link|claim|release)$/.exec(path);
    if (share) {
      const body = req.postDataJSON();
      state.shares.push([share[2], share[1], body]);
      const found = central.tasks.find(item => item.id === share[1]);
      if (central.error) return json({ error: central.error }, 409);
      if (share[2] === 'link') found.sessionIds.push(body.sessionId);
      if (share[2] === 'claim') found.editorSessionId = body.sessionId;
      if (share[2] === 'release') found.editorSessionId = null;
      return json({ task: found });
    }
    if (central && method === 'GET' && path === '/api/ledger/tasks') {
      const chat = u.searchParams.get('sessionId');
      return json({ tasks: central.tasks.filter(item => !chat || item.sessionIds.includes(chat)) });
    }
    if (central && method === 'GET' && path === '/api/ledger/sessions') return json({ sessions: central.sessions });
    if (method === 'GET' && path === '/api/github/status') return json(github);
    if (method === 'GET' && path === '/api/github/repos') {
      return json({ repos: [
        { id: 1, name: 'application-workbench', fullName: 'trentluce-personal/application-workbench', private: true, cloneUrl: 'https://github.com/trentluce-personal/application-workbench.git', defaultBranch: 'main', updatedAt: '2026-12-07T00:00:00Z', owner: 'trentluce-personal' },
        { id: 2, name: 'home-monitoring', fullName: 'trentluce-personal/home-monitoring', private: true, cloneUrl: 'https://github.com/trentluce-personal/home-monitoring.git', defaultBranch: 'develop', updatedAt: '2026-12-07T00:00:00Z', owner: 'trentluce-personal' },
      ] });
    }
    if (method === 'POST' && path === '/api/github/device/start') {
      if (state.failGithubDeviceStart) return json({ error: 'GitHub sign-in unavailable' }, 503);
      return json({ flowId: 'flow1', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 }, 201);
    }
    if (method === 'POST' && path === '/api/github/device/poll') {
      state.githubPolls++;
      return json(state.githubPollResult);
    }
    if (method === 'GET' && /^\/api\/(projects|tasks|tags)$/.test(path)) return json({ [path.slice(5)]: [] });
    if (method === 'GET' && path === '/api/ledger/sessions') return json({ sessions: ledgerSessions });
    if (method === 'GET' && path === '/api/ledger/tasks') return json({ tasks: [ledgerTask] });
    if (path === '/api/agents' && method === 'GET') {
      const hold = state.heldList;
      state.heldList = null;
      if (hold) await hold;
      return state.failList ? json({ error: 'Fixture list unavailable' }, 503) : json({ workspaces: state.workspaces, agentHost: { ok: true, error: null } });
    }
    if (path === '/api/agents' && method === 'POST') {
      const input = req.postDataJSON();
      state.workspaceCreates.push(input);
      if (!input?.taskId && !input?.taskSlug) {
        const freeForm = state.workspaces.find(w => !w.taskId && (!w.repos || w.repos.length === 0));
        if (freeForm) return json({ workspace: freeForm }, 201);
        const created = {
          ...workspace, id: 'agent2', name: input?.name || 'workspace', status: 'running', folder: '/workspace',
          repoFullName: null, repoBranch: null, repos: [],
          harnessRepoFullName: null, harnessRepoBranch: null, taskId: null, taskSlug: null,
          createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z', lastOpenedAt: null,
        };
        state.workspaces.unshift(created);
        sessionsByAgent.agent2 = [];
        return json({ workspace: created }, 201);
      }
      const requestRepos = Array.isArray(input?.repos) ? input.repos : [];
      const multiRepo = requestRepos.length > 0;
      const repoFullName = multiRepo ? input?.harnessRepo ?? requestRepos[0]?.fullName ?? null : input?.repo?.fullName ?? null;
      const repoBranch = multiRepo
        ? requestRepos.find(repo => repo.fullName === repoFullName)?.branch ?? 'main'
        : input?.repo?.branch ?? null;
      const createdTaskId = input?.taskId ?? '22222222-2222-4222-8222-222222222222';
      const createdSlug = input?.taskSlug ?? 'second-task';
      const createdBranch = `agent/${createdTaskId}/${createdSlug}`;
      const name = createdSlug;
      const repos = (multiRepo ? requestRepos : requestRepos.length ? requestRepos : [{ fullName: repoFullName }]).map(repo => ({
        fullName: repo.fullName, branch: createdBranch, folder: `/workspace/${repo.fullName.split('/')[1]}`,
      }));
      state.workspaces.unshift({
        ...workspace, id: 'agent2', name, repoFullName, repoBranch: createdBranch,
        repos, harnessRepoFullName: repoFullName, harnessRepoBranch: createdBranch,
        taskId: createdTaskId, taskSlug: createdSlug,
        folder: repoFullName ? `/workspace/${repoFullName.split('/')[1]}` : '/workspace',
      });
      return json({ workspace: state.workspaces[0] }, 201);
    }
    const match = /^\/api\/agents\/(agent[12])(?:\/(.*))?$/.exec(path);
    if (!match) return deny();
    const [, wid, op = ''] = match;
    if (!state.workspaces.some(w => w.id === wid)) return deny();
    if (state.refreshing && state.refreshTransient && method === 'GET' && ['session', 'session/status', 'question', 'session/s1/message'].includes(op)) {
      return route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad gateway' });
    }
    const sessions = sessionsByAgent[wid];
    if (method !== 'GET') state.posts.push([wid, op]);
    const sessionOp = /^session\/(s\d+)(?:\/(message|prompt_async|abort))?$/.exec(op);
    if (sessionOp) {
      const [, id, action] = sessionOp;
      if (!action && method === 'PATCH') {
        const chat = sessions.find(s => s.id === id);
        chat.title = req.postDataJSON().title;
        return json(chat);
      }
      if (!action && method === 'DELETE') { sessionsByAgent[wid] = sessions.filter(s => s.id !== id); return json(true); }
      if (action === 'message' && method === 'GET') {
        const hold = state.heldHistory;
        state.heldHistory = null;
        if (hold) await hold;
        return json(id === 's1' ? history : []);
      }
      if (action === 'prompt_async' && method === 'POST') {
        if (state.failPrompt) return json({ error: 'Prompt refused' }, 400);
        state.promptBodies.push(req.postDataJSON());
        if (state.failPromptModel) {
          state.failPromptModel = false;
          return json({ error: 'ProviderModelNotFoundError: model not found' }, 400);
        }
        state.promptDirectories.push(u.searchParams.get('directory'));
        state.busySessions.add(id);
        return ack(state.posts.filter(([, op]) => op.endsWith('/prompt_async')).length === 1 ? 204 : 202);
      }
      if (action === 'abort' && method === 'POST') return state.abortError ? json({ error: 'Abort refused' }, 503) : json(true);
    }
    switch (`${method} ${op}`) {
      case 'POST start': case 'POST stop': {
        const ws = state.workspaces.find(w => w.id === wid);
        ws.status = op === 'start' ? 'running' : 'stopped';
        return json({ workspace: ws });
      }
      case 'POST refresh': {
        if (state.failRefresh) {
          return state.failRefreshRaw
            ? route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad gateway' })
            : json({ error: 'Fixture refresh failed' }, 502);
        }
        state.refreshes.push(wid);
        state.refreshing = true;
        try {
          if (state.refreshDelayMs > 0) await new Promise(resolve => setTimeout(resolve, state.refreshDelayMs));
        } finally {
          state.refreshing = false;
        }
        const ws = state.workspaces.find(w => w.id === wid);
        ws.status = 'running';
        return json({
          workspace: ws,
          refresh: {
            configVersion: 'abc123def456',
            imageUpdated: false,
            recreated: false,
            restarted: true,
            verified: true,
            skipped: false,
            agents: ['dispatcher', 'feature-implementer', 'repo-inspector', 'ui-verifier', 'ui-deployer', 'backlog-steward'],
            skills: ['feature-dispatch'],
            missingAgents: [],
            missingSkills: [],
          },
        });
      }
      case 'DELETE ': state.workspaces = state.workspaces.filter(w => w.id !== wid); return ack();
      case 'GET session': {
        const hold = state.heldSessions;
        state.heldSessions = null;
        if (hold) await hold;
        return json(sessions);
      }
      case 'POST session': {
        state.sessionDirectories.push(u.searchParams.get('directory'));
        const id = `s${state.nextSessionId++}`;
        sessions.unshift({ id, title: sessions.length === 0 ? 'Second chat' : `Chat ${sessions.length + 1}` });
        return json(sessions[0]);
      }
      case 'GET session/status': return json(Object.fromEntries([...state.busySessions].map(id => [id, { type: 'busy' }])));
      case 'GET config/providers': {
        const hold = state.heldProviders;
        state.heldProviders = null;
        if (hold) await hold;
        if (state.failProviders) return json({ error: 'Provider catalog unavailable' }, 503);
        const prefix = providerModelPrefix ? 'deepinfra/' : '';
        const deepinfraModel = (id, name) => ({ id: `${prefix}${id}`, name, providerID: 'deepinfra' });
        return json({
          providers: [
            { id: 'deepinfra', name: 'DeepInfra', models: {
              [`${prefix}deepseek-ai/DeepSeek-V4.1-Flash-1017`]: deepinfraModel('deepseek-ai/DeepSeek-V4.1-Flash-1017', 'DeepSeek V4.1 Flash'),
              [`${prefix}deepseek-ai/DeepSeek-V4-Flash-0731`]: deepinfraModel('deepseek-ai/DeepSeek-V4-Flash-0731', 'DeepSeek V4 Flash'),
            } },
            { id: 'github-copilot', name: 'GitHub Copilot', models: {
              'gpt-6.1-sol': { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', providerID: 'github-copilot' },
            } },
            { id: 'openai', name: 'OpenAI', models: {
              'gpt-5': { id: 'gpt-5', name: 'GPT-5', providerID: 'openai' },
            } },
          ],
        });
      }
      case 'GET question': return json(state.pending);
      case 'POST question/q1/reply':
        if (state.rejectReply) { state.rejectReply = false; return json({ error: 'Answer refused' }, 503); }
        state.storedAnswers = req.postDataJSON().answers;
        // Both successful actions clear the pending question.
      case 'POST question/q1/reject': state.pending = []; return json(true);
      case 'GET logs/opencode': {
        const requestedLines = Number(u.searchParams.get('lines') ?? 200);
        state.logRequests.push(requestedLines);
        if (state.failLogs) return json({ error: 'OpenCode log not found for this workspace.' }, 404);
        const lines = state.logs;
        return json({
          log: {
            lines,
            lineCount: lines.length,
            requestedLines,
            maxLines: 500,
            maxBytes: 262_144,
            truncated: state.logTruncatedBy !== null,
            truncatedBy: state.logTruncatedBy,
            empty: lines.length === 0,
          },
        });
      }
      case 'POST pty': state.ptyDirectories.push(req.postDataJSON()?.cwd ?? null); return json({ id: 'p1' });
      case 'POST pty/p1/connect-token':
        if (state.failTicket) { state.failTicket = false; return json({ error: 'Fixture terminal unavailable' }, 503); }
        return json({ ticket: 'fixture' });
      case 'DELETE pty/p1': state.ptyClosed = true; return ack();
      case 'PUT pty/p1': return ack();
      default: return deny();
    }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const b = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const emit = (type, properties) => {
    if ((type === 'session.idle' || type === 'session.error') && typeof properties?.sessionID === 'string') state.busySessions.delete(properties.sessionID);
    if (type === 'session.status' && properties?.status?.type === 'idle' && typeof properties?.sessionID === 'string') state.busySessions.delete(properties.sessionID);
    return page.evaluate(event => window.agentEvents.onmessage({ data: JSON.stringify(event) }), { type, properties });
  };
  async function openAgents() {
    await page.goto(origin);
    const menu = b('Open navigation');
    if (viewport.width <= 600) await menu.press('Enter');
    await b('Agents').press('Enter');
  }
  async function newTask() {
    await page.getByRole('button', { name: /^Switch chat/ }).click();
    const switcher = page.getByRole('dialog', { name: 'Chat switcher' });
    await switcher.waitFor();
    await switcher.getByRole('button', { name: 'New task' }).click();
    await switcher.waitFor({ state: 'hidden' });
  }
  return { page, context, state, b, emit, openAgents, newTask };
}
