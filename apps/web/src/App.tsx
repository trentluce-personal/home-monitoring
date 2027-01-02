import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ErrorInfo, type ReactNode } from 'react';
import { Activity, Bot, Check, CircleAlert, Columns3, FolderOpen, GitFork, Globe, History, KeyRound, LayoutDashboard, ListChecks, ListTodo, LoaderCircle, Menu, Palette, PanelLeftClose, PanelLeftOpen, Plus, Rocket, Search, Server, ShieldCheck, Tag as TagIcon, Wrench, X } from 'lucide-react';
import { Icon } from './components/Icon';
import { api } from './api';
import { useLive, useLiveConnection } from './live';
import { useAuth, AuthBadge } from './components/AuthGate';
import { DeleteConfirmation, ProjectForm, TaskForm } from './components/Forms';
import { TaskBoard } from './components/TaskBoard';
import { TagManager } from './components/TagCollection';
import { ProjectPicker } from './components/ProjectPicker';
import { AppearanceControls } from './components/AppearanceControls';
import { luceUrl } from './internalLinks';
import { CommandPalette } from './components/CommandPalette';
import { ConnectionStatus } from './components/ConnectionStatus';
import { ToastStack, type Toast } from './components/ToastStack';
import type { ModelNavigation } from './components/DataModeling';
import { useModelPersistence } from './components/useModelPersistence';
import { useButtonRipples } from './ripple';
import { PanelResizeHandle, usePersistentCollapse, useResizablePanel } from './components/useResizablePanel';
import { priorities, statuses, type Priority, type Project, type Status, type Tag, type Task, type Workspace } from './types';

const DataModeling = lazy(() => import('./components/DataModeling').then(module => ({ default: module.DataModeling })));
const GraphMonitor = lazy(() => import('./components/GraphMonitor').then(module => ({ default: module.GraphMonitor })));
const Models = lazy(() => import('./components/Models').then(module => ({ default: module.Models })));
const AgentWorkspaces = lazy(() => import('./components/AgentWorkspaces').then(module => ({ default: module.AgentWorkspaces })));
const SessionLedger = lazy(() => import('./components/SessionLedger').then(module => ({ default: module.SessionLedger })));
const SecretsWorkspace = lazy(() => import('./components/SecretsWorkspace').then(module => ({ default: module.SecretsWorkspace })));
const ReleasesWorkspace = lazy(() => import('./components/ReleasesWorkspace').then(module => ({ default: module.ReleasesWorkspace })));
const HostOpsWorkspace = lazy(() => import('./components/HostOpsWorkspace').then(module => ({ default: module.HostOpsWorkspace })));
const AdminWorkspace = lazy(() => import('./components/AdminWorkspace').then(module => ({ default: module.AdminWorkspace })));
const HarnessWorkspace = lazy(() => import('./components/HarnessWorkspace').then(module => ({ default: module.HarnessWorkspace })));
const JobsWorkspace = lazy(() => import('./components/JobsWorkspace').then(module => ({ default: module.JobsWorkspace })));
const UiUxGallery = lazy(() => import('./components/UiUxGallery').then(module => ({ default: module.UiUxGallery })));

type Editor = { kind: 'project'; project?: Project } | { kind: 'task'; task: Task; initialStatus?: never } | { kind: 'task'; task?: never; initialStatus: Status } | null;
type Deletion = { kind: 'project'; project: Project } | { kind: 'task'; task: Task } | { kind: 'tag'; tag: Tag; usage: number } | null;

export function App() {
  useButtonRipples();
  const { user } = useAuth();
  const [projects, setProjects] = useState<Project[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [countAnnouncement, setCountAnnouncement] = useState('');
  const toastId = useRef(0);
  const [workspace, setWorkspace] = useState<Workspace>('backlog');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 600px)').matches);
  const [navigationCollapsed, setNavigationCollapsed] = usePersistentCollapse('navigation', false);
  const navPanel = useResizablePanel({
    id: 'navigation',
    label: 'navigation',
    defaultSize: window.innerWidth <= 850 ? 204 : window.innerWidth <= 1150 ? 232 : 272,
    minSize: 180,
    maxSize: 420,
    side: 'left',
    enabled: !isMobile && !navigationCollapsed,
  });
  const commandShortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K';
  const [modelingVisited, setModelingVisited] = useState(false);
  const [agentsVisited, setAgentsVisited] = useState(false);
  const [sessionsVisited, setSessionsVisited] = useState(false);
  const [vaultVisited, setVaultVisited] = useState(false);
  const [releasesVisited, setReleasesVisited] = useState(false);
  const [hostopsVisited, setHostopsVisited] = useState(false);
  const [monitorVisited, setMonitorVisited] = useState(false);
  const [adminVisited, setAdminVisited] = useState(false);
  const [harnessVisited, setHarnessVisited] = useState(false);
  const [galleryVisited, setGalleryVisited] = useState(false);
  const [jobsVisited, setJobsVisited] = useState(false);
  const [jobsEnabled, setJobsEnabled] = useState(false);
  const canRunJobs = user?.role === 'owner' || user?.role === 'admin';
  useEffect(() => {
    if (!canRunJobs) { setJobsEnabled(false); return; }
    api.status().then(status => setJobsEnabled(status.centralJobs === true)).catch(() => {});
  }, [canRunJobs]);
  const modelPersistence = useModelPersistence();
  const backlogLive = useLive('backlog');
  const modelsLive = useLive('models');
  const liveConnection = useLiveConnection();
  const modelNavigation = useRef<ModelNavigation | null>(null);
  const [modelsRefresh, setModelsRefresh] = useState(0);
  const [modelsOpen, setModelsOpen] = useState(true);
  const modelsTrigger = useRef<HTMLButtonElement>(null);
  const [modelDialog, setModelDialog] = useState<'node' | 'relationship' | null>(null);
  const [projectId, setProjectId] = useState('all');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<Status | 'all'>('all');
  const [priority, setPriority] = useState<Priority | 'all'>('all');
  const [tagFilter, setTagFilter] = useState<string | 'all'>('all');
  const [sort, setSort] = useState<'default' | 'due' | 'priority' | 'title' | 'created'>('default');
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const [editor, setEditor] = useState<Editor>(null);
  const [deletion, setDeletion] = useState<Deletion>(null);
  const [pendingIds, setPendingIds] = useState(new Set<string>());
  const moving = useRef(new Set<string>());
  const moveFocus = useRef<{ id: string; source: HTMLElement } | null>(null);
  const dismissToast = useCallback((id: string) => setToasts(current => current.filter(toast => toast.id !== id)), []);
  function pushToast(message: string, options: Omit<Toast, 'id' | 'message'> = {}) {
    const id = `toast-${++toastId.current}`;
    setToasts(current => [...current.slice(-3), { id, message, ...options }]);
  }
  useLayoutEffect(() => {
    const restore = moveFocus.current;
    moveFocus.current = null;
    if (!restore) return;
    // Only repair focus lost by this commit; never override navigation while saving.
    if (document.activeElement !== restore.source
      && (restore.source.isConnected || document.activeElement !== document.body)) return;
    (document.getElementById(restore.id) ?? document.getElementById('status-filter'))?.focus();
  }, [tasks]);
  const load = useCallback(async () => {
    setLoading(true); setLoadError('');
    try {
      const [projectData, tagData, taskData] = await Promise.all([api.projects(), api.tags(), api.tasks()]);
      setProjects(projectData.projects); setTags(tagData.tags); setTasks(taskData.tasks);
    } catch (error) { setLoadError(error instanceof Error ? error.message : 'Could not load your workspace. Please try again.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const refresh = useCallback(async () => {
    try {
      const [projectData, tagData, taskData] = await Promise.all([api.projects(), api.tags(), api.tasks()]);
      setProjects(projectData.projects); setTags(tagData.tags); setTasks(taskData.tasks);
      setLoadError('');
    } catch { /* Keep the current view; ConnectionStatus reports outages. */ }
  }, []);
  useEffect(() => {
    if (backlogLive === 0 || loading || pendingIds.size || moving.current.size) return;
    const timer = window.setTimeout(() => void refresh(), 200);
    return () => window.clearTimeout(timer);
  }, [backlogLive, refresh, loading, pendingIds.size]);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 600px)');
    const onChange = () => setIsMobile(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  useEffect(() => { setMobileNavOpen(false); }, [workspace]);
  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setMobileNavOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileNavOpen]);
  useEffect(() => {
    if (!mobileNavOpen) return;
    const body = document.body.style.overflow;
    const root = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = body;
      document.documentElement.style.overflow = root;
    };
  }, [mobileNavOpen]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      if (editor || deletion || tagManagerOpen || modelDialog) return;
      event.preventDefault();
      setPaletteOpen(open => !open);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [deletion, editor, modelDialog, tagManagerOpen]);

  const workspaceLabels: Record<Workspace, string> = {
    backlog: 'Backlog',
    'data-modeling': 'Data Modeling',
    monitor: 'Monitoring',
    agents: 'Agents',
    sessions: 'Sessions',
    vault: 'Secrets',
    harness: 'Harness',
    releases: 'Releases',
    hostops: 'Host Ops',
    admin: 'Admin',
    gallery: 'UI/UX Gallery',
    jobs: 'Jobs',
  };
  const selectedProject = projects.find(project => project.id === projectId);
  const filtered = Boolean(search.trim()) || status !== 'all' || priority !== 'all' || tagFilter !== 'all';
  const visibleTasks = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    const result = tasks.filter(task => (projectId === 'all' || task.projectId === projectId)
      && (status === 'all' || task.status === status) && (priority === 'all' || task.priority === priority)
      && (tagFilter === 'all' || task.tagIds.includes(tagFilter))
      && (!query || `${task.title}\n${task.description}\n${task.todos.map(todo => todo.text).join('\n')}\n${projects.find(project => project.id === task.projectId)?.name ?? ''}\n${tags.filter(tag => task.tagIds.includes(tag.id)).map(tag => tag.name).join('\n')}`.toLocaleLowerCase().includes(query)));
    if (sort === 'default') return result;
    const rank: Record<Priority, number> = { high: 0, medium: 1, low: 2 };
    return [...result].sort((a, b) => {
      if (sort === 'due') {
        if (!a.dueDate && !b.dueDate) return 0;
        if (!a.dueDate) return 1;
        if (!b.dueDate) return -1;
        return `${a.dueDate}T${a.dueTime ?? '00:00'}`.localeCompare(`${b.dueDate}T${b.dueTime ?? '00:00'}`);
      }
      if (sort === 'priority') return rank[a.priority] - rank[b.priority] || a.title.localeCompare(b.title);
      if (sort === 'title') return a.title.localeCompare(b.title);
      return b.createdAt.localeCompare(a.createdAt);
    });
  }, [tasks, projects, tags, projectId, status, priority, tagFilter, search, sort]);
  const scopedTasks = tasks.filter(task => projectId === 'all' || task.projectId === projectId);
  const complete = scopedTasks.filter(task => task.status === 'done').length;
  const openCount = scopedTasks.length - complete;
  const completion = scopedTasks.length ? Math.round((complete / scopedTasks.length) * 100) : 0;
  useEffect(() => {
    if (loading || loadError || workspace !== 'backlog') { setCountAnnouncement(''); return; }
    const timeout = window.setTimeout(() => {
      setCountAnnouncement(filtered && visibleTasks.length === 0
        ? 'No tasks match these filters.'
        : `${visibleTasks.length} ${visibleTasks.length === 1 ? 'task' : 'tasks'} ${filtered ? 'matching filters' : 'in view'}`);
    }, 500);
    return () => window.clearTimeout(timeout);
  }, [visibleTasks.length, filtered, loading, loadError, workspace]);
  function clearFilters() { setSearch(''); setStatus('all'); setPriority('all'); setTagFilter('all'); }
  const navBusy = Boolean(editor || deletion || modelDialog || tagManagerOpen) || modelPersistence.saving || modelPersistence.creating || modelPersistence.deleting || modelPersistence.phase === 'loading';
  function navigateWorkspace(next: Workspace) {
    if (!editor && !deletion && !modelDialog && !tagManagerOpen && (modelNavigation.current?.canNavigate() ?? true)) {
      if (next === 'data-modeling') setModelingVisited(true);
      if (next === 'gallery') setGalleryVisited(true);
      setWorkspace(next);
    }
  }
  async function openModel(id: string) {
    if (await modelNavigation.current?.openFromBrowser(id)) { setModelingVisited(true); setWorkspace('data-modeling'); }
  }
  function newModel() {
    if (modelNavigation.current?.newFromBrowser()) { setModelingVisited(true); setWorkspace('data-modeling'); }
  }
  function openEditor(value: Editor) { setActionError(''); setEditor(value); }
  function savedProject(project: Project) {
    const exists = projects.some(item => item.id === project.id);
    setProjects(current => exists ? current.map(item => item.id === project.id ? project : item) : [...current, project]);
    if (!exists) setProjectId(project.id);
    setEditor(null);
    pushToast(exists ? 'Project updated.' : 'Project created. You’re ready to add a task.', { tone: 'success' });
  }
  function savedTask(task: Task) {
    const exists = tasks.some(item => item.id === task.id);
    setTasks(current => exists ? current.map(item => item.id === task.id ? task : item) : [task, ...current]);
    setEditor(null);
    pushToast(exists ? 'Task updated.' : 'Task created.', { tone: 'success' });
  }
  function savedTag(tag: Tag) {
    const exists = tags.some(item => item.id === tag.id);
    setTags(current => (exists ? current.map(item => item.id === tag.id ? tag : item) : [...current, tag])
      .sort((a, b) => a.name.localeCompare(b.name)));
    pushToast(exists ? 'Tag updated.' : 'Tag created.', { tone: 'success' });
  }
  async function moveTask(task: Task, nextStatus: Status) {
    if (moving.current.has(task.id)) return;
    const previous = task;
    const nextLabel = statuses.find(item => item.value === nextStatus)?.label.toLowerCase() ?? nextStatus;
    const previousLabel = statuses.find(item => item.value === previous.status)?.label.toLowerCase() ?? previous.status;
    const source = document.activeElement;
    if (source instanceof HTMLElement && (source.id === `status-${task.id}` || source.id === `task-disclosure-${task.id}`)) {
      moveFocus.current = { id: source.id, source };
    }
    moving.current.add(task.id);
    setPendingIds(new Set(moving.current));
    setActionError('');
    setTasks(current => current.map(item => item.id === task.id ? { ...item, status: nextStatus } : item));
    try {
      const result = await api.moveTask(task.id, nextStatus);
      setTasks(current => current.map(item => item.id === task.id ? result.task : item));
      pushToast(`Task moved to ${nextLabel}.`, {
        tone: 'success',
        actionLabel: 'Undo',
        duration: 8000,
        onAction: async () => {
          try {
            const restored = await api.moveTask(task.id, previous.status);
            setTasks(current => current.map(item => item.id === task.id ? restored.task : item));
            pushToast(`Task moved back to ${previousLabel}.`, { tone: 'success' });
          } catch (error) {
            pushToast(error instanceof Error ? `Could not undo the move. ${error.message}` : 'Could not undo the move.', { tone: 'error' });
          }
        },
      });
    } catch (error) {
      setTasks(current => current.map(item => item.id === task.id ? previous : item));
      setActionError(error instanceof Error ? `Could not move this task. ${error.message}` : 'Could not move this task. Please try again.');
    } finally {
      moving.current.delete(task.id);
      setPendingIds(new Set(moving.current));
    }
  }
  async function toggleTodo(task: Task, todoId: string) {
    if (moving.current.has(task.id)) return;
    const previousTodos = task.todos;
    const todos = previousTodos.map(todo => todo.id === todoId ? { ...todo, done: !todo.done } : todo);
    moving.current.add(task.id);
    setPendingIds(new Set(moving.current));
    setActionError('');
    setTasks(current => current.map(item => item.id === task.id ? { ...item, todos } : item));
    try {
      const result = await api.updateTask(task.id, { todos });
      setTasks(current => current.map(item => item.id === task.id ? result.task : item));
    } catch (error) {
      setTasks(current => current.map(item => item.id === task.id ? { ...item, todos: previousTodos } : item));
      setActionError(error instanceof Error ? `Could not update this to-do. ${error.message}` : 'Could not update this to-do. Please try again.');
    } finally {
      moving.current.delete(task.id);
      setPendingIds(new Set(moving.current));
    }
  }
  async function confirmDelete() {
    if (!deletion) return;
    if (deletion.kind === 'project') {
      const id = deletion.project.id;
      await api.deleteProject(id);
      setProjects(current => current.filter(project => project.id !== id));
      setTasks(current => current.filter(task => task.projectId !== id));
      if (projectId === id) setProjectId('all');
      pushToast('Project and its tasks deleted.', { tone: 'success' });
    } else if (deletion.kind === 'tag') {
      const id = deletion.tag.id;
      await api.deleteTag(id);
      setTags(current => current.filter(tag => tag.id !== id));
      setTasks(current => current.map(task => task.tagIds.includes(id) ? { ...task, tagIds: task.tagIds.filter(tagId => tagId !== id) } : task));
      if (tagFilter === id) setTagFilter('all');
      pushToast('Tag deleted.', { tone: 'success' });
    } else {
      const deleted = deletion.task;
      await api.deleteTask(deleted.id);
      setTasks(current => current.filter(task => task.id !== deleted.id));
      pushToast('Task deleted.', {
        tone: 'success',
        actionLabel: 'Undo',
        duration: 8000,
        onAction: async () => {
          const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...input } = deleted;
          try {
            const { task } = await api.saveTask(input);
            setTasks(current => [task, ...current]);
            pushToast('Task restored.', { tone: 'success' });
          } catch (error) {
            pushToast(error instanceof Error ? `Could not restore the task. ${error.message}` : 'Could not restore the task.', { tone: 'error' });
          }
        },
      });
    }
    setDeletion(null); setEditor(null);
  }
  return <>
    <a href="#main" className="skip-link">Skip to workspace</a>
    <div className={`app-shell${workspace !== 'backlog' ? ' app-shell-modeling' : ''}${navigationCollapsed && !isMobile ? ' navigation-collapsed' : ''}${mobileNavOpen ? ' mobile-nav-open' : ''}`} style={{ '--nav-width': `${navPanel.size}px` } as CSSProperties}>
      <header className="mobile-bar">
        <button className="icon-button mobile-menu-button" type="button" aria-label="Open navigation" aria-expanded={mobileNavOpen} aria-controls="workspace-navigation" onClick={() => setMobileNavOpen(true)}><Icon icon={Menu} /></button>
        <span className="mobile-bar-brand"><img src="/forge-logo.svg" alt="" /><span><span>The</span> Forge</span></span>
        <span className="mobile-bar-workspace">{workspaceLabels[workspace]}</span>
      </header>
      <aside id="workspace-navigation" className="sidebar" aria-label="Workspace navigation">
        <button className="icon-button mobile-nav-close" type="button" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)}><Icon icon={X} /></button>
        {!isMobile && !navigationCollapsed && <PanelResizeHandle side="right" separator={navPanel.separatorProps} />}
        <div className="sidebar-head">
          <div className="brand"><img className="brand-mark" src="/forge-logo.svg" alt="" /><div className="brand-wordmark"><span>The</span> Forge</div></div>
          <button className="command-trigger" type="button" onClick={() => setPaletteOpen(true)} aria-label="Open command palette" aria-keyshortcuts="Meta+K Control+K"><Icon icon={Search} /><span>Search</span><kbd>{commandShortcut}</kbd></button>
        </div>
        <div className="sidebar-body">
          <nav className="project-nav" aria-label="General navigation">
            <div className="sidebar-section-heading"><span>Workspace</span></div>
            <ul className="workspace-nav-list">
              <li><button className={`nav-item ${workspace === 'backlog' ? 'active' : ''}`} aria-label="Backlog" title="Backlog" aria-current={workspace === 'backlog' ? 'true' : undefined} disabled={navBusy} onClick={() => navigateWorkspace('backlog')}><Icon icon={LayoutDashboard} /><span>Backlog</span><span className="nav-count">{tasks.length}</span></button></li>
            </ul>
            <div className="sidebar-section-heading"><span>Graph</span></div>
            <ul className="workspace-nav-list">
              <li><button className={`nav-item ${workspace === 'data-modeling' ? 'active' : ''}`} aria-label="Data Modeling" title="Data Modeling" aria-current={workspace === 'data-modeling' ? 'true' : undefined} disabled={navBusy} onClick={() => navigateWorkspace('data-modeling')}><Icon icon={GitFork} /><span>Data Modeling</span></button></li>
              <li><button className={`nav-item ${workspace === 'monitor' ? 'active' : ''}`} aria-label="Monitoring" title="Monitoring" aria-current={workspace === 'monitor' ? 'true' : undefined} disabled={navBusy} onClick={() => { setMonitorVisited(true); navigateWorkspace('monitor'); }}><Icon icon={Activity} /><span>Monitoring</span></button></li>
            </ul>
            <div className="sidebar-section-heading"><span>Tools</span></div>
            <ul className="workspace-nav-list">
              <li><button className={`nav-item ${workspace === 'agents' ? 'active' : ''}`} aria-label="Agents" title="Agents" aria-current={workspace === 'agents' ? 'true' : undefined} disabled={navBusy} onClick={() => { setAgentsVisited(true); navigateWorkspace('agents'); }}><Icon icon={Bot} /><span>Agents</span></button></li>
              {jobsEnabled && <li><button className={`nav-item ${workspace === 'jobs' ? 'active' : ''}`} aria-label="Jobs" title="Jobs" aria-current={workspace === 'jobs' ? 'true' : undefined} disabled={navBusy} onClick={() => { setJobsVisited(true); navigateWorkspace('jobs'); }}><Icon icon={ListTodo} /><span>Jobs</span></button></li>}
              <li><button className={`nav-item ${workspace === 'sessions' ? 'active' : ''}`} aria-label="Sessions" title="Sessions" aria-current={workspace === 'sessions' ? 'true' : undefined} disabled={navBusy} onClick={() => { setSessionsVisited(true); navigateWorkspace('sessions'); }}><Icon icon={History} /><span>Sessions</span></button></li>
              <li><button className={`nav-item ${workspace === 'vault' ? 'active' : ''}`} aria-label="Secrets" title="Secrets" aria-current={workspace === 'vault' ? 'true' : undefined} disabled={navBusy} onClick={() => { setVaultVisited(true); navigateWorkspace('vault'); }}><Icon icon={KeyRound} /><span>Secrets</span></button></li>
              {(user?.role === 'owner' || user?.role === 'admin') && <li><button className={`nav-item ${workspace === 'harness' ? 'active' : ''}`} aria-label="Harness" title="Harness" aria-current={workspace === 'harness' ? 'true' : undefined} disabled={navBusy} onClick={() => { setHarnessVisited(true); navigateWorkspace('harness'); }}><Icon icon={Wrench} /><span>Harness</span></button></li>}
              {(user?.role === 'owner' || user?.role === 'admin') && <li><button className={`nav-item ${workspace === 'releases' ? 'active' : ''}`} aria-label="Releases" title="Releases" aria-current={workspace === 'releases' ? 'true' : undefined} disabled={navBusy} onClick={() => { setReleasesVisited(true); navigateWorkspace('releases'); }}><Icon icon={Rocket} /><span>Releases</span></button></li>}
              {(user?.role === 'owner' || user?.role === 'admin') && <li><button className={`nav-item ${workspace === 'hostops' ? 'active' : ''}`} aria-label="Host Ops" title="Host Ops" aria-current={workspace === 'hostops' ? 'true' : undefined} disabled={navBusy} onClick={() => { setHostopsVisited(true); navigateWorkspace('hostops'); }}><Icon icon={Server} /><span>Host Ops</span></button></li>}
              {(user?.role === 'owner' || user?.role === 'admin') && <li><button className={`nav-item ${workspace === 'gallery' ? 'active' : ''}`} aria-label="UI/UX Gallery" title="UI/UX Gallery" aria-current={workspace === 'gallery' ? 'true' : undefined} disabled={navBusy} onClick={() => { setGalleryVisited(true); navigateWorkspace('gallery'); }}><Icon icon={Palette} /><span>UI/UX Gallery</span></button></li>}
              {(user?.role === 'owner' || user?.role === 'admin') && <li><button className={`nav-item ${workspace === 'admin' ? 'active' : ''}`} aria-label="Admin" title="Admin" aria-current={workspace === 'admin' ? 'true' : undefined} disabled={navBusy} onClick={() => { setAdminVisited(true); navigateWorkspace('admin'); }}><Icon icon={ShieldCheck} /><span>Admin</span></button></li>}
            </ul>
          </nav>
        </div>
        <div className="sidebar-footer">
          <AuthBadge />
          <ConnectionStatus />
          <a className="sidebar-link" href={luceUrl()} target="_blank" rel="noreferrer"><Icon icon={Globe} /><span>Public site</span></a>
          <AppearanceControls />
          <button className="icon-button navigation-toggle" aria-label={navigationCollapsed ? 'Expand navigation' : 'Collapse navigation'} title={navigationCollapsed ? 'Expand navigation' : 'Collapse navigation'} aria-expanded={!navigationCollapsed} aria-controls="workspace-navigation" disabled={navBusy} onClick={() => { if (modelNavigation.current?.canNavigate() ?? true) setNavigationCollapsed(value => !value); }}><Icon icon={navigationCollapsed ? PanelLeftOpen : PanelLeftClose} /></button>
        </div>
      </aside>
      {mobileNavOpen && <button className="mobile-nav-backdrop" type="button" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)} />}
      <main id="main" tabIndex={-1} className={`workspace${workspace !== 'backlog' ? ' workspace-modeling' : ''}`}>
        <div hidden={workspace !== 'backlog'} className="backlog-workspace">
        <header className="workspace-header">
          <div className="backlog-heading">
            <p className="eyebrow">A LITTLE CLARITY, EVERY DAY</p>
            <div className="backlog-title">
              <h1 id="workspace-title" tabIndex={-1}>Backlog</h1>
              <ProjectPicker projects={projects} selectedProject={selectedProject} disabled={loading || Boolean(loadError)} onSelect={setProjectId} onNew={() => openEditor({ kind: 'project' })} />
            </div>
          </div>
          <div className="workspace-actions">
            <button className="button secondary" type="button" disabled={loading || Boolean(loadError)} onClick={() => openEditor({ kind: 'project' })}><Icon icon={Plus} /> New project</button>
            <button className="button primary" type="button" disabled={loading || Boolean(loadError)} onClick={() => openEditor({ kind: 'task', initialStatus: 'backlog' })}><Icon icon={Plus} /> New task</button>
          </div>
        </header>
        <div className="workspace-summary">
          <div className="summary-stat"><span className="summary-icon"><Icon icon={ListChecks} /></span><span className="summary-value">{openCount}</span><span className="summary-label">Open</span></div>
          <div className="summary-stat"><span className="summary-icon"><Icon icon={Check} /></span><span className="summary-value">{complete}</span><span className="summary-label">Done</span></div>
          <div className="summary-progress"><div className="progress-track" role="progressbar" aria-label="Tasks completed" aria-valuenow={complete} aria-valuemin={0} aria-valuemax={scopedTasks.length || 1}><span style={{ width: `${completion}%` }} /></div><strong>{completion}%</strong></div>
          <span className={`live-pill is-${liveConnection}`} role="status" title={liveConnection === 'live' ? 'Live updates connected' : liveConnection === 'offline' ? 'Live updates reconnecting' : 'Connecting live updates'}><span className="live-dot" aria-hidden="true" />{liveConnection === 'live' ? 'Live' : liveConnection === 'offline' ? 'Reconnecting' : 'Connecting'}</span>
        </div>
        <section className="toolbar" aria-label="Search and filter tasks">
          <div className="search-field"><Icon icon={Search} /><label htmlFor="search" className="sr-only">Search tasks, descriptions, and tags</label><input id="search" type="search" placeholder="Search your tasks…" value={search} onChange={event => setSearch(event.target.value)} />{search && <button type="button" className="icon-button search-clear" aria-label="Clear search" onClick={() => setSearch('')}><Icon icon={X} /></button>}</div>
          <div className="filter-field"><label htmlFor="status-filter">Status</label><select id="status-filter" value={status} onChange={event => setStatus(event.target.value as Status | 'all')}><option value="all">All statuses</option>{statuses.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></div>
          <div className="filter-field"><label htmlFor="priority-filter">Priority</label><select id="priority-filter" value={priority} onChange={event => setPriority(event.target.value as Priority | 'all')}><option value="all">All priorities</option>{priorities.map(item => <option key={item} value={item}>{item[0].toUpperCase() + item.slice(1)}</option>)}</select></div>
          <div className="filter-field"><label htmlFor="tag-filter">Tag</label><select id="tag-filter" value={tagFilter} onChange={event => setTagFilter(event.target.value)}><option value="all">All tags</option>{tags.map(tag => <option key={tag.id} value={tag.id}>{tag.name}</option>)}</select></div>
          <div className="filter-field"><label htmlFor="sort-filter">Sort</label><select id="sort-filter" value={sort} onChange={event => setSort(event.target.value as typeof sort)}><option value="default">Default</option><option value="due">Due date</option><option value="priority">Priority</option><option value="title">Title</option><option value="created">Newest</option></select></div>
        </section>
        {selectedProject && <div className="project-actions" role="group" aria-label="Project management">
          <button className="text-button" aria-label={`Edit project: ${selectedProject.name}`} disabled={loading || Boolean(loadError)} onClick={() => openEditor({ kind: 'project', project: selectedProject })}>Edit selected project</button>
        </div>}
        <div className="board-meta"><span>{loading ? 'Your workspace' : `${visibleTasks.length} ${visibleTasks.length === 1 ? 'task' : 'tasks'}${filtered ? ' matching filters' : ' in view'}`}</span>{filtered && <button className="text-button" onClick={clearFilters}>Clear filters</button>}<button className="text-button tag-manage" disabled={loading || Boolean(loadError)} onClick={() => setTagManagerOpen(true)}><Icon icon={TagIcon} /> Manage tags</button><span className="view-label"><Icon icon={Columns3} /> Board view</span></div>
        <div className="sr-only" role="status">{countAnnouncement}</div>
        {actionError && <div className="error-banner" role="alert"><p>{actionError} Your task hasn’t changed.</p><button className="text-button" onClick={() => setActionError('')}>Dismiss</button></div>}
        {loading ? <><span className="sr-only" role="status">Opening your workspace</span><BoardSkeleton /></>
          : loadError ? <div className="state-panel error-state" role="alert"><span className="state-symbol" aria-hidden="true"><Icon icon={CircleAlert} /></span><h2>Let’s reconnect</h2><p>{loadError}</p><button className="button primary" onClick={() => void load()}>Try again</button></div>
          : projects.length === 0 ? <div className="state-panel welcome"><span className="welcome-art" aria-hidden="true"><Icon icon={FolderOpen} /><span><Icon icon={Plus} /></span></span><p className="eyebrow">A FRESH START</p><h2>Good things start with an idea.</h2><p>Give it a home. Create a project, add your first task,<br className="desktop-break" /> and take it one small step at a time.</p><button className="button primary" onClick={() => openEditor({ kind: 'project' })}><Icon icon={Plus} /> Create your first project</button></div>
          : <><TaskBoard tasks={visibleTasks} allTasks={tasks} projects={projects} tags={tags} pendingIds={pendingIds} onAdd={initialStatus => openEditor({ kind: 'task', initialStatus })} onEdit={task => openEditor({ kind: 'task', task })} onMove={(task, status) => void moveTask(task, status)} onToggleTodo={(task, todoId) => void toggleTodo(task, todoId)} filtered={filtered} />{filtered && visibleTasks.length === 0 && <div className="board-nudge"><p>No tasks match these filters.</p><button className="text-button" onClick={clearFilters}>Clear filters</button></div>}</>}
        <footer className="workspace-footer">A quieter place to get things done.<span>No rush. Just your next step.</span></footer>
        </div>
        {sessionsVisited && <div className="session-ledger-shell" hidden={workspace !== 'sessions'}>
          <WorkspaceErrorBoundary name="Sessions">
            <Suspense fallback={<WorkspaceLoading label="Opening sessions" />}><SessionLedger /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {agentsVisited && <div className="agent-workspaces-shell" hidden={workspace !== 'agents'}>
          <WorkspaceErrorBoundary name="Agents">
            <Suspense fallback={<WorkspaceLoading label="Opening agents" />}><AgentWorkspaces /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {jobsVisited && <div className="jobs-workspace-shell" hidden={workspace !== 'jobs'}>
          <WorkspaceErrorBoundary name="Jobs">
            <Suspense fallback={<WorkspaceLoading label="Opening jobs" />}><JobsWorkspace active={workspace === 'jobs'} /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {vaultVisited && <div className="vault-workspace-shell" hidden={workspace !== 'vault'}>
          <WorkspaceErrorBoundary name="Secrets">
            <Suspense fallback={<WorkspaceLoading label="Opening secrets" />}><SecretsWorkspace /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {harnessVisited && <div className="harness-workspace-shell" hidden={workspace !== 'harness'}>
          <WorkspaceErrorBoundary name="Harness">
            <Suspense fallback={<WorkspaceLoading label="Opening harness" />}><HarnessWorkspace /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {releasesVisited && <div className="releases-workspace-shell" hidden={workspace !== 'releases'}>
          <WorkspaceErrorBoundary name="Releases">
            <Suspense fallback={<WorkspaceLoading label="Opening releases" />}><ReleasesWorkspace active={workspace === 'releases'} /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {hostopsVisited && <div className="hostops-workspace-shell" hidden={workspace !== 'hostops'}>
          <WorkspaceErrorBoundary name="Host Ops">
            <Suspense fallback={<WorkspaceLoading label="Opening host ops" />}><HostOpsWorkspace active={workspace === 'hostops'} /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {galleryVisited && <div className="ui-ux-gallery-shell" hidden={workspace !== 'gallery'}>
          <WorkspaceErrorBoundary name="UI/UX Gallery">
            <Suspense fallback={<WorkspaceLoading label="Opening UI/UX Gallery" />}><UiUxGallery /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {adminVisited && <div className="admin-workspace-shell" hidden={workspace !== 'admin'}>
          <WorkspaceErrorBoundary name="Admin">
            <Suspense fallback={<WorkspaceLoading label="Opening admin" />}><AdminWorkspace /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {monitorVisited && <div className="graph-monitor-workspace-shell" hidden={workspace !== 'monitor'}>
          <WorkspaceErrorBoundary name="Graph monitoring">
            <Suspense fallback={<WorkspaceLoading label="Opening graph monitoring" />}><GraphMonitor active={workspace === 'monitor'} /></Suspense>
          </WorkspaceErrorBoundary>
        </div>}
        {modelingVisited && <div className="modeling-workspace" hidden={workspace !== 'data-modeling'}>
          <WorkspaceErrorBoundary name="Data Modeling">
            <Suspense fallback={<WorkspaceLoading label="Opening Data Modeling" />}>
              <DataModeling active={workspace === 'data-modeling'} browserOpen={modelsOpen} browseButton={modelsTrigger} onBrowse={() => setModelsOpen(value => !value)} dialog={modelDialog} setDialog={setModelDialog} persistence={modelPersistence} navigation={modelNavigation} onSaved={() => setModelsRefresh(value => value + 1)}>
                <Suspense fallback={null}>
                  <Models active={modelsOpen && workspace === 'data-modeling'} refresh={modelsRefresh + modelsLive} currentId={modelPersistence.id} busy={modelPersistence.saving || modelPersistence.creating || modelPersistence.deleting || modelPersistence.phase === 'loading'} deleting={modelPersistence.deleting} openError={modelPersistence.failedLoadId ? modelPersistence.error : ''} onOpen={id => void openModel(id)} onNew={newModel} onDelete={model => modelNavigation.current?.deleteFromBrowser(model) ?? Promise.resolve(false)} />
                </Suspense>
              </DataModeling>
            </Suspense>
          </WorkspaceErrorBoundary>
        </div>}
      </main>
    </div>
    <ToastStack toasts={toasts} onDismiss={dismissToast} />
    {editor?.kind === 'project' && <ProjectForm project={editor.project} onClose={() => setEditor(null)} onSave={savedProject} onDelete={() => editor.project && setDeletion({ kind: 'project', project: editor.project })} />}
    {editor?.kind === 'task' && <TaskForm task={editor.task} projects={projects} tags={tags} tasks={tasks} initialProjectId={selectedProject?.id ?? projects[0]?.id ?? ''} initialStatus={editor.initialStatus} onClose={() => setEditor(null)} onSave={savedTask} onTagSaved={savedTag} onDelete={() => editor.task && setDeletion({ kind: 'task', task: editor.task })} />}
    {tagManagerOpen && <TagManager tags={tags} onClose={() => setTagManagerOpen(false)} onSaved={savedTag} onDelete={tag => setDeletion({ kind: 'tag', tag, usage: tasks.filter(task => task.tagIds.includes(tag.id)).length })} />}
    {deletion && <DeleteConfirmation kind={deletion.kind} name={deletion.kind === 'project' ? deletion.project.name : deletion.kind === 'tag' ? deletion.tag.name : deletion.task.title} taskCount={deletion.kind === 'project' ? tasks.filter(task => task.projectId === deletion.project.id).length : deletion.kind === 'tag' ? deletion.usage : undefined} onClose={() => setDeletion(null)} onConfirm={confirmDelete} />}
    {paletteOpen && <CommandPalette jobsEnabled={jobsEnabled} tasks={tasks} projects={projects} onClose={() => setPaletteOpen(false)} onNavigate={next => { setPaletteOpen(false); navigateWorkspace(next); }} onOpenTask={task => { setPaletteOpen(false); openEditor({ kind: 'task', task }); }} onNewTask={() => { setPaletteOpen(false); openEditor({ kind: 'task', initialStatus: 'backlog' }); }} onNewProject={() => { setPaletteOpen(false); openEditor({ kind: 'project' }); }} onManageTags={() => { setPaletteOpen(false); setTagManagerOpen(true); }} />}
  </>;
}

function BoardSkeleton() {
  return <div className="skeleton-board" aria-hidden="true">
    {statuses.map(status => <div className="skeleton-column" key={status.value}>
      <div className="skeleton-heading skeleton-shimmer" />
      <div className="skeleton-card skeleton-shimmer" />
      <div className="skeleton-card skeleton-shimmer" />
    </div>)}
  </div>;
}

function WorkspaceLoading({ label }: { label: string }) {
  return <div className="workspace-loading" role="status"><Icon icon={LoaderCircle} className="workspace-loading-spin" /><span>{label}</span></div>;
}

class WorkspaceErrorBoundary extends Component<{ name: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`Workspace "${this.props.name}" failed:`, error, info);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="workspace-loading error" role="alert">
      <Icon icon={CircleAlert} />
      <span>This workspace hit an unexpected error.</span>
      <button className="button secondary" type="button" onClick={() => this.setState({ failed: false })}>Try again</button>
    </div>;
  }
}
