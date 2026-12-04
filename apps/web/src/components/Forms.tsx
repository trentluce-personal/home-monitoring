import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { X } from 'lucide-react';
import { api } from '../api';
import { priorities, statuses, type Project, type Status, type Tag, type TagColor, type Task, type TaskInput, type TodoItem } from '../types';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { TagColorPicker } from './TagColorPicker';

function message(error: unknown) { return error instanceof Error ? error.message : 'Something went wrong. Please try again.'; }

function useBusyFocus(busy: boolean, anchor: RefObject<HTMLButtonElement | null>) {
  const previous = useRef(false);
  useEffect(() => {
    if ((busy || previous.current) && document.activeElement === document.body) anchor.current?.focus();
    previous.current = busy;
  }, [busy, anchor]);
}

export function ProjectForm({ project, onClose, onSave, onDelete }: {
  project?: Project; onClose: () => void; onSave: (project: Project) => void; onDelete: () => void;
}) {
  const [name, setName] = useState(project?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldError, setFieldError] = useState('');
  const pending = useRef(false);
  const submitRef = useRef<HTMLButtonElement>(null);
  useBusyFocus(busy, submitRef);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    if (!name.trim()) {
      setFieldError('Enter a project name.');
      document.getElementById('project-name')?.focus();
      return;
    }
    pending.current = true; setBusy(true); setError('');
    try { onSave((await api.saveProject(name.trim(), project?.id)).project); }
    catch (error) { setError(message(error)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <Dialog title={project ? 'Edit project' : 'Create a project'} subtitle="Give your next chapter a little space." onClose={onClose} busy={busy} dirty={name !== (project?.name ?? '')}>
    <form onSubmit={submit} noValidate>
      <fieldset disabled={busy}>
        <label htmlFor="project-name">Project name</label>
        <input id="project-name" name="name" data-dialog-initial-focus required maxLength={100} aria-invalid={fieldError ? true : undefined} aria-describedby={fieldError ? 'project-name-error' : undefined} value={name} onChange={event => { setName(event.target.value); setFieldError(''); }} placeholder="e.g. A place of my own" />
      </fieldset>
      {fieldError && <p className="form-error" role="alert" id="project-name-error">{fieldError}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {project && <button type="button" className="button danger-text" disabled={busy} onClick={onDelete}>Delete project</button>}
        <div className="action-spacer" />
        <button type="button" className="button secondary" disabled={busy} onClick={() => { if (name === (project?.name ?? '') || window.confirm('Discard your unsaved changes?')) onClose(); }}>Cancel</button>
        <button ref={submitRef} className="button primary" aria-disabled={busy}>{busy ? 'Saving…' : project ? 'Save changes' : 'Create project'}</button>
      </div>
    </form>
  </Dialog>;
}

export function TaskForm({ task, projects, tags, tasks, initialProjectId, initialStatus = 'backlog', onClose, onSave, onTagSaved, onDelete }: {
  task?: Task; projects: Project[]; tags: Tag[]; tasks: Task[]; initialProjectId: string; initialStatus?: Status; onClose: () => void;
  onSave: (task: Task) => void; onTagSaved: (tag: Tag) => void; onDelete: () => void;
}) {
  const initial = useRef<Required<TaskInput>>({
    projectId: task?.projectId ?? initialProjectId,
    title: task?.title ?? '', description: task?.description ?? '',
    priority: task?.priority ?? 'medium', dueDate: task?.dueDate ?? null, status: task?.status ?? initialStatus,
    dueTime: task?.dueTime ?? null, tagIds: task?.tagIds ?? [], blockedBy: task?.blockedBy ?? [], todos: task?.todos ?? [],
  }).current;
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [incompleteDueTime, setIncompleteDueTime] = useState(false);
  const [dueTimeError, setDueTimeError] = useState(false);
  const [newTagName, setNewTagName] = useState('');
  const [newTagColor, setNewTagColor] = useState<TagColor>('slate');
  const [creatingTag, setCreatingTag] = useState(false);
  const [tagError, setTagError] = useState('');
  const [newTodo, setNewTodo] = useState('');
  const [todoError, setTodoError] = useState('');
  const pending = useRef(false);
  const submitRef = useRef<HTMLButtonElement>(null);
  const dueTimeRef = useRef<HTMLInputElement>(null);
  useBusyFocus(busy, submitRef);
  const dirty = incompleteDueTime || JSON.stringify(draft) !== JSON.stringify(initial);
  function field<K extends keyof TaskInput>(key: K, value: Required<TaskInput>[K]) { setDraft(current => ({ ...current, [key]: value })); }
  function toggleTag(tagId: string) {
    setDraft(current => ({
      ...current,
      tagIds: current.tagIds.includes(tagId) ? current.tagIds.filter(id => id !== tagId) : [...current.tagIds, tagId],
    }));
  }
  function addTodo() {
    const text = newTodo.trim();
    if (!text) return;
    if (draft.todos.length >= 100) {
      setTodoError('You can add up to 100 to-dos.');
      return;
    }
    setDraft(current => ({ ...current, todos: [...current.todos, { id: crypto.randomUUID(), text, done: false }] }));
    setNewTodo('');
    setTodoError('');
  }
  function updateTodo(index: number, patch: Partial<TodoItem>) {
    setDraft(current => ({
      ...current,
      todos: current.todos.map((todo, todoIndex) => todoIndex === index ? { ...todo, ...patch } : todo),
    }));
  }
  function removeTodo(index: number) {
    setDraft(current => ({ ...current, todos: current.todos.filter((_, todoIndex) => todoIndex !== index) }));
  }
  async function createTag() {
    const name = newTagName.trim();
    if (!name || creatingTag) return;
    setCreatingTag(true); setTagError('');
    try {
      const { tag } = await api.saveTag(name, newTagColor);
      onTagSaved(tag);
      setDraft(current => ({ ...current, tagIds: [...current.tagIds, tag.id] }));
      setNewTagName('');
    } catch (error) { setTagError(message(error)); }
    finally { setCreatingTag(false); }
  }
  function changeDueDate(dueDate: string | null) {
    setDraft(current => ({ ...current, dueDate, dueTime: dueDate ? current.dueTime : null }));
    if (!dueDate) {
      setIncompleteDueTime(false);
      setDueTimeError(false);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    if (!draft.title.trim()) {
      setFieldError('Enter a task title.');
      document.getElementById('task-title')?.focus();
      return;
    }
    const dueTimeInput = dueTimeRef.current;
    if (draft.dueDate && dueTimeInput?.validity.badInput) {
      setDueTimeError(true);
      dueTimeInput.focus();
      return;
    }
    pending.current = true; setBusy(true); setError('');
    try {
      const { dueTime, ...fields } = draft;
      const todos = fields.todos.map(todo => ({ ...todo, text: todo.text.trim() })).filter(todo => todo.text);
      const input = { ...fields, todos, title: fields.title.trim(), ...(dueTime !== initial.dueTime ? { dueTime } : {}) };
      onSave((await api.saveTask(input, task?.id)).task);
    }
    catch (error) { setError(message(error)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <Dialog title={task ? 'Edit task' : 'A new next step'} subtitle={task ? 'Make room for the details.' : 'Small steps make good things happen.'} busy={busy} dirty={dirty} onClose={onClose}>
    <form onSubmit={submit} noValidate>
      <fieldset disabled={busy} className="form-fields">
        <div><label htmlFor="task-title">Task title</label><input id="task-title" name="title" data-dialog-initial-focus required maxLength={200} aria-invalid={fieldError ? true : undefined} aria-describedby={fieldError ? 'task-title-error' : undefined} value={draft.title} onChange={event => { field('title', event.target.value); setFieldError(''); }} placeholder="What would you like to do?" /></div>
        <div><label htmlFor="task-project">Project</label><select id="task-project" name="projectId" required value={draft.projectId} onChange={event => field('projectId', event.target.value)}>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></div>
        <div><label htmlFor="task-description">Description <span className="label-hint">optional</span></label><textarea id="task-description" name="description" maxLength={5000} rows={4} value={draft.description} onChange={event => field('description', event.target.value)} placeholder="Notes, context, or a useful starting point…" /></div>
        <div className="todo-field">
          <span className="todo-field-label">To-dos <span className="label-hint">optional</span></span>
          {draft.todos.length > 0 && <ul className="todo-editor-list">
            {draft.todos.map((todo, index) => <li key={todo.id} className="todo-editor-item">
              <input className="todo-checkbox" type="checkbox" checked={todo.done} aria-label={`Mark ${todo.text || `to-do ${index + 1}`} done`} onChange={event => updateTodo(index, { done: event.target.checked })} />
              <label className="sr-only" htmlFor={`todo-text-${todo.id}`}>To-do {index + 1}</label>
              <input id={`todo-text-${todo.id}`} className="todo-text" maxLength={500} value={todo.text} onChange={event => updateTodo(index, { text: event.target.value })} />
              <button className="icon-button todo-remove" type="button" aria-label={`Remove to-do ${index + 1}`} title="Remove to-do" onClick={() => removeTodo(index)}><Icon icon={X} /></button>
            </li>)}
          </ul>}
          <div className="todo-add">
            <label className="sr-only" htmlFor="new-todo">New to-do</label>
            <input id="new-todo" maxLength={500} placeholder="Add a to-do" value={newTodo} onChange={event => { setNewTodo(event.target.value); setTodoError(''); }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addTodo(); } }} />
            <button className="button secondary todo-add-button" type="button" disabled={!newTodo.trim()} onClick={addTodo}>Add</button>
          </div>
          {todoError && <p className="form-error" role="alert">{todoError}</p>}
        </div>
        <div className="tag-field">
          <span className="tag-field-label">Tags <span className="label-hint">optional</span></span>
          <div className="tag-options" role="group" aria-label="Tags">
            {tags.map(tag => <button type="button" key={tag.id} className={`tag-chip tag-${tag.color}`} aria-pressed={draft.tagIds.includes(tag.id)} onClick={() => toggleTag(tag.id)}>{tag.name}</button>)}
            {tags.length === 0 && <span className="tag-empty">No tags yet.</span>}
          </div>
          <div className="tag-create">
            <label className="sr-only" htmlFor="new-tag-name">New tag name</label>
            <input id="new-tag-name" name="newTagName" maxLength={50} placeholder="New tag" value={newTagName} onChange={event => { setNewTagName(event.target.value); setTagError(''); }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void createTag(); } }} />
            <TagColorPicker value={newTagColor} onChange={setNewTagColor} label="New tag color" />
            <button type="button" className="button secondary tag-create-button" disabled={!newTagName.trim() || creatingTag} onClick={() => void createTag()}>{creatingTag ? 'Adding…' : 'Add tag'}</button>
          </div>
          {tagError && <p className="form-error" role="alert">{tagError}</p>}
        </div>
        <div>
          <label htmlFor="task-blocked-by">Blocked by <span className="label-hint">optional</span></label>
          <select id="task-blocked-by" name="blockedBy" multiple size={Math.min(6, Math.max(3, tasks.length))} value={draft.blockedBy} onChange={event => field('blockedBy', Array.from(event.target.selectedOptions, option => option.value))}>
            {tasks.filter(candidate => candidate.id !== task?.id).map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.title}{candidate.status === 'done' ? ' (done)' : ''}</option>)}
          </select>
        </div>
         <div className="form-grid task-form-grid">
          <div><label htmlFor="task-priority">Priority</label><select id="task-priority" name="priority" value={draft.priority} onChange={event => field('priority', event.target.value as Task['priority'])}>{priorities.map(priority => <option key={priority} value={priority}>{priority[0].toUpperCase() + priority.slice(1)}</option>)}</select></div>
          <div><label htmlFor="task-status">Status</label><select id="task-status" name="status" value={draft.status} onChange={event => field('status', event.target.value as Task['status'])}>{statuses.map(status => <option key={status.value} value={status.value}>{status.label}</option>)}</select></div>
           <div><label htmlFor="task-due">Due date <span className="label-hint">optional</span></label><input id="task-due" type="date" name="dueDate" min="0001-01-01" max="9999-12-31" value={draft.dueDate ?? ''} onChange={event => changeDueDate(event.target.value || null)} /></div>
           <div>
             <label htmlFor="task-due-time">Due time <span className="label-hint">optional</span></label>
             {/* Remount when removing the date to discard any native segments that aren't in the draft. */}
             <input key={draft.dueDate ? 'dated' : 'undated'} ref={dueTimeRef} id="task-due-time" type="time" name="dueTime" disabled={!draft.dueDate} value={draft.dueTime ?? ''}
               aria-invalid={dueTimeError ? true : undefined} aria-describedby={dueTimeError ? 'task-due-time-error' : undefined}
               onInput={event => {
                 const { badInput } = event.currentTarget.validity;
                 setIncompleteDueTime(badInput);
                 if (!badInput) setDueTimeError(false);
               }}
               onChange={event => field('dueTime', event.target.value || null)}
               onBlur={event => setDueTimeError(event.currentTarget.validity.badInput)} />
             {dueTimeError && <p className="form-error task-due-time-error" role="alert" id="task-due-time-error">Enter a complete time or clear the time.</p>}
           </div>
        </div>
      </fieldset>
      {fieldError && <p className="form-error" role="alert" id="task-title-error">{fieldError}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {task && <button type="button" className="button danger-text" disabled={busy} onClick={onDelete}>Delete task</button>}
        <div className="action-spacer" />
        <button type="button" className="button secondary" disabled={busy} onClick={() => { if (!dirty || window.confirm('Discard your unsaved changes?')) onClose(); }}>Cancel</button>
        <button ref={submitRef} className="button primary" aria-disabled={busy}>{busy ? 'Saving…' : task ? 'Save changes' : 'Create task'}</button>
      </div>
    </form>
  </Dialog>;
}

export function DeleteConfirmation({ kind, name, taskCount, onClose, onConfirm }: {
  kind: 'project' | 'task' | 'tag'; name: string; taskCount?: number; onClose: () => void; onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  useBusyFocus(busy, deleteRef);
  async function remove() {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try { await onConfirm(); }
    catch (error) { setError(message(error)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <Dialog title={`Delete this ${kind}?`} onClose={onClose} busy={busy}>
    <p className="delete-description">“<strong>{name}</strong>” will be permanently deleted.{kind === 'project' && taskCount === 1 && <> Its 1 task will also be deleted.</>}{kind === 'project' && (taskCount ?? 0) > 1 && <> All {taskCount} tasks in this project will also be deleted.</>}{kind === 'tag' && taskCount === 1 && <> It will be removed from 1 task.</>}{kind === 'tag' && (taskCount ?? 0) > 1 && <> It will be removed from {taskCount} tasks.</>} This cannot be undone.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="dialog-actions"><div className="action-spacer" /><button className="button secondary" data-dialog-initial-focus disabled={busy} onClick={onClose}>Keep {kind}</button><button ref={deleteRef} className="button danger" aria-disabled={busy} onClick={remove}>{busy ? 'Deleting…' : `Delete ${kind}`}</button></div>
  </Dialog>;
}
