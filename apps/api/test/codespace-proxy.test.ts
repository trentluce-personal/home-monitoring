import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect as netConnect } from 'node:net';
import { createApp } from '../src/server.ts';
import type { BacklogStore, Codespace, CodespaceCreate, CodespacePatch, CodespaceStore } from '../src/backlog-store.ts';
import { HttpError } from '../src/validation.ts';
import { assert } from './expected-v3.ts';

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function startApp(t: TestContext, port: number) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-codespace-proxy-'));
  const id = randomUUID();
  const codespace: Codespace = {
    id,
    name: 'proxy-test',
    description: '',
    containerName: `forge-cs-${id}`,
    workspaceVolume: `forge-cs-${id}-workspace`,
    codeVolume: `forge-cs-${id}-code`,
    opencodeVolume: `forge-cs-${id}-opencode`,
    port,
    folder: '/workspace',
    repoFullName: null,
    repoUrl: null,
    repoBranch: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastOpenedAt: null,
  };
  const codespaces: CodespaceStore = {
    async list() { return [codespace]; },
    async get(requested: string) {
      if (requested !== id) throw new HttpError(404, 'Codespace not found.');
      return codespace;
    },
    async create(_input: CodespaceCreate) { throw new Error('Unused.'); },
    async update(_id: string, _patch: CodespacePatch) { throw new Error('Unused.'); },
    async remove(_id: string) { throw new Error('Unused.'); },
  };
  const backlog = { codespaces, close: () => {} } as unknown as BacklogStore;
  const server = createApp({
    dbPath: join(directory, 'test.sqlite'),
    modelPath: join(directory, 'model.json'),
    webRoot: directory,
    backlogStore: backlog,
    env: { PUBLIC_ORIGIN: 'https://forge.example.com' },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  return { id, port: address.port };
}

function request(base: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString(),
        headers: response.headers,
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('proxies codespace HTTP under the Forge origin', async (t) => {
  const seen: { url?: string; host?: string } = {};
  const upstream = createServer((incoming, response) => {
    seen.url = incoming.url;
    seen.host = incoming.headers.host;
    response.writeHead(200, { 'Content-Type': 'text/plain', 'X-Upstream': 'yes' });
    response.end('upstream');
  });
  const port = await listen(upstream);
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const app = await startApp(t, port);

  const response = await request(`http://127.0.0.1:${app.port}`, `/codespaces/${app.id}/hello?x=1`, {
    Host: 'forge.example.com',
    'X-Forwarded-Proto': 'https',
  });
  assert.equal(response.status, 200);
  assert.equal(response.body, 'upstream');
  assert.equal(response.headers['x-upstream'], 'yes');
  assert.deepEqual(seen, { url: '/hello?x=1', host: 'forge.example.com' });

  const redirect = await request(`http://127.0.0.1:${app.port}`, `/codespaces/${app.id}?folder=/workspace`);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, `/codespaces/${app.id}/?folder=/workspace`);
});

test('proxies codespace WebSocket upgrades', async (t) => {
  let seenUrl = '';
  const upstream = createServer();
  upstream.on('upgrade', (incoming, socket) => {
    seenUrl = incoming.url ?? '';
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.end();
  });
  const port = await listen(upstream);
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const app = await startApp(t, port);
  const client = netConnect(app.port, '127.0.0.1');
  t.after(() => client.destroy());

  const response = await new Promise<string>((resolve, reject) => {
    let buffer = '';
    client.on('connect', () => {
      client.write([
        `GET /codespaces/${app.id}/ws HTTP/1.1`,
        `Host: 127.0.0.1:${app.port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        `Origin: http://127.0.0.1:${app.port}`,
        '',
        '',
      ].join('\r\n'));
    });
    client.on('data', (chunk) => { buffer += chunk.toString(); });
    client.on('end', () => resolve(buffer));
    client.on('error', reject);
    client.setTimeout(5_000, () => reject(new Error('WebSocket proxy timed out.')));
  });

  assert.match(response, /^HTTP\/1\.1 101 Switching Protocols/);
  assert.equal(seenUrl, '/ws');
});
