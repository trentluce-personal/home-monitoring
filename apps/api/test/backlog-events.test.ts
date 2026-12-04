import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  BACKLOG_EVENT_TYPES,
  BacklogEventValidationError,
  createBacklogEventDraft,
  parseBacklogEventDraft,
} from '../src/backlog-events.ts';

const schemaPath = new URL('../backlog-event.schema.json', import.meta.url);

function draft() {
  return createBacklogEventDraft({
    type: 'backlog.task.created',
    environment: 'dev',
    subject: 'task:3f2a6c1e-8b4d-4a7f-9c2e-1d5b7a9c0e3f',
    occurredAt: '2026-11-27T18:00:00.000Z',
    payload: {
      after: {
        id: '3f2a6c1e-8b4d-4a7f-9c2e-1d5b7a9c0e3f',
        projectId: '8d1c4b2a-6f3e-4d9a-b7c5-2e0f1a3b4c5d',
        title: 'Emit event',
        status: 'backlog',
      },
    },
  });
}

test('vendored schema matches the event type contract', async () => {
  const schema = JSON.parse(await readFile(schemaPath, 'utf8')) as {
    $id: string;
    required: string[];
    properties: Record<string, { enum?: string[]; const?: unknown }>;
  };

  assert.equal(schema.$id, 'https://thelucelab.com/schemas/backlog-event.v1.json');
  assert.deepEqual(schema.properties.type?.enum, [...BACKLOG_EVENT_TYPES]);
  assert.equal(schema.properties.version?.const, 1);
  assert.equal(schema.properties.source?.const, 'backlog-tracker');
  assert.deepEqual(schema.properties.environment?.enum, ['dev', 'nonprod', 'prod']);
  for (const field of [
    'id',
    'seq',
    'type',
    'version',
    'source',
    'environment',
    'subject',
    'occurredAt',
    'correlationId',
    'causationId',
    'payload',
  ]) {
    assert.ok(schema.required.includes(field), field);
  }
});

test('accepts a valid draft and rejects invalid envelopes', () => {
  const event = draft();
  assert.equal(event.type, 'backlog.task.created');
  assert.equal(event.source, 'backlog-tracker');
  assert.equal(parseBacklogEventDraft(event).subject, event.subject);

  assert.throws(
    () => parseBacklogEventDraft({ ...event, type: 'backlog.task.archived' }),
    BacklogEventValidationError,
  );
  assert.throws(
    () => parseBacklogEventDraft({ ...event, version: 2 }),
    BacklogEventValidationError,
  );
  assert.throws(
    () => parseBacklogEventDraft({ ...event, id: event.id.toUpperCase() }),
    BacklogEventValidationError,
  );
  assert.throws(
    () => parseBacklogEventDraft({ ...event, occurredAt: '2026-11-27 18:00:00' }),
    BacklogEventValidationError,
  );
  assert.throws(
    () => parseBacklogEventDraft({ ...event, payload: {} }),
    BacklogEventValidationError,
  );
  assert.throws(
    () => parseBacklogEventDraft({ ...event, payload: { after: {}, taskIds: [''] } }),
    BacklogEventValidationError,
  );
});
