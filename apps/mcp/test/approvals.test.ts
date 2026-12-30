import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

type RecordedRequest = {
  method: string;
  path: string;
  body?: unknown;
  authorization?: string;
};

const requests: RecordedRequest[] = [];
let respond: (record: RecordedRequest) => { status: number; body: unknown } = () => ({
  status: 200,
  body: { request: { id: 'request-1', status: 'succeeded' } },
});

const fakeApi = createServer(async (request: IncomingMessage, response: ServerResponse) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf8');
  const record: RecordedRequest = {
    method: request.method ?? 'GET',
    path: request.url ?? '/',
    body: raw ? JSON.parse(raw) : undefined,
    authorization: request.headers.authorization,
  };
  requests.push(record);
  const result = respond(record);
  response.writeHead(result.status, { 'content-type': 'application/json' });
  response.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
});

fakeApi.listen(0, '127.0.0.1');
await once(fakeApi, 'listening');
const address = fakeApi.address();
assert.ok(address && typeof address === 'object');
process.env.FORGE_API_URL = `http://127.0.0.1:${address.port}`;

const { createMcpServer } = await import('../src/index.ts');

after(() => {
  fakeApi.close();
});

async function connect() {
  const server = createMcpServer('test-token');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'approval-tests', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

function toolText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as Array<{ type?: string; text?: string }>;
  return content.map(part => part.text ?? '').join('');
}

test('registers the six approve and reject tools', async () => {
  const connection = await connect();
  try {
    const { tools } = await connection.client.listTools();
    const names = tools.map(tool => tool.name);
    for (const name of [
      'release_approve',
      'release_reject',
      'host_approve',
      'host_reject',
      'browser_prod_approve',
      'browser_prod_reject',
    ]) {
      assert.ok(names.includes(name), `missing tool ${name}`);
    }
  } finally {
    await connection.close();
  }
});

test('approve tools POST to the matching agent route without a body', async () => {
  requests.length = 0;
  respond = () => ({ status: 200, body: { request: { id: 'request-1', status: 'succeeded' } } });
  const connection = await connect();
  try {
    const cases = [
      { tool: 'release_approve', path: '/api/agent/releases/request-1/approve' },
      { tool: 'host_approve', path: '/api/agent/hostops/request-1/approve' },
      { tool: 'browser_prod_approve', path: '/api/agent/browser/prod/request-1/approve' },
    ];
    for (const entry of cases) {
      const result = await connection.client.callTool({ name: entry.tool, arguments: { id: 'request-1' } });
      assert.equal(result.isError, undefined, `${entry.tool} returned an error`);
      assert.match(toolText(result), /succeeded/);
    }
    assert.equal(requests.length, cases.length);
    cases.forEach((entry, index) => {
      assert.equal(requests[index]?.method, 'POST');
      assert.equal(requests[index]?.path, entry.path);
      assert.equal(requests[index]?.body, undefined);
      assert.equal(requests[index]?.authorization, 'Bearer test-token');
    });
  } finally {
    await connection.close();
  }
});

test('reject tools POST reason bodies and encode ids', async () => {
  requests.length = 0;
  respond = () => ({ status: 200, body: { request: { id: 'request/1', status: 'rejected' } } });
  const connection = await connect();
  try {
    const cases = [
      { tool: 'release_reject', path: '/api/agent/releases/request%2F1/reject' },
      { tool: 'host_reject', path: '/api/agent/hostops/request%2F1/reject' },
      { tool: 'browser_prod_reject', path: '/api/agent/browser/prod/request%2F1/reject' },
    ];
    for (const entry of cases) {
      const result = await connection.client.callTool({
        name: entry.tool,
        arguments: { id: 'request/1', reason: 'not now' },
      });
      assert.equal(result.isError, undefined, `${entry.tool} returned an error`);
      assert.match(toolText(result), /rejected/);
    }
    assert.equal(requests.length, cases.length);
    cases.forEach((entry, index) => {
      assert.equal(requests[index]?.method, 'POST');
      assert.equal(requests[index]?.path, entry.path);
      assert.deepEqual(requests[index]?.body, { reason: 'not now' });
    });

    requests.length = 0;
    const empty = await connection.client.callTool({ name: 'release_reject', arguments: { id: 'request-1' } });
    assert.equal(empty.isError, undefined);
    assert.equal(requests[0]?.path, '/api/agent/releases/request-1/reject');
    assert.deepEqual(requests[0]?.body, {});
  } finally {
    await connection.close();
  }
});

test('approval tool errors surface as MCP tool failures', async () => {
  requests.length = 0;
  respond = () => ({ status: 403, body: { error: 'Missing scope.' } });
  const connection = await connect();
  try {
    const result = await connection.client.callTool({
      name: 'release_approve',
      arguments: { id: 'request-1' },
    });
    assert.equal(result.isError, true);
    assert.match(toolText(result), /Forge API 403/);
    assert.match(toolText(result), /Missing scope/);
  } finally {
    await connection.close();
  }
});
