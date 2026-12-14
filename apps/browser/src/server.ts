import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BrowserConfig } from './config.ts';
import { errorBody, HttpError, json, readJson } from './http.ts';
import {
  AllowlistError,
  validateBoolean,
  validateButton,
  validateColorScheme,
  validateFillValue,
  validateFormat,
  validatePath,
  validateSelector,
  validateSessionId,
  validateTarget,
  validateViewport,
  type Target,
} from './allowlist.ts';
import {
  BrowserError,
  MAX_TEXT_CHARS,
  PlaywrightBrowserManager,
  READ_ONLY_ACTION_MESSAGE,
  type BrowserManager,
  type FillResult,
} from './browser.ts';

export interface BrowserServerDependencies {
  manager?: BrowserManager;
}

export interface BrowserServer {
  server: Server;
  manager: BrowserManager;
}

interface AuditMeta {
  sessionId?: string;
  target?: Target;
  path?: string;
  selector?: string | null;
  valueLength?: number;
}

interface AuditEntry extends AuditMeta {
  at: string;
  action: string;
  status: 'ok' | 'error';
  durationMs: number;
  pageUrl?: string;
  pageTitle?: string;
  screenshotBytes?: number;
  screenshotSha256?: string;
  error?: string;
}

const REDACTED = '[redacted]';

function scrubString(value: string, secret: string): string {
  return secret ? value.split(secret).join(REDACTED) : value;
}

function redactFillResult(result: FillResult, secret: string): FillResult {
  return {
    ...result,
    page: {
      url: scrubString(result.page.url, secret),
      title: scrubString(result.page.title, secret),
    },
  };
}

function redactFillError(error: unknown, secret: string): unknown {
  if (!secret) return error;
  if (error instanceof BrowserError) {
    return new BrowserError(error.code, error.status, scrubString(error.message, secret));
  }
  if (error instanceof Error) return new Error(scrubString(error.message, secret));
  return error;
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization ?? '';
  const match = /^Bearer (.+)$/i.exec(header);
  if (!match) return false;
  const provided = Buffer.from(match[1]!);
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function objectBody(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid-body', 'Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

export function createBrowserServer(
  config: BrowserConfig,
  dependencies: BrowserServerDependencies = {},
): BrowserServer {
  const manager = dependencies.manager ?? new PlaywrightBrowserManager(config);
  let auditQueue: Promise<void> = Promise.resolve();

  function auditTarget(sessionId: string): Target | undefined {
    return manager.sessions().find(session => session.id === sessionId)?.target;
  }

  function appendAudit(entry: AuditEntry): Promise<void> {
    auditQueue = auditQueue
      .then(async () => {
        await mkdir(dirname(config.auditFile), { recursive: true });
        await appendFile(config.auditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      })
      .catch(error => {
        console.error('browser audit write failed:', error);
      });
    return auditQueue;
  }

  async function audited<T>(
    action: string,
    meta: AuditMeta,
    work: () => Promise<T>,
    extract?: (result: T) => Partial<
      Pick<
        AuditEntry,
        'sessionId' | 'pageUrl' | 'pageTitle' | 'screenshotBytes' | 'screenshotSha256'
      >
    >,
  ): Promise<T> {
    const started = Date.now();
    try {
      const result = await work();
      const extra = extract ? extract(result) : {};
      await appendAudit({
        at: new Date().toISOString(),
        action,
        ...meta,
        ...extra,
        status: 'ok',
        durationMs: Date.now() - started,
      });
      return result;
    } catch (error) {
      await appendAudit({
        at: new Date().toISOString(),
        action,
        ...meta,
        status: 'error',
        durationMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = request.method ?? 'GET';

    if (path === '/healthz') {
      if (method !== 'GET') {
        json(response, 405, errorBody('method-not-allowed', 'Method not allowed.'));
        return;
      }
      let chrome = 'unavailable';
      try {
        chrome = (await manager.health()).chrome;
      } catch {
        chrome = 'unavailable';
      }
      const ok = typeof chrome === 'string' && chrome !== '' && chrome !== 'unavailable';
      json(response, ok ? 200 : 503, { ok, service: 'forge-browser', chrome });
      return;
    }

    if (!authorized(request, config.token)) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      json(response, 401, errorBody('unauthorized', 'Unauthorized.'));
      return;
    }

    try {
      if (path === '/open') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const target = validateTarget(body.target);
        const targetPath = validatePath(body.path);
        const viewport = validateViewport(body.viewport ?? 'desktop');
        const colorScheme = validateColorScheme(body.colorScheme ?? 'light');
        const session = await audited(
          'open',
          { target, path: targetPath },
          () => manager.open({ target, path: targetPath, viewport, colorScheme }),
          result => ({
            sessionId: result.id,
            pageUrl: result.url,
            pageTitle: result.title,
          }),
        );
        json(response, 200, { session });
        return;
      }

      if (path === '/screenshot') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const sessionId = validateSessionId(body.sessionId);
        const fullPage =
          body.fullPage === undefined ? false : validateBoolean(body.fullPage, 'fullPage');
        const format = validateFormat(body.format ?? 'png');
        const result = await audited(
          'screenshot',
          { sessionId, target: auditTarget(sessionId) },
          () => manager.screenshot(sessionId, { fullPage, format }),
          value => ({
            pageUrl: value.page.url,
            pageTitle: value.page.title,
            screenshotBytes: value.screenshot.bytes,
            screenshotSha256: value.screenshot.sha256,
          }),
        );
        json(response, 200, { screenshot: result.screenshot, page: result.page });
        return;
      }

      if (path === '/click') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const sessionId = validateSessionId(body.sessionId);
        const selector = validateSelector(body.selector);
        const button = validateButton(body.button ?? 'left');
        const result = await audited(
          'click',
          { sessionId, selector, target: auditTarget(sessionId) },
          () => {
            if (manager.isReadOnly(sessionId)) {
              throw new BrowserError('target-read-only', 403, READ_ONLY_ACTION_MESSAGE);
            }
            return manager.click(sessionId, selector, button);
          },
          value => ({ pageUrl: value.page.url, pageTitle: value.page.title }),
        );
        json(response, 200, result);
        return;
      }

      if (path === '/fill') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const sessionId = validateSessionId(body.sessionId);
        const selector = validateSelector(body.selector);
        const value = validateFillValue(body.value);
        const submit =
          body.submit === undefined ? false : validateBoolean(body.submit, 'submit');
        const result = await audited(
          'fill',
          { sessionId, selector, valueLength: value.length, target: auditTarget(sessionId) },
          async () => {
            try {
              if (manager.isReadOnly(sessionId)) {
                throw new BrowserError('target-read-only', 403, READ_ONLY_ACTION_MESSAGE);
              }
              return await manager.fill(sessionId, selector, value, submit);
            } catch (error) {
              throw redactFillError(error, value);
            }
          },
          action => ({
            pageUrl: scrubString(action.page.url, value),
            pageTitle: scrubString(action.page.title, value),
          }),
        );
        json(response, 200, redactFillResult(result, value));
        return;
      }

      if (path === '/text') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const sessionId = validateSessionId(body.sessionId);
        const selector =
          body.selector === undefined || body.selector === null
            ? null
            : validateSelector(body.selector);
        const result = await audited(
          'text',
          { sessionId, selector, target: auditTarget(sessionId) },
          () => manager.text(sessionId, selector),
          value => ({ pageUrl: value.page.url, pageTitle: value.page.title }),
        );
        json(response, 200, {
          ...result,
          text: result.text.length > MAX_TEXT_CHARS ? result.text.slice(0, MAX_TEXT_CHARS) : result.text,
        });
        return;
      }

      if (path === '/close') {
        if (method !== 'POST') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        const body = objectBody(await readJson(request));
        const sessionId = validateSessionId(body.sessionId);
        await audited(
          'close',
          { sessionId, target: auditTarget(sessionId) },
          () => manager.close(sessionId),
        );
        json(response, 200, { ok: true, sessionId });
        return;
      }

      if (path === '/sessions') {
        if (method !== 'GET') throw new HttpError(405, 'method-not-allowed', 'Method not allowed.');
        json(response, 200, { sessions: manager.sessions() });
        return;
      }

      throw new HttpError(404, 'not-found', 'Not found.');
    } catch (error) {
      if (error instanceof HttpError) {
        json(response, error.status, errorBody(error.code, error.message));
        return;
      }
      if (error instanceof AllowlistError) {
        json(response, 400, errorBody(error.code, error.message));
        return;
      }
      if (error instanceof BrowserError) {
        json(response, error.status, errorBody(error.code, error.message));
        return;
      }
      console.error(
        'browser request failed:',
        error instanceof Error ? error.message : String(error),
      );
      json(response, 500, errorBody('internal', 'Internal server error.'));
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  return { server, manager };
}
