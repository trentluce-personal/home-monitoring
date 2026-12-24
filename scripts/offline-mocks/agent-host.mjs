import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  MockHttpError,
  bearerAuthorized,
  readJson,
  requestUrl,
  sendJson,
  sendText,
  unauthorized,
} from './shared.mjs';

export const DEMO_WORKSPACE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEMO_TASK_ID = '77777777-7777-4777-8777-777777777771';
const DEMO_TASK_SLUG = 'offline-demo';
const DEMO_BRANCH = `agent/${DEMO_TASK_ID}/${DEMO_TASK_SLUG}`;
const DEMO_REPO = 'trentluce-personal/home-monitoring';
const DEMO_FIXED_MS = Date.parse('2026-12-01T00:00:00.000Z');

const DEFAULT_MODEL = {
  id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
  providerID: 'deepinfra',
  modelID: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
  name: 'DeepSeek V4.1 Flash',
};

const PROVIDERS = {
  providers: [
    {
      id: 'deepinfra',
      name: 'DeepInfra',
      models: {
        'deepseek-ai/DeepSeek-V4.1-Flash-1017': {
          id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
          modelID: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
          name: 'DeepSeek V4.1 Flash',
          providerID: 'deepinfra',
        },
        'deepseek-ai/DeepSeek-V4-Flash-0731': {
          id: 'deepseek-ai/DeepSeek-V4-Flash-0731',
          modelID: 'deepseek-ai/DeepSeek-V4-Flash-0731',
          name: 'DeepSeek V4 Flash',
          providerID: 'deepinfra',
        },
      },
    },
    {
      id: 'github-copilot',
      name: 'GitHub Copilot',
      models: {
        'gpt-6.1-sol': { id: 'gpt-6.1-sol', modelID: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', providerID: 'github-copilot' },
      },
    },
    {
      id: 'openai',
      name: 'OpenAI',
      models: {
        'gpt-5': { id: 'gpt-5', modelID: 'gpt-5', name: 'GPT-5', providerID: 'openai' },
      },
    },
  ],
  default: { deepinfra: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' },
};

function repoName(fullName) {
  return fullName.split('/')[1] ?? fullName;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function sessionPayload(session) {
  return {
    id: session.id,
    title: session.title,
    model: session.model,
    time: session.time,
  };
}

export function createAgentHostMock({ token = 'offline-agent-token' } = {}) {
  const workspaces = new Map();
  const sessions = new Map();
  const messages = new Map();
  const sseClients = new Set();
  const state = { workspaces, sessions, messages, sseClients };
  let workspaceSequence = 0;
  let sessionSequence = 1;
  let messageSequence = 2;
  let ptySequence = 0;

  function allocatePorts() {
    const base = 41000 + workspaceSequence * 2;
    return { opencodePort: base, previewPort: base + 1 };
  }

  function makeWorkspace(input, { id, fixedTime } = {}) {
    workspaceSequence += 1;
    const workspaceId = id ?? randomUUID();
    const reposInput = Array.isArray(input.repos) && input.repos.length
      ? input.repos
      : input.repo && typeof input.repo === 'object' && typeof input.repo.fullName === 'string'
        ? [input.repo]
        : [];
    const repos = reposInput
      .filter((repo) => repo && typeof repo === 'object' && typeof repo.fullName === 'string' && repo.fullName.trim())
      .map((repo) => {
        const fullName = repo.fullName.trim();
        const branch = typeof repo.branch === 'string' && repo.branch.trim() ? repo.branch.trim() : 'main';
        const folder = typeof repo.folder === 'string' && repo.folder.trim()
          ? repo.folder.trim()
          : `/workspace/${repoName(fullName)}`;
        return { fullName, branch, folder };
      });
    const requestedHarness = typeof input.harnessRepo === 'string' && input.harnessRepo.trim()
      ? input.harnessRepo.trim()
      : typeof input.repo?.fullName === 'string' && input.repo.fullName.trim()
        ? input.repo.fullName.trim()
        : null;
    const harness = repos.find((repo) => repo.fullName === requestedHarness) ?? repos[0] ?? null;
    const nameSource = typeof input.name === 'string' && input.name.trim()
      ? input.name.trim()
      : typeof input.taskSlug === 'string' && input.taskSlug.trim()
        ? input.taskSlug.trim()
        : harness ? repoName(harness.fullName) : 'workspace';
    const name = nameSource.slice(0, 80);
    const ports = allocatePorts();
    const now = fixedTime ?? new Date().toISOString();
    return {
      id: workspaceId,
      name,
      containerName: `forge-agent-${workspaceId}`,
      status: 'running',
      folder: harness?.folder ?? '/workspace',
      repoFullName: harness?.fullName ?? null,
      repoBranch: harness?.branch ?? null,
      repos,
      harnessRepoFullName: harness?.fullName ?? null,
      harnessRepoBranch: harness?.branch ?? null,
      taskId: typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : null,
      taskSlug: typeof input.taskSlug === 'string' && input.taskSlug.trim() ? input.taskSlug.trim() : null,
      opencodePort: ports.opencodePort,
      previewPort: ports.previewPort,
      createdAt: now,
      updatedAt: now,
    };
  }

  function seedDemo() {
    const workspace = makeWorkspace({
      name: DEMO_TASK_SLUG,
      repos: [{ fullName: DEMO_REPO, branch: DEMO_BRANCH, folder: '/workspace/home-monitoring' }],
      harnessRepo: DEMO_REPO,
      taskId: DEMO_TASK_ID,
      taskSlug: DEMO_TASK_SLUG,
    }, { id: DEMO_WORKSPACE_ID, fixedTime: '2026-12-01T00:00:00.000Z' });
    workspaces.set(DEMO_WORKSPACE_ID, workspace);
    const session = {
      id: 's1',
      title: 'Offline demo chat',
      model: DEFAULT_MODEL,
      time: { created: DEMO_FIXED_MS, updated: DEMO_FIXED_MS },
    };
    sessions.set(DEMO_WORKSPACE_ID, new Map([['s1', session]]));
    messages.set('s1', [
      {
        info: { id: 'm1', sessionID: 's1', role: 'user', time: { created: DEMO_FIXED_MS } },
        parts: [{ id: 'p1', type: 'text', messageID: 'm1', sessionID: 's1', text: 'Show me the offline demo.' }],
      },
      {
        info: {
          id: 'm2',
          sessionID: 's1',
          role: 'assistant',
          model: DEFAULT_MODEL,
          time: { created: DEMO_FIXED_MS + 1, completed: DEMO_FIXED_MS + 1 },
        },
        parts: [{
          id: 'p2',
          type: 'text',
          messageID: 'm2',
          sessionID: 's1',
          text: 'The offline mock agent host is ready. Workspaces, sessions, chat, logs, and preview are local demo data; no Docker or external model calls are made.',
        }],
      },
    ]);
  }

  seedDemo();

  function requireWorkspace(id) {
    const workspace = workspaces.get(id);
    if (!workspace) throw new MockHttpError(404, 'not-found', 'Workspace not found.');
    return workspace;
  }

  function workspaceSessions(workspaceId) {
    if (!sessions.has(workspaceId)) sessions.set(workspaceId, new Map());
    return sessions.get(workspaceId);
  }

  function requireSession(workspaceId, sessionId) {
    const session = workspaceSessions(workspaceId).get(sessionId);
    if (!session) throw new MockHttpError(404, 'not-found', 'Session not found.');
    return session;
  }

  function broadcast(workspaceId, event) {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      if (client.workspaceId !== workspaceId) continue;
      try {
        client.response.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function openSse(request, response, workspaceId) {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.write('retry: 3000\n\n');
    response.write(`data: ${JSON.stringify({ type: 'server.connected', properties: {} })}\n\n`);
    const client = { response, workspaceId };
    sseClients.add(client);
    const heartbeat = setInterval(() => {
      try { response.write(': ping\n\n'); } catch { /* closed */ }
    }, 15_000);
    heartbeat.unref?.();
    const cleanup = () => {
      clearInterval(heartbeat);
      sseClients.delete(client);
    };
    request.on('close', cleanup);
    response.on('close', cleanup);
    response.on('error', cleanup);
  }

  function createSession(workspace, body) {
    if (workspace.status !== 'running') throw new MockHttpError(409, 'workspace-stopped', 'Workspace is not running.');
    sessionSequence += 1;
    const now = Date.now();
    const session = {
      id: `s${sessionSequence}`,
      title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : 'New session',
      model: DEFAULT_MODEL,
      time: { created: now, updated: now },
    };
    workspaceSessions(workspace.id).set(session.id, session);
    messages.set(session.id, []);
    return session;
  }

  function prompt(workspace, session, body) {
    if (workspace.status !== 'running') throw new MockHttpError(409, 'workspace-stopped', 'Workspace is not running.');
    const parts = Array.isArray(body.parts) ? body.parts : [];
    const text = parts
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
      .trim() || 'Hello';
    const now = Date.now();
    messageSequence += 1;
    const userMessageId = `m${messageSequence}`;
    const userPartId = `p${messageSequence}`;
    messageSequence += 1;
    const assistantMessageId = `m${messageSequence}`;
    const assistantPartId = `p${messageSequence}`;
    const userMessage = {
      info: { id: userMessageId, sessionID: session.id, role: 'user', time: { created: now } },
      parts: [{ id: userPartId, type: 'text', messageID: userMessageId, sessionID: session.id, text }],
    };
    const reply = `Offline mock reply: I received "${text.slice(0, 200)}". This response is generated locally by the offline mock agent host; no model or network call was made.`;
    const assistantMessage = {
      info: {
        id: assistantMessageId,
        sessionID: session.id,
        role: 'assistant',
        model: session.model ?? DEFAULT_MODEL,
        time: { created: now + 1, completed: now + 1 },
      },
      parts: [{ id: assistantPartId, type: 'text', messageID: assistantMessageId, sessionID: session.id, text: reply }],
    };
    messages.set(session.id, [...(messages.get(session.id) ?? []), userMessage, assistantMessage]);
    const updated = {
      ...session,
      title: !session.title || /^New session\b/.test(session.title)
        ? text.replace(/\s+/g, ' ').slice(0, 48) || 'New chat'
        : session.title,
      time: { ...session.time, updated: now + 2 },
    };
    workspaceSessions(workspace.id).set(session.id, updated);
    broadcast(workspace.id, { type: 'session.status', properties: { sessionID: session.id, status: { type: 'busy' } } });
    broadcast(workspace.id, { type: 'message.updated', properties: { info: userMessage.info } });
    broadcast(workspace.id, { type: 'message.part.updated', properties: { part: userMessage.parts[0] } });
    broadcast(workspace.id, { type: 'message.updated', properties: { info: assistantMessage.info } });
    broadcast(workspace.id, { type: 'message.part.updated', properties: { part: assistantMessage.parts[0] } });
    broadcast(workspace.id, { type: 'session.updated', properties: { info: updated } });
    const timer = setTimeout(() => {
      broadcast(workspace.id, { type: 'session.status', properties: { sessionID: session.id, status: { type: 'idle' } } });
      broadcast(workspace.id, { type: 'session.idle', properties: { sessionID: session.id } });
    }, 25);
    timer.unref?.();
    return updated;
  }

  function logPayload(workspaceId, requestedLines) {
    const lines = [
      `2026-12-01T00:00:00Z INFO service=agent-host workspace=${workspaceId} offline mock ready`,
      `2026-12-01T00:00:01Z INFO service=session model=${DEFAULT_MODEL.id}`,
      '2026-12-01T00:00:02Z INFO service=preview preview server ready',
    ];
    const selected = lines.slice(-requestedLines);
    return {
      lines: selected,
      lineCount: selected.length,
      requestedLines,
      maxLines: 500,
      maxBytes: 262_144,
      truncated: false,
      truncatedBy: null,
      empty: selected.length === 0,
    };
  }

  async function handleAgentApi(workspace, subpath, url, request, response, method) {
    if ((subpath === '/global/health' || subpath === '/health') && method === 'GET') {
      sendJson(response, 200, { healthy: true });
      return;
    }
    if (subpath === '/config/providers' && method === 'GET') {
      sendJson(response, 200, PROVIDERS);
      return;
    }
    if (subpath === '/question' && method === 'GET') {
      sendJson(response, 200, []);
      return;
    }
    if (/^\/question\/[^/]+\/(reply|reject)$/.test(subpath) && method === 'POST') {
      sendJson(response, 200, true);
      return;
    }
    if (subpath === '/event' && method === 'GET') {
      openSse(request, response, workspace.id);
      return;
    }
    if (subpath === '/session/status' && method === 'GET') {
      sendJson(response, 200, {});
      return;
    }
    if (subpath === '/session' && method === 'GET') {
      if (workspace.status !== 'running') throw new MockHttpError(409, 'workspace-stopped', 'Workspace is not running.');
      const list = [...workspaceSessions(workspace.id).values()]
        .sort((a, b) => b.time.updated - a.time.updated)
        .map(sessionPayload);
      sendJson(response, 200, list);
      return;
    }
    if (subpath === '/session' && method === 'POST') {
      const body = await readJson(request);
      sendJson(response, 200, sessionPayload(createSession(workspace, body)));
      return;
    }
    const sessionMatch = /^\/session\/([^/]+)(?:\/(message|prompt_async|abort))?$/.exec(subpath);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const action = sessionMatch[2];
      if (!action && method === 'PATCH') {
        const body = await readJson(request);
        const session = requireSession(workspace.id, sessionId);
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : session.title;
        const updated = { ...session, title, time: { ...session.time, updated: Date.now() } };
        workspaceSessions(workspace.id).set(sessionId, updated);
        sendJson(response, 200, sessionPayload(updated));
        return;
      }
      if (!action && method === 'DELETE') {
        workspaceSessions(workspace.id).delete(sessionId);
        messages.delete(sessionId);
        sendJson(response, 200, true);
        return;
      }
      if (action === 'message' && method === 'GET') {
        requireSession(workspace.id, sessionId);
        sendJson(response, 200, messages.get(sessionId) ?? []);
        return;
      }
      if (action === 'prompt_async' && method === 'POST') {
        const session = requireSession(workspace.id, sessionId);
        prompt(workspace, session, await readJson(request));
        response.writeHead(204);
        response.end();
        return;
      }
      if (action === 'abort' && method === 'POST') {
        requireSession(workspace.id, sessionId);
        broadcast(workspace.id, { type: 'session.status', properties: { sessionID: sessionId, status: { type: 'idle' } } });
        broadcast(workspace.id, { type: 'session.idle', properties: { sessionID: sessionId } });
        sendJson(response, 200, true);
        return;
      }
    }
    if (subpath === '/pty' && method === 'POST') {
      ptySequence += 1;
      sendJson(response, 200, { id: `pty-${ptySequence}` });
      return;
    }
    if (/^\/pty\/[^/]+\/connect-token$/.test(subpath) && method === 'POST') {
      sendJson(response, 200, { ticket: 'offline-ticket' });
      return;
    }
    if (/^\/pty\/[^/]+$/.test(subpath) && (method === 'PUT' || method === 'DELETE')) {
      response.writeHead(204);
      response.end();
      return;
    }
    if (subpath === '/logs/opencode' && method === 'GET') {
      const lines = Number(url.searchParams.get('lines') ?? 200);
      sendJson(response, 200, { log: logPayload(workspace.id, Number.isInteger(lines) && lines > 0 ? Math.min(lines, 500) : 200) });
      return;
    }
    throw new MockHttpError(404, 'not-found', 'Not found.');
  }

  const server = createServer(async (request, response) => {
    const url = requestUrl(request);
    const path = url.pathname;
    const method = request.method ?? 'GET';
    try {
      if (!bearerAuthorized(request, token)) {
        sendJson(response, 401, { error: 'Unauthorized.' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }
      if (path === '/healthz' && method === 'GET') {
        sendJson(response, 200, { ok: true, docker: false, workspaces: workspaces.size });
        return;
      }
      if (path === '/workspaces' && method === 'GET') {
        sendJson(response, 200, { workspaces: [...workspaces.values()] });
        return;
      }
      if (path === '/workspaces' && method === 'POST') {
        const body = await readJson(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new MockHttpError(400, 'invalid-request', 'Workspace body must be an object.');
        }
        const workspace = makeWorkspace(body);
        workspaces.set(workspace.id, workspace);
        workspaceSessions(workspace.id);
        sendJson(response, 201, { workspace });
        return;
      }
      const logMatch = /^\/workspaces\/([^/]+)\/logs\/opencode$/.exec(path);
      if (logMatch && method === 'GET') {
        const id = decodeURIComponent(logMatch[1]);
        requireWorkspace(id);
        const rawLines = url.searchParams.get('lines');
        let lines = 200;
        if (rawLines !== null && rawLines !== '') {
          if (!/^\d+$/.test(rawLines) || Number(rawLines) < 1 || Number(rawLines) > 500) {
            throw new MockHttpError(400, 'invalid-lines', 'lines must be an integer between 1 and 500.');
          }
          lines = Number(rawLines);
        }
        sendJson(response, 200, { log: logPayload(id, lines) });
        return;
      }
      const workspaceMatch = /^\/workspaces\/([^/]+)(?:\/(start|stop))?$/.exec(path);
      if (workspaceMatch) {
        const id = decodeURIComponent(workspaceMatch[1]);
        const action = workspaceMatch[2];
        if (!action && method === 'GET') {
          sendJson(response, 200, { workspace: requireWorkspace(id) });
          return;
        }
        if (action === 'start' && method === 'POST') {
          const workspace = requireWorkspace(id);
          if (workspace.opencodePort <= 0 || workspace.previewPort <= 0) {
            const ports = allocatePorts();
            workspace.opencodePort = ports.opencodePort;
            workspace.previewPort = ports.previewPort;
          }
          workspace.status = 'running';
          workspace.updatedAt = new Date().toISOString();
          sendJson(response, 200, { workspace });
          return;
        }
        if (action === 'stop' && method === 'POST') {
          const workspace = requireWorkspace(id);
          workspace.status = 'stopped';
          workspace.opencodePort = 0;
          workspace.previewPort = 0;
          workspace.updatedAt = new Date().toISOString();
          sendJson(response, 200, { workspace });
          return;
        }
        if (!action && method === 'DELETE') {
          requireWorkspace(id);
          workspaces.delete(id);
          const workspaceSessionsMap = sessions.get(id);
          if (workspaceSessionsMap) {
            for (const sessionId of workspaceSessionsMap.keys()) messages.delete(sessionId);
            sessions.delete(id);
          }
          for (const client of [...sseClients]) {
            if (client.workspaceId === id) {
              try { client.response.end(); } catch { /* closed */ }
              sseClients.delete(client);
            }
          }
          response.writeHead(204);
          response.end();
          return;
        }
      }
      const agentMatch = /^\/api\/agents\/([^/]+)(\/.*)?$/.exec(path);
      if (agentMatch) {
        const workspace = requireWorkspace(decodeURIComponent(agentMatch[1]));
        await handleAgentApi(workspace, agentMatch[2] ?? '/', url, request, response, method);
        return;
      }
      const previewMatch = /^\/preview\/([^/]+)(?:\/.*)?$/.exec(path);
      if (previewMatch && (method === 'GET' || method === 'HEAD')) {
        const workspace = requireWorkspace(decodeURIComponent(previewMatch[1]));
        if (workspace.status !== 'running') {
          sendJson(response, 409, { error: 'Preview is not running.' });
          return;
        }
        const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Offline preview · ${escapeHtml(workspace.name)}</title></head>
<body>
<h1>Offline mock preview</h1>
<p>Workspace <strong>${escapeHtml(workspace.name)}</strong> is running in the local mock agent host.</p>
<p>This HTML is deterministic demo content served at /preview/${escapeHtml(workspace.id)}/.</p>
</body>
</html>
`;
        if (method === 'HEAD') {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          response.end();
        } else {
          sendText(response, 200, html, 'text/html; charset=utf-8');
        }
        return;
      }
      throw new MockHttpError(404, 'not-found', 'Not found.');
    } catch (error) {
      if (error instanceof MockHttpError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      console.error('offline agent-host mock failed:', error instanceof Error ? error.message : String(error));
      sendJson(response, 500, { error: 'Internal server error.' });
    }
  });

  server.on('upgrade', (request, socket) => {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  const close = () => {
    for (const client of sseClients) {
      try { client.response.end(); } catch { /* closed */ }
    }
    sseClients.clear();
  };

  return { server, state, close, demoWorkspaceId: DEMO_WORKSPACE_ID };
}
