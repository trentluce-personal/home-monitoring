import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Activity, FolderOpen, GitFork, KeyRound, LayoutDashboard, ListChecks, ListTodo, Palette, Plus, Search, Tag, Wrench } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { statuses, type Project, type Task, type Workspace } from '../types';
import { useAuth } from './AuthGate';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import './CommandPalette.css';

interface Command {
  id: string;
  label: string;
  hint: string;
  icon: LucideIcon;
  keywords: string;
  run: () => void;
}

export function CommandPalette({ tasks, projects, onClose, onNavigate, onOpenTask, onNewTask, onNewProject, onManageTags, jobsEnabled }: {
  tasks: Task[];
  projects: Project[];
  onClose: () => void;
  onNavigate: (workspace: Workspace) => void;
  onOpenTask: (task: Task) => void;
  onNewTask: () => void;
  onNewProject: () => void;
  onManageTags: () => void;
  jobsEnabled?: boolean;
}) {
  const { user } = useAuth();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const canAdmin = user?.role === 'owner' || user?.role === 'admin';

  const commands = useMemo<Command[]>(() => {
    const navigation: [Workspace, string, LucideIcon][] = [
      ['backlog', 'Backlog', LayoutDashboard],
      ['data-modeling', 'Data Modeling', GitFork],
      ['monitor', 'Monitoring', Activity],
      ['vault', 'Secrets', KeyRound],
    ];
    if (jobsEnabled) navigation.push(['jobs', 'Jobs', ListTodo]);
    if (canAdmin) navigation.push(['harness', 'Harness', Wrench], ['gallery', 'UI/UX Gallery', Palette]);
    const items: Command[] = navigation.map(([workspace, label, icon]) => ({
      id: `go-${workspace}`,
      label: `Go to ${label}`,
      hint: 'Go to',
      icon,
      keywords: `${label} ${workspace}`,
      run: () => onNavigate(workspace),
    }));
    if (projects.length > 0) items.push({ id: 'new-task', label: 'New task', hint: 'Action', icon: Plus, keywords: 'create add task', run: onNewTask });
    items.push(
      { id: 'new-project', label: 'New project', hint: 'Action', icon: FolderOpen, keywords: 'create add project', run: onNewProject },
      { id: 'manage-tags', label: 'Manage tags', hint: 'Action', icon: Tag, keywords: 'tags edit organize', run: onManageTags },
    );

    const value = query.trim().toLocaleLowerCase();
    if (value) {
      for (const task of tasks) {
        const project = projects.find(candidate => candidate.id === task.projectId)?.name ?? 'Project';
        const status = statuses.find(candidate => candidate.value === task.status)?.label ?? task.status;
        const haystack = `${task.title}\n${task.description}\n${task.todos.map(todo => todo.text).join('\n')}\n${project}\n${status}`.toLocaleLowerCase();
        if (!haystack.includes(value)) continue;
        items.push({
          id: `task-${task.id}`,
          label: task.title,
          hint: `${project} · ${status}`,
          icon: ListChecks,
          keywords: haystack,
          run: () => onOpenTask(task),
        });
        if (items.length >= 15) break;
      }
    }
    return value
      ? items.filter(item => `${item.label}\n${item.keywords}`.toLocaleLowerCase().includes(value))
      : items;
  }, [canAdmin, jobsEnabled, onManageTags, onNavigate, onNewProject, onNewTask, onOpenTask, projects, query, tasks]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const active = commands[activeIndex];
    if (active) document.getElementById(`command-${active.id}`)?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, commands]);

  function run(command: Command | undefined) {
    if (!command) return;
    onClose();
    command.run();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(index => Math.min(index + 1, commands.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(index => Math.max(index - 1, 0));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(Math.max(commands.length - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      run(commands[Math.min(activeIndex, commands.length - 1)]);
    }
  }

  const active = commands[activeIndex];

  return <Dialog title="Command palette" subtitle="Jump to a workspace, task, or action." onClose={onClose}>
    <div className="command-palette">
      <div className="command-search">
        <Icon icon={Search} />
        <input
          type="text"
          role="combobox"
          aria-label="Search commands"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls="command-results"
          aria-activedescendant={active ? `command-${active.id}` : undefined}
          data-dialog-initial-focus
          placeholder="Search tasks, workspaces, and actions…"
          value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      <ul className="command-list" id="command-results" role="listbox" aria-label="Commands">
        {commands.map((command, index) => <li
          key={command.id}
          id={`command-${command.id}`}
          role="option"
          aria-selected={index === activeIndex}
          className={`command-item${index === activeIndex ? ' active' : ''}`}
          onMouseEnter={() => setActiveIndex(index)}
          onMouseDown={event => event.preventDefault()}
          onClick={() => run(command)}
        >
          <Icon icon={command.icon} />
          <span className="command-label">{command.label}</span>
          <span className="command-hint">{command.hint}</span>
        </li>)}
      </ul>
      {commands.length === 0 && <p className="command-empty" role="status">No commands match “{query}”.</p>}
    </div>
  </Dialog>;
}
