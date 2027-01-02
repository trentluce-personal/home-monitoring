import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { HttpError } from '../http.ts';
import { taskBranch, type JobFolders } from './folders.ts';
import type { OpenCodeClient, SessionMessage } from './opencode.ts';
import type { JobStore } from './store.ts';
import { validateJobInput, type CreateJobInput, type Job, type JobStatus, type WaitingOn } from './types.ts';

export interface JobControllerOptions {
  store: JobStore;
  folders: JobFolders;
  opencode: OpenCodeClient;
  maxWorking: number;
  /** A working job with no session activity for this long is stopped. */
  stallMs: number;
  /** How long an idle session may stay without a complete reply before it counts as interrupted. */
  settleMs?: number;
  now?: () => number;
}

const RESUME_PROMPT = 'The previous turn was interrupted. A step may be half finished: check the current state '
  + 'of the files before repeating anything, then continue.';

const STATUS_RULE = 'End your final reply with exactly one status line: "FORGE_JOB: ready" when the work is '
  + 'finished with evidence, or "FORGE_JOB: needs-you <what you need>". Do not wait inside a turn for an answer '
  + 'unless it is an approval question.';

export function firstPrompt(job: Job): string {
  const layout = job.repos.length === 1
    ? `This folder is ${job.repos[0]!.fullName}.`
    : `Repositories are in these folders: ${job.repos.map(repo => repo.name).join(', ')}. `
      + "Read each one's AGENTS.md before editing it.";
  return `${job.prompt}\n\n---\nTask ${job.taskId}. Work on branch ${taskBranch(job)}. ${layout}\n${STATUS_RULE}`;
}

/** Reads the status line a job puts at the end of its final reply. */
export function finalStatus(reply: SessionMessage): { ready: boolean; note: string } {
  const text = reply.parts.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n').trim();
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  const match = /^FORGE_JOB:\s*(ready|needs-you)\b\s*(.*)$/i.exec(lines.at(-1) ?? '');
  if (!match) {
    return { ready: false, note: lines.at(-1)?.slice(0, 300) ?? 'The turn ended without a reply.' };
  }
  const ready = match[1]!.toLowerCase() === 'ready';
  return { ready, note: (match[2] || lines.at(-2) || (ready ? 'Ready to try.' : 'Needs you.')).slice(0, 300) };
}

/** What the job said about its work, without the trailing status line. */
export function evidenceOf(reply: SessionMessage): string {
  return reply.parts.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n')
    .replace(/\n?FORGE_JOB:[^\n]*\s*$/i, '').trim().slice(-2000);
}

/** A turn paused on a question or permission is still live on the server, so it keeps its slot. */
const holdsSlot = (job: Job) => job.status === 'working' || job.waitingOn === 'question' || job.waitingOn === 'permission';

const replies = (messages: SessionMessage[]) => messages.filter(message => message.info.role === 'assistant');

/**
 * Queue, slots and status for jobs on one central OpenCode server. Jobs are
 * never re-prompted automatically after a failure.
 */
export class JobController {
  private readonly options: JobControllerOptions;
  private readonly jobs = new Map<string, Job>();
  private readonly activity = new Map<string, { mark: string; since: number }>();
  private readonly idleSince = new Map<string, number>();
  private readonly dispatches = new Set<Promise<void>>();
  private readonly preparing = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(options: JobControllerOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Runs state changes one at a time. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => {});
    return result;
  }

  private async set(job: Job, status: JobStatus, note: string, waitingOn: WaitingOn | null = null): Promise<void> {
    const time = new Date(this.now()).toISOString();
    if (job.status !== status) job.statusSince = time;
    Object.assign(job, { status, note, waitingOn, updatedAt: time });
    this.activity.delete(job.id);
    this.idleSince.delete(job.id);
    await this.options.store.save(job);
  }

  private find(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new HttpError(404, 'Job not found.');
    return job;
  }

  /** Loads records and reattaches to turns the server is still running. */
  async load(): Promise<void> {
    await this.exclusive(async () => {
      for (const job of await this.options.store.load()) this.jobs.set(job.id, job);
      for (const job of this.jobs.values()) {
        if (job.status !== 'working') continue;
        const stillRunning = job.sessionId !== null && job.nextPrompt === null
          && await this.options.opencode.busy(job.directory, job.sessionId).catch(() => false);
        if (!stillRunning) await this.set(job, 'needs_you', 'Interrupted by a restart.', 'interrupted');
      }
    });
  }

  start(intervalMs = 2_000): void {
    this.timer ??= setInterval(() => {
      this.tick().catch(error => console.error('agent-host job tick failed:', (error as Error).message));
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): Job {
    return this.find(id);
  }

  async create(input: CreateJobInput): Promise<Job> {
    const valid = validateJobInput(input);
    return this.exclusive(async () => {
      const root = this.options.folders.rootFor(valid.taskId, valid.slug);
      // One writer per task, and a folder is never shared between records.
      if (this.list().some(job => job.root === root || (job.taskId === valid.taskId && job.status !== 'done'))) {
        throw new HttpError(409, 'This task already has a job.');
      }
      const time = new Date(this.now()).toISOString();
      const job: Job = {
        ...valid,
        id: randomUUID(),
        status: 'waiting',
        waitingOn: null,
        note: 'Queued.',
        root,
        directory: valid.repos.length === 1 ? join(root, valid.repos[0]!.name) : root,
        prepared: false,
        sessionId: null,
        nextPrompt: null,
        tier: 2,
        queuedAt: this.now(),
        seenReplies: 0,
        attempt: 0,
        createdAt: time,
        updatedAt: time,
        statusSince: time,
      };
      job.nextPrompt = firstPrompt(job);
      await this.options.store.save(job);
      this.jobs.set(job.id, job);
      return job;
    });
  }

  async doNext(id: string): Promise<Job> {
    return this.exclusive(async () => {
      const job = this.find(id);
      if (job.status !== 'waiting') throw new HttpError(409, 'Only a waiting job can be moved up.');
      job.tier = 0;
      job.queuedAt = this.now();
      await this.options.store.save(job);
      return job;
    });
  }

  private async requeue(job: Job, prompt: string | null, note: string): Promise<void> {
    job.nextPrompt = prompt;
    delete job.evidence;
    job.tier = 1;
    job.queuedAt = this.now();
    await this.set(job, 'waiting', note);
  }

  /** Answers a blocked job, or sends feedback on a ready one, as a new prompt in the same session. */
  async answer(id: string, text: unknown): Promise<Job> {
    if (typeof text !== 'string' || !text.trim() || text.length > 20_000) {
      throw new HttpError(400, 'text must be 1-20000 characters.');
    }
    return this.exclusive(async () => {
      const job = this.find(id);
      if (job.status !== 'needs_you' && job.status !== 'ready') {
        throw new HttpError(409, 'The job is not waiting for an answer.');
      }
      if (job.waitingOn === 'question' || job.waitingOn === 'permission') {
        throw new HttpError(409, `Reply to the open ${job.waitingOn} in the job's chat.`);
      }
      // A prompt that never reached OpenCode is still owed, so keep it in front of the answer.
      await this.requeue(job, job.nextPrompt ? `${job.nextPrompt}\n\n${text.trim()}` : text.trim(), 'Queued again.');
      return job;
    });
  }

  /** "Resume all" after a restart. Only an owner action does this. */
  async resumeInterrupted(): Promise<Job[]> {
    return this.exclusive(async () => {
      const resumed = this.list().filter(job => job.status === 'needs_you' && job.waitingOn === 'interrupted');
      for (const job of resumed) await this.requeue(job, job.nextPrompt ?? RESUME_PROMPT, 'Queued to resume.');
      return resumed;
    });
  }

  done(id: string): Promise<Job> {
    return this.finish(id, 'accepted', 'Done.');
  }

  /** Stops a job without accepting its work. The folder is kept. */
  cancel(id: string): Promise<Job> {
    return this.finish(id, 'cancelled', 'Cancelled.');
  }

  private async finish(id: string, outcome: 'accepted' | 'cancelled', note: string): Promise<Job> {
    return this.exclusive(async () => {
      const job = this.find(id);
      if (job.status === 'done') return job;
      if (outcome === 'accepted' && job.status !== 'ready') {
        throw new HttpError(409, 'Only a job that is ready to try can be marked done.');
      }
      const live = job.status === 'working' || job.waitingOn === 'question' || job.waitingOn === 'permission';
      if (live && job.sessionId) await this.options.opencode.abort(job.directory, job.sessionId);
      job.outcome = outcome;
      await this.set(job, 'done', note);
      return job;
    });
  }

  /** Deletes the folder and record of a done job, unless work would be lost. */
  async remove(id: string): Promise<void> {
    await this.exclusive(async () => {
      const job = this.find(id);
      if (job.status !== 'done') throw new HttpError(409, 'Mark the job done before removing it.');
      if (this.preparing.has(id)) throw new HttpError(409, 'The task folder is still being set up; try again shortly.');
      // A job that never got its folder must not delete one someone else made.
      if (job.prepared) await this.options.folders.remove(job);
      await this.options.store.remove(id);
      this.jobs.delete(id);
    });
  }

  /** One pass: update active jobs, then fill free slots. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.exclusive(async () => {
        for (const job of this.jobs.values()) {
          const waitingInChat = job.status === 'needs_you'
            && (job.waitingOn === 'question' || job.waitingOn === 'permission');
          // Jobs still being set up have an unsent prompt and are left to their dispatch.
          if ((job.status === 'working' && job.nextPrompt === null) || waitingInChat) {
            await this.observe(job).catch(error => this.unreachable(job, error as Error));
          }
        }
        await this.fill();
      });
    } finally {
      this.ticking = false;
    }
  }

  /** Resolves when every job being set up has either started or failed. */
  async settled(): Promise<void> {
    await Promise.all(this.dispatches);
  }

  private async unreachable(job: Job, error: Error): Promise<void> {
    if (job.status !== 'working') return;
    const seen = this.activity.get(job.id) ?? { mark: '', since: this.now() };
    this.activity.set(job.id, seen);
    if (this.now() - seen.since >= this.options.stallMs) {
      await this.set(job, 'needs_you', `OpenCode did not respond: ${error.message}`.slice(0, 300), 'error');
    }
  }

  private async observe(job: Job): Promise<void> {
    const { opencode } = this.options;
    const sessionId = job.sessionId!;
    const pending = await opencode.pending(job.directory);
    const open: WaitingOn | null = pending.question ? 'question' : pending.permission ? 'permission' : null;
    if (open) {
      if (job.waitingOn !== open) await this.set(job, 'needs_you', `Waiting on a ${open} in chat. Holds a slot until answered or cancelled.`, open);
      return;
    }
    const busy = await opencode.busy(job.directory, sessionId);
    if (job.status === 'needs_you') {
      // Answered in chat. The job kept its slot, so this cannot exceed the limit.
      await this.set(job, 'working', 'Working.');
    }
    if (busy) {
      this.idleSince.delete(job.id);
      // Streaming text and tool output change the last message; subagents change their session.
      const messages = await opencode.messages(job.directory, sessionId);
      const mark = [
        await opencode.lastUpdated(job.directory), messages.length, JSON.stringify(messages.at(-1) ?? null).length,
      ].join(':');
      const seen = this.activity.get(job.id);
      if (seen?.mark !== mark) {
        this.activity.set(job.id, { mark, since: this.now() });
      } else if (this.now() - seen.since >= this.options.stallMs) {
        await opencode.abort(job.directory, sessionId);
        await this.set(job, 'needs_you', 'Stopped: no activity within the time limit.', 'stalled');
      }
      return;
    }
    const all = replies(await opencode.messages(job.directory, sessionId));
    const reply = all.length > job.seenReplies ? all.at(-1)! : null;
    if (reply?.info.error) {
      await this.set(job, 'needs_you', `The turn failed: ${reply.info.error.name ?? 'unknown error'}.`, 'error');
    } else if (reply?.info.time?.completed) {
      const result = finalStatus(reply);
      job.evidence = evidenceOf(reply);
      await this.set(job, result.ready ? 'ready' : 'needs_you', result.note, result.ready ? null : 'answer');
    } else {
      // Idle without a finished reply: either not started yet, or the server restarted.
      const since = this.idleSince.get(job.id) ?? this.now();
      this.idleSince.set(job.id, since);
      if (this.now() - since >= (this.options.settleMs ?? 30_000)) {
        await this.set(job, 'needs_you', 'The turn stopped before finishing.', 'interrupted');
      }
    }
  }

  private async fill(): Promise<void> {
    const waiting = this.list()
      .filter(job => job.status === 'waiting')
      .sort((a, b) => a.tier - b.tier || a.queuedAt - b.queuedAt);
    let free = this.options.maxWorking - this.list().filter(holdsSlot).length;
    for (const job of waiting) {
      if (free <= 0) return;
      const shortage = await this.options.folders.shortage();
      if (shortage) {
        if (job.note !== shortage) await this.set(job, 'waiting', shortage);
        return;
      }
      job.attempt += 1;
      await this.set(job, 'working', job.prepared ? 'Starting.' : 'Preparing the task folder.');
      free -= 1;
      const dispatch = this.dispatch(job, job.attempt)
        .catch(error => console.error('agent-host job dispatch failed:', (error as Error).message))
        .finally(() => this.dispatches.delete(dispatch));
      this.dispatches.add(dispatch);
    }
  }

  /** Slow setup runs outside the lock and stops if the job changed meanwhile. */
  private async dispatch(job: Job, attempt: number): Promise<void> {
    const current = () => job.attempt === attempt && job.status === 'working' && this.jobs.has(job.id);
    try {
      if (!job.prepared) {
        this.preparing.add(job.id);
        try {
          const kept = await this.options.folders.prepare(job);
          await this.exclusive(async () => {
            if (kept) job.keptFolder = kept;
            job.prepared = true;
            await this.options.store.save(job);
          });
        } finally {
          this.preparing.delete(job.id);
        }
      }
      await this.exclusive(async () => {
        if (!current()) return;
        const { opencode } = this.options;
        if (!job.sessionId) {
          job.sessionId = await opencode.createSession(job.directory, job.title);
          await this.options.store.save(job);
        }
        job.seenReplies = replies(await opencode.messages(job.directory, job.sessionId)).length;
        await opencode.prompt(job.directory, job.sessionId, job.nextPrompt ?? RESUME_PROMPT);
        job.nextPrompt = null;
        await this.set(job, 'working', job.keptFolder ? `Working. An earlier folder was kept in ${job.keptFolder}.` : 'Working.');
      });
    } catch (error) {
      await this.exclusive(async () => {
        if (current()) await this.set(job, 'needs_you', (error as Error).message.slice(0, 500), 'error');
      });
    }
  }
}
