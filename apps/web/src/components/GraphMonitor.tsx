import { useEffect, useRef, useState } from 'react';
import { Activity, CircleAlert, Clock, Copy, Database, GitFork, ListChecks, LoaderCircle, Network, RefreshCw, ShieldCheck } from 'lucide-react';
import { GraphMonitorApiError, graphMonitorApi, type GraphMonitorCount, type GraphMonitorDatabase, type GraphMonitorResponse, type GraphMonitorSnapshot } from '../graph-monitor-api';
import { Icon } from './Icon';
import { useLive } from '../live';
import './GraphMonitor.css';

type Phase = 'loading' | 'ready' | 'unavailable' | 'disconnected' | 'error';

const refreshKey = 'forge-graph-monitor-refresh';
const databaseKey = 'forge-graph-monitor-database';
const defaultRefresh = 30_000;

function readDatabase() {
  try { return localStorage.getItem(databaseKey) ?? ''; }
  catch { return ''; }
}

function readRefresh() {
  try {
    const stored = localStorage.getItem(refreshKey);
    if (stored == null) return defaultRefresh;
    const value = Number(stored);
    return [0, 15_000, 30_000, 60_000].includes(value) ? value : defaultRefresh;
  } catch {
    return defaultRefresh;
  }
}

function formatNumber(value: number) {
  return value.toLocaleString();
}

function formatBytes(value: number | null) {
  if (value == null) return 'Not reported';
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 10 ? 0 : 1)} ${units[unit]}`;
}

function formatUptime(value: number | null) {
  if (value == null) return 'Not reported';
  const minutes = Math.floor(value / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${rest}m`;
  return `${rest}m`;
}

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString() : value;
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

function stateDetail(states: Record<string, number>, noun: string) {
  const entries = Object.entries(states).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return `No ${noun}es`;
  return entries.map(([state, count]) => `${formatNumber(count)} ${state.toLowerCase()}`).join(' · ');
}

function typeDetail(types: Record<string, number>, noun: string) {
  const entries = Object.entries(types).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return `No ${noun}s`;
  return `${entries.length} ${entries.length === 1 ? 'type' : 'types'}`;
}

export function GraphMonitor({ active }: { active: boolean }) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [snapshot, setSnapshot] = useState<GraphMonitorSnapshot | null>(null);
  const [databases, setDatabases] = useState<GraphMonitorDatabase[]>([]);
  const [selectedDatabase, setSelectedDatabase] = useState(readDatabase);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(readRefresh);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const live = useLive('graph');
  const busyRef = useRef(false);
  const pendingRef = useRef(false);
  const selectedRef = useRef(selectedDatabase);
  const loadRef = useRef<() => Promise<void>>(async () => {});

  function apply(response: GraphMonitorResponse) {
    if (response.databases) setDatabases(response.databases);
    if (response.selectedDatabase && (!selectedRef.current || selectedRef.current === response.selectedDatabase)) {
      selectedRef.current = response.selectedDatabase;
      setSelectedDatabase(response.selectedDatabase);
      try { localStorage.setItem(databaseKey, response.selectedDatabase); } catch { /* ignore */ }
    }
    if (!response.available) {
      setSnapshot(null);
      setPhase('unavailable');
      setError('');
      return;
    }
    if (!response.connected) {
      setPhase('disconnected');
      setError(response.error ?? 'Could not reach the graph database.');
      return;
    }
    if (!response.snapshot) {
      setPhase('error');
      setError('The graph monitor returned no data.');
      return;
    }
    setSnapshot(response.snapshot);
    setPhase('ready');
    setError('');
  }

  async function load() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      let response: GraphMonitorResponse;
      try {
        response = await graphMonitorApi.read(selectedRef.current || undefined);
      } catch (cause) {
        if (cause instanceof GraphMonitorApiError && cause.status === 400 && selectedRef.current) {
          selectedRef.current = '';
          setSelectedDatabase('');
          try { localStorage.removeItem(databaseKey); } catch { /* ignore */ }
          response = await graphMonitorApi.read();
        } else {
          throw cause;
        }
      }
      apply(response);
    } catch (cause) {
      setPhase('error');
      setError(cause instanceof Error ? cause.message : 'Could not load graph monitoring data.');
    } finally {
      busyRef.current = false;
      setBusy(false);
      if (pendingRef.current) {
        pendingRef.current = false;
        void loadRef.current();
      }
    }
  }
  loadRef.current = load;

  function changeDatabase(name: string) {
    selectedRef.current = name;
    setSelectedDatabase(name);
    try { localStorage.setItem(databaseKey, name); } catch { /* ignore */ }
    if (busyRef.current) {
      pendingRef.current = true;
      return;
    }
    void loadRef.current();
  }

  useEffect(() => {
    try { localStorage.setItem(refreshKey, String(refresh)); } catch { /* ignore */ }
  }, [refresh]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!active) return;
    void loadRef.current();
    if (!refresh) return;
    const timer = window.setInterval(() => { if (!document.hidden) void loadRef.current(); }, refresh);
    const onVisible = () => { if (!document.hidden) void loadRef.current(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, refresh]);
  useEffect(() => {
    if (live === 0 || !active) return;
    void loadRef.current();
  }, [live, active]);

  async function copySnapshot() {
    if (!snapshot) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
      setNotice('Snapshot copied to the clipboard.');
    } catch {
      setNotice('Could not copy the snapshot.');
    }
  }

  const alerts: string[] = [];
  if (snapshot) {
    if (snapshot.database && snapshot.database.status !== 'online') alerts.push(`Database is ${snapshot.database.status}.`);
    const failed = snapshot.indexes.byState.FAILED ?? 0;
    if (failed) alerts.push(`${failed} index${failed === 1 ? '' : 'es'} failed.`);
    const populating = snapshot.indexes.byState.POPULATING ?? 0;
    if (populating) alerts.push(`${populating} index${populating === 1 ? '' : 'es'} populating.`);
  }

  const stale = snapshot && (phase === 'disconnected' || phase === 'error');

  return <div className="graph-monitor">
    <header className="graph-monitor-toolbar">
      <span className="graph-monitor-title"><Icon icon={Activity} /> Graph monitoring</span>
      {notice && <span className="graph-monitor-notice" role="status">{notice}</span>}
      <div className="graph-monitor-toolbar-spacer" />
      {snapshot && <span className="graph-monitor-updated"><Icon icon={Clock} /> {formatTime(snapshot.checkedAt)}</span>}
      <label className="graph-monitor-database">
        <span>Database</span>
        <select value={selectedDatabase} onChange={event => changeDatabase(event.target.value)} disabled={!databases.length}>
          {!databases.length && <option value={selectedDatabase}>{selectedDatabase || 'Loading…'}</option>}
          {selectedDatabase && !databases.some(database => database.name === selectedDatabase) && <option value={selectedDatabase}>{selectedDatabase}</option>}
          {databases.map(database => <option key={database.name} value={database.name}>{database.name}{database.default ? ' (default)' : ''}{database.status !== 'online' ? ` · ${database.status}` : ''}</option>)}
        </select>
      </label>
      <label className="graph-monitor-refresh">
        <span>Auto refresh</span>
        <select value={refresh} onChange={event => setRefresh(Number(event.target.value))}>
          <option value={15_000}>15 seconds</option>
          <option value={30_000}>30 seconds</option>
          <option value={60_000}>60 seconds</option>
          <option value={0}>Off</option>
        </select>
      </label>
      <button className="button secondary" type="button" onClick={() => void copySnapshot()} disabled={!snapshot}><Icon icon={Copy} /> Copy snapshot</button>
      <button className="button secondary" type="button" onClick={() => void loadRef.current()} disabled={busy}>
        <Icon icon={RefreshCw} className={busy ? 'graph-monitor-spin' : ''} /> {busy ? 'Refreshing…' : 'Refresh'}
      </button>
    </header>
    <div className="graph-monitor-body">
      {!snapshot && phase === 'loading' && <State icon={LoaderCircle} title="Reading the graph" description="Checking the database, graph counts, and indexes…" busy />}
      {!snapshot && phase === 'unavailable' && <State icon={Database} title="Neo4j is required" description="Graph monitoring reads the Neo4j store. Configure the Neo4j backlog store, then try again." onRetry={() => void loadRef.current()} />}
      {!snapshot && (phase === 'disconnected' || phase === 'error') && <State icon={CircleAlert} title="Let’s reconnect" description={error} error onRetry={() => void loadRef.current()} />}
      {snapshot && <div className="graph-monitor-content">
        {stale && <div className="graph-monitor-banner" role="alert">
          <Icon icon={CircleAlert} />
          <p>{error}</p>
          <span>Showing the last successful reading from {formatTime(snapshot.checkedAt)}.</span>
          <button className="text-button" type="button" onClick={() => void loadRef.current()}>Retry</button>
        </div>}
        {alerts.length > 0 && <div className="graph-monitor-alert" role="alert">
          <Icon icon={CircleAlert} />
          <ul>{alerts.map(alert => <li key={alert}>{alert}</li>)}</ul>
        </div>}
        <section className="graph-monitor-hero" aria-label="Selected database">
          <div className="graph-monitor-hero-main">
            <div className="graph-monitor-hero-head">
              <span className="graph-monitor-hero-icon"><Icon icon={Database} /></span>
              <div className="graph-monitor-hero-title">
                <span className="graph-monitor-eyebrow">Selected database</span>
                <div className="graph-monitor-hero-name">
                  <h1>{snapshot.database?.name || selectedDatabase || 'Unknown database'}</h1>
                  <StatusPill phase={phase} />
                  {snapshot.database?.default && <span className="graph-monitor-badge">Default</span>}
                  {snapshot.database?.home && <span className="graph-monitor-badge">Home</span>}
                </div>
              </div>
            </div>
            <dl className="graph-monitor-hero-facts">
              <div><dt>Role</dt><dd>{snapshot.database?.role ?? '—'}</dd></div>
              <div><dt>Address</dt><dd title={snapshot.database?.address ?? undefined}>{snapshot.database?.address || '—'}</dd></div>
              <div><dt>Version</dt><dd>{snapshot.server.version ?? 'Not reported'}</dd></div>
              <div><dt>Edition</dt><dd>{snapshot.server.edition ?? '—'}</dd></div>
              <div><dt>Created</dt><dd>{snapshot.database?.creationDate ? formatDate(snapshot.database.creationDate) : 'Not reported'}</dd></div>
            </dl>
            {snapshot.database?.error && <p className="graph-monitor-hero-error">{snapshot.database.error}</p>}
          </div>
          <div className="graph-monitor-hero-stats">
            <div className="graph-monitor-hero-stat"><span>Ping</span><strong>{formatNumber(snapshot.latencyMs)} ms</strong></div>
            <div className="graph-monitor-hero-stat"><span>Transactions</span><strong>{snapshot.transactions == null ? '—' : formatNumber(snapshot.transactions)}</strong></div>
            <div className="graph-monitor-hero-stat"><span>Uptime</span><strong>{formatUptime(snapshot.server.uptimeMs)}</strong></div>
            <div className="graph-monitor-hero-stat"><span>Store size</span><strong>{formatBytes(snapshot.server.storeSizeBytes)}</strong></div>
          </div>
        </section>
        <section className="graph-monitor-metrics" aria-label="Graph metrics">
          <Tile icon={Network} tone="accent" value={formatNumber(snapshot.graph.nodes)} label="Nodes" detail={`${formatNumber(snapshot.graph.labels.length)} ${snapshot.graph.labels.length === 1 ? 'label' : 'labels'}`} />
          <Tile icon={GitFork} tone="blue" value={formatNumber(snapshot.graph.relationships)} label="Relationships" detail={`${formatNumber(snapshot.graph.relationshipTypes.length)} ${snapshot.graph.relationshipTypes.length === 1 ? 'type' : 'types'}`} />
          <Tile icon={ListChecks} tone="gold" value={formatNumber(snapshot.indexes.total)} label="Indexes" detail={stateDetail(snapshot.indexes.byState, 'index')} />
          <Tile icon={ShieldCheck} tone="purple" value={formatNumber(snapshot.constraints.total)} label="Constraints" detail={typeDetail(snapshot.constraints.byType, 'constraint')} />
        </section>
        <div className="graph-monitor-lower">
          <Breakdown title="Nodes by label" icon={GitFork} tone="accent" items={snapshot.graph.labels} total={snapshot.graph.nodes} empty="No labels yet." />
          <Breakdown title="Relationships by type" icon={Network} tone="blue" items={snapshot.graph.relationshipTypes} total={snapshot.graph.relationships} empty="No relationships yet." />
          <Schema snapshot={snapshot} />
        </div>
      </div>}
    </div>
  </div>;
}

function StatusPill({ phase }: { phase: Phase }) {
  const label = phase === 'ready' ? 'Connected' : phase === 'loading' ? 'Checking' : phase === 'unavailable' ? 'Neo4j required' : phase === 'disconnected' ? 'Disconnected' : 'Error';
  return <span className={`graph-monitor-status ${phase}`}><span aria-hidden="true" />{label}</span>;
}

function State({ icon, title, description, busy = false, error = false, onRetry }: {
  icon: typeof Activity;
  title: string;
  description: string;
  busy?: boolean;
  error?: boolean;
  onRetry?: () => void;
}) {
  return <div className="graph-monitor-state">
    <div className={`state-panel${error ? ' error-state' : ''}`}>
      <span className="state-symbol" aria-hidden="true"><Icon icon={icon} className={busy ? 'graph-monitor-spin' : ''} /></span>
      <h2>{title}</h2>
      <p>{description}</p>
      {onRetry && <button className="button primary" type="button" onClick={onRetry}><Icon icon={RefreshCw} /> Try again</button>}
    </div>
  </div>;
}

function Tile({ icon, tone, value, label, detail }: {
  icon: typeof Activity;
  tone: 'accent' | 'blue' | 'gold' | 'purple';
  value: string;
  label: string;
  detail: string;
}) {
  return <article className={`graph-monitor-tile tone-${tone}`}>
    <span className="graph-monitor-tile-icon"><Icon icon={icon} /></span>
    <div className="graph-monitor-tile-body">
      <strong>{value}</strong>
      <span>{label}</span>
      <small title={detail}>{detail}</small>
    </div>
  </article>;
}

function Breakdown({ title, icon, tone, items, total, empty }: {
  icon: typeof Activity;
  title: string;
  tone: 'accent' | 'blue';
  items: GraphMonitorCount[];
  total: number;
  empty: string;
}) {
  const max = Math.max(...items.map(item => item.count), 1);
  return <section className={`graph-monitor-panel graph-monitor-breakdown tone-${tone}`}>
    <header><Icon icon={icon} /><h2>{title}</h2><span className="graph-monitor-breakdown-total">{formatNumber(total)} total</span></header>
    {items.length === 0 ? <p className="graph-monitor-empty">{empty}</p> : <div className="graph-monitor-breakdown-list">
      {items.map(item => <div className="graph-monitor-breakdown-row" key={item.name}>
        <div className="graph-monitor-breakdown-label">
          <span title={item.name}>{item.name}</span>
          <strong>{formatNumber(item.count)}</strong>
        </div>
        <div className="graph-monitor-bar"><span style={{ width: `${item.count / max * 100}%` }} /></div>
      </div>)}
    </div>}
  </section>;
}

function Schema({ snapshot }: { snapshot: GraphMonitorSnapshot }) {
  const indexTypes = Object.entries(snapshot.indexes.byType).sort(([a], [b]) => a.localeCompare(b));
  const indexStates = Object.entries(snapshot.indexes.byState).sort(([a], [b]) => a.localeCompare(b));
  const constraintTypes = Object.entries(snapshot.constraints.byType).sort(([a], [b]) => a.localeCompare(b));
  return <section className="graph-monitor-panel graph-monitor-schema">
    <header><Icon icon={ListChecks} /><h2>Schema</h2></header>
    <div className="graph-monitor-schema-grid">
      <div className="graph-monitor-schema-section">
        <h3>Indexes <span>{formatNumber(snapshot.indexes.total)}</span></h3>
        {indexTypes.map(([type, count]) => <SchemaRow key={type} label={type} value={count} />)}
        {indexStates.map(([state, count]) => <SchemaRow key={state} label={`State · ${state}`} value={count} tone={state.toUpperCase() === 'FAILED' ? 'error' : undefined} />)}
        {!indexTypes.length && !indexStates.length && <p className="graph-monitor-empty">No indexes.</p>}
      </div>
      <div className="graph-monitor-schema-section">
        <h3>Constraints <span>{formatNumber(snapshot.constraints.total)}</span></h3>
        {constraintTypes.map(([type, count]) => <SchemaRow key={type} label={type} value={count} />)}
        {!constraintTypes.length && <p className="graph-monitor-empty">No constraints.</p>}
      </div>
    </div>
  </section>;
}

function SchemaRow({ label, value, tone }: { label: string; value: number; tone?: 'error' }) {
  return <div className={`graph-monitor-schema-row${tone ? ` ${tone}` : ''}`}>
    <span title={label}>{label}</span>
    <strong>{formatNumber(value)}</strong>
  </div>;
}
