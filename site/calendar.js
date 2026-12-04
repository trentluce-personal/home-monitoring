(() => {
  const viewEl = document.querySelector('[data-calendar-view]');
  const labelEl = document.querySelector('[data-calendar-label]');
  const statusEl = document.querySelector('[data-calendar-status]');
  const prev = document.querySelector('.calendar-prev');
  const next = document.querySelector('.calendar-next');
  const todayBtn = document.querySelector('[data-calendar-today]');
  const viewButtons = [...document.querySelectorAll('[data-view]')];
  const editorTitle = document.querySelector('[data-editor-title]');
  const editorCancel = document.querySelector('[data-editor-cancel]');
  const eventForm = document.querySelector('[data-event-form]');
  const eventError = document.querySelector('[data-event-error]');
  const eventSubmit = document.querySelector('[data-event-submit]');
  const eventDelete = document.querySelector('[data-event-delete]');
  const eventTimes = document.querySelector('[data-times]');
  const todoForm = document.querySelector('[data-todo-form]');
  const todoList = document.querySelector('[data-todo-list]');
  const todoEmpty = document.querySelector('[data-todo-empty]');
  const todoError = document.querySelector('[data-todo-error]');
  if (!(viewEl instanceof HTMLElement) || !(eventForm instanceof HTMLFormElement)) return;

  const now = new Date();
  const state = {
    view: 'month',
    anchor: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
    events: [],
    todos: [],
    canEdit: false,
    selectedId: null,
  };

  const iso = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const parse = (value) => { const [year, month, day] = value.split('-').map(Number); return new Date(year, month - 1, day); };
  const addDays = (date, amount) => { const next = new Date(date); next.setDate(next.getDate() + amount); return next; };
  const sameDay = (a, b) => iso(a) === iso(b);
  const startOfWeek = (date) => addDays(date, -date.getDay());
  const formatTime = (event) => event.allDay || (!event.startTime && !event.endTime)
    ? 'All day'
    : [event.startTime, event.endTime].filter(Boolean).join('–');
  const eventsFor = (date) => state.events
    .filter((event) => event.date === iso(date))
    .sort((a, b) => (a.allDay ? '' : a.startTime || '99:99').localeCompare(b.allDay ? '' : b.startTime || '99:99') || a.title.localeCompare(b.title));
  const rangeLabel = (start, end) => `${start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${end.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;

  function setStatus(message) { if (statusEl) statusEl.textContent = message; }

  function labelFor() {
    if (state.view === 'month') return state.anchor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    if (state.view === 'week') {
      const start = startOfWeek(state.anchor);
      return rangeLabel(start, addDays(start, 6));
    }
    if (state.view === 'workweek') {
      const start = addDays(startOfWeek(state.anchor), 1);
      return rangeLabel(start, addDays(start, 4));
    }
    return state.anchor.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  }

  function eventButton(event, className, showTime) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.dataset.eventId = event.id;
    const time = formatTime(event);
    button.textContent = showTime && time !== 'All day' ? `${time} ${event.title}` : event.title;
    button.title = `${time} · ${event.title}${event.description ? `\n${event.description}` : ''}`;
    if (state.canEdit) button.addEventListener('click', (click) => { click.stopPropagation(); selectEvent(event); });
    else button.disabled = true;
    return button;
  }

  function weekdayHead(days) {
    const head = document.createElement('div');
    head.className = 'calendar-weekdays';
    head.setAttribute('aria-hidden', 'true');
    for (const date of days) {
      const span = document.createElement('span');
      span.textContent = date.toLocaleDateString(undefined, { weekday: 'short' });
      head.append(span);
    }
    return head;
  }

  function renderMonth() {
    const wrap = document.createElement('div');
    const first = new Date(state.anchor.getFullYear(), state.anchor.getMonth(), 1);
    const start = addDays(first, -first.getDay());
    const days = [...Array(42)].map((_, index) => addDays(start, index));
    wrap.append(weekdayHead(days.slice(0, 7)));
    const grid = document.createElement('div');
    grid.className = 'calendar-grid';
    for (const date of days) {
      const cell = document.createElement('div');
      cell.className = 'calendar-day';
      if (date.getMonth() !== state.anchor.getMonth()) cell.classList.add('is-outside');
      if (sameDay(date, now)) cell.classList.add('is-today');
      cell.dataset.date = iso(date);
      const number = document.createElement('span');
      number.className = 'calendar-date';
      number.textContent = String(date.getDate());
      cell.append(number);
      for (const event of eventsFor(date)) cell.append(eventButton(event, 'calendar-event', false));
      if (state.canEdit) cell.addEventListener('click', () => newEvent(iso(date)));
      grid.append(cell);
    }
    wrap.append(grid);
    return wrap;
  }

  function renderWeek(workweek) {
    const start = workweek ? addDays(startOfWeek(state.anchor), 1) : startOfWeek(state.anchor);
    const days = [...Array(workweek ? 5 : 7)].map((_, index) => addDays(start, index));
    const wrap = document.createElement('div');
    const week = document.createElement('div');
    week.className = 'calendar-week';
    week.style.setProperty('--days', String(days.length));
    for (const date of days) {
      const column = document.createElement('div');
      column.className = 'calendar-day-column';
      if (sameDay(date, now)) column.classList.add('is-today');
      const header = document.createElement('header');
      header.className = 'calendar-column-head';
      const dayName = document.createElement('span');
      dayName.textContent = date.toLocaleDateString(undefined, { weekday: 'short' });
      const dayNumber = document.createElement('strong');
      dayNumber.textContent = String(date.getDate());
      header.append(dayName, dayNumber);
      const list = document.createElement('div');
      list.className = 'calendar-column-events';
      for (const event of eventsFor(date)) list.append(eventButton(event, 'calendar-event calendar-event-block', true));
      column.append(header, list);
      if (state.canEdit) column.addEventListener('click', () => newEvent(iso(date)));
      week.append(column);
    }
    wrap.append(week);
    return wrap;
  }

  function renderDay() {
    const wrap = document.createElement('div');
    wrap.className = 'calendar-day-view';
    if (sameDay(state.anchor, now)) wrap.classList.add('is-today');
    const header = document.createElement('header');
    header.className = 'calendar-column-head';
    const dayName = document.createElement('span');
    dayName.textContent = state.anchor.toLocaleDateString(undefined, { weekday: 'long' });
    const dayNumber = document.createElement('strong');
    dayNumber.textContent = state.anchor.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
    header.append(dayName, dayNumber);
    const list = document.createElement('div');
    list.className = 'calendar-column-events';
    for (const event of eventsFor(state.anchor)) list.append(eventButton(event, 'calendar-event calendar-event-block', true));
    wrap.append(header, list);
    if (state.canEdit) wrap.addEventListener('click', () => newEvent(iso(state.anchor)));
    return wrap;
  }

  function render() {
    if (labelEl) labelEl.textContent = labelFor();
    for (const button of viewButtons) button.setAttribute('aria-pressed', String(button.dataset.view === state.view));
    const view = state.view === 'month' ? renderMonth() : state.view === 'day' ? renderDay() : renderWeek(state.view === 'workweek');
    viewEl.replaceChildren(view);
    updateEditorVisibility();
  }

  function updateEditorVisibility() {
    const editor = document.querySelector('.calendar-editor');
    if (editor instanceof HTMLElement) editor.hidden = !state.canEdit;
    if (todoForm instanceof HTMLElement) todoForm.hidden = !state.canEdit;
  }

  function field(name) {
    return eventForm.querySelector(`[name="${name}"]`);
  }

  function setField(name, value) {
    const element = field(name);
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) element.value = value;
  }

  function scrollEditor() {
    const editor = document.querySelector('.calendar-editor');
    if (!(editor instanceof HTMLElement)) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    editor.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
  }

  function resetEditor(date = iso(now)) {
    state.selectedId = null;
    eventForm.reset();
    setField('date', date);
    const allDay = field('allDay');
    if (allDay instanceof HTMLInputElement) allDay.checked = false;
    if (eventTimes instanceof HTMLElement) eventTimes.hidden = false;
    if (editorTitle) editorTitle.textContent = 'Add event';
    if (eventSubmit) eventSubmit.textContent = 'Add event';
    if (eventDelete instanceof HTMLElement) eventDelete.hidden = true;
    if (editorCancel instanceof HTMLElement) editorCancel.hidden = true;
    if (eventError instanceof HTMLElement) eventError.hidden = true;
    updateEditorVisibility();
  }

  function newEvent(date) {
    if (!state.canEdit) return;
    resetEditor(date);
    scrollEditor();
  }

  function selectEvent(event) {
    if (!state.canEdit) return;
    state.selectedId = event.id;
    setField('title', event.title);
    setField('date', event.date);
    setField('startTime', event.startTime);
    setField('endTime', event.endTime);
    setField('description', event.description);
    const allDay = field('allDay');
    if (allDay instanceof HTMLInputElement) allDay.checked = event.allDay;
    if (eventTimes instanceof HTMLElement) eventTimes.hidden = event.allDay;
    if (editorTitle) editorTitle.textContent = 'Edit event';
    if (eventSubmit) eventSubmit.textContent = 'Save event';
    if (eventDelete instanceof HTMLElement) eventDelete.hidden = false;
    if (editorCancel instanceof HTMLElement) editorCancel.hidden = false;
    if (eventError instanceof HTMLElement) eventError.hidden = true;
    scrollEditor();
  }

  async function api(path, method = 'GET', body) {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || 'Request failed.');
    return data;
  }

  eventForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.canEdit) return;
    const allDay = field('allDay');
    const allDayChecked = allDay instanceof HTMLInputElement && allDay.checked;
    const titleField = field('title');
    const dateField = field('date');
    const startField = field('startTime');
    const endField = field('endTime');
    const descriptionField = field('description');
    const payload = {
      title: titleField instanceof HTMLInputElement ? titleField.value : '',
      date: dateField instanceof HTMLInputElement ? dateField.value : '',
      startTime: allDayChecked ? '' : startField instanceof HTMLInputElement ? startField.value : '',
      endTime: allDayChecked ? '' : endField instanceof HTMLInputElement ? endField.value : '',
      allDay: allDayChecked,
      description: descriptionField instanceof HTMLTextAreaElement ? descriptionField.value : '',
    };
    if (eventError instanceof HTMLElement) eventError.hidden = true;
    if (eventSubmit instanceof HTMLButtonElement) { eventSubmit.disabled = true; eventSubmit.textContent = 'Saving…'; }
    try {
      const result = state.selectedId
        ? await api(`/api/calendar/events/${encodeURIComponent(state.selectedId)}`, 'PATCH', payload)
        : await api('/api/calendar/events', 'POST', payload);
      const saved = result.event;
      if (state.selectedId) state.events = state.events.map((item) => item.id === saved.id ? saved : item);
      else state.events.push(saved);
      render();
      resetEditor(saved.date);
    } catch (cause) {
      if (eventError instanceof HTMLElement) {
        eventError.textContent = cause instanceof Error ? cause.message : 'Could not save the event.';
        eventError.hidden = false;
      }
    } finally {
      if (eventSubmit instanceof HTMLButtonElement) {
        eventSubmit.disabled = false;
        eventSubmit.textContent = state.selectedId ? 'Save event' : 'Add event';
      }
    }
  });

  eventDelete?.addEventListener('click', async () => {
    if (!state.canEdit || !state.selectedId) return;
    if (!window.confirm('Delete this event?')) return;
    try {
      await api(`/api/calendar/events/${encodeURIComponent(state.selectedId)}`, 'DELETE');
      state.events = state.events.filter((event) => event.id !== state.selectedId);
      render();
      resetEditor();
    } catch (cause) {
      if (eventError instanceof HTMLElement) {
        eventError.textContent = cause instanceof Error ? cause.message : 'Could not delete the event.';
        eventError.hidden = false;
      }
    }
  });

  editorCancel?.addEventListener('click', () => resetEditor());

  const allDayField = field('allDay');
  allDayField?.addEventListener('change', () => {
    if (eventTimes instanceof HTMLElement) eventTimes.hidden = allDayField instanceof HTMLInputElement && allDayField.checked;
  });

  function showTodoError(cause) {
    if (todoError instanceof HTMLElement) {
      todoError.textContent = cause instanceof Error ? cause.message : 'Could not update the to-do.';
      todoError.hidden = false;
    }
  }

  function renderTodos() {
    if (!(todoList instanceof HTMLElement)) return;
    const items = [...state.todos].sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
    todoList.replaceChildren(...items.map((todo) => {
      const item = document.createElement('li');
      item.className = `calendar-todo-item${todo.done ? ' done' : ''}`;
      const label = document.createElement('label');
      label.className = 'calendar-todo-check';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = todo.done;
      checkbox.disabled = !state.canEdit;
      checkbox.addEventListener('change', () => void toggleTodo(todo.id, checkbox.checked));
      const text = document.createElement('span');
      text.textContent = todo.text;
      label.append(checkbox, text);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'icon-button calendar-todo-remove';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Delete ${todo.text}`);
      remove.hidden = !state.canEdit;
      remove.addEventListener('click', () => void deleteTodo(todo.id));
      item.append(label, remove);
      return item;
    }));
    if (todoEmpty) todoEmpty.hidden = items.length > 0;
  }

  async function toggleTodo(id, done) {
    try {
      const result = await api(`/api/calendar/todos/${encodeURIComponent(id)}`, 'PATCH', { done });
      state.todos = state.todos.map((todo) => todo.id === id ? result.todo : todo);
      renderTodos();
    } catch (cause) { showTodoError(cause); }
  }

  async function deleteTodo(id) {
    try {
      await api(`/api/calendar/todos/${encodeURIComponent(id)}`, 'DELETE');
      state.todos = state.todos.filter((todo) => todo.id !== id);
      renderTodos();
    } catch (cause) { showTodoError(cause); }
  }

  todoForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.canEdit || !(todoForm instanceof HTMLFormElement)) return;
    const input = todoForm.querySelector('[name="text"]');
    const text = input instanceof HTMLInputElement ? input.value.trim() : '';
    if (!text) return;
    try {
      const result = await api('/api/calendar/todos', 'POST', { text });
      state.todos.push(result.todo);
      todoForm.reset();
      renderTodos();
    } catch (cause) { showTodoError(cause); }
  });

  prev?.addEventListener('click', () => shift(-1));
  next?.addEventListener('click', () => shift(1));
  todayBtn?.addEventListener('click', () => { state.anchor = new Date(now.getFullYear(), now.getMonth(), now.getDate()); render(); });
  for (const button of viewButtons) {
    button.addEventListener('click', () => { state.view = button.dataset.view; render(); });
  }

  function shift(direction) {
    if (state.view === 'month') state.anchor = new Date(state.anchor.getFullYear(), state.anchor.getMonth() + direction, 1);
    else if (state.view === 'day') state.anchor = addDays(state.anchor, direction);
    else state.anchor = addDays(state.anchor, 7 * direction);
    render();
  }

  async function load() {
    setStatus('Loading calendar…');
    try {
      const me = await fetch('/api/auth/me', { credentials: 'same-origin' });
      if (me.status === 401) { location.replace('/login'); return; }
      if (!me.ok) throw new Error('Could not load your account.');
      const meData = await me.json();
      if (!meData.user) { location.replace('/login'); return; }
      state.canEdit = ['member', 'admin', 'owner'].includes(meData.user.role);
      const [eventData, todoData] = await Promise.all([api('/api/calendar/events'), api('/api/calendar/todos')]);
      state.events = eventData.events ?? [];
      state.todos = todoData.todos ?? [];
      setStatus('');
      render();
      renderTodos();
      resetEditor();
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : 'Could not load the calendar.');
    }
  }

  void load();
})();
