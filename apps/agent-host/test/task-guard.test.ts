import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error The plugin is plain JavaScript loaded by OpenCode.
import { createGuard, readOnlyCommand } from '../plugin/guard-rules.js';
// @ts-expect-error The plugin is plain JavaScript loaded by OpenCode.
import * as plugin from '../plugin/task-guard.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'guard-'));
  const directory = join(root, '.chats', 'one');
  await mkdir(directory, { recursive: true });
  for (const id of ['t1', 't2']) {
    await mkdir(join(root, `${id}-work`, 'demo'), { recursive: true });
    await writeFile(join(root, `${id}-work`, '.forge-task.json'), JSON.stringify({ taskId: id }));
  }
  const held = new Map([['holder', new Set(['t1'])]]);
  const check = createGuard({
    root,
    directory,
    heldTasks: async (id: string) => held.get(id) ?? new Set(),
    rootSession: async (id: string) => (id === 'subagent' ? 'holder' : id),
  });
  const file = (id: string) => join(root, `${id}-work`, 'demo', 'a.txt');
  return { root, directory, check, file, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('only the holder, or its subagent, may edit, write or patch a task', async () => {
  const f = await fixture();
  try {
    for (const tool of ['edit', 'write']) {
      await f.check(tool, 'holder', { filePath: f.file('t1') });
      await f.check(tool, 'subagent', { filePath: f.file('t1') });
      await assert.rejects(f.check(tool, 'other', { filePath: f.file('t1') }), /does not hold task t1/);
      await assert.rejects(f.check(tool, 'holder', { filePath: f.file('t2') }), /does not hold task t2/);
    }
    const patch = (path: string) => ({ patchText: `*** Begin Patch\n*** Update File: ${path}\n*** End Patch` });
    await f.check('apply_patch', 'holder', patch(f.file('t1')));
    await assert.rejects(f.check('apply_patch', 'other', patch('../../t1-work/demo/a.txt')), /t1/);
    await assert.rejects(f.check('apply_patch', 'holder', { patchText: 'nonsense' }), /which files/);
    await f.check('write', 'other', { filePath: join(f.directory, 'notes.md') });
    await f.check('read', 'other', { filePath: f.file('t1') });
    await assert.rejects(f.check('write', 'holder', { filePath: join(f.root, 't1-work', '.forge-task.json') }), /managed/);
    await assert.rejects(f.check('write', 'holder', { filePath: join(f.root, '.records', 'x.json') }), /managed/);
  } finally {
    await f.cleanup();
  }
});

test('a link into a task folder does not get around the guard', async t => {
  const f = await fixture();
  try {
    const link = join(f.directory, 'shortcut');
    try {
      await symlink(join(f.root, 't1-work'), link, 'junction');
    } catch {
      return t.skip('links are not available');
    }
    await assert.rejects(f.check('write', 'other', { filePath: join(link, 'demo', 'a.txt') }), /t1/);
  } finally {
    await f.cleanup();
  }
});

test('shell: non-holders only read; holders stay inside their own tasks', async () => {
  const f = await fixture();
  try {
    const mine = join(f.root, 't1-work', 'demo');
    const theirs = join(f.root, 't2-work', 'demo');
    await f.check('bash', 'other', { command: `cd ${mine} && git status | head -5` });
    for (const command of ['npm test', `echo x > ${mine}/a`, 'rm -rf x', 'cat a & rm b', 'git diff --output=x', 'ls $(rm x)']) {
      await assert.rejects(f.check('bash', 'other', { command }), /read-only commands/);
    }
    await f.check('bash', 'holder', { command: 'npm test', workdir: mine });
    await f.check('bash', 'holder', { command: `cd ${mine} && touch a` });
    await assert.rejects(f.check('bash', 'holder', { command: 'touch a', workdir: theirs }), /t2/);
    await assert.rejects(f.check('bash', 'holder', { command: `cp a ${theirs}/a` }), /t2/);
    await assert.rejects(f.check('bash', 'holder', { command: 'touch ../../t2-work/demo/a', workdir: mine }), /"\.\."/);
    await assert.rejects(f.check('bash', 'holder', { command: `rm -rf ${f.root}` }), /managed/);
    assert.equal(readOnlyCommand('git -C x status'), false);
  } finally {
    await f.cleanup();
  }
});

test('unknown tools need a held task, ledger tools do not', async () => {
  const f = await fixture();
  try {
    await f.check('forge_ledger_task_claim', 'other', {});
    await assert.rejects(f.check('github_push', 'other', {}), /claim a task/);
    await f.check('github_push', 'holder', {});
  } finally {
    await f.cleanup();
  }
});

test('the plugin stays unloaded without settings, so the queue refuses to prompt', async () => {
  // OpenCode runs every export as a plugin, so there must be exactly one.
  assert.deepEqual(Object.keys(plugin), ['TaskGuard']);
  assert.deepEqual(await plugin.TaskGuard({ client: {}, directory: tmpdir() }), {});
});
