import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Check, CircleAlert, LoaderCircle, Monitor, RefreshCw, X } from 'lucide-react';
import {
  approveBrowserProdRequest,
  listBrowserProdRequests,
  rejectBrowserProdRequest,
  type BrowserProdRequest,
  type BrowserProdStatus,
} from '../browser-prod-api';
import { useAuth } from './AuthGate';
import { Dialog } from './Dialog';
import { Icon } from './Icon';

const statusLabels: Record<BrowserProdStatus, string> = {
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  expired: 'Expired',
};

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

function formatWhen(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : value;
}

export function BrowserProdPanel({ active, canOperate }: { active: boolean; canOperate: boolean }) {
  const { user } = useAuth();
  const [requests, setRequests] = useState<BrowserProdRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [rejectTarget, setRejectTarget] = useState<BrowserProdRequest | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const canDecide = user?.role === 'owner';
  const pending = useMemo(() => requests.filter(request => request.status === 'pending').length, [requests]);

  const load = useCallback(async (silent = false) => {
    if (!canOperate) return;
    if (!silent) setLoading(true);
    setError('');
    try {
      const result = await listBrowserProdRequests();
      setRequests([...result.requests].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch (cause) {
      if (!silent) setError(message(cause, 'Could not load prod browser requests.'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [canOperate]);

  useEffect(() => {
    if (!active || !canOperate) {
      setRequests([]);
      setLoading(false);
      return;
    }
    void load();
    const timer = window.setInterval(() => void load(true), 15_000);
    return () => window.clearInterval(timer);
  }, [active, canOperate, load]);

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

  async function approve(request: BrowserProdRequest) {
    if (busyId) return;
    setBusyId(request.id);
    setActionError('');
    setNotice('');
    try {
      await approveBrowserProdRequest(request.id);
      setNotice('Prod browser request approved.');
      await load(true);
    } catch (cause) {
      setActionError(message(cause, 'Could not approve the prod browser request.'));
    } finally {
      setBusyId('');
    }
  }

  function openReject(request: BrowserProdRequest) {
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
      await rejectBrowserProdRequest(rejectTarget.id, rejectReason.trim() || undefined);
      setRejectTarget(null);
      setRejectReason('');
      setNotice('Prod browser request rejected.');
      await load(true);
    } catch (cause) {
      setActionError(message(cause, 'Could not reject the prod browser request.'));
    } finally {
      setBusyId('');
    }
  }

  if (!canOperate) return null;

  return <section className="release-dev-panel" aria-label="Prod browser">
    <div className="release-dev-head">
      <h2>Prod browser</h2>
      <span className="releases-summary"><strong>{pending}</strong> pending</span>
      <button className="button secondary" type="button" onClick={() => void refresh()} disabled={loading || refreshing}>
        <Icon icon={RefreshCw} className={refreshing ? 'releases-spin' : ''} /> Refresh
      </button>
    </div>

    {notice && <div className="releases-notice" role="status">{notice}</div>}
    {actionError && <div className="error-banner" role="alert"><p>{actionError}</p><button className="text-button" onClick={() => setActionError('')}>Dismiss</button></div>}

    {loading
      ? <div className="releases-state" role="status"><Icon icon={LoaderCircle} className="releases-spin" /><span>Loading prod browser requests…</span></div>
      : error
        ? <div className="releases-state releases-error" role="alert"><Icon icon={CircleAlert} /><span>{error}</span><button className="button secondary" type="button" onClick={() => void load()}>Try again</button></div>
        : requests.length === 0
          ? <p className="release-muted">No prod browser requests.</p>
          : <ul className="releases-list">
            {requests.map(request => <li key={request.id} className={`release-card is-${request.status}`}>
              <div className="release-card-head">
                <span className="release-action"><Icon icon={Monitor} /> Open</span>
                <span className={`release-status is-${request.status}`}>{statusLabels[request.status]}</span>
                <time className="release-time" dateTime={request.createdAt} title={formatWhen(request.createdAt)}>{formatWhen(request.createdAt)}</time>
              </div>
              <dl className="release-facts">
                <div>
                  <dt>Path</dt>
                  <dd><code>{request.path}</code></dd>
                </div>
                <div>
                  <dt>Viewport</dt>
                  <dd>{request.viewport} · {request.colorScheme}</dd>
                </div>
                <div>
                  <dt>Prod revision</dt>
                  <dd><code>{request.prodRevision}</code></dd>
                </div>
                <div>
                  <dt>Requested by</dt>
                  <dd>{request.requestedByLabel || 'Unknown'}</dd>
                </div>
                {request.sessionId && <div>
                  <dt>Session</dt>
                  <dd><code>{request.sessionId}</code></dd>
                </div>}
                {request.decidedAt && <div>
                  <dt>Decided</dt>
                  <dd>{formatWhen(request.decidedAt)}{request.decidedByLabel ? ` · ${request.decidedByLabel}` : ''}</dd>
                </div>}
              </dl>
              {request.reason && <p className="release-reason">{request.reason}</p>}
              {request.error && <div className="release-error"><Icon icon={CircleAlert} /><span>{request.error}</span></div>}
              {canDecide && request.status === 'pending' && <div className="release-decide">
                <button className="button primary" type="button" disabled={Boolean(busyId)} onClick={() => void approve(request)}>{busyId === request.id ? <><Icon icon={LoaderCircle} className="releases-spin" /> Working…</> : <><Icon icon={Check} /> Approve</>}</button>
                <button className="button secondary" type="button" disabled={Boolean(busyId)} onClick={() => openReject(request)}><Icon icon={X} /> Reject</button>
              </div>}
            </li>)}
          </ul>}

    {rejectTarget && <Dialog title="Reject prod browser request" subtitle="The requesting agent will see your reason." busy={Boolean(busyId)} dirty={rejectReason.trim() !== ''} onClose={() => { if (!busyId) { setRejectTarget(null); setRejectReason(''); } }}>
      <form onSubmit={submitReject} noValidate>
        <fieldset disabled={Boolean(busyId)}>
          <label htmlFor="browser-prod-reject-reason">Reason (optional)</label>
          <textarea id="browser-prod-reject-reason" data-dialog-initial-focus rows={4} maxLength={1000} value={rejectReason} onChange={event => setRejectReason(event.target.value)} placeholder="Explain why this prod browser session should not open." />
        </fieldset>
        <div className="dialog-actions">
          <div className="action-spacer" />
          <button className="button secondary" type="button" disabled={Boolean(busyId)} onClick={() => { setRejectTarget(null); setRejectReason(''); }}>Cancel</button>
          <button className="button primary" disabled={Boolean(busyId)}>{busyId ? 'Rejecting…' : 'Reject request'}</button>
        </div>
      </form>
    </Dialog>}
  </section>;
}
