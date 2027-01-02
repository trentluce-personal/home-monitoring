// In-memory session ledger for API tests and the local central-sessions fixture.
import { randomUUID } from 'node:crypto';
import type {
  LedgerFilter, LedgerSession, LedgerSessionInput, LedgerTask, LedgerTaskInput, LedgerTaskPatch, SessionLedgerStore,
} from '../src/session-ledger.ts';
import { HttpError } from '../src/validation.ts';

export class MemoryLedger implements SessionLedgerStore {
  sessions = new Map<string, LedgerSession>();
  tasks = new Map<string, LedgerTask>();
  links = new Map<string, Set<string>>();

  async taskSessions(ids: string[]) {
    return new Map(ids.map(id => [id, [...this.links.get(id) ?? []]]));
  }

  async linkSession(taskId: string, sessionId: string) {
    this.links.set(taskId, (this.links.get(taskId) ?? new Set()).add(sessionId));
  }

  async claimEditor(taskId: string, sessionId: string) {
    const task = this.tasks.get(taskId)!;
    const holder = task.editorSessionId ? this.sessions.get(task.editorSessionId) : undefined;
    if (holder && holder.id !== sessionId && holder.status !== 'completed' && holder.status !== 'abandoned') return false;
    task.editorSessionId = sessionId;
    task.editorSince = new Date().toISOString();
    await this.linkSession(taskId, sessionId);
    return true;
  }

  async releaseEditor(taskId: string, sessionId: string | null) {
    const task = this.tasks.get(taskId)!;
    if (sessionId && task.editorSessionId !== sessionId) return;
    delete task.editorSessionId;
    delete task.editorSince;
  }

  private tasksFor(sessionId: string, filter: LedgerFilter = { limit: 50 }): LedgerTask[] {
    return [...this.tasks.values()]
      .filter(task => task.sessionId === sessionId || this.links.get(task.id)?.has(sessionId))
      .filter(task => !filter.status || task.status === filter.status)
      .filter(task => !filter.repo || task.repos.some(repo => repo.fullName === filter.repo))
      .filter(task => !filter.backlogTaskId || task.backlogTaskId === filter.backlogTaskId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private view(session: LedgerSession, filter: LedgerFilter = { limit: 50 }): LedgerSession {
    return { ...session, tasks: this.tasksFor(session.id, filter) };
  }

  async listSessions(filter: LedgerFilter = { limit: 50 }): Promise<LedgerSession[]> {
    return [...this.sessions.values()]
      .filter(session => !filter.status || session.status === filter.status)
      .filter(session => !filter.sessionId || session.id === filter.sessionId)
      .filter(session => !filter.workspaceId || session.workspaceId === filter.workspaceId)
      .map(session => this.view(session, filter))
      .filter(session => (!filter.repo && !filter.backlogTaskId) || session.tasks!.length > 0)
      .slice(0, filter.limit)
      .map(session => ({ ...session, tasks: session.tasks!.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }));
  }

  async getSession(id: string): Promise<LedgerSession> {
    const session = this.sessions.get(id);
    if (!session) throw new HttpError(404, 'Session not found.');
    return this.view(session);
  }

  async upsertSession(input: LedgerSessionInput): Promise<LedgerSession> {
    const now = new Date().toISOString();
    const existing = this.sessions.get(input.id);
    const endedAt = input.status === 'completed' || input.status === 'abandoned'
      ? input.endedAt ?? existing?.endedAt ?? now
      : null;
    const session: LedgerSession = {
      id: input.id,
      title: input.title,
      status: input.status,
      summary: input.summary,
      workspaceId: input.workspaceId,
      agent: input.agent,
      startedAt: input.startedAt ?? existing?.startedAt ?? now,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      endedAt,
      tasks: [],
    };
    this.sessions.set(session.id, session);
    return this.view(session);
  }

  async listTasks(filter: LedgerFilter = { limit: 50 }): Promise<LedgerTask[]> {
    return [...this.tasks.values()]
      .filter(task => !filter.status || task.status === filter.status)
      .filter(task => !filter.sessionId || task.sessionId === filter.sessionId)
      .filter(task => !filter.workspaceId || task.workspaceId === filter.workspaceId)
      .filter(task => !filter.backlogTaskId || task.backlogTaskId === filter.backlogTaskId)
      .filter(task => !filter.repo || task.repos.some(repo => repo.fullName === filter.repo))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, filter.limit);
  }

  async getTask(id: string): Promise<LedgerTask> {
    const task = [...this.tasks.values()].find(candidate => candidate.id === id || candidate.key === id);
    if (!task) throw new HttpError(404, 'Task not found.');
    return task;
  }

  async upsertTask(input: LedgerTaskInput): Promise<LedgerTask> {
    if (!this.sessions.has(input.sessionId)) throw new HttpError(404, 'Session not found. Write the session first.');
    const key = `${input.sessionId}:${input.slug}`;
    const existing = [...this.tasks.values()].find(task => task.id === input.id || task.key === key);
    const now = new Date().toISOString();
    const task: LedgerTask = {
      id: existing?.id ?? input.id ?? randomUUID(),
      key: existing?.key ?? key,
      sessionId: input.sessionId,
      slug: input.slug,
      title: input.title,
      status: input.status,
      summary: input.summary,
      backlogTaskId: input.backlogTaskId,
      workspaceId: input.workspaceId,
      blockers: input.blockers,
      repos: input.repos,
      branches: input.branches,
      pullRequests: input.pullRequests,
      artifacts: input.artifacts,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      endedAt: input.status === 'completed' || input.status === 'abandoned'
        ? existing?.endedAt ?? now
        : null,
      ...(existing?.editorSessionId ? { editorSessionId: existing.editorSessionId, editorSince: existing.editorSince } : {}),
    };
    await this.linkSession(task.id, input.sessionId);
    this.tasks.set(task.id, task);
    return task;
  }

  async updateTask(id: string, patch: LedgerTaskPatch): Promise<LedgerTask> {
    const existing = await this.getTask(id);
    return this.upsertTask({
      ...existing,
      ...patch,
      id: existing.id,
      sessionId: existing.sessionId,
    });
  }
}
