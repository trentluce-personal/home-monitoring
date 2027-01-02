import { randomUUID } from 'node:crypto';
import type { AgentHostJob, AgentHostJobInput } from './agent-host.ts';
import { HttpError } from './validation.ts';

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, `${field} must be 1-${max} characters.`);
  }
  return value.trim();
}

/** Turns the board's form into the agent host's job request. The host validates names again. */
export function jobInput(value: unknown): AgentHostJobInput {
  const input = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const title = text(input.title, 'Title', 120);
  const prompt = text(input.prompt, 'Instructions', 20_000);
  if (!Array.isArray(input.repos) || input.repos.length < 1 || input.repos.length > 6) {
    throw new HttpError(400, 'Give 1-6 repositories.');
  }
  const repos = input.repos.map(repo => ({ fullName: text(repo, 'Repository', 140) }));
  if (repos.some(repo => !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo.fullName))) {
    throw new HttpError(400, 'Repositories must look like owner/name.');
  }
  const taskId = input.taskId === undefined || input.taskId === '' ? randomUUID() : text(input.taskId, 'Task ID', 64);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(taskId)) throw new HttpError(400, 'Invalid task ID.');
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'job';
  return { taskId, slug, title, prompt, repos };
}

export function jobAnswer(value: unknown): { text: string } {
  return { text: text((value as { text?: unknown } | null)?.text, 'Answer', 20_000) };
}

/** What the browser may see: no prompts, host paths or session ids. */
export function jobView(job: AgentHostJob) {
  return {
    id: job.id,
    taskId: job.taskId,
    title: job.title,
    status: job.status,
    waitingOn: job.waitingOn,
    outcome: job.outcome ?? null,
    note: job.note,
    evidence: job.evidence ?? '',
    branch: `agent/${job.taskId}/${job.slug}`,
    repos: job.repos.map(repo => repo.fullName),
    createdAt: job.createdAt,
    statusSince: job.statusSince,
  };
}
