import type { BrowserConfig } from './config.ts';

export const TARGETS = ['forge-dev', 'luce-dev', 'prod'] as const;
export type Target = (typeof TARGETS)[number];

export const READ_ONLY_TARGETS = ['prod'] as const;
export type ReadOnlyTarget = (typeof READ_ONLY_TARGETS)[number];

export const VIEWPORTS = ['desktop', 'mobile'] as const;
export type Viewport = (typeof VIEWPORTS)[number];

export const COLOR_SCHEMES = ['light', 'dark'] as const;
export type ColorScheme = (typeof COLOR_SCHEMES)[number];

export const BUTTONS = ['left', 'right', 'middle'] as const;
export type MouseButton = (typeof BUTTONS)[number];

export const FORMATS = ['png', 'jpeg'] as const;
export type ScreenshotFormat = (typeof FORMATS)[number];

const TARGET_SET = new Set<string>(TARGETS);
const READ_ONLY_TARGET_SET = new Set<string>(READ_ONLY_TARGETS);
const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const VIEWPORT_SET = new Set<string>(VIEWPORTS);
const COLOR_SCHEME_SET = new Set<string>(COLOR_SCHEMES);
const BUTTON_SET = new Set<string>(BUTTONS);
const FORMAT_SET = new Set<string>(FORMATS);
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_PATH = 512;
const MAX_SELECTOR = 1024;
const MAX_VALUE = 32 * 1024;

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

export function validateTarget(value: unknown): Target {
  if (typeof value !== 'string' || !TARGET_SET.has(value)) {
    return reject('invalid-target', 'target must be forge-dev, luce-dev, or prod.');
  }
  return value as Target;
}

export function isReadOnlyTarget(target: Target): boolean {
  return READ_ONLY_TARGET_SET.has(target);
}

export function isReadOnlyMethod(method: string): boolean {
  return READ_ONLY_METHODS.has(method.toUpperCase());
}

function checkPath(value: string): void {
  if (!value.startsWith('/')) reject('invalid-path', 'path must start with /.');
  if (value.length > MAX_PATH) reject('invalid-path', `path must be at most ${MAX_PATH} characters.`);
  if (value.includes('//')) reject('invalid-path', 'path must not contain //.');
  if (value.includes('..')) reject('invalid-path', 'path must not contain ..');
  if (value.includes('\\')) reject('invalid-path', 'path must not contain backslashes.');
  if (value.includes('#')) reject('invalid-path', 'path must not contain fragments.');
  if (/\p{Cc}/u.test(value)) reject('invalid-path', 'path must not contain control characters.');
}

export function validatePath(value: unknown): string {
  if (value === undefined || value === null || value === '') return '/';
  if (typeof value !== 'string') reject('invalid-path', 'path must be a string.');
  checkPath(value);
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return reject('invalid-path', 'path must contain valid URL encoding.');
  }
  if (decoded !== value) checkPath(decoded);
  return value;
}

export function targetBaseUrl(
  target: Target,
  config: Pick<BrowserConfig, 'forgeDevUrl' | 'luceDevUrl' | 'prodUrl'>,
): string {
  if (target === 'forge-dev') return config.forgeDevUrl;
  if (target === 'luce-dev') return config.luceDevUrl;
  return config.prodUrl;
}

export function buildTargetUrl(
  target: Target,
  path: string,
  config: Pick<BrowserConfig, 'forgeDevUrl' | 'luceDevUrl' | 'prodUrl'>,
): string {
  const base = targetBaseUrl(target, config);
  const url = new URL(path, base.endsWith('/') ? base : `${base}/`);
  const expected = new URL(base);
  if (url.origin !== expected.origin) {
    return reject('invalid-path', 'path must stay on the target origin.');
  }
  return url.toString();
}

export function allowedOrigins(
  target: Target,
  config: Pick<BrowserConfig, 'forgeDevUrl' | 'luceDevUrl' | 'prodUrl'>,
): Set<string> {
  return new Set([new URL(targetBaseUrl(target, config)).origin]);
}

export function isAllowedRequestUrl(
  raw: string,
  target: Target,
  config: Pick<BrowserConfig, 'forgeDevUrl' | 'luceDevUrl' | 'prodUrl'>,
): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return allowedOrigins(target, config).has(url.origin);
}

export function validateViewport(value: unknown): Viewport {
  if (typeof value !== 'string' || !VIEWPORT_SET.has(value)) {
    return reject('invalid-viewport', 'viewport must be desktop or mobile.');
  }
  return value as Viewport;
}

export function validateColorScheme(value: unknown): ColorScheme {
  if (typeof value !== 'string' || !COLOR_SCHEME_SET.has(value)) {
    return reject('invalid-color-scheme', 'colorScheme must be light or dark.');
  }
  return value as ColorScheme;
}

export function validateButton(value: unknown): MouseButton {
  if (typeof value !== 'string' || !BUTTON_SET.has(value)) {
    return reject('invalid-button', 'button must be left, right, or middle.');
  }
  return value as MouseButton;
}

export function validateFormat(value: unknown): ScreenshotFormat {
  if (typeof value !== 'string' || !FORMAT_SET.has(value)) {
    return reject('invalid-format', 'format must be png or jpeg.');
  }
  return value as ScreenshotFormat;
}

export function validateSessionId(value: unknown): string {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) {
    return reject('invalid-session-id', 'sessionId must be 1-128 safe characters.');
  }
  return value;
}

export function validateSelector(value: unknown): string {
  if (typeof value !== 'string') {
    return reject('invalid-selector', 'selector must be a string.');
  }
  if (value.length === 0 || value.length > MAX_SELECTOR) {
    return reject('invalid-selector', `selector must be 1-${MAX_SELECTOR} characters.`);
  }
  if (/\p{Cc}/u.test(value)) {
    return reject('invalid-selector', 'selector must not contain control characters.');
  }
  return value;
}

export function validateFillValue(value: unknown): string {
  if (typeof value !== 'string') {
    return reject('invalid-value', 'value must be a string.');
  }
  if (value.length > MAX_VALUE) {
    return reject('invalid-value', `value must be at most ${MAX_VALUE} characters.`);
  }
  return value;
}

export function validateBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    return reject(`invalid-${field.toLowerCase()}`, `${field} must be a boolean.`);
  }
  return value;
}
