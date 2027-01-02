export interface SessionMessage {
  info: { role: string; time?: { completed?: number }; error?: { name?: string } };
  parts: Array<{ type: string; text?: string }>;
}

/** The part of the central OpenCode server the job controller depends on. */
export interface OpenCodeClient {
  createSession(directory: string, title: string): Promise<string>;
  prompt(directory: string, sessionId: string, text: string): Promise<void>;
  abort(directory: string, sessionId: string): Promise<void>;
  busy(directory: string, sessionId: string): Promise<boolean>;
  messages(directory: string, sessionId: string): Promise<SessionMessage[]>;
  /** Open questions and permission requests anywhere in the folder, subagents included. */
  pending(directory: string): Promise<{ question: boolean; permission: boolean }>;
  /** Latest update time of any session in the folder. */
  lastUpdated(directory: string): Promise<number>;
}

/**
 * A fresh central server installs its plugin package on first use and stops
 * answering meanwhile: about 145 s measured on agent-host. The calls that start
 * a job must outlast that; status polls stay short because they are repeated.
 */
export interface OpenCodeTimeouts {
  startMs: number;
  pollMs: number;
}

export function httpOpenCodeClient(
  baseUrl: string,
  password: string,
  timeouts: OpenCodeTimeouts = { startMs: 300_000, pollMs: 30_000 },
): OpenCodeClient {
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;

  // Every request names its folder: folders select settings, they are not a security boundary.
  async function call<T>(path: string, directory: string, body?: unknown, timeoutMs = timeouts.pollMs): Promise<T> {
    const url = new URL(path, baseUrl);
    url.searchParams.set('directory', directory);
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`OpenCode ${path} returned ${response.status}.`);
    return (text ? JSON.parse(text) : null) as T;
  }

  const session = (id: string) => `/session/${encodeURIComponent(id)}`;

  return {
    createSession: async (directory, title) => (
      await call<{ id: string }>('/session', directory, { title }, timeouts.startMs)
    ).id,
    prompt: async (directory, id, text) => {
      await call(`${session(id)}/prompt_async`, directory, { parts: [{ type: 'text', text }] }, timeouts.startMs);
    },
    abort: async (directory, id) => {
      await call(`${session(id)}/abort`, directory, {});
    },
    busy: async (directory, id) => Boolean((await call<Record<string, unknown>>('/session/status', directory))[id]),
    messages: (directory, id) => call<SessionMessage[]>(
      `${session(id)}/message`, directory, undefined, timeouts.startMs,
    ),
    pending: async directory => ({
      question: (await call<unknown[]>('/question', directory)).length > 0,
      permission: (await call<unknown[]>('/permission', directory)).length > 0,
    }),
    lastUpdated: async directory => Math.max(0, ...(await call<Array<{ time?: { updated?: number } }>>(
      '/session', directory,
    )).map(item => item.time?.updated ?? 0)),
  };
}
