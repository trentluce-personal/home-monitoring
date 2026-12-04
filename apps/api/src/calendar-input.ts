import { HttpError, object } from './validation.ts';
import type { CalendarEventInput, CalendarTodoInput } from './calendar-store.ts';

const control = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function text(value: unknown, field: string, max: number, required: boolean): string | undefined {
  if (value === undefined) {
    if (required) throw new HttpError(400, `${field} is required.`);
    return undefined;
  }
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a string.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, `${field} is required.`);
  if ([...trimmed].length > max || control.test(trimmed)) throw new HttpError(400, `${field} is too long or contains invalid characters.`);
  return trimmed;
}

function dateValue(value: unknown, required: boolean): string | undefined {
  if (value === undefined) {
    if (required) throw new HttpError(400, 'Date is required.');
    return undefined;
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new HttpError(400, 'Enter a valid date.');
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new HttpError(400, 'Enter a valid date.');
  return value;
}

function timeValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === '') return '';
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) throw new HttpError(400, 'Enter a valid time.');
  const [hour, minute] = value.split(':').map(Number) as [number, number];
  if (hour > 23 || minute > 59) throw new HttpError(400, 'Enter a valid time.');
  return value;
}

export function calendarEventInput(value: unknown, partial = false): Partial<CalendarEventInput> {
  const input = object(value, ['title', 'description', 'date', 'startTime', 'endTime', 'allDay']);
  const result: Partial<CalendarEventInput> = {};
  const title = text(input.title, 'Title', 200, !partial);
  if (title !== undefined) result.title = title;
  const description = text(input.description, 'Description', 2000, false);
  if (description !== undefined) result.description = description;
  else if (!partial) result.description = '';
  const date = dateValue(input.date, !partial);
  if (date !== undefined) result.date = date;
  const startTime = timeValue(input.startTime);
  if (startTime !== undefined) result.startTime = startTime;
  else if (!partial) result.startTime = '';
  const endTime = timeValue(input.endTime);
  if (endTime !== undefined) result.endTime = endTime;
  else if (!partial) result.endTime = '';
  if (input.allDay !== undefined) {
    if (typeof input.allDay !== 'boolean') throw new HttpError(400, 'All day must be a boolean.');
    result.allDay = input.allDay;
  } else if (!partial) result.allDay = false;
  return result;
}

export function calendarTodoInput(value: unknown, partial = false): Partial<CalendarTodoInput> {
  const input = object(value, ['text', 'done', 'position']);
  const result: Partial<CalendarTodoInput> = {};
  const itemText = text(input.text, 'To-do', 500, !partial);
  if (itemText !== undefined) result.text = itemText;
  if (input.done !== undefined) {
    if (typeof input.done !== 'boolean') throw new HttpError(400, 'Done must be a boolean.');
    result.done = input.done;
  } else if (!partial) result.done = false;
  if (input.position !== undefined) {
    if (typeof input.position !== 'number' || !Number.isInteger(input.position) || input.position < 0 || input.position > 100000) throw new HttpError(400, 'Invalid position.');
    result.position = input.position;
  } else if (!partial) result.position = 0;
  return result;
}
