import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentSessionService } from '../src/agent-sessions.ts';
import type { AgentSession, AgentSessionStore } from '../src/backlog-store.ts';

function fakeStore() {
  const calls: string[] = [];
  const session = {} as AgentSession;
  const store: AgentSessionStore = {
    list: async () => [],
    upsert: async input => { calls.push(`upsert:${input.workspaceId}:${input.id}:${input.title ?? ''}`); return session; },
    rename: async (workspaceId, id, title) => { calls.push(`rename:${workspaceId}:${id}:${title}`); return session; },
    prompted: async (workspaceId, id, model) => { calls.push(`prompted:${workspaceId}:${id}:${model ?? ''}`); return session; },
    remove: async (workspaceId, id) => { calls.push(`remove:${workspaceId}:${id}`); },
  };
  return { store, calls };
}

test('forwards create, rename, prompt, and remove to the store', async () => {
  const { store, calls } = fakeStore();
  const service = createAgentSessionService(store);
  await service.created('w1', { id: 's1', title: 'Hello' });
  await service.renamed('w1', 's1', 'Renamed');
  await service.prompted('w1', 's1', 'github-copilot/gpt-6.1-sol');
  await service.removed('w1', 's1');
  assert.deepEqual(calls, [
    'upsert:w1:s1:Hello',
    'rename:w1:s1:Renamed',
    'prompted:w1:s1:github-copilot/gpt-6.1-sol',
    'remove:w1:s1',
  ]);
});

test('swallows store failures so the proxy is never broken', async () => {
  const failing: AgentSessionStore = {
    list: async () => [],
    upsert: async () => { throw new Error('boom'); },
    rename: async () => { throw new Error('boom'); },
    prompted: async () => { throw new Error('boom'); },
    remove: async () => { throw new Error('boom'); },
  };
  const service = createAgentSessionService(failing);
  await service.created('w1', { id: 's1' });
  await service.renamed('w1', 's1', 'x');
  await service.prompted('w1', 's1', null);
  await service.removed('w1', 's1');
});

test('is a no-op without a store', async () => {
  const service = createAgentSessionService(undefined);
  await service.created('w1', { id: 's1' });
  await service.renamed('w1', 's1', 'x');
  await service.prompted('w1', 's1', null);
  await service.removed('w1', 's1');
});
