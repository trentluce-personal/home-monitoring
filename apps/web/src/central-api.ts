import type { AgentQuestion, OpenCodeMessage } from './agent-workspaces-api';

export interface CentralChat {
  id: string;
  title: string;
  status: 'waiting' | 'working' | 'needs_you' | 'idle';
  waitingOn: string | null;
  note: string;
  sessionId: string | null;
  request: { kind: 'question' | 'permission'; id: string; questions: AgentQuestion['questions'] } | null;
  taskIds: string[];
  createdAt: string;
}

export interface NewCentralChat {
  title: string;
  message: string;
  taskIds: string[];
  newTask?: { title: string; repos: string[] };
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/central-chats${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the Forge server.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || `Request failed (${response.status}).`);
  }
  return response.json();
}

const chat = (id: string) => `/${encodeURIComponent(id)}`;

export const centralApi = {
  list: () => request<{ chats: CentralChat[] }>(''),
  get: (id: string) => request<{ chat: CentralChat; messages: OpenCodeMessage[] }>(chat(id)),
  create: (input: NewCentralChat) => request<{ chat: CentralChat }>('', input),
  send: (id: string, text: string) => request<{ chat: CentralChat }>(`${chat(id)}/messages`, { text }),
  reply: (id: string, reply: { answers: string[][] } | { permission: 'once' | 'reject' }) => (
    request<{ chat: CentralChat }>(`${chat(id)}/reply`, reply)
  ),
  stop: (id: string) => request<{ chat: CentralChat }>(`${chat(id)}/stop`, {}),
};
