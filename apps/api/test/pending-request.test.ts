import { test } from 'node:test';
import { findPendingConflict, findPendingRequest } from '../src/pending-request.ts';
import { assert } from './expected-v3.ts';

interface Candidate {
  id: string;
  status: string;
  consumedAt: string | null;
  expired?: boolean;
}

function candidate(id: string, overrides: Partial<Candidate> = {}): Candidate {
  return { id, status: 'pending', consumedAt: null, ...overrides };
}

test('findPendingRequest returns the first pending unconsumed unexpired match', () => {
  const records = [
    candidate('consumed', { consumedAt: '2026-12-14T00:00:00.000Z' }),
    candidate('expired', { expired: true }),
    candidate('approved', { status: 'approved' }),
    candidate('pending-1'),
    candidate('pending-2'),
  ];
  const found = findPendingRequest(records, record => record.id.startsWith('pending'), record => record.expired === true);
  assert.equal(found?.id, 'pending-1');
});

test('findPendingRequest ignores expired and non-pending records', () => {
  const records = [candidate('expired', { expired: true }), candidate('rejected', { status: 'rejected' })];
  assert.equal(findPendingRequest(records, () => true, record => record.expired === true), undefined);
});

test('findPendingConflict uses the same pending, consumed, and expiry rules', () => {
  const records = [
    candidate('expired', { expired: true }),
    candidate('consumed', { consumedAt: '2026-12-14T00:00:00.000Z' }),
    candidate('target'),
  ];
  const found = findPendingConflict(records, record => record.id === 'target', record => record.expired === true);
  assert.equal(found?.id, 'target');
  assert.equal(findPendingConflict(records, record => record.id === 'expired', record => record.expired === true), undefined);
});
