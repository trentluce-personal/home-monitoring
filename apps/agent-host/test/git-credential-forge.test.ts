import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const helper = join(repoRoot, 'agent', 'git-credential-forge');
const githubRequest = 'protocol=https\nhost=github.com\n\n';

function runHelper(input: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync('sh', [helper], {
    input,
    env: { ...process.env, FORGE_GIT_TOKEN_FILE: '', ...env },
    encoding: 'utf8',
  });
}

test('answers only HTTPS github.com requests with the configured token file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-credential-forge-'));
  const tokenFile = join(root, 'token');
  await writeFile(tokenFile, 'push-token-value\n');
  try {
    const allowed = runHelper(githubRequest, { FORGE_GIT_TOKEN_FILE: tokenFile });
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(allowed.stdout, 'username=x-access-token\npassword=push-token-value\n');
    assert.equal(allowed.stderr, '');

    for (const input of [
      'protocol=http\nhost=github.com\n\n',
      'protocol=https\nhost=gitlab.com\n\n',
      'protocol=https\nhost=github.com.evil.example\n\n',
    ]) {
      const ignored = runHelper(input, { FORGE_GIT_TOKEN_FILE: tokenFile });
      assert.equal(ignored.status, 0, ignored.stderr);
      assert.equal(ignored.stdout, '');
      assert.equal(ignored.stderr, '');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fails closed when the configured token file is missing or empty', async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-credential-forge-'));
  const missing = join(root, 'missing');
  const empty = join(root, 'empty');
  await writeFile(empty, '\n\r\n');
  try {
    const missingResult = runHelper(githubRequest, { FORGE_GIT_TOKEN_FILE: missing });
    assert.equal(missingResult.status, 1);
    assert.equal(missingResult.stdout, '');
    assert.match(missingResult.stderr, /missing or unreadable/);
    assert.ok(!missingResult.stderr.includes('password='));

    const emptyResult = runHelper(githubRequest, { FORGE_GIT_TOKEN_FILE: empty });
    assert.equal(emptyResult.status, 1);
    assert.equal(emptyResult.stdout, '');
    assert.match(emptyResult.stderr, /empty/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('falls back from the push token file to the read token file in /workspace/.secrets', async (t) => {
  if (process.platform === 'win32' || existsSync('/workspace')) {
    t.skip('requires a fresh POSIX /workspace path');
    return;
  }
  const secrets = '/workspace/.secrets';
  try {
    await mkdir(secrets, { recursive: true, mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      t.skip('cannot create /workspace');
      return;
    }
    throw error;
  }
  try {
    const readToken = join(secrets, 'github-token');
    const pushToken = join(secrets, 'github-push-token');
    await writeFile(readToken, 'read-token-value\n', { mode: 0o600 });

    let result = runHelper(githubRequest);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'username=x-access-token\npassword=read-token-value\n');

    await writeFile(pushToken, 'push-token-value\r\n', { mode: 0o600 });
    result = runHelper(githubRequest);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'username=x-access-token\npassword=push-token-value\n');

    await writeFile(pushToken, '', { mode: 0o600 });
    result = runHelper(githubRequest);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /empty/);

    await rm(pushToken);
    await rm(readToken);
    result = runHelper(githubRequest);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /no readable token file/);
  } finally {
    await rm('/workspace', { recursive: true, force: true });
  }
});
