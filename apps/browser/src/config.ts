import { isAbsolute, join } from 'node:path';

export interface BrowserConfig {
  token: string;
  host: string;
  port: number;
  workRoot: string;
  auditFile: string;
  chromeChannel: string;
  maxSessions: number;
  sessionIdleMs: number;
  sessionMaxMs: number;
  maxActions: number;
  navTimeoutMs: number;
  actionTimeoutMs: number;
  screenshotMaxBytes: number;
  forgeDevUrl: string;
  luceDevUrl: string;
  prodUrl: string;
}

function text(value: string | undefined, fallback: string, field: string, max = 200): string {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = value.trim();
  if (parsed.length > max || /\p{Cc}/u.test(parsed)) {
    throw new Error(`${field} must be 1-${max} characters without control characters.`);
  }
  return parsed;
}

function absolutePath(value: string | undefined, fallback: string, field: string): string {
  const parsed = text(value, fallback, field, 4096);
  if (!isAbsolute(parsed)) throw new Error(`${field} must be an absolute path.`);
  return parsed;
}

function loopbackHost(value: string | undefined): string {
  const host = text(value, '127.0.0.1', 'HOST');
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new Error('HOST must be a loopback address (127.0.0.1 or ::1).');
  }
  return host;
}

function boundedInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
  field: string,
): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function httpUrl(value: string | undefined, fallback: string, field: string): string {
  const parsed = text(value, fallback, field, 2048);
  let url: URL;
  try {
    url = new URL(parsed);
  } catch {
    throw new Error(`${field} must be a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${field} must use http or https.`);
  }
  if (url.username || url.password) {
    throw new Error(`${field} must not include credentials.`);
  }
  return url.toString().replace(/\/$/, '');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BrowserConfig {
  const token = text(env.BROWSER_SERVICE_TOKEN, '', 'BROWSER_SERVICE_TOKEN', 1024);
  if (!token) throw new Error('BROWSER_SERVICE_TOKEN is required.');
  const workRoot = absolutePath(env.BROWSER_WORK_ROOT, '/srv/forge-browser', 'BROWSER_WORK_ROOT');
  return {
    token,
    host: loopbackHost(env.HOST),
    port: boundedInt(env.PORT, 3008, 1, 65535, 'PORT'),
    workRoot,
    auditFile: absolutePath(
      env.BROWSER_AUDIT_FILE,
      join(workRoot, 'audit.jsonl'),
      'BROWSER_AUDIT_FILE',
    ),
    chromeChannel: text(env.BROWSER_CHROME_CHANNEL, 'chrome', 'BROWSER_CHROME_CHANNEL', 64),
    maxSessions: boundedInt(env.BROWSER_MAX_SESSIONS, 2, 1, 10, 'BROWSER_MAX_SESSIONS'),
    sessionIdleMs: boundedInt(
      env.BROWSER_SESSION_IDLE_MS,
      90_000,
      1_000,
      86_400_000,
      'BROWSER_SESSION_IDLE_MS',
    ),
    sessionMaxMs: boundedInt(
      env.BROWSER_SESSION_MAX_MS,
      300_000,
      1_000,
      86_400_000,
      'BROWSER_SESSION_MAX_MS',
    ),
    maxActions: boundedInt(env.BROWSER_MAX_ACTIONS, 20, 1, 1_000, 'BROWSER_MAX_ACTIONS'),
    navTimeoutMs: boundedInt(
      env.BROWSER_NAV_TIMEOUT_MS,
      15_000,
      1_000,
      120_000,
      'BROWSER_NAV_TIMEOUT_MS',
    ),
    actionTimeoutMs: boundedInt(
      env.BROWSER_ACTION_TIMEOUT_MS,
      5_000,
      1_000,
      120_000,
      'BROWSER_ACTION_TIMEOUT_MS',
    ),
    screenshotMaxBytes: boundedInt(
      env.BROWSER_SCREENSHOT_MAX_BYTES,
      2_097_152,
      1_024,
      104_857_600,
      'BROWSER_SCREENSHOT_MAX_BYTES',
    ),
    forgeDevUrl: httpUrl(
      env.BROWSER_FORGE_DEV_URL,
      'http://127.0.0.1:3101',
      'BROWSER_FORGE_DEV_URL',
    ),
    luceDevUrl: httpUrl(
      env.BROWSER_LUCE_DEV_URL,
      'http://dev.thelucelab.com:3101',
      'BROWSER_LUCE_DEV_URL',
    ),
    prodUrl: httpUrl(
      env.BROWSER_PROD_URL,
      'http://127.0.0.1:3001',
      'BROWSER_PROD_URL',
    ),
  };
}
