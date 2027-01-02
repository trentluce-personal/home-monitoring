import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import {
  Activity,
  Boxes,
  Check,
  CircleAlert,
  Clock,
  FileText,
  GitBranch,
  GitPullRequest,
  History,
  Link2,
  LoaderCircle,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  ShieldAlert,
  Timer,
  X,
} from 'lucide-react';
import { Icon } from './Icon';
import { ledgerApi, type LedgerSession, type LedgerTask, type LedgerTaskStatus } from '../ledger-api';
import { PanelResizeHandle, useMediaQuery, usePersistentCollapse, useResizablePanel } from './useResizablePanel';
import './SessionLedger.css';

const statusLabels: Record<LedgerTaskStatus | LedgerSession['status'], string> = {
  active: 'Active',
  idle: 'Idle',
  blocked: 'Blocked',
  completed: 'Completed',
  abandoned: 'Abandoned',
};

function formatTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function relativeTime(value: string | null | undefined): string {
  if (!value) return 'unknown';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const seconds = Math.round((date.getTime() - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, 'second');
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, 'hour');
  const days = Math.round(hours / 24);
  if (Math.abs(days) < 30) return formatter.format(days, 'day');
  return formatter.format(Math.round(days / 30), 'month');
}

function taskStatusTone(status: LedgerTaskStatus): string {
  if (status === 'blocked') return 'warning';
  if (status === 'completed') return 'success';
  if (status === 'abandoned') return 'muted';
  return 'active';
}

function sessionRepos(session: LedgerSession): string[] {
  return [...new Set(session.tasks.flatMap(task => task.repos.map(repo => repo.fullName)))].sort();
}

function TaskDetail({ task, sessions }: { task: LedgerTask; sessions: LedgerSession[] }) {
  const chatName = (id: string) => sessions.find(session => session.id === id)?.title ?? id;
  return (
    <article className="session-task-detail" aria-labelledby="session-task-title">
      <header className="session-task-head">
        <div>
          <p className="session-detail-eyebrow">Task detail</p>
          <h3 id="session-task-title">{task.title}</h3>
        </div>
        <span className={`ledger-status ${taskStatusTone(task.status)}`}>{statusLabels[task.status]}</span>
      </header>
      <p className={task.summary ? 'session-task-summary' : 'session-task-summary empty'}>
        {task.summary || 'No summary recorded yet. Agents write a concise summary when work pauses or ends.'}
      </p>
      <div className="session-task-meta">
        <span><Icon icon={Clock} /> Updated {relativeTime(task.updatedAt)}</span>
        <span><Icon icon={Timer} /> Started {formatTime(task.createdAt)}</span>
        {task.endedAt && <span><Icon icon={Check} /> Ended {formatTime(task.endedAt)}</span>}
      </div>
      {task.backlogTaskId && (
        <div className="session-task-link">
          <Icon icon={Link2} />
          <span>Backlog task</span>
          <code>{task.backlogTaskId}</code>
        </div>
      )}
      {task.sessionIds && (
        <section className="session-task-chats" aria-label="Chats on this task">
          <h4>Chats</h4>
          <ul className="session-chip-list">
            {task.sessionIds.map(id => (
              <li key={id}><span className="session-chip">{chatName(id)}{task.editorSessionId === id ? ' · editing' : ''}</span></li>
            ))}
          </ul>
        </section>
      )}
      {task.blockers.length > 0 && (
        <section className="session-blockers" aria-label="Blockers">
          <h4><Icon icon={ShieldAlert} /> Blockers</h4>
          <ul>
            {task.blockers.map((blocker, index) => <li key={`${blocker}-${index}`}>{blocker}</li>)}
          </ul>
        </section>
      )}
      <div className="session-task-grid">
        <section aria-label="Repositories and branches">
          <h4><Icon icon={GitBranch} /> Repositories</h4>
          {task.repos.length === 0 && <p className="session-empty-line">No repositories recorded.</p>}
          <ul className="session-chip-list">
            {task.repos.map(repo => (
              <li key={repo.fullName}>
                <span className="session-chip"><Icon icon={Boxes} />{repo.fullName}{repo.branch ? ` · ${repo.branch}` : ''}</span>
              </li>
            ))}
          </ul>
          {task.branches.length > 0 && (
            <ul className="session-chip-list session-sub-list">
              {task.branches.map(branch => (
                <li key={`${branch.repo}:${branch.name}`}>
                  <span className="session-chip subtle"><Icon icon={GitBranch} />{branch.name}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-label="Pull requests">
          <h4><Icon icon={GitPullRequest} /> Pull requests</h4>
          {task.pullRequests.length === 0 && <p className="session-empty-line">No pull requests recorded.</p>}
          <ul className="session-link-list">
            {task.pullRequests.map(pull => (
              <li key={`${pull.repo}:${pull.number}`}>
                {pull.url
                  ? <a href={pull.url} target="_blank" rel="noreferrer">{pull.repo}#{pull.number}</a>
                  : <span>{pull.repo}#{pull.number}</span>}
                <span className={`ledger-status ${pull.state === 'merged' ? 'success' : pull.state === 'open' ? 'active' : 'muted'}`}>{pull.state}</span>
              </li>
            ))}
          </ul>
        </section>
        <section aria-label="Artifacts">
          <h4><Icon icon={FileText} /> Artifacts</h4>
          {task.artifacts.length === 0 && <p className="session-empty-line">No artifacts recorded.</p>}
          <ul className="session-link-list">
            {task.artifacts.map((artifact, index) => (
              <li key={`${artifact.kind}:${artifact.ref}:${index}`}>
                <span className="session-artifact-kind">{artifact.kind}</span>
                {artifact.url
                  ? <a href={artifact.url} target="_blank" rel="noreferrer">{artifact.label || artifact.ref}</a>
                  : <span>{artifact.label || artifact.ref}</span>}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </article>
  );
}

export function SessionLedger() {
  const [sessions, setSessions] = useState<LedgerSession[]>([]);
  const [tasks, setTasks] = useState<LedgerTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [status, setStatus] = useState<'all' | 'active' | 'completed' | 'abandoned'>('all');
  const [repo, setRepo] = useState('all');
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [selectedTaskId, setSelectedTaskId] = useState('');
  const narrow = useMediaQuery('(max-width: 850px)');
  const [listCollapsed, setListCollapsed] = usePersistentCollapse('sessions-list', false);
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const listOpen = narrow ? mobileListOpen : !listCollapsed;
  const listPanel = useResizablePanel({ id: 'sessions-list', label: 'sessions list', defaultSize: 320, minSize: 240, maxSize: 520, side: 'left', enabled: !narrow && !listCollapsed });

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const filter = {
        ...(status === 'all' ? {} : { status }),
        ...(repo === 'all' ? {} : { repo }),
        limit: 100,
      };
      const [sessionData, taskData] = await Promise.all([
        ledgerApi.sessions(filter),
        ledgerApi.tasks(filter),
      ]);
      setSessions(sessionData.sessions);
      setTasks(taskData.tasks);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load the session ledger.');
    } finally {
      setLoading(false);
    }
  }, [status, repo]);

  useEffect(() => { void load(); }, [load]);

  const repos = useMemo(() => {
    const names = new Set<string>();
    for (const session of sessions) for (const name of sessionRepos(session)) names.add(name);
    for (const task of tasks) for (const item of task.repos) names.add(item.fullName);
    return [...names].sort();
  }, [sessions, tasks]);

  const activeSessions = sessions.filter(session => session.status === 'active').length;
  const activeTasks = tasks.filter(task => task.status === 'active' || task.status === 'blocked').length;
  const selectedSession = sessions.find(session => session.id === selectedSessionId) ?? sessions[0] ?? null;
  const sessionTasks = selectedSession
    ? (selectedSession.tasks.length ? selectedSession.tasks : tasks.filter(task => task.sessionId === selectedSession.id))
    : [];
  const selectedTask = sessionTasks.find(task => task.id === selectedTaskId) ?? sessionTasks[0] ?? null;

  return (
    <div className="session-ledger">
      <header className="session-ledger-head">
        <div className="session-ledger-title">
          <p className="eyebrow">CROSS-SESSION CONTEXT</p>
          <h1>Session ledger</h1>
          <p>Active work, handoff summaries, and the branches and pull requests they own.</p>
        </div>
        <div className="session-ledger-actions">
          <label className="session-ledger-field">
            <span>Status</span>
            <select value={status} onChange={event => setStatus(event.target.value as typeof status)}>
              <option value="all">All sessions</option>
              <option value="active">Active</option>
              <option value="completed">Completed</option>
              <option value="abandoned">Abandoned</option>
            </select>
          </label>
          <label className="session-ledger-field">
            <span>Repository</span>
            <select value={repo} onChange={event => setRepo(event.target.value)}>
              <option value="all">All repositories</option>
              {repos.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <button className="button secondary" type="button" aria-label={listOpen ? 'Hide sessions list' : 'Show sessions list'} aria-expanded={listOpen} aria-controls="session-list-panel" onClick={() => { if (narrow) setMobileListOpen(open => !open); else setListCollapsed(value => !value); }}>
            <Icon icon={listOpen ? PanelLeftClose : PanelLeftOpen} /> <span>{listOpen ? 'Hide list' : 'Show list'}</span>
          </button>
          <button className="button secondary" type="button" onClick={() => void load()} disabled={loading}>
            <Icon icon={RefreshCw} className={loading ? 'spin' : ''} /> Refresh
          </button>
        </div>
      </header>

      <div className="session-ledger-stats" aria-label="Ledger summary">
        <div className="session-stat"><span className="session-stat-icon"><Icon icon={Activity} /></span><strong>{activeSessions}</strong><span>Active sessions</span></div>
        <div className="session-stat"><span className="session-stat-icon"><Icon icon={Timer} /></span><strong>{activeTasks}</strong><span>Open tasks</span></div>
        <div className="session-stat"><span className="session-stat-icon"><Icon icon={History} /></span><strong>{sessions.length}</strong><span>Sessions in view</span></div>
        <div className="session-stat"><span className="session-stat-icon"><Icon icon={GitPullRequest} /></span><strong>{tasks.reduce((count, task) => count + task.pullRequests.length, 0)}</strong><span>Pull requests</span></div>
      </div>

      {error && <div className="error-banner" role="alert"><p>{error}</p><button className="text-button" type="button" onClick={() => void load()}>Try again</button></div>}

      {loading && sessions.length === 0 ? (
        <div className="state-panel session-ledger-state" role="status"><Icon icon={LoaderCircle} className="spin" /><p>Loading the session ledger…</p></div>
      ) : sessions.length === 0 ? (
        <div className="state-panel session-ledger-state">
          <span className="state-symbol" aria-hidden="true"><Icon icon={History} /></span>
          <h2>No sessions recorded</h2>
          <p>Agents write a session and task summary to the ledger before starting work and when work ends.</p>
        </div>
      ) : (
        <div className={`session-ledger-grid${listOpen ? '' : ' list-collapsed'}`} style={{ '--session-list-width': `${listPanel.size}px` } as CSSProperties}>
          {narrow && listOpen && <button className="panel-backdrop" type="button" aria-label="Dismiss sessions list overlay" onClick={() => setMobileListOpen(false)} />}
          <section id="session-list-panel" className="session-list" aria-label="Sessions">
            {!narrow && listOpen && <PanelResizeHandle side="right" separator={listPanel.separatorProps} />}
            <div className="session-list-head"><h2>Sessions</h2><span>{sessions.length}</span>{narrow && <button className="icon-button session-list-close" type="button" aria-label="Close sessions list" onClick={() => setMobileListOpen(false)}><Icon icon={X} /></button>}</div>
            <ul>
              {sessions.map(session => (
                <li key={session.id}>
                  <button
                    type="button"
                    className={`session-row ${selectedSession?.id === session.id ? 'selected' : ''}`}
                    aria-current={selectedSession?.id === session.id ? 'true' : undefined}
                    onClick={() => { setSelectedSessionId(session.id); setSelectedTaskId(''); }}
                  >
                    <span className="session-row-top">
                      <span className="session-row-title">{session.title}</span>
                      <span className={`ledger-status ${session.status}`}>{statusLabels[session.status]}</span>
                    </span>
                    <span className="session-row-meta">{session.tasks.length} {session.tasks.length === 1 ? 'task' : 'tasks'} · {relativeTime(session.updatedAt)}</span>
                    <span className="session-row-summary">{session.summary || 'No session summary yet.'}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <section className="session-detail" aria-label="Session detail">
            {selectedSession ? (
              <>
                <header className="session-detail-head">
                  <div>
                    <p className="session-detail-eyebrow">Session</p>
                    <h2>{selectedSession.title}</h2>
                    <p className="session-detail-id"><code>{selectedSession.id}</code>{selectedSession.agent ? ` · ${selectedSession.agent}` : ''}</p>
                  </div>
                  <span className={`ledger-status ${selectedSession.status}`}>{statusLabels[selectedSession.status]}</span>
                </header>
                <p className={selectedSession.summary ? 'session-summary-full' : 'session-summary-full empty'}>
                  {selectedSession.summary || 'No session summary yet. Keep it concise and link artifacts instead of pasting transcripts.'}
                </p>
                <div className="session-detail-meta">
                  <span><Icon icon={Timer} /> Started {formatTime(selectedSession.startedAt)}</span>
                  <span><Icon icon={Clock} /> Updated {formatTime(selectedSession.updatedAt)}</span>
                  {selectedSession.endedAt && <span><Icon icon={Check} /> Ended {formatTime(selectedSession.endedAt)}</span>}
                </div>

                <div className="session-task-section">
                  <div className="session-list-head"><h3>Tasks</h3><span>{sessionTasks.length}</span></div>
                  {sessionTasks.length === 0 ? (
                    <p className="session-empty-line">No tasks recorded for this session.</p>
                  ) : (
                    <ul className="session-task-list">
                      {sessionTasks.map(task => (
                        <li key={task.id}>
                          <button
                            type="button"
                            className={`session-task-row ${selectedTask?.id === task.id ? 'selected' : ''}`}
                            aria-current={selectedTask?.id === task.id ? 'true' : undefined}
                            onClick={() => setSelectedTaskId(task.id)}
                          >
                            <span className="session-task-row-top">
                              <span>{task.title}</span>
                              <span className={`ledger-status ${taskStatusTone(task.status)}`}>{statusLabels[task.status]}</span>
                            </span>
                            <span className="session-task-row-summary">{task.summary || 'No summary yet.'}</span>
                            <span className="session-task-row-meta">{task.repos.map(repo => repo.fullName).join(', ') || 'No repositories'} · {relativeTime(task.updatedAt)}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {selectedTask
                  ? <TaskDetail task={selectedTask} sessions={sessions} />
                  : <div className="session-empty-detail"><Icon icon={CircleAlert} /><p>Select a task to see its summary, blockers, branches, pull requests, and artifacts.</p></div>}
              </>
            ) : <p className="session-empty-line">Select a session.</p>}
          </section>
        </div>
      )}
    </div>
  );
}
