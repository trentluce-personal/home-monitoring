import { HttpError } from '../http.ts';

/**
 * A session is an OpenCode chat. Chats and tasks are many-to-many: folders
 * belong to tasks, and the queue below only limits how many turns run at once.
 */
export type ChatStatus = 'waiting' | 'working' | 'needs_you' | 'idle';

export type WaitingOn = 'question' | 'permission' | 'interrupted' | 'stalled' | 'error';

export interface TaskRepo {
  fullName: string;
  name: string;
  baseBranch: 'main' | 'master';
}

export interface TaskSpec {
  taskId: string;
  slug: string;
  repos: TaskRepo[];
}

export interface ChatTask extends TaskSpec {
  /** Task folder, set once it exists. */
  folder: string | null;
  /** Whether the chat has been told about this folder. */
  announced: boolean;
}

export interface OpenRequest {
  kind: 'question' | 'permission';
  id: string;
  questions: Array<{
    header: string; question: string; multiple?: boolean; custom?: boolean;
    options: Array<{ label: string; description: string }>;
  }>;
}

export type Reply = { answers: string[][] } | { permission: 'once' | 'reject' };

export interface Chat {
  id: string;
  title: string;
  tasks: ChatTask[];
  status: ChatStatus;
  waitingOn: WaitingOn | null;
  note: string;
  /** The chat's own folder: a session is tied to one directory, tasks are not. */
  directory: string;
  sessionId: string | null;
  /** Message to send on the next start. Null once OpenCode has accepted it. */
  nextPrompt: string | null;
  /** The open question or permission of a paused turn. */
  request: OpenRequest | null;
  /** A reply held until a slot is free. */
  pendingReply: Reply | null;
  /** Queue order: 0 "do next", 1 continuing, 2 new; oldest first within a tier. */
  tier: 0 | 1 | 2;
  queuedAt: number;
  seenReplies: number;
  attempt: number;
  createdAt: string;
  updatedAt: string;
  statusSince: string;
}

const TASK_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

export function required(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, `${field} must be 1-${max} characters.`);
  }
  return value.trim();
}

export function validateTask(value: unknown): TaskSpec {
  const input = (value ?? {}) as { taskId?: unknown; slug?: unknown; repos?: unknown };
  const taskId = required(input.taskId, 'taskId', 64);
  if (!TASK_PATTERN.test(taskId)) throw new HttpError(400, 'Invalid taskId.');
  const slug = required(input.slug, 'slug', 40);
  if (!SLUG_PATTERN.test(slug)) throw new HttpError(400, 'Invalid slug.');
  if (!Array.isArray(input.repos) || input.repos.length < 1 || input.repos.length > 6) {
    throw new HttpError(400, 'A task needs 1-6 repositories.');
  }
  const repos: TaskRepo[] = input.repos.map((item: unknown) => {
    const entry = (item ?? {}) as { fullName?: unknown; baseBranch?: unknown };
    const fullName = required(entry.fullName, 'repos[].fullName', 140);
    if (!REPO_PATTERN.test(fullName)) throw new HttpError(400, 'Invalid repository name.');
    const baseBranch = entry.baseBranch ?? 'main';
    if (baseBranch !== 'main' && baseBranch !== 'master') {
      throw new HttpError(400, 'Task branches must be based on main or master.');
    }
    return { fullName, name: fullName.split('/')[1]!, baseBranch };
  });
  if (new Set(repos.map(repo => repo.name.toLowerCase())).size !== repos.length) {
    throw new HttpError(400, 'Repository folder names must be unique.');
  }
  return { taskId, slug, repos };
}

export function validateChat(value: unknown) {
  if (!value || typeof value !== 'object') throw new HttpError(400, 'Invalid chat.');
  const input = value as { title?: unknown; message?: unknown; tasks?: unknown };
  const title = required(input.title, 'title', 120);
  const message = required(input.message, 'message', 20_000);
  const list = input.tasks ?? [];
  if (!Array.isArray(list) || list.length > 6) throw new HttpError(400, 'A chat can start with up to 6 tasks.');
  const tasks = list.map(validateTask);
  if (new Set(tasks.map(task => task.taskId)).size !== tasks.length) {
    throw new HttpError(400, 'Each task can be listed once.');
  }
  return { title, message, tasks };
}
