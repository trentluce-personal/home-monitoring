import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HttpError } from '../src/http.ts';
import {
  DEFAULT_LOG_LINES,
  MAX_LOG_BYTES,
  MAX_LOG_LINES,
  opencodeLogPath,
  parseLogLines,
  readOpencodeLog,
  validateWorkspaceId,
} from '../src/logs.ts';

async function writeLog(root: string, id: string, content: string): Promise<void> {
  const file = opencodeLogPath(root, id);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

function badRequest(error: unknown): boolean {
  return error instanceof HttpError && error.status === 400;
}

test('rejects path traversal and reserved workspace ids', () => {
  for (const id of ['', '.', '..', '_cache', '../escape', 'a/b', 'a\\b', 'bad\0id']) {
    assert.throws(() => validateWorkspaceId(id), badRequest, id);
  }
  assert.equal(validateWorkspaceId('workspace-1'), 'workspace-1');
});

test('parses and caps the requested line count', () => {
  assert.equal(parseLogLines(null), DEFAULT_LOG_LINES);
  assert.equal(parseLogLines('500'), MAX_LOG_LINES);
  for (const value of ['0', '501', 'abc', '-1', '1.5']) {
    assert.throws(() => parseLogLines(value), badRequest, value);
  }
});

test('returns null for a missing log and an empty state for an empty log', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(await readOpencodeLog(root, 'missing'), null);

  await writeLog(root, 'empty', '');
  const empty = await readOpencodeLog(root, 'empty');
  assert.ok(empty);
  assert.deepEqual(empty.lines, []);
  assert.equal(empty.empty, true);
  assert.equal(empty.truncated, false);
  assert.equal(empty.truncatedBy, null);
});

test('does not follow a symlinked log path', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const outside = join(root, 'outside.log');
  await writeFile(outside, 'not a workspace log\n');
  const file = opencodeLogPath(root, 'linked');
  await mkdir(dirname(file), { recursive: true });
  await symlink(outside, file);

  assert.equal(await readOpencodeLog(root, 'linked'), null);
});

test('does not follow a symlinked intermediate log directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const outside = join(root, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'opencode.log'), 'outside content\n');
  const opencodeDir = join(root, 'linked-dir', 'opencode');
  await mkdir(opencodeDir, { recursive: true });
  await symlink(outside, join(opencodeDir, 'log'), 'dir');

  assert.equal(await readOpencodeLog(root, 'linked-dir'), null);
});

test('returns only the requested tail of the log', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const content = Array.from({ length: 600 }, (_value, index) => `line ${index + 1}`).join('\n') + '\n';
  await writeLog(root, 'tail', content);

  const log = await readOpencodeLog(root, 'tail', 200);
  assert.ok(log);
  assert.equal(log.lineCount, 200);
  assert.equal(log.lines[0], 'line 401');
  assert.equal(log.lines[199], 'line 600');
  assert.equal(log.truncated, true);
  assert.equal(log.truncatedBy, 'lines');
  assert.equal(log.requestedLines, 200);
});

test('does not mark a short log as truncated', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeLog(root, 'short', 'one\ntwo\nthree\n');
  const log = await readOpencodeLog(root, 'short', 200);
  assert.ok(log);
  assert.deepEqual(log.lines, ['one', 'two', 'three']);
  assert.equal(log.truncated, false);
  assert.equal(log.truncatedBy, null);
});

test('caps the returned bytes for a very long line', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeLog(root, 'large', `${'x'.repeat(MAX_LOG_BYTES + 4_096)}\ntail\n`);
  const log = await readOpencodeLog(root, 'large', 200);
  assert.ok(log);
  assert.equal(log.truncated, true);
  assert.equal(log.truncatedBy, 'bytes');
  assert.ok(log.lines.length >= 1);
  assert.ok(Buffer.byteLength(log.lines.join('\n'), 'utf8') <= MAX_LOG_BYTES);
  assert.ok(log.lines.every(line => !line.includes('\0')));
  assert.ok(log.lines[log.lines.length - 1]?.endsWith('tail'));
});
