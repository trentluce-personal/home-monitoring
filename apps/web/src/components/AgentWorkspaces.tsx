import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Bot, Check, ChevronDown, CircleAlert, Copy, Eye, EyeOff, ExternalLink, FolderPlus, GitBranch, LoaderCircle, LogIn, MessageSquare, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Send, Square, Terminal as TerminalIcon, User, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { codespacesApi, type GitHubDeviceStart, type GitHubRepo, type GitHubStatus } from '../codespaces-api';
import {
  AgentWorkspacesApiError,
  agentApi,
  agentWorkspacesApi,
  type AgentWorkspace,
  type AgentWorkspaceCreateInput,
  type AgentQuestion,
  type OpenCodeMessage,
  type OpenCodePart,
  type OpenCodeSession,
} from '../agent-workspaces-api';
import { AgentQuestionForm } from './AgentQuestionForm';
import { AgentChatRow } from './AgentChatRow';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import './AgentWorkspaces.css';

type Tab = 'chat' | 'preview' | 'terminal';
const activeWorkspaceKey = 'forge.agentWorkspace';
const defaultRepo = 'trentluce-personal/application-workbench';
const MAX_REPOS = 6;
const branchPattern = /^[A-Za-z0-9._/-]+$/;

type ChatEntry = { workspaceId: string; session: OpenCodeSession };
type RepoInput = { fullName: string; branch: string };

function validBranch(value: string): boolean {
  const branch = value.trim();
  return !branch || branchPattern.test(branch);
}

function workspaceRepos(workspace: AgentWorkspace): Array<{ fullName: string; branch: string; folder?: string }> {
  const repos = workspace.repos?.length
    ? [...workspace.repos]
    : workspace.repoFullName
      ? [{ fullName: workspace.repoFullName, branch: workspace.repoBranch ?? '' }]
      : [];
  const harness = harnessFullName(workspace);
  if (harness && !repos.some(repo => repo.fullName === harness)) {
    repos.unshift({ fullName: harness, branch: workspace.harnessRepoBranch ?? workspace.repoBranch ?? '' });
  }
  return repos;
}

function harnessFullName(workspace: AgentWorkspace): string {
  return workspace.harnessRepoFullName ?? workspace.repoFullName ?? '';
}

function workspaceDirectory(workspace: AgentWorkspace | null | undefined): string | undefined {
  if (!workspace) return undefined;
  const harness = harnessFullName(workspace);
  const harnessRepo = harness ? workspace.repos?.find(repo => repo.fullName === harness) : undefined;
  return harnessRepo?.folder ?? workspace.folder ?? undefined;
}

function repoSummary(workspace: AgentWorkspace): string | null {
  const repos = workspaceRepos(workspace);
  if (!repos.length) return null;
  const harness = harnessFullName(workspace);
  const primary = repos.find(repo => repo.fullName === harness) ?? repos[0]!;
  const extra = repos.length - 1;
  return `${primary.fullName}${primary.branch ? ` · ${primary.branch}` : ''}${extra > 0 ? ` +${extra}` : ''}`;
}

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

function sessionUpdated(session: OpenCodeSession): number {
  const time = session.time as { updated?: number } | undefined;
  return typeof time?.updated === 'number' ? time.updated : 0;
}

async function listWorkspaceSessions(workspace: AgentWorkspace): Promise<OpenCodeSession[]> {
  try {
    try {
      return await agentApi.sessions(workspace.id, workspaceDirectory(workspace));
    } catch (error) {
      if (error instanceof AgentWorkspacesApiError && error.status === 400) return await agentApi.sessions(workspace.id);
      throw error;
    }
  } catch {
    return [];
  }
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
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState('');
  const [tab, setTab] = useState<Tab>('chat');
  const [listCollapsed, setListCollapsed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [workspaceDialog, setWorkspaceDialog] = useState(false);
  const [repoFullName, setRepoFullName] = useState(defaultRepo);
  const [branch, setBranch] = useState('main');
  const [taskId, setTaskId] = useState('');
  const [taskSlug, setTaskSlug] = useState('');
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupError, setCleanupError] = useState('');
  const [siblings, setSiblings] = useState<RepoInput[]>([]);
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [reposLoading, setReposLoading] = useState(false);
  const [workspaceError, setWorkspaceError] = useState('');
  const [github, setGithub] = useState<GitHubStatus | null>(null);
  const [device, setDevice] = useState<GitHubDeviceStart | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [githubNotice, setGithubNotice] = useState('');
  const [githubPromptDismissed, setGithubPromptDismissed] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [sessions, setSessions] = useState<OpenCodeSession[]>([]);
  const [chatIndex, setChatIndex] = useState<ChatEntry[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [chatDirectory, setChatDirectory] = useState<string | undefined>(undefined);
  const [messages, setMessages] = useState<OpenCodeMessage[]>([]);
  const [pendingMessage, setPendingMessage] = useState<OpenCodeMessage | null>(null);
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
  const pendingMessageRef = useRef<OpenCodeMessage | null>(null);
  const pendingSeq = useRef(0);
  const draftByChat = useRef(new Map<string, string>());
  const lastChat = useRef(new Map<string, string>());
  const draftKey = JSON.stringify([selectedId, sessionId]);
  function updatePending(message: OpenCodeMessage | null) {
    pendingMessageRef.current = message;
    setPendingMessage(message);
  }
  function editPrompt(text: string) {
    if (text) draftByChat.current.set(draftKey, text); else draftByChat.current.delete(draftKey);
    setPrompt(text);
  }
  function migrateDraft(workspaceId: string, nextSessionId: string) {
    const from = JSON.stringify([workspaceId, '']);
    const to = JSON.stringify([workspaceId, nextSessionId]);
    const pending = draftByChat.current.get(from);
    if (pending) draftByChat.current.set(to, pending);
    draftByChat.current.delete(from);
  }
  useEffect(() => { setPrompt(draftByChat.current.get(draftKey) ?? ''); }, [draftKey]);
  const [previewKey, setPreviewKey] = useState(0);
  const [previewAvailable, setPreviewAvailable] = useState<boolean | null>(null);
  const [terminalKey, setTerminalKey] = useState(0);
  const [terminalError, setTerminalError] = useState('');
  const terminalRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const listToggleRef = useRef<HTMLButtonElement>(null);
  const workspaceMenuRef = useRef<HTMLDivElement>(null);
  const workspaceButtonRef = useRef<HTMLButtonElement>(null);
  const workspaceOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const githubConnectRef = useRef<HTMLButtonElement>(null);
  const githubCopyRef = useRef<HTMLButtonElement>(null);
  const githubDismissRef = useRef<HTMLButtonElement>(null);
  const prevSelectedId = useRef<string | null>(null);
  const prevDevice = useRef(false);
  const focusComposer = useRef(false);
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
  const selectedFolder = workspaceDirectory(selected);
  const selectedRepos = selected ? workspaceRepos(selected) : [];
  const running = selected?.status === 'running';
  const workspacePickerDisabled = loading || creating || workspaces.length === 0;
  const githubConfigured = Boolean(github?.webFlowAvailable || github?.deviceFlowAvailable);
  const githubCardState = device ? 'waiting' : connectError ? 'error' : githubConfigured ? 'ready' : 'muted';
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
      let stored = '';
      try { stored = localStorage.getItem(activeWorkspaceKey) ?? ''; } catch { /* storage unavailable */ }
      setSelectedId(current => current && result.workspaces.some(item => item.id === current)
        ? current
        : result.workspaces.some(item => item.id === stored) ? stored
        : result.workspaces[0]?.id ?? '');
      void (async () => {
        const running = result.workspaces.filter(item => item.status === 'running');
        const lists = await Promise.all(running.map(async workspace => ({ workspace, sessions: await listWorkspaceSessions(workspace) })));
        const index = lists
          .flatMap(({ workspace, sessions: list }) => list.map(session => ({ workspaceId: workspace.id, session })))
          .sort((a, b) => sessionUpdated(b.session) - sessionUpdated(a.session));
        setChatIndex(index);
      })();
    } catch (cause) {
      setError(messageOf(cause, 'Could not load agents.'));
    } finally {
      if (!silent) setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!selectedId) return;
    try { localStorage.setItem(activeWorkspaceKey, selectedId); } catch { /* storage unavailable */ }
  }, [selectedId]);
  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (workspaceMenuRef.current && !workspaceMenuRef.current.contains(event.target as Node)) setWorkspaceMenuOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setWorkspaceMenuOpen(false);
      workspaceButtonRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [workspaceMenuOpen]);
  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const index = workspaces.findIndex(workspace => workspace.id === selectedId);
    requestAnimationFrame(() => workspaceOptionRefs.current[Math.max(0, index)]?.focus());
  }, [workspaceMenuOpen, selectedId, workspaces]);
  useEffect(() => {
    if ((!selected || workspaceDialog) && github?.connected) void loadRepos();
  }, [selected?.id, workspaceDialog, github?.connected]);
  useEffect(() => {
    if (!selected || selected.status !== 'stopped' || busy) return;
    void start(selected.id);
  }, [selected?.id, selected?.status]);

  useEffect(() => {
    const scope = ++conversation.current;
    followMessages.current = true;
    setSessions([]);
    setSessionId('');
    setMessages([]);
    updatePending(null);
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
        let directory: string | undefined = selectedFolder;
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
        migrateDraft(selected.id, active.id);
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
  }, [selected?.id, selectedFolder, running, tab, chatKey]);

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
        void agentApi.messages(selected.id, sessionId, chatDirectory).then(rows => {
          if (!live || snapshot !== historyVersion) return;
          setMessages(rows);
          const text = pendingMessageRef.current?.parts.find(part => part.type === 'text')?.text;
          const lastUser = [...rows].reverse().find(row => row.info.role === 'user');
          if (text && lastUser?.parts.some(part => part.type === 'text' && part.text === text)) updatePending(null);
        }).catch(() => {});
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
      const pendingText = pendingMessageRef.current?.parts.find(item => item.type === 'text')?.text;
      if (pendingText && part.type === 'text' && part.text === pendingText) updatePending(null);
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
        updatePending(null);
        setStreaming(false);
        setChatError(errorText(properties.error) || 'The agent could not complete this turn.');
        return;
      }
      if (data.type === 'session.idle') {
        ++statusVersion;
        updatePending(null);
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
    if (!focusComposer.current || !sessionId) return;
    focusComposer.current = false;
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [sessionId]);

  useEffect(() => {
    if (!selected || !running || tab !== 'preview') { setPreviewAvailable(null); return; }
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 4000);
    setPreviewAvailable(null);
    fetch(`/preview/${encodeURIComponent(selected.id)}/`, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin', signal: controller.signal })
      .then(response => {
        if (cancelled) return;
        window.clearTimeout(timer);
        setPreviewAvailable(response.status !== 502 && response.status !== 503 && response.status !== 504);
      })
      .catch(() => {
        if (cancelled) return;
        window.clearTimeout(timer);
        setPreviewAvailable(false);
      });
    return () => { cancelled = true; window.clearTimeout(timer); controller.abort(); };
  }, [selected?.id, running, tab, previewKey]);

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
        const pty = await agentApi.createPty(selected.id, selectedFolder);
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
  }, [selected?.id, selectedFolder, running, tab, terminalKey]);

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
          setGithubNotice(result.github.login ? `Signed in as @${result.github.login}.` : 'Your GitHub account is now linked.');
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
  useEffect(() => {
    if (device) {
      requestAnimationFrame(() => githubCopyRef.current?.focus());
    } else if (prevDevice.current) {
      requestAnimationFrame(() => {
        if (githubNotice) githubDismissRef.current?.focus();
        else githubConnectRef.current?.focus();
      });
    }
    prevDevice.current = !!device;
  }, [device, githubNotice]);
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

  async function loadRepos() {
    if (!github?.connected || repos.length || reposLoading) return;
    setReposLoading(true);
    try {
      const result = await codespacesApi.githubRepos();
      setRepos(result.repos);
    } catch (cause) {
      setWorkspaceError(messageOf(cause, 'Could not load GitHub repositories.'));
    } finally {
      setReposLoading(false);
    }
  }

  function chooseRepo(fullName: string) {
    setWorkspaceError('');
    setRepoFullName(fullName);
    const repo = repos.find(item => item.fullName === fullName);
    if (repo) setBranch(repo.defaultBranch);
  }

  function chooseBranch(value: string) {
    setWorkspaceError('');
    setBranch(value);
  }

  function addSibling() {
    setWorkspaceError('');
    setSiblings(current => [...current, { fullName: '', branch: 'main' }]);
  }

  function updateSibling(index: number, patch: Partial<RepoInput>) {
    setWorkspaceError('');
    setSiblings(current => current.map((sibling, position) => position === index ? { ...sibling, ...patch } : sibling));
  }

  function chooseSiblingRepo(index: number, fullName: string) {
    const repo = repos.find(item => item.fullName === fullName);
    updateSibling(index, repo ? { fullName, branch: repo.defaultBranch } : { fullName });
  }

  function removeSibling(index: number) {
    setWorkspaceError('');
    setSiblings(current => current.filter((_, position) => position !== index));
  }

  function taskValidation(): string {
    const id = taskId.trim();
    const slug = taskSlug.trim();
    if (!id && !slug) return '';
    if (!id || !slug) return 'Enter both a task ID and slug.';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return 'Enter a valid task ID.';
    if (slug.length > 40 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return 'Enter a valid task slug.';
    return '';
  }

  function repoValidation(): string {
    const task = taskValidation();
    if (task) return task;
    const names = new Set<string>();
    const harness = repoFullName.trim().toLowerCase();
    if (!harness) return 'Choose a harness repository.';
    if (siblings.length + 1 > MAX_REPOS) return `At most ${MAX_REPOS} repositories are supported.`;
    if (!validBranch(branch)) return 'Enter a valid harness branch.';
    names.add(harness);
    for (const sibling of siblings) {
      const name = sibling.fullName.trim().toLowerCase();
      if (!name) return 'Each sibling repository needs an owner/repo name.';
      if (names.has(name)) return 'Repositories must be unique.';
      if (!validBranch(sibling.branch)) return 'Enter a valid sibling branch.';
      names.add(name);
    }
    return '';
  }

  function openWorkspaceDialog() {
    setWorkspaceError('');
    setWorkspaceDialog(true);
    void loadRepos();
  }

  async function createWorkspace() {
    if (creating || !github?.connected) return;
    const validation = repoValidation();
    if (validation) { setWorkspaceError(validation); return; }
    setWorkspaceError('');
    const harness = { fullName: repoFullName.trim(), branch: branch.trim() || 'main' };
    const siblingRepos = siblings.map(sibling => ({ fullName: sibling.fullName.trim(), branch: sibling.branch.trim() || 'main' }));
    const task = taskId.trim() && taskSlug.trim()
      ? { taskId: taskId.trim(), taskSlug: taskSlug.trim() }
      : {};
    const input: AgentWorkspaceCreateInput = {
      ...(siblingRepos.length
        ? { name: '', repos: [harness, ...siblingRepos], harnessRepo: harness.fullName }
        : { name: '', repo: harness }),
      ...task,
    };
    const result = await createAgent(input);
    if (!result.ok) setWorkspaceError(result.error);
    else setWorkspaceDialog(false);
  }

  async function createAgent(input: AgentWorkspaceCreateInput): Promise<{ ok: true } | { ok: false; error: string }> {
    if (creating) return { ok: false, error: 'A workspace is already being created.' };
    setCreating(true);
    setActionError('');
    try {
      const result = await agentWorkspacesApi.create(input);
      let session: OpenCodeSession | null = null;
      try {
        session = await agentApi.createSession(result.workspace.id, workspaceDirectory(result.workspace));
      } catch (cause) {
        setChatError(messageOf(cause, 'The workspace was created, but its first chat could not be started.'));
      }
      setWorkspaces(current => [result.workspace, ...current]);
      if (session) {
        lastChat.current.set(result.workspace.id, session.id);
        focusComposer.current = true;
        setChatIndex(current => [{ workspaceId: result.workspace.id, session }, ...current]);
      }
      setSelectedId(result.workspace.id);
      return { ok: true };
    } catch (cause) {
      const message = messageOf(cause, 'Could not create the workspace.');
      setActionError(message);
      void loadGithub();
      return { ok: false, error: message };
    } finally {
      setCreating(false);
    }
  }

  async function cleanupWorkspace(mode: 'merged' | 'abandon') {
    if (!selected || cleaning) return;
    setCleaning(true);
    setCleanupError('');
    try {
      await agentWorkspacesApi.cleanup(selected.id, mode);
      setWorkspaces(current => current.filter(workspace => workspace.id !== selected.id));
      setSelectedId('');
      setCleanupOpen(false);
    } catch (cause) {
      setCleanupError(messageOf(cause, 'Could not clean up the workspace.'));
    } finally {
      setCleaning(false);
    }
  }

  async function newChat() {
    if (!selected) { openWorkspaceDialog(); return; }
    await newSession();
  }

  async function newSession() {
    if (!selected || creatingChat) return;
    const scope = ++conversation.current;
    updatePending(null);
    setCreatingChat(true);
    setChatError('');
    setStreaming(false);
    try {
      const session = await agentApi.createSession(selected.id, chatDirectory);
      if (scope !== conversation.current) return;
      followMessages.current = true;
      setSessions(current => [session, ...current]);
      setChatIndex(current => [{ workspaceId: selected.id, session }, ...current]);
      migrateDraft(selected.id, session.id);
      lastChat.current.set(selected.id, session.id);
      setSessionId(session.id);
      setMessages([]);
    } catch (cause) {
      if (scope === conversation.current) setChatError(messageOf(cause, 'Could not create a conversation.'));
    } finally { setCreatingChat(false); }
  }

  function openChat(workspaceId: string, id: string) {
    if (workspaceId === selectedId) {
      if (id !== sessionId) void selectSession(id);
      return;
    }
    updatePending(null);
    lastChat.current.set(workspaceId, id);
    setSelectedId(workspaceId);
  }

  async function selectSession(id: string) {
    if (!selected || !id) return;
    const scope = ++conversation.current;
    updatePending(null);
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

  async function deleteChat(workspaceId: string, id: string) {
    if (busy) return;
    const workspace = workspaces.find(item => item.id === workspaceId);
    if (!workspace) return;
    const directory = workspaceDirectory(workspace);
    setBusy(workspaceId);
    const scope = conversation.current;
    try {
      const [status, pending] = await Promise.all([agentApi.status(workspaceId, directory), agentApi.questions(workspaceId, directory)]);
      if ((status[id] && status[id]?.type !== 'idle') || pending.some(q => q.sessionID === id)) throw new Error('Finish this turn before deleting the chat.');
      if (await agentApi.deleteSession(workspaceId, id, directory) === false) throw new Error('Chat was not deleted.');
      draftByChat.current.delete(JSON.stringify([workspaceId, id]));
      setChatIndex(old => old.filter(item => !(item.workspaceId === workspaceId && item.session.id === id)));
      if (workspaceId === selectedId && id === sessionId) updatePending(null);
      if (workspaceId !== selectedId) return;
      const remaining = sessions.filter(item => item.id !== id);
      setSessions(old => old.filter(item => item.id !== id));
      if (id !== sessionId) return;
      if (remaining[0]) await selectSession(remaining[0].id);
      else {
        ++conversation.current;
        lastChat.current.delete(workspaceId);
        setSessionId(''); setMessages([]); setChatError(''); setStreaming(false);
      }
    } finally { setBusy(''); }
  }

  async function send() {
    if (!selected || !prompt.trim() || promptFlight.current || streaming || questions.length || chatLoading) return;
    promptFlight.current = true;
    const scope = conversation.current;
    followMessages.current = true;
    const text = prompt.trim();
    const pendingId = `pending-${++pendingSeq.current}`;
    updatePending({
      info: { id: pendingId, role: 'user', sessionID: sessionId || undefined },
      parts: [{ id: `${pendingId}-text`, type: 'text', messageID: pendingId, text }],
    });
    editPrompt('');
    setSending(true);
    setChatError('');
    setStreaming(true);
    let target = sessionId;
    try {
      if (!target) {
        const session = await agentApi.createSession(selected.id, chatDirectory);
        if (scope !== conversation.current) { updatePending(null); return; }
        setSessions(current => [session, ...current]);
        setChatIndex(current => [{ workspaceId: selected.id, session }, ...current]);
        lastChat.current.set(selected.id, session.id);
        setSessionId(session.id);
        setMessages([]);
        target = session.id;
      }
      await agentApi.prompt(selected.id, target, text, chatDirectory);
    } catch (cause) {
      updatePending(null);
      const key = JSON.stringify([selected.id, target]);
      if (!draftByChat.current.has(key)) draftByChat.current.set(key, text);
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

  function onWorkspaceMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const options = workspaceOptionRefs.current.filter((option): option is HTMLButtonElement => Boolean(option));
    if (options.length === 0) return;
    const current = options.findIndex(option => option === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      options[current < 0 ? 0 : (current + 1) % options.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      options[current < 0 ? options.length - 1 : (current - 1 + options.length) % options.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      options[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      options[options.length - 1]?.focus();
    }
  }

  const githubCard = (
    <>
      {githubNotice && (
        <section className="agent-github-card success" aria-label="GitHub connection">
          <span className="agent-github-mark" aria-hidden="true"><Icon icon={Check} /></span>
          <div className="agent-github-card-copy">
            <h3>GitHub connected</h3>
            <p role="status">{githubNotice}</p>
          </div>
          <div className="agent-github-card-actions">
            <button ref={githubDismissRef} className="text-button" type="button" onClick={() => setGithubNotice('')}>Dismiss</button>
          </div>
        </section>
      )}
      {github && !github.connected && !githubPromptDismissed && (
        <section className={`agent-github-card ${githubCardState}`} aria-label="GitHub connection">
          <span className="agent-github-mark" aria-hidden="true">
            <Icon icon={device ? LoaderCircle : connectError ? CircleAlert : GitBranch} className={device ? 'spin' : undefined} />
          </span>
          <div className="agent-github-card-copy">
            <h3>{device ? 'Waiting for GitHub authorization' : connectError ? 'Couldn\u2019t connect GitHub' : githubConfigured ? 'Connect GitHub' : 'GitHub isn\u2019t configured'}</h3>
            {device ? (
              <p role="status">Enter this code on GitHub. This page updates automatically.</p>
            ) : connectError ? (
              <p role="alert">{connectError}</p>
            ) : (
              <p>{github.message || 'Link your GitHub account to create agent workspaces from your repositories.'}</p>
            )}
          </div>
          {device && (
            <div className="agent-github-device">
              <div className="agent-github-code-row">
                <code className="agent-github-code">{device.userCode}</code>
                <button ref={githubCopyRef} className="button secondary" type="button" onClick={() => void copyDeviceCode()}>
                  <Icon icon={copiedCode ? Check : Copy} /> {copiedCode ? 'Copied' : 'Copy code'}
                </button>
              </div>
              <a className="agent-github-device-link" href={device.verificationUri} target="_blank" rel="noreferrer">
                Open {device.verificationUri.replace(/^https?:\/\//, '')} <Icon icon={ExternalLink} />
              </a>
            </div>
          )}
          <div className="agent-github-card-actions">
            {device ? (
              <button className="text-button" type="button" onClick={() => setDevice(null)}>Cancel</button>
            ) : githubConfigured ? (
              <button ref={githubConnectRef} className="button primary" type="button" disabled={connecting} onClick={() => void connectGitHub()}>
                {connecting ? <><Icon icon={LoaderCircle} className="spin" /> Starting…</> : <><Icon icon={github.webFlowAvailable && !github.deviceFlowAvailable ? ExternalLink : LogIn} /> {connectError ? 'Try again' : 'Connect GitHub'}</>}
              </button>
            ) : null}
            {!device && <button className="icon-button" type="button" aria-label="Dismiss GitHub prompt" title="Dismiss" onClick={() => setGithubPromptDismissed(true)}><Icon icon={X} /></button>}
          </div>
        </section>
      )}
    </>
  );

  const workspaceForm = (
    <div className="agent-workspace-form">
      <label htmlFor="agent-workspace-task-id">Task ID</label>
      <input id="agent-workspace-task-id" value={taskId} onChange={event => { setWorkspaceError(''); setTaskId(event.target.value); }}
        placeholder="task UUID" autoComplete="off" disabled={creating} />
      <label htmlFor="agent-workspace-task-slug">Task slug</label>
      <input id="agent-workspace-task-slug" value={taskSlug} onChange={event => { setWorkspaceError(''); setTaskSlug(event.target.value); }}
        placeholder="task-slug" autoComplete="off" disabled={creating} />
      <label htmlFor="agent-workspace-repo">Harness repository</label>
      <input id="agent-workspace-repo" data-dialog-initial-focus list="agent-workspace-repos" value={repoFullName}
        onChange={event => chooseRepo(event.target.value)} placeholder="owner/repo" autoComplete="off" disabled={creating} />
      <datalist id="agent-workspace-repos">
        {repos.map(repo => <option key={repo.id} value={repo.fullName}>{repo.private ? 'Private' : 'Public'}</option>)}
      </datalist>
      <label htmlFor="agent-workspace-branch">Harness branch</label>
      <input id="agent-workspace-branch" value={branch} onChange={event => chooseBranch(event.target.value)}
        placeholder="main" autoComplete="off" disabled={creating} />
      <div className="agent-workspace-sibling-head">
        <span>Sibling repositories</span>
        <button className="text-button" type="button" disabled={creating} onClick={addSibling}><Icon icon={Plus} /> Add repository</button>
      </div>
      {siblings.length > 0 && (
        <div className="agent-workspace-siblings">
          {siblings.map((sibling, index) => (
            <div className="agent-workspace-sibling" key={index}>
              <input aria-label={`Sibling repository ${index + 1}`} list="agent-workspace-repos" value={sibling.fullName}
                onChange={event => chooseSiblingRepo(index, event.target.value)} placeholder="owner/repo" autoComplete="off" disabled={creating} />
              <input aria-label={`Sibling branch ${index + 1}`} value={sibling.branch}
                onChange={event => updateSibling(index, { branch: event.target.value })} placeholder="main" autoComplete="off" disabled={creating} />
              <button className="icon-button" type="button" aria-label={`Remove repository ${index + 1}`} title="Remove" disabled={creating} onClick={() => removeSibling(index)}><Icon icon={X} /></button>
            </div>
          ))}
        </div>
      )}
      {reposLoading && <p className="agent-workspace-hint"><Icon icon={LoaderCircle} className="spin" /> Loading repositories…</p>}
      {!github?.connected && <p className="agent-workspace-hint">Connect GitHub to clone a repository.</p>}
      {(workspaceError || repoValidation()) && <p className="form-error" role="alert">{workspaceError || repoValidation()}</p>}
      <div className="agent-workspace-actions">
        {workspaceDialog && <button className="button secondary" type="button" disabled={creating} onClick={() => setWorkspaceDialog(false)}>Cancel</button>}
        <button className="button primary" type="button" disabled={creating || Boolean(repoValidation()) || !github?.connected} onClick={() => void createWorkspace()}>
          {creating ? <><Icon icon={LoaderCircle} className="spin" /> Creating…</> : 'Create workspace'}
        </button>
      </div>
    </div>
  );

  return (
    <div className={`agent-workspaces${selected && listCollapsed ? ' list-collapsed' : ''}`}>
      <aside className="agent-list" aria-label="Chats">
        <div className="agent-list-head">
          <span className="agent-list-title"><Icon icon={MessageSquare} /><span>Chats</span></span>
          {selected && <button ref={listCollapsed ? undefined : listToggleRef} className="icon-button" type="button" aria-label="Hide chat list" title="Hide list" onClick={() => toggleList(true)}><Icon icon={PanelLeftClose} /></button>}
        </div>
        <div className="agent-list-actions">
          <button className="button primary" type="button" disabled={creatingChat || creating || (!!selected && !running) || !agentHost.ok} onClick={() => void newChat()}><Icon icon={creatingChat || creating ? LoaderCircle : Plus} className={creatingChat || creating ? 'spin' : ''} /> New chat</button>
          <button className="icon-button" type="button" aria-label="New workspace" title="New workspace" disabled={creating || !agentHost.ok} onClick={openWorkspaceDialog}><Icon icon={FolderPlus} /></button>
          <button className="icon-button" type="button" aria-label="Refresh chats" title="Refresh" onClick={() => void load()}><Icon icon={RefreshCw} className={loading ? 'spin' : ''} /></button>
        </div>
        {!agentHost.ok && <div className="agent-host-offline" role="alert"><Icon icon={CircleAlert} /><span>{agentHost.error || 'The agent host is unavailable.'}</span></div>}
        <div className="agent-workspace-picker" ref={workspaceMenuRef}
          onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setWorkspaceMenuOpen(false); }}>
          <span className="agent-workspace-label" id="agent-workspace-label">Agent workspace</span>
          <button ref={workspaceButtonRef} className="agent-workspace-trigger" type="button"
            aria-haspopup="listbox" aria-expanded={workspaceMenuOpen}
            aria-label={selected ? `Agent workspace: ${selected.name} (${selected.status})` : 'Agent workspace: no workspace'}
            disabled={workspacePickerDisabled}
            onClick={() => setWorkspaceMenuOpen(open => !open)}
            onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setWorkspaceMenuOpen(true); } }}>
            <span className="agent-workspace-trigger-name">{selected?.name ?? 'No workspace'}</span>
            {selected && <span className={`agent-status ${selected.status}`}>{selected.status}</span>}
            {!workspacePickerDisabled && <Icon icon={ChevronDown} className={workspaceMenuOpen ? 'open' : ''} />}
          </button>
          {workspaceMenuOpen && (
            <div className="agent-workspace-menu" role="listbox" aria-labelledby="agent-workspace-label" onKeyDown={onWorkspaceMenuKeyDown}>
              {workspaces.map((workspace, index) => (
                <button key={workspace.id} ref={element => { workspaceOptionRefs.current[index] = element; }} type="button" role="option"
                  aria-selected={workspace.id === selectedId}
                  className={`agent-workspace-option${workspace.id === selectedId ? ' active' : ''}`}
                  onClick={() => { setSelectedId(workspace.id); setWorkspaceMenuOpen(false); workspaceButtonRef.current?.focus(); }}>
                  <span className="agent-workspace-option-copy">
                    <span className="agent-workspace-option-name">{workspace.name}</span>
                    {repoSummary(workspace) && <span className="agent-workspace-option-repo">{repoSummary(workspace)}</span>}
                  </span>
                  <span className={`agent-status ${workspace.status}`}>{workspace.status}</span>
                  {workspace.id === selectedId && <Icon icon={Check} />}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="agent-list-items">
          {loading ? <div className="agent-list-loading"><Icon icon={LoaderCircle} className="spin" /> Loading</div>
            : chatIndex.length === 0 ? <div className="agent-list-empty">No chats yet.</div>
              : chatIndex.map(({ workspaceId, session: chat }) => {
                const workspace = workspaces.find(item => item.id === workspaceId);
                const isActive = workspaceId === selectedId && chat.id === sessionId;
                return <AgentChatRow key={`${workspaceId}:${chat.id}`} title={displayTitle(chat.title)} active={isActive}
                  disabled={!!busy || creatingChat || chatLoading || (isActive && (sending || streaming || questions.length > 0))}
                  select={() => openChat(workspaceId, chat.id)} remove={() => deleteChat(workspaceId, chat.id)} rename={async title => {
                    const updated = await agentApi.renameSession(workspaceId, chat.id, title, workspaceDirectory(workspace));
                    setChatIndex(old => old.map(item => item.workspaceId === workspaceId && item.session.id === chat.id ? { ...item, session: { ...item.session, title: updated.title ?? title } } : item));
                    if (workspaceId === selectedId) setSessions(old => old.map(item => item.id === chat.id ? { ...item, title: updated.title ?? title } : item));
                  }} />;
              })}
        </div>
      </aside>
      <section className="agent-main">
        {error && <div className="error-banner" role="alert"><p>{error}</p><button className="text-button" onClick={() => void load()}>Try again</button></div>}
        {actionError && <div className="error-banner" role="alert"><p>{actionError}</p><button className="text-button" onClick={() => setActionError('')}>Dismiss</button></div>}
        {!selected ? (
          <>
            <div className="agent-github-anchor">{githubCard}</div>
            <div className="state-panel agent-empty">
              <span className="state-symbol" aria-hidden="true"><Icon icon={FolderPlus} /></span>
              <h2>No workspace yet</h2>
              <p>Choose a repository to start an agent workspace.</p>
              {!workspaceDialog && workspaceForm}
            </div>
          </>
        ) : (
          <>
            <header className="agent-main-head">
              {listCollapsed && <button ref={listToggleRef} className="icon-button" type="button" aria-label="Show chat list" title="Show list" onClick={() => toggleList(false)}><Icon icon={PanelLeftOpen} /></button>}
              <div className="agent-main-title">
                <h2>{currentTitle || 'New chat'}</h2>
                {!running && <span className={`agent-status ${selected.status}`}>{selected.status}</span>}
              </div>
              {selected.taskId && (
                <button className="text-button" type="button" disabled={cleaning} onClick={() => { setCleanupError(''); setCleanupOpen(true); }}>
                  Clean up
                </button>
              )}
            </header>
            {selectedRepos.length > 0 && (
              <div className="agent-repo-bar" aria-label="Repositories">
                {selectedRepos.map(repo => {
                  const harness = repo.fullName === harnessFullName(selected);
                  return (
                    <span key={repo.fullName} className={`agent-repo-chip${harness ? ' harness' : ''}`}>
                      <Icon icon={GitBranch} />
                      <span className="agent-repo-name">{repo.fullName}{repo.branch ? ` · ${repo.branch}` : ''}</span>
                      {harness && <span className="agent-repo-tag">harness</span>}
                    </span>
                  );
                })}
              </div>
            )}
            <nav className="agent-tabs" aria-label="Agent views">
              <button type="button" aria-current={tab === 'chat' ? 'page' : undefined} className={tab === 'chat' ? 'active' : ''} onClick={() => setTab('chat')}><Icon icon={MessageSquare} /> Chat</button>
              <button type="button" aria-current={tab === 'preview' ? 'page' : undefined} className={tab === 'preview' ? 'active' : ''} onClick={() => setTab('preview')}><Icon icon={Eye} /> Preview</button>
              <button type="button" aria-current={tab === 'terminal' ? 'page' : undefined} className={tab === 'terminal' ? 'active' : ''} onClick={() => setTab('terminal')}><Icon icon={TerminalIcon} /> Terminal</button>
            </nav>
            <div className="agent-github-anchor">{githubCard}</div>
            <div className="agent-panel">
              {tab === 'chat' && (
                <div className="agent-chat">
                  {!running && <div className="agent-notice">{selected.status === 'stopped' ? 'Starting workspace…' : 'Workspace is unavailable.'}</div>}
                  {chatError && <div className="error-banner" role="alert"><p>{chatError}</p><button className="text-button" onClick={() => { setChatError(''); setChatKey(key => key + 1); }}>Try again</button></div>}
                  <div className="agent-messages" ref={messagesRef} onScroll={e => { const el = e.currentTarget; followMessages.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140; }}>
                    {chatLoading && messages.length === 0 && (
                      <div className="agent-chat-loading"><Icon icon={LoaderCircle} className="spin" /><span>Loading conversation</span></div>
                    )}
                    {!chatLoading && !chatError && messages.length === 0 && !pendingMessage && running && (
                      <div className="agent-welcome">
                        <span className="agent-welcome-icon" aria-hidden="true"><Icon icon={Bot} /></span>
                        <h2>What should we work on?</h2>
                        <p>{sessionId ? selected.name : 'Send a message to start a chat.'}</p>
                      </div>
                    )}
                    {messages.map(entry => <ChatMessage key={entry.info.id} entry={entry} questionPending={questions.some(q => q.sessionID === sessionId)} streaming={!questions.length && streaming && entry.info.id === lastAssistantId} />)}
                    {pendingMessage && <ChatMessage key={pendingMessage.info.id} entry={pendingMessage} questionPending={false} streaming={false} />}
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
                    <textarea ref={textareaRef} aria-label="Message the agent" placeholder="Message the agent" rows={1} value={prompt} onChange={event => editPrompt(event.target.value)} onKeyDown={onPromptKeyDown} disabled={!running} />
                    {streaming
                      ? <button className="agent-send" type="button" aria-label="Stop" title="Stop" onClick={() => void stopAgent()}><Icon icon={Square} /></button>
                      : <button className="agent-send" type="button" aria-label="Send" title="Send" disabled={!running || !prompt.trim() || sending || chatLoading || questions.length > 0} onClick={() => void send()}><Icon icon={sending ? LoaderCircle : Send} className={sending ? 'spin' : ''} /></button>}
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
                        {previewAvailable === true && <a className="button secondary" href={`/preview/${selected.id}/`} target="_blank" rel="noreferrer"><Icon icon={ExternalLink} /> Open</a>}
                      </div>
                      {previewAvailable === null ? (
                        <div className="state-panel agent-empty"><Icon icon={LoaderCircle} className="spin" /><p>Checking preview…</p></div>
                      ) : previewAvailable ? (
                        <iframe key={previewKey} title="Agent preview" src={`/preview/${selected.id}/`} />
                      ) : (
                        <div className="state-panel agent-empty">
                          <span className="state-symbol" aria-hidden="true"><Icon icon={EyeOff} /></span>
                          <h2>No preview server</h2>
                          <p>Start a dev server in the Terminal, then reload.</p>
                          <button className="button secondary" type="button" onClick={() => setPreviewKey(key => key + 1)}><Icon icon={RefreshCw} /> Reload preview</button>
                        </div>
                      )}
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
      {workspaceDialog && (
        <Dialog title="New workspace" busy={creating} onClose={() => setWorkspaceDialog(false)}>
          {workspaceForm}
        </Dialog>
      )}
      {cleanupOpen && selected && (
        <Dialog title="Clean up workspace" busy={cleaning} onClose={() => setCleanupOpen(false)}>
          <p>{selected.taskId} · {selected.taskSlug}</p>
          {cleanupError && <p className="form-error" role="alert">{cleanupError}</p>}
          <div className="agent-workspace-actions">
            <button className="button secondary" type="button" disabled={cleaning} onClick={() => setCleanupOpen(false)}>Cancel</button>
            <button className="button secondary" type="button" disabled={cleaning} onClick={() => void cleanupWorkspace('abandon')}>Abandon</button>
            <button className="button primary" type="button" disabled={cleaning} onClick={() => void cleanupWorkspace('merged')}>Merged</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
