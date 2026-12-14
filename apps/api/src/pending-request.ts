export interface PendingRequestLike {
  status: string;
  consumedAt: string | null;
}

export function findPendingRequest<T extends PendingRequestLike>(
  records: readonly T[],
  matches: (record: T) => boolean,
  isExpired: (record: T) => boolean,
): T | undefined {
  return records.find(record =>
    record.status === 'pending'
    && record.consumedAt === null
    && matches(record)
    && !isExpired(record));
}

export function findPendingConflict<T extends PendingRequestLike>(
  records: readonly T[],
  matchesTarget: (record: T) => boolean,
  isExpired: (record: T) => boolean,
): T | undefined {
  return findPendingRequest(records, matchesTarget, isExpired);
}
