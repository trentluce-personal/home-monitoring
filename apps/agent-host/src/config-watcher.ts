import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from './http.ts';
import type { WorkspaceService, WorkspaceView } from './workspaces.ts';

export interface ConfigWatcherOptions {
  globalConfigRoot: string;
  service: WorkspaceService;
  pollIntervalMs?: number;
  retryDelayMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

interface PendingWorkspace {
  version: string;
  nextAttemptAt: number;
}

interface RestartEvent {
  event: 'publish' | 'rollback';
  version: string;
}

type IdleState = 'idle' | 'busy' | 'question' | 'unavailable';

function isRestartEvent(value: unknown): value is RestartEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  if (event.event !== 'publish' && event.event !== 'rollback') return false;
  return event.restartRequired === true;
}

function eventVersion(event: RestartEvent): string {
  const raw = (event as unknown as Record<string, unknown>).version;
  return typeof raw === 'string' ? raw : '';
}

function allSessionsIdle(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const entries = Array.isArray(payload) ? payload : Object.values(payload as Record<string, unknown>);
  for (const entry of entries) {
    const type = entry && typeof entry === 'object' ? (entry as { type?: unknown }).type : undefined;
    if (type !== 'idle') return false;
  }
  return true;
}

export class ConfigWatcher {
  private readonly service: WorkspaceService;
  private readonly pollIntervalMs: number;
  private readonly retryDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly logPath: string;
  private readonly pending = new Map<string, PendingWorkspace>();
  private offset = 0;
  private timer: NodeJS.Timeout | undefined;
  private pollPromise: Promise<void> | undefined;

  constructor(options: ConfigWatcherOptions) {
    this.service = options.service;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.retryDelayMs = options.retryDelayMs ?? 12_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (message => console.log(message));
    this.logPath = join(options.globalConfigRoot, 'config-events.jsonl');
    this.baseline();
  }

  private baseline(): void {
    try {
      this.offset = statSync(this.logPath).size;
    } catch {
      this.offset = 0;
    }
  }

  start(): void {
    if (this.timer) return;
    this.baseline();
    this.timer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.timer.unref();
    void this.poll();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  poll(): Promise<void> {
    if (this.pollPromise) return this.pollPromise;
    this.pollPromise = this.runPoll().finally(() => {
      this.pollPromise = undefined;
    });
    return this.pollPromise;
  }

  private async runPoll(): Promise<void> {
    let events: unknown[] = [];
    try {
      events = await this.readNewEvents();
    } catch {
      this.log('config-watcher: events status=unreadable');
    }
    for (const value of events) {
      if (!isRestartEvent(value)) continue;
      await this.markRunningPending(eventVersion(value));
    }
    await this.processPending();
  }

  private async readNewEvents(): Promise<unknown[]> {
    let buffer: Buffer;
    try {
      buffer = await readFile(this.logPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.offset = 0;
        return [];
      }
      throw error;
    }
    if (buffer.length < this.offset) this.offset = 0;
    if (buffer.length === this.offset) return [];
    const events: unknown[] = [];
    const lastNewline = buffer.lastIndexOf(0x0a);
    if (lastNewline >= this.offset) {
      const complete = buffer.subarray(this.offset, lastNewline + 1).toString('utf8');
      this.offset = lastNewline + 1;
      this.parseLines(complete, events);
    }
    if (this.offset < buffer.length) {
      const trailing = buffer.subarray(this.offset).toString('utf8').trim();
      if (trailing) {
        try {
          events.push(JSON.parse(trailing));
          this.offset = buffer.length;
        } catch {
          /* wait for the rest of the line */
        }
      }
    }
    return events;
  }

  private parseLines(text: string, events: unknown[]): void {
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        /* ignore malformed lines */
      }
    }
  }

  private async markRunningPending(version: string): Promise<void> {
    let workspaces: WorkspaceView[];
    try {
      workspaces = await this.service.list();
    } catch {
      this.log(`config-watcher: version=${version} status=list-failed`);
      return;
    }
    for (const workspace of workspaces) {
      if (workspace.status !== 'running') continue;
      this.pending.set(workspace.id, { version, nextAttemptAt: 0 });
    }
  }

  private async processPending(): Promise<void> {
    for (const [id, pending] of [...this.pending.entries()]) {
      if (this.now() < pending.nextAttemptAt) continue;
      let resolved;
      try {
        resolved = await this.service.resolve(id);
      } catch (error) {
        if (error instanceof HttpError && (error.status === 404 || error.status === 409)) {
          this.pending.delete(id);
          this.log(`config-watcher: workspace=${id} version=${pending.version} status=gone`);
        } else {
          pending.nextAttemptAt = this.now() + this.retryDelayMs;
          this.log(`config-watcher: workspace=${id} version=${pending.version} status=deferred`);
        }
        continue;
      }
      if (resolved.view.status !== 'running') {
        this.pending.delete(id);
        this.log(`config-watcher: workspace=${id} version=${pending.version} status=stopped`);
        continue;
      }
      const idle = await this.checkIdle(resolved.view, resolved.password);
      if (idle !== 'idle') {
        pending.nextAttemptAt = this.now() + this.retryDelayMs;
        this.log(`config-watcher: workspace=${id} version=${pending.version} status=${idle}`);
        continue;
      }
      try {
        await this.service.restart(id);
        this.pending.delete(id);
        this.log(`config-watcher: workspace=${id} version=${pending.version} status=restarted`);
      } catch {
        pending.nextAttemptAt = this.now() + this.retryDelayMs;
        this.log(`config-watcher: workspace=${id} version=${pending.version} status=restart-failed`);
      }
    }
  }

  private async checkIdle(view: WorkspaceView, password: string): Promise<IdleState> {
    const base = `http://127.0.0.1:${view.opencodePort}`;
    const directory = encodeURIComponent(view.folder);
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const headers = { authorization };
    let statusResponse: Response;
    try {
      statusResponse = await this.fetchImpl(`${base}/session/status?directory=${directory}`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return 'unavailable';
    }
    if (!statusResponse.ok) return 'unavailable';
    let statuses: unknown;
    try {
      statuses = await statusResponse.json();
    } catch {
      return 'unavailable';
    }
    if (!allSessionsIdle(statuses)) return 'busy';
    let questionResponse: Response;
    try {
      questionResponse = await this.fetchImpl(`${base}/question?directory=${directory}`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return 'unavailable';
    }
    if (!questionResponse.ok) return 'unavailable';
    let questions: unknown;
    try {
      questions = await questionResponse.json();
    } catch {
      return 'unavailable';
    }
    if (!Array.isArray(questions)) return 'unavailable';
    if (questions.length > 0) return 'question';
    return 'idle';
  }
}
