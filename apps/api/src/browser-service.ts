import { HttpError, object, text } from './validation.ts';

export const defaultBrowserServiceUrl = 'http://127.0.0.1:3008';

const operationTimeoutMs = 30_000;
const maxPath = 512;
const maxSelector = 1024;
const maxValue = 32 * 1024;
const sessionPattern = /^[A-Za-z0-9._:-]{1,128}$/;

export const browserTargets = ['forge-dev', 'luce-dev'] as const;
export const browserProdTargets = ['prod'] as const;
export const browserViewports = ['desktop', 'mobile'] as const;
export const browserColorSchemes = ['light', 'dark'] as const;
export const browserButtons = ['left', 'right', 'middle'] as const;
export const browserFormats = ['png', 'jpeg'] as const;

export type BrowserTarget = typeof browserTargets[number];
export type BrowserProdTarget = typeof browserProdTargets[number];
export type BrowserAnyTarget = BrowserTarget | BrowserProdTarget;
export type BrowserViewport = typeof browserViewports[number];
export type BrowserColorScheme = typeof browserColorSchemes[number];
export type BrowserButton = typeof browserButtons[number];
export type BrowserScreenshotFormat = typeof browserFormats[number];

export interface BrowserServiceClientOptions {
  baseUrl?: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface BrowserOpenInput {
  target: BrowserAnyTarget;
  path?: string;
  viewport?: BrowserViewport;
  colorScheme?: BrowserColorScheme;
}

export interface BrowserScreenshotInput {
  sessionId: string;
  fullPage?: boolean;
  format?: BrowserScreenshotFormat;
}

export interface BrowserClickInput {
  sessionId: string;
  selector: string;
  button?: BrowserButton;
}

export interface BrowserFillInput {
  sessionId: string;
  selector: string;
  value: string;
  submit?: boolean;
}

export interface BrowserTextInput {
  sessionId: string;
  selector?: string;
}

export interface BrowserCloseInput {
  sessionId: string;
}

function inputObject(value: unknown, fields: string[]): Record<string, unknown> {
  return object(value === undefined || value === null ? {} : value, fields);
}

function choice<const T extends string>(value: unknown, values: readonly T[], field: string): T {
  if (typeof value !== 'string' || !values.includes(value as T)) {
    throw new HttpError(400, `Invalid ${field}.`);
  }
  return value as T;
}

function optionalChoice<const T extends string>(value: unknown, values: readonly T[], field: string): T | undefined {
  if (value === undefined || value === null) return undefined;
  return choice(value, values, field);
}

function sessionIdInput(value: unknown): string {
  if (typeof value !== 'string' || !sessionPattern.test(value)) {
    throw new HttpError(400, 'Session ID must be 1-128 safe characters.');
  }
  return value;
}

function selectorInput(value: unknown): string {
  const selector = text(value, 'Selector', maxSelector);
  if (/[\u0000-\u001f\u007f]/.test(selector)) {
    throw new HttpError(400, 'Selector must not contain control characters.');
  }
  return selector;
}

function optionalSelectorInput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return selectorInput(value);
}

function optionalPathInput(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'Path must be a string.');
  if (!value.startsWith('/') || value.length > maxPath) {
    throw new HttpError(400, `Path must start with / and be at most ${maxPath} characters.`);
  }
  if (value.includes('//') || value.includes('..') || value.includes('\\') || value.includes('#') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new HttpError(400, 'Path contains an unsafe segment.');
  }
  return value;
}

function optionalBooleanInput(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new HttpError(400, `${field} must be a boolean.`);
  return value;
}

export function browserOpenInput(value: unknown): BrowserOpenInput {
  const body = inputObject(value, ['target', 'path', 'viewport', 'colorScheme']);
  const target = choice(body.target, browserTargets, 'target');
  const path = optionalPathInput(body.path);
  const viewport = optionalChoice(body.viewport, browserViewports, 'viewport');
  const colorScheme = optionalChoice(body.colorScheme, browserColorSchemes, 'colorScheme');
  return {
    target,
    ...(path !== undefined ? { path } : {}),
    ...(viewport !== undefined ? { viewport } : {}),
    ...(colorScheme !== undefined ? { colorScheme } : {}),
  };
}

export function browserProdOpenInput(value: unknown): BrowserOpenInput {
  const body = inputObject(value, ['target', 'path', 'viewport', 'colorScheme']);
  const target = body.target === undefined || body.target === null
    ? 'prod'
    : choice(body.target, browserProdTargets, 'target');
  const path = optionalPathInput(body.path);
  const viewport = optionalChoice(body.viewport, browserViewports, 'viewport');
  const colorScheme = optionalChoice(body.colorScheme, browserColorSchemes, 'colorScheme');
  return {
    target,
    ...(path !== undefined ? { path } : {}),
    ...(viewport !== undefined ? { viewport } : {}),
    ...(colorScheme !== undefined ? { colorScheme } : {}),
  };
}

export function browserScreenshotInput(value: unknown): BrowserScreenshotInput {
  const body = inputObject(value, ['sessionId', 'fullPage', 'format']);
  const fullPage = optionalBooleanInput(body.fullPage, 'Full page');
  const format = optionalChoice(body.format, browserFormats, 'format');
  return {
    sessionId: sessionIdInput(body.sessionId),
    ...(fullPage !== undefined ? { fullPage } : {}),
    ...(format !== undefined ? { format } : {}),
  };
}

export function browserClickInput(value: unknown): BrowserClickInput {
  const body = inputObject(value, ['sessionId', 'selector', 'button']);
  const button = optionalChoice(body.button, browserButtons, 'button');
  return {
    sessionId: sessionIdInput(body.sessionId),
    selector: selectorInput(body.selector),
    ...(button !== undefined ? { button } : {}),
  };
}

export function browserFillInput(value: unknown): BrowserFillInput {
  const body = inputObject(value, ['sessionId', 'selector', 'value', 'submit']);
  const submit = optionalBooleanInput(body.submit, 'Submit');
  return {
    sessionId: sessionIdInput(body.sessionId),
    selector: selectorInput(body.selector),
    value: text(body.value, 'Value', maxValue, true),
    ...(submit !== undefined ? { submit } : {}),
  };
}

export function browserTextInput(value: unknown): BrowserTextInput {
  const body = inputObject(value, ['sessionId', 'selector']);
  const selector = optionalSelectorInput(body.selector);
  return {
    sessionId: sessionIdInput(body.sessionId),
    ...(selector !== undefined ? { selector } : {}),
  };
}

export function browserCloseInput(value: unknown): BrowserCloseInput {
  const body = inputObject(value, ['sessionId']);
  return { sessionId: sessionIdInput(body.sessionId) };
}

function scrubFillValue(value: unknown, secret: string): unknown {
  if (Array.isArray(value)) return value.map(item => scrubFillValue(item, secret));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'value' || key === 'fillValue') continue;
      result[key] = scrubFillValue(item, secret);
    }
    return result;
  }
  if (typeof value === 'string' && secret && value.includes(secret)) {
    return value.split(secret).join('[redacted]');
  }
  return value;
}

export function redactFillResult(value: unknown, secret: string): unknown {
  return scrubFillValue(value, secret);
}

export class BrowserServiceClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number | undefined;

  constructor(options: BrowserServiceClientOptions = {}) {
    this.baseUrl = (options.baseUrl?.trim() || defaultBrowserServiceUrl).replace(/\/+$/, '');
    this.token = (options.token ?? '').trim();
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs;
  }

  private async call(
    path: string,
    method: 'GET' | 'POST',
    payload?: unknown,
    timeoutMs = this.timeoutMs ?? operationTimeoutMs,
  ): Promise<unknown> {
    if (!this.token) throw new HttpError(503, 'The browser service is not configured.');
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
        throw new HttpError(502, 'The browser service is unavailable.');
      }
      const raw = await response.text();
      let parsed: unknown = null;
      if (raw) {
        try { parsed = JSON.parse(raw); }
        catch { parsed = raw; }
      }
      if (!response.ok) {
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
            const detailMessage = typeof detail.message === 'string' ? detail.message.trim() : '';
            message = detailMessage ? (code ? `${code}: ${detailMessage}` : detailMessage) : code;
          }
        }
        const safe = message.replace(
          /(token|secret|password|passwd|authorization|api[-_]?key|credential)\s*[:=]\s*\S+/gi,
          '$1=[redacted]',
        ).slice(0, 200);
        const status = [400, 403, 404, 409, 410, 429].includes(response.status) ? response.status : 502;
        throw new HttpError(status, `The browser service returned ${response.status}${safe ? `: ${safe}` : ''}.`);
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  open(input: BrowserOpenInput): Promise<unknown> {
    return this.call('/open', 'POST', input);
  }

  screenshot(input: BrowserScreenshotInput): Promise<unknown> {
    return this.call('/screenshot', 'POST', input);
  }

  click(input: BrowserClickInput): Promise<unknown> {
    return this.call('/click', 'POST', input);
  }

  fill(input: BrowserFillInput): Promise<unknown> {
    return this.call('/fill', 'POST', input);
  }

  text(input: BrowserTextInput): Promise<unknown> {
    return this.call('/text', 'POST', input);
  }

  close(input: BrowserCloseInput): Promise<unknown> {
    return this.call('/close', 'POST', input);
  }

  sessions(): Promise<unknown> {
    return this.call('/sessions', 'GET');
  }
}
