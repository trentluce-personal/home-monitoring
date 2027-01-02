import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { AgentHostConfig } from '../config.ts';
import { HttpError, json, readJson } from '../http.ts';
import { ChatController } from './controller.ts';
import { TaskFolders } from './folders.ts';
import { httpOpenCodeClient } from './opencode.ts';
import { ChatStore } from './store.ts';

const GIB = 1024 ** 3;

/** Returns null unless central sessions are switched on. */
export function createChatController(config: AgentHostConfig): ChatController | null {
  const central = config.centralSessions;
  if (!central) return null;
  const password = central.passwordFile ? readFileSync(central.passwordFile, 'utf8').trim() : central.password;
  if (!password) throw new Error('The central OpenCode server password is empty.');
  return new ChatController({
    store: new ChatStore(join(central.root, '.records')),
    folders: new TaskFolders({
      root: central.root,
      repoCacheRoot: config.repoCacheRoot,
      githubToken: config.githubToken,
      minFreeDiskBytes: central.minFreeDiskGb * GIB,
      minFreeMemoryBytes: central.minFreeMemoryMb * 1024 ** 2,
    }),
    opencode: httpOpenCodeClient(central.url, password),
    maxActive: central.maxActive,
    stallMs: central.stallMinutes * 60_000,
  });
}

/** Handles `/chats` and `/task-folders` routes; the caller has already checked the bearer token. */
export async function handleChats(
  controller: ChatController,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
): Promise<boolean> {
  const method = request.method ?? 'GET';
  const body = async () => (await readJson(request) ?? {}) as { text?: unknown };
  const done = () => {
    response.writeHead(204);
    response.end();
    return true;
  };
  const send = (status: number, payload: unknown) => {
    json(response, status, payload);
    return true;
  };
  if (path === '/chats' && method === 'GET') return send(200, { chats: controller.list() });
  if (path === '/chats' && method === 'POST') return send(201, { chat: await controller.create(await body()) });
  if (path === '/chats/resume' && method === 'POST') return send(200, { chats: await controller.resumeInterrupted() });
  const folder = /^\/task-folders\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/.exec(path);
  if (folder && method === 'DELETE') {
    await controller.removeTaskFolder(folder[1]!);
    return done();
  }
  const match = /^\/chats\/([A-Za-z0-9-]+)(?:\/(messages|reply|tasks|stop|next))?$/.exec(path);
  if (!match) return false;
  const [, id, action] = match as unknown as [string, string, string | undefined];
  if (method === 'GET' && !action) return send(200, { chat: controller.get(id) });
  if (method === 'DELETE' && !action) {
    await controller.remove(id);
    return done();
  }
  if (method === 'GET' && action === 'messages') return send(200, { messages: await controller.messages(id) });
  if (method !== 'POST' || !action) throw new HttpError(404, 'Not found.');
  if (action === 'stop') return send(200, { chat: await controller.halt(id) });
  if (action === 'next') return send(200, { chat: await controller.doNext(id) });
  if (action === 'tasks') return send(200, { chat: await controller.addTask(id, await body()) });
  if (action === 'reply') return send(200, { chat: await controller.reply(id, await body()) });
  return send(200, { chat: await controller.send(id, (await body()).text) });
}
