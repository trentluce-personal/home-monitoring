import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { ledgerApi, type LedgerTask } from '../ledger-api';
import { useAuth } from './AuthGate';
import './ChatTasks.css';

const message = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong.';

/** Freeing another chat's task needs a second press. */
function FreeButton({ title, disabled, onFree }: { title: string; disabled: boolean; onFree: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return <button type="button" className={`chat-task-button${armed ? ' armed' : ''}`} disabled={disabled}
    aria-label={`${armed ? 'Confirm free' : 'Free'}: ${title}`} onBlur={() => setArmed(false)}
    onKeyDown={event => { if (event.key === 'Escape') setArmed(false); }}
    onClick={event => {
      event.currentTarget.focus();
      setArmed(!armed);
      if (armed) onFree();
    }}>{armed ? 'Sure?' : 'Free'}</button>;
}

interface Data {
  linked: LedgerTask[];
  open: LedgerTask[];
  chats: Map<string, string>;
}

/**
 * The tasks of one chat, and which chat may change each one's code. Renders
 * nothing unless central sessions are switched on.
 */
export function ChatTasks({ sessionId, title, workspaceId }: { sessionId: string; title: string; workspaceId: string }) {
  const { user } = useAuth();
  const canChange = !user || user.role === 'owner' || user.role === 'admin';
  const [enabled, setEnabled] = useState(false);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState('');
  const version = useRef(0);

  useEffect(() => {
    api.status().then(status => setEnabled(status.centralSessions === true)).catch(() => {});
  }, []);

  const load = useCallback(async () => {
    const started = ++version.current;
    try {
      const [linked, open, sessions] = await Promise.all([
        ledgerApi.tasks({ sessionId, limit: 50 }),
        ledgerApi.tasks({ status: 'active', limit: 200 }),
        ledgerApi.sessions({ limit: 200 }),
      ]);
      if (started !== version.current) return;
      setData({
        linked: linked.tasks, open: open.tasks,
        chats: new Map(sessions.sessions.map(session => [session.id, session.title])),
      });
      setError('');
    } catch (cause) {
      if (started === version.current) setError(message(cause));
    }
  }, [sessionId]);

  useEffect(() => {
    if (!enabled) return;
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 10_000);
    return () => window.clearInterval(timer);
  }, [enabled, load]);

  if (!enabled) return null;

  async function change(request: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setActionError('');
    try {
      await request();
    } catch (cause) {
      setActionError(message(cause));
    }
    await load();
    setBusy(false);
  }

  const chat = { sessionId, title, workspaceId };
  const linked = data?.linked ?? [];
  const others = (data?.open ?? []).filter(task => !linked.some(item => item.id === task.id));
  const editing = linked.filter(task => task.editorSessionId === sessionId).length;

  return <details className="chat-tasks">
    <summary>Tasks <span>{linked.length}{editing ? ` · editing ${editing}` : ''}</span></summary>
    <div className="chat-tasks-body">
      {error && <p className="form-error" role="alert">{error}</p>}
      {actionError && <p className="form-error" role="alert">{actionError}</p>}
      <ul>
        {linked.map(task => {
          const holder = task.editorSessionId;
          const ended = task.status === 'completed' || task.status === 'abandoned';
          const chats = task.sessionIds?.length ?? 1;
          return <li key={task.id}>
            <div className="chat-task-text">
              <strong>{task.title}</strong>
              <span>
                {ended ? 'Ended' : !holder ? 'Free' : holder === sessionId ? 'Editing here'
                  : `Editing in ${data?.chats.get(holder) ?? holder}`}
                {chats > 1 ? ` · ${chats} chats` : ''}
              </span>
              {task.summary && <span>{task.summary}</span>}
            </div>
            {canChange && !ended && (holder === sessionId
              ? <button type="button" className="chat-task-button" disabled={busy} aria-label={`Release: ${task.title}`}
                onClick={() => void change(() => ledgerApi.release(task.id, { sessionId }))}>Release</button>
              : holder
                ? <FreeButton title={task.title} disabled={busy}
                  onFree={() => void change(() => ledgerApi.release(task.id, { force: true }))} />
                : <button type="button" className="chat-task-button" disabled={busy} aria-label={`Edit here: ${task.title}`}
                  onClick={() => void change(() => ledgerApi.claim(task.id, chat))}>Edit here</button>)}
          </li>;
        })}
      </ul>
      {canChange && others.length > 0 && <div className="chat-tasks-link">
        <select aria-label="Task to link" value={choice} onChange={event => setChoice(event.target.value)}>
          <option value="">Choose a task</option>
          {others.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select>
        <button type="button" className="chat-task-button" disabled={busy || !choice}
          onClick={() => void change(async () => { await ledgerApi.link(choice, chat); setChoice(''); })}>Link task</button>
      </div>}
    </div>
  </details>;
}
