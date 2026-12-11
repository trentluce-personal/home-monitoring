import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTargetUrl,
  isAllowedRequestUrl,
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
  forgeDevUrl: 'http://127.0.0.1:3101',
  luceDevUrl: 'http://dev.thelucelab.com:3101',
};

test('accepts only the two dev targets', () => {
  assert.equal(validateTarget('forge-dev'), 'forge-dev');
  assert.equal(validateTarget('luce-dev'), 'luce-dev');
  for (const value of ['prod', 'forge', 'forge-dev ', '', null, undefined, 1]) {
    assert.throws(() => validateTarget(value), /forge-dev or luce-dev/);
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

test('resolves target URLs without leaving the target origin', () => {
  assert.equal(
    buildTargetUrl('forge-dev', '/', targets),
    'http://127.0.0.1:3101/',
  );
  assert.equal(
    buildTargetUrl('forge-dev', '/tasks?x=1', targets),
    'http://127.0.0.1:3101/tasks?x=1',
  );
  assert.equal(
    buildTargetUrl('luce-dev', '/', targets),
    'http://dev.thelucelab.com:3101/',
  );
});

test('allows only requests on configured target origins', () => {
  for (const url of [
    'http://127.0.0.1:3101/',
    'http://127.0.0.1:3101/assets/app.js',
    'http://dev.thelucelab.com:3101/login',
  ]) {
    assert.equal(isAllowedRequestUrl(url, targets), true, url);
  }
  for (const url of [
    'http://127.0.0.1:3102/',
    'http://127.0.0.1:3101.evil.example/',
    'https://dev.thelucelab.com:3101/',
    'http://evil.example/',
    'file:///etc/passwd',
    'data:text/html,hello',
    'javascript:alert(1)',
    'about:blank',
    'blob:http://127.0.0.1:3101/id',
    'not a url',
  ]) {
    assert.equal(isAllowedRequestUrl(url, targets), false, url);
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
