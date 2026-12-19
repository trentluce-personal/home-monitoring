import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
const FINGERPRINT = 'f'.repeat(64);
const SCRIPTS = fileURLToPath(new URL('../scripts', import.meta.url));

const DEV_STATUS = {
  artifactId: AID,
  evidenceAt: '2026-12-11T00:00:00.000Z',
  units: {
    'forge-dev.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
    'forge-agent-host-dev.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
    'forge-mcp-dev.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
    'graph-db-dev-tunnel.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
    'forge-browser.service': { loadState: 'loaded', activeState: 'active', subState: 'running' },
  },
  app: { ok: true, store: 'neo4j', graph: 'connected', environment: 'dev' },
  checkedAt: '2026-12-11T00:00:01.000Z',
};

function fakeSpawn(
  payload: unknown,
  capture?: (args: string[], env: NodeJS.ProcessEnv) => void,
): typeof spawn {
  return ((command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    const env = options.env ?? {};
    capture?.(args as string[], env);
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    void (async () => {
      const resultFile = env.RELEASE_RESULT_FILE;
      if (resultFile) await writeFile(resultFile, JSON.stringify(payload));
      child.emit('close', 0);
    })();
    return child as unknown as ChildProcess;
  }) as typeof spawn;
}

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

test('passes AGENT_HOST_TOKEN only to the promote script', async () => {
  const previous = process.env.AGENT_HOST_TOKEN;
  process.env.AGENT_HOST_TOKEN = 'agent-token';
  const { root, config: loaded } = await config();
  try {
    const temp = join(root, 'tmp');
    const result = join(root, 'result.json');
    const promoteEnv = releaseScriptEnv('release_promote.py', loaded, {}, temp, result);
    assert.equal(promoteEnv.AGENT_HOST_TOKEN, 'agent-token');
    for (const script of ['release_build.py', 'release_deploy_dev.py', 'release_rollback.py']) {
      const env = releaseScriptEnv(script, loaded, {}, temp, result);
      assert.equal(env.AGENT_HOST_TOKEN, undefined);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.AGENT_HOST_TOKEN;
    else process.env.AGENT_HOST_TOKEN = previous;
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

test('dev-status runs the read-only script with the dev environment and no approval', async () => {
  const { root, config: loaded } = await config();
  try {
    let captured: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
    const runner = new ReleaseRunner(loaded, {
      spawn: fakeSpawn({ dev: DEV_STATUS, fingerprint: FINGERPRINT }, (args, env) => {
        captured = { args, env };
      }),
    });
    const result = await runner.devStatus();
    assert.deepEqual(result, { dev: DEV_STATUS, fingerprint: FINGERPRINT });
    assert.ok(captured);
    assert.ok(captured.args[1]?.endsWith('dev_status.py'));
    assert.equal(captured.env.DEV_ROOT, loaded.devRoot);
    assert.equal(captured.env.DEV_PORT, '3101');
    assert.equal(captured.env.DEV_HOST, loaded.devHost);
    assert.equal(captured.env.DEV_AGENT_HOST_PORT, '3004');
    assert.equal(captured.env.DEV_GRAPH_HOST, loaded.devGraph.host);
    assert.equal(captured.env.DEV_GRAPH_USER, loaded.devGraph.user);
    assert.equal(captured.env.DEV_GRAPH_SSH_KEY, loaded.devGraph.sshKey);
    assert.equal(captured.env.DEV_GRAPH_KNOWN_HOSTS, loaded.devGraph.knownHosts);
    assert.equal(captured.env.DEV_GRAPH_REFRESH_SCRIPT, loaded.devGraph.refreshScript);
    assert.equal(captured.env.RELEASE_APPROVE_DEV_UP, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dev mutations pass the approval environment and request ID to their scripts', async () => {
  const cases = [
    {
      action: 'dev-up' as const,
      script: 'dev_up.py',
      approvalEnv: 'RELEASE_APPROVE_DEV_UP',
      run: (runner: ReleaseRunner) => runner.devUp('approval-1', 'request-1'),
    },
    {
      action: 'dev-down' as const,
      script: 'dev_down.py',
      approvalEnv: 'RELEASE_APPROVE_DEV_DOWN',
      run: (runner: ReleaseRunner) => runner.devDown('approval-1', 'request-1'),
    },
    {
      action: 'dev-refresh' as const,
      script: 'dev_refresh.py',
      approvalEnv: 'RELEASE_APPROVE_DEV_REFRESH',
      run: (runner: ReleaseRunner) => runner.devRefresh('approval-1', 'request-1'),
    },
  ];
  const { root, config: loaded } = await config();
  try {
    for (const item of cases) {
      let captured: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
      const runner = new ReleaseRunner(loaded, {
        spawn: fakeSpawn({
          action: item.action,
          dev: DEV_STATUS,
          fingerprint: FINGERPRINT,
        }, (args, env) => {
          captured = { args, env };
        }),
      });
      const result = await item.run(runner);
      assert.equal(result.action, item.action);
      assert.deepEqual(result.dev, DEV_STATUS);
      assert.equal(result.fingerprint, FINGERPRINT);
      assert.ok(captured);
      assert.ok(captured.args[1]?.endsWith(item.script));
      assert.equal(captured.env[item.approvalEnv], '1');
      assert.equal(captured.env.RELEASE_APPROVAL_ID, 'approval-1');
      assert.equal(captured.env.RELEASE_REQUEST_ID, 'request-1');
      assert.equal(captured.env.DEV_ROOT, loaded.devRoot);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dev mutations reject an empty approval before spawning', async () => {
  const { root, config: loaded } = await config();
  try {
    let spawned = false;
    const runner = new ReleaseRunner(loaded, {
      spawn: fakeSpawn({ dev: DEV_STATUS, fingerprint: FINGERPRINT }, () => {
        spawned = true;
      }),
    });
    for (const run of [
      () => runner.devUp(''),
      () => runner.devDown(''),
      () => runner.devRefresh(''),
    ]) {
      await assert.rejects(run(), (error: unknown) =>
        (error as { status?: number }).status === 400 && /approvalId/.test((error as Error).message));
    }
    assert.equal(spawned, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dev scripts refuse to run without the approval environment', () => {
  const cases = [
    ['dev_up.py', 'RELEASE_APPROVE_DEV_UP'],
    ['dev_down.py', 'RELEASE_APPROVE_DEV_DOWN'],
    ['dev_refresh.py', 'RELEASE_APPROVE_DEV_REFRESH'],
  ];
  for (const [script, approvalEnv] of cases) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DEV_ROOT: '/tmp/forge-dev-script-test',
      PROD_ROOT: '/tmp/forge-prod-script-test',
    };
    delete env[approvalEnv!];
    delete env.RELEASE_APPROVAL_ID;
    const result = spawnSync('python3', ['-B', join(SCRIPTS, script!)], { env, encoding: 'utf8' });
    assert.notEqual(result.status, 0, `${script} should refuse without approval`);
    assert.match(String(result.stderr), new RegExp(approvalEnv!));
  }
});

test('dev fingerprint is stable for the same canonical state', () => {
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(SCRIPTS)})`,
    'import dev_common as d',
    `dev = json.loads(${JSON.stringify(JSON.stringify(DEV_STATUS))})`,
    'print(d.fingerprint(dev))',
    'print(d.fingerprint(dev))',
  ].join('\n');
  const result = spawnSync('python3', ['-B', '-c', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DEV_ROOT: '/tmp/forge-dev-fingerprint-test',
      PROD_ROOT: '/tmp/forge-prod-fingerprint-test',
    },
  });
  assert.equal(result.status, 0, String(result.stderr));
  const [first, second] = result.stdout.trim().split('\n');
  assert.match(first!, /^[a-f0-9]{64}$/);
  assert.equal(first, second);
});
