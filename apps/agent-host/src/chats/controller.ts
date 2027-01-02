import { randomUUID } from 'node:crypto';
import { HttpError } from '../http.ts';
import { taskBranch, type TaskFolders } from './folders.ts';
import type { OpenCodeClient, SessionMessage } from './opencode.ts';
import type { ChatStore } from './store.ts';
import {
  required, validateChat, validateTask,
  type Chat, type ChatStatus, type ChatTask, type Reply, type WaitingOn,
} from './types.ts';

export interface ChatControllerOptions {
  store: ChatStore;
  folders: TaskFolders;
  opencode: OpenCodeClient;
  /** Model turns allowed to run at once. */
  maxActive: number;
  /** A running turn with no activity for this long is stopped. */
  stallMs: number;
  /** How long an idle session may stay without a complete reply before it counts as interrupted. */
  settleMs?: number;
  now?: () => number;
}

const RESUME_PROMPT = 'The previous turn was interrupted. A step may be half finished: check the current state '
  + 'of the files before repeating anything, then continue.';

/** Tells a chat about task folders it has not heard of yet. */
export function taskNotes(tasks: ChatTask[], sessionId: string): string {
  if (!tasks.length) return '';
  const lines = tasks.map(task => `- Task ${task.taskId}: ${task.folder}, branch ${taskBranch(task)}, repositories `
    + `${task.repos.map(repo => repo.name).join(', ')}`);
  return `\n\n---\nThis chat's session id is ${sessionId}.\nTasks linked to this chat:\n` + lines.join('\n') + '\nRead each repository\'s AGENTS.md. '
    + 'Only one chat edits a task\'s code at a time, and the server enforces it: claim the task '
    + '(forge_ledger_task_claim, or ask the owner to press "Edit here") before changing it. Without the claim you '
    + 'can only read and discuss.';
}

const replies = (messages: SessionMessage[]) => messages.filter(message => message.info.role === 'assistant');
const paused = (chat: Chat) => chat.waitingOn === 'question' || chat.waitingOn === 'permission';

/**
 * Behind-the-scenes queue for chats on one central OpenCode server. It limits
 * how many turns run at once, and never runs two turns on the same task
 * together. Nothing is re-prompted automatically after a failure.
 */
export class ChatController {
  private readonly options: ChatControllerOptions;
  private readonly chats = new Map<string, Chat>();
  private readonly activity = new Map<string, { mark: string; since: number }>();
  private readonly idleSince = new Map<string, number>();
  private readonly dispatches = new Set<Promise<void>>();
  /** Chats whose dispatch is still running, so their folders must not be touched. */
  private readonly preparing = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(options: ChatControllerOptions) {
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

  private async set(chat: Chat, status: ChatStatus, note: string, waitingOn: WaitingOn | null = null): Promise<void> {
    const time = new Date(this.now()).toISOString();
    if (chat.status !== status) chat.statusSince = time;
    Object.assign(chat, { status, note, waitingOn, updatedAt: time });
    this.activity.delete(chat.id);
    this.idleSince.delete(chat.id);
    await this.options.store.save(chat);
  }

  private find(id: string): Chat {
    const chat = this.chats.get(id);
    if (!chat) throw new HttpError(404, 'Chat not found.');
    return chat;
  }

  /** Loads records and reattaches to turns the server is still running. */
  async load(): Promise<void> {
    await this.exclusive(async () => {
      for (const chat of await this.options.store.load()) this.chats.set(chat.id, chat);
      for (const chat of this.chats.values()) {
        if (chat.status !== 'working') continue;
        const stillRunning = chat.sessionId !== null && chat.nextPrompt === null && chat.pendingReply === null
          && await this.options.opencode.busy(chat.directory, chat.sessionId).catch(() => false);
        if (!stillRunning) await this.set(chat, 'needs_you', 'Interrupted by a restart.', 'interrupted');
      }
    });
  }

  start(intervalMs = 2_000): void {
    this.timer ??= setInterval(() => {
      this.tick().catch(error => console.error('agent-host chat tick failed:', (error as Error).message));
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(): Chat[] {
    return [...this.chats.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): Chat {
    return this.find(id);
  }

  async messages(id: string): Promise<SessionMessage[]> {
    const chat = this.find(id);
    return chat.sessionId ? this.options.opencode.messages(chat.directory, chat.sessionId) : [];
  }

  async create(input: unknown): Promise<Chat> {
    const valid = validateChat(input);
    return this.exclusive(async () => {
      const id = randomUUID();
      const time = new Date(this.now()).toISOString();
      const chat: Chat = {
        id,
        title: valid.title,
        tasks: valid.tasks.map(task => ({ ...task, folder: null, announced: false })),
        status: 'waiting',
        waitingOn: null,
        note: 'Queued.',
        directory: await this.options.folders.chatDirectory(id),
        sessionId: null,
        nextPrompt: valid.message,
        request: null,
        pendingReply: null,
        tier: 2,
        queuedAt: this.now(),
        seenReplies: 0,
        attempt: 0,
        createdAt: time,
        updatedAt: time,
        statusSince: time,
      };
      await this.options.store.save(chat);
      this.chats.set(id, chat);
      return chat;
    });
  }

  /** Links another task to a chat; the chat is told about it with its next message. */
  async addTask(id: string, input: unknown): Promise<Chat> {
    const task = validateTask(input);
    return this.exclusive(async () => {
      const chat = this.find(id);
      if (chat.status === 'working' || this.preparing.has(id) || paused(chat)) {
        throw new HttpError(409, 'Wait for the current turn to finish before adding a task.');
      }
      if (chat.tasks.some(item => item.taskId === task.taskId)) throw new HttpError(409, 'The task is already linked.');
      if (chat.tasks.length >= 6) throw new HttpError(409, 'A chat can work on up to 6 tasks.');
      chat.tasks.push({ ...task, folder: null, announced: false });
      await this.options.store.save(chat);
      return chat;
    });
  }

  private async requeue(chat: Chat, note: string, waitingOn: WaitingOn | null = null): Promise<void> {
    chat.tier = 1;
    chat.queuedAt = this.now();
    await this.set(chat, 'waiting', note, waitingOn);
  }

  /** Sends the next message of a chat, through the queue. */
  async send(id: string, input: unknown): Promise<Chat> {
    const text = required(input, 'text', 20_000);
    return this.exclusive(async () => {
      const chat = this.find(id);
      if (paused(chat)) throw new HttpError(409, `Reply to the open ${chat.waitingOn} first.`);
      if (chat.status === 'working') throw new HttpError(409, 'The chat is still working.');
      // A message that never reached OpenCode is still owed, so it stays in front.
      chat.nextPrompt = chat.nextPrompt ? `${chat.nextPrompt}\n\n${text}` : text;
      await this.requeue(chat, 'Queued.');
      return chat;
    });
  }

  /**
   * Answers an open question or permission. The paused turn gave up its slot, so
   * the reply is held here and delivered only when one is free.
   */
  async reply(id: string, input: unknown): Promise<Chat> {
    const value = (input ?? {}) as { answers?: unknown; permission?: unknown };
    return this.exclusive(async () => {
      const chat = this.find(id);
      if (chat.status !== 'needs_you' || !chat.request) throw new HttpError(409, 'Nothing is waiting for a reply.');
      let reply: Reply;
      if (chat.request.kind === 'permission') {
        if (value.permission !== 'once' && value.permission !== 'reject') {
          throw new HttpError(400, 'permission must be once or reject.');
        }
        reply = { permission: value.permission };
      } else {
        const answers = value.answers;
        if (!Array.isArray(answers) || answers.length !== chat.request.questions.length
          || !answers.every(item => Array.isArray(item) && item.length > 0
            && item.every(text => typeof text === 'string' && text.length > 0 && text.length <= 2_000))) {
          throw new HttpError(400, `answers needs one list per question (${chat.request.questions.length}).`);
        }
        reply = { answers: answers as string[][] };
      }
      chat.pendingReply = reply;
      await this.requeue(chat, 'Reply queued.', chat.waitingOn);
      return chat;
    });
  }

  /** "Resume all" after a restart. Only an owner action does this. */
  async resumeInterrupted(): Promise<Chat[]> {
    return this.exclusive(async () => {
      const resumed = this.list().filter(chat => chat.status === 'needs_you' && chat.waitingOn === 'interrupted');
      for (const chat of resumed) {
        chat.nextPrompt ??= RESUME_PROMPT;
        await this.requeue(chat, 'Queued to resume.');
      }
      return resumed;
    });
  }

  async doNext(id: string): Promise<Chat> {
    return this.exclusive(async () => {
      const chat = this.find(id);
      if (chat.status !== 'waiting') throw new HttpError(409, 'Only a waiting chat can be moved up.');
      chat.tier = 0;
      chat.queuedAt = this.now();
      await this.options.store.save(chat);
      return chat;
    });
  }

  /** Stops the current turn and drops anything queued. The chat can be continued. */
  async halt(id: string): Promise<Chat> {
    return this.exclusive(async () => {
      const chat = this.find(id);
      if (chat.sessionId && (chat.status === 'working' || paused(chat))) {
        await this.options.opencode.abort(chat.directory, chat.sessionId);
      }
      Object.assign(chat, { nextPrompt: null, pendingReply: null, request: null });
      await this.set(chat, 'idle', 'Stopped.');
      return chat;
    });
  }

  /** Forgets an idle chat's queue record. Task folders are not touched. */
  async remove(id: string): Promise<void> {
    await this.exclusive(async () => {
      const chat = this.find(id);
      if (chat.status === 'working' || chat.status === 'waiting' || paused(chat) || this.preparing.has(id)) {
        throw new HttpError(409, 'Stop the chat before removing it.');
      }
      await this.options.store.remove(id);
      this.chats.delete(id);
    });
  }

  /** Deletes a task folder, unless a chat is using it or work would be lost. */
  async removeTaskFolder(taskId: string): Promise<void> {
    await this.exclusive(async () => {
      const inUse = this.list().some(chat => chat.tasks.some(task => task.taskId === taskId)
        && (chat.status === 'working' || chat.status === 'waiting' || paused(chat) || this.preparing.has(chat.id)));
      if (inUse) throw new HttpError(409, 'A chat is still using this task.');
      await this.options.folders.remove(taskId);
      // A later message must prepare the folder again.
      for (const chat of this.chats.values()) {
        for (const task of chat.tasks.filter(item => item.taskId === taskId)) {
          Object.assign(task, { folder: null, announced: false });
          await this.options.store.save(chat);
        }
      }
    });
  }

  /** One pass: update running and paused chats, then fill free slots. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.exclusive(async () => {
        for (const chat of this.chats.values()) {
          // Chats still being set up have an unsent message and belong to their dispatch.
          const running = chat.status === 'working' && chat.nextPrompt === null && chat.pendingReply === null;
          if (running || paused(chat)) {
            await this.observe(chat).catch(error => this.unreachable(chat, error as Error));
          }
        }
        await this.fill();
      });
    } finally {
      this.ticking = false;
    }
  }

  /** Resolves when every chat being set up has either started or failed. */
  async settled(): Promise<void> {
    await Promise.all(this.dispatches);
  }

  private async unreachable(chat: Chat, error: Error): Promise<void> {
    if (chat.status !== 'working') return;
    const seen = this.activity.get(chat.id) ?? { mark: '', since: this.now() };
    this.activity.set(chat.id, seen);
    if (this.now() - seen.since >= this.options.stallMs) {
      await this.set(chat, 'needs_you', `OpenCode did not respond: ${error.message}`.slice(0, 300), 'error');
    }
  }

  private async observe(chat: Chat): Promise<void> {
    const { opencode } = this.options;
    const sessionId = chat.sessionId!;
    // A queued reply holds the turn open, so the request is expected to be there.
    const request = await opencode.pending(chat.directory);
    if (request) {
      if (chat.pendingReply && chat.request?.id === request.id) return;
      if (chat.request?.id !== request.id || chat.status !== 'needs_you') {
        Object.assign(chat, { request, pendingReply: null });
        await this.set(chat, 'needs_you', request.questions[0]?.question.slice(0, 300) || `Open ${request.kind}.`, request.kind);
      }
      return;
    }
    const busy = await opencode.busy(chat.directory, sessionId);
    if (paused(chat)) {
      // Replied to directly on the server, which this queue cannot hold back, or lost in a restart.
      Object.assign(chat, { request: null, pendingReply: null });
      if (busy) await this.set(chat, 'working', 'Working. Replied to outside the queue.');
      else await this.finishTurn(chat, 0);
      return;
    }
    if (busy) {
      this.idleSince.delete(chat.id);
      // Streaming text and tool output change the last message; subagents change their session.
      const messages = await opencode.messages(chat.directory, sessionId);
      const mark = [
        await opencode.lastUpdated(chat.directory), messages.length, JSON.stringify(messages.at(-1) ?? null).length,
      ].join(':');
      const seen = this.activity.get(chat.id);
      if (seen?.mark !== mark) {
        this.activity.set(chat.id, { mark, since: this.now() });
      } else if (this.now() - seen.since >= this.options.stallMs) {
        await opencode.abort(chat.directory, sessionId);
        await this.set(chat, 'needs_you', 'Stopped: no activity within the time limit.', 'stalled');
      }
      return;
    }
    await this.finishTurn(chat, this.options.settleMs ?? 30_000);
  }

  private async finishTurn(chat: Chat, graceMs: number): Promise<void> {
    const all = replies(await this.options.opencode.messages(chat.directory, chat.sessionId!));
    const reply = all.length > chat.seenReplies ? all.at(-1)! : null;
    if (reply?.info.error) {
      await this.set(chat, 'needs_you', `The turn failed: ${reply.info.error.name ?? 'unknown error'}.`, 'error');
    } else if (reply?.info.time?.completed) {
      const text = reply.parts.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n').trim();
      await this.set(chat, 'idle', text.split('\n').filter(line => !line.startsWith('```')).at(-1)?.slice(0, 300) || 'Replied.');
    } else {
      // Idle without a finished reply: either not started yet, or the server restarted.
      const since = this.idleSince.get(chat.id) ?? this.now();
      this.idleSince.set(chat.id, since);
      if (this.now() - since >= graceMs) {
        await this.set(chat, 'needs_you', 'The turn stopped before finishing.', 'interrupted');
      }
    }
  }

  private async fill(): Promise<void> {
    const waiting = this.list()
      .filter(chat => chat.status === 'waiting')
      .sort((a, b) => a.tier - b.tier || a.queuedAt - b.queuedAt);
    const active = this.list().filter(chat => chat.status === 'working');
    const busyTasks = new Set(active.flatMap(chat => chat.tasks.map(task => task.taskId)));
    let free = this.options.maxActive - active.length;
    for (const chat of waiting) {
      if (free <= 0) return;
      if (chat.tasks.some(task => busyTasks.has(task.taskId))) {
        const note = 'Waiting for another chat on the same task.';
        if (chat.note !== note) await this.set(chat, 'waiting', note, chat.waitingOn);
        continue;
      }
      const shortage = await this.options.folders.shortage();
      if (shortage) {
        if (chat.note !== shortage) await this.set(chat, 'waiting', shortage, chat.waitingOn);
        return;
      }
      chat.attempt += 1;
      await this.set(chat, 'working', 'Starting.');
      for (const task of chat.tasks) busyTasks.add(task.taskId);
      free -= 1;
      this.preparing.add(chat.id);
      const dispatch = this.dispatch(chat, chat.attempt)
        .catch(error => console.error('agent-host chat dispatch failed:', (error as Error).message))
        .finally(() => {
          this.preparing.delete(chat.id);
          this.dispatches.delete(dispatch);
        });
      this.dispatches.add(dispatch);
    }
  }

  /** Slow setup runs outside the lock and stops if the chat changed meanwhile. */
  private async dispatch(chat: Chat, attempt: number): Promise<void> {
    const current = () => chat.attempt === attempt && chat.status === 'working' && this.chats.has(chat.id);
    const { opencode, folders } = this.options;
    try {
      // Fail closed: without the guard any chat could edit any task.
      if (!await opencode.guarded(chat.directory)) {
        throw new HttpError(503, 'The task edit guard is not loaded on the OpenCode server; nothing was sent.');
      }
      for (const task of chat.tasks.filter(item => !item.folder)) {
        const folder = await folders.prepare(task);
        await this.exclusive(async () => {
          task.folder = folder;
          await this.options.store.save(chat);
        });
      }
      await this.exclusive(async () => {
        if (!current()) return;
        if (chat.pendingReply) {
          const request = await opencode.pending(chat.directory);
          if (!request || request.id !== chat.request?.id) {
            Object.assign(chat, { pendingReply: null, request: null });
            await this.set(chat, 'needs_you', 'The question is gone; send a message to continue.', 'interrupted');
            return;
          }
          await opencode.reply(chat.directory, request, chat.pendingReply);
          Object.assign(chat, { pendingReply: null, request: null });
          await this.set(chat, 'working', 'Working.');
          return;
        }
        if (!chat.sessionId) {
          chat.sessionId = await opencode.createSession(chat.directory, chat.title);
          await this.options.store.save(chat);
        }
        chat.seenReplies = replies(await opencode.messages(chat.directory, chat.sessionId)).length;
        const unannounced = chat.tasks.filter(task => !task.announced);
        await opencode.prompt(chat.directory, chat.sessionId, (chat.nextPrompt ?? RESUME_PROMPT) + taskNotes(unannounced, chat.sessionId));
        for (const task of unannounced) task.announced = true;
        chat.nextPrompt = null;
        await this.set(chat, 'working', 'Working.');
      });
    } catch (error) {
      await this.exclusive(async () => {
        if (current()) await this.set(chat, 'needs_you', (error as Error).message.slice(0, 500), 'error');
      });
    }
  }
}
