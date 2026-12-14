import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAppStatus, parseStatusResponse, unreachableStatus } from '../src/status.ts';

test('parses a healthy status body', () => {
  const probe = parseStatusResponse(200, JSON.stringify({
    ok: true,
    store: 'neo4j',
    graph: 'connected',
    environment: 'dev',
  }));
  assert.equal(probe.healthy, true);
  assert.equal(probe.graphDisconnected, false);
  assert.equal(probe.reason, 'ok');
  assert.equal(probe.body?.environment, 'dev');
});

test('treats HTTP 200 with graph disconnected as degraded', () => {
  const probe = parseStatusResponse(200, JSON.stringify({
    ok: true,
    store: 'neo4j',
    graph: 'disconnected',
  }));
  assert.equal(probe.healthy, false);
  assert.equal(probe.graphDisconnected, true);
  assert.match(probe.reason, /graph=disconnected/);
});

test('rejects sqlite and not-applicable store', () => {
  const probe = parseStatusResponse(200, JSON.stringify({
    ok: true,
    store: 'sqlite',
    graph: 'not-applicable',
  }));
  assert.equal(probe.healthy, false);
  assert.match(probe.reason, /store=sqlite/);
  assert.match(probe.reason, /graph=not-applicable/);
});

test('rejects ok:false even when store and graph look right', () => {
  const probe = parseStatusResponse(200, JSON.stringify({
    ok: false,
    store: 'neo4j',
    graph: 'connected',
  }));
  assert.equal(probe.healthy, false);
  assert.match(probe.reason, /ok=false/);
});

test('rejects non-200 responses', () => {
  const probe = parseStatusResponse(503, JSON.stringify({
    ok: true,
    store: 'neo4j',
    graph: 'connected',
  }));
  assert.equal(probe.healthy, false);
  assert.equal(probe.reason, 'http-503');
  assert.equal(probe.reachable, true);
});

test('rejects invalid JSON on HTTP 200', () => {
  const probe = parseStatusResponse(200, '<html>nope</html>');
  assert.equal(probe.healthy, false);
  assert.equal(probe.reason, 'invalid-json');
  assert.equal(probe.body, null);
});

test('rejects a non-object JSON body on HTTP 200', () => {
  const probe = parseStatusResponse(200, 'true');
  assert.equal(probe.healthy, false);
  assert.equal(probe.reason, 'invalid-body');
});

test('rejects an empty body on HTTP 200', () => {
  const probe = parseStatusResponse(200, '');
  assert.equal(probe.healthy, false);
  assert.equal(probe.reason, 'empty-body');
});

test('parses missing fields as null', () => {
  const body = parseAppStatus({ ok: true });
  assert.equal(body?.ok, true);
  assert.equal(body?.store, null);
  assert.equal(body?.graph, null);
  assert.equal(body?.environment, null);
  assert.equal(body?.publicAccess, null);
});

test('marks unreachable probes', () => {
  const probe = unreachableStatus('timeout');
  assert.equal(probe.reachable, false);
  assert.equal(probe.httpStatus, null);
  assert.equal(probe.healthy, false);
  assert.equal(probe.reason, 'timeout');
});
