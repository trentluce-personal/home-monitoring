import { test } from 'node:test';
import assert from 'node:assert/strict';
import { centralChats } from '../src/central-chats.ts';
import type { AgentHostCentralChat, AgentHostClient } from '../src/agent-host.ts';
import { sharedLedger } from '../src/ledger-sharing.ts';
import { MemoryLedger } from './memory-ledger.ts';

function fakeHost() {
  const chats: AgentHostCentralChat[] = [];
  const actions: Array<[string, unknown]> = [];
  const host = {
    chats: async () => chats,
    chat: async () => chats[0]!,
    chatMessages: async () => [],
    createChat: async (input: any) => {
      chats.push({
        id: 'c1', title: input.title, status: 'waiting', waitingOn: null, note: '', sessionId: null, request: null,
        tasks: input.tasks, createdAt: '', nextPrompt: 'private', directory: '/srv/private',
      } as AgentHostCentralChat);
      return chats[0]!;
    },
    chatAction: async (_id: string, action: string, body: any) => {
      actions.push([action, body]);
      if (action === 'tasks') chats[0]!.tasks.push(body);
      return chats[0]!;
    },
  } as unknown as AgentHostClient;
  return { host, chats, actions };
}

test('a new chat gets ledger tasks, is linked once it has a session, and picks up linked tasks', async () => {
  const ledger = new MemoryLedger();
  const shared = sharedLedger(ledger);
  const fake = fakeHost();
  const central = centralChats(fake.host, shared);
  const made = await central.create({ title: 'One', message: 'go', newTask: { title: 'Fix it', repos: ['o/demo'] } });
  assert.equal('directory' in made || 'nextPrompt' in made, false);
  const [taskId] = made.taskIds;
  assert.equal((await shared.getTask(taskId!)).sessionIds!.length, 0, 'the placeholder is not a chat');

  Object.assign(fake.chats[0]!, { sessionId: 'ses_1', status: 'idle' });
  await central.get('c1');
  assert.deepEqual((await shared.getTask(taskId!)).sessionIds, ['ses_1']);

  const other = await shared.upsertTask({
    sessionId: 'ses_1', slug: 'second', title: 'Second', status: 'active', summary: '', backlogTaskId: null,
    workspaceId: null, blockers: [], repos: [{ fullName: 'o/other' }], branches: [], pullRequests: [], artifacts: [],
  });
  await central.get('c1');
  await central.get('c1');
  assert.deepEqual(fake.actions.map(item => item[0]), ['tasks']);
  assert.equal((fake.actions[0]![1] as { taskId: string }).taskId, other.id);

  await central.act('c1', 'reply', { answers: [['a']], extra: 1 });
  assert.deepEqual(fake.actions.at(-1), ['reply', { answers: [['a']], permission: undefined }]);
  await assert.rejects(central.create({ title: 't', message: 'm', newTask: { title: 'x', repos: ['bad'] } }), /owner\/name/);
});
