import type { AgentSessionStore } from './backlog-store.ts';

export interface AgentSessionService {
  created(workspaceId: string, session: { id: string; title?: string }): Promise<void>;
  renamed(workspaceId: string, id: string, title: string): Promise<void>;
  prompted(workspaceId: string, id: string, model: string | null): Promise<void>;
  removed(workspaceId: string, id: string): Promise<void>;
}

export function createAgentSessionService(store: AgentSessionStore | undefined): AgentSessionService {
  async function bestEffort(op: () => Promise<unknown> | undefined): Promise<void> {
    try {
      await op();
    } catch {
      // The session index is a side record; never fail the proxied request because of it.
    }
  }

  return {
    created: (workspaceId, session) => bestEffort(() => store?.upsert({
      workspaceId,
      id: session.id,
      ...(session.title ? { title: session.title } : {}),
    })),
    renamed: (workspaceId, id, title) => bestEffort(() => store?.rename(workspaceId, id, title)),
    prompted: (workspaceId, id, model) => bestEffort(() => store?.prompted(workspaceId, id, model)),
    removed: (workspaceId, id) => bestEffort(() => store?.remove(workspaceId, id)),
  };
}
