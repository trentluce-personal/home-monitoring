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
import { assert } from './expected-v3.ts';

const agent: AutonomyActor = { type: 'token', id: 'agent-1', label: 'agent' };
const owner: AutonomyActor = { type: 'user', id: 'owner-1', label: 'owner' };
const restartContext = { host: 'app-host', unit: 'forge-mcp.service', fingerprint: 'fp-1' };

function config(overrides: Partial<AutonomyConfig> = {}): AutonomyConfig {
  const actions = {} as Record<AutonomyActionKey, boolean>;
  for (const action of [
    'release.build',
    'release.promote',
    'release.rollback',
    'host.restart',
    'backlog.write',
    'secret.read',
  ] as AutonomyActionKey[]) {
    actions[action] = true;
  }
  return {
    mode: overrides.mode ?? true,
    killSwitch: overrides.killSwitch ?? false,
    actions: { ...actions, ...(overrides.actions ?? {}) },
  };
}

test('maps actions to R0-R3 risk classes', () => {
  assert.equal(riskClassFor('secret.read'), 'R0');
  assert.equal(riskClassFor('backlog.write'), 'R1');
  assert.equal(riskClassFor('release.build'), 'R1');
  assert.equal(riskClassFor('host.restart'), 'R1');
  assert.equal(riskClassFor('release.promote'), 'R2');
  assert.equal(riskClassFor('release.rollback'), 'R2');
  assert.equal(riskClassFor('unknown.action'), 'R3');
});

test('defaults to owner when autonomy mode is off', () => {
  const policy = createAutonomyPolicy({}, config({ mode: false }));
  const result = policy.decide('host.restart', agent, restartContext);
  assert.equal(result.riskClass, 'R1');
  assert.equal(result.decision, 'owner');
  assert.match(result.reason, /AUTONOMY_MODE/);
});

test('host restart auto-approval has no eligible units', () => {
  assert.equal(autoRestartUnits.size, 0);
  const policy = createAutonomyPolicy({}, config());
  const result = policy.decide('host.restart', agent, restartContext);
  assert.equal(result.riskClass, 'R1');
  assert.equal(result.decision, 'owner');
  assert.equal(result.ttlMs, autoApprovalTtlMs);
  assert.equal(result.fingerprint, 'fp-1');
  assert.match(result.reason, /never auto-restartable/);
});

test('the kill switch forces owner approval', () => {
  const policy = createAutonomyPolicy({}, config({ killSwitch: true }));
  const result = policy.decide('host.restart', agent, restartContext);
  assert.equal(result.decision, 'owner');
  assert.match(result.reason, /kill switch/);
});

test('guards reject missing fingerprints and unsafe host units', () => {
  const policy = createAutonomyPolicy({}, config());
  assert.equal(policy.decide('host.restart', agent, {}).decision, 'owner');

  for (const unit of neverAutoRestartUnits) {
    const result = policy.decide('host.restart', agent, { host: 'app-host', unit, fingerprint: 'fp-1' });
    assert.equal(result.decision, 'owner');
    assert.equal(isHostRestartAutoEligible(unit), false);
  }
  assert.equal(policy.decide('host.restart', agent, {
    host: 'app-host', unit: 'nginx.service', fingerprint: 'fp-1',
  }).decision, 'owner');
  assert.equal(policy.decide('host.restart', agent, {
    host: 'app-host', unit: 'forge-other.service', fingerprint: 'fp-1',
  }).decision, 'owner');
  for (const unit of ['forge-mcp.service']) {
    const result = policy.decide('host.restart', agent, { host: 'app-host', unit, fingerprint: 'fp-1' });
    assert.equal(result.decision, 'owner');
    assert.match(result.reason, /never auto-restartable/);
  }
});

test('host restart auto-approval requires its per-action flag', () => {
  const policy = createAutonomyPolicy({}, config({ actions: { 'host.restart': false } as Partial<AutonomyConfig['actions']> }));
  const result = policy.decide('host.restart', agent, restartContext);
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

  const ownerRestart = policy.decide('host.restart', owner, {
    ...restartContext, riskClass: 'R1', decision: 'auto',
  });
  assert.equal(ownerRestart.decision, 'owner');

  const unknown = policy.decide('made.up.action', agent, { riskClass: 'R0', decision: 'auto' });
  assert.equal(unknown.riskClass, 'R3');
  assert.equal(unknown.decision, 'owner');
});

test('no-gate actions stay auto at R0-R1 with no approval TTL', () => {
  const policy = createAutonomyPolicy({}, config({ mode: false }));
  const expectedRisk = {
    'release.build': 'R1',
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
