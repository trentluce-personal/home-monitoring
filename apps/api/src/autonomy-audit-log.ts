import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

// Retention/off-host follow-up: this local JSONL is append-only and survives
// the dev Neo4j dump wipe, but it is not rotated or shipped off-host yet. A
// host loss can still erase the trail, so add rotation and off-host shipping.
export const defaultAutonomyAuditLogPath = '/var/lib/forge-dev/autonomy-decisions.jsonl';

export interface AutonomyAuditEntry {
  timestamp: string;
  action: string;
  requestId: string;
  riskClass: string;
  decision: string;
  reason: string;
  fingerprint: string | null;
  revision: string | null;
  actorType?: string;
  actorId?: string;
  actorLabel?: string;
  status?: string;
}

export interface AutonomyAuditLog {
  readonly path: string;
  decision(entry: AutonomyAuditEntry): Promise<void>;
  result(entry: AutonomyAuditEntry): Promise<void>;
}

export function autonomyAuditLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.AUTONOMY_AUDIT_LOG?.trim();
  return configured || defaultAutonomyAuditLogPath;
}

// Append-only JSONL. Only the whitelisted fields below are written; result
// payloads and secret values never reach this log.
export function createAutonomyAuditLog(path = autonomyAuditLogPath()): AutonomyAuditLog {
  let directoryReady: Promise<void> | null = null;

  async function append(phase: 'decision' | 'result', entry: AutonomyAuditEntry): Promise<void> {
    try {
      if (!directoryReady) {
        directoryReady = mkdir(dirname(path), { recursive: true, mode: 0o700 }).then(() => undefined);
      }
      await directoryReady;
      const line = JSON.stringify({
        phase,
        timestamp: entry.timestamp,
        action: entry.action,
        requestId: entry.requestId,
        riskClass: entry.riskClass,
        decision: entry.decision,
        reason: entry.reason,
        fingerprint: entry.fingerprint,
        revision: entry.revision,
        actorType: entry.actorType ?? null,
        actorId: entry.actorId ?? null,
        actorLabel: entry.actorLabel ?? null,
        status: entry.status ?? null,
      });
      await appendFile(path, `${line}\n`, { mode: 0o600 });
    } catch (error) {
      console.error('autonomy audit log write failed:', error instanceof Error ? error.message : String(error));
    }
  }

  return {
    path,
    decision: entry => append('decision', entry),
    result: entry => append('result', entry),
  };
}
