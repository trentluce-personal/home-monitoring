import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Plus } from 'lucide-react';
import { jobsApi, type Job, type JobDraft } from '../jobs-api';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import './JobsWorkspace.css';

const failed = (job: Job) => job.status === 'needs_you' && (job.waitingOn === 'error' || job.waitingOn === 'stalled');

const columns: Array<{ key: string; label: string; holds: (job: Job) => boolean }> = [
  { key: 'waiting', label: 'Waiting', holds: job => job.status === 'waiting' },
  { key: 'working', label: 'Working', holds: job => job.status === 'working' },
  { key: 'needs-you', label: 'Needs you', holds: job => job.status === 'needs_you' },
  { key: 'ready', label: 'Ready to try', holds: job => job.status === 'ready' },
  { key: 'done', label: 'Done', holds: job => job.status === 'done' },
];

const waitingLabels = {
  question: 'Question', permission: 'Permission', answer: 'Answer',
  interrupted: 'Interrupted', stalled: 'Failed', error: 'Failed',
};

function badge(job: Job): string | null {
  if (job.status === 'done') return job.outcome === 'cancelled' ? 'Cancelled' : 'Done';
  return job.waitingOn ? waitingLabels[job.waitingOn] : null;
}

function since(value: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}

const message = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong.';

/** First press arms, second cancels; it disarms on blur, Escape or after a few seconds. */
function CancelButton({ job, onCancel }: { job: Job; onCancel: () => Promise<void> }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return <button type="button" className={`jobs-cancel${armed ? ' armed' : ''}`} disabled={busy}
    aria-label={`${armed ? 'Confirm cancel' : 'Cancel job'}: ${job.title}`}
    onBlur={() => setArmed(false)} onKeyDown={event => { if (event.key === 'Escape') setArmed(false); }}
    onClick={event => {
      // Safari does not focus clicked buttons, and blur is what disarms.
      event.currentTarget.focus();
      if (!armed) { setArmed(true); return; }
      setArmed(false);
      setBusy(true);
      void onCancel().finally(() => setBusy(false));
    }}>{busy ? 'Cancelling…' : armed ? 'Sure?' : 'Cancel'}</button>;
}

const openInSession = (job: Job) => job.waitingOn === 'question' || job.waitingOn === 'permission';

/** The draft stays if sending fails or the board refreshes. */
function AnswerForm({ job, onAnswer }: { job: Job; onAnswer: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !text.trim()) return;
    setBusy(true);
    if (!await onAnswer(text)) setBusy(false);
  }
  return <form className="jobs-form jobs-answer" onSubmit={event => void submit(event)}>
    <textarea aria-label={`Answer: ${job.title}`} required rows={2} maxLength={20000} value={text}
      onChange={event => setText(event.target.value)} />
    <button type="submit" className="button secondary" disabled={busy} aria-label={`Send answer: ${job.title}`}>
      {busy ? 'Sending…' : 'Send'}
    </button>
  </form>;
}

function DoneButton({ job, onDone }: { job: Job; onDone: () => Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  return <button type="button" className="button secondary" disabled={busy} aria-label={`Mark done: ${job.title}`}
    onClick={() => { setBusy(true); void onDone().then(ok => { if (!ok) setBusy(false); }); }}>
    {busy ? 'Saving…' : 'Mark done'}
  </button>;
}

function NewJob({ onClose, onCreated }: { onClose: () => void; onCreated: (job: Job) => void }) {
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [repos, setRepos] = useState('');
  const [taskId, setTaskId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const draft: JobDraft = { title, prompt, taskId: taskId.trim(), repos: repos.split(/[\s,]+/).filter(Boolean) };
    try {
      onCreated((await jobsApi.create(draft)).job);
    } catch (cause) {
      setError(message(cause));
      setBusy(false);
    }
  }
  return <Dialog title="New job" busy={busy} dirty={Boolean(title || prompt || repos || taskId)} onClose={onClose}>
    <form className="jobs-form" onSubmit={event => void submit(event)}>
      <label>Title<input data-dialog-initial-focus required maxLength={120} value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label>Instructions<textarea required rows={5} maxLength={20000} value={prompt} onChange={event => setPrompt(event.target.value)} /></label>
      <label>Repositories<input required placeholder="owner/name" value={repos} onChange={event => setRepos(event.target.value)} /></label>
      <label>Task ID (optional)<input maxLength={64} value={taskId} onChange={event => setTaskId(event.target.value)} /></label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="submit" className="button primary" disabled={busy}>{busy ? 'Adding…' : 'Add job'}</button></div>
    </form>
  </Dialog>;
}

export function JobsWorkspace({ active }: { active: boolean }) {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [creating, setCreating] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  // A slow poll must not overwrite a newer create or cancel.
  const version = useRef(0);

  const load = useCallback(async () => {
    const started = ++version.current;
    try {
      const data = await jobsApi.list();
      if (started !== version.current) return;
      setJobs(data.jobs);
      setLoadError('');
    } catch (error) {
      if (started === version.current) setLoadError(message(error));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => window.clearInterval(timer);
  }, [active, load]);

  function put(job: Job) {
    version.current += 1;
    setJobs(current => [...(current ?? []).filter(item => item.id !== job.id), job]);
  }

  async function act(request: Promise<{ job: Job }>, announce: string): Promise<boolean> {
    setActionError('');
    try {
      put((await request).job);
      setAnnouncement(announce);
      return true;
    } catch (error) {
      setActionError(message(error));
      return false;
    }
  }

  return <section className="jobs" aria-labelledby="jobs-title">
    <header className="jobs-head">
      <h1 id="jobs-title">Jobs</h1>
      <button type="button" className="button primary" onClick={() => setCreating(true)}><Icon icon={Plus} /> New job</button>
    </header>
    <div className="sr-only" role="status">{announcement}</div>
    {actionError && <div className="error-banner" role="alert"><p>{actionError}</p><button type="button" className="text-button" onClick={() => setActionError('')}>Dismiss</button></div>}
    {loadError && <div className="error-banner" role="alert"><p>{loadError}</p><button type="button" className="text-button" onClick={() => void load()}>Try again</button></div>}
    {jobs === null ? !loadError && <div className="jobs-board" role="status" aria-label="Loading jobs">
      {columns.map(column => <div className="jobs-column" key={column.key}><div className="jobs-skeleton skeleton-shimmer" /></div>)}
    </div> : <div className="jobs-board">
      {columns.map(column => {
        const items = jobs.filter(column.holds).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        return <section className={`jobs-column is-${column.key}`} key={column.key} aria-labelledby={`jobs-${column.key}`}>
          <h2 id={`jobs-${column.key}`}>{column.label} <span className="jobs-count">{items.length}</span></h2>
          <ul>
            {items.map(job => <li className={`jobs-card${failed(job) ? ' failed' : ''}`} key={job.id}>
              <h3>{job.title}</h3>
              <div className="jobs-meta">
                {badge(job) && <span className="jobs-badge">{badge(job)}</span>}
                <span title={new Date(job.statusSince).toLocaleString()}>{since(job.statusSince)}</span>
              </div>
              {job.note && <p className="jobs-note">{job.note}</p>}
              <details>
                <summary>Evidence</summary>
                <dl>
                  <dt>Repositories</dt><dd>{job.repos.join(', ')}</dd>
                  <dt>Branch</dt><dd>{job.branch}</dd>
                </dl>
                {job.evidence && <pre tabIndex={0}>{job.evidence}</pre>}
              </details>
              {job.status === 'needs_you' && !openInSession(job)
                && <AnswerForm job={job} onAnswer={text => act(jobsApi.answer(job.id, text), `Answered ${job.title}.`)} />}
              {job.status !== 'done' && <div className="jobs-actions">
                {job.status === 'ready'
                  && <DoneButton job={job} onDone={() => act(jobsApi.done(job.id), `Marked ${job.title} done.`)} />}
                <CancelButton job={job} onCancel={async () => { await act(jobsApi.cancel(job.id), `Cancelled ${job.title}.`); }} />
              </div>}
            </li>)}
          </ul>
        </section>;
      })}
    </div>}
    {creating && <NewJob onClose={() => setCreating(false)} onCreated={job => { put(job); setCreating(false); setAnnouncement(`Added ${job.title}.`); }} />}
  </section>;
}
