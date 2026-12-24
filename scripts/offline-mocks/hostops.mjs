import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  MockHttpError,
  bearerAuthorized,
  nonBlankString,
  readJson,
  requestUrl,
  sendJson,
  unauthorized,
} from './shared.mjs';

const HOSTS = ['app-host', 'agent-host'];

const UNITS = {
  'app-host': [
    { unit: 'forge.service', description: 'The Forge API', activeState: 'active', subState: 'running', restartAllowed: false },
    { unit: 'forge-dev.service', description: 'The Forge dev environment', activeState: 'active', subState: 'running', restartAllowed: false },
    { unit: 'forge-mcp.service', description: 'Forge MCP server', activeState: 'active', subState: 'running', restartAllowed: true },
    { unit: 'forge-mcp-dev.service', description: 'Forge MCP dev server', activeState: 'active', subState: 'running', restartAllowed: true },
    { unit: 'forge-release.service', description: 'Release control service', activeState: 'active', subState: 'running', restartAllowed: false },
    { unit: 'forge-agent-host-dev.service', description: 'Agent host dev bridge', activeState: 'active', subState: 'running', restartAllowed: true },
    { unit: 'forge-browser.service', description: 'Browser control service', activeState: 'active', subState: 'running', restartAllowed: false },
  ],
  'agent-host': [
    { unit: 'agent-host.service', description: 'Agent host control service', activeState: 'active', subState: 'running', restartAllowed: true },
    { unit: 'docker.service', description: 'Container runtime', activeState: 'active', subState: 'running', restartAllowed: false },
  ],
};

const LOG_WINDOWS = new Set(['15m', '1h', '6h', '24h', '7d']);

function unitKey(host, unit) {
  return `${host}/${unit}`;
}

function statusFingerprint(entry) {
  return createHash('sha256')
    .update(JSON.stringify({
      host: entry.host,
      unit: entry.unit,
      activeState: entry.activeState,
      subState: entry.subState,
      restartCount: entry.restartCount,
    }))
    .digest('hex')
    .slice(0, 32);
}

function unitStatus(entry) {
  return {
    host: entry.host,
    unit: entry.unit,
    ActiveState: entry.activeState,
    SubState: entry.subState,
    LoadState: 'loaded',
    FragmentPath: `/etc/systemd/system/${entry.unit}`,
    restartAllowed: entry.restartAllowed,
    restarts: entry.restartCount,
    checkedAt: entry.checkedAt,
  };
}

function logLines(entry, count) {
  const stamp = new Date().toISOString();
  const lines = [
    `${stamp} ${entry.unit}[100]: started ${entry.description} (offline mock)`,
    `${stamp} ${entry.unit}[100]: active (running) on ${entry.host}`,
    `${stamp} ${entry.unit}[100]: health probe ok`,
    `${stamp} ${entry.unit}[100]: serving loopback requests`,
    `${stamp} ${entry.unit}[100]: restart count ${entry.restartCount}`,
  ];
  if (entry.restartCount > 0) {
    lines.push(`${stamp} ${entry.unit}[100]: last restart completed (${entry.restartCount})`);
  }
  return lines.slice(-Math.max(1, Math.min(count, lines.length)));
}

export function createHostopsMock({ token = 'offline-hostops-token' } = {}) {
  const units = new Map();
  for (const host of HOSTS) {
    for (const unit of UNITS[host]) {
      const entry = {
        host,
        unit: unit.unit,
        description: unit.description,
        activeState: unit.activeState,
        subState: unit.subState,
        restartAllowed: unit.restartAllowed,
        restartCount: 0,
        checkedAt: '2026-12-01T00:00:00.000Z',
      };
      units.set(unitKey(host, unit.unit), entry);
    }
  }
  const state = { units, results: new Map() };

  function requireUnit(host, unit) {
    if (!HOSTS.includes(host)) throw new MockHttpError(400, 'invalid-host', 'host must be an allowlisted host.');
    const entry = units.get(unitKey(host, unit));
    if (!entry) throw new MockHttpError(404, 'unit-not-found', `Unit ${unit} was not found on ${host}.`);
    return entry;
  }

  function inventory() {
    return {
      ok: true,
      hosts: HOSTS.map((host) => ({
        host,
        units: [...units.values()]
          .filter((entry) => entry.host === host)
          .map((entry) => ({
            unit: entry.unit,
            description: entry.description,
            activeState: entry.activeState,
            subState: entry.subState,
            restartAllowed: entry.restartAllowed,
          })),
      })),
    };
  }

  function status(host, unit) {
    const entry = requireUnit(host, unit);
    return {
      ok: true,
      host: entry.host,
      unit: entry.unit,
      fingerprint: statusFingerprint(entry),
      status: unitStatus(entry),
    };
  }

  function logs(host, unit, linesValue, sinceValue) {
    const entry = requireUnit(host, unit);
    const lines = linesValue === null || linesValue === undefined || linesValue === ''
      ? 100
      : Number(linesValue);
    if (!Number.isInteger(lines) || lines < 1 || lines > 500) {
      throw new MockHttpError(400, 'invalid-lines', 'lines must be an integer between 1 and 500.');
    }
    const since = sinceValue === null || sinceValue === undefined || sinceValue === ''
      ? '1h'
      : sinceValue;
    if (!LOG_WINDOWS.has(since)) {
      throw new MockHttpError(400, 'invalid-since', 'since must be one of 15m, 1h, 6h, 24h, 7d.');
    }
    const output = logLines(entry, lines);
    const text = output.join('\n');
    return {
      ok: true,
      host: entry.host,
      unit: entry.unit,
      lines: output.length,
      since,
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      truncated: false,
    };
  }

  function restart(host, unit, requestId, approvalId) {
    const entry = requireUnit(host, unit);
    const reqId = nonBlankString(requestId, 'requestId', 200);
    nonBlankString(approvalId, 'approvalId', 200);
    if (!entry.restartAllowed) {
      throw new MockHttpError(403, 'unit-not-allowed', `Unit ${unit} is not allowed to restart.`);
    }
    entry.restartCount += 1;
    entry.checkedAt = new Date().toISOString();
    const result = {
      ok: true,
      host: entry.host,
      unit: entry.unit,
      restarted: true,
      status: unitStatus(entry),
    };
    state.results.set(reqId, {
      requestId: reqId,
      operation: 'restart',
      status: 'succeeded',
      result,
      error: null,
      finishedAt: new Date().toISOString(),
    });
    return result;
  }

  function errorBody(code, message) {
    return { ok: false, error: { code, message } };
  }

  const server = createServer(async (request, response) => {
    const url = requestUrl(request);
    const path = url.pathname;
    const method = request.method ?? 'GET';
    try {
      if (path === '/healthz') {
        if (method !== 'GET') throw new MockHttpError(405, 'method-not-allowed', 'Method not allowed.');
        sendJson(response, 200, { ok: true, service: 'forge-hostops-offline-mock' });
        return;
      }
      if (!bearerAuthorized(request, token)) {
        unauthorized(response);
        return;
      }
      if (path === '/inventory' && method === 'GET') {
        sendJson(response, 200, inventory());
        return;
      }
      if (path === '/status' && method === 'GET') {
        const host = url.searchParams.get('host') ?? '';
        const unit = url.searchParams.get('unit') ?? '';
        sendJson(response, 200, status(host, unit));
        return;
      }
      if (path === '/logs' && method === 'GET') {
        const host = url.searchParams.get('host') ?? '';
        const unit = url.searchParams.get('unit') ?? '';
        sendJson(response, 200, logs(host, unit, url.searchParams.get('lines'), url.searchParams.get('since')));
        return;
      }
      if (path === '/restart' && method === 'POST') {
        const body = await readJson(request);
        const host = typeof body.host === 'string' ? body.host : '';
        const unit = typeof body.unit === 'string' ? body.unit : '';
        sendJson(response, 200, restart(host, unit, body.requestId, body.approvalId));
        return;
      }
      const resultMatch = /^\/results\/([^/]+)$/.exec(path);
      if (resultMatch && method === 'GET') {
        const id = decodeURIComponent(resultMatch[1]);
        const stored = state.results.get(id);
        if (!stored) throw new MockHttpError(404, 'result-not-found', 'Result not found.');
        sendJson(response, 200, stored);
        return;
      }
      throw new MockHttpError(404, 'not-found', 'Not found.');
    } catch (error) {
      if (error instanceof MockHttpError) {
        sendJson(response, error.status, errorBody(error.code, error.message));
        return;
      }
      console.error('offline hostops mock failed:', error instanceof Error ? error.message : String(error));
      sendJson(response, 500, errorBody('internal', 'Internal server error.'));
    }
  });

  return { server, state };
}
