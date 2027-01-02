import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, type AgentHostConfig } from '../src/config.ts';
import type { Docker } from '../src/docker.ts';
import { ChatController } from '../src/chats/controller.ts';
import { TaskFolders } from '../src/chats/folders.ts';
import { httpOpenCodeClient, type OpenCodeClient, type SessionMessage } from '../src/chats/opencode.ts';
import { ChatStore } from '../src/chats/store.ts';
import type { OpenRequest, Reply } from '../src/chats/types.ts';
import { createAgentHostServer } from '../src/server.ts';
import { close, listen } from './helpers.ts';

const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

interface Session { busy: boolean; messages: SessionMessage[]; prompts: string[] }

function fakeOpenCode() {
  const sessions = new Map<string, Session>();
  const pending = new Map<string, OpenRequest>();
  const replied: Reply[] = [];
  const aborted: string[] = [];
  const guard = { loaded: true };
  const client: OpenCodeClient = {
    guarded: async () => guard.loaded,
    createSession: async () => {
      const id = `ses_${sessions.size + 1}`;
      sessions.set(id, { busy: false, messages: [], prompts: [] });
      return id;
    },
    prompt: async (_directory, id, text) => {
      const session = sessions.get(id)!;
      session.prompts.push(text);
      session.busy = true;
    },
    abort: async (_directory, id) => {
      aborted.push(id);
      sessions.get(id)!.busy = false;
    },
    busy: async (_directory, id) => sessions.get(id)?.busy ?? false,
    messages: async (_directory, id) => sessions.get(id)!.messages,
    pending: async directory => pending.get(directory) ?? null,
    reply: async (directory, _request, reply) => {
      replied.push(reply);
      pending.delete(directory);
    },
    lastUpdated: async () => 1,
  };
  const answer = (id: string, text: string) => {
    const session = sessions.get(id)!;
    session.busy = false;
    session.messages.push({ info: { role: 'assistant', time: { completed: 1 } }, parts: [{ type: 'text', text }] });
  };
  return { client, sessions, pending, replied, aborted, answer, guard };
}

const question: OpenRequest = { kind: 'question', id: 'que_1', questions: [{ header: 'h', question: 'Go?', options: [{ label: 'Yes', description: 'y' }] }] };

async function fixture(maxActive = 1) {
  const base = await mkdtemp(join(tmpdir(), 'chats-'));
  const source = join(base, 'source');
  git('init', '-q', '-b', 'main', source);
  await writeFile(join(source, 'README.md'), 'demo\n');
  git('-C', source, 'add', '.');
  git('-C', source, 'commit', '-qm', 'init');
  for (const name of ['demo', 'other']) {
    git('clone', '-q', '--bare', source, join(base, 'remote', 'owner', `${name}.git`));
  }
  const clock = { time: 1_000_000 };
  const opencode = fakeOpenCode();
  const make = () => new ChatController({
    store: new ChatStore(join(base, 'records')),
    folders: new TaskFolders({ root: join(base, 'tasks'), gitBase: join(base, 'remote').replaceAll('\\', '/') }),
    opencode: opencode.client,
    maxActive,
    stallMs: 60_000,
    settleMs: 10_000,
    now: () => (clock.time += 1),
  });
  const controller = make();
  await controller.load();
  const task = (taskId: string, ...repos: string[]) => ({
    taskId, slug: 'work', repos: (repos.length ? repos : ['owner/demo']).map(fullName => ({ fullName })),
  });
  const add = (title: string, ...tasks: string[]) => controller.create({
    title, message: `do ${title}`, tasks: tasks.map(id => task(id)),
  });
  const pass = async (target = controller) => {
    await target.tick();
    await target.settled();
  };
  const cleanup = () => rm(base, { recursive: true, force: true });
  return { base, clock, controller, make, add, task, pass, opencode, cleanup };
}

test('one chat works on several tasks, and several chats continue one task in the same folder', async () => {
  const f = await fixture();
  try {
    const first = await f.add('first', 't1', 't2');
    await f.pass();
    assert.equal(first.status, 'working', first.note);
    const prompt = f.opencode.sessions.get(first.sessionId!)!.prompts[0]!;
    assert.match(prompt, /^do first[\s\S]*Task t1[\s\S]*Task t2/);
    const folder = first.tasks[0]!.folder!;
    assert.equal(git('-C', join(folder, 'demo'), 'branch', '--show-current'), 'agent/t1/work');
    await writeFile(join(folder, 'demo', 'notes.txt'), 'in progress');
    f.opencode.answer(first.sessionId!, 'done');
    await f.pass();
    const second = await f.controller.create({
      title: 'second', message: 'continue', tasks: [{ ...f.task('t1', 'owner/demo', 'owner/other'), slug: 'renamed' }],
    });
    await f.pass();
    assert.equal(second.tasks[0]!.folder, folder, 'the task keeps its folder');
    assert.equal(await readFile(join(folder, 'demo', 'notes.txt'), 'utf8'), 'in progress');
    assert.equal(git('-C', join(folder, 'other'), 'branch', '--show-current'), 'agent/t1/work');
    assert.notEqual(second.directory, first.directory);
    assert.notEqual(second.sessionId, first.sessionId);
  } finally {
    await f.cleanup();
  }
});

test('two chats on one task never run together, while other chats are not held up', async () => {
  const f = await fixture(3);
  try {
    const first = await f.add('a', 't1');
    const same = await f.add('b', 't1');
    const other = await f.add('c', 't2');
    const free = await f.add('d');
    await f.pass();
    assert.deepEqual([first, same, other, free].map(chat => chat.status), ['working', 'waiting', 'working', 'working']);
    assert.match(same.note, /same task/);
    f.opencode.answer(first.sessionId!, 'done');
    await f.pass();
    assert.equal(first.status, 'idle');
    assert.equal(same.status, 'working');
  } finally {
    await f.cleanup();
  }
});

test('a task can be added to a chat, which is told with its next message', async () => {
  const f = await fixture();
  try {
    const chat = await f.add('a', 't1');
    await f.pass();
    await assert.rejects(f.controller.addTask(chat.id, f.task('t2')), /finish/);
    await assert.rejects(f.controller.send(chat.id, 'x'), /still working/);
    f.opencode.answer(chat.sessionId!, 'done');
    await f.pass();
    await f.controller.addTask(chat.id, f.task('t2'));
    await assert.rejects(f.controller.addTask(chat.id, f.task('t2')), /already linked/);
    await f.controller.send(chat.id, 'next');
    await f.pass();
    const prompt = f.opencode.sessions.get(chat.sessionId!)!.prompts[1]!;
    assert.match(prompt, /^next[\s\S]*Task t2/);
    assert.doesNotMatch(prompt, /Task t1/);
    // The earlier reply must not be read as the result of the new message.
    f.opencode.sessions.get(chat.sessionId!)!.busy = false;
    await f.pass();
    assert.equal(chat.status, 'working');
  } finally {
    await f.cleanup();
  }
});

test('a paused chat frees its slot, and its reply waits for one', async () => {
  const f = await fixture();
  try {
    const first = await f.add('a');
    const second = await f.add('b');
    await f.pass();
    f.opencode.pending.set(first.directory, question);
    await f.pass();
    assert.equal(first.waitingOn, 'question');
    assert.equal(first.note, 'Go?');
    assert.equal(second.status, 'working');
    await assert.rejects(f.controller.send(first.id, 'x'), /Reply to the open question/);
    await assert.rejects(f.controller.reply(first.id, { answers: [] }), /one list per question/);
    await f.controller.reply(first.id, { answers: [['Yes']] });
    await f.pass();
    assert.equal(first.status, 'waiting', 'never above the limit');
    assert.equal(f.opencode.replied.length, 0);
    f.opencode.answer(second.sessionId!, 'done');
    await f.pass();
    assert.equal(first.status, 'working');
    assert.deepEqual(f.opencode.replied, [{ answers: [['Yes']] }]);
    assert.equal(f.opencode.sessions.get(first.sessionId!)!.prompts.length, 1);
  } finally {
    await f.cleanup();
  }
});

test('a question lost to a server restart becomes interrupted', async () => {
  const f = await fixture();
  try {
    const chat = await f.add('a');
    await f.pass();
    f.opencode.pending.set(chat.directory, question);
    await f.pass();
    f.opencode.pending.clear();
    f.opencode.sessions.get(chat.sessionId!)!.busy = false;
    await f.pass();
    assert.equal(chat.waitingOn, 'interrupted');
    assert.equal(chat.request, null);
  } finally {
    await f.cleanup();
  }
});

test('a hung turn is stopped and does not hold the queue', async () => {
  const f = await fixture();
  try {
    const first = await f.add('a');
    const second = await f.add('b');
    await f.pass();
    await f.pass();
    f.clock.time += 61_000;
    await f.pass();
    assert.equal(first.waitingOn, 'stalled');
    assert.deepEqual(f.opencode.aborted, [first.sessionId]);
    assert.equal(second.status, 'working');
    await f.controller.halt(second.id);
    assert.equal(second.status, 'idle');
  } finally {
    await f.cleanup();
  }
});

test('after a restart nothing is resent until resume all', async () => {
  const f = await fixture(2);
  try {
    const first = await f.add('a');
    const second = await f.add('b');
    await f.pass();
    f.opencode.sessions.get(first.sessionId!)!.busy = false;
    const restarted = f.make();
    await restarted.load();
    assert.equal(restarted.get(first.id).waitingOn, 'interrupted');
    assert.equal(restarted.get(second.id).status, 'working', 'a turn the server still runs is reattached');
    await f.pass(restarted);
    assert.equal(f.opencode.sessions.get(first.sessionId!)!.prompts.length, 1);
    await restarted.resumeInterrupted();
    await f.pass(restarted);
    assert.match(f.opencode.sessions.get(first.sessionId!)!.prompts[1]!, /interrupted/);
  } finally {
    await f.cleanup();
  }
});

test('a task folder is removed only when unused and nothing would be lost', async () => {
  const f = await fixture();
  try {
    const chat = await f.add('a', 't1');
    await f.pass();
    await assert.rejects(f.controller.removeTaskFolder('t1'), /still using/);
    await assert.rejects(f.controller.remove(chat.id), /Stop the chat/);
    await f.controller.halt(chat.id);
    const repo = join(chat.tasks[0]!.folder!, 'demo');
    await writeFile(join(repo, 'new.txt'), 'x');
    await assert.rejects(f.controller.removeTaskFolder('t1'), /uncommitted/);
    git('-C', repo, 'add', '.');
    git('-C', repo, 'commit', '-qm', 'work');
    await assert.rejects(f.controller.removeTaskFolder('t1'), /unpushed/);
    git('-C', repo, 'push', '-q', 'origin', 'HEAD');
    await f.controller.removeTaskFolder('t1');
    assert.equal(existsSync(repo), false);
    assert.equal(chat.tasks[0]!.folder, null);
  } finally {
    await f.cleanup();
  }
});

test('a half-made folder is moved aside with its work intact', async () => {
  const f = await fixture();
  try {
    const folder = join(f.base, 'tasks', 't1-work');
    const repo = join(folder, 'demo');
    await mkdir(folder, { recursive: true });
    git('clone', '-q', join(f.base, 'remote', 'owner', 'demo.git'), repo);
    await writeFile(join(repo, 'committed.txt'), 'unpushed');
    git('-C', repo, 'add', '.');
    git('-C', repo, 'commit', '-qm', 'unpushed work');
    const head = git('-C', repo, 'rev-parse', 'HEAD');
    await writeFile(join(repo, 'dirty.txt'), 'uncommitted');
    await writeFile(join(folder, '.forge-task.json'), JSON.stringify({ taskId: 't1', owner: 'task:t1', ready: false }));
    const chat = await f.add('a', 't1');
    await f.pass();
    assert.equal(chat.status, 'working', chat.note);
    const [kept] = await readdir(join(f.base, 'tasks', '.quarantine'));
    const old = join(f.base, 'tasks', '.quarantine', kept!, 'demo');
    assert.equal(git('-C', old, 'rev-parse', 'HEAD'), head);
    assert.equal(await readFile(join(old, 'dirty.txt'), 'utf8'), 'uncommitted');
  } finally {
    await f.cleanup();
  }
});

test('a failed setup needs you, and a folder made elsewhere is never adopted or deleted', async () => {
  const f = await fixture();
  try {
    const missing = await f.controller.create({ title: 'a', message: 'm', tasks: [f.task('t1', 'owner/nothing')] });
    await f.pass();
    assert.equal(missing.waitingOn, 'error');
    assert.equal(existsSync(join(f.base, 'tasks', 't1-work')), false);
    git('init', '-q', join(f.base, 'tasks', 't2-work'));
    const taken = await f.add('b', 't2');
    await f.pass();
    assert.match(taken.note, /was not made here/);
    assert.ok(existsSync(join(f.base, 'tasks', 't2-work', '.git')));
  } finally {
    await f.cleanup();
  }
});

test('central sessions are off by default and refuse a non-loopback server', () => {
  assert.equal(loadConfig({ AGENT_HOST_TOKEN: 't' }).centralSessions, undefined);
  const on = { AGENT_HOST_TOKEN: 't', AGENT_CENTRAL_SESSIONS: '1', AGENT_CENTRAL_OPENCODE_PASSWORD: 'p' };
  assert.equal(loadConfig(on).centralSessions?.maxActive, 1);
  assert.equal(loadConfig(on).centralSessions?.root, '/srv/agents/tasks');
  assert.throws(() => loadConfig({ ...on, AGENT_CENTRAL_OPENCODE_URL: 'http://192.168.1.9:4097' }), /loopback/);
});

test('chat routes exist only when enabled and require the token', async () => {
  const f = await fixture();
  const config = { token: 'test-token' } as AgentHostConfig;
  const docker = { available: async () => true } as unknown as Docker;
  const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
  try {
    for (const [chats, status] of [[null, 404], [f.controller, 200]] as const) {
      const { server } = createAgentHostServer(config, { docker, chats });
      const url = `http://127.0.0.1:${await listen(server)}/chats`;
      try {
        assert.equal((await fetch(url)).status, 401);
        assert.equal((await fetch(url, { headers })).status, status);
        if (chats) {
          const body = JSON.stringify({ title: 't', message: 'm' });
          assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 201);
          const bad = await fetch(url, { method: 'POST', headers, body: '{"title":"t"}' });
          assert.equal(bad.status, 400);
        }
      } finally {
        close(server);
      }
    }
  } finally {
    await f.cleanup();
  }
});

test('the calls that start a chat outlast a stalled server; status polls do not', async () => {
  // A fresh OpenCode server answers nothing while it installs its plugin package.
  const server = createServer((request, response) => {
    setTimeout(() => response.end(request.url!.startsWith('/session?') ? '{"id":"ses_1"}' : '[]'), 300);
  });
  const url = `http://127.0.0.1:${await listen(server)}`;
  try {
    const client = httpOpenCodeClient(url, 'pw', { startMs: 5_000, pollMs: 50 });
    assert.equal(await client.createSession('/tmp/chat', 'chat'), 'ses_1');
    await client.prompt('/tmp/chat', 'ses_1', 'go');
    assert.deepEqual(await client.messages('/tmp/chat', 'ses_1'), []);
    await assert.rejects(client.pending('/tmp/chat'), { name: 'TimeoutError' });
  } finally {
    await close(server);
  }
});

test('nothing is sent when the task guard is not loaded', async () => {
  const f = await fixture();
  try {
    f.opencode.guard.loaded = false;
    const chat = await f.add('a', 't1');
    await f.pass();
    assert.equal(chat.waitingOn, 'error');
    assert.match(chat.note, /guard is not loaded/);
    assert.equal(f.opencode.sessions.size, 0);
  } finally {
    await f.cleanup();
  }
});
