import type { Neo4jProbe } from './attribution.ts';
import { parseStatusResponse, unreachableStatus, type StatusProbe } from './status.ts';

export interface ProbeOptions {
  timeoutMs: number;
  headers?: Record<string, string>;
  host?: string | null;
  fetchImpl?: typeof fetch;
}

async function get(url: string, options: ProbeOptions, headers: Record<string, string>): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    return await (options.fetchImpl ?? fetch)(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
      redirect: 'manual',
    });
  } finally {
    clearTimeout(timer);
  }
}

function failureReason(error: unknown): string {
  return (error as Error).name === 'AbortError' ? 'timeout' : 'unreachable';
}

export async function probeStatus(url: string, options: ProbeOptions): Promise<StatusProbe> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Cache-Control': 'no-cache',
    ...(options.headers ?? {}),
  };
  if (options.host) headers.Host = options.host;
  let response: Response;
  try {
    response = await get(url, options, headers);
  } catch (error) {
    return unreachableStatus(failureReason(error));
  }
  let raw = '';
  try {
    raw = await response.text();
  } catch {
    return unreachableStatus('unreadable-response');
  }
  return parseStatusResponse(response.status, raw);
}

export async function probeNeo4j(url: string, options: ProbeOptions): Promise<Neo4jProbe> {
  let response: Response;
  try {
    response = await get(url, options, { Accept: 'application/json' });
  } catch (error) {
    return { healthy: false, detail: failureReason(error) };
  }
  if (response.status !== 200) {
    return { healthy: false, detail: `http-${response.status}` };
  }
  try {
    const body: unknown = await response.json();
    if (body !== null && typeof body === 'object') return { healthy: true, detail: 'http-200' };
    return { healthy: false, detail: 'unexpected-body' };
  } catch {
    return { healthy: false, detail: 'invalid-json' };
  }
}
