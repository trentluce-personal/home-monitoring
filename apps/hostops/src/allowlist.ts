export const HOSTS = ['app-host', 'agent-host'] as const;
export type HostName = (typeof HOSTS)[number];

export type UnitMode = 'status' | 'restart';

export const STATUS_UNITS: Record<HostName, readonly string[]> = {
  'app-host': [
    'forge.service',
    'forge-dev.service',
    'forge-mcp.service',
    'forge-mcp-dev.service',
    'forge-release.service',
    'forge-agent-host-dev.service',
    'forge-browser.service',
  ],
  'agent-host': [
    'agent-host.service',
    'docker.service',
  ],
};

export const RESTART_UNITS: Record<HostName, readonly string[]> = {
  'app-host': [
    'forge-mcp-dev.service',
    'forge-agent-host-dev.service',
    'forge-mcp.service',
  ],
  'agent-host': [
    'agent-host.service',
  ],
};

const HOST_SET = new Set<string>(HOSTS);
const STATUS_SETS: Record<HostName, Set<string>> = {
  'app-host': new Set(STATUS_UNITS['app-host']),
  'agent-host': new Set(STATUS_UNITS['agent-host']),
};
const RESTART_SETS: Record<HostName, Set<string>> = {
  'app-host': new Set(RESTART_UNITS['app-host']),
  'agent-host': new Set(RESTART_UNITS['agent-host']),
};
const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9@_.-]{0,127}\.service$/;
const FORBIDDEN_UNIT_CHARS = /[*?\[\]{};&|`$()<>"']/;

export class AllowlistError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function reject(code: string, message: string): never {
  throw new AllowlistError(code, message);
}

export function validateHost(value: unknown): HostName {
  if (typeof value !== 'string' || !HOST_SET.has(value)) {
    return reject('invalid-host', 'host must be an allowlisted host.');
  }
  return value as HostName;
}

export function validateUnit(hostValue: HostName, value: unknown, mode: UnitMode): string {
  if (!HOST_SET.has(hostValue)) {
    return reject('invalid-host', 'host must be an allowlisted host.');
  }
  const host = hostValue as HostName;
  if (typeof value !== 'string') {
    return reject('invalid-unit', 'unit must be a systemd service unit name.');
  }
  if (value.length === 0 || value.length > 128) {
    return reject('invalid-unit', 'unit must be 1-128 characters.');
  }
  if (/\p{Cc}/u.test(value) || /\s/.test(value)) {
    return reject('invalid-unit', 'unit must not contain whitespace or control characters.');
  }
  if (value.includes('/') || value.includes('\\') || FORBIDDEN_UNIT_CHARS.test(value)) {
    return reject('invalid-unit', 'unit must be a plain systemd unit name.');
  }
  if (!UNIT_RE.test(value)) {
    return reject('invalid-unit', 'unit must match the systemd service unit pattern.');
  }
  if (!STATUS_SETS[host].has(value)) {
    return reject('unit-not-allowed', 'unit is not allowlisted for host operations.');
  }
  if (mode === 'restart' && !RESTART_SETS[host].has(value)) {
    return reject('unit-not-allowed', 'unit is not allowlisted for restart.');
  }
  return value;
}

export function restartAllowed(hostValue: string, unit: string): boolean {
  if (!HOST_SET.has(hostValue)) return false;
  return RESTART_SETS[hostValue as HostName].has(unit);
}
