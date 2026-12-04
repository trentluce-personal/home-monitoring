import { useEffect, useState, type CSSProperties, type DragEvent } from 'react';
import { statuses, type Project, type Status, type Tag, type Task } from '../types';
import { dueLabel, isOverdue, localDueClock } from '../taskDue';
import { Ban, Check, ChevronDown, GripVertical, ListChecks, Minus, Pencil, Plus } from 'lucide-react';
import { Icon } from './Icon';

function useDueClock() {
  const [now, setNow] = useState(() => localDueClock(new Date()));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function tick() {
      clearTimeout(timer);
      const current = new Date();
      setNow(localDueClock(current));
      timer = setTimeout(tick, 60_000 - (current.getSeconds() * 1000 + current.getMilliseconds()));
    }
    function resume() { if (!document.hidden) tick(); }
    tick();
    document.addEventListener('visibilitychange', resume);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, []);
  return now;
}

export function TaskBoard({ tasks, allTasks, projects, tags, pendingIds, onAdd, onEdit, onMove, onToggleTodo, filtered }: {
  tasks: Task[]; allTasks: Task[]; projects: Project[]; tags: Tag[]; pendingIds: Set<string>;
  onAdd: (status: Status) => void; onEdit: (task: Task) => void; onMove: (task: Task, status: Status) => void;
  onToggleTodo: (task: Task, todoId: string) => void; filtered: boolean;
}) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverStatus, setDragOverStatus] = useState<Status | null>(null);
  const now = useDueClock();

  function toggleTask(id: string) {
    setExpandedIds(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function startDrag(event: DragEvent<HTMLElement>, task: Task) {
    event.dataTransfer.setData('text/plain', task.id);
    event.dataTransfer.effectAllowed = 'move';
    setDraggingId(task.id);
  }
  function endDrag() {
    setDraggingId(null);
    setDragOverStatus(null);
  }
  function drop(event: DragEvent<HTMLElement>, status: Status) {
    event.preventDefault();
    const taskId = event.dataTransfer.getData('text/plain');
    const task = tasks.find(candidate => candidate.id === taskId);
    setDraggingId(null);
    setDragOverStatus(null);
    if (task && task.status !== status) onMove(task, status);
  }

  return <div className="board">
    {statuses.map((status, index) => {
      const columnTasks = tasks.filter(task => task.status === status.value);
      return <section
        className={`column column-${status.value}${dragOverStatus === status.value ? ' drag-over' : ''}`}
        key={status.value}
        aria-labelledby={`column-${status.value}`}
        style={{ '--i': index } as CSSProperties}
        onDragOver={event => {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          setDragOverStatus(status.value);
        }}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOverStatus(null);
        }}
        onDrop={event => drop(event, status.value)}
      >
        <header className="column-heading">
          <div className="column-title">
            <span className="status-dot" /><h2 id={`column-${status.value}`}>{status.label}</h2><span className="count">{columnTasks.length}</span>
            <button type="button" className="text-button lane-add-task" aria-label={`Add task to ${status.label}`} onClick={() => onAdd(status.value)}><Icon icon={Plus} /> Add task</button>
          </div>
          <p>{status.description}</p>
        </header>
        <div className="task-list">
          {columnTasks.map((task, index) => {
            const project = projects.find(project => project.id === task.projectId);
            const tagList = task.tagIds.map(id => tags.find(tag => tag.id === id)).filter((tag): tag is Tag => Boolean(tag));
            const blockers = task.blockedBy.map(id => allTasks.find(candidate => candidate.id === id)).filter((candidate): candidate is Task => Boolean(candidate));
            const openBlockers = blockers.filter(candidate => candidate.status !== 'done');
            const overdue = isOverdue(task, now);
            const expanded = expandedIds.has(task.id);
            const pending = pendingIds.has(task.id);
            const detailsId = `task-details-${task.id}`;
            const dueId = `task-due-${task.id}`;
            const dueTime = task.dueTime ?? null;
            const deadline = task.dueDate ? (dueTime ? `${task.dueDate}T${dueTime}` : task.dueDate) : undefined;
            const duePrefix = overdue ? 'Overdue · ' : 'Due ';
            const fullDue = task.dueDate ? dueLabel(task.dueDate, dueTime) : '';
            const doneTodos = task.todos.filter(todo => todo.done).length;
            return <article className={`task-card${draggingId === task.id ? ' dragging' : ''}`} key={task.id} aria-busy={pending} data-priority={task.priority} style={{ '--i': index } as CSSProperties}>
              <div className="task-card-header">
                <span className="task-drag-handle" draggable={!pending} aria-hidden="true" title="Drag to another column" onDragStart={event => startDrag(event, task)} onDragEnd={endDrag}><Icon icon={GripVertical} /></span>
                <h3><button type="button" id={`task-disclosure-${task.id}`} className="task-disclosure" aria-expanded={expanded} aria-controls={detailsId} aria-describedby={task.dueDate ? dueId : undefined} onClick={() => toggleTask(task.id)}>
                <Icon icon={ChevronDown} />
                <span className="task-disclosure-content">
                  <span className="task-row-top">
                    <span className="task-disclosure-summary">
                      <span className="task-title">{task.title}</span>
                      <span className={`priority priority-${task.priority} task-row-priority`}>{task.priority}</span>
                      {task.todos.length > 0 && <span className="task-todo-progress" aria-label={`${doneTodos} of ${task.todos.length} to-dos complete`}><Icon icon={ListChecks} />{doneTodos}/{task.todos.length}</span>}
                      {blockers.length > 0 && <span className={`task-blocked${openBlockers.length ? ' active' : ''}`} aria-label={`Blocked by ${blockers.length} task${blockers.length === 1 ? '' : 's'}`} title={blockers.map(candidate => candidate.title).join(', ')}><Icon icon={Ban} />{blockers.length}</span>}
                    </span>
                    {task.dueDate && <time className={`task-compact-due${overdue ? ' overdue' : ''}`} dateTime={deadline} aria-hidden="true">{overdue && 'Overdue · '}{dueLabel(task.dueDate, dueTime, true)}</time>}
                  </span>
                  {tagList.length > 0 && <span className="task-tags">{tagList.map(tag => <span key={tag.id} className={`tag-chip tag-${tag.color}`}>{tag.name}</span>)}</span>}
                </span>
              </button></h3>
              </div>
              {task.dueDate && <span id={dueId} hidden>{duePrefix}{fullDue}</span>}
              <div className="task-details" id={detailsId} hidden={!expanded}>
                <div className="card-top"><span className="project-tag">{project?.name ?? 'Project'}</span></div>
                {task.description && <p className="task-description">{task.description}</p>}
                {blockers.length > 0 && <div className="task-blockers">
                  <p className="task-todos-heading"><Icon icon={Ban} />Blocked by</p>
                  <ul>{blockers.map(candidate => <li key={candidate.id} className={candidate.status === 'done' ? 'done' : undefined}>{candidate.title}</li>)}</ul>
                </div>}
                {task.todos.length > 0 && <div className="task-todos">
                  <p className="task-todos-heading"><Icon icon={ListChecks} />{doneTodos} of {task.todos.length} done</p>
                  <ul>{task.todos.map(todo => <li key={todo.id}>
                    <label className={`todo-item${todo.done ? ' done' : ''}`}>
                      <input type="checkbox" checked={todo.done} disabled={pending} onChange={() => onToggleTodo(task, todo.id)} />
                      <span>{todo.text}</span>
                    </label>
                  </li>)}</ul>
                </div>}
                <div className="card-footer"><label className="sr-only" htmlFor={`status-${task.id}`}>Status for {task.title}</label><select id={`status-${task.id}`} className="status-select" value={task.status} aria-disabled={pending} onChange={event => { if (!pending) onMove(task, event.target.value as Status); }}>{statuses.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select><button className="text-button edit-task" disabled={pending} onClick={() => onEdit(task)} aria-label={`Edit task: ${task.title}`}>Edit <Icon icon={Pencil} /></button></div>
              </div>
            </article>;
          })}
          {columnTasks.length === 0 && <div className="column-empty"><span aria-hidden="true"><Icon icon={status.value === 'done' ? Check : Minus} /></span><p>{filtered ? 'No matching tasks' : status.value === 'done' ? 'Good things take a few steps.' : status.value === 'in_progress' ? 'Ready when you are.' : 'Room for your next idea.'}</p></div>}
        </div>
      </section>;
    })}
  </div>;
}
