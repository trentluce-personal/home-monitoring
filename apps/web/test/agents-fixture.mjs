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

export async function agentsFixture(t, browser, { scene = 'normal', theme = 'dark', viewport = { width: 1280, height: 900 }, github = { connected: true, login: 'fixture' } } = {}) {
  assert.ok(['normal', 'empty', 'question', 'error'].includes(scene));
  const context = await browser.newContext({ viewport, colorScheme: theme, serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] });
  const errors = [], unknown = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual({ unknown, errors }, { unknown: [], errors: [] });
  });
  context.on('page', page => page.on('pageerror', e => errors.push(e.message)));
  await context.exposeBinding('unexpectedStream', (_, url) => unknown.push(`EventSource ${url}`));
  await context.addInitScript(({ origin, theme }) => {
    if (location.origin === origin) localStorage.setItem('home-monitoring-theme', theme);
    window.EventSource = class extends EventTarget {
      constructor(url) {
        super();
        const u = new URL(url, location.href);
        if (u.origin === origin && /^\/api\/agents\/agent[12]\/event$/.test(u.pathname)) window.agentEvents = this;
        else if (u.href !== `${origin}/api/events`) void window.unexpectedStream(u.href);
      }
      close() {}
    };
  }, { origin, theme });
  const workspace = { id: 'agent1', name: 'Fixture', status: 'running', folder: '/workspace/demo' };
  const sessionsByAgent = { agent1: [{ id: 's1', title: 'First chat' }], agent2: [] };
  const state = {
    workspaces: scene === 'empty' ? [] : [workspace], sessionsByAgent,
    pending: scene === 'question' ? [asked] : [], failList: scene === 'error',
    rejectReply: true, abortError: true, failTicket: true, failPrompt: false,
    previewLoads: 0, posts: [], ptyClosed: false, heldHistory: null, storedAnswers: null,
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
    if (method === 'GET' && state.workspaces.some(w => path === `/preview/${w.id}/`)) {
      state.previewLoads++;
      return route.fulfill({ contentType: 'text/html', body: '<title>Fixture preview</title><p>Preview ready</p>' });
    }
    if (method === 'GET' && path === '/api/auth/status') return json({ enabled: false, setupRequired: false, user: null });
    if (method === 'GET' && path === '/api/status') return json({ ok: true, store: 'sqlite', graph: 'not-applicable' });
    if (method === 'GET' && path === '/api/github/status') return json(github);
    if (method === 'GET' && /^\/api\/(projects|tasks|tags)$/.test(path)) return json({ [path.slice(5)]: [] });
    if (path === '/api/agents' && method === 'GET') return state.failList ? json({ error: 'Fixture list unavailable' }, 503) : json({ workspaces: state.workspaces, agentHost: { ok: true, error: null } });
    if (path === '/api/agents' && method === 'POST') {
      state.workspaces.unshift({ ...workspace, id: 'agent2', name: 'Second fixture' });
      return json({ workspace: state.workspaces[0] }, 201);
    }
    const match = /^\/api\/agents\/(agent[12])(?:\/(.*))?$/.exec(path);
    if (!match) return deny();
    const [, wid, op = ''] = match;
    if (!state.workspaces.some(w => w.id === wid)) return deny();
    const sessions = sessionsByAgent[wid];
    if (method !== 'GET') state.posts.push([wid, op]);
    const sessionOp = /^session\/(s[12])(?:\/(message|prompt_async|abort))?$/.exec(op);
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
      if (action === 'prompt_async' && method === 'POST') return state.failPrompt ? json({ error: 'Prompt refused' }, 400) : ack(state.posts.filter(([, op]) => op.endsWith('/prompt_async')).length === 1 ? 204 : 202);
      if (action === 'abort' && method === 'POST') return state.abortError ? json({ error: 'Abort refused' }, 503) : json(true);
    }
    switch (`${method} ${op}`) {
      case 'POST start': case 'POST stop': {
        const ws = state.workspaces.find(w => w.id === wid);
        ws.status = op === 'start' ? 'running' : 'stopped';
        return json({ workspace: ws });
      }
      case 'DELETE ': state.workspaces = state.workspaces.filter(w => w.id !== wid); return ack();
      case 'GET session': return json(sessions);
      case 'POST session': sessions.unshift({ id: 's2', title: 'Second chat' }); return json(sessions[0]);
      case 'GET session/status': return json({});
      case 'GET question': return json(state.pending);
      case 'POST question/q1/reply':
        if (state.rejectReply) { state.rejectReply = false; return json({ error: 'Answer refused' }, 503); }
        state.storedAnswers = req.postDataJSON().answers;
        // Both successful actions clear the pending question.
      case 'POST question/q1/reject': state.pending = []; return json(true);
      case 'POST pty': return json({ id: 'p1' });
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
  const emit = (type, properties) => page.evaluate(event => window.agentEvents.onmessage({ data: JSON.stringify(event) }), { type, properties });
  async function openAgents() {
    await page.goto(origin);
    const menu = b('Open navigation');
    if (viewport.width <= 600) await menu.press('Enter');
    await b('Agents').press('Enter');
  }
  return { page, context, state, b, emit, openAgents };
}
