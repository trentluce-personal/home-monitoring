import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/server.ts';
import { openStore } from '../src/store.ts';
import { SecretsService } from '../src/secrets.ts';
import { MemorySecrets } from './helpers.ts';
import { assert } from './expected-v3.ts';

const emptyModel = { schemaVersion: 3, nodes: [], relationshipTypes: [], relationships: [], constraints: [], indexes: [] };
const agentNode = {
  kind: 'definition', id: 'node-1', name: 'Agent', x: 60, y: 60,
  classification: 'Transactional', draft: false, properties: [], impliedLabels: [],
};
const withNode = { ...emptyModel, nodes: [agentNode] };

test('agent model writes require write:models, persist revisions, and audit', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-models-'));
  const backlog = openStore(join(directory, 'backlog.sqlite'));
  const persistence = new MemorySecrets();
  const secrets = new SecretsService(persistence, { keyPath: join(directory, 'secrets.key') });
  const writer = (await secrets.createToken({ name: 'model-writer', scopes: ['write:models'] })).token;
  const reader = (await secrets.createToken({ name: 'model-reader', scopes: ['read:models'] })).token;
  const other = (await secrets.createToken({ name: 'other', scopes: ['read:backlog'] })).token;
  const server = createApp({
    dbPath: join(directory, 'internal.sqlite'),
    modelPath: join(directory, 'models', 'model.json'),
    webRoot: directory,
    backlogStore: { ...backlog, secrets: persistence },
    env: { AUTH_MODE: 'off' },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });

  async function request(path: string, method = 'GET', body?: unknown, token = writer) {
    const response = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
  }

  const unknownId = 'bbbbbbbb-0000-4000-8000-000000000002';

  // Without write:models, POST and PUT are forbidden.
  for (const token of [reader, other]) {
    const createForbidden = await request('/api/agent/models', 'POST', { name: 'Blocked', model: emptyModel }, token);
    assert.equal(createForbidden.status, 403);
    const saveForbidden = await request(`/api/agent/models/${unknownId}`, 'PUT', {
      expectedRevision: 1,
      name: 'Blocked',
      model: emptyModel,
    }, token);
    assert.equal(saveForbidden.status, 403);
  }

  // POST creates a model at revision 1.
  const created = await request('/api/agent/models', 'POST', { name: 'Agents', model: emptyModel });
  assert.equal(created.status, 201);
  assert.equal(typeof created.data.id, 'string');
  assert.equal(created.data.name, 'Agents');
  assert.deepEqual(created.data.model, { ...emptyModel, revision: 1 });

  // write:models satisfies read:models for list and get.
  const listed = await request('/api/agent/models');
  assert.equal(listed.status, 200);
  const summary = listed.data.models.find((item: { id: string }) => item.id === created.data.id);
  assert.ok(summary);
  assert.equal(summary.name, 'Agents');
  assert.equal(summary.revision, 1);
  assert.equal(summary.available, true);
  const fetched = await request(`/api/agent/models/${created.data.id}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.data.id, created.data.id);
  const readerListed = await request('/api/agent/models', 'GET', undefined, reader);
  assert.equal(readerListed.status, 200);

  // PUT with the current revision saves and increments the revision.
  const saved = await request(`/api/agent/models/${created.data.id}`, 'PUT', {
    expectedRevision: 1,
    name: 'Agents v2',
    model: withNode,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.id, created.data.id);
  assert.equal(saved.data.name, 'Agents v2');
  assert.deepEqual(saved.data.model, { ...withNode, revision: 2 });

  // Stale revision conflicts.
  const stale = await request(`/api/agent/models/${created.data.id}`, 'PUT', {
    expectedRevision: 1,
    name: 'Stale',
    model: withNode,
  });
  assert.equal(stale.status, 409);

  // Unknown id is not found.
  const unknown = await request(`/api/agent/models/${unknownId}`, 'PUT', {
    expectedRevision: 1,
    name: 'Missing',
    model: emptyModel,
  });
  assert.equal(unknown.status, 404);

  // Agents cannot overwrite the legacy singleton.
  const legacy = await request('/api/agent/models/legacy', 'PUT', {
    expectedRevision: 0,
    name: 'Legacy overwrite',
    model: emptyModel,
  });
  assert.equal(legacy.status, 400);

  // Invalid model input is rejected.
  const invalid = await request('/api/agent/models', 'POST', {
    name: 'Invalid',
    model: {
      schemaVersion: 2,
      nodes: [{ kind: 'definition', id: 'node-1', name: 'Bad', x: 1, y: 1, classification: 'Transactional', draft: false, properties: [] }],
      relationships: [],
    },
  });
  assert.equal(invalid.status, 400);

  // Agent audit records successful writes.
  const writerRecord = await secrets.tokenStatus(writer);
  const createAudit = persistence.auditList.find(record => record.action === 'models.create');
  const saveAudit = persistence.auditList.find(record => record.action === 'models.save');
  assert.equal(createAudit?.tokenId, writerRecord.id);
  assert.equal(saveAudit?.tokenId, writerRecord.id);
});
