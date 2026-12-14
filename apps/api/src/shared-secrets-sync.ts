import type { SecretsService, SharedSecretEntry } from './secrets.ts';
import { HttpError } from './validation.ts';

export interface SharedSecretsSyncResult {
  ok: boolean;
  synced: number;
  deleted: number;
  skipped: number;
  conflicts: string[];
}

export interface SharedSecretsSyncOptions {
  prodApiUrl?: string;
  token?: string;
  timeoutMs?: number;
  now?: () => number;
}

export interface SharedSecretsSync {
  sync(options?: { force?: boolean; actor?: 'dev-sync' | 'workspace' }): Promise<SharedSecretsSyncResult>;
}

const defaultProdApiUrl = 'http://127.0.0.1:3001';
const minIntervalMs = 30_000;

function loopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

export function validateProdApiUrl(value: string | undefined): string {
  const raw = value?.trim() || defaultProdApiUrl;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(503, 'PROD_API_URL must be a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(503, 'PROD_API_URL must use http or https.');
  }
  if (url.protocol === 'http:' && !loopbackHostname(url.hostname)) {
    throw new HttpError(503, 'PROD_API_URL must use https unless it targets loopback.');
  }
  if (url.username || url.password) {
    throw new HttpError(503, 'PROD_API_URL must not include credentials.');
  }
  return url.toString().replace(/\/+$/, '');
}

export function createSharedSecretsSync(secrets: SecretsService, options: SharedSecretsSyncOptions = {}): SharedSecretsSync {
  const token = options.token?.trim() ?? '';
  const timeoutMs = options.timeoutMs ?? 2000;
  const now = options.now ?? Date.now;
  let lastAttemptAt = 0;
  let inFlight: Promise<SharedSecretsSyncResult> | null = null;

  async function fetchShared(baseUrl: string): Promise<SharedSecretEntry[]> {
    if (!token) throw new HttpError(503, 'Shared secret sync is not configured. Set RELEASE_SERVICE_TOKEN.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/api/internal/secrets/shared`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          signal: controller.signal,
          redirect: 'error',
        });
      } catch {
        throw new HttpError(502, controller.signal.aborted
          ? 'Prod shared secret export timed out.'
          : 'Prod shared secret export is unavailable.');
      }
      if (!response.ok) throw new HttpError(502, `Prod shared secret export failed (${response.status}).`);
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new HttpError(502, controller.signal.aborted
          ? 'Prod shared secret export timed out.'
          : 'Prod shared secret export returned an invalid response.');
      }
      const environment = (payload as { environment?: unknown } | null)?.environment;
      if (!environment || typeof environment !== 'object' || typeof (environment as { id?: unknown }).id !== 'string') {
        throw new HttpError(502, 'Prod shared secret export did not include the Forge environment.');
      }
      const entries = (payload as { secrets?: unknown } | null)?.secrets;
      if (!Array.isArray(entries)) throw new HttpError(502, 'Prod shared secret export returned an invalid response.');
      return entries as SharedSecretEntry[];
    } finally {
      clearTimeout(timer);
    }
  }

  async function perform({ force = false, actor = 'dev-sync' }: { force?: boolean; actor?: 'dev-sync' | 'workspace' }): Promise<SharedSecretsSyncResult> {
    if (!token) throw new HttpError(503, 'Shared secret sync is not configured. Set RELEASE_SERVICE_TOKEN.');
    const current = now();
    if (!force && current - lastAttemptAt < minIntervalMs) {
      return { ok: true, synced: 0, deleted: 0, skipped: 0, conflicts: [] };
    }
    const baseUrl = validateProdApiUrl(options.prodApiUrl);
    lastAttemptAt = current;
    const entries = await fetchShared(baseUrl);
    const result = await secrets.applySharedSecrets(entries, { deleteMissing: true });
    await secrets.audit({
      actor,
      environmentId: result.environmentId,
      action: 'sync',
      keyCount: result.synced + result.deleted,
    });
    return {
      ok: true,
      synced: result.synced,
      deleted: result.deleted,
      skipped: result.skipped,
      conflicts: result.conflicts,
    };
  }

  return {
    sync(options = {}) {
      if (inFlight) return inFlight;
      const promise = perform(options);
      inFlight = promise;
      promise.then(() => { inFlight = null; }, () => { inFlight = null; });
      return promise;
    },
  };
}
