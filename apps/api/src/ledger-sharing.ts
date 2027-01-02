// Chats (ledger sessions) and tasks are many-to-many. A task keeps its notes,
// code changes and evidence whichever chat continues it, and only one chat at a
// time may change its code. Used only when AGENT_CENTRAL_SESSIONS=1.
import type {
  LedgerFilter, LedgerSession, LedgerTask, LedgerTaskInput, LedgerTaskPatch, SessionLedgerStore,
} from './session-ledger.ts';
import { HttpError } from './validation.ts';

const ended = (status: string) => status === 'completed' || status === 'abandoned';

/** Holds tasks a person typed into Forge; it is not a chat. */
export const OWNER_SESSION = 'forge-owner';

export interface ChatDetails {
  sessionId: string;
  title?: string;
  workspaceId?: string | null;
}

export function validateChatDetails(value: unknown): ChatDetails {
  const input = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const text = (item: unknown, max: number) => (typeof item === 'string' && item.trim() && item.length <= max
    ? item.trim() : null);
  const sessionId = text(input.sessionId, 100);
  if (!sessionId) throw new HttpError(400, 'Session id is required.');
  const title = text(input.title, 200);
  return { sessionId, ...(title ? { title } : {}), workspaceId: text(input.workspaceId, 100) };
}

export function sharedLedger(store: SessionLedgerStore) {
  /** Adds which chats a task belongs to and which one may edit it. */
  async function decorate<T extends LedgerTask>(tasks: T[]): Promise<T[]> {
    const links = await store.taskSessions(tasks.map(task => task.id));
    return tasks.map(task => ({
      ...task,
      sessionIds: [...new Set([task.sessionId, ...(links.get(task.id) ?? [])])].filter(id => id !== OWNER_SESSION),
      editorSessionId: task.editorSessionId ?? null,
      editorSince: task.editorSince ?? null,
    }));
  }

  const one = async (task: LedgerTask) => (await decorate([task]))[0]!;

  async function session(value: LedgerSession): Promise<LedgerSession> {
    return { ...value, tasks: await decorate(value.tasks ?? []) };
  }

  async function lockHolder(task: LedgerTask): Promise<string | null> {
    if (!task.editorSessionId || ended(task.status)) return null;
    const holder = await store.getSession(task.editorSessionId).catch(() => null);
    return holder && !ended(holder.status) ? holder.id : null;
  }

  /** Code changes, and ending the task, belong to the chat that holds the lock. */
  async function guard(existing: LedgerTask, next: LedgerTaskPatch, writer: string | null): Promise<void> {
    const holder = await lockHolder(existing);
    if (!holder || holder === writer) return;
    const changed = (key: 'repos' | 'branches' | 'pullRequests') => next[key] !== undefined
      && JSON.stringify(next[key]) !== JSON.stringify(existing[key]);
    const ends = next.status !== undefined && ended(next.status);
    if (ends || changed('repos') || changed('branches') || changed('pullRequests')) {
      throw new HttpError(409, `Another chat (${holder}) is editing this task. Read or discuss it, or wait until it is free.`);
    }
  }

  async function existingTask(input: LedgerTaskInput): Promise<LedgerTask | null> {
    for (const id of [input.id, `${input.sessionId}:${input.slug}`]) {
      if (!id) continue;
      try {
        return await store.getTask(id);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
      }
    }
    if (!input.backlogTaskId) return null;
    // Another chat picking up the same piece of a backlog task continues it.
    const open = await store.listTasks({ backlogTaskId: input.backlogTaskId, limit: 200 });
    return open.find(task => task.slug === input.slug && !ended(task.status)) ?? null;
  }

  async function ensureChat(chat: ChatDetails): Promise<void> {
    try {
      await store.getSession(chat.sessionId);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      await store.upsertSession({
        id: chat.sessionId, title: chat.title ?? chat.sessionId, status: 'active', summary: '',
        workspaceId: chat.workspaceId ?? null, agent: null, startedAt: null, endedAt: null,
      });
    }
  }

  return {
    ensureChat,
    async listSessions(filter: LedgerFilter) {
      return Promise.all((await store.listSessions(filter)).map(session));
    },
    async getSession(id: string) {
      return session(await store.getSession(id));
    },
    async getTask(id: string) {
      return one(await store.getTask(id));
    },
    async listTasks(filter: LedgerFilter) {
      if (!filter.sessionId) return decorate(await store.listTasks(filter));
      // Include tasks this chat continues, not only those it started.
      const { sessionId, ...rest } = filter;
      const linked = new Set((await store.getSession(sessionId).catch(() => null))?.tasks?.map(task => task.id));
      const all = await store.listTasks({ ...rest, limit: 200 });
      return decorate(all.filter(task => task.sessionId === sessionId || linked.has(task.id)).slice(0, filter.limit));
    },
    async upsertTask(input: LedgerTaskInput) {
      const existing = await existingTask(input);
      if (!existing) return one(await store.upsertTask(input));
      let next = input;
      if (input.sessionId !== existing.sessionId) {
        // A chat continuing a task adds to it; what it leaves out is kept.
        const artifacts = new Map([...existing.artifacts, ...input.artifacts]
          .map(item => [`${item.kind}\n${item.ref}`, item]));
        next = {
          ...input,
          summary: input.summary || existing.summary,
          backlogTaskId: input.backlogTaskId ?? existing.backlogTaskId,
          workspaceId: input.workspaceId ?? existing.workspaceId,
          repos: input.repos.length ? input.repos : existing.repos,
          branches: input.branches.length ? input.branches : existing.branches,
          pullRequests: input.pullRequests.length ? input.pullRequests : existing.pullRequests,
          artifacts: [...artifacts.values()].slice(-20),
        };
      }
      await guard(existing, next, input.sessionId);
      await store.getSession(input.sessionId);
      // The task keeps the chat that started it; others are linked to it.
      const saved = await store.upsertTask({ ...next, id: existing.id, sessionId: existing.sessionId });
      await store.linkSession(saved.id, input.sessionId);
      if (ended(saved.status)) await store.releaseEditor(saved.id, null);
      return one(await store.getTask(saved.id));
    },
    async updateTask(id: string, patch: LedgerTaskPatch, writer: string | null) {
      const existing = await store.getTask(id);
      await guard(existing, patch, writer);
      const saved = await store.updateTask(existing.id, patch);
      if (ended(saved.status)) await store.releaseEditor(saved.id, null);
      return one(await store.getTask(saved.id));
    },
    async link(id: string, chat: ChatDetails) {
      const task = await store.getTask(id);
      await ensureChat(chat);
      await store.linkSession(task.id, chat.sessionId);
      return one(await store.getTask(task.id));
    },
    /** Starts editing, or takes over a task nobody is editing. */
    async claim(id: string, chat: ChatDetails) {
      const task = await store.getTask(id);
      if (ended(task.status)) throw new HttpError(409, 'The task has ended.');
      await ensureChat(chat);
      if (!await store.claimEditor(task.id, chat.sessionId)) {
        throw new HttpError(409, 'Another chat is editing this task.');
      }
      return one(await store.getTask(task.id));
    },
    /** `sessionId` null frees the lock whoever holds it; only a signed-in person may ask for that. */
    async release(id: string, sessionId: string | null) {
      const task = await store.getTask(id);
      if (sessionId && task.editorSessionId && task.editorSessionId !== sessionId) {
        throw new HttpError(409, 'This chat does not hold the task.');
      }
      await store.releaseEditor(task.id, sessionId);
      return one(await store.getTask(task.id));
    },
  };
}
