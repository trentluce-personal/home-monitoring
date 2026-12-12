import { spawn } from 'node:child_process';
import type { HostopsConfig } from './config.ts';
import { HttpError } from './http.ts';
import { validateHost, validateUnit, type HostName } from './allowlist.ts';

const OUTPUT_LIMIT = 2 * 1024 * 1024;
const DEFAULT_HELPER_TIMEOUT_MS = 60_000;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const SINCE_VALUES = new Set(['15m', '1h', '6h', '24h', '7d']);
const CLIENT_ERROR_CODES = new Set([
  'invalid-host',
  'invalid-unit',
  'unit-not-allowed',
  'invalid-lines',
  'invalid-since',
  'invalid-request-id',
  'invalid-approval',
]);

export interface InventoryUnit {
  unit: string;
  description: string;
  activeState: string;
  subState: string;
  restartAllowed: boolean;
}

export interface InventoryHost {
  host: string;
  units: InventoryUnit[];
}

export interface InventoryError {
  host: string;
  error: string;
}

export interface InventoryResult {
  hosts: InventoryHost[];
  errors?: InventoryError[];
}

export interface StatusResult {
  host: string;
  unit: string;
  status: Record<string, unknown>;
}

export interface LogsResult {
  host: string;
  unit: string;
  lines: number;
  since: string;
  text: string;
  bytes: number;
  truncated: boolean;
}

export interface RestartResult {
  host: string;
  unit: string;
  restarted: boolean;
  status: Record<string, unknown>;
}

export interface HostopsService {
  inventory(): Promise<InventoryResult>;
  status(host: string, unit: string): Promise<StatusResult>;
  logs(host: string, unit: string, lines: number, since: string): Promise<LogsResult>;
  restart(host: string, unit: string): Promise<RestartResult>;
}

function invalid(code: string, message: string): HttpError {
  return new HttpError(400, code, message);
}

export function validateRequestId(value: unknown): string {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) {
    throw invalid('invalid-request-id', 'requestId must be 1-200 safe characters.');
  }
  return value;
}

export function validateApprovalId(value: unknown): string {
  if (typeof value !== 'string') {
    throw invalid('invalid-approval', 'approvalId must be a string.');
  }
  const approval = value.trim();
  if (approval.length === 0 || approval.length > 200 || /\p{Cc}/u.test(approval)) {
    throw invalid('invalid-approval', 'approvalId must be 1-200 printable characters.');
  }
  return approval;
}

export function validateLines(value: unknown, max: number): number {
  if (value === undefined || value === null || value === '') {
    return Math.min(100, max);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1 || value > max) {
      throw invalid('invalid-lines', `lines must be an integer between 1 and ${max}.`);
    }
    return value;
  }
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw invalid('invalid-lines', `lines must be an integer between 1 and ${max}.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw invalid('invalid-lines', `lines must be an integer between 1 and ${max}.`);
  }
  return parsed;
}

export function validateSince(value: unknown): string {
  if (value === undefined || value === null || value === '') return '1h';
  if (typeof value !== 'string' || !SINCE_VALUES.has(value)) {
    throw invalid('invalid-since', 'since must be one of 15m, 1h, 6h, 24h, 7d.');
  }
  return value;
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(500, 'invalid-result', message);
  }
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') {
    throw new HttpError(500, 'invalid-result', `Host helper did not return ${key}.`);
  }
  return value;
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(500, 'invalid-result', `Host helper did not return ${key}.`);
  }
  return value;
}

function booleanField(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new HttpError(500, 'invalid-result', `Host helper did not return ${key}.`);
  }
  return value;
}

function toHttpError(code: string, message: string): HttpError {
  return new HttpError(CLIENT_ERROR_CODES.has(code) ? 400 : 500, code, message);
}

function capText(text: string, limit: number): { text: string; bytes: number; truncated: boolean } {
  const data = Buffer.from(text, 'utf8');
  if (data.length <= limit) return { text, bytes: data.length, truncated: false };
  let end = limit;
  while (end > 0 && (data[end]! & 0xc0) === 0x80) end -= 1;
  const capped = data.subarray(0, end).toString('utf8');
  return { text: capped, bytes: Buffer.byteLength(capped), truncated: true };
}

function helperEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface HostopsRunnerOptions {
  helperTimeoutMs?: number;
  spawn?: typeof spawn;
}

export class HostopsRunner implements HostopsService {
  private readonly config: HostopsConfig;
  private readonly helperTimeoutMs: number;
  private readonly spawnImpl: typeof spawn;

  constructor(config: HostopsConfig, options: HostopsRunnerOptions = {}) {
    this.config = config;
    this.helperTimeoutMs = options.helperTimeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS;
    this.spawnImpl = options.spawn ?? spawn;
  }

  async inventory(): Promise<InventoryResult> {
    const targets: Array<{ host: HostName; run: () => Promise<Record<string, unknown>> }> = [
      { host: 'app-host', run: () => this.runLocal(['inventory']) },
      { host: 'agent-host', run: () => this.runRemote(['inventory']) },
    ];
    const settled = await Promise.allSettled(targets.map(target => target.run()));
    const hosts: InventoryHost[] = [];
    const errors: InventoryError[] = [];
    let firstError: unknown;
    settled.forEach((result, index) => {
      const host = targets[index]!.host;
      if (result.status === 'fulfilled') {
        const value = result.value;
        if (!Array.isArray(value.hosts)) {
          errors.push({ host, error: 'Host helper did not return hosts.' });
          return;
        }
        for (const item of value.hosts as InventoryHost[]) {
          if (item && typeof item === 'object' && typeof item.host === 'string') {
            hosts.push(item);
          }
        }
        return;
      }
      firstError ??= result.reason;
      errors.push({ host, error: errorMessage(result.reason) });
    });
    if (hosts.length === 0 && firstError !== undefined) throw firstError;
    return errors.length > 0 ? { hosts, errors } : { hosts };
  }

  async status(hostValue: string, unitValue: string): Promise<StatusResult> {
    const host = validateHost(hostValue);
    const unit = validateUnit(host, unitValue, 'status');
    const result = await this.runForHost(host, ['status', host, unit]);
    return {
      host: stringField(result, 'host'),
      unit: stringField(result, 'unit'),
      status: asRecord(result.status, 'Host helper did not return status.'),
    };
  }

  async logs(hostValue: string, unitValue: string, linesValue: number, sinceValue: string): Promise<LogsResult> {
    const host = validateHost(hostValue);
    const unit = validateUnit(host, unitValue, 'status');
    const lines = validateLines(linesValue, this.config.logLinesMax);
    const since = validateSince(sinceValue);
    const result = await this.runForHost(host, ['logs', host, unit, String(lines), since]);
    const text = stringField(result, 'text');
    const capped = capText(text, this.config.logBytesMax);
    return {
      host: stringField(result, 'host'),
      unit: stringField(result, 'unit'),
      lines: numberField(result, 'lines'),
      since: stringField(result, 'since'),
      text: capped.text,
      bytes: capped.bytes,
      truncated: booleanField(result, 'truncated') || capped.truncated,
    };
  }

  async restart(hostValue: string, unitValue: string): Promise<RestartResult> {
    const host = validateHost(hostValue);
    const unit = validateUnit(host, unitValue, 'restart');
    const result = await this.runForHost(host, ['restart', host, unit]);
    return {
      host: stringField(result, 'host'),
      unit: stringField(result, 'unit'),
      restarted: booleanField(result, 'restarted'),
      status: asRecord(result.status, 'Host helper did not return status.'),
    };
  }

  private runForHost(host: HostName, args: string[]): Promise<Record<string, unknown>> {
    return host === 'app-host' ? this.runLocal(args) : this.runRemote(args);
  }

  private runLocal(args: string[]): Promise<Record<string, unknown>> {
    return this.runProcess('sudo', ['-n', this.config.helper, ...args]);
  }

  private runRemote(args: string[]): Promise<Record<string, unknown>> {
    const agentHost = this.config.agentHost;
    return this.runProcess('ssh', [
      '-T',
      '-i', agentHost.key,
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', `UserKnownHostsFile=${agentHost.knownHosts}`,
      '-o', `ConnectTimeout=${agentHost.connectTimeoutSec}`,
      '-o', 'ClearAllForwardings=yes',
      `${agentHost.user}@${agentHost.address}`,
      ...args,
    ]);
  }

  private async runProcess(command: string, args: string[]): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const child = this.spawnImpl(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: helperEnv(),
        shell: false,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
        reject(new HttpError(504, 'helper-timeout', 'The host-ops helper timed out.'));
      }, this.helperTimeoutMs);
      const append = (current: string, chunk: Buffer): string =>
        current.length < OUTPUT_LIMIT ? current + chunk.toString() : current;
      child.stdout.on('data', (chunk: Buffer) => {
        stdout = append(stdout, chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = append(stderr, chunk);
      });
      child.on('error', error => {
        clearTimeout(timer);
        reject(new HttpError(500, 'spawn-failed', `Could not start the host-ops helper: ${error.message}`));
      });
      child.on('close', code => {
        clearTimeout(timer);
        if (timedOut) return;
        try {
          let payload: Record<string, unknown> | null = null;
          try {
            payload = asRecord(JSON.parse(stdout.trim()), 'Host helper returned an invalid result.');
          } catch {
            payload = null;
          }
          if (payload) {
            if (payload.ok === false) {
              const error = asRecord(payload.error, 'Host helper returned an invalid error.');
              const errorCode = typeof error.code === 'string' ? error.code : 'operation-failed';
              const message = typeof error.message === 'string' ? error.message : 'Host operation failed.';
              reject(toHttpError(errorCode, message));
              return;
            }
            if (payload.ok === true) {
              const { ok: _ok, ...rest } = payload;
              resolve(rest);
              return;
            }
          }
          const detail = stderr.trim().slice(-2000);
          reject(new HttpError(
            500,
            code === 0 ? 'invalid-result' : 'operation-failed',
            detail || 'Host helper failed.',
          ));
        } catch (error) {
          reject(error instanceof HttpError
            ? error
            : new HttpError(500, 'invalid-result', 'Host helper returned an invalid result.'));
        }
      });
    });
  }
}
