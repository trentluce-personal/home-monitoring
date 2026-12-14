import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = fileURLToPath(new URL('../scripts', import.meta.url));

test('dev refresh stages and runs seed then shared-secret sync', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dev-refresh-secret-test-'));
  const devRoot = join(root, 'dev');
  const bin = join(root, 'bin');
  const calls = join(root, 'calls.log');
  const envs = join(root, 'env.log');
  await mkdir(join(devRoot, 'current', 'apps', 'api'), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'mise'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
    `printf '%s|%s|%s\\n' "$FORGE_DEV_ENV_FILE" "$FORGE_DEV_APP_ROOT" "$SECRETS_SEED_FILE" >> ${JSON.stringify(envs)}`,
  ].join('\n'));
  await chmod(join(bin, 'mise'), 0o755);
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(SCRIPTS)})`,
    'import dev_common as d',
    'print(json.dumps(d.seed_and_sync_secrets(), sort_keys=True))',
  ].join('\n');
  const result = spawnSync('python3', ['-B', '-c', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DEV_ROOT: devRoot,
      PROD_ROOT: join(root, 'prod'),
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    },
  });
  try {
    assert.equal(result.status, 0, String(result.stderr));
    const payload = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      stage: { scripts: string[] };
    };
    const staged = join(devRoot, 'ops', 'release-scripts');
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.stage.scripts, [
      join(staged, 'seed-dev-secrets.mjs'),
      join(staged, 'sync-dev-secrets.mjs'),
    ]);
    assert.equal((await stat(join(staged, 'seed-dev-secrets.mjs'))).mode & 0o777, 0o644);
    assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), [
      `exec -- node ${join(staged, 'seed-dev-secrets.mjs')}`,
      `exec -- node ${join(staged, 'sync-dev-secrets.mjs')}`,
    ]);
    const expectedEnv = [
      '/etc/forge-dev/forge-dev.env',
      join(devRoot, 'current', 'apps', 'api'),
      '/etc/forge-dev/secrets-seed.env',
    ].join('|');
    assert.deepEqual((await readFile(envs, 'utf8')).trim().split('\n'), [expectedEnv, expectedEnv]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dev refresh records a seed/sync failure without skipping the next script', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dev-refresh-secret-fail-test-'));
  const devRoot = join(root, 'dev');
  const bin = join(root, 'bin');
  const calls = join(root, 'calls.log');
  await mkdir(join(devRoot, 'current', 'apps', 'api'), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'mise'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
    'case "$*" in *seed-dev-secrets.mjs*) exit 3 ;; esac',
    'exit 0',
  ].join('\n'));
  await chmod(join(bin, 'mise'), 0o755);
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(SCRIPTS)})`,
    'import dev_common as d',
    'print(json.dumps(d.seed_and_sync_secrets(), sort_keys=True))',
  ].join('\n');
  const result = spawnSync('python3', ['-B', '-c', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DEV_ROOT: devRoot,
      PROD_ROOT: join(root, 'prod'),
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    },
  });
  try {
    assert.equal(result.status, 0, String(result.stderr));
    const payload = JSON.parse(result.stdout.trim()) as {
      ok: boolean;
      scripts: { script: string; ok: boolean }[];
    };
    assert.equal(payload.ok, false);
    assert.deepEqual(payload.scripts.map(item => [item.script, item.ok]), [
      ['seed-dev-secrets.mjs', false],
      ['sync-dev-secrets.mjs', true],
    ]);
    const staged = join(devRoot, 'ops', 'release-scripts');
    assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), [
      `exec -- node ${join(staged, 'seed-dev-secrets.mjs')}`,
      `exec -- node ${join(staged, 'sync-dev-secrets.mjs')}`,
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
