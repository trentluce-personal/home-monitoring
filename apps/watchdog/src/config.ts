import { isAbsolute } from 'node:path';

export type WatchdogMode = 'observe' | 'enforce';

export interface WatchdogConfig {
  enabled: boolean;
  mode: WatchdogMode;
  intervalMs: number;
  timeoutMs: number;
  failureThreshold: number;
  successThreshold: number;
  startupGraceMs: number;
  statusUrl: string | null;
  statusHost: string | null;
  statusHeaders: Record<string, string>;
  neo4jUrl: string;
  killSwitchEnv: boolean;
  killSwitchFile: string | null;
  logFile: string | null;
}

const TRUTHY = ['on', 'true', '1', 'yes', 'enabled'];
const DEFAULT_KILL_SWITCH_FILE = '/etc/forge-watchdog/kill-switch';
const DEFAULT_NEO4J_URL = 'http://127.0.0.1:7474/';

export function truthy(value: string | undefined): boolean {
  if (!value) return false;
  return TRUTHY.includes(value.trim().toLowerCase());
}

function positiveInt(value: string | undefined, fallback: number, field: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${field} must be a positive integer.`);
  }
  return parsed;
}

function nonNegativeInt(value: string | undefined, fallback: number, field: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${field} must be a non-negative integer.`);
  }
  return parsed;
}

function optionalUrl(value: string | undefined, field: string): string | null {
  if (value === undefined || value.trim() === '') return null;
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`${field} must be a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${field} must use http or https.`);
  }
  return trimmed;
}

function absolutePath(value: string | undefined, fallback: string | null, field: string): string | null {
  const chosen = value?.trim() || fallback;
  if (!chosen) return null;
  if (!isAbsolute(chosen)) throw new Error(`${field} must be an absolute path.`);
  return chosen;
}

function parseMode(value: string | undefined): WatchdogMode {
  const mode = (value?.trim() || 'observe').toLowerCase();
  if (mode === 'observe') return 'observe';
  if (mode === 'enforce') {
    throw new Error('WATCHDOG_MODE=enforce is not implemented until phase 2; use observe.');
  }
  throw new Error('WATCHDOG_MODE must be observe.');
}

function accessHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = {};
  const id = env.WATCHDOG_CF_ACCESS_CLIENT_ID?.trim();
  const secret = env.WATCHDOG_CF_ACCESS_CLIENT_SECRET?.trim();
  if (id) headers['CF-Access-Client-Id'] = id;
  if (secret) headers['CF-Access-Client-Secret'] = secret;
  return headers;
}

export function loadWatchdogConfig(env: NodeJS.ProcessEnv = process.env): WatchdogConfig {
  const config: WatchdogConfig = {
    enabled: truthy(env.WATCHDOG_ENABLED),
    mode: parseMode(env.WATCHDOG_MODE),
    intervalMs: positiveInt(env.WATCHDOG_INTERVAL_MS, 60_000, 'WATCHDOG_INTERVAL_MS'),
    timeoutMs: positiveInt(env.WATCHDOG_TIMEOUT_MS, 5_000, 'WATCHDOG_TIMEOUT_MS'),
    failureThreshold: positiveInt(env.WATCHDOG_FAILURE_THRESHOLD, 3, 'WATCHDOG_FAILURE_THRESHOLD'),
    successThreshold: positiveInt(env.WATCHDOG_SUCCESS_THRESHOLD, 2, 'WATCHDOG_SUCCESS_THRESHOLD'),
    startupGraceMs: nonNegativeInt(env.WATCHDOG_STARTUP_GRACE_MS, 300_000, 'WATCHDOG_STARTUP_GRACE_MS'),
    statusUrl: optionalUrl(env.WATCHDOG_STATUS_URL, 'WATCHDOG_STATUS_URL'),
    statusHost: env.WATCHDOG_STATUS_HOST?.trim() || null,
    statusHeaders: accessHeaders(env),
    neo4jUrl: optionalUrl(env.WATCHDOG_NEO4J_URL, 'WATCHDOG_NEO4J_URL') ?? DEFAULT_NEO4J_URL,
    killSwitchEnv: truthy(env.WATCHDOG_KILL_SWITCH) || truthy(env.AUTONOMY_KILL_SWITCH),
    killSwitchFile: absolutePath(env.WATCHDOG_KILL_SWITCH_FILE, DEFAULT_KILL_SWITCH_FILE, 'WATCHDOG_KILL_SWITCH_FILE'),
    logFile: absolutePath(env.WATCHDOG_LOG_FILE, null, 'WATCHDOG_LOG_FILE'),
  };
  if (config.enabled && config.statusUrl === null) {
    throw new Error('WATCHDOG_STATUS_URL is required when WATCHDOG_ENABLED is on.');
  }
  return config;
}
