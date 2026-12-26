import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTargetUrl,
  isAllowedRequestUrl,
  isReadOnlyMethod,
  isReadOnlyTarget,
  validateBoolean,
  validateButton,
  validateColorScheme,
  validateFillValue,
  validateFormat,
  validatePath,
  validateSelector,
  validateSessionId,
  validateTarget,
  validateViewport,
} from '../src/allowlist.ts';

const targets = {
  prodUrl: 'http://127.0.0.1:3001',
};

test('accepts prod and rejects other targets', () => {
  assert.equal(validateTarget('prod'), 'prod');
  for (const value of ['forge', 'dev', 'prod ', '', null, undefined, 1]) {
    assert.throws(() => validateTarget(value), /target must be prod/);
  }
});

test('marks prod as read-only', () => {
  assert.equal(isReadOnlyTarget('prod'), true);
});

test('allows only idempotent methods for read-only targets', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'get', 'head', 'options']) {
    assert.equal(isReadOnlyMethod(method), true, method);
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'CONNECT', 'TRACE', 'post']) {
    assert.equal(isReadOnlyMethod(method), false, method);
  }
});

test('accepts safe target paths and defaults to /', () => {
  for (const value of [undefined, null, '', '/', '/foo', '/a/b', '/foo?bar=1']) {
    assert.equal(validatePath(value), value === undefined || value === null || value === '' ? '/' : value);
  }
});

test('rejects unsafe paths, schemes, hosts, fragments, and control characters', () => {
  const invalid: unknown[] = [
    'foo',
    '//evil.example',
    '/a//b',
    '/..',
    '/a/../b',
    '/a\\b',
    '/a#fragment',
    '/a\nb',
    '/a\tb',
    `/${'a'.repeat(512)}`,
    '/%2e%2e/x',
    '/%2F%2Fevil.example',
    '/%5Cevil',
    42,
    {},
  ];
  for (const value of invalid) {
    assert.throws(() => validatePath(value), /path/, String(value));
  }
});

test('resolves prod URLs without leaving the target origin', () => {
  assert.equal(
    buildTargetUrl('prod', '/', targets),
    'http://127.0.0.1:3001/',
  );
  assert.equal(
    buildTargetUrl('prod', '/tasks?x=1', targets),
    'http://127.0.0.1:3001/tasks?x=1',
  );
  assert.equal(
    buildTargetUrl('prod', '/api/status', targets),
    'http://127.0.0.1:3001/api/status',
  );
});

test('allows only requests on the prod target origin', () => {
  for (const url of [
    'http://127.0.0.1:3001/',
    'http://127.0.0.1:3001/assets/app.js',
    'http://127.0.0.1:3001/api/status',
  ]) {
    assert.equal(isAllowedRequestUrl(url, 'prod', targets), true, url);
  }

  for (const url of [
    'http://127.0.0.1:3101/',
    'http://127.0.0.1:3102/',
    'http://127.0.0.1:3002/',
    'http://127.0.0.1:3101.evil.example/',
    'https://127.0.0.1:3001/',
    'http://127.0.0.1:3001.evil.example/',
    'http://evil.example/',
    'file:///etc/passwd',
    'data:text/html,hello',
    'javascript:alert(1)',
    'about:blank',
    'blob:http://127.0.0.1:3001/id',
    'not a url',
  ]) {
    assert.equal(isAllowedRequestUrl(url, 'prod', targets), false, url);
  }
});

test('validates request field enums and scalars', () => {
  assert.equal(validateViewport('desktop'), 'desktop');
  assert.equal(validateViewport('mobile'), 'mobile');
  assert.throws(() => validateViewport('tablet'), /viewport/);

  assert.equal(validateColorScheme('light'), 'light');
  assert.equal(validateColorScheme('dark'), 'dark');
  assert.throws(() => validateColorScheme('system'), /colorScheme/);

  assert.equal(validateButton('left'), 'left');
  assert.equal(validateButton('right'), 'right');
  assert.equal(validateButton('middle'), 'middle');
  assert.throws(() => validateButton('back'), /button/);

  assert.equal(validateFormat('png'), 'png');
  assert.equal(validateFormat('jpeg'), 'jpeg');
  assert.throws(() => validateFormat('webp'), /format/);

  assert.equal(validateSessionId('session-1'), 'session-1');
  assert.throws(() => validateSessionId('../session'), /sessionId/);

  assert.equal(validateSelector('#login-username'), '#login-username');
  assert.throws(() => validateSelector(''), /selector/);
  assert.throws(() => validateSelector('a\nb'), /selector/);

  assert.equal(validateFillValue('hello'), 'hello');
  assert.equal(validateFillValue('a'.repeat(32 * 1024)), 'a'.repeat(32 * 1024));
  assert.throws(() => validateFillValue(42), /value/);
  assert.throws(() => validateFillValue('a'.repeat(32 * 1024 + 1)), /value/);

  assert.equal(validateBoolean(true, 'fullPage'), true);
  assert.equal(validateBoolean(false, 'submit'), false);
  assert.throws(() => validateBoolean('true', 'submit'), /boolean/);
});
