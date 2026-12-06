import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { AgentWorkspace, AgentWorkspaceCreate, AgentWorkspacePatch, AgentWorkspaceStore } from '../src/backlog-store.ts';
import type { AgentHostWorkspace } from '../src/agent-host.ts';
import { HttpError } from '../src/validation.ts';

export async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

export function close(server: Server): void {
  server.closeAllConnections();
  server.close();
}

export class FakeAgentStore implements AgentWorkspaceStore {
  records = new Map<string, AgentWorkspace>();

  async list(): Promise<AgentWorkspace[]> {
    return [...this.records.values()];
  }

  async get(id: string): Promise<AgentWorkspace> {
    const record = this.records.get(id);
    if (!record) throw new HttpError(404, 'Agent workspace not found.');
    return record;
  }

  async create(input: AgentWorkspaceCreate): Promise<AgentWorkspace> {
    if ([...this.records.values()].some(record => record.name.toLowerCase() === input.name.toLowerCase())) {
      throw new HttpError(400, 'An agent workspace with that name already exists.');
    }
    const now = new Date().toISOString();
    const record: AgentWorkspace = { ...input, createdAt: now, updatedAt: now, lastOpenedAt: now };
    this.records.set(record.id, record);
    return record;
  }

  async update(id: string, patch: AgentWorkspacePatch): Promise<AgentWorkspace> {
    const record = await this.get(id);
    const updated = { ...record, ...patch, updatedAt: new Date().toISOString() };
    this.records.set(id, updated);
    return updated;
  }

  async remove(id: string): Promise<void> {
    if (!this.records.delete(id)) throw new HttpError(404, 'Agent workspace not found.');
  }
}

export interface FakeAgentHost {
  server: Server;
  state: { workspace: AgentHostWorkspace; removed: boolean };
}

export function fakeAgentHost(token: string, id = randomUUID()): FakeAgentHost {
  const state: { workspace: AgentHostWorkspace; removed: boolean } = {
    workspace: {
      id,
      name: 'demo',
      containerName: `forge-agent-${id}`,
      status: 'running',
      folder: '/workspace',
      repoFullName: null,
      repoBranch: null,
      opencodePort: 41000,
      previewPort: 41001,
    },
    removed: false,
  };
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401);
      response.end();
      return;
    }
    const url = request.url ?? '';
    response.setHeader('Content-Type', 'application/json');
    if (url === '/workspaces' && request.method === 'GET') {
      response.end(JSON.stringify({ workspaces: state.removed ? [] : [state.workspace] }));
      return;
    }
    if (url === '/workspaces' && request.method === 'POST') {
      response.writeHead(201);
      response.end(JSON.stringify({ workspace: state.workspace }));
      return;
    }
    if (url === `/workspaces/${state.workspace.id}` && request.method === 'GET') {
      if (state.removed) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      response.end(JSON.stringify({ workspace: state.workspace }));
      return;
    }
    if (url === `/workspaces/${state.workspace.id}/start` && request.method === 'POST') {
      state.workspace = { ...state.workspace, status: 'running' };
      response.end(JSON.stringify({ workspace: state.workspace }));
      return;
    }
    if (url === `/workspaces/${state.workspace.id}/stop` && request.method === 'POST') {
      state.workspace = { ...state.workspace, status: 'stopped', opencodePort: 0, previewPort: 0 };
      response.end(JSON.stringify({ workspace: state.workspace }));
      return;
    }
    if (url === `/workspaces/${state.workspace.id}` && request.method === 'DELETE') {
      state.removed = true;
      response.writeHead(204);
      response.end();
      return;
    }
    if (url.startsWith(`/api/agents/${state.workspace.id}/`)) {
      response.end(JSON.stringify({ healthy: true }));
      return;
    }
    if (url.startsWith(`/preview/${state.workspace.id}/`)) {
      response.setHeader('Content-Type', 'text/plain');
      response.end('preview');
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return { server, state };
}
