import type { StatusProbe } from './status.ts';

export type AttributionKind = 'healthy' | 'app-or-tunnel' | 'database' | 'unknown';

export interface Neo4jProbe {
  healthy: boolean;
  detail: string;
}

export interface Attribution {
  kind: AttributionKind;
  reason: string;
}

export function classifyAttribution(status: StatusProbe, neo4j: Neo4jProbe | null): Attribution {
  if (status.healthy) {
    return { kind: 'healthy', reason: 'app status is healthy' };
  }
  if (neo4j !== null && neo4j.healthy === false) {
    return { kind: 'database', reason: `local Neo4j is unhealthy (${neo4j.detail})` };
  }
  if (status.graphDisconnected && neo4j?.healthy === true) {
    return { kind: 'app-or-tunnel', reason: 'app reports graph disconnected but local Neo4j is healthy' };
  }
  if (neo4j?.healthy === true) {
    return { kind: 'app-or-tunnel', reason: `app is degraded (${status.reason}) but local Neo4j is healthy` };
  }
  return { kind: 'unknown', reason: `could not attribute failure (${status.reason}); local Neo4j health unknown` };
}
