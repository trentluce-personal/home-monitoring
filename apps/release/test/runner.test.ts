import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import {
  ReleaseRunner,
  releaseScriptEnv,
  validateApprovalId,
  validateArtifactId,
  validateBackup,
  validateRevision,
} from '../src/runner.ts';

const AID = 'a'.repeat(64);

async function config() {
  const root = await mkdtemp(join(tmpdir(), 'release-runner-'));
  return {
    root,
    config: loadConfig({
      RELEASE_SERVICE_TOKEN: 'secret',
      RELEASE_WORK_ROOT: join(root, 'release'),
      DEV_ROOT: join(root, 'dev'),
      PROD_ROOT: join(root, 'forge'),
    }),
  };
}

test('validates revisions and rejects option or shell injection', () => {
  for (const value of ['HEAD', 'main', 'd6fc4d9', 'HEAD~1', 'origin/main', 'abc^{commit}']) {
    assert.equal(validateRevision(value), value);
  }
  for (const value of ['', '--help', '-rf', 'main;rm -rf /', 'bad\nref', 'a'.repeat(201), 42]) {
    assert.throws(() => validateRevision(value), /revision/);
  }
});

test('validates artifact IDs', () => {
  assert.equal(validateArtifactId(AID), AID);
  for (const value of ['', 'A'.repeat(64), 'a'.repeat(63), '../' + AID, null]) {
    assert.throws(() => validateArtifactId(value), /artifactId/);
  }
});

test('validates approval IDs', () => {
  assert.equal(validateApprovalId('owner-approval-1'), 'owner-approval-1');
  for (const value of ['', 'bad\napproval', 'a'.repeat(201), null]) {
    assert.throws(() => validateApprovalId(value), /approvalId/);
  }
});

test('validates rollback backup paths', () => {
  const backup = '/srv/forge-pre-promotion-20261210T032652Z.tar.gz';
  assert.equal(validateBackup(backup, '/srv/forge'), backup);
  for (const value of [
    '/tmp/forge-pre-promotion-20261210T032652Z.tar.gz',
    '/srv/forge-pre-promotion-../../etc/passwd.tar.gz',
    '/srv/forge-pre-promotion-20261210T032652Z.txt',
    '/srv/forge-pre-promotion-.tar.gz',
    '',
  ]) {
    assert.throws(() => validateBackup(value, '/srv/forge'), /backup/);
  }
});

test('rejects invalid build, promote, and rollback requests before spawning', async () => {
  const { root, config: loaded } = await config();
  try {
    const runner = new ReleaseRunner(loaded);
    await assert.rejects(runner.build('--help'), (error: unknown) =>
      (error as { status?: number }).status === 400 && /revision/.test((error as Error).message));
    await assert.rejects(runner.promote(AID, ''), (error: unknown) =>
      (error as { status?: number }).status === 400 && /approvalId/.test((error as Error).message));
    await assert.rejects(runner.rollback('/tmp/backup.tar.gz', 'approval'), (error: unknown) =>
      (error as { status?: number }).status === 400 && /backup/.test((error as Error).message));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reports empty state when the release directories do not exist', async () => {
  const { root, config: loaded } = await config();
  try {
    const runner = new ReleaseRunner(loaded);
    const status = await runner.status();
    assert.deepEqual(status.artifacts, []);
    assert.deepEqual(status.backups, []);
    assert.equal(status.dev.currentArtifact, null);
    assert.equal(status.dev.evidence, null);
    assert.equal(status.prod.currentUi, null);
    assert.equal(status.prod.lastBackup, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('passes the shared release environment to scripts without a sudo password', async () => {
  const { root, config: loaded } = await config();
  try {
    const temp = join(root, 'tmp');
    const result = join(root, 'result.json');
    for (const script of ['release_build.py', 'release_deploy_dev.py', 'release_promote.py', 'release_rollback.py']) {
      const env = releaseScriptEnv(script, loaded, {}, temp, result);
      assert.equal(env.APP_HOST_SUDO_PASSWORD, undefined);
      assert.equal(env.RELEASE_WORK_ROOT, loaded.workRoot);
      assert.equal(env.DEV_ROOT, loaded.devRoot);
      assert.equal(env.PROD_ROOT, loaded.prodRoot);
      assert.equal(env.RELEASE_RESULT_FILE, result);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('returns 404 for a missing artifact manifest', async () => {
  const { root, config: loaded } = await config();
  try {
    const runner = new ReleaseRunner(loaded);
    await assert.rejects(runner.artifact(AID), (error: unknown) =>
      (error as { status?: number }).status === 404);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
