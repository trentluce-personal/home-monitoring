import test from 'node:test';
import assert from 'node:assert/strict';
import type { AlertRecord } from '../src/alert.ts';
import type { Neo4jProbe } from '../src/attribution.ts';
import { loadWatchdogConfig } from '../src/config.ts';
import { parseStatusResponse, type StatusProbe } from '../src/status.ts';
import { Watchdog } from '../src/watchdog.ts';

function baseConfig(overrides: NodeJS.ProcessEnv = {}) {
  return loadWatchdogConfig({
    WATCHDOG_ENABLED: 'on',
    WATCHDOG_STATUS_URL: 'https://example.test/api/status',
    WATCHDOG_STARTUP_GRACE_MS: '0',
    ...overrides,
  });
}

function degraded(): StatusProbe {
  return parseStatusResponse(200, JSON.stringify({ ok: true, store: 'neo4j', graph: 'disconnected' }));
}

function healthy(): StatusProbe {
  return parseStatusResponse(200, JSON.stringify({ ok: true, store: 'neo4j', graph: 'connected' }));
}

interface HarnessOptions {
  probes: StatusProbe[];
  neo4j?: Neo4jProbe;
  killSwitch?: boolean;
  graceMs?: number;
}

function harness(options: HarnessOptions) {
  let index = 0;
  let now = 0;
  let neo4jCalls = 0;
  const alerts: AlertRecord[] = [];
  const config = baseConfig({ WATCHDOG_STARTUP_GRACE_MS: String(options.graceMs ?? 0) });
  const watchdog = new Watchdog({
    config,
    startedAt: 0,
    clock: () => now,
    isKillSwitchOn: () => options.killSwitch ?? false,
    probeStatus: async () => {
      const probe = options.probes[Math.min(index, options.probes.length - 1)];
      index += 1;
      return probe!;
    },
    probeNeo4j: async () => {
      neo4jCalls += 1;
      return options.neo4j ?? { healthy: true, detail: 'http-200' };
    },
    alertSink: {
      emit: async record => {
        alerts.push(record);
      },
    },
  });
  return {
    alerts,
    neo4jCalls: () => neo4jCalls,
    tick: async (at: number) => {
      now = at;
      return watchdog.tick();
    },
  };
}

test('three failures outside grace raise one observe-only app/tunnel alert', async () => {
  const h = harness({ probes: [degraded(), degraded(), degraded()] });
  await h.tick(1_000);
  await h.tick(2_000);
  const third = await h.tick(3_000);
  assert.equal(h.alerts.length, 1);
  const alert = h.alerts[0]!;
  assert.equal(alert.event, 'watchdog.unhealthy');
  assert.equal(alert.phase, 'unhealthy');
  assert.equal(alert.attribution, 'app-or-tunnel');
  assert.equal(alert.rollbackCandidate, true);
  assert.equal(alert.executed, false);
  assert.equal(alert.mode, 'observe');
  assert.equal(alert.killSwitch, false);
  assert.equal(third.snapshot.phase, 'unhealthy');
});

test('an unhealthy local Neo4j is a database alert with no rollback candidate', async () => {
  const h = harness({
    probes: [degraded(), degraded(), degraded()],
    neo4j: { healthy: false, detail: 'timeout' },
  });
  await h.tick(1_000);
  await h.tick(2_000);
  await h.tick(3_000);
  const alert = h.alerts[0]!;
  assert.equal(alert.event, 'watchdog.unhealthy');
  assert.equal(alert.attribution, 'database');
  assert.equal(alert.rollbackCandidate, false);
  assert.equal(alert.executed, false);
  assert.deepEqual(alert.neo4j, { healthy: false, detail: 'timeout' });
});

test('the kill switch forces observe mode and never executes', async () => {
  const h = harness({ probes: [degraded(), degraded(), degraded()], killSwitch: true });
  await h.tick(1_000);
  await h.tick(2_000);
  await h.tick(3_000);
  const alert = h.alerts[0]!;
  assert.equal(alert.killSwitch, true);
  assert.equal(alert.mode, 'observe');
  assert.equal(alert.executed, false);
});

test('two successes after an unhealthy state raise a recovery alert', async () => {
  const h = harness({ probes: [degraded(), degraded(), degraded(), healthy(), healthy()] });
  await h.tick(1_000);
  await h.tick(2_000);
  await h.tick(3_000);
  await h.tick(4_000);
  await h.tick(5_000);
  assert.deepEqual(h.alerts.map(alert => alert.event), ['watchdog.unhealthy', 'watchdog.recovered']);
  assert.equal(h.alerts[1]!.attribution, null);
  assert.equal(h.alerts[1]!.rollbackCandidate, false);
});

test('no alert is raised during the startup grace', async () => {
  const h = harness({ probes: [degraded(), degraded(), degraded()], graceMs: 300_000 });
  await h.tick(1_000);
  await h.tick(61_000);
  await h.tick(121_000);
  assert.equal(h.alerts.length, 0);
});

test('a failure after grace expires raises an alert', async () => {
  const h = harness({ probes: [degraded(), degraded(), degraded(), degraded()], graceMs: 300_000 });
  await h.tick(1_000);
  await h.tick(61_000);
  await h.tick(121_000);
  assert.equal(h.alerts.length, 0);
  await h.tick(301_000);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0]!.event, 'watchdog.unhealthy');
});

test('healthy probes do not check local Neo4j', async () => {
  const h = harness({ probes: [healthy(), healthy()] });
  await h.tick(1_000);
  await h.tick(2_000);
  assert.equal(h.neo4jCalls(), 0);
  assert.equal(h.alerts.length, 0);
});
