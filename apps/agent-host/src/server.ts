import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AgentHostConfig } from './config.ts';
import { Docker } from './docker.ts';
import { HttpError, json, readJson } from './http.ts';
import type { ChatController } from './chats/controller.ts';
import { createChatController, handleChats } from './chats/index.ts';
import { parseLogLines, readOpencodeLog, validateWorkspaceId } from './logs.ts';
import { proxyHttp, proxyUpgrade } from './proxy.ts';
import {
  DockerWorkspaceService,
  type CreateWorkspaceInput,
  type WorkspaceService,
} from './workspaces.ts';

export interface AgentHostDependencies {
  docker?: Docker;
  service?: WorkspaceService;
  chats?: ChatController | null;
}

export interface AgentHostServer {
  server: Server;
  service: WorkspaceService;
  docker: Docker;
  chats: ChatController | null;
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization ?? '';
  const match = /^Bearer (.+)$/i.exec(header);
  if (!match) return false;
  const provided = Buffer.from(match[1]!);
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function basic(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
}

function unauthorized(response: ServerResponse): void {
  response.writeHead(401, {
    'Content-Type': 'application/json; charset=utf-8',
    'WWW-Authenticate': 'Bearer',
  });
  response.end(JSON.stringify({ error: 'Unauthorized.' }));
}

export function createAgentHostServer(
  config: AgentHostConfig,
  dependencies: AgentHostDependencies = {},
): AgentHostServer {
  const docker = dependencies.docker ?? new Docker();
  const service = dependencies.service ?? new DockerWorkspaceService(docker, config);
  const chats = dependencies.chats === undefined ? createChatController(config) : dependencies.chats;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!authorized(request, config.token)) {
      unauthorized(response);
      return;
    }

    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = request.method ?? 'GET';

    try {
      if (path === '/healthz' && method === 'GET') {
        const available = await docker.available();
        const workspaces = available ? (await service.list()).length : 0;
        json(response, 200, { ok: available, docker: available, workspaces });
        return;
      }

      if (chats && await handleChats(chats, request, response, path)) return;

      if (path === '/workspaces' && method === 'GET') {
        json(response, 200, { workspaces: await service.list() });
        return;
      }

      if (path === '/workspaces' && method === 'POST') {
        const payload = await readJson(request) as CreateWorkspaceInput;
        json(response, 201, { workspace: await service.create(payload) });
        return;
      }

      const logMatch = /^\/workspaces\/([^/]+)\/logs\/opencode$/.exec(path);
      if (logMatch) {
        if (method !== 'GET') throw new HttpError(404, 'Not found.');
        let id: string;
        try {
          id = validateWorkspaceId(decodeURIComponent(logMatch[1]!));
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(400, 'Invalid workspace id.');
        }
        const lines = parseLogLines(url.searchParams.get('lines'));
        // Validate the id against the workspace store first; the file read is
        // independent of container state so stopped workspaces still work.
        await service.get(id);
        const log = await readOpencodeLog(config.workspaceRoot, id, lines);
        if (!log) throw new HttpError(404, 'OpenCode log not found for this workspace.');
        json(response, 200, { log });
        return;
      }

      const workspaceMatch = /^\/workspaces\/([^/]+)(?:\/(start|stop|restart|refresh))?$/.exec(path);
      if (workspaceMatch) {
        const id = workspaceMatch[1]!;
        const action = workspaceMatch[2];
        if (method === 'GET' && !action) {
          json(response, 200, { workspace: await service.get(id) });
          return;
        }
        if (method === 'POST' && action === 'start') {
          json(response, 200, { workspace: await service.start(id) });
          return;
        }
        if (method === 'POST' && action === 'stop') {
          json(response, 200, { workspace: await service.stop(id) });
          return;
        }
        if (method === 'POST' && action === 'restart') {
          json(response, 200, { workspace: await service.restart(id) });
          return;
        }
        if (method === 'POST' && action === 'refresh') {
          json(response, 200, await service.refresh(id));
          return;
        }
        if (method === 'DELETE' && !action) {
          await service.remove(id);
          response.writeHead(204);
          response.end();
          return;
        }
      }

      const agentMatch = /^\/api\/agents\/([^/]+)(\/.*)?$/.exec(path);
      if (agentMatch) {
        const resolved = await service.resolve(agentMatch[1]!);
        proxyHttp(request, response, `${agentMatch[2] ?? '/'}${url.search}`, {
          host: '127.0.0.1',
          port: resolved.view.opencodePort,
          headers: { authorization: basic(resolved.password) },
          stripOrigin: true,
        });
        return;
      }

      const previewMatch = /^\/preview\/([^/]+)(\/.*)?$/.exec(path);
      if (previewMatch) {
        const view = await service.get(previewMatch[1]!);
        if (view.status !== 'running' || view.previewPort <= 0) {
          throw new HttpError(409, 'Preview is not running.');
        }
        proxyHttp(request, response, `${previewMatch[2] ?? '/'}${url.search}`, {
          host: '127.0.0.1',
          port: view.previewPort,
        });
        return;
      }

      throw new HttpError(404, 'Not found.');
    } catch (error) {
      if (error instanceof HttpError) {
        json(response, error.status, { error: error.message });
        return;
      }
      console.error('agent-host request failed:', error);
      json(response, 500, { error: 'Internal server error.' });
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  server.on('upgrade', (request, socket, head) => {
    if (!authorized(request, config.token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;
    void (async () => {
      try {
        const agentMatch = /^\/api\/agents\/([^/]+)(\/.*)?$/.exec(path);
        if (agentMatch) {
          const resolved = await service.resolve(agentMatch[1]!);
          proxyUpgrade(request, socket, head, `${agentMatch[2] ?? '/'}${url.search}`, {
            host: '127.0.0.1',
            port: resolved.view.opencodePort,
            headers: { authorization: basic(resolved.password) },
            stripOrigin: true,
          });
          return;
        }
        const previewMatch = /^\/preview\/([^/]+)(\/.*)?$/.exec(path);
        if (previewMatch) {
          const view = await service.get(previewMatch[1]!);
          if (view.status !== 'running' || view.previewPort <= 0) {
            throw new HttpError(409, 'Preview is not running.');
          }
          proxyUpgrade(request, socket, head, `${previewMatch[2] ?? '/'}${url.search}`, {
            host: '127.0.0.1',
            port: view.previewPort,
          });
          return;
        }
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
      } catch {
        socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        socket.destroy();
      }
    })();
  });

  return { server, service, docker, chats };
}
