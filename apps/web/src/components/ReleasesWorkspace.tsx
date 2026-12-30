import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Check,
  CircleAlert,
  Copy,
  Hammer,
  LoaderCircle,
  RefreshCw,
  Rocket,
  RotateCcw,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  approveRelease,
  listReleases,
  rejectRelease,
  type ReleaseRequest,
  type ReleaseStatus,
} from '../releases-api';
import { useAuth } from './AuthGate';
import { BrowserProdPanel } from './BrowserProdPanel';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import './ReleasesWorkspace.css';

const actionLabels: Record<string, string> = {
  build: 'Build',
  promote: 'Promote',
  rollback: 'Rollback',
};

const actionIcons: Record<string, LucideIcon> = {
  build: Hammer,
  promote: Rocket,
  rollback: RotateCcw,
};

const statusLabels: Record<ReleaseStatus, string> = {
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  expired: 'Expired',
};

function actionLabel(action: string) {
  return actionLabels[action] ?? action.replace(/[-_]+/g, ' ').replace(/\b\w/g, char => char.toUpperCase());
}

function actionIcon(action: string) {
  return actionIcons[action] ?? CircleAlert;
}

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

function formatWhen(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

function shortId(value: string) {
  return value.length > 12 ? `${value.slice(0, 12)}…` : value;
}

function formatResult(value: string | null) {
  if (!value) return '';
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function decidable(request: ReleaseRequest) {
  return request.status === 'pending' && (
    request.action === 'promote'
    || request.action === 'rollback'
  );
}

export function ReleasesWorkspace({ active = true }: { active?: boolean }) {
  const { user } = useAuth();
  const [requests, setRequests] = useState<ReleaseRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [copiedId, setCopiedId] = useState('');
  const [rejectTarget, setRejectTarget] = useState<ReleaseRequest | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const canDecide = user?.role === 'owner';
  const canOperate = user?.role === 'owner' || user?.role === 'admin';
  const pending = useMemo(() => requests.filter(request => request.status === 'pending').length, [requests]);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const result = await listReleases();
      setRequests([...result.requests].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch (cause) {
      if (!silent) setError(message(cause, 'Could not load release requests.'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => void load(true), 15_000);
    return () => window.clearInterval(timer);
  }, [active, load]);

  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(''), 4000);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  }

  async function copyArtifact(value: string, id: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(current => (current === id ? '' : current)), 2000);
    } catch {
      setActionError('Could not copy the artifact ID.');
    }
  }

  async function approve(request: ReleaseRequest) {
    if (busyId) return;
    setBusyId(request.id);
    setActionError('');
    setNotice('');
    try {
      await approveRelease(request.id);
      setNotice(`${actionLabel(request.action)} request approved.`);
      await load(true);
    } catch (cause) {
      setActionError(message(cause, 'Could not approve the release request.'));
    } finally {
      setBusyId('');
    }
  }

  function openReject(request: ReleaseRequest) {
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
      await rejectRelease(rejectTarget.id, rejectReason.trim() || undefined);
      setRejectTarget(null);
      setRejectReason('');
      setNotice(`${actionLabel(rejectTarget.action)} request rejected.`);
      await load(true);
    } catch (cause) {
      setActionError(message(cause, 'Could not reject the release request.'));
    } finally {
      setBusyId('');
    }
  }

  return <div className="releases-workspace">
    <header className="releases-header">
      <div className="releases-heading">
        <p className="eyebrow">RELEASE CONTROL</p>
        <h1 id="releases-title"><Icon icon={Rocket} /> Releases</h1>
        <p className="releases-subtitle">Agents request builds, promotions, and rollbacks. You decide the risky ones.</p>
      </div>
      <div className="releases-header-actions">
        <span className="releases-summary"><strong>{pending}</strong> pending · <strong>{requests.length}</strong> {requests.length === 1 ? 'request' : 'requests'}</span>
        <button className="button secondary" type="button" onClick={() => void refresh()} disabled={loading || refreshing}>
          <Icon icon={RefreshCw} className={refreshing ? 'releases-spin' : ''} /> Refresh
        </button>
      </div>
    </header>

    {notice && <div className="releases-notice" role="status">{notice}</div>}
    {actionError && <div className="error-banner" role="alert"><p>{actionError}</p><button className="text-button" onClick={() => setActionError('')}>Dismiss</button></div>}

    <BrowserProdPanel active={active} canOperate={canOperate} />

    {loading
      ? <div className="releases-state" role="status"><Icon icon={LoaderCircle} className="releases-spin" /><span>Loading release requests…</span></div>
      : error
        ? <div className="releases-state releases-error" role="alert"><Icon icon={CircleAlert} /><span>{error}</span><button className="button secondary" type="button" onClick={() => void load()}>Try again</button></div>
        : requests.length === 0
          ? <div className="releases-state releases-empty"><Icon icon={Rocket} /><h2>No release requests yet</h2><p>When an agent asks to build, promote, or roll back, it will appear here for review.</p></div>
          : <ul className="releases-list">
            {requests.map(request => <li key={request.id} className={`release-card is-${request.status}`}>
              <div className="release-card-head">
                <span className={`release-action is-${request.action}`}><Icon icon={actionIcon(request.action)} /> {actionLabel(request.action)}</span>
                <span className={`release-status is-${request.status}`}>{statusLabels[request.status] ?? request.status}</span>
                <time className="release-time" dateTime={request.createdAt} title={formatWhen(request.createdAt)}>{formatWhen(request.createdAt)}</time>
              </div>
              <dl className="release-facts">
                <div>
                  <dt>Artifact</dt>
                  <dd>{request.artifactId
                    ? <span className="release-id"><code title={request.artifactId}>{shortId(request.artifactId)}</code><button className="icon-button release-copy" type="button" aria-label={`Copy artifact ID ${request.artifactId}`} title="Copy artifact ID" onClick={() => void copyArtifact(request.artifactId!, request.id)}><Icon icon={copiedId === request.id ? Check : Copy} /></button></span>
                    : <span className="release-muted">—</span>}</dd>
                </div>
                <div>
                  <dt>Revision</dt>
                  <dd>{request.revision ? <code title={request.revision}>{shortId(request.revision)}</code> : <span className="release-muted">—</span>}</dd>
                </div>
                <div>
                  <dt>Requested by</dt>
                  <dd>{request.requestedByLabel || 'Unknown'}</dd>
                </div>
                {request.decidedAt && <div>
                  <dt>Decided</dt>
                  <dd>{formatWhen(request.decidedAt)}{request.decidedByLabel ? ` · ${request.decidedByLabel}` : ''}</dd>
                </div>}
              </dl>
              {request.reason && <p className="release-reason">{request.reason}</p>}
              {request.error && <div className="release-error"><Icon icon={CircleAlert} /><span>{request.error}</span></div>}
              {request.resultJson && <details className="release-evidence"><summary>Evidence</summary><pre>{formatResult(request.resultJson)}</pre></details>}
              {canDecide && decidable(request) && <div className="release-decide">
                <button className="button primary" type="button" disabled={Boolean(busyId)} onClick={() => void approve(request)}>{busyId === request.id ? <><Icon icon={LoaderCircle} className="releases-spin" /> Working…</> : <><Icon icon={Check} /> Approve</>}</button>
                <button className="button secondary" type="button" disabled={Boolean(busyId)} onClick={() => openReject(request)}><Icon icon={X} /> Reject</button>
              </div>}
            </li>)}
          </ul>}

    {rejectTarget && <Dialog title={`Reject ${actionLabel(rejectTarget.action).toLowerCase()} request`} subtitle="The requesting agent will see your reason." busy={Boolean(busyId)} dirty={rejectReason.trim() !== ''} onClose={() => { if (!busyId) { setRejectTarget(null); setRejectReason(''); } }}>
      <form onSubmit={submitReject} noValidate>
        <fieldset disabled={Boolean(busyId)}>
          <label htmlFor="release-reject-reason">Reason (optional)</label>
          <textarea id="release-reject-reason" data-dialog-initial-focus rows={4} maxLength={1000} value={rejectReason} onChange={event => setRejectReason(event.target.value)} placeholder="Explain why this release should not proceed." />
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
