import type { Session } from 'neo4j-driver';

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

export interface GraphMonitorResult {
  selectedDatabase: string;
  databases: GraphMonitorDatabase[];
  snapshot?: GraphMonitorSnapshot;
  error?: string;
}

function text(value: unknown): string | null {
  return value == null ? null : String(value);
}

function number(value: unknown): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function increment(counts: Record<string, number>, key: string) {
  counts[key] = (counts[key] ?? 0) + 1;
}

async function rows(session: Session, query: string, params: Record<string, unknown> = {}) {
  const result = await session.executeRead(transaction => transaction.run(query, params));
  return result.records;
}

async function optional<T>(work: () => Promise<T>): Promise<T | null> {
  try { return await work(); }
  catch { return null; }
}

export async function readGraphDatabases(session: Session): Promise<GraphMonitorDatabase[]> {
  const records = await rows(session, 'SHOW DATABASES');
  return records.map(record => ({
    name: text(record.get('name')) ?? '',
    type: text(record.get('type')) ?? 'standard',
    status: text(record.get('currentStatus')) ?? 'unknown',
    role: text(record.get('role')),
    address: text(record.get('address')),
    default: Boolean(record.get('default')),
    home: Boolean(record.get('home')),
    error: text(record.get('statusMessage')),
  })).filter(database => database.name && database.type === 'standard')
    .sort((a, b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name));
}

export async function readGraphMonitor(session: Session, database: GraphMonitorDatabase): Promise<GraphMonitorSnapshot> {
  const started = Date.now();
  await rows(session, 'RETURN 1 AS ping');
  const latencyMs = Date.now() - started;

  const components = await rows(session, 'CALL dbms.components() YIELD name, versions, edition RETURN name, versions, edition');
  const component = components.find(record => text(record.get('name')) === 'Neo4j Kernel') ?? components[0];
  const versions = component?.get('versions');

  const databaseInfo = await optional(async () => {
    const records = await rows(session, 'CALL db.info() YIELD name, creationDate RETURN name, creationDate');
    return records[0] ?? null;
  });

  const [nodeRecord] = await rows(session, 'MATCH (n) RETURN count(n) AS count');
  const [relationshipRecord] = await rows(session, 'MATCH ()-[r]->() RETURN count(r) AS count');
  const nodes = number(nodeRecord?.get('count')) ?? 0;
  const relationships = number(relationshipRecord?.get('count')) ?? 0;

  const labelRecords = await rows(session, 'CALL db.labels() YIELD label RETURN label ORDER BY label');
  const labels: GraphMonitorCount[] = [];
  for (const record of labelRecords) {
    const label = text(record.get('label'));
    if (label == null) continue;
    const [countRecord] = await rows(session, 'MATCH (n) WHERE $label IN labels(n) RETURN count(n) AS count', { label });
    labels.push({ name: label, count: number(countRecord?.get('count')) ?? 0 });
  }
  labels.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const typeRecords = await rows(session, 'CALL db.relationshipTypes() YIELD relationshipType RETURN relationshipType ORDER BY relationshipType');
  const relationshipTypes: GraphMonitorCount[] = [];
  for (const record of typeRecords) {
    const type = text(record.get('relationshipType'));
    if (type == null) continue;
    const [countRecord] = await rows(session, 'MATCH ()-[r]->() WHERE type(r) = $type RETURN count(r) AS count', { type });
    relationshipTypes.push({ name: type, count: number(countRecord?.get('count')) ?? 0 });
  }
  relationshipTypes.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const indexRecords = await rows(session, 'SHOW INDEXES');
  const indexByType: Record<string, number> = {};
  const indexByState: Record<string, number> = {};
  for (const record of indexRecords) {
    increment(indexByType, text(record.get('type')) ?? 'UNKNOWN');
    increment(indexByState, text(record.get('state')) ?? 'UNKNOWN');
  }

  const constraintRecords = await rows(session, 'SHOW CONSTRAINTS');
  const constraintByType: Record<string, number> = {};
  for (const record of constraintRecords) increment(constraintByType, text(record.get('type')) ?? 'UNKNOWN');

  const transactions = await optional(async () => {
    const records = await rows(session, 'SHOW TRANSACTIONS');
    return records.length;
  });

  const uptimeMs = await optional(async () => {
    const [record] = await rows(session, "CALL dbms.queryJmx('java.lang:type=Runtime') YIELD attributes RETURN attributes");
    const attributes = record?.get('attributes') as Record<string, unknown> | null | undefined;
    return number(attributes?.Uptime);
  });
  const storeSizeBytes = await optional(async () => {
    const [record] = await rows(session, "CALL dbms.queryJmx('org.neo4j:instance=kernel#0,name=Store file sizes') YIELD attributes RETURN attributes");
    const attributes = record?.get('attributes') as Record<string, unknown> | null | undefined;
    return number(attributes?.TotalStoreSize);
  });

  return {
    checkedAt: new Date().toISOString(),
    latencyMs,
    database: {
      ...database,
      creationDate: text(databaseInfo?.get('creationDate')),
    },
    server: {
      name: text(component?.get('name')),
      version: Array.isArray(versions) ? versions.map(String).join(', ') : text(versions),
      edition: text(component?.get('edition')),
      uptimeMs,
      storeSizeBytes,
    },
    graph: { nodes, relationships, labels, relationshipTypes },
    indexes: { total: indexRecords.length, byType: indexByType, byState: indexByState },
    constraints: { total: constraintRecords.length, byType: constraintByType },
    transactions,
  };
}
