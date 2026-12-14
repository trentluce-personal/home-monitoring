import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWatchdogConfig, truthy } from '../src/config.ts';

test('defaults are observe-only and disabled', () => {
  const config = loadWatchdogConfig({});
  assert.equal(config.enabled, false);
  assert.equal(config.mode, 'observe');
  assert.equal(config.intervalMs, 60_000);
  assert.equal(config.timeoutMs, 5_000);
  assert.equal(config.failureThreshold, 3);
  assert.equal(config.successThreshold, 2);
  assert.equal(config.startupGraceMs, 300_000);
  assert.equal(config.statusUrl, null);
  assert.equal(config.neo4jUrl, 'http://127.0.0.1:7474/');
  assert.equal(config.killSwitchEnv, false);
  assert.equal(config.killSwitchFile, '/etc/forge-watchdog/kill-switch');
  assert.equal(config.logFile, null);
});

test('requires a status URL when enabled', () => {
  assert.throws(() => loadWatchdogConfig({ WATCHDOG_ENABLED: 'on' }), /WATCHDOG_STATUS_URL/);
});

test('parses enabled config and thresholds', () => {
  const config = loadWatchdogConfig({
    WATCHDOG_ENABLED: 'true',
    WATCHDOG_STATUS_URL: 'https://dev.thelucelab.com/api/status',
    WATCHDOG_INTERVAL_MS: '30000',
    WATCHDOG_TIMEOUT_MS: '4000',
    WATCHDOG_FAILURE_THRESHOLD: '4',
    WATCHDOG_SUCCESS_THRESHOLD: '3',
    WATCHDOG_STARTUP_GRACE_MS: '600000',
    WATCHDOG_NEO4J_URL: 'http://127.0.0.1:7475/',
    WATCHDOG_LOG_FILE: '/var/lib/forge-watchdog/watchdog.jsonl',
  });
  assert.equal(config.enabled, true);
  assert.equal(config.statusUrl, 'https://dev.thelucelab.com/api/status');
  assert.equal(config.intervalMs, 30_000);
  assert.equal(config.timeoutMs, 4_000);
  assert.equal(config.failureThreshold, 4);
  assert.equal(config.successThreshold, 3);
  assert.equal(config.startupGraceMs, 600_000);
  assert.equal(config.neo4jUrl, 'http://127.0.0.1:7475/');
  assert.equal(config.logFile, '/var/lib/forge-watchdog/watchdog.jsonl');
});

test('rejects enforce mode until phase 2', () => {
  assert.throws(() => loadWatchdogConfig({ WATCHDOG_MODE: 'enforce' }), /phase 2/);
});

test('rejects unknown modes and invalid numbers', () => {
  assert.throws(() => loadWatchdogConfig({ WATCHDOG_MODE: 'active' }), /WATCHDOG_MODE/);
  assert.throws(() => loadWatchdogConfig({ WATCHDOG_INTERVAL_MS: '0' }), /positive integer/);
  assert.throws(() => loadWatchdogConfig({ WATCHDOG_TIMEOUT_MS: '-1' }), /positive integer/);
  assert.throws(() => loadWatchdogConfig({ WATCHDOG_STARTUP_GRACE_MS: '-1' }), /non-negative/);
});

test('accepts the autonomy and watchdog kill-switch env names', () => {
  assert.equal(loadWatchdogConfig({ AUTONOMY_KILL_SWITCH: 'on' }).killSwitchEnv, true);
  assert.equal(loadWatchdogConfig({ WATCHDOG_KILL_SWITCH: '1' }).killSwitchEnv, true);
  assert.equal(loadWatchdogConfig({ WATCHDOG_KILL_SWITCH: 'off' }).killSwitchEnv, false);
});

test('parses Cloudflare Access service-token headers', () => {
  const config = loadWatchdogConfig({
    WATCHDOG_CF_ACCESS_CLIENT_ID: 'client-id',
    WATCHDOG_CF_ACCESS_CLIENT_SECRET: 'client-secret',
  });
  assert.equal(config.statusHeaders['CF-Access-Client-Id'], 'client-id');
  assert.equal(config.statusHeaders['CF-Access-Client-Secret'], 'client-secret');
});

test('truthy accepts documented values', () => {
  for (const value of ['on', 'true', '1', 'yes', 'enabled', ' ON ']) {
    assert.equal(truthy(value), true, value);
  }
  for (const value of ['off', 'false', '0', 'no', '', undefined]) {
    assert.equal(truthy(value), false, String(value));
  }
});
