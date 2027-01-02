import { HttpError } from '../http.ts';

/** Board statuses from docs/harness/opencode-server-architecture.md. */
export type JobStatus = 'waiting' | 'working' | 'needs_you' | 'ready' | 'done';

/** Why a needs_you job is waiting. */
export type WaitingOn = 'question' | 'permission' | 'answer' | 'interrupted' | 'stalled' | 'error';

export interface JobRepo {
  fullName: string;
  name: string;
  baseBranch: 'main' | 'master';
}

export interface Job {
  id: string;
  taskId: string;
  slug: string;
  title: string;
  prompt: string;
  repos: JobRepo[];
  status: JobStatus;
  waitingOn: WaitingOn | null;
  note: string;
  /** The last final reply, without its status line. */
  evidence?: string;
  outcome?: 'accepted' | 'cancelled';
  /** Task folder; `directory` is where the session is opened. */
  root: string;
  directory: string;
  prepared: boolean;
  /** Where a leftover folder was moved, relative to the job root. */
  keptFolder?: string;
  sessionId: string | null;
  /** Prompt to send on the next start. Null once OpenCode has accepted it. */
  nextPrompt: string | null;
  /** Queue order: 0 "do next", 1 re-queued, 2 new; oldest first within a tier. */
  tier: 0 | 1 | 2;
  queuedAt: number;
  /** Assistant messages that existed when the current prompt was sent. */
  seenReplies: number;
  attempt: number;
  createdAt: string;
  updatedAt: string;
  statusSince: string;
}

export interface CreateJobInput {
  taskId?: unknown;
  slug?: unknown;
  title?: unknown;
  prompt?: unknown;
  repos?: unknown;
}

const TASK_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

function required(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, `${field} must be 1-${max} characters.`);
  }
  return value.trim();
}

export function validateJobInput(input: CreateJobInput) {
  if (!input || typeof input !== 'object') throw new HttpError(400, 'Invalid job.');
  const taskId = required(input.taskId, 'taskId', 64);
  if (!TASK_PATTERN.test(taskId)) throw new HttpError(400, 'Invalid taskId.');
  const slug = required(input.slug, 'slug', 40);
  if (!SLUG_PATTERN.test(slug)) throw new HttpError(400, 'Invalid slug.');
  const prompt = required(input.prompt, 'prompt', 20_000);
  const title = input.title === undefined ? slug : required(input.title, 'title', 120);
  if (!Array.isArray(input.repos) || input.repos.length < 1 || input.repos.length > 6) {
    throw new HttpError(400, 'A job needs 1-6 repositories.');
  }
  const repos: JobRepo[] = input.repos.map((value: unknown) => {
    const entry = (value ?? {}) as { fullName?: unknown; baseBranch?: unknown };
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
  return { taskId, slug, title, prompt, repos };
}
