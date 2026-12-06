import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Bot, Check, CircleAlert, Copy, Eye, ExternalLink, LoaderCircle, MessageSquare, PanelLeftClose, PanelLeftOpen, Play, Plus, RefreshCw, Send, Square, Terminal as TerminalIcon, Trash2, User } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { codespacesApi, type GitHubDeviceStart, type GitHubStatus } from '../codespaces-api';
import {
  AgentWorkspacesApiError,
  agentApi,
  agentWorkspacesApi,
  type AgentWorkspace,
  type AgentQuestion,
  type OpenCodeMessage,
  type OpenCodePart,
  type OpenCodeSession,
} from '../agent-workspaces-api';
import { Dialog } from './Dialog';
import { AgentQuestionForm } from './AgentQuestionForm';
import { AgentChatRow } from './AgentChatRow';
import { Icon } from './Icon';
import './AgentWorkspaces.css';

type Tab = 'chat' | 'preview' | 'terminal';
type DialogKind = 'delete' | null;

function messageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

function errorText(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object') {
    const value = error as Record<string, unknown>;
    const data = value.data as Record<string, unknown> | undefined;
    if (typeof data?.message === 'string') return data.message;
    if (typeof value.message === 'string') return value.message;
    if (typeof value.name === 'string') return value.name;
  }
  return 'The agent reported an error.';
}

function displayTitle(title: string | undefined): string {
  if (!title) return 'New chat';
  return /^New session\b/.test(title) ? 'New chat' : title;
}

function terminalTheme() {
  const styles = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  return {
    background: read('--background', '#0e0e10'),
    foreground: read('--text', '#e8e8ea'),
    cursor: read('--accent', '#f59e0b'),
    selectionBackground: read('--control', '#2a2a2e'),
  };
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  function copy() {
    const clipboard = navigator.clipboard;
    setCopyError(false);
    if (!clipboard) { setCopyError(true); return; }
    void clipboard.writeText(ref.current?.innerText ?? '').then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    }).catch(() => setCopyError(true));
  }
  return (
    <div className="agent-code">
      <button className="agent-code-copy" type="button" onClick={copy} aria-label={copied ? 'Copied' : 'Copy code'} title={copied ? 'Copied' : 'Copy'}><Icon icon={copied ? Check : Copy} /></button>
      <pre ref={ref}>{children}</pre>
      {copyError && <small role="status">Clipboard unavailable. Select the code to copy it.</small>}
    </div>
  );
}

const markdownComponents: Components = {
  a: ({ node, children, ...props }) => {
    void node;
    return <a {...props} target="_blank" rel="noreferrer">{children}</a>;
  },
  pre: ({ node, children }) => {
    void node;
    return <CodeBlock>{children}</CodeBlock>;
  },
  code: ({ node, className, children, ...props }) => {
    void node;
    const block = typeof className === 'string' && className.startsWith('language-');
    return block ? <code className={className} {...props}>{children}</code> : <code className="agent-inline-code" {...props}>{children}</code>;
  },
};

function Markdown({ text }: { text: string }) {
  return (
    <div className="agent-markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{text}</ReactMarkdown>
    </div>
  );
}

function ToolRow({ part, waiting }: { part: OpenCodePart; waiting: boolean }) {
  const state = part.state;
  const status = state?.status;
  const done = status === 'completed';
  const failed = status === 'error' || status === 'failed';
  return (
    <div className="agent-tool">
      <Icon icon={done ? Check : failed ? CircleAlert : waiting ? MessageSquare : LoaderCircle} className={done || failed || waiting ? '' : 'spin'} />
      <span className="agent-tool-name">{part.tool}</span>
      {status && <span className="agent-tool-status">{waiting ? 'Awaiting your answer' : status}</span>}
      {state?.title && <span className="agent-tool-title">{state.title}</span>}
    </div>
  );
}

function ChatMessage({ entry, streaming, questionPending }: { entry: OpenCodeMessage; streaming: boolean; questionPending: boolean }) {
  const user = entry.info.role === 'user';
  return (
    <article className={`agent-message ${user ? 'user' : 'assistant'}${streaming ? ' streaming' : ''}`}>
      <div className="agent-avatar" aria-hidden="true"><Icon icon={user ? User : Bot} /></div>
      <div className="agent-message-body">
        {entry.info.error ? <div className="error-banner" role="alert"><p>{errorText(entry.info.error)}</p></div> : null}
        {entry.parts.map((part, index) => {
          const key = part.id ?? `${part.type}-${index}`;
          if (part.type === 'tool') return <ToolRow key={key} part={part} waiting={questionPending && part.tool === 'question' && part.state?.status === 'running'} />;
          if (part.type === 'text' && typeof part.text === 'string') return user ? <p key={key} className="agent-user-text">{part.text}</p> : <Markdown key={key} text={part.text} />;
          if (part.type !== 'reasoning' || typeof part.text !== 'string') return null;
          const active = part.time?.end === undefined;
          return (
            <details key={key} className="agent-reasoning">
              <summary>{active ? <><Icon icon={LoaderCircle} className="spin" /> Thinking</> : 'Thinking'}</summary>
              <p>{part.text ?? ''}</p>
            </details>
          );
        })}
      </div>
    </article>
  );
}

export function AgentWorkspaces() {
  const [workspaces, setWorkspaces] = useState<AgentWorkspace[]>([]);
  const [agentHost, setAgentHost] = useState<{ ok: boolean; error: string | null }>({ ok: true, error: null });
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState('');
  const [tab, setTab] = useState<Tab>('chat');
  const [listCollapsed, setListCollapsed] = useState(false);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [creating, setCreating] = useState(false);
  const [github, setGithub] = useState<GitHubStatus | null>(null);
  const [device, setDevice] = useState<GitHubDeviceStart | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [githubNotice, setGithubNotice] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [sessions, setSessions] = useState<OpenCodeSession[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [chatDirectory, setChatDirectory] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<OpenCodeMessage[]>([]);
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [chatError, setChatError] = useState('');
  const [chatKey, setChatKey] = useState(0);
  const [chatLoading, setChatLoading] = useState(false);
  const [questions, setQuestions] = useState<AgentQuestion[]>([]);
  const [questionError, setQuestionError] = useState('');
  const [creatingChat, setCreatingChat] = useState(false);
  const conversation = useRef(0);
  const followMessages = useRef(true);
  const promptFlight = useRef(false);
  const draftByChat = useRef(new Map<string, string>());
  const lastChat = useRef(new Map<string, string>());
  const draftKey = JSON.stringify([selectedId, sessionId]);
  function editPrompt(text: string) {
    if (text) draftByChat.current.set(draftKey, text); else draftByChat.current.delete(draftKey);
    setPrompt(text);
  }
  useEffect(() => { setPrompt(draftByChat.current.get(draftKey) ?? ''); }, [draftKey]);
  const [previewKey, setPreviewKey] = useState(0);
  const [terminalKey, setTerminalKey] = useState(0);
  const [terminalError, setTerminalError] = useState('');
  const terminalRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const listToggleRef = useRef<HTMLButtonElement>(null);
  const prevSelectedId = useRef<string | null>(null);
  function toggleList(collapsed: boolean) {
    setListCollapsed(collapsed);
    requestAnimationFrame(() => listToggleRef.current?.focus());
  }

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px)');
    if (selectedId && selectedId !== prevSelectedId.current && mq.matches) setListCollapsed(true);
    prevSelectedId.current = selectedId;
    const onViewportChange = () => { if (mq.matches) { if (selectedId) setListCollapsed(true); } else { setListCollapsed(false); } };
    mq.addEventListener('change', onViewportChange);
    return () => mq.removeEventListener('change', onViewportChange);
  }, [selectedId]);

  const selected = workspaces.find(item => item.id === selectedId) ?? null;
  const running = selected?.status === 'running';
  const currentTitle = displayTitle(sessions.find(session => session.id === sessionId)?.title);
  const lastAssistantId = useMemo(
    () => [...messages].reverse().find(entry => entry.info.role === 'assistant')?.info.id,
    [messages],
  );

  async function load(silent = false) {
    if (!silent) setLoading(true);
    setError('');
    try {
      const result = await agentWorkspacesApi.list();
      setWorkspaces(result.workspaces);
      setAgentHost(result.agentHost);
      setSelectedId(current => current && result.workspaces.some(item => item.id === current) ? current : result.workspaces[0]?.id ?? '');
    } catch (cause) {
      setError(messageOf(cause, 'Could not load agents.'));
    } finally {
      if (!silent) setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  useEffect(() => {
    const scope = ++conversation.current;
    followMessages.current = true;
    setSessions([]);
    setSessionId('');
    setMessages([]);
    setChatError('');
    setStreaming(false);
    setTerminalError('');
    setChatDirectory(undefined);
    setPreviewKey(key => key + 1);
    if (!selected || !running || tab !== 'chat') return;
    let cancelled = false;
    setChatLoading(true);
    void (async () => {
      try {
        let directory: string | undefined = selected.folder;
        let list: OpenCodeSession[];
        try {
          list = await agentApi.sessions(selected.id, directory);
        } catch (error) {
          if (error instanceof AgentWorkspacesApiError && error.status === 400 && directory) {
            directory = undefined;
            list = await agentApi.sessions(selected.id);
          } else {
            throw error;
          }
        }
        if (cancelled) return;
        setChatDirectory(directory);
        const active = list.find(item => item.id === lastChat.current.get(selected.id)) ?? list[0];
        setSessions(list);
        if (!active) { lastChat.current.delete(selected.id); return; }
        lastChat.current.set(selected.id, active.id);
        setSessionId(active.id);
        const history = await agentApi.messages(selected.id, active.id, directory);
        if (!cancelled && scope === conversation.current) setMessages(history);
      } catch (cause) {
        if (!cancelled && scope === conversation.current) setChatError(messageOf(cause, 'Could not open the chat.'));
      } finally {
        if (!cancelled && scope === conversation.current) setChatLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [selected?.id, running, tab, chatKey]);

  useEffect(() => {
    setQuestions([]); setQuestionError('');
    if (!selected || !running || tab !== 'chat' || !sessionId) return;
    let live = true, version = 0, statusVersion = 0, historyVersion = 0;
    const source = new EventSource(`/api/agents/${encodeURIComponent(selected.id)}/event${chatDirectory ? '?' + new URLSearchParams({directory: chatDirectory}) : ''}`);
    const syncPending = async () => {
      const v = ++version;
      try {
        const pending = await agentApi.questions(selected.id, chatDirectory);
        if (live && version === v) { setQuestions(pending.filter(q => q.sessionID === sessionId)); setQuestionError(''); }
      } catch (cause) { if (live && version === v) setQuestionError(messageOf(cause, 'Could not load pending questions.')); }
    };
    const syncStatus = () => {
      const v = ++statusVersion;
      void agentApi.status(selected.id, chatDirectory).then(status => {
        if (live && v === statusVersion && !promptFlight.current) setStreaming(!!status[sessionId] && status[sessionId]?.type !== 'idle');
      }).catch(() => {});
    };
    source.onopen = () => { void syncPending(); syncStatus(); refresh(); };
    void syncPending(); syncStatus();
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const snapshot = ++historyVersion;
        void agentApi.messages(selected.id, sessionId, chatDirectory).then(rows => { if (live && snapshot === historyVersion) setMessages(rows); }).catch(() => {});
      }, 150);
    };
    const upsertInfo = (info: OpenCodeMessage['info']) => {
      setMessages(current => {
        const index = current.findIndex(entry => entry.info.id === info.id);
        if (index < 0) return [...current, { info, parts: [] }];
        const next = [...current];
        next[index] = { ...current[index]!, info };
        return next;
      });
    };
    const upsertPart = (part: OpenCodePart) => {
      const messageID = typeof part.messageID === 'string' ? part.messageID : '';
      if (!messageID) return;
      setMessages(current => {
        const index = current.findIndex(entry => entry.info.id === messageID);
        if (index < 0) return current;
        const message = current[index]!;
        const partID = typeof part.id === 'string' ? part.id : '';
        const partIndex = partID ? message.parts.findIndex(item => item.id === partID) : -1;
        const parts = partIndex < 0 ? [...message.parts, part] : message.parts.map((item, position) => position === partIndex ? part : item);
        const next = [...current];
        next[index] = { ...message, parts };
        return next;
      });
    };
    source.onmessage = event => {
      let data: { type?: string; properties?: Record<string, unknown> };
      try {
        data = JSON.parse(event.data) as { type?: string; properties?: Record<string, unknown> };
      } catch {
        return;
      }
      const properties = data.properties ?? {};
      if (typeof properties.sessionID === 'string' && properties.sessionID !== sessionId) return;
      if (data.type?.startsWith('question.')) { void syncPending(); return; }
      if (data.type === 'message.part.delta' && properties.field === 'text' && typeof properties.delta === 'string') {
        ++historyVersion;
        setMessages(rows => rows.map(row => row.info.id !== properties.messageID ? row : { ...row, parts: row.parts.map(part => part.id !== properties.partID ? part : { ...part, text: (part.text ?? '') + properties.delta }) }));
        return;
      }
      if (data.type === 'message.updated' && properties.info && typeof (properties.info as { id?: unknown }).id === 'string') {
        if ((properties.info as { sessionID?: string }).sessionID !== sessionId) return;
        ++historyVersion;
        upsertInfo(properties.info as OpenCodeMessage['info']);
        return;
      }
      if (data.type === 'message.part.updated' && properties.part && typeof (properties.part as { messageID?: unknown }).messageID === 'string') {
        if ((properties.part as OpenCodePart).sessionID !== sessionId) return;
        ++historyVersion;
        upsertPart(properties.part as OpenCodePart);
        return;
      }
      if (data.type === 'session.status') {
        ++statusVersion;
        const status = properties.status as { type?: string } | undefined;
        setStreaming(status?.type === 'busy' || status?.type === 'retry');
        return;
      }
      if (data.type === 'session.error' && properties.sessionID === sessionId) {
        ++statusVersion;
        setStreaming(false);
        setChatError(errorText(properties.error) || 'The agent could not complete this turn.');
        return;
      }
      if (data.type === 'session.idle') {
        ++statusVersion;
        setStreaming(false);
        return;
      }
      if (data.type === 'session.updated' && properties.info && typeof (properties.info as { id?: unknown }).id === 'string') {
        const info = properties.info as { id: string; title?: string };
        setSessions(current => current.map(session => session.id === info.id ? { ...session, title: info.title ?? session.title } : session));
      }
    };
    const interval = window.setInterval(() => { refresh(); void syncPending(); syncStatus(); }, 10_000);
    return () => {
      live = false;
      window.clearTimeout(timer);
      window.clearInterval(interval);
      source.close();
    };
  }, [selected?.id, running, tab, sessionId, chatDirectory]);

  useEffect(() => {
    const element = messagesRef.current;
    if (!element) return;
    if (followMessages.current) element.scrollTop = element.scrollHeight;
  }, [messages, streaming]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
  }, [prompt]);

  useEffect(() => {
    if (!selected || !running || tab !== 'terminal') return;
    const container = terminalRef.current;
    if (!container) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let ptyId = '';
    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      theme: terminalTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    fit.fit();
    setTerminalError('');
    const input = term.onData(value => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(value);
    });
    const observer = new ResizeObserver(() => {
      try { fit.fit(); } catch { /* ignore */ }
      if (ptyId) void agentApi.resizePty(selected.id, ptyId, term.cols, term.rows).catch(() => {});
    });
    observer.observe(container);
    void (async () => {
      try {
        const pty = await agentApi.createPty(selected.id);
        ptyId = pty.id;
        if (disposed) { void agentApi.removePty(selected.id, ptyId).catch(() => {}); return; }
        const { ticket } = await agentApi.ptyTicket(selected.id, ptyId);
        if (disposed) { void agentApi.removePty(selected.id, ptyId).catch(() => {}); return; }
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        socket = new WebSocket(`${protocol}//${window.location.host}/api/agents/${encodeURIComponent(selected.id)}/pty/${encodeURIComponent(ptyId)}/connect?ticket=${encodeURIComponent(ticket)}`);
        socket.binaryType = 'arraybuffer';
        socket.onmessage = event => {
          if (typeof event.data === 'string') term.write(event.data);
          else term.write(new Uint8Array(event.data as ArrayBuffer));
        };
        socket.onopen = () => {
          term.focus();
          void agentApi.resizePty(selected.id, ptyId, term.cols, term.rows).catch(() => {});
        };
        socket.onerror = () => { if (!disposed) setTerminalError('The terminal connection failed.'); };
        socket.onclose = () => { if (!disposed) setTerminalError('Terminal disconnected.'); };
      } catch (cause) {
        if (!disposed) setTerminalError(messageOf(cause, 'Could not start the terminal.'));
      }
    })();
    return () => {
      disposed = true;
      input.dispose();
      observer.disconnect();
      socket?.close();
      if (ptyId) void agentApi.removePty(selected.id, ptyId).catch(() => {});
      term.dispose();
    };
  }, [selected?.id, selected?.folder, running, tab, terminalKey]);

  async function start(id: string) {
    setBusy(id);
    setActionError('');
    try {
      const result = await agentWorkspacesApi.start(id);
      setWorkspaces(current => current.map(item => item.id === id ? result.workspace : item));
    } catch (cause) {
      setActionError(messageOf(cause, 'Could not start the agent.'));
    } finally {
      setBusy('');
    }
  }

  async function stop(id: string) {
    setBusy(id);
    setActionError('');
    try {
      const result = await agentWorkspacesApi.stop(id);
      setWorkspaces(current => current.map(item => item.id === id ? result.workspace : item));
    } catch (cause) {
      setActionError(messageOf(cause, 'Could not stop the agent.'));
    } finally {
      setBusy('');
    }
  }

  async function loadGithub() {
    try { setGithub(await codespacesApi.githubStatus()); } catch { /* best effort */ }
  }
  useEffect(() => { void loadGithub(); }, []);
  useEffect(() => {
    if (!device) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const result = await codespacesApi.githubDevicePoll(device.flowId);
        if (cancelled) return;
        if (result.status === 'connected' && result.github) {
          setGithub(result.github);
          setGithubNotice(`GitHub connected as @${result.github.login ?? 'connected'}.`);
          setDevice(null);
          setConnectError('');
          return;
        }
        timer = window.setTimeout(poll, Math.max(1, result.interval ?? device.interval) * 1000);
      } catch (cause) {
        if (cancelled) return;
        setConnectError(messageOf(cause, 'GitHub sign-in failed.'));
        setDevice(null);
      }
    };
    timer = window.setTimeout(poll, Math.max(1, device.interval) * 1000);
    return () => { cancelled = true; if (timer) window.clearTimeout(timer); };
  }, [device]);
  useEffect(() => {
    if (!githubNotice) return;
    const timer = window.setTimeout(() => setGithubNotice(''), 6000);
    return () => window.clearTimeout(timer);
  }, [githubNotice]);
  async function copyDeviceCode() {
    if (!device) return;
    try { await navigator.clipboard.writeText(device.userCode); setCopiedCode(true); window.setTimeout(() => setCopiedCode(false), 2000); }
    catch { /* clipboard unavailable */ }
  }
  async function connectGitHub() {
    if (connecting) return;
    setConnectError('');
    if (github?.webFlowAvailable && !github.deviceFlowAvailable) {
      window.location.href = `/api/github/oauth/start?returnTo=${encodeURIComponent(window.location.href)}`;
      return;
    }
    setConnecting(true);
    try { setDevice(await codespacesApi.githubDeviceStart()); }
    catch (cause) { setConnectError(messageOf(cause, 'Could not start GitHub sign-in.')); }
    finally { setConnecting(false); }
  }

  async function createAgent() {
    if (creating) return;
    setCreating(true);
    setActionError('');
    try {
      const result = await agentWorkspacesApi.create({ name: '' });
      setWorkspaces(current => [result.workspace, ...current]);
      setSelectedId(result.workspace.id);
    } catch (cause) {
      setActionError(messageOf(cause, 'Could not create the agent.'));
      void loadGithub();
    } finally {
      setCreating(false);
    }
  }

  async function remove() {
    if (!selected || busy) return;
    setBusy(selected.id);
    setDialogError('');
    try {
      await agentWorkspacesApi.remove(selected.id);
      setWorkspaces(current => current.filter(item => item.id !== selected.id));
      setSelectedId(workspaces.find(item => item.id !== selected.id)?.id ?? '');
      setDialog(null);
    } catch (cause) {
      setDialogError(messageOf(cause, 'Could not delete the agent.'));
    } finally {
      setBusy('');
    }
  }

  async function newSession() {
    if (!selected || creatingChat) return;
    const scope = ++conversation.current;
    setCreatingChat(true);
    setChatError('');
    setStreaming(false);
    try {
      const session = await agentApi.createSession(selected.id, chatDirectory);
      if (scope !== conversation.current) return;
      followMessages.current = true;
      setSessions(current => [session, ...current]);
      lastChat.current.set(selected.id, session.id);
      setSessionId(session.id);
      setMessages([]);
    } catch (cause) {
      if (scope === conversation.current) setChatError(messageOf(cause, 'Could not create a conversation.'));
    } finally { setCreatingChat(false); }
  }

  async function selectSession(id: string) {
    if (!selected || !id) return;
    const scope = ++conversation.current;
    lastChat.current.set(selected.id, id);
    followMessages.current = true;
    setSessionId(id);
    setMessages([]);
    setChatError('');
    setStreaming(false);
    setChatLoading(true);
    try {
      const rows = await agentApi.messages(selected.id, id, chatDirectory);
      if (scope === conversation.current) setMessages(rows);
    } catch (cause) {
      if (scope === conversation.current) setChatError(messageOf(cause, 'Could not load the conversation.'));
    } finally {
      if (scope === conversation.current) setChatLoading(false);
    }
  }

  async function deleteChat(id: string) {
    if (!selected || busy) return;
    setBusy(selected.id);
    const scope = conversation.current;
    try {
      const [status, pending] = await Promise.all([agentApi.status(selected.id, chatDirectory), agentApi.questions(selected.id, chatDirectory)]);
      if ((status[id] && status[id]?.type !== 'idle') || pending.some(q => q.sessionID === id)) throw new Error('Finish this turn before deleting the chat.');
      if (await agentApi.deleteSession(selected.id, id, chatDirectory) === false) throw new Error('Chat was not deleted.');
      const remaining = sessions.filter(item => item.id !== id);
      draftByChat.current.delete(JSON.stringify([selected.id, id]));
      if (scope !== conversation.current) { setSessions(old => old.filter(item => item.id !== id)); return; }
      setSessions(old => old.filter(item => item.id !== id));
      if (id !== sessionId) return;
      if (remaining[0]) await selectSession(remaining[0].id);
      else {
        ++conversation.current;
        lastChat.current.delete(selected.id);
        setSessionId(''); setMessages([]); setChatError(''); setStreaming(false);
      }
    } finally { setBusy(''); }
  }

  async function send() {
    if (!selected || !sessionId || !prompt.trim() || promptFlight.current || streaming || questions.length || chatLoading) return;
    promptFlight.current = true;
    const scope = conversation.current;
    followMessages.current = true;
    const text = prompt.trim();
    setSending(true);
    setChatError('');
    editPrompt('');
    setStreaming(true);
    try {
      await agentApi.prompt(selected.id, sessionId, text, chatDirectory);
    } catch (cause) {
      if (!draftByChat.current.has(draftKey)) draftByChat.current.set(draftKey, text);
      if (scope === conversation.current) {
        setChatError(messageOf(cause, 'Could not send the prompt.'));
        setPrompt(current => current || text);
        setStreaming(false);
      }
    } finally {
      promptFlight.current = false;
      setSending(false);
    }
  }

  async function stopAgent() {
    if (!selected || !sessionId) return;
    try { await agentApi.abort(selected.id, sessionId, chatDirectory); setStreaming(false); }
    catch (cause) { setChatError(messageOf(cause, 'Could not stop the response.')); }
  }

  function onPromptKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
      event.preventDefault();
      void send();
    }
  }

  return (
    <div className={`agent-workspaces${selected && listCollapsed ? ' list-collapsed' : ''}`}>
      <aside className="agent-list" aria-label="Agents">
        <div className="agent-list-head">
          <span className="agent-list-title"><Icon icon={Bot} /><span>Agents</span></span>
          {selected && <button ref={listCollapsed ? undefined : listToggleRef} className="icon-button" type="button" aria-label="Hide agent list" title="Hide list" onClick={() => toggleList(true)}><Icon icon={PanelLeftClose} /></button>}
        </div>
        <div className="agent-list-actions">
            <button className="button primary" type="button" disabled={creating} onClick={() => void createAgent()}><Icon icon={creating ? LoaderCircle : Plus} className={creating ? 'spin' : ''} /> New Agent</button>
          <button className="icon-button" type="button" aria-label="Refresh agents" title="Refresh" onClick={() => void load()}><Icon icon={RefreshCw} className={loading ? 'spin' : ''} /></button>
        </div>
        {!agentHost.ok && <div className="agent-host-offline" role="alert"><Icon icon={CircleAlert} /><span>{agentHost.error || 'The agent host is unavailable.'}</span></div>}
        <div className="agent-list-items">
          {loading ? <div className="agent-list-loading"><Icon icon={LoaderCircle} className="spin" /> Loading</div>
            : workspaces.length === 0 ? <div className="agent-list-empty">No agents yet.</div>
              : workspaces.map(workspace => (
                <button key={workspace.id} type="button" className={`agent-list-item${workspace.id === selectedId ? ' active' : ''}`} title={workspace.name} onClick={() => setSelectedId(workspace.id)}>
                  <span className="agent-list-row"><span className="agent-list-name" title={workspace.name}>{workspace.name}</span><span className={`agent-status ${workspace.status}`}>{workspace.status}</span></span>
                  {workspace.repoFullName && <span className="agent-list-repo" title={`${workspace.repoFullName}${workspace.repoBranch ? ` · ${workspace.repoBranch}` : ''}`}>{workspace.repoFullName}{workspace.repoBranch ? ` · ${workspace.repoBranch}` : ''}</span>}
                </button>
              ))}
        </div>
        {tab === 'chat' && selected && running && sessions.length > 0 && <div className="agent-sidebar-chats" aria-label="Chats" role="region">
          <strong>Chats</strong>
          {sessions.map(chat => <AgentChatRow key={`${selected.id}:${chat.id}`} title={displayTitle(chat.title)} active={chat.id === sessionId}
            disabled={!!busy || creatingChat || chatLoading || (chat.id === sessionId && (sending || streaming || questions.length > 0))}
            select={() => { if (chat.id !== sessionId) void selectSession(chat.id); }} remove={() => deleteChat(chat.id)} rename={async title => {
              const updated = await agentApi.renameSession(selected.id, chat.id, title, chatDirectory);
              setSessions(old => old.map(item => item.id === chat.id ? { ...item, title: updated.title ?? title } : item));
            }} />)}
        </div>}
      </aside>
      <section className="agent-main">
        {error && <div className="error-banner" role="alert"><p>{error}</p><button className="text-button" onClick={() => void load()}>Try again</button></div>}
        {actionError && <div className="error-banner" role="alert"><p>{actionError}</p><button className="text-button" onClick={() => setActionError('')}>Dismiss</button></div>}
        {githubNotice && (
          <div className="agent-github-banner connected" role="status">
            <Icon icon={Check} />
            <div className="agent-github-copy"><span>{githubNotice}</span></div>
            <button className="text-button" type="button" onClick={() => setGithubNotice('')}>Dismiss</button>
          </div>
        )}
        {github && !github.connected && (
          <div className="agent-github-banner" role="alert">
            <Icon icon={device ? LoaderCircle : CircleAlert} className={device ? 'spin' : undefined} />
            <div className="agent-github-copy">
              <strong>{device ? 'Waiting for GitHub authorization' : 'GitHub isn\u2019t connected'}</strong>
              <span>
                {device
                  ? <>Open <a href={device.verificationUri} target="_blank" rel="noreferrer">{device.verificationUri}</a> and enter <code>{device.userCode}</code>.</>
                  : connectError || github.message || 'Connect GitHub to create agents with repositories.'}
              </span>
            </div>
            {device ? (
              <>
                <button className="button secondary" type="button" onClick={() => void copyDeviceCode()}>{copiedCode ? 'Copied' : 'Copy code'}</button>
                <button className="text-button" type="button" onClick={() => setDevice(null)}>Cancel</button>
              </>
            ) : (github.webFlowAvailable || github.deviceFlowAvailable) ? (
              <button className="button secondary" type="button" disabled={connecting} onClick={() => void connectGitHub()}><Icon icon={ExternalLink} /> Connect GitHub</button>
            ) : null}
          </div>
        )}
        {!selected ? (
          <div className="state-panel agent-empty">
            <span className="state-symbol" aria-hidden="true"><Icon icon={Bot} /></span>
            <h2>No agent selected</h2>
            <p>Create an agent to start a session.</p>
          <button className="button primary" type="button" disabled={creating} onClick={() => void createAgent()}><Icon icon={creating ? LoaderCircle : Plus} className={creating ? 'spin' : ''} /> New Agent</button>
          </div>
        ) : (
          <>
            <header className="agent-main-head">
              {listCollapsed && <button ref={listToggleRef} className="icon-button" type="button" aria-label="Show agent list" title="Show list" onClick={() => toggleList(false)}><Icon icon={PanelLeftOpen} /></button>}
              <div className="agent-main-title">
                <h2>{selected.name}</h2>
                <span className={`agent-status ${selected.status}`}>{selected.status}</span>
                {selected.repoFullName && <span className="agent-main-repo">{selected.repoFullName}{selected.repoBranch ? ` · ${selected.repoBranch}` : ''}</span>}
              </div>
              <div className="agent-main-actions">
                {running
                  ? <button className="button secondary" type="button" disabled={busy === selected.id} onClick={() => void stop(selected.id)}><Icon icon={Square} /> Stop</button>
                  : <button className="button primary" type="button" disabled={busy === selected.id || selected.status === 'unknown'} onClick={() => void start(selected.id)}><Icon icon={Play} /> Start</button>}
                <button className="button danger-text" type="button" disabled={busy === selected.id} onClick={() => { setDialogError(''); setDialog('delete'); }}><Icon icon={Trash2} /> Delete</button>
              </div>
            </header>
            <nav className="agent-tabs" aria-label="Agent views">
              <button type="button" aria-current={tab === 'chat' ? 'page' : undefined} className={tab === 'chat' ? 'active' : ''} onClick={() => setTab('chat')}><Icon icon={MessageSquare} /> Chat</button>
              <button type="button" aria-current={tab === 'preview' ? 'page' : undefined} className={tab === 'preview' ? 'active' : ''} onClick={() => setTab('preview')}><Icon icon={Eye} /> Preview</button>
              <button type="button" aria-current={tab === 'terminal' ? 'page' : undefined} className={tab === 'terminal' ? 'active' : ''} onClick={() => setTab('terminal')}><Icon icon={TerminalIcon} /> Terminal</button>
            </nav>
            <div className="agent-panel">
              {tab === 'chat' && (
                <div className="agent-chat">
                  <div className="agent-chat-head">
                    <span className="agent-chat-title-static" title={currentTitle}>{currentTitle}</span>
                    <button className="button secondary" type="button" disabled={!running || creatingChat || chatLoading} onClick={() => void newSession()}><Icon icon={Plus} /> New chat</button>
                  </div>
                  {!running && <div className="agent-notice">Start the agent to chat.</div>}
                  {chatError && <div className="error-banner" role="alert"><p>{chatError}</p><button className="text-button" onClick={() => { setChatError(''); setChatKey(key => key + 1); }}>Try again</button></div>}
                  <div className="agent-messages" ref={messagesRef} onScroll={e => { const el = e.currentTarget; followMessages.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140; }}>
                    {chatLoading && messages.length === 0 && (
                      <div className="agent-chat-loading"><Icon icon={LoaderCircle} className="spin" /><span>Loading conversation</span></div>
                    )}
                    {!chatLoading && !chatError && messages.length === 0 && running && (
                      <div className="agent-welcome">
                        <span className="agent-welcome-icon" aria-hidden="true"><Icon icon={Bot} /></span>
                        <h2>{sessionId ? 'What should we work on?' : 'No conversations yet'}</h2>
                        <p>{selected.name}</p>
                      </div>
                    )}
                    {messages.map(entry => <ChatMessage key={entry.info.id} entry={entry} questionPending={questions.some(q => q.sessionID === sessionId)} streaming={!questions.length && streaming && entry.info.id === lastAssistantId} />)}
                    {streaming && !questions.length && (
                      <div className="agent-streaming-row"><Icon icon={LoaderCircle} className="spin" /><span>Agent is working</span></div>
                    )}
                  </div>
                  {questionError && <p className="form-error" role="alert">{questionError}</p>}
                  {questions[0]?.sessionID === sessionId && <AgentQuestionForm key={questions[0].id} request={questions[0]} respond={async answers => {
                    const q = questions[0]!;
                    try { if (!await agentApi.answer(selected.id, q.id, answers, chatDirectory)) throw new Error('Answer not accepted. Try again.'); }
                    catch (cause) { if (!(cause instanceof AgentWorkspacesApiError && cause.status === 404)) throw cause; }
                    setQuestions(old => old.filter(item => item.id !== q.id));
                  }} />}
                  <div className="agent-composer">
                    <textarea ref={textareaRef} aria-label="Message the agent" placeholder="Message the agent" rows={1} value={prompt} onChange={event => editPrompt(event.target.value)} onKeyDown={onPromptKeyDown} disabled={!running || !sessionId} />
                    {streaming
                      ? <button className="agent-send" type="button" aria-label="Stop" title="Stop" onClick={() => void stopAgent()}><Icon icon={Square} /></button>
                      : <button className="agent-send" type="button" aria-label="Send" title="Send" disabled={!running || !sessionId || !prompt.trim() || sending || chatLoading || questions.length > 0} onClick={() => void send()}><Icon icon={sending ? LoaderCircle : Send} className={sending ? 'spin' : ''} /></button>}
                  </div>
                </div>
              )}
              {tab === 'preview' && (
                <div className="agent-preview">
                  {!running ? <div className="state-panel agent-empty"><h2>Preview unavailable</h2><p>Start the agent to use the preview.</p></div> : (
                    <div className="agent-preview-frame">
                      <div className="agent-preview-bar">
                        <span className="agent-preview-path">/preview/{selected.id}/</span>
                        <span className="agent-preview-spacer" />
                        <button className="button secondary" type="button" onClick={() => setPreviewKey(key => key + 1)}><Icon icon={RefreshCw} /> Reload</button>
                        <a className="button secondary" href={`/preview/${selected.id}/`} target="_blank" rel="noreferrer"><Icon icon={ExternalLink} /> Open</a>
                      </div>
                      <iframe key={previewKey} title="Agent preview" src={`/preview/${selected.id}/`} />
                    </div>
                  )}
                </div>
              )}
              {tab === 'terminal' && (
                <div className="agent-terminal">
                  {!running ? <div className="state-panel agent-empty"><h2>Terminal unavailable</h2><p>Start the agent to open a terminal.</p></div> : (
                    <>
                      {terminalError && <div className="error-banner" role="alert"><p>{terminalError}</p><button className="text-button" onClick={() => setTerminalKey(key => key + 1)}>Reconnect</button></div>}
                      <div className="agent-terminal-body" ref={terminalRef} />
                    </>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </section>
      {dialog === 'delete' && selected && (
        <Dialog title={`Delete ${selected.name}`} busy={busy === selected.id} onClose={() => setDialog(null)}>
          <p className="agent-confirm">This removes the agent container and its files on the agent host.</p>
          {dialogError && <p className="form-error" role="alert">{dialogError}</p>}
          <div className="dialog-actions">
            <button className="button secondary" type="button" disabled={busy === selected.id} onClick={() => setDialog(null)}>Cancel</button>
            <button className="button danger" type="button" disabled={busy === selected.id} onClick={() => void remove()}><Icon icon={Trash2} /> Delete</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
