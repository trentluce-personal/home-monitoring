import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Activity,
  Check,
  CircleAlert,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Server,
  X,
} from 'lucide-react';
import {
  approveHostRequest,
  getInventory,
  getLogs,
  getStatus,
  hostLogWindows,
  listHostRequests,
  rejectHostRequest,
  type HostInventory,
  type HostLogWindow,
  type HostRequest,
  type HostStatus,
  type HostUnit,
} from '../hostops-api';
import { useAuth } from './AuthGate';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import './HostOpsWorkspace.css';

const requestStatusLabels: Record<string, string> = {
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  expired: 'Expired',
};

const logLineOptions = [50, 100, 200, 500];

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

function formatWhen(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

function formatResult(value: string | null) {
  if (!value) return '';
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function stateTone(active: string, sub: string) {
  const value = `${active} ${sub}`.toLowerCase();
  if (/(failed|error|dead|inactive|exited)/.test(value)) return 'error';
  if (/(activating|deactivating|reloading|waiting|start)/.test(value)) return 'warn';
  if (/(active|running)/.test(value)) return 'ok';
  return 'idle';
}

function restartLabel(value: boolean | null) {
  if (value === null) return 'Unknown';
  return value ? 'Allowed' : 'Locked';
}

function actionLabel(value: string) {
  return value === 'restart' ? 'Restart' : value;
}

export function HostOpsWorkspace({ active = true }: { active?: boolean }) {
  const { user } = useAuth();
  const [hosts, setHosts] = useState<HostInventory[]>([]);
  const [requests, setRequests] = useState<HostRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [inventoryError, setInventoryError] = useState('');
  const [requestsError, setRequestsError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<{ host: string; unit: string } | null>(null);
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [logs, setLogs] = useState('');
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState('');
  const [logLines, setLogLines] = useState(100);
  const [logSince, setLogSince] = useState<HostLogWindow>('1h');
  const [viewerRefresh, setViewerRefresh] = useState(0);
  const [busyId, setBusyId] = useState('');
  const [rejectTarget, setRejectTarget] = useState<HostRequest | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const statusSeq = useRef(0);
  const logsSeq = useRef(0);

  const canDecide = user?.role === 'owner';
  const pending = useMemo(() => requests.filter(request => request.status === 'pending').length, [requests]);
  const activeRequests = useMemo(() => requests.some(request => request.status === 'pending' || request.status === 'approved' || request.status === 'running'), [requests]);
  const unitCount = useMemo(() => hosts.reduce((total, host) => total + host.units.length, 0), [hosts]);

  const loadInventory = useCallback(async (silent = false) => {
    if (!silent) setInventoryError('');
    try {
      const result = await getInventory();
      setHosts(result);
      setSelected(current => {
        if (current && result.some(host => host.name === current.host && host.units.some(unit => unit.name === current.unit))) return current;
        const host = result.find(item => item.units.length > 0) ?? result[0];
        const unit = host?.units[0];
        return host && unit ? { host: host.name, unit: unit.name } : null;
      });
    } catch (cause) {
      if (!silent) setInventoryError(message(cause, 'Could not load host inventory.'));
    }
  }, []);

  const loadRequests = useCallback(async (silent = false) => {
    if (!silent) setRequestsError('');
    try {
      const result = await listHostRequests();
      setRequests([...result].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch (cause) {
      if (!silent) setRequestsError(message(cause, 'Could not load restart requests.'));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setLoading(true);
    setInventoryError('');
    setRequestsError('');
    void Promise.all([loadInventory(), loadRequests()]).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [active, loadInventory, loadRequests]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadRequests(true);
    }, activeRequests ? 10_000 : 30_000);
    return () => window.clearInterval(timer);
  }, [active, activeRequests, loadRequests]);

  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(''), 4000);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  useEffect(() => {
    if (!selected) {
      setStatus(null);
      setStatusError('');
      setStatusLoading(false);
      return;
    }
    const seq = ++statusSeq.current;
    setStatus(null);
    setStatusError('');
    setStatusLoading(true);
    void (async () => {
      try {
        const result = await getStatus(selected.host, selected.unit);
        if (seq === statusSeq.current) setStatus(result);
      } catch (cause) {
        if (seq === statusSeq.current) setStatusError(message(cause, 'Could not load unit status.'));
      } finally {
        if (seq === statusSeq.current) setStatusLoading(false);
      }
    })();
  }, [selected, viewerRefresh]);

  useEffect(() => {
    if (!selected) {
      setLogs('');
      setLogsError('');
      setLogsLoading(false);
      return;
    }
    const seq = ++logsSeq.current;
    setLogs('');
    setLogsError('');
    setLogsLoading(true);
    void (async () => {
      try {
        const result = await getLogs(selected.host, selected.unit, logLines, logSince);
        if (seq === logsSeq.current) setLogs(result);
      } catch (cause) {
        if (seq === logsSeq.current) setLogsError(message(cause, 'Could not load unit logs.'));
      } finally {
        if (seq === logsSeq.current) setLogsLoading(false);
      }
    })();
  }, [selected, logLines, logSince, viewerRefresh]);

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    await Promise.all([loadInventory(), loadRequests()]);
    setViewerRefresh(value => value + 1);
    setRefreshing(false);
  }

  async function approve(request: HostRequest) {
    if (busyId) return;
    setBusyId(request.id);
    setActionError('');
    setNotice('');
    try {
      await approveHostRequest(request.id);
      setNotice(`Restart approved for ${request.host} · ${request.unit}.`);
      await Promise.all([loadRequests(true), loadInventory(true)]);
      setViewerRefresh(value => value + 1);
    } catch (cause) {
      setActionError(message(cause, 'Could not approve the restart request.'));
    } finally {
      setBusyId('');
    }
  }

  function openReject(request: HostRequest) {
    setRejectTarget(request);
    setRejectReason('');
    setActionError('');
    setNotice('');
  }

  async function submitReject(event: FormEvent) {
    event.preventDefault();
    if (!rejectTarget || busyId) return;
    setBusyId(rejectTarget.id);
    setActionError('');
    try {
      await rejectHostRequest(rejectTarget.id, rejectReason.trim() || undefined);
      setRejectTarget(null);
      setRejectReason('');
      setNotice(`Restart request for ${rejectTarget.host} · ${rejectTarget.unit} rejected.`);
      await loadRequests(true);
    } catch (cause) {
      setActionError(message(cause, 'Could not reject the restart request.'));
    } finally {
      setBusyId('');
    }
  }

  const selectedHost = selected ? hosts.find(host => host.name === selected.host) ?? null : null;
  const selectedUnit: HostUnit | null = selectedHost && selected
    ? selectedHost.units.find(unit => unit.name === selected.unit) ?? null
    : null;

  return <div className="hostops-workspace">
    <header className="hostops-header">
      <div className="hostops-heading">
        <p className="eyebrow">HOST OPERATIONS</p>
        <h1 id="hostops-title"><Icon icon={Server} /> Host Ops</h1>
        <p className="hostops-subtitle">Inspect managed units and approve restart requests.</p>
      </div>
      <div className="hostops-header-actions">
        <span className="hostops-summary"><strong>{pending}</strong> pending · <strong>{unitCount}</strong> {unitCount === 1 ? 'unit' : 'units'}</span>
        <button className="button secondary" type="button" onClick={() => void refresh()} disabled={loading || refreshing}>
          <Icon icon={RefreshCw} className={refreshing ? 'hostops-spin' : ''} /> Refresh
        </button>
      </div>
    </header>

    {notice && <div className="hostops-notice" role="status">{notice}</div>}
    {actionError && <div className="error-banner" role="alert"><p>{actionError}</p><button className="text-button" onClick={() => setActionError('')}>Dismiss</button></div>}

    {loading
      ? <div className="hostops-state" role="status"><Icon icon={LoaderCircle} className="hostops-spin" /><span>Loading host operations…</span></div>
      : <div className="hostops-layout">
        <section className="hostops-panel hostops-inventory" aria-label="Managed hosts">
          <div className="hostops-panel-head">
            <h2><Icon icon={Server} /> Managed hosts</h2>
            <span>{hosts.length}</span>
          </div>
          {inventoryError
            ? <div className="hostops-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{inventoryError}</span><button className="button secondary" type="button" onClick={() => void loadInventory()}>Try again</button></div>
            : hosts.length === 0
              ? <div className="hostops-empty"><Icon icon={Server} /><p>No managed hosts.</p></div>
              : <ul className="hostops-hosts">
                {hosts.map(host => <li key={host.name} className="hostops-host">
                  <div className="hostops-host-head">
                    <span className="hostops-host-name">{host.label || host.name}</span>
                    {host.address && <code className="hostops-host-address" title={host.address}>{host.address}</code>}
                  </div>
                  {host.units.length === 0
                    ? <p className="hostops-empty-inline">No units.</p>
                    : <ul className="hostops-units">
                      {host.units.map(unit => {
                        const isSelected = selected?.host === host.name && selected.unit === unit.name;
                        const tone = stateTone(unit.active, unit.sub);
                        return <li key={unit.name}>
                          <button
                            type="button"
                            className={`hostops-unit${isSelected ? ' selected' : ''}`}
                            aria-pressed={isSelected}
                            onClick={() => setSelected({ host: host.name, unit: unit.name })}
                          >
                            <span className="hostops-unit-name" title={unit.description ?? unit.name}>{unit.name}</span>
                            <span className="hostops-unit-state"><span className={`hostops-state-dot is-${tone}`} />{unit.active}{unit.sub ? ` / ${unit.sub}` : ''}</span>
                            <span className={`hostops-restart-flag${unit.restartAllowed ? ' allowed' : ''}`}>{unit.restartAllowed ? 'Restart allowed' : 'Restart locked'}</span>
                          </button>
                        </li>;
                      })}
                    </ul>}
                </li>)}
              </ul>}
        </section>

        <section className="hostops-panel hostops-viewer" aria-label="Unit status and logs">
          <div className="hostops-panel-head">
            <h2><Icon icon={Activity} /> {selected ? <><span className="hostops-unit-target">{selected.host}</span><span className="hostops-separator">·</span><span className="hostops-unit-target">{selected.unit}</span></> : 'Unit status'}</h2>
            {selected && <button className="button secondary" type="button" onClick={() => setViewerRefresh(value => value + 1)}><Icon icon={RefreshCw} className={statusLoading || logsLoading ? 'hostops-spin' : ''} /> Refresh</button>}
          </div>
          {!selected
            ? <div className="hostops-empty"><Icon icon={Activity} /><p>Select a unit to inspect it.</p></div>
            : <>
              <div className="hostops-status-block">
                {statusLoading
                  ? <div className="hostops-viewer-state" role="status"><Icon icon={LoaderCircle} className="hostops-spin" /><span>Loading status…</span></div>
                  : statusError
                    ? <div className="hostops-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{statusError}</span><button className="button secondary" type="button" onClick={() => setViewerRefresh(value => value + 1)}>Try again</button></div>
                    : status && <>
                      <dl className="hostops-facts">
                        <div><dt>Active</dt><dd><span className={`hostops-badge is-${stateTone(status.active, status.sub)}`}>{status.active}</span></dd></div>
                        <div><dt>Sub</dt><dd>{status.sub || '—'}</dd></div>
                        <div><dt>Restart</dt><dd>{restartLabel(status.restartAllowed ?? selectedUnit?.restartAllowed ?? null)}</dd></div>
                      </dl>
                      {status.detail && <pre className="hostops-status-text">{status.detail}</pre>}
                    </>}
              </div>
              <div className="hostops-logs-head">
                <h3>Logs</h3>
                <div className="hostops-log-controls">
                  <label>Lines
                    <select value={logLines} onChange={event => setLogLines(Number(event.target.value))}>
                      {logLineOptions.map(value => <option key={value} value={value}>{value}</option>)}
                    </select>
                  </label>
                  <label>Since
                    <select value={logSince} onChange={event => setLogSince(event.target.value as HostLogWindow)}>
                      {hostLogWindows.map(value => <option key={value} value={value}>{value}</option>)}
                    </select>
                  </label>
                </div>
              </div>
              {logsLoading
                ? <div className="hostops-viewer-state" role="status"><Icon icon={LoaderCircle} className="hostops-spin" /><span>Loading logs…</span></div>
                : logsError
                  ? <div className="hostops-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{logsError}</span><button className="button secondary" type="button" onClick={() => setViewerRefresh(value => value + 1)}>Try again</button></div>
                  : logs
                    ? <pre className="hostops-logs">{logs}</pre>
                    : <div className="hostops-empty"><Icon icon={Activity} /><p>No logs in this window.</p></div>}
            </>}
        </section>
      </div>}

    <section className="hostops-panel hostops-requests" aria-label="Restart requests">
      <div className="hostops-panel-head">
        <h2><Icon icon={RotateCcw} /> Restart requests</h2>
        <span>{pending} pending</span>
      </div>
      {requestsError
        ? <div className="hostops-inline-error" role="alert"><Icon icon={CircleAlert} /><span>{requestsError}</span><button className="button secondary" type="button" onClick={() => void loadRequests()}>Try again</button></div>
        : requests.length === 0
          ? <div className="hostops-empty"><Icon icon={RotateCcw} /><p>No restart requests yet.</p></div>
          : <ul className="hostops-request-list">
            {requests.map(request => <li key={request.id} className={`hostops-request is-${request.status}`}>
              <div className="hostops-request-head">
                <span className="hostops-request-action"><Icon icon={RotateCcw} /> {actionLabel(request.action)}</span>
                <span className={`hostops-request-status is-${request.status}`}>{requestStatusLabels[request.status] ?? request.status}</span>
                <time className="hostops-request-time" dateTime={request.createdAt} title={formatWhen(request.createdAt)}>{formatWhen(request.createdAt)}</time>
              </div>
              <dl className="hostops-facts">
                <div><dt>Host</dt><dd><code>{request.host || '—'}</code></dd></div>
                <div><dt>Unit</dt><dd><code>{request.unit || '—'}</code></dd></div>
                <div><dt>Requested by</dt><dd>{request.requestedByLabel || 'Unknown'}</dd></div>
                {request.decidedAt && <div><dt>Decided</dt><dd>{formatWhen(request.decidedAt)}{request.decidedByLabel ? ` · ${request.decidedByLabel}` : ''}</dd></div>}
              </dl>
              {request.reason && <p className="hostops-request-reason">{request.reason}</p>}
              {request.error && <div className="hostops-request-error"><Icon icon={CircleAlert} /><span>{request.error}</span></div>}
              {request.resultJson && <details className="hostops-request-evidence"><summary>Evidence</summary><pre>{formatResult(request.resultJson)}</pre></details>}
              {canDecide && request.status === 'pending' && <div className="hostops-decide">
                <button className="button primary" type="button" disabled={Boolean(busyId)} onClick={() => void approve(request)}>{busyId === request.id ? <><Icon icon={LoaderCircle} className="hostops-spin" /> Working…</> : <><Icon icon={Check} /> Approve</>}</button>
                <button className="button secondary" type="button" disabled={Boolean(busyId)} onClick={() => openReject(request)}><Icon icon={X} /> Reject</button>
              </div>}
            </li>)}
          </ul>}
    </section>

    {rejectTarget && <Dialog title={`Reject restart request`} subtitle={`${rejectTarget.host} · ${rejectTarget.unit}`} busy={Boolean(busyId)} dirty={rejectReason.trim() !== ''} onClose={() => { if (!busyId) { setRejectTarget(null); setRejectReason(''); } }}>
      <form onSubmit={submitReject} noValidate>
        <fieldset disabled={Boolean(busyId)}>
          <label htmlFor="hostops-reject-reason">Reason (optional)</label>
          <textarea id="hostops-reject-reason" data-dialog-initial-focus rows={4} maxLength={1000} value={rejectReason} onChange={event => setRejectReason(event.target.value)} placeholder="Explain why this restart should not proceed." />
        </fieldset>
        <div className="dialog-actions">
          <div className="action-spacer" />
          <button className="button secondary" type="button" disabled={Boolean(busyId)} onClick={() => { setRejectTarget(null); setRejectReason(''); }}>Cancel</button>
          <button className="button primary" disabled={Boolean(busyId)}>{busyId ? 'Rejecting…' : 'Reject request'}</button>
        </div>
      </form>
    </Dialog>}
  </div>;
}
