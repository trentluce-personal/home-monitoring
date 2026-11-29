export interface GraphMonitorCount {
  name: string;
  count: number;
}

export interface GraphMonitorDatabase {
  name: string;
  type: string;
  status: string;
  role: string | null;
  address: string | null;
  default: boolean;
  home: boolean;
  error: string | null;
}

export interface GraphMonitorDatabaseInfo extends GraphMonitorDatabase {
  creationDate: string | null;
}

export interface GraphMonitorSnapshot {
  checkedAt: string;
  latencyMs: number;
  database: GraphMonitorDatabaseInfo | null;
  server: {
    name: string | null;
    version: string | null;
    edition: string | null;
    uptimeMs: number | null;
    storeSizeBytes: number | null;
  };
  graph: {
    nodes: number;
    relationships: number;
    labels: GraphMonitorCount[];
    relationshipTypes: GraphMonitorCount[];
  };
  indexes: {
    total: number;
    byType: Record<string, number>;
    byState: Record<string, number>;
  };
  constraints: {
    total: number;
    byType: Record<string, number>;
  };
  transactions: number | null;
}

export interface GraphMonitorResponse {
  available: boolean;
  connected: boolean;
  selectedDatabase?: string;
  databases?: GraphMonitorDatabase[];
  snapshot?: GraphMonitorSnapshot;
  checkedAt?: string;
  error?: string;
}

export class GraphMonitorApiError extends Error {
  constructor(message: string, public readonly status: number) { super(message); }
}

async function request<T>(path: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`);
  } catch {
    throw new Error('Could not reach the local server. Check that it is running, then try again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new GraphMonitorApiError(data?.error || `The server could not complete this request (${response.status}).`, response.status);
  }
  return response.json();
}

export const graphMonitorApi = {
  read: (database?: string) => request<GraphMonitorResponse>(`/graph/monitor${database ? `?database=${encodeURIComponent(database)}` : ''}`),
};
