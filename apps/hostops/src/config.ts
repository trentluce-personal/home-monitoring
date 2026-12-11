import { isAbsolute, join } from 'node:path';

export interface HostopsConfig {
  token: string;
  host: string;
  port: number;
  workRoot: string;
  resultsRoot: string;
  auditFile: string;
  helper: string;
  logLinesMax: number;
  logBytesMax: number;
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HostopsConfig {
  const token = text(env.HOSTOPS_SERVICE_TOKEN, '', 'HOSTOPS_SERVICE_TOKEN', 1024);
  if (!token) throw new Error('HOSTOPS_SERVICE_TOKEN is required.');
  const workRoot = absolutePath(env.HOSTOPS_WORK_ROOT, '/srv/forge-hostops', 'HOSTOPS_WORK_ROOT');
  return {
    token,
    host: loopbackHost(env.HOST),
    port: boundedInt(env.PORT, 3007, 1, 65535, 'PORT'),
    workRoot,
    resultsRoot: join(workRoot, 'results'),
    auditFile: join(workRoot, 'audit.jsonl'),
    helper: absolutePath(env.HOSTOPS_HELPER, '/usr/local/sbin/forge-hostops-helper', 'HOSTOPS_HELPER'),
    logLinesMax: boundedInt(env.HOSTOPS_LOG_LINES_MAX, 500, 1, 500, 'HOSTOPS_LOG_LINES_MAX'),
    logBytesMax: boundedInt(env.HOSTOPS_LOG_BYTES_MAX, 262144, 1, 262144, 'HOSTOPS_LOG_BYTES_MAX'),
  };
}
