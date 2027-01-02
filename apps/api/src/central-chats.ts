// The Agents tab's view of chats on the central OpenCode server. Messages go
// through the agent host's queue; tasks and their edit locks live in the ledger.
import type { AgentHostCentralChat, AgentHostClient } from './agent-host.ts';
import { OWNER_SESSION, type sharedLedger } from './ledger-sharing.ts';
import { HttpError } from './validation.ts';

type Ledger = ReturnType<typeof sharedLedger>;

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, `${field} must be 1-${max} characters.`);
  }
  return value.trim();
}

const slugOf = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)
  .replace(/^-+|-+$/g, '') || 'task';

/** What the browser may see: no host paths or queued prompts. */
export function chatView(chat: AgentHostCentralChat) {
  return {
    id: chat.id,
    title: chat.title,
    status: chat.status,
    waitingOn: chat.waitingOn,
    note: chat.note,
    sessionId: chat.sessionId,
    request: chat.request,
    taskIds: chat.tasks.map(task => task.taskId),
    createdAt: chat.createdAt,
  };
}

export function centralChats(host: AgentHostClient, ledger: Ledger) {
  /** A ledger task as the agent host needs it. */
  async function spec(taskId: string) {
    const task = await ledger.getTask(taskId);
    if (!task.repos.length) throw new HttpError(400, `Task "${task.title}" has no repository to work in.`);
    return {
      taskId: task.id,
      slug: slugOf(task.slug || task.title),
      repos: task.repos.map(repo => ({ fullName: repo.fullName })),
    };
  }

  async function newTask(value: unknown): Promise<string> {
    const input = (value ?? {}) as { title?: unknown; repos?: unknown };
    const title = text(input.title, 'Task title', 200);
    if (!Array.isArray(input.repos) || input.repos.length < 1 || input.repos.length > 6) {
      throw new HttpError(400, 'Give 1-6 repositories.');
    }
    const repos = input.repos.map(repo => ({ fullName: text(repo, 'Repository', 140) }));
    if (repos.some(repo => !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo.fullName))) {
      throw new HttpError(400, 'Repositories must look like owner/name.');
    }
    await ledger.ensureChat({ sessionId: OWNER_SESSION, title: 'Tasks added in Forge' });
    const task = await ledger.upsertTask({
      sessionId: OWNER_SESSION, slug: slugOf(title), title, status: 'active', summary: '', backlogTaskId: null,
      workspaceId: null, blockers: [], repos, branches: [], pullRequests: [], artifacts: [],
    });
    return task.id;
  }

  /** Keeps the ledger links and the server's task folders in step. */
  async function sync(chat: AgentHostCentralChat): Promise<AgentHostCentralChat> {
    if (!chat.sessionId) return chat;
    let current = chat;
    const linked = await ledger.listTasks({ sessionId: chat.sessionId, limit: 50 });
    for (const task of chat.tasks) {
      if (linked.some(item => item.id === task.taskId)) continue;
      await ledger.link(task.taskId, { sessionId: chat.sessionId, title: chat.title });
    }
    // A task linked from the Tasks strip gets a folder once the chat is between turns.
    if (chat.status !== 'idle') return current;
    for (const task of linked) {
      if (current.tasks.some(item => item.taskId === task.id) || !task.repos.length || current.tasks.length >= 6) continue;
      current = await host.chatAction(chat.id, 'tasks', await spec(task.id));
    }
    return current;
  }

  return {
    async list() {
      return (await host.chats()).map(chatView);
    },
    async get(id: string) {
      const chat = await sync(await host.chat(id));
      return { chat: chatView(chat), messages: await host.chatMessages(id) };
    },
    async create(value: unknown) {
      const input = (value ?? {}) as { title?: unknown; message?: unknown; taskIds?: unknown; newTask?: unknown };
      const title = text(input.title, 'Title', 120);
      const message = text(input.message, 'Message', 20_000);
      const ids = Array.isArray(input.taskIds) ? input.taskIds.map(id => text(id, 'Task id', 100)) : [];
      if (ids.length + (input.newTask ? 1 : 0) > 6) throw new HttpError(400, 'A chat can start with up to 6 tasks.');
      const tasks = await Promise.all(ids.map(spec));
      if (input.newTask) tasks.push(await spec(await newTask(input.newTask)));
      return chatView(await host.createChat({ title, message, tasks }));
    },
    async act(id: string, action: 'messages' | 'reply' | 'stop', value: unknown) {
      const body = (value ?? {}) as Record<string, unknown>;
      const payload = action === 'messages' ? { text: text(body.text, 'Message', 20_000) }
        : action === 'reply' ? { answers: body.answers, permission: body.permission }
          : undefined;
      return chatView(await host.chatAction(id, action, payload));
    },
  };
}
