export interface LedgerListFilter {
  status?: string;
  repo?: string;
  backlogTaskId?: string;
  sessionId?: string;
  workspaceId?: string;
  limit?: number;
}

export interface LedgerApiDeps {
  readJson(path: string): Promise<unknown>;
  writeJson(method: 'POST' | 'PATCH', path: string, payload: unknown): Promise<unknown>;
}

function query(filter: LedgerListFilter): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

export function createLedgerApi(deps: LedgerApiDeps) {
  return {
    listSessions(filter: LedgerListFilter = {}) {
      return deps.readJson(`/api/agent/ledger/sessions${query(filter)}`);
    },
    getSession(id: string) {
      return deps.readJson(`/api/agent/ledger/sessions/${encodeURIComponent(id)}`);
    },
    writeSession(input: Record<string, unknown>) {
      return deps.writeJson('POST', '/api/agent/ledger/sessions', input);
    },
    updateSession(id: string, patch: Record<string, unknown>) {
      return deps.writeJson('PATCH', `/api/agent/ledger/sessions/${encodeURIComponent(id)}`, patch);
    },
    listTasks(filter: LedgerListFilter = {}) {
      return deps.readJson(`/api/agent/ledger/tasks${query(filter)}`);
    },
    getTask(id: string) {
      return deps.readJson(`/api/agent/ledger/tasks/${encodeURIComponent(id)}`);
    },
    writeTask(input: Record<string, unknown>) {
      return deps.writeJson('POST', '/api/agent/ledger/tasks', input);
    },
    updateTask(id: string, patch: Record<string, unknown>) {
      return deps.writeJson('PATCH', `/api/agent/ledger/tasks/${encodeURIComponent(id)}`, patch);
    },
    /** Chats and tasks are many-to-many; claim before changing a task's code. */
    share(action: 'link' | 'claim' | 'release', id: string, sessionId: string) {
      return deps.writeJson('POST', `/api/agent/ledger/tasks/${encodeURIComponent(id)}/${action}`, { sessionId });
    },
    updateSummary(id: string, summary: string, extra: Record<string, unknown> = {}) {
      return deps.writeJson('PATCH', `/api/agent/ledger/tasks/${encodeURIComponent(id)}/summary`, { summary, ...extra });
    },
  };
}
