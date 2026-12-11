import { ApiError } from './api';
import { firstText, normalizeLogs, record, text } from './hostops-logs';

export type HostAction = 'restart';
export type HostRequestStatus = 'pending' | 'approved' | 'rejected' | 'running' | 'succeeded' | 'failed' | 'expired';
export const hostLogWindows = ['15m', '1h', '6h', '24h', '7d'] as const;
export type HostLogWindow = (typeof hostLogWindows)[number];

export interface HostRequest {
  id: string;
  action: HostAction | string;
  host: string;
  unit: string;
  status: HostRequestStatus;
  reason: string | null;
  requestedByLabel: string | null;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  decidedByLabel: string | null;
}

export interface HostUnit {
  host: string;
  name: string;
  description: string | null;
  active: string;
  sub: string;
  restartAllowed: boolean;
}

export interface HostInventory {
  name: string;
  label: string;
  address: string | null;
  units: HostUnit[];
}

export interface HostStatus {
  host: string;
  unit: string;
  active: string;
  sub: string;
  restartAllowed: boolean | null;
  detail: string;
}

const requestStatuses: HostRequestStatus[] = ['pending', 'approved', 'rejected', 'running', 'succeeded', 'failed', 'expired'];

function firstBoolean(source: Record<string, unknown>, keys: string[]): boolean | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
  }
  return null;
}

function list(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const source = record(value);
  if (!source) return [];
  return Object.entries(source).map(([key, item]) => {
    const entry = record(item);
    return entry ? { name: key, ...entry } : { name: key };
  });
}

function jsonText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function normalizeRequest(value: unknown): HostRequest | null {
  const source = record(value);
  if (!source) return null;
  const id = firstText(source, ['id', 'requestId']);
  if (!id) return null;
  const statusValue = firstText(source, ['status']);
  const status = requestStatuses.includes(statusValue as HostRequestStatus) ? statusValue as HostRequestStatus : 'pending';
  const createdAt = firstText(source, ['createdAt']) ?? '';
  return {
    id,
    action: firstText(source, ['action']) ?? 'restart',
    host: firstText(source, ['host', 'hostName']) ?? '',
    unit: firstText(source, ['unit', 'unitName']) ?? '',
    status,
    reason: text(source.reason),
    requestedByLabel: firstText(source, ['requestedByLabel', 'requestedBy', 'actorLabel', 'createdByLabel']),
    resultJson: jsonText(source.resultJson ?? source.result),
    error: text(source.error),
    createdAt,
    updatedAt: firstText(source, ['updatedAt']) ?? createdAt,
    decidedAt: firstText(source, ['decidedAt', 'approvedAt']),
    decidedByLabel: firstText(source, ['decidedByLabel', 'approvedByLabel', 'decidedBy']),
  };
}

function normalizeUnit(value: unknown, host: string): HostUnit | null {
  const source = record(value);
  if (!source) return null;
  const name = firstText(source, ['name', 'unit', 'unitName', 'id']);
  if (!name) return null;
  return {
    host,
    name,
    description: firstText(source, ['description', 'desc']),
    active: firstText(source, ['active', 'activeState', 'state', 'status']) ?? 'unknown',
    sub: firstText(source, ['sub', 'subState', 'substate']) ?? '',
    restartAllowed: firstBoolean(source, ['restartAllowed', 'restartable', 'allowRestart']) ?? false,
  };
}

function normalizeHost(value: unknown): HostInventory | null {
  const source = record(value);
  if (!source) return null;
  const name = firstText(source, ['name', 'host', 'hostName', 'id']);
  if (!name) return null;
  const units = list(source.units ?? source.services)
    .map(unit => normalizeUnit(unit, name))
    .filter((unit): unit is HostUnit => unit !== null);
  return {
    name,
    label: firstText(source, ['label', 'displayName', 'name']) ?? name,
    address: firstText(source, ['address', 'hostname', 'hostName']),
    units,
  };
}

function normalizeInventory(value: unknown): HostInventory[] {
  if (Array.isArray(value)) return value.map(normalizeHost).filter((host): host is HostInventory => host !== null);
  const source = record(value);
  if (!source) return [];
  const nested = record(source.inventory);
  const hosts = source.hosts ?? source.host ?? nested?.hosts ?? (Array.isArray(source.inventory) ? source.inventory : undefined);
  return list(hosts).map(normalizeHost).filter((host): host is HostInventory => host !== null);
}

function statusLayers(value: unknown): Record<string, unknown>[] {
  const layers: Record<string, unknown>[] = [];
  let current: unknown = value;
  for (let depth = 0; depth < 4; depth += 1) {
    const source = record(current);
    if (!source) break;
    layers.push(source);
    const next = record(source.status) ?? record(source.unitStatus) ?? record(source.result) ?? record(source.data);
    if (!next || next === source) break;
    current = next;
  }
  return layers;
}

function normalizeStatus(value: unknown, host: string, unit: string): HostStatus {
  const layers = statusLayers(value);
  const source = layers[0] ?? {};
  const detailLayer = layers[layers.length - 1] ?? source;
  let active = 'unknown';
  let sub = '';
  let restartAllowed: boolean | null = null;
  for (const layer of layers) {
    active = firstText(layer, ['active', 'activeState', 'ActiveState', 'state', 'status']) ?? active;
    sub = firstText(layer, ['sub', 'subState', 'SubState', 'substate']) ?? sub;
    restartAllowed = firstBoolean(layer, ['restartAllowed', 'restartable', 'allowRestart']) ?? restartAllowed;
  }
  return {
    host: firstText(source, ['host', 'hostName']) ?? host,
    unit: firstText(source, ['unit', 'unitName']) ?? unit,
    active,
    sub,
    restartAllowed,
    detail: typeof value === 'string' ? value : JSON.stringify(detailLayer, null, 2),
  };
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the Forge server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

async function requestText(path: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { credentials: 'same-origin' });
  } catch {
    throw new Error('Could not reach the Forge server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  if ((response.headers.get('content-type') ?? '').includes('application/json')) {
    return normalizeLogs(await response.json());
  }
  return response.text();
}

export async function listHostRequests(): Promise<HostRequest[]> {
  const data = await request<unknown>('/hostops');
  const source = record(data);
  const items = Array.isArray(data) ? data : list(source?.requests ?? source?.hostRequests ?? source?.items);
  return items.map(normalizeRequest).filter((item): item is HostRequest => item !== null);
}

export async function getHostRequest(id: string): Promise<HostRequest> {
  const data = await request<unknown>(`/hostops/${encodeURIComponent(id)}`);
  const source = record(data);
  const item = normalizeRequest(source?.request ?? source?.hostRequest ?? data);
  if (!item) throw new Error('The server returned an invalid host request.');
  return item;
}

export async function approveHostRequest(id: string): Promise<HostRequest> {
  const data = await request<unknown>(`/hostops/${encodeURIComponent(id)}/approve`, 'POST');
  const source = record(data);
  const item = normalizeRequest(source?.request ?? source?.hostRequest ?? data);
  if (!item) throw new Error('The server returned an invalid host request.');
  return item;
}

export async function rejectHostRequest(id: string, reason?: string): Promise<HostRequest> {
  const data = await request<unknown>(`/hostops/${encodeURIComponent(id)}/reject`, 'POST', { reason: reason ?? '' });
  const source = record(data);
  const item = normalizeRequest(source?.request ?? source?.hostRequest ?? data);
  if (!item) throw new Error('The server returned an invalid host request.');
  return item;
}

export async function getInventory(): Promise<HostInventory[]> {
  return normalizeInventory(await request<unknown>('/hostops/inventory'));
}

export async function getStatus(host: string, unit: string): Promise<HostStatus> {
  const query = new URLSearchParams({ host, unit });
  return normalizeStatus(await request<unknown>(`/hostops/status?${query}`), host, unit);
}

export async function getLogs(host: string, unit: string, lines?: number, since?: HostLogWindow): Promise<string> {
  const query = new URLSearchParams({ host, unit });
  if (lines !== undefined) query.set('lines', String(lines));
  if (since !== undefined) query.set('since', since);
  return requestText(`/hostops/logs?${query}`);
}
