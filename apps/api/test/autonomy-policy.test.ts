import { test } from 'node:test';
import {
  autoApprovalTtlMs,
  autoRestartUnits,
  createAutonomyPolicy,
  isHostRestartAutoEligible,
  neverAutoRestartUnits,
  ownerApprovalTtlMs,
  riskClassFor,
  type AutonomyActionKey,
  type AutonomyActor,
  type AutonomyConfig,
} from '../src/autonomy-policy.ts';
import { ReleaseService } from '../src/release.ts';
import type { ReleaseServiceClient } from '../src/release-service.ts';
import { MemoryRelease } from './helpers.ts';
import { assert } from './expected-v3.ts';

const agent: AutonomyActor = { type: 'token', id: 'agent-1', label: 'agent' };
const owner: AutonomyActor = { type: 'user', id: 'owner-1', label: 'owner' };

function config(overrides: Partial<AutonomyConfig> = {}): AutonomyConfig {
  const actions = {} as Record<AutonomyActionKey, boolean>;
  for (const action of [
    'release.build',
    'release.deploy-dev',
    'release.promote',
    'release.rollback',
    'dev.up',
    'dev.down',
    'dev.refresh',
    'host.restart',
    'backlog.write',
    'secret.read',
  ] as AutonomyActionKey[]) {
    actions[action] = true;
  }
  return {
    mode: overrides.mode ?? true,
    killSwitch: overrides.killSwitch ?? false,
    devSecretsIsolated: overrides.devSecretsIsolated ?? true,
    actions: { ...actions, ...(overrides.actions ?? {}) },
  };
}

test('maps actions to R0-R3 risk classes', () => {
  assert.equal(riskClassFor('secret.read'), 'R0');
  assert.equal(riskClassFor('backlog.write'), 'R1');
  assert.equal(riskClassFor('release.build'), 'R1');
  assert.equal(riskClassFor('release.deploy-dev'), 'R1');
  assert.equal(riskClassFor('dev.up'), 'R1');
  assert.equal(riskClassFor('dev.down'), 'R1');
  assert.equal(riskClassFor('dev.refresh'), 'R1');
  assert.equal(riskClassFor('host.restart'), 'R1');
  assert.equal(riskClassFor('release.promote'), 'R2');
  assert.equal(riskClassFor('release.rollback'), 'R2');
  assert.equal(riskClassFor('unknown.action'), 'R3');
});

test('defaults to owner when autonomy mode is off', () => {
  const policy = createAutonomyPolicy({}, config({ mode: false }));
  const result = policy.decide('dev.up', agent, { fingerprint: 'fp-1' });
  assert.equal(result.riskClass, 'R1');
  assert.equal(result.decision, 'owner');
  assert.match(result.reason, /AUTONOMY_MODE/);
});

test('auto-approves an R1 action only with mode, flag, guard, and token actor', () => {
  const policy = createAutonomyPolicy({}, config());
  const result = policy.decide('dev.up', agent, { fingerprint: 'fp-1' });
  assert.equal(result.riskClass, 'R1');
  assert.equal(result.decision, 'auto');
  assert.equal(result.ttlMs, autoApprovalTtlMs);
  assert.equal(result.fingerprint, 'fp-1');
  assert.match(result.reason, /auto-approved/);

  const disabled = createAutonomyPolicy({}, config({ actions: { 'dev.up': false } as Partial<AutonomyConfig['actions']> }));
  assert.equal(disabled.decide('dev.up', agent, { fingerprint: 'fp-1' }).decision, 'owner');
});

test('the kill switch forces owner approval', () => {
  const policy = createAutonomyPolicy({}, config({ killSwitch: true }));
  const result = policy.decide('dev.up', agent, { fingerprint: 'fp-1' });
  assert.equal(result.decision, 'owner');
  assert.match(result.reason, /kill switch/);
});

test('dev auto-approval requires the dev secrets isolation prerequisite', () => {
  const policy = createAutonomyPolicy({}, config({ devSecretsIsolated: false }));
  for (const action of ['dev.up', 'dev.down', 'dev.refresh'] as const) {
    const result = policy.decide(action, agent, { fingerprint: 'fp-1' });
    assert.equal(result.decision, 'owner');
    assert.match(result.reason, /AUTONOMY_DEV_SECRETS_ISOLATED/);
  }
  const restart = policy.decide('host.restart', agent, {
    host: 'app-host', unit: 'forge-mcp-dev.service', fingerprint: 'fp-1',
  });
  assert.equal(restart.decision, 'auto');
});

test('guards reject missing fingerprints and unsafe host units', () => {
  const policy = createAutonomyPolicy({}, config());
  assert.equal(policy.decide('dev.refresh', agent, {}).decision, 'owner');

  for (const unit of neverAutoRestartUnits) {
    const result = policy.decide('host.restart', agent, { host: 'app-host', unit, fingerprint: 'fp-1' });
    assert.equal(result.decision, 'owner');
    assert.equal(isHostRestartAutoEligible(unit), false);
  }
  for (const unit of autoRestartUnits) {
    const result = policy.decide('host.restart', agent, { host: 'app-host', unit, fingerprint: 'fp-1' });
    assert.equal(result.decision, 'auto');
    assert.equal(isHostRestartAutoEligible(unit), true);
  }
  assert.equal(policy.decide('host.restart', agent, {
    host: 'app-host', unit: 'nginx.service', fingerprint: 'fp-1',
  }).decision, 'owner');
  assert.equal(policy.decide('host.restart', agent, {
    host: 'app-host', unit: 'forge-other.service', fingerprint: 'fp-1',
  }).decision, 'owner');
  for (const unit of ['forge-mcp.service', 'forge-dev.service']) {
    const result = policy.decide('host.restart', agent, { host: 'app-host', unit, fingerprint: 'fp-1' });
    assert.equal(result.decision, 'owner');
    assert.match(result.reason, /never auto-restartable/);
  }
});

test('host restart auto-approval requires its per-action flag', () => {
  const policy = createAutonomyPolicy({}, config({ actions: { 'host.restart': false } as Partial<AutonomyConfig['actions']> }));
  const result = policy.decide('host.restart', agent, {
    host: 'app-host', unit: 'forge-mcp-dev.service', fingerprint: 'fp-1',
  });
  assert.equal(result.decision, 'owner');
  assert.match(result.reason, /disabled for host.restart/);
});

test('agents cannot self-approve or declare a lower risk class', () => {
  const policy = createAutonomyPolicy({}, config());
  const promoted = policy.decide('release.promote', agent, {
    riskClass: 'R0', decision: 'auto', fingerprint: 'fp-1',
  });
  assert.equal(promoted.riskClass, 'R2');
  assert.equal(promoted.decision, 'owner');

  const ownerDev = policy.decide('dev.up', owner, { fingerprint: 'fp-1', riskClass: 'R1', decision: 'auto' });
  assert.equal(ownerDev.decision, 'owner');

  const unknown = policy.decide('made.up.action', agent, { riskClass: 'R0', decision: 'auto' });
  assert.equal(unknown.riskClass, 'R3');
  assert.equal(unknown.decision, 'owner');
});

test('no-gate actions stay auto at R0-R1 with no approval TTL', () => {
  const policy = createAutonomyPolicy({}, config({ mode: false }));
  const expectedRisk = {
    'release.build': 'R1',
    'release.deploy-dev': 'R1',
    'backlog.write': 'R1',
    'secret.read': 'R0',
  } as const;
  for (const [action, riskClass] of Object.entries(expectedRisk)) {
    const result = policy.decide(action, agent, {});
    assert.equal(result.decision, 'auto');
    assert.equal(result.riskClass, riskClass);
    assert.equal(result.ttlMs, 0);
  }
  const ownerPromote = policy.decide('release.promote', agent, {});
  assert.equal(ownerPromote.decision, 'owner');
  assert.equal(ownerPromote.ttlMs, ownerApprovalTtlMs);
});

test('an auto approval is claimed once and cannot be re-approved', async () => {
  const persistence = new MemoryRelease();
  let executions = 0;
  const client = {
    devStatus: async () => ({ fingerprint: 'fp-1' }),
    devUp: async () => {
      executions += 1;
      return { ok: true };
    },
  } as unknown as ReleaseServiceClient;
  const service = new ReleaseService(persistence, client, {
    autonomy: createAutonomyPolicy({}, config()),
  });

  const request = await service.requestDevAction(agent, 'dev-up', { reason: 'auto' });
  assert.equal(request.status, 'succeeded');
  assert.ok(request.consumedAt);
  assert.equal(executions, 1);
  assert.equal(persistence.requestsById.get(request.id)?.status, 'succeeded');

  await assert.rejects(
    service.approve(owner, request.id),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /not pending/);
      return true;
    },
  );
  assert.equal(executions, 1);
});
