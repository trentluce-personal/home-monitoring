import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Plus } from 'lucide-react';
import { centralApi, type CentralChat } from '../central-api';
import { ledgerApi, type LedgerTask } from '../ledger-api';
import type { OpenCodeMessage } from '../agent-workspaces-api';
import { ChatMessage } from './AgentWorkspaces';
import { AgentQuestionForm } from './AgentQuestionForm';
import { ChatTasks } from './ChatTasks';
import { Icon } from './Icon';
import './CentralChats.css';

const labels = { waiting: 'Queued', working: 'Working', needs_you: 'Needs you', idle: 'Idle' };
const message = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong.';

/** The server appends folder notes to a message; people do not need to read them back. */
function visible(entry: OpenCodeMessage): OpenCodeMessage {
  if (entry.info.role !== 'user') return entry;
  return {
    ...entry,
    parts: entry.parts.map(part => (part.type === 'text' && typeof part.text === 'string'
      ? { ...part, text: part.text.split('\n\n---\nThis chat\'s session id')[0] }
      : part)),
  };
}

function NewChat({ onCreated, onCancel }: { onCreated: (chat: CentralChat) => void; onCancel: () => void }) {
  const [tasks, setTasks] = useState<LedgerTask[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [taskTitle, setTaskTitle] = useState('');
  const [repos, setRepos] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    ledgerApi.tasks({ status: 'active', limit: 100 })
      .then(data => setTasks(data.tasks.filter(task => task.repos.length)))
      .catch(cause => setError(message(cause)));
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const list = repos.split(/[\s,]+/).filter(Boolean);
    try {
      onCreated((await centralApi.create({
        title, message: text, taskIds: chosen,
        ...(taskTitle.trim() || list.length ? { newTask: { title: taskTitle.trim() || title, repos: list } } : {}),
      })).chat);
    } catch (cause) {
      setError(message(cause));
      setBusy(false);
    }
  }
  return <form className="central-new" aria-label="New central chat" onSubmit={event => void submit(event)}>
    <h2>New chat</h2>
    <label>Title<input required maxLength={120} value={title} onChange={event => setTitle(event.target.value)} /></label>
    <label>First message<textarea required rows={4} maxLength={20000} value={text} onChange={event => setText(event.target.value)} /></label>
    {tasks.length > 0 && <fieldset>
      <legend>Continue tasks</legend>
      {tasks.map(task => <label key={task.id} className="central-check">
        <input type="checkbox" checked={chosen.includes(task.id)} onChange={event => setChosen(current => (
          event.target.checked ? [...current, task.id] : current.filter(id => id !== task.id)
        ))} />{task.title}
      </label>)}
    </fieldset>}
    <label>New task (optional)<input maxLength={200} value={taskTitle} onChange={event => setTaskTitle(event.target.value)} /></label>
    <label>New task repositories<input placeholder="owner/name" value={repos} onChange={event => setRepos(event.target.value)} /></label>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="central-actions">
      <button type="submit" className="button primary" disabled={busy}>{busy ? 'Starting…' : 'Start chat'}</button>
      <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}

function Conversation({ chat, messages, changed }: { chat: CentralChat; messages: OpenCodeMessage[]; changed: () => Promise<void> }) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const request = chat.status === 'needs_you' ? chat.request : null;
  const canSend = chat.status === 'idle' || (chat.status === 'needs_you' && !request);
  useEffect(() => { bottom.current?.scrollIntoView({ block: 'end' }); }, [messages.length, request?.id]);

  async function act(work: () => Promise<unknown>) {
    setError('');
    try {
      await work();
      await changed();
    } catch (cause) {
      setError(message(cause));
      throw cause;
    }
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    if (busy || !canSend || !draft.trim()) return;
    setBusy(true);
    await act(async () => { await centralApi.send(chat.id, draft); setDraft(''); }).catch(() => {});
    setBusy(false);
  }

  return <>
    {chat.sessionId && <ChatTasks key={chat.sessionId} sessionId={chat.sessionId} title={chat.title} workspaceId="" />}
    <p className="central-note" role="status">{chat.note}</p>
    <div className="central-messages">
      {messages.map(entry => <ChatMessage key={entry.info.id} entry={visible(entry)} streaming={false} questionPending={Boolean(request)} />)}
      <div ref={bottom} />
    </div>
    {request?.kind === 'question' && <AgentQuestionForm key={request.id}
      request={{ id: request.id, sessionID: chat.sessionId!, questions: request.questions }}
      respond={async answers => {
        await act(() => answers ? centralApi.reply(chat.id, { answers }) : centralApi.stop(chat.id));
      }} />}
    {request?.kind === 'permission' && <div className="central-actions" role="group" aria-label="Approval">
      <span>Allow {request.questions[0]?.question}?</span>
      <button type="button" className="button primary" onClick={() => void act(() => centralApi.reply(chat.id, { permission: 'once' })).catch(() => {})}>Allow once</button>
      <button type="button" className="button secondary" onClick={() => void act(() => centralApi.reply(chat.id, { permission: 'reject' })).catch(() => {})}>Reject</button>
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <form className="central-composer" onSubmit={event => void send(event)}>
      <textarea aria-label="Message the agent" rows={2} maxLength={20000} placeholder="Message the agent" value={draft}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form!.requestSubmit(); }
        }} />
      {chat.status === 'working' || chat.status === 'waiting'
        ? <button type="button" className="button secondary" onClick={() => void act(() => centralApi.stop(chat.id)).catch(() => {})}>Stop</button>
        : <button type="submit" className="button primary" disabled={busy || !canSend || !draft.trim()}>Send</button>}
    </form>
  </>;
}

export function CentralChats({ active }: { active: boolean }) {
  const [chats, setChats] = useState<CentralChat[] | null>(null);
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<{ chat: CentralChat; messages: OpenCodeMessage[] } | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const version = useRef(0);

  const load = useCallback(async () => {
    const started = ++version.current;
    try {
      const list = (await centralApi.list()).chats;
      const next = selected ? await centralApi.get(selected) : null;
      if (started !== version.current) return;
      setChats(list);
      setDetail(next);
      setError('');
    } catch (cause) {
      if (started === version.current) setError(message(cause));
    }
  }, [selected]);

  const running = detail?.chat.status === 'working' || detail?.chat.status === 'waiting';
  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, running ? 1500 : 5000);
    return () => window.clearInterval(timer);
  }, [active, load, running]);

  const open = detail?.chat.id === selected ? detail : null;
  return <div className={`central-chats${selected || creating ? ' has-open' : ''}`}>
    <aside aria-label="Central chats">
      <button type="button" className="button primary" onClick={() => { setCreating(true); setSelected(''); }}><Icon icon={Plus} /> New chat</button>
      {chats === null && !error && <p role="status">Loading chats…</p>}
      {chats?.length === 0 && <p>No chats yet.</p>}
      <ul>
        {[...chats ?? []].reverse().map(chat => <li key={chat.id}>
          <button type="button" className="central-row" aria-current={chat.id === selected ? 'true' : undefined}
            onClick={() => { setCreating(false); setSelected(chat.id); }}>
            <span>{chat.title}</span>
            <span className={`central-status ${chat.status}`}>{labels[chat.status]}</span>
          </button>
        </li>)}
      </ul>
    </aside>
    <section className="central-main">
      {error && <div className="error-banner" role="alert"><p>{error}</p><button type="button" className="text-button" onClick={() => void load()}>Try again</button></div>}
      {(selected || creating) && <button type="button" className="text-button central-back" onClick={() => { setSelected(''); setCreating(false); }}><Icon icon={ArrowLeft} /> Chats</button>}
      {creating ? <NewChat onCancel={() => setCreating(false)} onCreated={chat => { setCreating(false); setSelected(chat.id); }} />
        : open ? <>
          <header><h2>{open.chat.title}</h2><span className={`central-status ${open.chat.status}`}>{labels[open.chat.status]}</span></header>
          <Conversation key={open.chat.id} chat={open.chat} messages={open.messages} changed={load} />
        </> : <p className="central-empty">{selected ? 'Opening chat…' : 'Choose a chat or start a new one.'}</p>}
    </section>
  </div>;
}
