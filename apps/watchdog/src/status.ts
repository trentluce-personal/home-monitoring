export interface AppStatus {
  ok: boolean | null;
  store: string | null;
  graph: string | null;
  environment: string | null;
  publicAccess: boolean | null;
}

export interface StatusProbe {
  reachable: boolean;
  httpStatus: number | null;
  body: AppStatus | null;
  healthy: boolean;
  graphDisconnected: boolean;
  reason: string;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function parseAppStatus(value: unknown): AppStatus | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return {
    ok: asBoolean(record.ok),
    store: asString(record.store),
    graph: asString(record.graph),
    environment: asString(record.environment),
    publicAccess: asBoolean(record.publicAccess),
  };
}

export function parseStatusResponse(httpStatus: number, raw: string): StatusProbe {
  let body: AppStatus | null = null;
  let parseFailure: 'invalid-json' | 'invalid-body' | null = null;
  if (raw.trim() !== '') {
    try {
      body = parseAppStatus(JSON.parse(raw));
      if (body === null) parseFailure = 'invalid-body';
    } catch {
      parseFailure = 'invalid-json';
    }
  }
  if (httpStatus !== 200) {
    return {
      reachable: true,
      httpStatus,
      body,
      healthy: false,
      graphDisconnected: body?.graph === 'disconnected',
      reason: `http-${httpStatus}`,
    };
  }
  if (parseFailure !== null) {
    return { reachable: true, httpStatus, body: null, healthy: false, graphDisconnected: false, reason: parseFailure };
  }
  if (body === null) {
    return { reachable: true, httpStatus, body: null, healthy: false, graphDisconnected: false, reason: 'empty-body' };
  }
  const healthy = body.ok === true && body.store === 'neo4j' && body.graph === 'connected';
  const graphDisconnected = body.graph === 'disconnected';
  let reason = 'ok';
  if (!healthy) {
    const parts: string[] = [];
    if (body.ok !== true) parts.push(`ok=${String(body.ok)}`);
    if (body.store !== 'neo4j') parts.push(`store=${String(body.store)}`);
    if (body.graph !== 'connected') parts.push(`graph=${String(body.graph)}`);
    reason = parts.join(',') || 'degraded';
  }
  return { reachable: true, httpStatus, body, healthy, graphDisconnected, reason };
}

export function unreachableStatus(reason: string): StatusProbe {
  return { reachable: false, httpStatus: null, body: null, healthy: false, graphDisconnected: false, reason };
}
