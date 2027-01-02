import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Bot, Check, ChevronDown, ChevronUp, CircleAlert, Copy, Cpu, Eye, EyeOff, ExternalLink, GitBranch, LoaderCircle, LogIn, Maximize2, MessageSquare, Minimize2, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, ScrollText, Search, Send, Square, Star, Terminal as TerminalIcon, User, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { githubApi, type GitHubDeviceStart, type GitHubRepo, type GitHubStatus } from '../github-api';
import {
  AgentWorkspacesApiError,
  agentApi,
  agentWorkspacesApi,
  isTransientWorkspaceError,
  type AgentWorkspace,
  type AgentWorkspaceLog,
  type AgentQuestion,
  type OpenCodeMessage,
  type OpenCodePart,
  type OpenCodeSession,
} from '../agent-workspaces-api';
import {
  FALLBACK_DEEPINFRA_MODELS,
  deepInfraModelsFromProviders,
  ensureModel,
  findModel,
  isDeepInfraModel,
  matchesModelQuery,
  modelKey,
  orderedModels,
  parseAgentModel,
  readModelFavorites,
  readModelSelection,
  resolveDefaultModel,
  sameModel,
  toPromptModel,
  writeModelFavorites,
  writeModelSelection,
  type AgentModel,
} from '../agent-models';
import { AgentQuestionForm } from './AgentQuestionForm';
import { AgentChatRow } from './AgentChatRow';
import { ChatTasks } from './ChatTasks';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { PanelResizeHandle, useMediaQuery, usePersistentCollapse, usePersistentFlag, useResizablePanel } from './useResizablePanel';
import './AgentWorkspaces.css';

const defaultRepo = 'trentluce-personal/home-monitoring';
const MAX_REPOS = 6;
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

type ChatEntry = { workspaceId: string; session: OpenCodeSession };
type AgentStatus = AgentWorkspace['status'];

function isTaskWorkspace(workspace: AgentWorkspace): boolean {
  return Boolean(workspace.taskId && workspace.taskSlug);
}

function taskLabel(workspace: AgentWorkspace): string {
  return workspace.taskSlug || workspace.taskId?.slice(0, 8) || workspace.name;
}

function contextLabel(workspace: AgentWorkspace): string {
  return isTaskWorkspace(workspace) ? taskLabel(workspace) : 'No task';
}

function contextKindLabel(workspace: AgentWorkspace): string {
  return isTaskWorkspace(workspace) ? `Task · ${taskLabel(workspace)}` : 'No task · Free-form';
}

function taskStatusLabel(status: AgentStatus): string {
  if (status === 'running') return 'Running';
  if (status === 'stopped') return 'Stopped';
  if (status === 'missing') return 'Unavailable';
  return 'Unknown';
}

function repoContext(workspace: AgentWorkspace): { fullName: string; branch: string; extra: number } | null {
  const repos = workspaceRepos(workspace);
  const repo = repos[0];
  return repo ? { fullName: repo.fullName, branch: repo.branch, extra: repos.length - 1 } : null;
}

function shortRepoName(fullName: string): string {
  return fullName.split('/').pop() || fullName;
}

function taskActivityLabel(workspace: AgentWorkspace): string | null {
  const raw = workspace.lastOpenedAt ?? workspace.updatedAt;
  const time = Date.parse(raw);
  if (!Number.isFinite(time)) return null;
  const minutes = Math.floor(Math.max(0, Date.now() - time) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function AgentTaskSwitcher({ workspaces, selected, draft, loading, error, newChatDisabled, newTaskDisabled, chooseWorkspace, newChat, newTask, retry }: {
  workspaces: AgentWorkspace[];
  selected: AgentWorkspace | null;
  draft: boolean;
  loading: boolean;
  error: string;
  newChatDisabled: boolean;
  newTaskDisabled: boolean;
  chooseWorkspace: (id: string) => void;
  newChat: () => void;
  newTask: () => void;
  retry: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const newChatRef = useRef<HTMLButtonElement>(null);
  const newTaskRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef(new Map<string, HTMLLIElement>());
  const listId = useId();
  const newChatId = '__new_chat__';
  const newTaskId = '__new_task__';
  const current = draft ? null : selected;
  const currentRepo = current ? repoContext(current) : null;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return workspaces;
    return workspaces.filter(workspace => [
      contextLabel(workspace),
      contextKindLabel(workspace),
      taskStatusLabel(workspace.status),
      ...workspaceRepos(workspace).flatMap(repo => [repo.fullName, repo.branch]),
    ].some(value => value.toLowerCase().includes(needle)));
  }, [workspaces, query]);
  const rovingIds = useMemo(() => [newChatId, newTaskId, ...filtered.map(workspace => workspace.id)], [filtered, newChatId, newTaskId]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (activeId === newChatId || activeId === newTaskId) return;
    if (!filtered.some(workspace => workspace.id === activeId)) setActiveId(filtered[0]?.id ?? newChatId);
  }, [open, filtered, activeId, newChatId, newTaskId]);

  function focusId(id: string | null) {
    if (id === newChatId) newChatRef.current?.focus();
    else if (id === newTaskId) newTaskRef.current?.focus();
    else if (id) optionRefs.current.get(id)?.focus();
  }

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => focusId(activeId));
    return () => cancelAnimationFrame(frame);
    // Only move focus when the popover opens; navigation focuses explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function openMenu() {
    setQuery('');
    setActiveId(draft ? newTaskId : selected?.id ?? workspaces[0]?.id ?? newChatId);
    setOpen(true);
  }

  function closeMenu(returnFocus = false) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }

  function choose(id: string) {
    setOpen(false);
    chooseWorkspace(id);
    triggerRef.current?.focus();
  }

  function startNewChat() {
    setOpen(false);
    newChat();
  }

  function startNewTask() {
    setOpen(false);
    newTask();
  }

  function moveActive(direction: 1 | -1 | 'home' | 'end') {
    const index = rovingIds.findIndex(id => id === activeId);
    let next: number;
    if (direction === 'home') next = 0;
    else if (direction === 'end') next = rovingIds.length - 1;
    else if (index < 0) next = direction > 0 ? 0 : rovingIds.length - 1;
    else next = (index + direction + rovingIds.length) % rovingIds.length;
    const id = rovingIds[next]!;
    setActiveId(id);
    focusId(id);
  }

  function onPopoverKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const tag = target.tagName;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (tag !== 'INPUT' && event.key === 'Home') { event.preventDefault(); moveActive('home'); return; }
    if (tag !== 'INPUT' && event.key === 'End') { event.preventDefault(); moveActive('end'); return; }
    if (event.key === 'Enter' || (event.key === ' ' && tag !== 'INPUT')) {
      if (tag === 'BUTTON') return;
      event.preventDefault();
      if (activeId === newChatId) startNewChat();
      else if (activeId === newTaskId) startNewTask();
      else if (activeId) choose(activeId);
    }
  }

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu();
    }
  }

  const triggerName = current
    ? `Switch chat, current ${contextKindLabel(current)}`
    : draft ? 'Switch chat, new task' : 'Switch chat, no chat selected';

  return (
    <div className="agent-task-switcher" ref={containerRef}>
      <button ref={triggerRef} className="agent-task-trigger" type="button" aria-haspopup="listbox" aria-expanded={open}
        aria-controls={open && filtered.length > 0 ? listId : undefined} aria-label={triggerName}
        onClick={() => { if (open) closeMenu(); else openMenu(); }} onKeyDown={onTriggerKeyDown}>
        <span className="agent-task-trigger-copy">
          <span className="agent-task-trigger-label">{current ? contextKindLabel(current) : draft ? 'New task' : 'New chat'}</span>
          <span className="agent-task-trigger-meta">
            {current ? <>
              <span className={`agent-status ${current.status}`}>{taskStatusLabel(current.status)}</span>
              {isTaskWorkspace(current) && currentRepo ? <>
                <span className="agent-task-trigger-repo" title={currentRepo.fullName}>{shortRepoName(currentRepo.fullName)}</span>
                {currentRepo.branch && <code className="agent-task-trigger-branch" title={currentRepo.branch}>{currentRepo.branch}</code>}
              </> : !isTaskWorkspace(current) && <span className="agent-task-trigger-hint">No repository</span>}
            </> : <span className="agent-task-trigger-hint">{draft ? 'Choose repositories and start a task' : 'Start a new chat'}</span>}
          </span>
        </span>
        <Icon icon={ChevronDown} className={`agent-task-chevron${open ? ' open' : ''}`} />
      </button>
      {open && (
        <div className="agent-task-popover" role="dialog" aria-label="Chat switcher" onKeyDown={onPopoverKeyDown}>
          <div className="agent-task-new-actions">
            <button ref={newChatRef} className="agent-task-new" type="button" disabled={newChatDisabled} onFocus={() => setActiveId(newChatId)} onClick={startNewChat}>
              <Icon icon={Plus} /><span><strong>New chat</strong><small>Chat without a task</small></span>
            </button>
            <button ref={newTaskRef} className="agent-task-new secondary" type="button" disabled={newTaskDisabled} onFocus={() => setActiveId(newTaskId)} onClick={startNewTask}>
              <Icon icon={GitBranch} /><span><strong>New task</strong><small>Choose repositories and create a task</small></span>
            </button>
          </div>
          {workspaces.length > 1 && (
            <label className="agent-task-search">
              <Icon icon={Search} />
              <input aria-label="Filter chats" placeholder="Filter chats" value={query} onChange={event => setQuery(event.target.value)} />
            </label>
          )}
          {loading && workspaces.length === 0
            ? <p className="agent-task-state"><Icon icon={LoaderCircle} className="spin" /> Loading chats…</p>
            : error
              ? <div className="agent-task-state error" role="alert"><p>{error}</p><button className="text-button" type="button" onClick={retry}>Try again</button></div>
              : workspaces.length === 0
                ? <p className="agent-task-state">No chats yet. Start a new chat or task.</p>
                : filtered.length === 0
                  ? <p className="agent-task-state">No chats match “{query.trim()}”.</p>
                  : (
                    <ul className="agent-task-list" id={listId} role="listbox" aria-label="Chats and tasks">
                      {filtered.map(workspace => {
                        const repo = repoContext(workspace);
                        const activity = taskActivityLabel(workspace);
                        const isCurrent = !draft && workspace.id === selected?.id;
                        const task = isTaskWorkspace(workspace);
                        return (
                          <li key={workspace.id} id={`${listId}-${workspace.id}`} ref={element => { if (element) optionRefs.current.set(workspace.id, element); else optionRefs.current.delete(workspace.id); }}
                            role="option" aria-selected={isCurrent} tabIndex={-1}
                            className={`agent-task-option${isCurrent ? ' current' : ''}${workspace.id === activeId ? ' active' : ''}`}
                            onClick={() => choose(workspace.id)} onMouseEnter={() => setActiveId(workspace.id)} onFocus={() => setActiveId(workspace.id)}>
                            <span className="agent-task-option-head">
                              <span className="agent-task-option-label">{contextKindLabel(workspace)}</span>
                              <span className={`agent-status ${workspace.status}`}>{taskStatusLabel(workspace.status)}</span>
                            </span>
                            <span className="agent-task-option-meta">
                              {task && repo ? <>
                                <span className="agent-task-option-repo" title={repo.fullName}>{repo.fullName}</span>
                                {repo.branch && <code title={repo.branch}>{repo.branch}</code>}
                                {repo.extra > 0 && <span className="agent-task-option-more">+{repo.extra}</span>}
                              </> : <span className="agent-task-option-repo">No repository</span>}
                            </span>
                            <span className="agent-task-option-activity">{activity ? `Last active ${activity}` : 'No recent activity'}</span>
                            {isCurrent && <Icon icon={Check} className="agent-task-option-check" />}
                          </li>
                        );
                      })}
                    </ul>
                  )}
        </div>
      )}
    </div>
  );
}

function AgentModelSelector({ models, currentKey, favorites, loading, error, onSelect, onToggleFavorite, onRetry }: {
  models: AgentModel[];
  currentKey: string;
  favorites: ReadonlySet<string>;
  loading: boolean;
  error: string;
  onSelect: (model: AgentModel) => void;
  onToggleFavorite: (key: string) => void;
  onRetry: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());
  const listId = useId();
  const current = findModel(models, currentKey) ?? resolveDefaultModel(models);
  const ordered = useMemo(() => orderedModels(models, favorites), [models, favorites]);
  const filtered = useMemo(() => ordered.filter(model => matchesModelQuery(model, query)), [ordered, query]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  useEffect(() => {
    if (open && !filtered.some(model => modelKey(model) === activeKey)) {
      setActiveKey(filtered[0] ? modelKey(filtered[0]) : null);
    }
  }, [open, filtered, activeKey]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const target = filtered.find(model => modelKey(model) === currentKey) ?? filtered[0];
      if (target) focusModel(modelKey(target));
      else searchRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
    // Move focus only when the popover opens; filtering and navigation focus explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function focusModel(key: string) {
    setActiveKey(key);
    optionRefs.current.get(key)?.focus();
  }

  function openMenu() {
    setQuery('');
    setActiveKey(currentKey);
    setOpen(true);
  }

  function closeMenu(returnFocus = false) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }

  function choose(model: AgentModel) {
    setOpen(false);
    onSelect(model);
    triggerRef.current?.focus();
  }

  function moveActive(direction: 1 | -1 | 'home' | 'end') {
    if (!filtered.length) return;
    const index = filtered.findIndex(model => modelKey(model) === activeKey);
    let next: number;
    if (direction === 'home') next = 0;
    else if (direction === 'end') next = filtered.length - 1;
    else if (index < 0) next = direction > 0 ? 0 : filtered.length - 1;
    else next = (index + direction + filtered.length) % filtered.length;
    focusModel(modelKey(filtered[next]!));
  }

  function onPopoverKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const tag = (event.target as HTMLElement).tagName;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (tag !== 'INPUT' && event.key === 'Home') { event.preventDefault(); moveActive('home'); return; }
    if (tag !== 'INPUT' && event.key === 'End') { event.preventDefault(); moveActive('end'); return; }
  }

  const hasModels = models.length > 0;

  return (
    <div className="agent-model-switcher" ref={containerRef}>
      <button ref={triggerRef} className="agent-model-trigger" type="button" aria-haspopup="dialog" aria-expanded={open}
        aria-controls={open && filtered.length > 0 ? listId : undefined} aria-label={`Model, current ${current.name}`}
        onClick={() => { if (open) closeMenu(); else openMenu(); }}
        onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); openMenu(); } }}>
        <Icon icon={Cpu} className="agent-model-trigger-icon" />
        <span className="agent-model-trigger-copy">
          <span className="agent-model-trigger-label">{current.name}</span>
          <span className="agent-model-trigger-meta">DeepInfra</span>
        </span>
        <Icon icon={ChevronDown} className={`agent-task-chevron${open ? ' open' : ''}`} />
      </button>
      {open && (
        <div className="agent-model-popover" role="dialog" aria-label="Model selector" onKeyDown={onPopoverKeyDown}>
          <label className="agent-model-search">
            <Icon icon={Search} />
            <input ref={searchRef} aria-label="Filter models" placeholder="Filter DeepInfra models" value={query} onChange={event => setQuery(event.target.value)} />
          </label>
          {loading && !hasModels
            ? <p className="agent-model-state"><Icon icon={LoaderCircle} className="spin" /> Loading models…</p>
            : error && !hasModels
              ? <div className="agent-model-state error" role="alert"><p>{error}</p><button className="text-button" type="button" onClick={onRetry}>Try again</button></div>
              : !hasModels
                ? <p className="agent-model-state">No DeepInfra models are available.</p>
                : filtered.length === 0
                  ? <p className="agent-model-state">No models match “{query.trim()}”.</p>
                  : <>
                    {error && <p className="agent-model-status" role="status">{error} <button className="text-button" type="button" onClick={onRetry}>Retry</button></p>}
                    <ul className="agent-model-list" id={listId} aria-label="DeepInfra models">
                      {filtered.map(model => {
                        const key = modelKey(model);
                        const isCurrent = key === currentKey;
                        const favorite = favorites.has(key);
                        return (
                          <li key={key} className="agent-model-row">
                            <button ref={element => { if (element) optionRefs.current.set(key, element); else optionRefs.current.delete(key); }}
                              className={`agent-model-option${isCurrent ? ' current' : ''}${key === activeKey ? ' active' : ''}`}
                              type="button" aria-pressed={isCurrent}
                              onClick={() => choose(model)} onFocus={() => setActiveKey(key)} onMouseEnter={() => setActiveKey(key)}>
                              <span className="agent-model-option-copy">
                                <span className="agent-model-option-name">{model.name}</span>
                                <code className="agent-model-option-id">{model.modelID}</code>
                              </span>
                              {isCurrent && <Icon icon={Check} className="agent-model-option-check" />}
                            </button>
                            <button className={`agent-model-favorite${favorite ? ' favorited' : ''}`} type="button"
                              aria-label={`${favorite ? 'Remove' : 'Add'} ${model.name} ${favorite ? 'from' : 'to'} favorites`}
                              aria-pressed={favorite} onFocus={() => setActiveKey(key)}
                              onClick={event => { event.stopPropagation(); onToggleFavorite(key); }}>
                              <Icon icon={Star} />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </>}
        </div>
      )}
    </div>
  );
}

function slugFromPrompt(text: string): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return slug || 'task';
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

function isModelNotFoundError(text: string): boolean {
  return /ProviderModelNotFound|provider\s*model\s*not\s*found|unknown\s*model|model\s*(?:is\s*)?not\s*found/i.test(text);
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

// A refresh restarts the workspace container, so proxied OpenCode calls can
// briefly fail with 502/503/504. Retry those instead of showing a hard error.
async function withTransientRetry<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isTransientWorkspaceError(error) || attempt === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 750));
    }
  }
  throw lastError;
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

export function ChatMessage({ entry, streaming, questionPending }: { entry: OpenCodeMessage; streaming: boolean; questionPending: boolean }) {
  const user = entry.info.role === 'user';
  return (
    <article className={`agent-message ${user ? 'user' : 'assistant'}${streaming ? ' streaming' : ''}`}>
      <div className="agent-avatar" aria-hidden="true"><Icon icon={user ? User : Bot} /></div>
      <div className="agent-message-body">
        {entry.info.error ? (isModelNotFoundError(errorText(entry.info.error))
          ? <p className="agent-model-error">This turn used a model that isn't available in this workspace.</p>
          : <div className="error-banner" role="alert"><p>{errorText(entry.info.error)}</p></div>) : null}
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
  const [draft, setDraft] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [refreshNotice, setRefreshNotice] = useState('');
  const [refreshing, setRefreshing] = useState('');
  const [busy, setBusy] = useState('');
  const refreshInFlight = useRef('');
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 900px)').matches);
  const isMobile = useMediaQuery('(max-width: 640px)');
  const [listCollapsed, setListCollapsed] = usePersistentCollapse('agents-list', false);
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const listOpen = isMobile ? mobileListOpen : !listCollapsed;
  const listPanel = useResizablePanel({ id: 'agents-list', label: 'chat list', defaultSize: 264, minSize: 200, maxSize: 420, side: 'left', enabled: !isMobile && !listCollapsed });
  const [previewCollapsed, setPreviewCollapsed] = usePersistentCollapse('agents-preview', false);
  const [mobilePreviewOpen, setMobilePreviewOpen] = useState(false);
  const [previewMaximized, setPreviewMaximized] = useState(false);
  const previewOpen = narrow ? mobilePreviewOpen : !previewCollapsed;
  const previewPanel = useResizablePanel({ id: 'agents-preview', label: 'preview', defaultSize: Math.max(300, Math.min(560, Math.round(window.innerWidth * 0.28))), minSize: 300, maxSize: 820, side: 'right', enabled: !narrow && !previewCollapsed && !previewMaximized });
  const [taskDrawerOpen, setTaskDrawerOpen] = usePersistentCollapse('agents-task-details', false);
  const [taskMaximized, setTaskMaximized] = useState(false);
  const taskPanel = useResizablePanel({ id: 'agents-task-details', label: 'task details', defaultSize: 250, minSize: 140, maxSize: 520, axis: 'y', side: 'top', enabled: !isMobile && !taskMaximized });
  const [creating, setCreating] = useState(false);
  const [developer, setDeveloper] = useState(false);
  const [developerTab, setDeveloperTab] = useState<'terminal' | 'logs'>('terminal');
  const [terminalCollapsed, setTerminalCollapsed] = usePersistentCollapse('agents-terminal', false);
  const [terminalMaximized, setTerminalMaximized] = usePersistentFlag('agents-terminal', 'maximized', false);
  const terminalCollapsedNow = !isMobile && terminalCollapsed;
  const terminalMaximizedNow = !isMobile && terminalMaximized;
  const terminalPanel = useResizablePanel({ id: 'agents-terminal', label: 'terminal', defaultSize: 320, minSize: 140, maxSize: 640, axis: 'y', side: 'bottom', enabled: developer && !isMobile && !terminalCollapsedNow && !terminalMaximizedNow });
  const [draftTaskId, setDraftTaskId] = useState(() => crypto.randomUUID());
  const [draftRepos, setDraftRepos] = useState<string[]>([defaultRepo]);
  const [repoInput, setRepoInput] = useState('');
  const [repoError, setRepoError] = useState('');
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [reposLoading, setReposLoading] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupError, setCleanupError] = useState('');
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
  const [previewKey, setPreviewKey] = useState(0);
  const [previewAvailable, setPreviewAvailable] = useState<boolean | null>(null);
  const [terminalKey, setTerminalKey] = useState(0);
  const [terminalError, setTerminalError] = useState('');
  const [logLines, setLogLines] = useState(200);
  const [log, setLog] = useState<AgentWorkspaceLog | null>(null);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState('');
  const [logKey, setLogKey] = useState(0);
  const [models, setModels] = useState<AgentModel[]>(FALLBACK_DEEPINFRA_MODELS);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [modelsError, setModelsError] = useState('');
  const [modelsKey, setModelsKey] = useState(0);
  const [selectedModelId, setSelectedModelId] = useState(() => modelKey(resolveDefaultModel(FALLBACK_DEEPINFRA_MODELS)));
  const [modelFavorites, setModelFavorites] = useState<Set<string>>(() => readModelFavorites(typeof localStorage === 'undefined' ? null : localStorage));
  const [modelNotice, setModelNotice] = useState('');
  const conversation = useRef(0);
  const manualDraft = useRef(false);
  const skipLoad = useRef<{ workspaceId: string; sessionId: string } | null>(null);
  const followMessages = useRef(true);
  const promptFlight = useRef(false);
  const pendingMessageRef = useRef<OpenCodeMessage | null>(null);
  const pendingSeq = useRef(0);
  const draftByChat = useRef(new Map<string, string>());
  const lastChat = useRef(new Map<string, string>());
  const terminalRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const listToggleRef = useRef<HTMLButtonElement>(null);
  const githubConnectRef = useRef<HTMLButtonElement>(null);
  const githubCopyRef = useRef<HTMLButtonElement>(null);
  const githubDismissRef = useRef<HTMLButtonElement>(null);
  const prevSelectedId = useRef<string | null>(null);
  const prevDevice = useRef(false);
  const focusComposer = useRef(false);
  const modelsRef = useRef(models);
  const selectedModelRef = useRef(selectedModelId);
  const appliedModelContext = useRef<string | null>(null);
  const catalogReady = useRef(false);
  const modelStorage = typeof localStorage === 'undefined' ? null : localStorage;
  const draftKey = JSON.stringify([draft ? 'draft' : selectedId, sessionId]);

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
  function toggleList(collapsed: boolean) {
    if (isMobile) setMobileListOpen(!collapsed);
    else setListCollapsed(collapsed);
    requestAnimationFrame(() => listToggleRef.current?.focus());
  }
  function togglePreview() {
    setPreviewMaximized(false);
    if (narrow) setMobilePreviewOpen(open => !open);
    else setPreviewCollapsed(value => !value);
  }
  function closePreview() {
    setMobilePreviewOpen(false);
    setPreviewMaximized(false);
    if (!narrow) setPreviewCollapsed(true);
  }
  function toggleTaskDrawer() {
    setTaskMaximized(false);
    setTaskDrawerOpen(open => !open);
  }
  function toggleTerminalCollapsed() {
    setTerminalMaximized(false);
    setTerminalCollapsed(value => !value);
  }
  function toggleDeveloper() {
    if (!developer) { setDeveloper(true); setDeveloperTab('terminal'); return; }
    if (developerTab !== 'terminal') { setDeveloperTab('terminal'); if (!isMobile) setTerminalCollapsed(false); return; }
    if (isMobile) { setDeveloper(false); return; }
    toggleTerminalCollapsed();
  }
  function toggleLogs() {
    if (developer && developerTab === 'logs') { setDeveloper(false); return; }
    setDeveloper(true);
    setDeveloperTab('logs');
    if (!isMobile) setTerminalCollapsed(false);
  }
  function toggleTerminalMaximized() {
    if (terminalCollapsedNow) { setTerminalCollapsed(false); setTerminalMaximized(true); return; }
    setTerminalMaximized(value => !value);
  }
  function closeTerminal() {
    setDeveloper(false);
  }

  const tasks = useMemo(() => workspaces.filter(isTaskWorkspace), [workspaces]);
  const orderedWorkspaces = useMemo(() => [...workspaces].sort((a, b) =>
    (b.lastOpenedAt ?? b.updatedAt ?? '').localeCompare(a.lastOpenedAt ?? a.updatedAt ?? '')), [workspaces]);
  const selected = workspaces.find(item => item.id === selectedId) ?? null;
  const selectedFolder = workspaceDirectory(selected);
  const selectedRepos = selected ? workspaceRepos(selected) : [];
  const running = selected?.status === 'running';
  const selectedModel = findModel(models, selectedModelId) ?? resolveDefaultModel(models);
  const modelContext = `${selected?.id ?? 'draft'}|${sessionId}`;
  const previewVisible = previewOpen;
  const githubConfigured = Boolean(github?.webFlowAvailable || github?.deviceFlowAvailable);
  const githubCardState = device ? 'waiting' : connectError ? 'error' : githubConfigured ? 'ready' : 'muted';
  const currentTitle = displayTitle(sessions.find(session => session.id === sessionId)?.title);
  const lastAssistantId = useMemo(
    () => [...messages].reverse().find(entry => entry.info.role === 'assistant')?.info.id,
    [messages],
  );
  const visibleChats = chatIndex.filter(item => workspaces.some(workspace => workspace.id === item.workspaceId));
  const composerReady = agentHost.ok && !creating && !creatingChat && (draft || running);

  useEffect(() => {
    if (selectedId && selectedId !== prevSelectedId.current && isMobile) setMobileListOpen(false);
    prevSelectedId.current = selectedId;
  }, [selectedId, isMobile]);

  useEffect(() => {
    setRefreshNotice('');
  }, [selectedId]);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 900px)');
    const onChange = () => {
      setNarrow(mq.matches);
      if (!mq.matches) setMobilePreviewOpen(false);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (loading || creating || draft) return;
    if (selectedId && workspaces.some(item => item.id === selectedId)) return;
    const next = orderedWorkspaces[0];
    if (next) setSelectedId(next.id);
    else if (selectedId) setSelectedId('');
  }, [loading, creating, draft, selectedId, workspaces, orderedWorkspaces]);

  async function load(silent = false) {
    if (!silent) setLoading(true);
    setError('');
    try {
      const result = await agentWorkspacesApi.list();
      setWorkspaces(result.workspaces);
      setAgentHost(result.agentHost);
      void (async () => {
        const runningWorkspaces = result.workspaces.filter(item => item.status === 'running');
        const lists = await Promise.all(runningWorkspaces.map(async workspace => ({ workspace, sessions: await listWorkspaceSessions(workspace) })));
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

  useEffect(() => { modelsRef.current = models; }, [models]);
  useEffect(() => { selectedModelRef.current = selectedModelId; }, [selectedModelId]);

  useEffect(() => {
    if (!selected || !running) {
      catalogReady.current = true;
      setModels(FALLBACK_DEEPINFRA_MODELS);
      setModelsError('');
      setModelsLoading(false);
      setModelsLoaded(true);
      return;
    }
    let cancelled = false;
    catalogReady.current = false;
    setModelsLoading(true);
    setModelsLoaded(false);
    setModelsError('');
    void agentApi.providers(selected.id).then(payload => {
      if (cancelled) return;
      const discovered = deepInfraModelsFromProviders(payload);
      if (discovered.length) {
        setModels(discovered);
      } else {
        setModels(FALLBACK_DEEPINFRA_MODELS);
        setModelsError('No DeepInfra models were returned by this workspace. Showing the configured set.');
      }
    }).catch(() => {
      if (cancelled) return;
      setModels(FALLBACK_DEEPINFRA_MODELS);
      setModelsError('Could not load the workspace model list. Showing the configured DeepInfra set.');
    }).finally(() => {
      if (!cancelled) {
        catalogReady.current = true;
        setModelsLoading(false);
        setModelsLoaded(true);
      }
    });
    return () => { cancelled = true; };
  }, [selected?.id, running, modelsKey]);

  useEffect(() => {
    if (!modelsLoaded || !catalogReady.current) return;
    const current = findModel(models, selectedModelId);
    if (current && appliedModelContext.current === modelContext) return;
    const session = sessions.find(item => item.id === sessionId) ?? null;
    const sessionModel = parseAgentModel(session?.model);
    let nextKey: string;
    if (sessionModel) {
      const matched = findModel(models, modelKey(sessionModel));
      if (matched) {
        nextKey = modelKey(matched);
        setModelNotice('');
      } else if (isDeepInfraModel(sessionModel) && modelsError) {
        // The catalog could not be read, so keep the DeepInfra model this chat
        // already uses instead of claiming it is unavailable.
        setModels(previous => ensureModel(previous, sessionModel));
        nextKey = modelKey(sessionModel);
        setModelNotice('');
      } else {
        const fallback = resolveDefaultModel(models);
        nextKey = modelKey(fallback);
        setModelNotice(sameModel(sessionModel, fallback)
          ? ''
          : `This chat was using ${modelKey(sessionModel)}, which isn't available here. Switched to ${fallback.name}.`);
      }
    } else {
      const stored = readModelSelection(modelStorage, selected?.id)
        ?? (selected?.id ? readModelSelection(modelStorage, null) : null);
      const storedModel = findModel(models, stored);
      nextKey = storedModel ? modelKey(storedModel) : modelKey(resolveDefaultModel(models));
      setModelNotice('');
    }
    if (nextKey !== selectedModelId) setSelectedModelId(nextKey);
    writeModelSelection(modelStorage, selected?.id, nextKey);
    appliedModelContext.current = modelContext;
  }, [modelContext, models, modelsError, modelsLoaded, sessions, selectedModelId, selected?.id, sessionId, modelStorage]);

  useEffect(() => {
    if (!selected || selected.status !== 'stopped' || busy) return;
    void start(selected.id);
  }, [selected?.id, selected?.status]);

  useEffect(() => {
    const skip = skipLoad.current;
    if (skip && selected && skip.workspaceId === selected.id && skip.sessionId === sessionId) {
      skipLoad.current = null;
      setChatLoading(false);
      return;
    }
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
    if (!selected || !running) return;
    let cancelled = false;
    setChatLoading(true);
    void (async () => {
      try {
        let directory: string | undefined = selectedFolder;
        let list: OpenCodeSession[];
        try {
          list = await withTransientRetry(() => agentApi.sessions(selected.id, directory));
        } catch (error) {
          if (error instanceof AgentWorkspacesApiError && error.status === 400 && directory) {
            directory = undefined;
            list = await withTransientRetry(() => agentApi.sessions(selected.id));
          } else {
            throw error;
          }
        }
        if (cancelled) return;
        setChatDirectory(directory);
        setChatIndex(current => [
          ...list.map(session => ({ workspaceId: selected.id, session })),
          ...current.filter(item => item.workspaceId !== selected.id),
        ].sort((a, b) => sessionUpdated(b.session) - sessionUpdated(a.session)));
        const active = list.find(item => item.id === lastChat.current.get(selected.id)) ?? list[0];
        setSessions(list);
        if (!active) { lastChat.current.delete(selected.id); setChatLoading(false); return; }
        migrateDraft(selected.id, active.id);
        lastChat.current.set(selected.id, active.id);
        setSessionId(active.id);
        const history = await withTransientRetry(() => agentApi.messages(selected.id, active.id, directory));
        if (!cancelled && scope === conversation.current) setMessages(history);
      } catch (cause) {
        if (!cancelled && scope === conversation.current) setChatError(messageOf(cause, 'Could not open the chat.'));
      } finally {
        if (!cancelled && scope === conversation.current) setChatLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [selected?.id, selectedFolder, running, chatKey]);

  useEffect(() => {
    setQuestions([]); setQuestionError('');
    if (!selected || !running || !sessionId) return;
    let live = true, version = 0, statusVersion = 0, historyVersion = 0;
    const source = new EventSource(`/api/agents/${encodeURIComponent(selected.id)}/event${chatDirectory ? '?' + new URLSearchParams({directory: chatDirectory}) : ''}`);
    const syncPending = async () => {
      const v = ++version;
      try {
        const pending = await agentApi.questions(selected.id, chatDirectory);
        if (live && version === v) { setQuestions(pending.filter(q => q.sessionID === sessionId)); setQuestionError(''); }
      } catch (cause) {
        if (!live || version !== v) return;
        // A refresh intentionally restarts the workspace; ignore the transient
        // gateway errors from the reconnect until the next poll succeeds.
        if (refreshInFlight.current === selected.id && isTransientWorkspaceError(cause)) return;
        setQuestionError(messageOf(cause, 'Could not load pending questions.'));
      }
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
        const raw = errorText(properties.error);
        if (isModelNotFoundError(raw)) {
          const fallback = resolveDefaultModel(modelsRef.current);
          const current = findModel(modelsRef.current, selectedModelRef.current) ?? fallback;
          if (sameModel(current, fallback)) {
            // Already on the default model; a stale or spurious model error must
            // not claim the chat was switched.
            setModelNotice('');
            setChatError(raw || 'The agent could not complete this turn.');
            return;
          }
          const fallbackKey = modelKey(fallback);
          setSelectedModelId(fallbackKey);
          writeModelSelection(modelStorage, selected?.id, fallbackKey);
          setModelNotice(`This chat's model isn't available in this workspace. Switched to ${fallback.name}.`);
          setChatError('');
        } else {
          setChatError(raw || 'The agent could not complete this turn.');
        }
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
  }, [selected?.id, running, sessionId, chatDirectory]);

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
    if (!focusComposer.current || (!sessionId && !draft)) return;
    focusComposer.current = false;
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [sessionId, draft]);

  useEffect(() => {
    if (!selected || !running || !previewVisible) { setPreviewAvailable(null); return; }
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
  }, [selected?.id, running, previewVisible, previewKey]);

  useEffect(() => {
    if (!selected || !running || !developer || developerTab !== 'terminal') return;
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
    try { fit.fit(); } catch { /* A collapsed panel has no size yet. */ }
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
  }, [selected?.id, selectedFolder, running, developer, developerTab, terminalKey]);

  useEffect(() => {
    setLog(null);
    setLogError('');
  }, [selected?.id]);

  useEffect(() => {
    if (!selected || !developer || developerTab !== 'logs') return;
    let cancelled = false;
    setLogLoading(true);
    setLogError('');
    agentWorkspacesApi.logs(selected.id, logLines)
      .then(result => {
        if (!cancelled) setLog(result.log);
      })
      .catch(cause => {
        if (cancelled) return;
        setLog(null);
        setLogError(messageOf(cause, 'Could not load the OpenCode log.'));
      })
      .finally(() => {
        if (!cancelled) setLogLoading(false);
      });
    return () => { cancelled = true; };
  }, [selected?.id, developer, developerTab, logLines, logKey]);

  async function start(id: string) {
    setBusy(id);
    setActionError('');
    try {
      const result = await agentWorkspacesApi.start(id);
      setWorkspaces(current => current.map(item => item.id === id ? result.workspace : item));
    } catch (cause) {
      setActionError(messageOf(cause, 'Could not start the task.'));
    } finally {
      setBusy('');
    }
  }

  async function refreshWorkspace(id: string) {
    if (busy) return;
    refreshInFlight.current = id;
    setBusy(id);
    setRefreshing(id);
    setActionError('');
    setRefreshNotice('');
    setChatError('');
    setQuestionError('');
    try {
      const result = await agentWorkspacesApi.refresh(id);
      setWorkspaces(current => current.map(item => item.id === id ? result.workspace : item));
      if (!result.refresh.verified) {
        const missing = [...result.refresh.missingAgents, ...result.refresh.missingSkills];
        setActionError(missing.length
          ? `Config verification failed: missing ${missing.join(', ')}.`
          : 'Config verification failed.');
      } else if (result.refresh.skipped) {
        setRefreshNotice('Workspace refreshed (global config not installed).');
      } else {
        const version = result.refresh.configVersion ? `config ${result.refresh.configVersion.slice(0, 12)}` : '';
        const image = result.refresh.imageUpdated ? 'image updated' : '';
        const detail = [version, image].filter(Boolean).join(', ');
        setRefreshNotice(detail ? `Workspace refreshed (${detail}).` : 'Workspace refreshed.');
      }
      if (result.workspace.status === 'running') {
        setChatKey(key => key + 1);
        setPreviewKey(key => key + 1);
        setLogKey(key => key + 1);
      }
    } catch (cause) {
      setActionError(messageOf(cause, 'Could not refresh the workspace.'));
    } finally {
      refreshInFlight.current = '';
      setBusy('');
      setRefreshing('');
    }
  }

  async function loadGithub() {
    try { setGithub(await githubApi.githubStatus()); } catch { /* best effort */ }
  }
  useEffect(() => { void loadGithub(); }, []);
  useEffect(() => {
    if (!device) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const result = await githubApi.githubDevicePoll(device.flowId);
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
    try { setDevice(await githubApi.githubDeviceStart()); }
    catch (cause) { setConnectError(messageOf(cause, 'Could not start GitHub sign-in.')); }
    finally { setConnecting(false); }
  }

  async function loadRepos() {
    if (!github?.connected || repos.length || reposLoading) return;
    setReposLoading(true);
    try {
      const result = await githubApi.githubRepos();
      setRepos(result.repos);
    } catch (cause) {
      setRepoError(messageOf(cause, 'Could not load GitHub repositories.'));
    } finally {
      setReposLoading(false);
    }
  }

  useEffect(() => {
    if (taskDrawerOpen && draft && github?.connected) void loadRepos();
  }, [taskDrawerOpen, draft, github?.connected]);

  function addDraftRepo(value: string) {
    const name = value.trim();
    if (!name) return;
    if (!repoPattern.test(name)) { setRepoError('Enter an owner/repo name.'); return; }
    if (draftRepos.some(repo => repo.toLowerCase() === name.toLowerCase())) { setRepoError('Repositories must be unique.'); return; }
    if (draftRepos.length >= MAX_REPOS) { setRepoError(`At most ${MAX_REPOS} repositories are supported.`); return; }
    setDraftRepos(current => [...current, name]);
    setRepoInput('');
    setRepoError('');
  }

  function removeDraftRepo(name: string) {
    if (draftRepos.length <= 1) return;
    setDraftRepos(current => current.filter(repo => repo !== name));
    setRepoError('');
  }

  async function newChat() {
    if (!agentHost.ok || creatingChat || creating) return;
    const pendingPrompt = prompt;
    ++conversation.current;
    setCreatingChat(true);
    setActionError('');
    try {
      let workspace = workspaces.find(item => !isTaskWorkspace(item) && workspaceRepos(item).length === 0);
      if (!workspace) {
        const created = await agentWorkspacesApi.create({ name: '', repos: [] });
        workspace = created.workspace;
        setWorkspaces(current => [workspace!, ...current.filter(item => item.id !== workspace!.id)]);
      }
      if (workspace.status !== 'running') {
        const started = await agentWorkspacesApi.start(workspace.id);
        workspace = started.workspace;
        setWorkspaces(current => current.map(item => item.id === workspace!.id ? workspace! : item));
      }
      const directory = workspaceDirectory(workspace);
      const session = await agentApi.createSession(workspace.id, directory);
      manualDraft.current = false;
      skipLoad.current = { workspaceId: workspace.id, sessionId: session.id };
      setDraft(false);
      setSelectedId(workspace.id);
      setSessionId(session.id);
      setSessions([session]);
      setChatIndex(current => [{ workspaceId: workspace!.id, session }, ...current.filter(item => !(item.workspaceId === workspace!.id && item.session.id === session.id))]);
      setMessages([]);
      updatePending(null);
      setChatError('');
      setStreaming(false);
      setChatDirectory(directory);
      setTaskDrawerOpen(false);
      setDeveloper(false);
      setMobilePreviewOpen(false);
      setPreviewAvailable(null);
      followMessages.current = true;
      focusComposer.current = true;
      if (pendingPrompt) {
        draftByChat.current.set(JSON.stringify([workspace.id, session.id]), pendingPrompt);
        setPrompt(pendingPrompt);
      }
      lastChat.current.set(workspace.id, session.id);
    } catch (cause) {
      setActionError(messageOf(cause, 'Could not start a new chat.'));
    } finally {
      setCreatingChat(false);
    }
  }

  function newTask() {
    ++conversation.current;
    manualDraft.current = true;
    if (prompt) draftByChat.current.set(JSON.stringify(['draft', '']), prompt);
    setDraft(true);
    setSelectedId('');
    setSessionId('');
    setMessages([]);
    updatePending(null);
    setChatError('');
    setStreaming(false);
    setChatDirectory(undefined);
    setDraftTaskId(crypto.randomUUID());
    setDraftRepos([defaultRepo]);
    setRepoInput('');
    setRepoError('');
    setTaskDrawerOpen(true);
    setDeveloper(false);
    setMobilePreviewOpen(false);
    setPreviewAvailable(null);
    followMessages.current = true;
    focusComposer.current = true;
  }

  function chooseWorkspace(id: string) {
    const workspace = workspaces.find(item => item.id === id);
    if (!workspace) return;
    manualDraft.current = false;
    setDraft(false);
    setSelectedId(workspace.id);
    setTaskDrawerOpen(false);
    setMobilePreviewOpen(false);
  }

  function selectModel(model: AgentModel) {
    const key = modelKey(model);
    setSelectedModelId(key);
    writeModelSelection(modelStorage, selected?.id, key);
    appliedModelContext.current = modelContext;
    setModelNotice('');
  }

  function toggleModelFavorite(key: string) {
    setModelFavorites(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      writeModelFavorites(modelStorage, next);
      return next;
    });
  }

  function openChat(workspaceId: string, id: string) {
    manualDraft.current = false;
    setDraft(false);
    setMobilePreviewOpen(false);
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
    if (!composerReady || !prompt.trim() || promptFlight.current || streaming || questions.length || chatLoading) return;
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
    let workspace = selected;
    let directory = chatDirectory;
    let createdTask = false;
    try {
      if (draft || !workspace) {
        if (github && !github.connected) throw new Error('Connect GitHub to start a task.');
        if (!draftRepos.length) throw new Error('Choose at least one repository.');
        setCreating(true);
        const created = await agentWorkspacesApi.create({
          name: '',
          repos: draftRepos.map(fullName => ({ fullName, branch: 'main' })),
          harnessRepo: draftRepos[0],
          taskId: draftTaskId,
          taskSlug: slugFromPrompt(text),
        });
        workspace = created.workspace;
        createdTask = true;
        directory = workspaceDirectory(workspace);
        setWorkspaces(current => [workspace!, ...current.filter(item => item.id !== workspace!.id)]);
      }
      if (!target) {
        const session = await agentApi.createSession(workspace.id, directory);
        if (scope !== conversation.current) { updatePending(null); return; }
        if (createdTask) {
          manualDraft.current = false;
          skipLoad.current = { workspaceId: workspace.id, sessionId: session.id };
          setDraft(false);
          setSelectedId(workspace.id);
          setChatDirectory(directory);
          setTaskDrawerOpen(false);
        }
        setSessions(current => [session, ...current.filter(item => item.id !== session.id)]);
        setChatIndex(current => [{ workspaceId: workspace!.id, session }, ...current.filter(item => !(item.workspaceId === workspace!.id && item.session.id === session.id))]);
        lastChat.current.set(workspace.id, session.id);
        setSessionId(session.id);
        setMessages([]);
        target = session.id;
      }
      const promptModel = findModel(modelsRef.current, selectedModelRef.current) ?? resolveDefaultModel(modelsRef.current);
      await agentApi.prompt(workspace.id, target, text, directory, toPromptModel(promptModel));
    } catch (cause) {
      updatePending(null);
      if (createdTask && workspace) {
        manualDraft.current = false;
        setDraft(false);
        setSelectedId(workspace.id);
        setChatDirectory(directory);
      }
      const key = JSON.stringify([workspace?.id ?? 'draft', target]);
      if (!draftByChat.current.has(key)) draftByChat.current.set(key, text);
      if (scope === conversation.current) {
        const raw = messageOf(cause, 'Could not send the prompt.');
        if (isModelNotFoundError(raw)) {
          const fallback = resolveDefaultModel(modelsRef.current);
          const current = findModel(modelsRef.current, selectedModelRef.current) ?? fallback;
          if (sameModel(current, fallback)) {
            // There is nothing safer to switch to, so report the error instead
            // of showing a misleading "switched" notice.
            setModelNotice('');
            setChatError(raw);
          } else {
            const fallbackKey = modelKey(fallback);
            setSelectedModelId(fallbackKey);
            writeModelSelection(modelStorage, workspace?.id ?? selected?.id, fallbackKey);
            setModelNotice(`That model isn't available in this workspace. Switched to ${fallback.name}. Send again to retry.`);
            setChatError('');
          }
        } else {
          setChatError(raw);
        }
        setPrompt(current => current || text);
        setStreaming(false);
      }
    } finally {
      promptFlight.current = false;
      setSending(false);
      setCreating(false);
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

  async function cleanupTask(mode: 'merged' | 'abandon') {
    if (!selected || cleaning) return;
    setCleaning(true);
    setCleanupError('');
    try {
      await agentWorkspacesApi.cleanup(selected.id, mode);
      const remaining = tasks.filter(task => task.id !== selected.id);
      setWorkspaces(current => current.filter(item => item.id !== selected.id));
      setChatIndex(current => current.filter(item => item.workspaceId !== selected.id));
      setCleanupOpen(false);
      setTaskDrawerOpen(false);
      setDeveloper(false);
      if (remaining[0]) {
        manualDraft.current = false;
        setDraft(false);
        setSelectedId(remaining[0].id);
      } else {
        manualDraft.current = false;
        setSelectedId('');
        setDraft(true);
        setDraftTaskId(crypto.randomUUID());
        setSessionId('');
        setMessages([]);
      }
    } catch (cause) {
      setCleanupError(messageOf(cause, 'Could not clean up the task.'));
    } finally {
      setCleaning(false);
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
              <p>{github.message || 'Link your GitHub account to start tasks from your repositories.'}</p>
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

  const refreshButton = selected ? (
    <button className="button secondary" type="button" disabled={!!busy || cleaning} onClick={() => void refreshWorkspace(selected.id)}>
      <Icon icon={refreshing === selected.id ? LoaderCircle : RefreshCw} className={refreshing === selected.id ? 'spin' : undefined} />
      {refreshing === selected.id ? 'Refreshing…' : 'Refresh workspace'}
    </button>
  ) : null;

  const taskContext = draft ? (
    <div className="agent-task-draft">
      <div className="agent-task-field"><span>Task ID</span><code>{draftTaskId}</code></div>
      <div className="agent-task-field">
        <span>Repositories</span>
        <ul className="agent-task-repos">
          {draftRepos.map(repo => (
            <li key={repo}>
              <span className="agent-repo-chip"><Icon icon={GitBranch} /><span className="agent-repo-name">{repo}</span><span className="agent-repo-tag">branch on start</span></span>
              <button className="icon-button" type="button" aria-label={`Remove ${repo}`} title="Remove" disabled={draftRepos.length <= 1} onClick={() => removeDraftRepo(repo)}><Icon icon={X} /></button>
            </li>
          ))}
        </ul>
        <div className="agent-repo-add">
          <input list="agent-repo-options" aria-label="Add repository" placeholder="owner/repo" value={repoInput}
            onChange={event => { setRepoError(''); setRepoInput(event.target.value); }}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addDraftRepo(repoInput); } }} />
          <datalist id="agent-repo-options">{repos.map(repo => <option key={repo.id} value={repo.fullName} />)}</datalist>
          <button className="button secondary" type="button" disabled={!repoInput.trim()} onClick={() => addDraftRepo(repoInput)}>Add</button>
        </div>
        {reposLoading && <p className="agent-task-hint"><Icon icon={LoaderCircle} className="spin" /> Loading repositories…</p>}
        {repoError && <p className="form-error" role="alert">{repoError}</p>}
        <p className="agent-task-hint">Branches are created automatically when you send the first message.</p>
      </div>
    </div>
  ) : selected && isTaskWorkspace(selected) ? (
    <div className="agent-task-existing">
      <div className="agent-task-field"><span>Task ID</span><code>{selected.taskId}</code></div>
      <div className="agent-task-field"><span>Status</span><span className={`agent-status ${selected.status}`}>{taskStatusLabel(selected.status)}</span></div>
      <div className="agent-task-field">
        <span>Repositories & branches</span>
        <ul className="agent-task-repos">
          {selectedRepos.map(repo => (
            <li key={repo.fullName}>
              <span className="agent-repo-chip"><Icon icon={GitBranch} /><span className="agent-repo-name">{repo.fullName}</span><code className="agent-task-branch">{repo.branch || '—'}</code></span>
            </li>
          ))}
          {selectedRepos.length === 0 && <li className="agent-task-hint">No repositories recorded.</li>}
        </ul>
      </div>
      <div className="agent-task-actions">
        {refreshButton}
        <button className="button secondary" type="button" disabled={cleaning} onClick={() => { setCleanupError(''); setCleanupOpen(true); }}>
          <Icon icon={GitBranch} /> Merge / clean up
        </button>
      </div>
      {refreshNotice && <p className="agent-task-hint" role="status">{refreshNotice}</p>}
    </div>
  ) : selected ? (
    <div className="agent-task-existing">
      <div className="agent-task-field"><span>Task</span><strong>No task</strong></div>
      <div className="agent-task-field"><span>Status</span><span className={`agent-status ${selected.status}`}>{taskStatusLabel(selected.status)}</span></div>
      <p className="agent-task-hint">Free-form chats have no task or repository.</p>
      <div className="agent-task-actions">
        {refreshButton}
        <button className="button secondary" type="button" title="Starts a separate task; this chat stays free-form." aria-description="Starts a separate task; this chat stays free-form." onClick={newTask}><Icon icon={Plus} /> New task</button>
      </div>
      {refreshNotice && <p className="agent-task-hint" role="status">{refreshNotice}</p>}
    </div>
  ) : (
    <div className="agent-task-existing">
      <div className="agent-task-field"><span>Chat</span><strong>No chat selected</strong></div>
      <p className="agent-task-hint">Start a free-form chat or create a task.</p>
      <div className="agent-task-actions">
        <button className="button secondary" type="button" disabled={creatingChat || !agentHost.ok} onClick={() => void newChat()}><Icon icon={Plus} /> New chat</button>
      </div>
    </div>
  );

  return (
    <div className={`agent-workspaces${!listOpen ? ' list-collapsed' : ''}${previewOpen ? ' preview-open' : ''}${!previewOpen ? ' preview-collapsed' : ''}${previewMaximized ? ' preview-maximized' : ''}`}>
      {isMobile && listOpen && <button className="panel-backdrop" type="button" aria-label="Close chat list" onClick={() => setMobileListOpen(false)} />}
      <aside className="agent-list" aria-label="Chats" style={!isMobile ? { width: listPanel.size } : undefined}>
        {!isMobile && listOpen && <PanelResizeHandle side="right" separator={listPanel.separatorProps} />}
        <div className="agent-list-head">
          <span className="agent-list-title"><Icon icon={MessageSquare} /><span>Chats</span></span>
          {listOpen && <button ref={listToggleRef} className="icon-button" type="button" aria-label="Hide chat list" title="Hide list" onClick={() => toggleList(true)}><Icon icon={PanelLeftClose} /></button>}
        </div>
        <div className="agent-list-actions">
          <button className="button primary" type="button" disabled={creatingChat || creating || !agentHost.ok} onClick={newChat}><Icon icon={creatingChat || creating ? LoaderCircle : Plus} className={creatingChat || creating ? 'spin' : ''} /> New chat</button>
          <button className="icon-button" type="button" aria-label="Refresh chats" title="Refresh" onClick={() => void load()}><Icon icon={RefreshCw} className={loading ? 'spin' : ''} /></button>
        </div>
        {!agentHost.ok && <div className="agent-host-offline" role="alert"><Icon icon={CircleAlert} /><span>{agentHost.error || 'The agent host is unavailable.'}</span></div>}
        <div className="agent-list-items">
          {loading ? <div className="agent-list-loading"><Icon icon={LoaderCircle} className="spin" /> Loading</div>
            : visibleChats.length === 0 ? <div className="agent-list-empty">No chats yet.</div>
              : visibleChats.map(({ workspaceId, session: chat }) => {
                const workspace = workspaces.find(item => item.id === workspaceId);
                const isActive = workspaceId === selectedId && chat.id === sessionId;
                return <AgentChatRow key={`${workspaceId}:${chat.id}`} title={displayTitle(chat.title)} workspaceLabel={workspace ? contextKindLabel(workspace) : undefined} active={isActive}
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
        <header className="agent-main-head">
          {!listOpen && <button ref={listToggleRef} className="icon-button" type="button" aria-label="Show chat list" title="Show list" onClick={() => toggleList(false)}><Icon icon={PanelLeftOpen} /></button>}
          <div className="agent-main-title">
            <h2>{draft ? 'New task' : currentTitle || 'New chat'}</h2>
            {draft ? <span className="agent-status draft">New task</span> : selected && <span className={`agent-status ${selected.status}`}>{taskStatusLabel(selected.status)}</span>}
          </div>
          <div className="agent-main-actions">
            <AgentTaskSwitcher workspaces={orderedWorkspaces} selected={selected} draft={draft} loading={loading} error={error}
              newChatDisabled={creatingChat || creating || !agentHost.ok} newTaskDisabled={creatingChat || creating || !agentHost.ok}
              chooseWorkspace={chooseWorkspace} newChat={() => void newChat()} newTask={newTask} retry={() => void load()} />
            <AgentModelSelector models={models} currentKey={modelKey(selectedModel)} favorites={modelFavorites}
              loading={modelsLoading} error={modelsError} onSelect={selectModel} onToggleFavorite={toggleModelFavorite}
              onRetry={() => setModelsKey(key => key + 1)} />
            <button className="button secondary" type="button" aria-expanded={taskDrawerOpen} aria-controls="agent-task-drawer" onClick={toggleTaskDrawer}><Icon icon={GitBranch} /> Task details</button>
            <button className={`button secondary agent-developer-toggle${developer && developerTab === 'terminal' ? ' active' : ''}`} type="button" aria-pressed={developer && developerTab === 'terminal'} aria-expanded={developer && developerTab === 'terminal'} aria-controls="agent-terminal-panel" onClick={toggleDeveloper}><Icon icon={TerminalIcon} /> Developer</button>
            <button className={`button secondary agent-logs-toggle${developer && developerTab === 'logs' ? ' active' : ''}`} type="button" aria-pressed={developer && developerTab === 'logs'} aria-expanded={developer && developerTab === 'logs'} aria-controls="agent-terminal-panel" onClick={toggleLogs}><Icon icon={ScrollText} /> Logs</button>
            <button className={`button secondary agent-preview-toggle${previewOpen ? ' active' : ''}`} type="button" aria-label={previewOpen ? 'Hide preview' : 'Preview'} aria-pressed={previewOpen} aria-controls="agent-preview-panel" onClick={togglePreview}><Icon icon={previewOpen ? EyeOff : Eye} /><span className="agent-preview-toggle-label">{previewOpen ? 'Hide preview' : 'Preview'}</span></button>
          </div>
        </header>
        {taskDrawerOpen && (
          <section id="agent-task-drawer" className={`agent-task-drawer${taskMaximized ? ' maximized' : ''}`} aria-label="Task context" style={!isMobile && !taskMaximized ? { height: taskPanel.size, maxHeight: 'none' } : undefined}>
            {!isMobile && !taskMaximized && <PanelResizeHandle side="bottom" separator={taskPanel.separatorProps} />}
            <div className="agent-task-drawer-head">
              <strong>Task context</strong>
              <div className="agent-task-drawer-actions">
                <button className="icon-button" type="button" aria-label={taskMaximized ? 'Restore task details' : 'Maximize task details'} title={taskMaximized ? 'Restore' : 'Maximize'} onClick={() => setTaskMaximized(value => !value)}><Icon icon={taskMaximized ? Minimize2 : Maximize2} /></button>
                <button className="icon-button" type="button" aria-label="Close task details" onClick={() => { setTaskMaximized(false); setTaskDrawerOpen(false); }}><Icon icon={X} /></button>
              </div>
            </div>
            {taskContext}
          </section>
        )}
        {!draft && selected && sessionId && <ChatTasks key={sessionId} sessionId={sessionId} title={currentTitle || 'New chat'} workspaceId={selected.id} />}
        <div className="agent-github-anchor">{githubCard}</div>
        <div className="agent-workbench">
          <div className="agent-chat">
            {!draft && selected && !running && <div className="agent-notice">{selected.status === 'stopped' ? 'Starting task…' : 'Task is unavailable.'}</div>}
            {modelNotice && (
              <div className="agent-model-notice" role="status">
                <Icon icon={CircleAlert} />
                <p>{modelNotice}</p>
                <button className="text-button" type="button" onClick={() => setModelNotice('')}>Dismiss</button>
              </div>
            )}
            {chatError && <div className="error-banner" role="alert"><p>{chatError}</p><button className="text-button" onClick={() => { setChatError(''); setChatKey(key => key + 1); }}>Try again</button></div>}
            <div className="agent-messages" ref={messagesRef} onScroll={e => { const el = e.currentTarget; followMessages.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140; }}>
              {chatLoading && messages.length === 0 && (
                <div className="agent-chat-loading"><Icon icon={LoaderCircle} className="spin" /><span>Loading conversation</span></div>
              )}
              {!chatLoading && !chatError && messages.length === 0 && !pendingMessage && (draft || running) && (
                <div className="agent-welcome">
                  <span className="agent-welcome-icon" aria-hidden="true"><Icon icon={Bot} /></span>
                  <h2>What should we work on?</h2>
                  <p>{draft ? 'Send a message to start a task.' : sessionId ? 'Ask the agent to continue this task.' : 'Send a message to start a chat.'}</p>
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
              try { if (!await agentApi.answer(selected!.id, q.id, answers, chatDirectory)) throw new Error('Answer not accepted. Try again.'); }
              catch (cause) { if (!(cause instanceof AgentWorkspacesApiError && cause.status === 404)) throw cause; }
              setQuestions(old => old.filter(item => item.id !== q.id));
            }} />}
            <div className="agent-composer">
              <textarea ref={textareaRef} aria-label="Message the agent" placeholder="Message the agent" rows={1} value={prompt} onChange={event => editPrompt(event.target.value)} onKeyDown={onPromptKeyDown} disabled={!composerReady} />
              {streaming
                ? <button className="agent-send" type="button" aria-label="Stop" title="Stop" onClick={() => void stopAgent()}><Icon icon={Square} /></button>
                : <button className="agent-send" type="button" aria-label="Send" title="Send" disabled={!composerReady || !prompt.trim() || sending || chatLoading || questions.length > 0} onClick={() => void send()}><Icon icon={sending ? LoaderCircle : Send} className={sending ? 'spin' : ''} /></button>}
            </div>
          </div>
          <aside id="agent-preview-panel" className={`agent-preview-panel${previewOpen ? ' open' : ''}${previewMaximized ? ' maximized' : ''}`} aria-label="Preview" style={!narrow && previewOpen && !previewMaximized ? { width: previewPanel.size, flexBasis: previewPanel.size } : undefined}>
            {!narrow && previewOpen && !previewMaximized && <PanelResizeHandle side="left" separator={previewPanel.separatorProps} />}
            <div className="agent-preview-bar">
              <span className="agent-preview-label"><Icon icon={Eye} /> Preview</span>
              {selected && <span className="agent-preview-path">/preview/{selected.id}/</span>}
              <span className="agent-preview-spacer" />
              <button className="button secondary" type="button" disabled={!selected || !running} onClick={() => setPreviewKey(key => key + 1)}><Icon icon={RefreshCw} /> Reload</button>
              {previewAvailable === true && selected && <a className="button secondary" href={`/preview/${selected.id}/`} target="_blank" rel="noreferrer"><Icon icon={ExternalLink} /> Open</a>}
              <button className="icon-button" type="button" aria-label={previewMaximized ? 'Restore preview' : 'Maximize preview'} title={previewMaximized ? 'Restore' : 'Maximize'} onClick={() => setPreviewMaximized(value => !value)}><Icon icon={previewMaximized ? Minimize2 : Maximize2} /></button>
              <button className="icon-button" type="button" aria-label="Close preview" title="Close preview" onClick={closePreview}><Icon icon={X} /></button>
            </div>
            {!selected ? (
              <div className="state-panel agent-empty"><span className="state-symbol" aria-hidden="true"><Icon icon={EyeOff} /></span><h2>No preview yet</h2><p>Preview appears when the task is running.</p></div>
            ) : !running ? (
              <div className="state-panel agent-empty"><h2>Preview unavailable</h2><p>Start the task to use the preview.</p></div>
            ) : previewAvailable === null ? (
              <div className="state-panel agent-empty"><Icon icon={LoaderCircle} className="spin" /><p>Checking preview…</p></div>
            ) : previewAvailable ? (
              <iframe key={previewKey} title="Agent preview" src={`/preview/${selected.id}/`} />
            ) : (
              <div className="state-panel agent-empty">
                <span className="state-symbol" aria-hidden="true"><Icon icon={EyeOff} /></span>
                <h2>No preview server</h2>
                <p>Start a dev server in the terminal, then reload.</p>
                <button className="button secondary" type="button" onClick={() => setPreviewKey(key => key + 1)}><Icon icon={RefreshCw} /> Reload preview</button>
              </div>
            )}
          </aside>
        </div>
        {developer && (
          <section id="agent-terminal-panel" className={`agent-terminal-drawer${terminalCollapsedNow ? ' collapsed' : ''}${terminalMaximizedNow ? ' maximized' : ''}`} aria-label={developerTab === 'logs' ? 'OpenCode log' : 'Terminal'} style={!isMobile && !terminalCollapsedNow && !terminalMaximizedNow ? { height: terminalPanel.size, maxHeight: 'none' } : undefined}>
            {!isMobile && !terminalCollapsedNow && !terminalMaximizedNow && <PanelResizeHandle side="top" separator={terminalPanel.separatorProps} />}
            <div className="agent-terminal-head">
              <div className="agent-developer-tabs" role="tablist" aria-label="Developer panel">
                <button className={`agent-developer-tab${developerTab === 'terminal' ? ' active' : ''}`} type="button" role="tab" aria-selected={developerTab === 'terminal'} aria-controls="agent-terminal-body" onClick={() => { setDeveloperTab('terminal'); if (!isMobile) setTerminalCollapsed(false); }}><Icon icon={TerminalIcon} /> Terminal</button>
                <button className={`agent-developer-tab${developerTab === 'logs' ? ' active' : ''}`} type="button" role="tab" aria-selected={developerTab === 'logs'} aria-controls="agent-opencode-log" onClick={() => { setDeveloperTab('logs'); if (!isMobile) setTerminalCollapsed(false); }}><Icon icon={ScrollText} /> Logs</button>
              </div>
              <div className="agent-terminal-actions">
                {!isMobile && <button className="icon-button" type="button" aria-label={terminalCollapsedNow ? `Expand ${developerTab}` : `Collapse ${developerTab}`} title={terminalCollapsedNow ? 'Expand' : 'Collapse'} aria-expanded={!terminalCollapsedNow} aria-controls={developerTab === 'terminal' ? 'agent-terminal-body' : 'agent-opencode-log'} onClick={toggleTerminalCollapsed}><Icon icon={terminalCollapsedNow ? ChevronUp : ChevronDown} /></button>}
                {!isMobile && <button className="icon-button" type="button" aria-label={terminalMaximizedNow ? `Restore ${developerTab}` : `Maximize ${developerTab}`} title={terminalMaximizedNow ? 'Restore' : 'Maximize'} onClick={toggleTerminalMaximized}><Icon icon={terminalMaximizedNow ? Minimize2 : Maximize2} /></button>}
                <button className="icon-button" type="button" aria-label={developerTab === 'logs' ? 'Close logs' : 'Close terminal'} title="Close" onClick={closeTerminal}><Icon icon={X} /></button>
              </div>
            </div>
            {developerTab === 'terminal' ? (
              <>
                {terminalError && !terminalCollapsedNow && <div className="error-banner" role="alert"><p>{terminalError}</p><button className="text-button" onClick={() => setTerminalKey(key => key + 1)}>Reconnect</button></div>}
                {!selected || !running
                  ? (!terminalCollapsedNow && <div className="state-panel agent-empty"><h2>Terminal unavailable</h2><p>Start the task to open a terminal.</p></div>)
                  : <div id="agent-terminal-body" className="agent-terminal-body" ref={terminalRef} hidden={terminalCollapsedNow} />}
              </>
            ) : (
              <div id="agent-opencode-log" className="agent-log-body" hidden={terminalCollapsedNow}>
                <div className="agent-log-toolbar">
                  <span className="agent-log-title"><Icon icon={ScrollText} /> OpenCode log</span>
                  <span className="agent-log-hint">Read-only</span>
                  <span className="agent-log-spacer" />
                  <label className="agent-log-lines">
                    <span>Lines</span>
                    <select aria-label="Log line count" value={logLines} onChange={event => setLogLines(Number(event.target.value))} disabled={logLoading}>
                      <option value={100}>100</option>
                      <option value={200}>200</option>
                      <option value={500}>500</option>
                    </select>
                  </label>
                  <button className="button secondary" type="button" disabled={!selected || logLoading} onClick={() => setLogKey(key => key + 1)}><Icon icon={RefreshCw} className={logLoading ? 'spin' : ''} /> Refresh</button>
                </div>
                {!selected ? (
                  <div className="state-panel agent-empty"><h2>No log selected</h2><p>Select a task to view its OpenCode log.</p></div>
                ) : logError ? (
                  <div className="state-panel agent-empty" role="alert"><h2>Log unavailable</h2><p>{logError}</p><button className="button secondary" type="button" onClick={() => setLogKey(key => key + 1)}><Icon icon={RefreshCw} /> Try again</button></div>
                ) : logLoading && !log ? (
                  <div className="state-panel agent-empty"><Icon icon={LoaderCircle} className="spin" /><p>Loading log…</p></div>
                ) : log && log.lines.length > 0 ? (
                  <>
                    <pre className="agent-log-output" aria-label="OpenCode log">{log.lines.join('\n')}</pre>
                    {log.truncated && (
                      <p className="agent-log-note">
                        {log.truncatedBy === 'bytes'
                          ? `Showing the last ${log.lineCount} lines; output is capped at ${Math.round(log.maxBytes / 1024)} KB.`
                          : log.truncatedBy === 'lines'
                            ? `Showing the last ${log.lineCount} lines; output is capped at ${log.maxLines} lines.`
                            : `Showing the last ${log.lineCount} lines; output is truncated.`}
                      </p>
                    )}
                  </>
                ) : log ? (
                  <div className="state-panel agent-empty"><h2>No log lines yet</h2><p>The workspace has not written an OpenCode log.</p><button className="button secondary" type="button" onClick={() => setLogKey(key => key + 1)}><Icon icon={RefreshCw} /> Refresh</button></div>
                ) : null}
              </div>
            )}
          </section>
        )}
      </section>
      {cleanupOpen && selected && (
        <Dialog title="Clean up task" busy={cleaning} onClose={() => setCleanupOpen(false)}>
          <p>{selected.taskId} · {selected.taskSlug}</p>
          <p className="agent-confirm">Remove the task branches after a merge, or abandon them explicitly.</p>
          {cleanupError && <p className="form-error" role="alert">{cleanupError}</p>}
          <div className="agent-workspace-actions">
            <button className="button secondary" type="button" disabled={cleaning} onClick={() => setCleanupOpen(false)}>Cancel</button>
            <button className="button secondary" type="button" disabled={cleaning} onClick={() => void cleanupTask('abandon')}>Abandon</button>
            <button className="button primary" type="button" disabled={cleaning} onClick={() => void cleanupTask('merged')}>Merged</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
