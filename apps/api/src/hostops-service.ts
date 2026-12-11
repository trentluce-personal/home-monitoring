import { HttpError } from './validation.ts';

export const defaultHostopsServiceUrl = 'http://127.0.0.1:3007';

const operationTimeoutMs = 60_000;

export interface HostopsServiceClientOptions {
  baseUrl?: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class HostopsServiceClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number | undefined;

  constructor(options: HostopsServiceClientOptions = {}) {
    this.baseUrl = (options.baseUrl?.trim() || defaultHostopsServiceUrl).replace(/\/+$/, '');
    this.token = (options.token ?? '').trim();
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs;
  }

  private async call(
    path: string,
    method: 'GET' | 'POST',
    payload?: unknown,
    timeoutMs = this.timeoutMs ?? operationTimeoutMs,
    allowNotFound = false,
  ): Promise<unknown> {
    if (!this.token) throw new HttpError(503, 'The host operations service is not configured.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${this.token}`,
            ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: payload === undefined ? undefined : JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch {
        throw new HttpError(502, 'The host operations service is unavailable.');
      }
      const raw = await response.text();
      let parsed: unknown = null;
      if (raw) {
        try { parsed = JSON.parse(raw); }
        catch { parsed = raw; }
      }
      if (!response.ok) {
        if (allowNotFound && response.status === 404) return null;
        let message = '';
        if (typeof parsed === 'string') {
          message = parsed;
        } else if (parsed && typeof parsed === 'object') {
          const error = (parsed as { error?: unknown }).error;
          if (typeof error === 'string') {
            message = error;
          } else if (error && typeof error === 'object') {
            const detail = error as { code?: unknown; message?: unknown };
            const code = typeof detail.code === 'string' ? detail.code.trim() : '';
            const text = typeof detail.message === 'string' ? detail.message.trim() : '';
            message = text ? (code ? `${code}: ${text}` : text) : code;
          }
        }
        const safe = message.replace(
          /(token|secret|password|passwd|authorization|api[-_]?key|credential)\s*[:=]\s*\S+/gi,
          '$1=[redacted]',
        ).slice(0, 200);
        const status = [400, 403, 404, 409].includes(response.status) ? response.status : 502;
        throw new HttpError(status, `The host operations service returned ${response.status}${safe ? `: ${safe}` : ''}.`);
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  inventory(): Promise<unknown> {
    return this.call('/inventory', 'GET');
  }

  status(host: string, unit: string): Promise<unknown> {
    const query = new URLSearchParams({ host, unit });
    return this.call(`/status?${query}`, 'GET');
  }

  logs(host: string, unit: string, lines?: number, since?: string): Promise<unknown> {
    const query = new URLSearchParams({ host, unit });
    if (lines !== undefined) query.set('lines', String(lines));
    if (since !== undefined) query.set('since', since);
    return this.call(`/logs?${query}`, 'GET');
  }

  restart(host: string, unit: string, requestId: string, approvalId: string): Promise<unknown> {
    return this.call('/restart', 'POST', { host, unit, requestId, approvalId });
  }

  result(id: string): Promise<unknown> {
    return this.call(`/results/${encodeURIComponent(id)}`, 'GET', undefined, undefined, true);
  }
}
