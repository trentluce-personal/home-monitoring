import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const origin = 'https://fixture.invalid';
const distRoot = fileURLToPath(new URL('../dist', import.meta.url));
const contentType = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const user = {
  id: 'user-owner',
  username: 'owner',
  role: 'owner',
  firstName: 'Owner',
  lastName: 'User',
  email: 'owner@example.invalid',
  disabled: false,
  mustChangePassword: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  lastLoginAt: null,
};

export async function galleryFixture(t, browser, {
  role = 'owner',
  theme = 'dark',
  viewport = { width: 1280, height: 900 },
} = {}) {
  const context = await browser.newContext({ viewport, colorScheme: theme, serviceWorkers: 'block' });
  const errors = [];
  const consoleErrors = [];
  const unknown = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual({ unknown, errors, consoleErrors }, { unknown: [], errors: [], consoleErrors: [] });
  });
  context.on('page', page => {
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(`${message.location().url}: ${message.text()}`);
    });
  });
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

  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const method = request.method();
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    const deny = () => { unknown.push(`${method} ${url.href}`); return route.abort(); };
    if (url.origin !== origin) return deny();
    if (method === 'GET' && (
      pathname === '/'
      || pathname === '/forge-logo.svg'
      || /^\/assets\/[\w.-]+\.(js|css)$/.test(pathname)
      || /^\/ui-gallery\/[\w.-]+\.(html|css|js)$/.test(pathname)
    )) {
      const relative = pathname === '/' ? '/index.html' : pathname;
      const file = path.resolve(distRoot, `.${relative}`);
      if (!file.startsWith(distRoot)) return deny();
      return route.fulfill({ path: file, contentType: contentType[path.extname(relative)] ?? 'application/octet-stream' });
    }
    if (method === 'GET' && pathname === '/api/auth/status') {
      return json({ enabled: true, setupRequired: false, user: role ? { ...user, role } : null });
    }
    if (method === 'GET' && pathname === '/api/status') return json({ ok: true, store: 'sqlite', graph: 'not-applicable' });
    if (method === 'GET' && /^\/api\/(projects|tasks|tags)$/.test(pathname)) return json({ [pathname.slice(5)]: [] });
    return deny();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const b = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const gallery = page.frameLocator('iframe[title="UI/UX Gallery"]');
  async function openGallery() {
    await page.goto(origin);
    await page.locator('.app-shell').waitFor();
    const menu = b('Open navigation');
    if (await menu.isVisible()) await menu.click();
    await b('UI/UX Gallery').click();
    await page.getByRole('heading', { name: 'UI/UX Gallery', exact: true }).waitFor();
    await page.waitForFunction(() => {
      const iframe = document.querySelector('iframe[title="UI/UX Gallery"]');
      const doc = iframe?.contentDocument;
      return Boolean(doc?.querySelector('#palette .swatch') && doc?.querySelector('#reg .rw.pd'));
    });
    const frame = page.frames().find(candidate => candidate.url().endsWith('/ui-gallery/index.html'));
    assert.ok(frame, 'gallery iframe frame is loaded');
    await frame.waitForFunction(() => !document.documentElement.classList.contains('intro'));
    return { frame, gallery };
  }
  return { page, context, b, gallery, openGallery };
}
