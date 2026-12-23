import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const entrypoint = join(repoRoot, 'agent', 'entrypoint.sh');

interface Sandbox {
  root: string;
  home: string;
  workspace: string;
  log: string;
  env: NodeJS.ProcessEnv;
}

async function createSandbox(options: {
  syncRoot?: boolean;
  workspaceSecrets?: Record<string, string>;
} = {}): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), 'agent-entrypoint-'));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const log = join(root, 'calls.log');
  await mkdir(bin, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(join(home, '.opencode'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(join(workspace, '.secrets'), { recursive: true });
  for (const [name, value] of Object.entries(options.workspaceSecrets ?? {})) {
    await writeFile(join(workspace, '.secrets', name), value);
  }
  const scripts: Record<string, string> = {
    getent: `#!/bin/sh
if [ "$1" = "passwd" ]; then
  printf '%s:x:1001:1001::%s:/bin/bash\\n' "$2" "$FAKE_AGENT_HOME"
fi
`,
    install: `#!/bin/sh
{
  printf 'install'
  for arg in "$@"; do printf '|%s' "$arg"; done
  printf '\\n'
} >> "$FAKE_LOG"
`,
    chown: `#!/bin/sh
{
  printf 'chown'
  for arg in "$@"; do printf '|%s' "$arg"; done
  printf '\\n'
} >> "$FAKE_LOG"
`,
    git: `#!/bin/sh
exit 0
`,
    runuser: `#!/bin/sh
mode="$(stat -c %a "$FAKE_AGENT_HOME/.opencode" 2>/dev/null || printf missing)"
printf 'runuser-mode=%s\\n' "$mode" >> "$FAKE_LOG"
{
  printf 'runuser'
  for arg in "$@"; do printf '|%s' "$arg"; done
  printf '\\n'
} >> "$FAKE_LOG"
`,
  };
  for (const [name, content] of Object.entries(scripts)) {
    const path = join(bin, name);
    await writeFile(path, content, { mode: 0o755 });
    await chmod(path, 0o755);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    AGENT_USER: 'fakeagent',
    FAKE_AGENT_HOME: home,
    FAKE_LOG: log,
    WORKSPACE_DIR: workspace,
    OPENCODE_SERVER_PASSWORD: 'entrypoint-test-password',
    OPENCODE_PORT: '4096',
    PREVIEW_PORT: '5173',
  };
  delete env.OPENCODE_CONFIG_SYNC_ROOT;
  delete env.FORGE_SECRETS_DIR;
  if (options.syncRoot) env.OPENCODE_CONFIG_SYNC_ROOT = '/home/agent/.config/opencode';
  return { root, home, workspace, log, env };
}

async function runEntrypoint(sandbox: Sandbox) {
  const result = spawnSync('bash', [entrypoint], {
    env: sandbox.env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `entrypoint failed: ${result.stderr}`);
  const log = await readFile(sandbox.log, 'utf8');
  return { stdout: result.stdout, stderr: result.stderr, log };
}

function calls(log: string, name: string): string[][] {
  return log
    .split('\n')
    .filter(line => line.startsWith(`${name}|`))
    .map(line => line.split('|').slice(1));
}

test('guards the read-only global config mount and marks .opencode read-only', async () => {
  const sandbox = await createSandbox({ syncRoot: true });
  try {
    const { log } = await runEntrypoint(sandbox);
    const installs = calls(log, 'install').flat();
    const chowns = calls(log, 'chown');
    const runuserCalls = calls(log, 'runuser');
    const runuser = runuserCalls.flat();
    assert.ok(installs.includes(join(sandbox.home, '.config')));
    assert.ok(!installs.includes(join(sandbox.home, '.config', 'opencode')));
    assert.ok(chowns.some(args => !args.includes('-R') && args.includes(join(sandbox.home, '.config'))));
    assert.ok(!chowns.some(args => args.includes('-R') && args.includes(join(sandbox.home, '.config'))));
    assert.ok(runuser.includes('OPENCODE_CONFIG_SYNC_ROOT=/home/agent/.config/opencode'));
    const gitConfig = runuserCalls.find(args => args.includes('git') && args.includes('config'));
    assert.ok(gitConfig, 'global git credential helper was not configured');
    assert.deepEqual(gitConfig.slice(0, 3), ['-u', 'fakeagent', '--']);
    assert.ok(gitConfig.includes(`HOME=${sandbox.home}`));
    assert.ok(gitConfig.includes('--global'));
    assert.ok(gitConfig.includes('credential.helper'));
    assert.ok(gitConfig.includes('!/usr/local/bin/git-credential-forge'));
    const serve = runuserCalls.find(args => args.includes('opencode') && args.includes('serve'));
    assert.ok(serve?.includes('GIT_TERMINAL_PROMPT=0'), 'GIT_TERMINAL_PROMPT=0 was not exported to OpenCode');
    assert.ok(log.includes('runuser-mode=555'));
    assert.equal((await stat(join(sandbox.home, '.opencode'))).mode & 0o777, 0o555);
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});

test('loads FORGE_SECRETS_DIR secrets without printing and falls back to workspace .secrets', async () => {
  const sandbox = await createSandbox({
    workspaceSecrets: {
      'github-token': 'stale-workspace-token',
      'forge-agent-token': 'agent-token-from-workspace',
    },
  });
  const secretsDir = join(sandbox.root, 'secrets');
  await mkdir(secretsDir, { recursive: true });
  await writeFile(join(secretsDir, 'github-token'), 'github-token-from-secrets-dir');
  await writeFile(join(secretsDir, 'forge-access-client-id'), 'client-id-from-secrets-dir');
  await writeFile(join(secretsDir, 'forge-access-client-secret'), 'client-secret-from-secrets-dir');
  sandbox.env.FORGE_SECRETS_DIR = secretsDir;
  try {
    const { log, stdout, stderr } = await runEntrypoint(sandbox);
    const runuserCalls = calls(log, 'runuser');
    const runuser = runuserCalls.flat();
    assert.ok(runuser.includes('GITHUB_MCP_TOKEN=github-token-from-secrets-dir'));
    assert.ok(runuser.includes('FORGE_ACCESS_CLIENT_ID=client-id-from-secrets-dir'));
    assert.ok(runuser.includes('FORGE_ACCESS_CLIENT_SECRET=client-secret-from-secrets-dir'));
    assert.ok(runuser.includes('FORGE_AGENT_TOKEN=agent-token-from-workspace'));
    assert.ok(!runuser.includes('GITHUB_MCP_TOKEN=stale-workspace-token'));
    const printed = `${stdout}\n${stderr}`;
    for (const value of [
      'github-token-from-secrets-dir',
      'client-id-from-secrets-dir',
      'client-secret-from-secrets-dir',
      'agent-token-from-workspace',
      'stale-workspace-token',
    ]) {
      assert.ok(!printed.includes(value), `secret value was printed: ${value}`);
    }
    const installs = calls(log, 'install').flat();
    const chowns = calls(log, 'chown');
    assert.ok(installs.includes(join(sandbox.home, '.config', 'opencode')));
    assert.ok(chowns.some(args => args.includes('-R') && args.includes(join(sandbox.home, '.config'))));
    assert.ok(!runuser.some(arg => arg.startsWith('OPENCODE_CONFIG_SYNC_ROOT=')));
    assert.ok(runuserCalls.some(args => args.includes('git') && args.includes('config') && args.includes('--global')));
    assert.ok(runuser.includes('GIT_TERMINAL_PROMPT=0'));
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
});
