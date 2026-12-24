import { randomUUID } from 'node:crypto';

export const BACKLOG_EVENT_TYPES = [
  'backlog.project.created',
  'backlog.project.updated',
  'backlog.project.deleted',
  'backlog.tag.created',
  'backlog.tag.updated',
  'backlog.tag.deleted',
  'backlog.task.created',
  'backlog.task.updated',
  'backlog.task.deleted',
] as const;

export type BacklogEventType = (typeof BACKLOG_EVENT_TYPES)[number];

export const BACKLOG_ENVIRONMENTS = ['dev', 'prod'] as const;

export type BacklogEnvironment = (typeof BACKLOG_ENVIRONMENTS)[number];

export interface BacklogEventPayload {
  before?: Record<string, unknown>;
  after: Record<string, unknown>;
  taskIds?: string[];
}

export interface BacklogEventDraft {
  id: string;
  type: BacklogEventType;
  version: 1;
  source: 'backlog-tracker';
  environment: BacklogEnvironment;
  subject: string;
  occurredAt: string;
  correlationId: string;
  causationId: string | null;
  payload: BacklogEventPayload;
}

export type EventSink = (event: BacklogEventDraft) => void;

export class BacklogEventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BacklogEventValidationError';
  }
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SUBJECT = /^[a-z][a-z0-9_-]*:[^\s]+$/;

function fail(message: string): never {
  throw new BacklogEventValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value === '') fail(`${key} must be a non-empty string`);
  return value;
}

function isEventType(value: string): value is BacklogEventType {
  return (BACKLOG_EVENT_TYPES as readonly string[]).includes(value);
}

export function isBacklogEnvironment(value: string): value is BacklogEnvironment {
  return (BACKLOG_ENVIRONMENTS as readonly string[]).includes(value);
}

export function resolveBacklogEnvironment(value: string | undefined): BacklogEnvironment {
  if (value === undefined || value === '') return 'dev';
  if (!isBacklogEnvironment(value)) {
    throw new Error('ENVIRONMENT must be dev or prod.');
  }
  return value;
}

export function parseBacklogEventDraft(value: unknown): BacklogEventDraft {
  if (!isRecord(value)) fail('event must be an object');

  const id = stringField(value, 'id');
  if (!UUID_V4.test(id)) fail('id must be a lowercase UUIDv4');

  const type = stringField(value, 'type');
  if (!isEventType(type)) fail(`unknown event type: ${type}`);

  if (value.version !== 1) fail('version must be 1');
  if (value.source !== 'backlog-tracker') fail('source must be backlog-tracker');

  const environment = stringField(value, 'environment');
  if (!isBacklogEnvironment(environment)) fail(`unknown environment: ${environment}`);

  const subject = stringField(value, 'subject');
  if (!SUBJECT.test(subject)) fail('subject must look like <aggregate>:<id>');

  const occurredAt = stringField(value, 'occurredAt');
  if (!ISO_UTC.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) {
    fail('occurredAt must be an ISO-8601 UTC timestamp');
  }

  const correlationId = stringField(value, 'correlationId');
  if (!UUID_V4.test(correlationId)) fail('correlationId must be a lowercase UUIDv4');

  const causationId = value.causationId ?? null;
  if (causationId !== null && (typeof causationId !== 'string' || !UUID_V4.test(causationId))) {
    fail('causationId must be a lowercase UUIDv4 or null');
  }

  if (!isRecord(value.payload)) fail('payload must be an object');
  const payload = value.payload;
  if (!isRecord(payload.after)) fail('payload.after must be an object');
  if (payload.before !== undefined && !isRecord(payload.before)) {
    fail('payload.before must be an object');
  }
  if (
    payload.taskIds !== undefined &&
    (!Array.isArray(payload.taskIds) ||
      payload.taskIds.some((item) => typeof item !== 'string' || item === ''))
  ) {
    fail('payload.taskIds must be an array of non-empty strings');
  }

  return {
    id,
    type,
    version: 1,
    source: 'backlog-tracker',
    environment,
    subject,
    occurredAt,
    correlationId,
    causationId,
    payload: {
      ...(payload.before === undefined ? {} : { before: payload.before }),
      after: payload.after,
      ...(payload.taskIds === undefined ? {} : { taskIds: payload.taskIds as string[] }),
    },
  };
}

export function createBacklogEventDraft(input: {
  type: BacklogEventType;
  environment: BacklogEnvironment;
  subject: string;
  occurredAt: string;
  payload: BacklogEventPayload;
}): BacklogEventDraft {
  return parseBacklogEventDraft({
    id: randomUUID(),
    type: input.type,
    version: 1,
    source: 'backlog-tracker',
    environment: input.environment,
    subject: input.subject,
    occurredAt: input.occurredAt,
    correlationId: randomUUID(),
    causationId: null,
    payload: input.payload,
  });
}

export interface ProjectEventSource {
  id: string;
  name: string;
  createdAt: string;
}

export interface TagEventSource {
  id: string;
  name: string;
  color: string;
  createdAt: string;
}

export interface TaskEventTodo {
  id: string;
  text: string;
  done: boolean;
}

export interface TaskEventSource {
  id: string;
  projectId: string;
  title: string;
  description: string;
  priority: string;
  dueDate: string | null;
  dueTime: string | null;
  status: string;
  tagIds: string[];
  blockedBy: string[];
  todos?: TaskEventTodo[];
  createdAt: string;
  updatedAt: string;
}

export function projectEventSnapshot(
  source: ProjectEventSource,
  updatedAt: string,
  deletedAt?: string,
): Record<string, unknown> {
  return {
    id: source.id,
    name: source.name,
    createdAt: source.createdAt,
    updatedAt,
    ...(deletedAt === undefined ? {} : { deletedAt }),
  };
}

export function tagEventSnapshot(
  source: TagEventSource,
  options: {
    nameKey: string;
    updatedAt: string;
    deletedAt?: string;
    deletedNameKey?: string;
  },
): Record<string, unknown> {
  return {
    id: source.id,
    name: source.name,
    color: source.color,
    nameKey: options.nameKey,
    createdAt: source.createdAt,
    updatedAt: options.updatedAt,
    ...(options.deletedAt === undefined ? {} : { deletedAt: options.deletedAt }),
    ...(options.deletedNameKey === undefined ? {} : { deletedNameKey: options.deletedNameKey }),
  };
}

export function taskEventSnapshot(
  source: TaskEventSource,
  deletedAt?: string,
): Record<string, unknown> {
  return {
    id: source.id,
    projectId: source.projectId,
    title: source.title,
    description: source.description,
    priority: source.priority,
    dueDate: source.dueDate,
    dueTime: source.dueTime,
    status: source.status,
    tagIds: [...source.tagIds],
    blockedBy: [...source.blockedBy].sort(),
    ...(source.todos === undefined
      ? {}
      : { todos: source.todos.map((todo) => ({ id: todo.id, text: todo.text, done: todo.done })) }),
    createdAt: source.createdAt,
    updatedAt: deletedAt ?? source.updatedAt,
    ...(deletedAt === undefined ? {} : { deletedAt }),
  };
}

export const noopEventSink: EventSink = () => {};
