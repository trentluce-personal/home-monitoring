import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BrowserError,
  SessionStore,
  assertWritable,
  imageDimensions,
  shouldBlockRequest,
} from '../src/browser.ts';
import type { SessionMeta } from '../src/browser.ts';

function meta(id: string): Omit<SessionMeta, 'createdAt' | 'lastUsedAt' | 'actions'> {
  return {
    id,
    target: 'forge-dev',
    path: '/',
    url: 'http://127.0.0.1:3101/',
    title: 'Forge',
    viewport: 'desktop',
    colorScheme: 'light',
  };
}

test('expires idle sessions and returns their handles for closing', () => {
  let now = 1_000;
  const store = new SessionStore(
    { maxSessions: 2, idleMs: 1_000, maxMs: 10_000, maxActions: 2 },
    () => now,
  );
  store.create(meta('a'), { name: 'a' });

  now = 1_999;
  assert.equal(store.get('a').handle.name, 'a');

  now = 2_000;
  assert.throws(() => store.get('a'), /expired/);
  const expired = store.expire();
  assert.equal(expired.length, 1);
  assert.equal(expired[0]?.handle.name, 'a');
  assert.equal(store.count(), 0);
});

test('enforces the hard session lifetime even when recently used', () => {
  let now = 0;
  const store = new SessionStore(
    { maxSessions: 2, idleMs: 10_000, maxMs: 5_000, maxActions: 5 },
    () => now,
  );
  store.create(meta('a'), {});
  now = 4_000;
  store.beginAction('a');
  now = 4_999;
  assert.equal(store.get('a').meta.actions, 1);
  now = 5_000;
  assert.throws(() => store.get('a'), /expired/);
});

test('limits concurrent sessions and actions', () => {
  let now = 0;
  const store = new SessionStore(
    { maxSessions: 2, idleMs: 10_000, maxMs: 20_000, maxActions: 2 },
    () => now,
  );
  store.create(meta('a'), {});
  store.create(meta('b'), {});
  assert.throws(() => store.create(meta('c'), {}), (error: unknown) => {
    return error instanceof BrowserError && error.code === 'too-many-sessions';
  });

  store.beginAction('a');
  store.beginAction('a');
  assert.throws(() => store.beginAction('a'), (error: unknown) => {
    return error instanceof BrowserError && error.code === 'session-action-limit';
  });
  assert.equal(store.get('a').meta.actions, 2);
});

test('removes and drains sessions without leaving stale entries', () => {
  let now = 0;
  const store = new SessionStore(
    { maxSessions: 2, idleMs: 10_000, maxMs: 20_000, maxActions: 2 },
    () => now,
  );
  store.create(meta('a'), { name: 'a' });
  store.create(meta('b'), { name: 'b' });
  assert.equal(store.list().length, 2);
  assert.equal(store.remove('a')?.handle.name, 'a');
  assert.equal(store.count(), 1);
  const drained = store.drain();
  assert.equal(drained.length, 1);
  assert.equal(drained[0]?.handle.name, 'b');
  assert.equal(store.count(), 0);
  assert.throws(() => store.get('b'), /not found/);
});

test('keeps the session target and rejects writes for read-only targets', () => {
  const store = new SessionStore(
    { maxSessions: 2, idleMs: 10_000, maxMs: 20_000, maxActions: 2 },
    () => 0,
  );
  store.create({ ...meta('prod'), target: 'prod' }, {});
  assert.equal(store.list()[0]?.target, 'prod');

  assert.doesNotThrow(() => assertWritable('forge-dev'));
  assert.doesNotThrow(() => assertWritable('luce-dev'));
  assert.throws(() => assertWritable('prod'), (error: unknown) => {
    return (
      error instanceof BrowserError &&
      error.code === 'target-read-only' &&
      error.status === 403
    );
  });
});

const origins = {
  forgeDevUrl: 'http://127.0.0.1:3101',
  luceDevUrl: 'http://dev.thelucelab.com:3101',
  prodUrl: 'http://127.0.0.1:3001',
};

test('blocks requests that leave the session target origin', () => {
  assert.equal(shouldBlockRequest('forge-dev', 'GET', 'http://127.0.0.1:3101/', origins), false);
  assert.equal(
    shouldBlockRequest('luce-dev', 'GET', 'http://dev.thelucelab.com:3101/login', origins),
    false,
  );
  assert.equal(
    shouldBlockRequest('prod', 'GET', 'http://127.0.0.1:3001/api/status', origins),
    false,
  );

  assert.equal(shouldBlockRequest('forge-dev', 'GET', 'http://127.0.0.1:3001/', origins), true);
  assert.equal(shouldBlockRequest('luce-dev', 'GET', 'http://127.0.0.1:3001/', origins), true);
  assert.equal(shouldBlockRequest('prod', 'GET', 'http://127.0.0.1:3101/', origins), true);
  assert.equal(
    shouldBlockRequest('prod', 'GET', 'http://dev.thelucelab.com:3101/', origins),
    true,
  );
});

test('keeps read-only method enforcement for prod requests', () => {
  assert.equal(shouldBlockRequest('prod', 'POST', 'http://127.0.0.1:3001/api/x', origins), true);
  assert.equal(shouldBlockRequest('prod', 'GET', 'http://127.0.0.1:3001/api/x', origins), false);
  assert.equal(shouldBlockRequest('forge-dev', 'POST', 'http://127.0.0.1:3101/api/x', origins), false);
});

test('parses PNG dimensions from a screenshot buffer', () => {
  const buffer = Buffer.alloc(24);
  buffer.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  buffer.writeUInt32BE(1_440, 16);
  buffer.writeUInt32BE(900, 20);
  assert.deepEqual(imageDimensions(buffer), { width: 1_440, height: 900 });
});
