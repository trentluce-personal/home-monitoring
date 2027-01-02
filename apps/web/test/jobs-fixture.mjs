// Browser-only fixture for the jobs board: every request is answered here.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const origin = 'http://jobs.test';

function job(number, title, status, extra = {}) {
  return {
    id: `job-${number}`, taskId: `t${number}`, title, status, waitingOn: null, outcome: null, note: '', evidence: '',
    branch: `agent/t${number}/${title.toLowerCase().replaceAll(' ', '-')}`, repos: ['owner/demo'],
    createdAt: new Date(Date.UTC(2027, 0, 1, number)).toISOString(),
    statusSince: new Date(Date.now() - number * 7 * 60_000).toISOString(),
    ...extra,
  };
}

const sampleJobs = () => [
  job(1, 'Tidy release notes', 'waiting', { note: 'Queued.' }),
  job(2, 'Add search filter', 'working', { note: 'Working.' }),
  job(3, 'Pick accent colour', 'needs_you', { waitingOn: 'answer', note: 'Should the accent stay orange?' }),
  job(4, 'Fix mobile header', 'ready', {
    note: 'Header no longer wraps.', evidence: 'npm test: 214 passed\nScreenshots at 390 and 1280.',
  }),
  job(5, 'Upgrade the parser', 'needs_you', { waitingOn: 'stalled', note: 'Stopped: no activity within the time limit.' }),
  job(6, 'Old experiment', 'done', { outcome: 'cancelled', note: 'Cancelled.' }),
];

export async function jobsFixture(t, browser, {
  theme = 'dark', viewport = { width: 1280, height: 900 }, enabled = true, role = 'owner',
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
    window.EventSource = class extends EventTarget { close() {} };
  }, { origin, theme });

  const state = { jobs: sampleJobs(), cancelled: [], answers: [], done: [], actionError: '', created: [], createError: '', listError: '' };
  const user = {
    id: 'u1', username: 'fixture', role, firstName: '', lastName: '', email: '', disabled: false,
    mustChangePassword: false, createdAt: '2027-01-01T00:00:00Z', lastLoginAt: null,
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
    if (method === 'GET' && path === '/api/auth/status') return json({ enabled: true, setupRequired: false, user });
    if (method === 'GET' && path === '/api/auth/me') return json({ enabled: true, user });
    if (method === 'GET' && path === '/api/status') {
      return json({ ok: true, store: 'neo4j', graph: 'connected', ...(enabled ? { centralJobs: true } : {}) });
    }
    if (method === 'GET' && /^\/api\/(projects|tasks|tags)$/.test(path)) return json({ [path.slice(5)]: [] });
    if (method === 'GET' && path === '/api/jobs') {
      return state.listError ? json({ error: state.listError }, 503) : json({ jobs: state.jobs });
    }
    if (method === 'POST' && path === '/api/jobs') {
      if (state.createError) return json({ error: state.createError }, 409);
      const body = request.postDataJSON();
      state.created.push(body);
      const made = job(9, body.title, 'waiting', { note: 'Queued.', repos: body.repos });
      state.jobs.push(made);
      return json({ job: made }, 201);
    }
    const cancel = /^\/api\/jobs\/([\w-]+)\/cancel$/.exec(path);
    if (method === 'POST' && cancel) {
      state.cancelled.push(cancel[1]);
      const found = state.jobs.find(item => item.id === cancel[1]);
      Object.assign(found, { status: 'done', outcome: 'cancelled', waitingOn: null, note: 'Cancelled.' });
      return json({ job: found });
    }
    const action = /^\/api\/jobs\/([\w-]+)\/(answer|done)$/.exec(path);
    if (method === 'POST' && action) {
      if (state.actionError) return json({ error: state.actionError }, 409);
      const found = state.jobs.find(item => item.id === action[1]);
      if (action[2] === 'answer') {
        state.answers.push(request.postDataJSON().text);
        Object.assign(found, { status: 'waiting', waitingOn: null, note: 'Queued again.' });
      } else {
        state.done.push(found.id);
        Object.assign(found, { status: 'done', outcome: 'accepted', note: 'Done.' });
      }
      return json({ job: found });
    }
    return deny();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  async function openApp() {
    await page.goto(origin);
    await page.locator('.app-shell').waitFor();
    const menu = page.getByRole('button', { name: 'Open navigation', exact: true });
    if (await menu.isVisible()) await menu.click();
  }
  async function openJobs() {
    await openApp();
    await page.getByRole('button', { name: 'Jobs', exact: true }).click();
    await page.getByRole('heading', { name: 'Jobs', exact: true }).waitFor();
  }
  return { page, context, state, openApp, openJobs };
}
