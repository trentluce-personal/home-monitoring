export interface CalendarEvent {
  id: string;
  title: string;
  description: string;
  date: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CalendarEventInput {
  title: string;
  description: string;
  date: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
}

export interface CalendarTodo {
  id: string;
  text: string;
  done: boolean;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface CalendarTodoInput {
  text: string;
  done: boolean;
  position: number;
}

export interface CalendarStore {
  events(): Promise<CalendarEvent[]>;
  createEvent(input: CalendarEventInput): Promise<CalendarEvent>;
  updateEvent(id: string, input: Partial<CalendarEventInput>): Promise<CalendarEvent>;
  deleteEvent(id: string): Promise<void>;
  todos(): Promise<CalendarTodo[]>;
  createTodo(input: CalendarTodoInput): Promise<CalendarTodo>;
  updateTodo(id: string, input: Partial<CalendarTodoInput>): Promise<CalendarTodo>;
  deleteTodo(id: string): Promise<void>;
}
