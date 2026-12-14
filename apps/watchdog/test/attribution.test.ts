import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAttribution } from '../src/attribution.ts';
import { parseStatusResponse, unreachableStatus } from '../src/status.ts';

const healthyNeo4j = { healthy: true, detail: 'http-200' };
const unhealthyNeo4j = { healthy: false, detail: 'timeout' };

test('healthy app status is healthy', () => {
  const status = parseStatusResponse(200, JSON.stringify({ ok: true, store: 'neo4j', graph: 'connected' }));
  assert.equal(classifyAttribution(status, null).kind, 'healthy');
});

test('graph disconnected with healthy local Neo4j is app-or-tunnel', () => {
  const status = parseStatusResponse(200, JSON.stringify({ ok: true, store: 'neo4j', graph: 'disconnected' }));
  const attribution = classifyAttribution(status, healthyNeo4j);
  assert.equal(attribution.kind, 'app-or-tunnel');
  assert.match(attribution.reason, /local Neo4j is healthy/);
});

test('unhealthy local Neo4j is database even when the app reports disconnected', () => {
  const status = parseStatusResponse(200, JSON.stringify({ ok: true, store: 'neo4j', graph: 'disconnected' }));
  const attribution = classifyAttribution(status, unhealthyNeo4j);
  assert.equal(attribution.kind, 'database');
  assert.match(attribution.reason, /local Neo4j is unhealthy/);
});

test('unreachable app with healthy local Neo4j is app-or-tunnel', () => {
  const status = unreachableStatus('timeout');
  assert.equal(classifyAttribution(status, healthyNeo4j).kind, 'app-or-tunnel');
});

test('degraded store with healthy local Neo4j is app-or-tunnel', () => {
  const status = parseStatusResponse(200, JSON.stringify({ ok: true, store: 'sqlite', graph: 'not-applicable' }));
  assert.equal(classifyAttribution(status, healthyNeo4j).kind, 'app-or-tunnel');
});

test('unknown when local Neo4j health is unknown', () => {
  const status = parseStatusResponse(200, JSON.stringify({ ok: true, store: 'neo4j', graph: 'disconnected' }));
  assert.equal(classifyAttribution(status, null).kind, 'unknown');
});
