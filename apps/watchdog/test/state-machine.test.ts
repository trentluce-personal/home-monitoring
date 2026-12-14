import test from 'node:test';
import assert from 'node:assert/strict';
import { WatchdogStateMachine } from '../src/state-machine.ts';

const thresholds = { failureThreshold: 3, successThreshold: 2, startupGraceMs: 300_000 };
const healthy = { healthy: true, attribution: 'healthy' as const, reason: 'ok' };
const failure = { healthy: false, attribution: 'app-or-tunnel' as const, reason: 'down' };

test('stays starting during the startup grace despite failures', () => {
  const machine = new WatchdogStateMachine(thresholds, 0);
  assert.equal(machine.record(failure, 1_000).transition, 'none');
  assert.equal(machine.record(failure, 61_000).transition, 'none');
  assert.equal(machine.record(failure, 121_000).transition, 'none');
  const snapshot = machine.snapshot(121_000);
  assert.equal(snapshot.phase, 'starting');
  assert.equal(snapshot.consecutiveFailures, 3);
  assert.equal(snapshot.graceActive, true);
});

test('transitions to unhealthy after three failures once grace expires', () => {
  const machine = new WatchdogStateMachine(thresholds, 0);
  machine.record(failure, 1_000);
  machine.record(failure, 61_000);
  machine.record(failure, 121_000);
  const result = machine.record(failure, 301_000);
  assert.equal(result.transition, 'unhealthy');
  assert.equal(result.snapshot.phase, 'unhealthy');
  assert.equal(result.snapshot.graceActive, false);
});

test('transitions to healthy during grace after two successes', () => {
  const machine = new WatchdogStateMachine(thresholds, 0);
  machine.record(failure, 1_000);
  machine.record(failure, 2_000);
  assert.equal(machine.record(healthy, 3_000).transition, 'none');
  assert.equal(machine.record(healthy, 4_000).transition, 'healthy');
  assert.equal(machine.snapshot(4_000).phase, 'healthy');
});

test('clears to healthy only after two consecutive successes', () => {
  const machine = new WatchdogStateMachine(thresholds, 0);
  machine.record(healthy, 1_000);
  machine.record(healthy, 2_000);
  machine.record(failure, 3_000);
  machine.record(failure, 4_000);
  assert.equal(machine.record(failure, 5_000).transition, 'unhealthy');
  assert.equal(machine.record(healthy, 6_000).transition, 'none');
  assert.equal(machine.snapshot(6_000).phase, 'unhealthy');
  const recovered = machine.record(healthy, 7_000);
  assert.equal(recovered.transition, 'recovered');
  assert.equal(recovered.snapshot.phase, 'healthy');
});

test('a success resets the failure streak', () => {
  const machine = new WatchdogStateMachine(thresholds, 0);
  machine.record(healthy, 1_000);
  machine.record(healthy, 2_000);
  machine.record(failure, 3_000);
  machine.record(failure, 4_000);
  machine.record(healthy, 5_000);
  machine.record(failure, 6_000);
  machine.record(failure, 7_000);
  assert.equal(machine.snapshot(7_000).phase, 'healthy');
  const result = machine.record(failure, 8_000);
  assert.equal(result.transition, 'unhealthy');
});

test('zero grace applies thresholds immediately', () => {
  const machine = new WatchdogStateMachine({ ...thresholds, startupGraceMs: 0 }, 0);
  machine.record(failure, 1_000);
  machine.record(failure, 2_000);
  const result = machine.record(failure, 3_000);
  assert.equal(result.transition, 'unhealthy');
});
