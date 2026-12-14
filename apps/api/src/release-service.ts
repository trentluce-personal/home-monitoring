import { HttpError } from './validation.ts';

export const defaultReleaseServiceUrl = 'http://127.0.0.1:3005';

// A cold build runs npm ci, the full build, test:ui, and a docker build; keep
// that request alive long enough to finish. Other operations are quicker but
// still allowed to run for ten minutes.
const buildTimeoutMs = 30 * 60 * 1000;
const operationTimeoutMs = 10 * 60 * 1000;
const statusTimeoutMs = 30 * 1000;

export interface ReleaseServiceClientOptions {
  baseUrl?: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class ReleaseServiceClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number | undefined;

  constructor(options: ReleaseServiceClientOptions = {}) {
    this.baseUrl = (options.baseUrl?.trim() || defaultReleaseServiceUrl).replace(/\/+$/, '');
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
    if (!this.token) throw new HttpError(503, 'The release service is not configured.');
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
        throw new HttpError(502, 'The release service is unavailable.');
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
        if (typeof parsed === 'string') message = parsed;
        else if (parsed && typeof parsed === 'object') {
          const error = (parsed as { error?: unknown }).error;
          if (typeof error === 'string') message = error;
        }
        throw new HttpError(502, `The release service returned ${response.status}${message ? `: ${message.slice(0, 200)}` : ''}.`);
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  status(): Promise<unknown> {
    return this.call('/status', 'GET');
  }

  artifact(id: string): Promise<unknown> {
    return this.call(`/artifacts/${encodeURIComponent(id)}`, 'GET');
  }

  result(requestId: string): Promise<unknown> {
    return this.call(`/results/${encodeURIComponent(requestId)}`, 'GET', undefined, undefined, true);
  }

  build(revision: string, requestId?: string): Promise<unknown> {
    return this.call('/build', 'POST', { revision, ...(requestId ? { requestId } : {}) }, this.timeoutMs ?? buildTimeoutMs);
  }

  deployDev(id: string, requestId?: string): Promise<unknown> {
    return this.call('/deploy-dev', 'POST', { artifactId: id, ...(requestId ? { requestId } : {}) });
  }

  promote(id: string, approvalId: string, requestId?: string): Promise<unknown> {
    return this.call('/promote', 'POST', { artifactId: id, approvalId, ...(requestId ? { requestId } : {}) });
  }

  rollback(backup: string, approvalId: string, requestId?: string): Promise<unknown> {
    return this.call('/rollback', 'POST', { backup, approvalId, ...(requestId ? { requestId } : {}) });
  }

  devStatus(): Promise<unknown> {
    return this.call('/dev-status', 'GET', undefined, this.timeoutMs ?? statusTimeoutMs);
  }

  devUp(approvalId: string, requestId?: string): Promise<unknown> {
    return this.call('/dev-up', 'POST', { approvalId, ...(requestId ? { requestId } : {}) });
  }

  devDown(approvalId: string, requestId?: string): Promise<unknown> {
    return this.call('/dev-down', 'POST', { approvalId, ...(requestId ? { requestId } : {}) });
  }

  devRefresh(approvalId: string, requestId?: string): Promise<unknown> {
    return this.call('/dev-refresh', 'POST', { approvalId, ...(requestId ? { requestId } : {}) });
  }
}
