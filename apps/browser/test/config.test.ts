import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

const base = {
  BROWSER_SERVICE_TOKEN: 'secret',
};

test('requires BROWSER_SERVICE_TOKEN', () => {
  assert.throws(() => loadConfig({}), /BROWSER_SERVICE_TOKEN/);
});

test('applies the shared contract defaults', () => {
  const config = loadConfig(base);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3008);
  assert.equal(config.workRoot, '/srv/forge-browser');
  assert.equal(config.auditFile, '/srv/forge-browser/audit.jsonl');
  assert.equal(config.chromeChannel, 'chrome');
  assert.equal(config.maxSessions, 2);
  assert.equal(config.sessionIdleMs, 90_000);
  assert.equal(config.sessionMaxMs, 300_000);
  assert.equal(config.maxActions, 20);
  assert.equal(config.navTimeoutMs, 15_000);
  assert.equal(config.actionTimeoutMs, 5_000);
  assert.equal(config.screenshotMaxBytes, 2_097_152);
  assert.equal(config.forgeDevUrl, 'http://127.0.0.1:3101');
  assert.equal(config.luceDevUrl, 'http://dev.thelucelab.com:3101');
  assert.equal(config.prodUrl, 'http://127.0.0.1:3001');
});

test('reads overrides and derives the audit path from the work root', () => {
  const config = loadConfig({
    ...base,
    HOST: '::1',
    PORT: '4000',
    BROWSER_WORK_ROOT: '/tmp/browser',
    BROWSER_CHROME_CHANNEL: 'chromium',
    BROWSER_MAX_SESSIONS: '1',
    BROWSER_SESSION_IDLE_MS: '1000',
    BROWSER_SESSION_MAX_MS: '2000',
    BROWSER_MAX_ACTIONS: '5',
    BROWSER_NAV_TIMEOUT_MS: '2000',
    BROWSER_ACTION_TIMEOUT_MS: '1000',
    BROWSER_SCREENSHOT_MAX_BYTES: '1024',
    BROWSER_FORGE_DEV_URL: 'http://127.0.0.1:4101',
    BROWSER_LUCE_DEV_URL: 'https://luce.example',
    BROWSER_PROD_URL: 'https://forge.example.com',
  });
  assert.equal(config.host, '::1');
  assert.equal(config.port, 4000);
  assert.equal(config.workRoot, '/tmp/browser');
  assert.equal(config.auditFile, '/tmp/browser/audit.jsonl');
  assert.equal(config.chromeChannel, 'chromium');
  assert.equal(config.maxSessions, 1);
  assert.equal(config.sessionIdleMs, 1000);
  assert.equal(config.sessionMaxMs, 2000);
  assert.equal(config.maxActions, 5);
  assert.equal(config.navTimeoutMs, 2000);
  assert.equal(config.actionTimeoutMs, 1000);
  assert.equal(config.screenshotMaxBytes, 1024);
  assert.equal(config.forgeDevUrl, 'http://127.0.0.1:4101');
  assert.equal(config.luceDevUrl, 'https://luce.example');
  assert.equal(config.prodUrl, 'https://forge.example.com');
});

test('rejects non-loopback hosts and invalid ports', () => {
  assert.throws(() => loadConfig({ ...base, HOST: '0.0.0.0' }), /loopback/);
  assert.throws(() => loadConfig({ ...base, PORT: '0' }), /PORT/);
  assert.throws(() => loadConfig({ ...base, PORT: 'nope' }), /PORT/);
  assert.throws(() => loadConfig({ ...base, PORT: '70000' }), /PORT/);
});

test('rejects relative paths and invalid URLs', () => {
  assert.throws(() => loadConfig({ ...base, BROWSER_WORK_ROOT: 'relative' }), /absolute/);
  assert.throws(() => loadConfig({ ...base, BROWSER_AUDIT_FILE: 'relative' }), /absolute/);
  assert.throws(() => loadConfig({ ...base, BROWSER_FORGE_DEV_URL: 'file:///tmp' }), /http/);
  assert.throws(() => loadConfig({ ...base, BROWSER_LUCE_DEV_URL: 'not a url' }), /valid URL/);
  assert.throws(() => loadConfig({ ...base, BROWSER_PROD_URL: 'file:///tmp' }), /http/);
  assert.throws(() => loadConfig({ ...base, BROWSER_PROD_URL: 'not a url' }), /valid URL/);
  assert.throws(
    () => loadConfig({ ...base, BROWSER_FORGE_DEV_URL: 'http://user:pass@127.0.0.1:3101' }),
    /credentials/,
  );
  assert.throws(
    () => loadConfig({ ...base, BROWSER_PROD_URL: 'http://user:pass@127.0.0.1:3001' }),
    /credentials/,
  );
});

test('rejects out-of-range limits and control characters in the token', () => {
  assert.throws(() => loadConfig({ ...base, BROWSER_MAX_SESSIONS: '0' }), /BROWSER_MAX_SESSIONS/);
  assert.throws(() => loadConfig({ ...base, BROWSER_MAX_SESSIONS: '11' }), /BROWSER_MAX_SESSIONS/);
  assert.throws(() => loadConfig({ ...base, BROWSER_SESSION_IDLE_MS: '0' }), /BROWSER_SESSION_IDLE_MS/);
  assert.throws(() => loadConfig({ ...base, BROWSER_SESSION_MAX_MS: '0' }), /BROWSER_SESSION_MAX_MS/);
  assert.throws(() => loadConfig({ ...base, BROWSER_MAX_ACTIONS: '0' }), /BROWSER_MAX_ACTIONS/);
  assert.throws(() => loadConfig({ ...base, BROWSER_NAV_TIMEOUT_MS: '0' }), /BROWSER_NAV_TIMEOUT_MS/);
  assert.throws(() => loadConfig({ ...base, BROWSER_ACTION_TIMEOUT_MS: '0' }), /BROWSER_ACTION_TIMEOUT_MS/);
  assert.throws(
    () => loadConfig({ ...base, BROWSER_SCREENSHOT_MAX_BYTES: '0' }),
    /BROWSER_SCREENSHOT_MAX_BYTES/,
  );
  assert.throws(() => loadConfig({ ...base, BROWSER_SERVICE_TOKEN: 'bad\u0000token' }), /BROWSER_SERVICE_TOKEN/);
});
