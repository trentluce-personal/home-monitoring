import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, type AgentHostConfig } from '../src/config.ts';
import type { Docker } from '../src/docker.ts';
import { JobController, finalStatus } from '../src/jobs/controller.ts';
import { JobFolders } from '../src/jobs/folders.ts';
import { httpOpenCodeClient, type OpenCodeClient, type SessionMessage } from '../src/jobs/opencode.ts';
import { JobStore } from '../src/jobs/store.ts';
import { createAgentHostServer } from '../src/server.ts';
import { close, listen } from './helpers.ts';

const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args,
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

interface Session { busy: boolean; messages: SessionMessage[]; prompts: string[]; updated: number }

function fakeOpenCode() {
  const sessions = new Map<string, Session>();
  const pending = new Map<string, { question: boolean; permission: boolean }>();
  const aborted: string[] = [];
  const client: OpenCodeClient = {
    createSession: async () => {
      const id = `ses_${sessions.size + 1}`;
      sessions.set(id, { busy: false, messages: [], prompts: [], updated: 1 });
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
    pending: async directory => pending.get(directory) ?? { question: false, permission: false },
    lastUpdated: async () => 1,
  };
  const reply = (id: string, text: string) => {
    const session = sessions.get(id)!;
    session.busy = false;
    session.messages.push({ info: { role: 'assistant', time: { completed: 1 } }, parts: [{ type: 'text', text }] });
  };
  return { client, sessions, pending, aborted, reply };
}

async function fixture(maxWorking = 1) {
  const base = await mkdtemp(join(tmpdir(), 'jobs-'));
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
  const make = () => new JobController({
    store: new JobStore(join(base, 'records')),
    folders: new JobFolders({ root: join(base, 'tasks'), gitBase: join(base, 'remote').replaceAll('\\', '/') }),
    opencode: opencode.client,
    maxWorking,
    stallMs: 60_000,
    settleMs: 10_000,
    now: () => (clock.time += 1),
  });
  const controller = make();
  await controller.load();
  const add = (taskId: string, repos = ['owner/demo']) => controller.create({
    taskId, slug: 'work', prompt: `do ${taskId}`, repos: repos.map(fullName => ({ fullName })),
  });
  const pass = async (target = controller) => {
    await target.tick();
    await target.settled();
  };
  return { base, clock, controller, make, add, pass, opencode, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test('a job gets its own folder, branch and session', async () => {
  const f = await fixture();
  try {
    const one = await f.add('t1');
    const two = await f.add('t2', ['owner/demo', 'owner/other']);
    await f.pass();
    assert.equal(one.status, 'working', one.note);
    assert.equal(one.directory, join(one.root, 'demo'));
    assert.equal(git('-C', one.directory, 'branch', '--show-current'), 'agent/t1/work');
    assert.ok(existsSync(join(one.root, '.forge-task.json')));
    assert.match(f.opencode.sessions.get(one.sessionId!)!.prompts[0]!, /^do t1[\s\S]*FORGE_JOB: ready/);
    assert.equal(two.status, 'waiting');
    assert.equal(two.directory, two.root);
    await assert.rejects(f.add('t1'), /already has a job/);
  } finally {
    await f.cleanup();
  }
});

test('only the limit runs at once, oldest first, with "do next" ahead', async () => {
  const f = await fixture(2);
  try {
    const jobs = [await f.add('a'), await f.add('b'), await f.add('c'), await f.add('d')];
    await f.pass();
    assert.deepEqual(jobs.map(job => job.status), ['working', 'working', 'waiting', 'waiting']);
    await f.controller.doNext(jobs[3]!.id);
    f.opencode.reply(jobs[0]!.sessionId!, 'Tests pass.\nFORGE_JOB: ready');
    await f.pass();
    assert.deepEqual(jobs.map(job => job.status), ['ready', 'working', 'waiting', 'working']);
    assert.equal(jobs[0]!.note, 'Tests pass.');
  } finally {
    await f.cleanup();
  }
});

test('a blocked job frees its slot and resumes in the same session ahead of new jobs', async () => {
  const f = await fixture();
  try {
    const first = await f.add('a');
    const second = await f.add('b');
    const third = await f.add('c');
    await f.pass();
    const session = first.sessionId!;
    f.opencode.reply(session, 'FORGE_JOB: needs-you which colour?');
    await f.pass();
    assert.equal(first.status, 'needs_you');
    assert.equal(first.note, 'which colour?');
    assert.equal(second.status, 'working');
    await f.controller.answer(first.id, 'blue');
    f.opencode.reply(second.sessionId!, 'FORGE_JOB: ready');
    await f.pass();
    assert.equal(first.status, 'working');
    assert.equal(third.status, 'waiting');
    assert.equal(first.sessionId, session);
    assert.equal(f.opencode.sessions.get(session)!.prompts.at(-1), 'blue');
    // The earlier reply must not be read as the result of the new prompt.
    f.opencode.sessions.get(session)!.busy = false;
    await f.pass();
    assert.equal(first.status, 'working');
  } finally {
    await f.cleanup();
  }
});

test('an open question keeps its slot, so answering it never exceeds the limit', async () => {
  const f = await fixture();
  try {
    const first = await f.add('a');
    const second = await f.add('b');
    await f.pass();
    f.opencode.pending.set(first.directory, { question: true, permission: false });
    await f.pass();
    assert.equal(first.waitingOn, 'question');
    assert.equal(second.status, 'waiting', 'a paused turn keeps its slot');
    await assert.rejects(f.controller.answer(first.id, 'x'), /in the job's chat/);
    f.opencode.pending.delete(first.directory);
    await f.pass();
    assert.equal(first.status, 'working');
    assert.equal(second.status, 'waiting');
    f.opencode.pending.set(first.directory, { question: false, permission: true });
    await f.pass();
    await f.controller.cancel(first.id);
    await f.pass();
    assert.equal(second.status, 'working');
  } finally {
    await f.cleanup();
  }
});

test('a hung job is stopped and does not hold the queue', async () => {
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
    assert.equal(restarted.get(first.id).status, 'working');
    assert.match(f.opencode.sessions.get(first.sessionId!)!.prompts[1]!, /interrupted/);
  } finally {
    await f.cleanup();
  }
});

test('a server restart mid-turn marks the job interrupted after a grace period', async () => {
  const f = await fixture();
  try {
    const job = await f.add('a');
    await f.pass();
    f.opencode.sessions.get(job.sessionId!)!.busy = false;
    await f.pass();
    assert.equal(job.status, 'working');
    f.clock.time += 11_000;
    await f.pass();
    assert.equal(job.waitingOn, 'interrupted');
  } finally {
    await f.cleanup();
  }
});

test('removing a job keeps a folder with unsaved work', async () => {
  const f = await fixture();
  try {
    const job = await f.add('a');
    await f.pass();
    await assert.rejects(f.controller.remove(job.id), /done before/);
    await f.controller.cancel(job.id);
    await writeFile(join(job.directory, 'new.txt'), 'x');
    await assert.rejects(f.controller.remove(job.id), /uncommitted/);
    git('-C', job.directory, 'add', '.');
    git('-C', job.directory, 'commit', '-qm', 'work');
    await assert.rejects(f.controller.remove(job.id), /unpushed/);
    git('-C', job.directory, 'push', '-q', 'origin', 'HEAD');
    await f.controller.remove(job.id);
    assert.equal(existsSync(job.root), false);
    assert.deepEqual(f.controller.list(), []);
  } finally {
    await f.cleanup();
  }
});

test('a failed setup needs you, and an existing folder is never adopted or deleted', async () => {
  const f = await fixture();
  try {
    const missing = await f.add('a', ['owner/nothing']);
    await f.pass();
    assert.equal(missing.waitingOn, 'error');
    assert.equal(existsSync(missing.root), false);
    const taken = await f.add('b');
    git('init', '-q', taken.root);
    await f.pass();
    assert.match(taken.note, /already exists/);
    await f.controller.cancel(taken.id);
    await f.controller.remove(taken.id);
    assert.ok(existsSync(taken.root));
  } finally {
    await f.cleanup();
  }
});

test('a job cannot be removed while its folder is being set up', async () => {
  const f = await fixture();
  try {
    const job = await f.add('a');
    await f.controller.tick();
    await f.controller.cancel(job.id);
    await assert.rejects(f.controller.remove(job.id), /still being set up/);
    await f.controller.settled();
    await f.controller.remove(job.id);
  } finally {
    await f.cleanup();
  }
});

for (const [name, ownRecord] of [['a setup cut short by a restart', true], ['a lost job record', false]] as const) {
  test(`a leftover folder from ${name} is moved aside with its work intact`, async () => {
    const f = await fixture();
    try {
      const job = await f.add('b');
      const repo = join(job.root, 'demo');
      await mkdir(job.root, { recursive: true });
      git('clone', '-q', join(f.base, 'remote', 'owner', 'demo.git'), repo);
      await writeFile(join(repo, 'committed.txt'), 'unpushed');
      git('-C', repo, 'add', '.');
      git('-C', repo, 'commit', '-qm', 'unpushed work');
      const head = git('-C', repo, 'rev-parse', 'HEAD');
      await writeFile(join(repo, 'dirty.txt'), 'uncommitted');
      await writeFile(join(job.root, '.forge-task.json'),
        JSON.stringify({ owner: `job:${ownRecord ? job.id : 'gone'}` }));
      await f.pass();
      assert.equal(job.status, 'working', job.note);
      assert.match(job.note, /earlier folder was kept in \.quarantine\//);
      const old = join(f.base, 'tasks', job.keptFolder!, 'demo');
      assert.equal(git('-C', old, 'rev-parse', 'HEAD'), head);
      assert.equal(await readFile(join(old, 'dirty.txt'), 'utf8'), 'uncommitted');
      assert.equal((await readdir(join(f.base, 'tasks', '.quarantine'))).length, 1);
      assert.equal(existsSync(join(job.directory, 'dirty.txt')), false);
    } finally {
      await f.cleanup();
    }
  });
}

test('a job records its evidence, and cancel stops it without accepting it', async () => {
  const f = await fixture();
  try {
    const first = await f.add('a');
    const second = await f.add('b');
    await f.pass();
    f.opencode.reply(first.sessionId!, '12 tests pass.\nFORGE_JOB: ready');
    await f.pass();
    assert.equal(first.evidence, '12 tests pass.');
    await assert.rejects(f.controller.done(second.id), /ready to try/);
    await f.controller.done(first.id);
    assert.deepEqual([first.status, first.outcome], ['done', 'accepted']);
    await f.controller.cancel(second.id);
    assert.deepEqual([second.status, second.outcome, second.note], ['done', 'cancelled', 'Cancelled.']);
    assert.deepEqual(f.opencode.aborted, [second.sessionId]);
  } finally {
    await f.cleanup();
  }
});



test('the calls that start a job outlast a stalled server; status polls do not', async () => {
  // A fresh OpenCode server answers nothing while it installs its plugin package.
  const server = createServer((request, response) => {
    setTimeout(() => response.end(request.url!.startsWith('/session?') ? '{"id":"ses_1"}' : '[]'), 300);
  });
  const url = `http://127.0.0.1:${await listen(server)}`;
  try {
    const client = httpOpenCodeClient(url, 'pw', { startMs: 5_000, pollMs: 50 });
    assert.equal(await client.createSession('/tmp/job', 'job'), 'ses_1');
    await client.prompt('/tmp/job', 'ses_1', 'go');
    assert.deepEqual(await client.messages('/tmp/job', 'ses_1'), []);
    await assert.rejects(client.pending('/tmp/job'), { name: 'TimeoutError' });
  } finally {
    await close(server);
  }
});
