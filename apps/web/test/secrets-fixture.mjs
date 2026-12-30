import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const origin = 'https://fixture.invalid';
const now = '2026-12-12T00:00:00.000Z';

export async function secretsFixture(t, browser, { scene = 'prod', theme = 'dark', viewport = { width: 1280, height: 900 } } = {}) {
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

  const canShare = scene === 'prod';
  const environments = [
    { id: 'env-forge', name: 'Forge', description: 'Forge environment', createdAt: now, updatedAt: now },
    { id: 'env-other', name: 'Other', description: '', createdAt: now, updatedAt: now },
  ];
  const secret = (id, key, description, overrides = {}) => ({
    id, environmentId: 'env-forge', key, description,
    shared: false, source: null, syncedAt: null, canShare,
    createdAt: now, updatedAt: now, ...overrides,
  });
  const state = {
    canShare,
    lastSyncedAt: scene === 'dev' ? now : null,
    environments,
    secretsByEnv: {
      'env-forge': [
        secret('sec-shared', 'GITHUB_TOKEN', 'shared token', scene === 'dev'
          ? { shared: true, source: 'prod', syncedAt: now }
          : { shared: true }),
        secret('sec-local', 'LOCAL_ONLY', 'local value'),
      ],
      'env-other': [secret('sec-other', 'OTHER_KEY', 'other value', { environmentId: 'env-other' })],
    },
    syncCalls: 0,
    syncDelayMs: 0,
    syncConflicts: [],
    createBodies: [],
    updateBodies: [],
    updateTokenBodies: [],
    tokens: [
      {
        id: 'tok-active', name: 'Dev agent', tokenPrefix: 'fsk_active12',
        scopes: ['read:secrets', 'read:backlog'], environmentIds: ['env-forge'],
        createdAt: now, lastUsedAt: null, expiresAt: null, revokedAt: null,
      },
      {
        id: 'tok-revoked', name: 'Old agent', tokenPrefix: 'fsk_revoked1',
        scopes: ['read:secrets'], environmentIds: ['env-forge'],
        createdAt: now, lastUsedAt: null, expiresAt: null, revokedAt: now,
      },
    ],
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
    if (method === 'GET' && path === '/api/auth/status') return json({ enabled: false, setupRequired: false, user: null });
    if (method === 'GET' && path === '/api/status') return json({ ok: true, store: 'sqlite', graph: 'not-applicable' });
    if (method === 'GET' && /^\/api\/(projects|tasks|tags)$/.test(path)) return json({ [path.slice(5)]: [] });
    if (method === 'GET' && path === '/api/secrets/status') {
      return json({ available: true, canShare: state.canShare, lastSyncedAt: state.lastSyncedAt });
    }
    if (method === 'GET' && path === '/api/secrets/environments') return json({ environments: state.environments });
    if (method === 'GET' && path === '/api/secrets/tokens') return json({ tokens: state.tokens });
    const tokenPath = /^\/api\/secrets\/tokens\/([^/]+)$/.exec(path);
    if (tokenPath && method === 'PATCH') {
      const body = request.postDataJSON();
      state.updateTokenBodies.push({ id: tokenPath[1], ...body });
      const found = state.tokens.find(item => item.id === tokenPath[1]);
      if (!found) return json({ error: 'Agent token not found.' }, 404);
      if (found.revokedAt) return json({ error: 'Revoked tokens cannot be edited.' }, 409);
      Object.assign(found, body);
      return json({ token: found });
    }
    const list = /^\/api\/secrets\/environments\/([^/]+)\/secrets$/.exec(path);
    if (list && method === 'GET') {
      return json({ secrets: state.secretsByEnv[list[1]] ?? [], canShare: state.canShare });
    }
    if (list && method === 'POST') {
      const body = request.postDataJSON();
      state.createBodies.push({ environmentId: list[1], ...body });
      const created = secret(`sec-${state.createBodies.length}`, body.key, body.description ?? '', {
        environmentId: list[1], shared: body.shared === true, canShare: state.canShare,
      });
      (state.secretsByEnv[list[1]] ??= []).push(created);
      return json({ secret: created }, 201);
    }
    const reveal = /^\/api\/secrets\/([^/]+)\/reveal$/.exec(path);
    if (reveal && method === 'GET') {
      const found = Object.values(state.secretsByEnv).flat().find(item => item.id === reveal[1]);
      if (!found) return json({ error: 'Secret not found.' }, 404);
      return json({ secret: { ...found, value: 'fixture-value' } });
    }
    const secretPath = /^\/api\/secrets\/([^/]+)$/.exec(path);
    if (secretPath && method === 'PATCH') {
      const body = request.postDataJSON();
      state.updateBodies.push({ id: secretPath[1], ...body });
      const found = Object.values(state.secretsByEnv).flat().find(item => item.id === secretPath[1]);
      if (!found) return json({ error: 'Secret not found.' }, 404);
      Object.assign(found, body, { updatedAt: now });
      return json({ secret: found });
    }
    if (secretPath && method === 'DELETE') {
      for (const [environmentId, items] of Object.entries(state.secretsByEnv)) {
        state.secretsByEnv[environmentId] = items.filter(item => item.id !== secretPath[1]);
      }
      return route.fulfill({ status: 204, body: '' });
    }
    if (method === 'POST' && path === '/api/secrets/sync') {
      state.syncCalls += 1;
      if (state.syncDelayMs) await new Promise(resolve => setTimeout(resolve, state.syncDelayMs));
      state.lastSyncedAt = now;
      const synced = secret('sec-synced', 'DEEP_INFRA_API_KEY', 'synced from prod', {
        shared: true, source: 'prod', syncedAt: now,
      });
      if (!state.secretsByEnv['env-forge'].some(item => item.key === synced.key)) state.secretsByEnv['env-forge'].push(synced);
      return json({ ok: true, synced: 1, deleted: 0, skipped: 0, conflicts: state.syncConflicts });
    }
    return deny();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const b = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  async function openSecrets() {
    await page.goto(origin);
    await b('Secrets').press('Enter');
    await page.getByRole('heading', { name: 'Forge' }).waitFor();
  }
  return { page, context, state, b, openSecrets };
}
