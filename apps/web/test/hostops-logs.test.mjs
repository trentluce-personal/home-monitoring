import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLogs } from '../src/hostops-logs.ts';

test('returns empty text when the logs payload has an empty text field', () => {
  assert.equal(normalizeLogs({ host: 'app-1', unit: 'forge.service', text: '' }), '');
});

test('reads nested log text without stringifying the payload', () => {
  assert.equal(normalizeLogs({ logs: { text: 'line one\nline two' } }), 'line one\nline two');
});
