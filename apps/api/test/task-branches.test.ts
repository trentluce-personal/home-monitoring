import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanupTaskBranches,
  isProtectedBranch,
  taskBranchName,
  validateTaskId,
  validateTaskSlug,
  verifyTaskBranch,
} from '../src/task-branches.ts';
import { HttpError } from '../src/validation.ts';

const taskId = 'd50fac17-3913-4797-8d6c-0b69db70a65a';
const slug = 'task-workspaces';

test('builds and validates task branches', () => {
  assert.equal(taskBranchName(taskId, slug), `agent/${taskId}/${slug}`);
  assert.equal(validateTaskId(taskId), taskId);
  assert.equal(validateTaskSlug(slug), slug);
  assert.equal(isProtectedBranch('main'), true);
  assert.equal(isProtectedBranch(`agent/${taskId}/${slug}`), false);
  assert.throws(() => validateTaskId('../escape'), /Task id/);
  assert.throws(() => validateTaskSlug('Bad Slug'), /Task slug/);
});

test('refuses protected and non-task branches', () => {
  assert.throws(() => verifyTaskBranch('main', taskId, slug), /protected branch/);
  assert.throws(() => verifyTaskBranch('agent/other/slug', taskId, slug), /expected task branch/);
  assert.equal(verifyTaskBranch(`agent/${taskId}/${slug}`, taskId, slug), `agent/${taskId}/${slug}`);
});

test('requires a token before deleting remote branches', async () => {
  await assert.rejects(
    () => cleanupTaskBranches({
      taskId,
      slug,
      repos: [{ fullName: 'a/one', branch: `agent/${taskId}/${slug}` }],
      mode: 'abandon',
      token: '',
    }),
    (error: unknown) => error instanceof HttpError && error.status === 409,
  );
});

test('merged cleanup verifies the compare before deleting', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    if (String(url).includes('/compare/')) return new Response(JSON.stringify({ ahead_by: 1 }), { status: 200 });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  await assert.rejects(
    () => cleanupTaskBranches({
      taskId,
      slug,
      repos: [{ fullName: 'a/one', branch: `agent/${taskId}/${slug}` }],
      mode: 'merged',
      token: 'token',
      fetchImpl,
    }),
    /not merged/,
  );
  assert.equal(calls.some(call => call.startsWith('DELETE')), false);
});

test('abandon deletes the remote branch and audits it', async () => {
  const calls: string[] = [];
  const audit: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const result = await cleanupTaskBranches({
    taskId,
    slug,
    repos: [{ fullName: 'a/one', branch: `agent/${taskId}/${slug}` }],
    mode: 'abandon',
    token: 'token',
    fetchImpl,
    audit: entry => { audit.push(String(entry.action)); },
  });
  assert.equal(result[0]?.remoteDeleted, true);
  assert.ok(calls.some(call => call.startsWith('DELETE')));
  assert.deepEqual(audit, ['delete-remote-branch']);
});

test('a missing remote branch is reported without failing', async () => {
  const fetchImpl = (async () => new Response(null, { status: 404 })) as typeof fetch;
  const result = await cleanupTaskBranches({
    taskId,
    slug,
    repos: [{ fullName: 'a/one', branch: `agent/${taskId}/${slug}` }],
    mode: 'abandon',
    token: 'token',
    fetchImpl,
  });
  assert.equal(result[0]?.alreadyMissing, true);
  assert.equal(result[0]?.remoteDeleted, false);
});

test('merged cleanup accepts a squash-merged pull request', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    if (String(url).includes('/pulls')) {
      return new Response(JSON.stringify([{ merged_at: '2026-12-15T00:00:00Z', base: { ref: 'main' } }]), { status: 200 });
    }
    if (String(url).includes('/compare/')) {
      return new Response(JSON.stringify({ ahead_by: 3 }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const result = await cleanupTaskBranches({
    taskId,
    slug,
    repos: [{ fullName: 'a/one', branch: `agent/${taskId}/${slug}` }],
    mode: 'merged',
    token: 'token',
    fetchImpl,
  });
  assert.equal(result[0]?.remoteDeleted, true);
  assert.equal(calls.some(call => call.includes('/compare/')), false);
});

test('merged cleanup refuses an unmerged pull request', async () => {
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url).includes('/pulls')) {
      return new Response(JSON.stringify([{ merged_at: null, base: { ref: 'main' } }]), { status: 200 });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  await assert.rejects(
    () => cleanupTaskBranches({
      taskId,
      slug,
      repos: [{ fullName: 'a/one', branch: `agent/${taskId}/${slug}` }],
      mode: 'merged',
      token: 'token',
      fetchImpl,
    }),
    /no merged pull request/,
  );
});
