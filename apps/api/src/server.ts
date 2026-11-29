import { createServer, type IncomingMessage } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openStore } from './store.ts';
import { openConfiguredBacklogStore } from './neo4j-store.ts';
import type { BacklogStore } from './backlog-store.ts';
import { body, json } from './http.ts';
import { createGitHubService } from './github.ts';
import { createCodespaceService } from './codespaces.ts';
import { VaultService } from './vault.ts';
import { openModelStore, openNamedModelStore } from './model-store.ts';
import { MODEL_BODY_LIMIT } from './model-schema.ts';
import { candidate, compose } from './model-validation.ts';
import { exportModel } from './model-export.ts';
import { HttpError, id, projectInput, tagInput, type TagInput, taskInput } from './validation.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json',
};

function protect(request: IncomingMessage) {
  const host = request.headers.host;
  if (!host || !/^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host)) {
    throw new HttpError(403, 'Only localhost requests are allowed.');
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method || '')) {
    if (request.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Cross-origin mutations are not allowed.');
    if (request.headers.origin && request.headers.origin !== `http://${host}`) {
      throw new HttpError(403, 'Cross-origin mutations are not allowed.');
    }
  }
}

export function createApp(options: { dbPath: string; modelPath?: string; webRoot?: string; namedModelStorage?: 'file' | 'sqlite'; backlogStore?: BacklogStore }) {
  const sqliteModels = options.namedModelStorage === 'sqlite';
  const store = openStore(options.dbPath, sqliteModels);
  const backlog: BacklogStore = options.backlogStore ?? store;
  const modelPath = options.modelPath ?? resolve(root, 'data/models/model.json');
  const namedModelStore = openNamedModelStore(modelPath, { documents: store.modelDocuments?.graphs });
  const modelStore = openModelStore(modelPath, namedModelStore);
  const github = createGitHubService();
  const codespaces = createCodespaceService(backlog.codespaces, process.env, github.token);
  const vault = backlog.vault ? new VaultService(backlog.vault) : undefined;
  const webRoot = resolve(options.webRoot ?? resolve(root, 'apps/web/dist'));
  function requireVault() {
    if (!vault) throw new HttpError(503, 'The password vault requires the Neo4j store.');
    return vault;
  }
  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    try {
      protect(request);
      const url = new URL(request.url || '/', 'http://localhost');
      const method = request.method;
      if (url.pathname === '/api/github/status' && method === 'GET') {
        json(response, 200, await github.status());
        return;
      }
      if (url.pathname === '/api/github/repos' && method === 'GET') {
        const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
        const perPage = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('per_page') ?? '100', 10) || 100));
        json(response, 200, { repos: await github.repos(page, perPage) });
        return;
      }
      if (url.pathname === '/api/codespaces' && method === 'GET') {
        json(response, 200, { codespaces: await codespaces.list() });
        return;
      }
      if (url.pathname === '/api/codespaces' && method === 'POST') {
        const input = await body(request) as {
          name?: unknown;
          description?: unknown;
          repo?: { fullName?: unknown; branch?: unknown; defaultBranch?: unknown };
        };
        json(response, 201, {
          codespace: await codespaces.create({
            name: typeof input.name === 'string' ? input.name : '',
            ...(typeof input.description === 'string' ? { description: input.description } : {}),
            ...(input.repo && typeof input.repo.fullName === 'string' ? {
              repo: {
                fullName: input.repo.fullName,
                ...(typeof input.repo.branch === 'string' ? { branch: input.repo.branch } : {}),
                ...(typeof input.repo.defaultBranch === 'string' ? { defaultBranch: input.repo.defaultBranch } : {}),
              },
            } : {}),
          }),
        });
        return;
      }
      const codespaceMatch = /^\/api\/codespaces\/([0-9a-f-]{36})(?:\/(start|stop|open))?$/.exec(url.pathname);
      if (codespaceMatch) {
        const codespaceId = codespaceMatch[1]!;
        const action = codespaceMatch[2];
        if (!action && method === 'GET') {
          json(response, 200, { codespace: await codespaces.get(codespaceId) });
          return;
        }
        if (!action && method === 'PATCH') {
          const input = await body(request) as { name?: unknown; description?: unknown };
          json(response, 200, {
            codespace: await codespaces.update(codespaceId, {
              ...(typeof input.name === 'string' ? { name: input.name } : {}),
              ...(typeof input.description === 'string' ? { description: input.description } : {}),
            }),
          });
          return;
        }
        if (!action && method === 'DELETE') {
          await codespaces.remove(codespaceId);
          json(response, 204);
          return;
        }
        if (action === 'start' && method === 'POST') {
          json(response, 200, { codespace: await codespaces.start(codespaceId) });
          return;
        }
        if (action === 'stop' && method === 'POST') {
          json(response, 200, { codespace: await codespaces.stop(codespaceId) });
          return;
        }
        if (action === 'open' && method === 'POST') {
          json(response, 200, { codespace: await codespaces.open(codespaceId) });
          return;
        }
      }
      if (url.pathname === '/api/vault/status' && method === 'GET') {
        if (!vault) return json(response, 200, { available: false, configured: false, unlocked: false, idleTimeoutMs: 0 });
        return json(response, 200, await vault.status());
      }
      if (url.pathname === '/api/vault/setup' && method === 'POST') {
        return json(response, 201, await requireVault().setup(await body(request)));
      }
      if (url.pathname === '/api/vault/unlock' && method === 'POST') {
        return json(response, 200, await requireVault().unlock(await body(request)));
      }
      if (url.pathname === '/api/vault/lock' && method === 'POST') {
        return json(response, 200, requireVault().lock());
      }
      if (url.pathname === '/api/vault/touch' && method === 'POST') {
        return json(response, 200, requireVault().keepAlive());
      }
      if (url.pathname === '/api/vault/password' && method === 'POST') {
        return json(response, 200, await requireVault().changePassword(await body(request)));
      }
      if (url.pathname === '/api/vault/entries') {
        if (method === 'GET') return json(response, 200, { entries: await requireVault().entries() });
        if (method === 'POST') return json(response, 201, { entry: await requireVault().create(await body(request)) });
      }
      const vaultMatch = /^\/api\/vault\/entries\/([^/]+)$/.exec(url.pathname);
      if (vaultMatch) {
        const entryId = vaultMatch[1]!;
        if (method === 'PATCH') return json(response, 200, { entry: await requireVault().update(entryId, await body(request)) });
        if (method === 'DELETE') {
          await requireVault().remove(entryId);
          return json(response, 204);
        }
      }
      if (url.pathname === '/api/status' && method === 'GET') {
        if (!backlog.ping) return json(response, 200, { ok: true, store: 'sqlite', graph: 'not-applicable' });
        try {
          const connected = await backlog.ping();
          return json(response, 200, { ok: true, store: 'neo4j', graph: connected ? 'connected' : 'disconnected' });
        } catch {
          return json(response, 200, { ok: true, store: 'neo4j', graph: 'disconnected' });
        }
      }
      if (url.pathname === '/api/graph/monitor' && method === 'GET') {
        if (!backlog.monitor) return json(response, 200, { available: false, connected: false });
        const requested = url.searchParams.get('database')?.trim() || undefined;
        if (requested != null && requested.length > 63) throw new HttpError(400, 'Invalid database name.');
        try {
          const result = await backlog.monitor(requested);
          if (result.error) return json(response, 200, {
            available: true, connected: false, selectedDatabase: result.selectedDatabase,
            databases: result.databases, checkedAt: new Date().toISOString(), error: result.error,
          });
          return json(response, 200, {
            available: true, connected: true, selectedDatabase: result.selectedDatabase,
            databases: result.databases, snapshot: result.snapshot,
          });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          console.error('Graph monitoring failed:', (error as Error)?.message ?? String(error));
          return json(response, 200, {
            available: true, connected: false, checkedAt: new Date().toISOString(),
            error: 'Could not reach the graph database.',
          });
        }
      }
      if (url.pathname === '/api/model-catalog' && method === 'GET') {
        return json(response, 200, { models: await namedModelStore.definitions(true) });
      }
      if ((url.pathname === '/api/model-validation' || url.pathname === '/api/model-export') && method === 'POST') {
        const exporting = url.pathname === '/api/model-export';
        const input = candidate(await body(request, MODEL_BODY_LIMIT), exporting);
        const composition = await compose(input, namedModelStore);
        if (!exporting) return json(response, 200, composition.validation);
        const result = exportModel(composition, input.modelId, input.format!, input.acknowledgeGraphTypeReplacement);
        return json(response, result.status, result.body);
      }
      if (url.pathname === '/api/model-node-definitions' && method === 'GET') {
        return json(response, 200, { models: await namedModelStore.definitions() });
      }
      if (url.pathname === '/api/model') {
        if (method === 'GET') return json(response, 200, { model: await modelStore.read() });
        if (method === 'PUT') return json(response, 200, { model: await modelStore.save(await body(request, MODEL_BODY_LIMIT)) });
      }
      if (url.pathname === '/api/models') {
        if (method === 'GET') return json(response, 200, { models: await namedModelStore.list() });
        if (method === 'POST') return json(response, 201, await namedModelStore.create(await body(request, MODEL_BODY_LIMIT)));
      }
      const modelMatch = /^\/api\/models\/([^/]+)$/.exec(url.pathname);
      if (modelMatch) {
        const modelId = modelMatch[1]!;
        if (method === 'GET') return json(response, 200, await namedModelStore.read(modelId));
        if (method === 'DELETE') {
          await namedModelStore.delete(modelId, await body(request));
          return json(response, 204);
        }
        if (method === 'PUT' && modelId !== 'legacy') {
          return json(response, 200, await namedModelStore.save(modelId, await body(request, MODEL_BODY_LIMIT)));
        }
      }
      if (url.pathname === '/api/tags') {
        if (method === 'GET') return json(response, 200, { tags: await backlog.tags() });
        if (method === 'POST') return json(response, 201, { tag: await backlog.createTag(tagInput(await body(request)) as TagInput) });
      }
      const tagMatch = /^\/api\/tags\/([^/]+)$/.exec(url.pathname);
      if (tagMatch) {
        const tagId = id(tagMatch[1]);
        if (method === 'PATCH') return json(response, 200, { tag: await backlog.updateTag(tagId, tagInput(await body(request), true)) });
        if (method === 'DELETE') {
          await backlog.deleteTag(tagId);
          return json(response, 204);
        }
      }
      if (url.pathname === '/api/projects') {
        if (method === 'GET') return json(response, 200, { projects: await backlog.projects() });
        if (method === 'POST') return json(response, 201, { project: await backlog.createProject(projectInput(await body(request))) });
      }
      if (url.pathname === '/api/tasks') {
        if (method === 'GET') return json(response, 200, { tasks: await backlog.tasks() });
        if (method === 'POST') return json(response, 201, { task: await backlog.createTask(taskInput(await body(request))) });
      }
      const match = /^\/api\/(projects|tasks)\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const resourceId = id(match[2]);
        if (method === 'PATCH') {
          if (match[1] === 'projects') return json(response, 200, { project: await backlog.updateProject(resourceId, projectInput(await body(request))) });
          return json(response, 200, { task: await backlog.updateTask(resourceId, taskInput(await body(request), true)) });
        }
        if (method === 'DELETE') {
          if (match[1] === 'projects') await backlog.deleteProject(resourceId);
          else await backlog.deleteTask(resourceId);
          return json(response, 204);
        }
      }
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) throw new HttpError(404, 'API route not found.');
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(404, 'Route not found.');
      let pathname: string;
      try { pathname = decodeURIComponent(url.pathname); }
      catch { throw new HttpError(400, 'Invalid URL.'); }
      const file = resolve(webRoot, `.${pathname === '/' ? '/index.html' : pathname}`);
      if (!file.startsWith(webRoot + sep)) throw new HttpError(404, 'File not found.');
      try {
        const content = await readFile(file);
        response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
        response.end(method === 'HEAD' ? undefined : content);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EISDIR') throw new HttpError(404, 'Frontend file not found. Run npm run build, or use npm run dev.');
        throw error;
      }
    } catch (error) {
      if (error instanceof HttpError) return json(response, error.status, { error: error.message });
      console.error('Request failed:', error);
      json(response, 500, { error: 'An unexpected server error occurred.' });
    }
  });
  server.on('close', () => {
    store.close();
    if (backlog !== store) void backlog.close();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.loadEnvFile(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const port = Number(process.env.PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535.');
  const host = process.env.BACKLOG_HOST ?? '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('BACKLOG_HOST must be 127.0.0.1 or 0.0.0.0.');
  const namedModelStorage = process.env.BACKLOG_NAMED_MODEL_STORAGE ?? 'file';
  if (namedModelStorage !== 'file' && namedModelStorage !== 'sqlite') throw new Error('BACKLOG_NAMED_MODEL_STORAGE must be file or sqlite.');
  const backlogStore = await openConfiguredBacklogStore();
  let server: ReturnType<typeof createApp>;
  try {
    server = createApp({
      dbPath: process.env.BACKLOG_DB_PATH ? resolve(process.env.BACKLOG_DB_PATH) : resolve(root, 'data/backlog.sqlite'),
      modelPath: process.env.BACKLOG_MODEL_PATH ? resolve(process.env.BACKLOG_MODEL_PATH) : resolve(root, 'data/models/model.json'),
      namedModelStorage,
      backlogStore,
    });
  } catch (error) {
    if (backlogStore) await backlogStore.close();
    throw error;
  }
  server.on('error', (error) => { console.error(error.message); server.close(); process.exitCode = 1; });
  server.listen(port, host, () => {
    console.log(`The Forge listening at http://${host}:${port}`);
    if (process.send) process.send({ type: 'backlog:listening' });
  });
  const stop = () => { server.close(); server.closeAllConnections(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
