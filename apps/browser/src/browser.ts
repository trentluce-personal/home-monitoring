import { createHash, randomUUID } from 'node:crypto';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
} from 'playwright-core';
import type { BrowserConfig } from './config.ts';
import {
  buildTargetUrl,
  isAllowedRequestUrl,
  isReadOnlyMethod,
  isReadOnlyTarget,
  type ColorScheme,
  type MouseButton,
  type ScreenshotFormat,
  type Target,
  type Viewport,
} from './allowlist.ts';

export interface SessionView {
  id: string;
  target: Target;
  path: string;
  url: string;
  title: string;
  viewport: Viewport;
  colorScheme: ColorScheme;
}

export interface SessionSummary extends SessionView {
  actions: number;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
}

export interface PageInfo {
  url: string;
  title: string;
}

export interface OpenInput {
  target: Target;
  path: string;
  viewport: Viewport;
  colorScheme: ColorScheme;
}

export interface ScreenshotOptions {
  fullPage: boolean;
  format: ScreenshotFormat;
}

export interface ScreenshotResult {
  screenshot: {
    mimeType: string;
    data: string;
    width: number;
    height: number;
    bytes: number;
    sha256: string;
  };
  page: PageInfo;
}

export interface ClickResult {
  sessionId: string;
  selector: string;
  action: 'click';
  page: PageInfo;
}

export interface FillResult {
  sessionId: string;
  selector: string;
  action: 'fill';
  valueLength: number;
  page: PageInfo;
}

export interface TextResult {
  sessionId: string;
  selector: string | null;
  text: string;
  page: PageInfo;
}

export interface BrowserManager {
  health(): Promise<{ chrome: string }>;
  open(input: OpenInput): Promise<SessionView>;
  screenshot(sessionId: string, options: ScreenshotOptions): Promise<ScreenshotResult>;
  click(sessionId: string, selector: string, button: MouseButton): Promise<ClickResult>;
  fill(sessionId: string, selector: string, value: string, submit: boolean): Promise<FillResult>;
  text(sessionId: string, selector: string | null): Promise<TextResult>;
  close(sessionId: string): Promise<void>;
  sessions(): SessionSummary[];
  isReadOnly(sessionId: string): boolean;
  shutdown(): Promise<void>;
}

export class BrowserError extends Error {
  code: string;
  status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const READ_ONLY_ACTION_MESSAGE =
  'Target is read-only; click and fill are not allowed.';

export function assertWritable(target: Target): void {
  if (isReadOnlyTarget(target)) {
    throw new BrowserError('target-read-only', 403, READ_ONLY_ACTION_MESSAGE);
  }
}

export function shouldBlockRequest(
  target: Target,
  method: string,
  url: string,
  config: Pick<BrowserConfig, 'forgeDevUrl' | 'luceDevUrl' | 'prodUrl'>,
): boolean {
  if (!isAllowedRequestUrl(url, target, config)) return true;
  if (isReadOnlyTarget(target) && !isReadOnlyMethod(method)) return true;
  return false;
}

export interface SessionLimits {
  maxSessions: number;
  idleMs: number;
  maxMs: number;
  maxActions: number;
}

export interface SessionMeta {
  id: string;
  target: Target;
  path: string;
  url: string;
  title: string;
  viewport: Viewport;
  colorScheme: ColorScheme;
  createdAt: number;
  lastUsedAt: number;
  actions: number;
}

export interface SessionEntry<T> {
  meta: SessionMeta;
  handle: T;
}

export class SessionStore<T> {
  private readonly entries = new Map<string, SessionEntry<T>>();
  private readonly limits: SessionLimits;
  private readonly now: () => number;

  constructor(limits: SessionLimits, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  create(
    meta: Omit<SessionMeta, 'createdAt' | 'lastUsedAt' | 'actions'>,
    handle: T,
  ): SessionEntry<T> {
    if (this.entries.size >= this.limits.maxSessions) {
      throw new BrowserError(
        'too-many-sessions',
        429,
        `At most ${this.limits.maxSessions} browser sessions are allowed.`,
      );
    }
    const now = this.now();
    const entry: SessionEntry<T> = {
      meta: { ...meta, createdAt: now, lastUsedAt: now, actions: 0 },
      handle,
    };
    this.entries.set(meta.id, entry);
    return entry;
  }

  get(id: string): SessionEntry<T> {
    const entry = this.entries.get(id);
    if (!entry) throw new BrowserError('session-not-found', 404, 'Session not found.');
    if (this.isExpired(entry.meta, this.now())) {
      throw new BrowserError('session-expired', 410, 'Session expired.');
    }
    return entry;
  }

  beginAction(id: string): SessionEntry<T> {
    const entry = this.get(id);
    if (entry.meta.actions >= this.limits.maxActions) {
      throw new BrowserError(
        'session-action-limit',
        429,
        `Session action limit of ${this.limits.maxActions} reached.`,
      );
    }
    entry.meta.actions += 1;
    entry.meta.lastUsedAt = this.now();
    return entry;
  }

  touch(id: string, info?: { url?: string; title?: string }): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.meta.lastUsedAt = this.now();
    if (info?.url !== undefined) entry.meta.url = info.url;
    if (info?.title !== undefined) entry.meta.title = info.title;
  }

  remove(id: string): SessionEntry<T> | undefined {
    const entry = this.entries.get(id);
    if (entry) this.entries.delete(id);
    return entry;
  }

  list(): SessionMeta[] {
    const now = this.now();
    return [...this.entries.values()]
      .filter(entry => !this.isExpired(entry.meta, now))
      .map(entry => ({ ...entry.meta }));
  }

  count(): number {
    return this.entries.size;
  }

  expire(now = this.now()): SessionEntry<T>[] {
    const expired: SessionEntry<T>[] = [];
    for (const [id, entry] of this.entries) {
      if (this.isExpired(entry.meta, now)) {
        expired.push(entry);
        this.entries.delete(id);
      }
    }
    return expired;
  }

  drain(): SessionEntry<T>[] {
    const entries = [...this.entries.values()];
    this.entries.clear();
    return entries;
  }

  private isExpired(meta: SessionMeta, now: number): boolean {
    return (
      now - meta.lastUsedAt >= this.limits.idleMs ||
      now - meta.createdAt >= this.limits.maxMs
    );
  }
}

interface SessionHandle {
  context: BrowserContext;
  page: Page;
}

const VIEWPORT_SIZES: Record<Viewport, { width: number; height: number }> = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};

export const MAX_TEXT_CHARS = 100_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '0:0:0:0:0:0:0:1' ||
    /^127\./.test(normalized)
  );
}

function sessionView(meta: SessionMeta): SessionView {
  return {
    id: meta.id,
    target: meta.target,
    path: meta.path,
    url: meta.url,
    title: meta.title,
    viewport: meta.viewport,
    colorScheme: meta.colorScheme,
  };
}

function sessionSummary(meta: SessionMeta, limits: SessionLimits): SessionSummary {
  return {
    ...sessionView(meta),
    actions: meta.actions,
    createdAt: new Date(meta.createdAt).toISOString(),
    lastUsedAt: new Date(meta.lastUsedAt).toISOString(),
    expiresAt: new Date(
      Math.min(meta.lastUsedAt + limits.idleMs, meta.createdAt + limits.maxMs),
    ).toISOString(),
  };
}

export function imageDimensions(buffer: Buffer): { width: number; height: number } {
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      let marker = buffer[offset + 1]!;
      while (marker === 0xff) {
        offset += 1;
        marker = buffer[offset + 1]!;
      }
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2;
        continue;
      }
      if (offset + 3 >= buffer.length) break;
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) break;
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      }
      offset += 2 + length;
    }
  }
  return { width: 0, height: 0 };
}

export class PlaywrightBrowserManager implements BrowserManager {
  private readonly config: BrowserConfig;
  private readonly limits: SessionLimits;
  private readonly store: SessionStore<SessionHandle>;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly timer: NodeJS.Timeout;
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private browserClosing: Promise<void> | null = null;
  private openGate: Promise<void> = Promise.resolve();
  private openInProgress = false;

  constructor(config: BrowserConfig, now: () => number = Date.now) {
    this.config = config;
    this.limits = {
      maxSessions: config.maxSessions,
      idleMs: config.sessionIdleMs,
      maxMs: config.sessionMaxMs,
      maxActions: config.maxActions,
    };
    this.store = new SessionStore(this.limits, now);
    const interval = Math.max(
      1_000,
      Math.min(5_000, Math.min(config.sessionIdleMs, config.sessionMaxMs) / 2),
    );
    this.timer = setInterval(() => {
      void this.expireSessions().catch(error => {
        console.error('browser session expiry failed:', errorMessage(error));
      });
    }, interval);
    this.timer.unref();
  }

  async health(): Promise<{ chrome: string }> {
    try {
      const browser = await this.ensureBrowser();
      return { chrome: browser.version() };
    } catch {
      return { chrome: 'unavailable' };
    }
  }

  async open(input: OpenInput): Promise<SessionView> {
    return this.serializedOpen(async () => {
      this.openInProgress = true;
      try {
        await this.expireSessions();
        if (this.store.count() >= this.limits.maxSessions) {
          throw new BrowserError(
            'too-many-sessions',
            429,
            `At most ${this.limits.maxSessions} browser sessions are allowed.`,
          );
        }
        const browser = await this.ensureBrowser();
        const id = randomUUID();
        const url = buildTargetUrl(input.target, input.path, this.config);
        const size = VIEWPORT_SIZES[input.viewport];
        const context = await browser.newContext({
          viewport: size,
          colorScheme: input.colorScheme,
          acceptDownloads: false,
          serviceWorkers: 'block',
          isMobile: input.viewport === 'mobile',
          hasTouch: input.viewport === 'mobile',
          deviceScaleFactor: input.viewport === 'mobile' ? 2 : 1,
        });
        let page: Page | null = null;
        try {
          await context.route('**/*', route => this.routeRequest(route, input.target));
          page = await context.newPage();
          const createdPage = page;
          page.setDefaultTimeout(this.config.actionTimeoutMs);
          page.setDefaultNavigationTimeout(this.config.navTimeoutMs);
          page.on('dialog', dialog => {
            void dialog.dismiss().catch(() => {});
          });
          page.on('download', download => {
            void download.cancel().catch(() => {});
          });
          context.on('page', extra => {
            if (extra !== createdPage) void extra.close().catch(() => {});
          });
          await page.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: this.config.navTimeoutMs,
          });
          const info = await this.pageInfo(page);
          const entry = this.store.create(
            {
              id,
              target: input.target,
              path: input.path,
              url: info.url,
              title: info.title,
              viewport: input.viewport,
              colorScheme: input.colorScheme,
            },
            { context, page },
          );
          return sessionView(entry.meta);
        } catch (error) {
          if (page) await page.close().catch(() => {});
          await context.close().catch(() => {});
          if (error instanceof BrowserError) throw error;
          throw new BrowserError('navigation-failed', 502, errorMessage(error));
        }
      } finally {
        this.openInProgress = false;
      }
    });
  }

  async screenshot(
    sessionId: string,
    options: ScreenshotOptions,
  ): Promise<ScreenshotResult> {
    return this.withSession(sessionId, async entry => {
      const buffer = await entry.handle.page.screenshot({
        fullPage: options.fullPage,
        type: options.format,
        timeout: this.config.actionTimeoutMs,
      });
      if (buffer.length > this.config.screenshotMaxBytes) {
        throw new BrowserError(
          'screenshot-too-large',
          413,
          `Screenshot exceeds ${this.config.screenshotMaxBytes} bytes.`,
        );
      }
      const dimensions = imageDimensions(buffer);
      const page = await this.pageInfo(entry.handle.page);
      this.store.touch(sessionId, page);
      return {
        screenshot: {
          mimeType: options.format === 'jpeg' ? 'image/jpeg' : 'image/png',
          data: buffer.toString('base64'),
          width: dimensions.width,
          height: dimensions.height,
          bytes: buffer.length,
          sha256: createHash('sha256').update(buffer).digest('hex'),
        },
        page,
      };
    });
  }

  async click(
    sessionId: string,
    selector: string,
    button: MouseButton,
  ): Promise<ClickResult> {
    return this.withSession(sessionId, async entry => {
      assertWritable(entry.meta.target);
      await entry.handle.page.click(selector, {
        button,
        timeout: this.config.actionTimeoutMs,
      });
      const page = await this.pageInfo(entry.handle.page);
      this.store.touch(sessionId, page);
      return { sessionId, selector, action: 'click', page };
    });
  }

  async fill(
    sessionId: string,
    selector: string,
    value: string,
    submit: boolean,
  ): Promise<FillResult> {
    return this.withSession(sessionId, async entry => {
      assertWritable(entry.meta.target);
      await entry.handle.page.fill(selector, value, {
        timeout: this.config.actionTimeoutMs,
      });
      if (submit) {
        await entry.handle.page.press(selector, 'Enter', {
          timeout: this.config.actionTimeoutMs,
        });
      }
      const page = await this.pageInfo(entry.handle.page);
      this.store.touch(sessionId, page);
      return {
        sessionId,
        selector,
        action: 'fill',
        valueLength: value.length,
        page,
      };
    });
  }

  async text(sessionId: string, selector: string | null): Promise<TextResult> {
    return this.withSession(sessionId, async entry => {
      const raw =
        selector === null
          ? await entry.handle.page.innerText('body', {
              timeout: this.config.actionTimeoutMs,
            })
          : ((await entry.handle.page.textContent(selector, {
              timeout: this.config.actionTimeoutMs,
            })) ?? '');
      const text = raw.length > MAX_TEXT_CHARS ? raw.slice(0, MAX_TEXT_CHARS) : raw;
      const page = await this.pageInfo(entry.handle.page);
      this.store.touch(sessionId, page);
      return { sessionId, selector, text, page };
    });
  }

  async close(sessionId: string): Promise<void> {
    await this.enqueue(sessionId, async () => {
      const entry = this.store.remove(sessionId);
      if (!entry) throw new BrowserError('session-not-found', 404, 'Session not found.');
      await this.closeHandle(entry.handle);
      await this.closeBrowserIfIdle();
    });
  }

  sessions(): SessionSummary[] {
    return this.store.list().map(meta => sessionSummary(meta, this.limits));
  }

  isReadOnly(sessionId: string): boolean {
    const meta = this.store.list().find(candidate => candidate.id === sessionId);
    return meta ? isReadOnlyTarget(meta.target) : false;
  }

  async shutdown(): Promise<void> {
    clearInterval(this.timer);
    for (const entry of this.store.drain()) {
      await this.closeHandle(entry.handle);
    }
    if (this.browserClosing) await this.browserClosing.catch(() => {});
    const browser = this.browser;
    this.browser = null;
    if (browser) await browser.close().catch(() => {});
  }

  private async serializedOpen<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.openGate;
    let release!: () => void;
    this.openGate = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  private async enqueue<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const queued = previous.then(() => gate);
    this.queues.set(sessionId, queued);
    await previous.catch(() => {});
    try {
      return await work();
    } finally {
      release();
      if (this.queues.get(sessionId) === queued) this.queues.delete(sessionId);
    }
  }

  private async withSession<T>(
    sessionId: string,
    work: (entry: SessionEntry<SessionHandle>) => Promise<T>,
  ): Promise<T> {
    return this.enqueue(sessionId, async () => {
      const entry = this.store.beginAction(sessionId);
      return work(entry);
    });
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browserClosing) await this.browserClosing.catch(() => {});
    if (this.browser) return this.browser;
    if (!this.launching) {
      this.launching = chromium
        .launch({
          channel: this.config.chromeChannel,
          headless: true,
          args: this.launchArgs(),
        })
        .then(browser => {
          this.browser = browser;
          browser.on('disconnected', () => {
            this.browser = null;
          });
          return browser;
        })
        .catch(error => {
          throw new BrowserError(
            'chrome-launch-failed',
            503,
            `Unable to launch Chrome: ${errorMessage(error)}`,
          );
        })
        .finally(() => {
          this.launching = null;
        });
    }
    return this.launching;
  }

  private launchArgs(): string[] {
    const mappings: string[] = [];
    const luceHost = new URL(this.config.luceDevUrl).hostname;
    if (luceHost && luceHost !== 'localhost' && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(luceHost)) {
      mappings.push(`MAP ${luceHost} 127.0.0.1`);
    }
    const prodHost = new URL(this.config.prodUrl).hostname;
    if (prodHost && !isLoopbackHost(prodHost)) {
      mappings.push(`MAP ${prodHost} 127.0.0.1`);
    }
    return mappings.length > 0 ? [`--host-resolver-rules=${mappings.join(',')}`] : [];
  }

  private async routeRequest(route: Route, target: Target): Promise<void> {
    try {
      const request = route.request();
      if (shouldBlockRequest(target, request.method(), request.url(), this.config)) {
        await route.abort('blockedbyclient');
        return;
      }
      await route.continue();
    } catch {
      // A request can be cancelled before interception completes.
    }
  }

  private async pageInfo(page: Page): Promise<PageInfo> {
    const url = page.url();
    let title = '';
    try {
      title = await page.title();
    } catch {
      title = '';
    }
    return { url, title };
  }

  private async closeHandle(handle: SessionHandle): Promise<void> {
    await handle.page.close().catch(() => {});
    await handle.context.close().catch(() => {});
  }

  private async expireSessions(): Promise<void> {
    for (const entry of this.store.expire()) {
      await this.closeHandle(entry.handle);
    }
    await this.closeBrowserIfIdle();
  }

  private async closeBrowserIfIdle(): Promise<void> {
    if (this.openInProgress || this.store.count() > 0) return;
    const browser = this.browser;
    if (!browser) return;
    this.browser = null;
    const closing = browser
      .close()
      .catch(() => {})
      .finally(() => {
        if (this.browserClosing === closing) this.browserClosing = null;
      });
    this.browserClosing = closing;
    await closing;
  }
}
