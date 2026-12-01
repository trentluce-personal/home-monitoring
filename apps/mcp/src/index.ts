import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const apiBase = (process.env.FORGE_API_URL ?? 'http://127.0.0.1:3001').replace(/\/+$/, '');
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? '3002');

type Environment = { id: string; name: string };
type Secret = { id: string; key: string };

function text(value: string) {
  return { content: [{ type: 'text' as const, text: value }] };
}

function failure(error: unknown) {
  return {
    content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
    isError: true,
  };
}

async function call(token: string, path: string): Promise<Response> {
  const response = await fetch(`${apiBase}${path}`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Forge API ${response.status}: ${body.slice(0, 300)}`);
  }
  return response;
}

async function readJson(token: string, path: string): Promise<unknown> {
  return (await call(token, path)).json();
}

async function environments(token: string): Promise<Environment[]> {
  const body = await readJson(token, '/api/agent/secrets/environments') as { environments?: Environment[] };
  return body.environments ?? [];
}

async function findEnvironment(token: string, name: string): Promise<Environment> {
  const list = await environments(token);
  const found = list.find(item => item.id === name)
    ?? list.find(item => item.name === name)
    ?? list.find(item => item.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new Error(`Environment not found: ${name}. Available: ${list.map(item => item.name).join(', ') || 'none'}`);
  return found;
}

async function findSecret(token: string, environment: Environment, key: string): Promise<Secret> {
  const body = await readJson(token, `/api/agent/secrets/environments/${environment.id}/secrets`) as { secrets?: Secret[] };
  const found = (body.secrets ?? []).find(item => item.key.toLowerCase() === key.toLowerCase());
  if (!found) throw new Error(`Secret not found: ${key} in ${environment.name}`);
  return found;
}

function createMcpServer(token: string): McpServer {
  const server = new McpServer({ name: 'forge', version: '0.1.0' });

  server.registerTool('secrets_list_environments', {
    description: 'List secret environments visible to the app token.',
  }, async () => {
    try {
      return text(JSON.stringify(await environments(token), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('secrets_list', {
    description: 'List secret keys and descriptions in an environment.',
    inputSchema: { environment: z.string().describe('Environment name or id') },
  }, async ({ environment }) => {
    try {
      const target = await findEnvironment(token, environment);
      return text(JSON.stringify(await readJson(token, `/api/agent/secrets/environments/${target.id}/secrets`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('secrets_get', {
    description: 'Read one secret value from an environment.',
    inputSchema: {
      environment: z.string().describe('Environment name or id'),
      key: z.string().describe('Secret key'),
    },
  }, async ({ environment, key }) => {
    try {
      const target = await findEnvironment(token, environment);
      const secret = await findSecret(token, target, key);
      const revealed = await readJson(token, `/api/agent/secrets/${secret.id}/reveal`) as { secret: { value: string } };
      return text(revealed.secret.value);
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('secrets_env', {
    description: 'Read an environment as a dotenv file.',
    inputSchema: { environment: z.string().describe('Environment name or id') },
  }, async ({ environment }) => {
    try {
      const target = await findEnvironment(token, environment);
      return text(await (await call(token, `/api/agent/secrets/environments/${target.id}/env`)).text());
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_projects', {
    description: 'List backlog projects.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/backlog/projects'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_tasks', {
    description: 'List backlog tasks.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/backlog/tasks'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('backlog_tags', {
    description: 'List backlog tags.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/backlog/tags'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('models_list', {
    description: 'List saved graph models.',
  }, async () => {
    try {
      return text(JSON.stringify(await readJson(token, '/api/agent/models'), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('models_get', {
    description: 'Read one saved graph model.',
    inputSchema: { id: z.string().describe('Model id') },
  }, async ({ id }) => {
    try {
      return text(JSON.stringify(await readJson(token, `/api/agent/models/${encodeURIComponent(id)}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool('graph_monitor', {
    description: 'Read graph health and label counts.',
    inputSchema: { database: z.string().optional().describe('Optional database name') },
  }, async ({ database }) => {
    try {
      const query = database ? `?database=${encodeURIComponent(database)}` : '';
      return text(JSON.stringify(await readJson(token, `/api/agent/graph/monitor${query}`), null, 2));
    } catch (error) {
      return failure(error);
    }
  });

  return server;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('Request body too large.'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

const httpServer = createHttpServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  if (url.pathname === '/health' || url.pathname === '/healthz' || url.pathname === '/status') {
    reply(response, 200, { ok: true, service: 'forge-mcp' });
    return;
  }
  if (url.pathname !== '/mcp') {
    reply(response, 404, { error: 'Not found.' });
    return;
  }
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }));
    return;
  }
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) {
    response.writeHead(401, { 'www-authenticate': 'Bearer', 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'Missing app token.' }));
    return;
  }
  const token = authorization.slice(7).trim();
  if (!token) {
    reply(response, 401, { error: 'Missing app token.' });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(request));
  } catch (error) {
    reply(response, 400, { jsonrpc: '2.0', error: { code: -32700, message: error instanceof Error ? error.message : 'Invalid JSON.' }, id: null });
    return;
  }
  const server = createMcpServer(token);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.on('close', () => {
    void transport.close().catch(() => {});
    void server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  } catch (error) {
    console.error(`MCP request failed: ${error instanceof Error ? error.message : String(error)}`);
    if (!response.headersSent) {
      reply(response, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    } else {
      response.end();
    }
  }
});

httpServer.listen(port, host, () => {
  console.log(`Forge MCP listening at http://${host}:${port}/mcp`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    httpServer.close(() => process.exit(0));
  });
}
