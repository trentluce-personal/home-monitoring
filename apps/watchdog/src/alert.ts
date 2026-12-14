import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AttributionKind } from './attribution.ts';
import type { WatchdogMode } from './config.ts';
import type { Transition, WatchdogPhase } from './state-machine.ts';

export interface AlertStatus {
  reachable: boolean;
  httpStatus: number | null;
  ok: boolean | null;
  store: string | null;
  graph: string | null;
  environment: string | null;
  reason: string;
}

export interface AlertRecord {
  at: string;
  level: 'alert' | 'info';
  event: 'watchdog.unhealthy' | 'watchdog.recovered';
  phase: WatchdogPhase;
  transition: Transition;
  mode: WatchdogMode;
  killSwitch: boolean;
  attribution: AttributionKind | null;
  rollbackCandidate: boolean;
  executed: false;
  reason: string;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  status: AlertStatus;
  neo4j: { healthy: boolean; detail: string } | null;
}

export interface AlertSink {
  emit(record: AlertRecord): Promise<void>;
}

export interface AlertSinkOptions {
  logFile?: string | null;
  write?: (line: string) => void;
}

export function createAlertSink(options: AlertSinkOptions = {}): AlertSink {
  const write = options.write ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  return {
    async emit(record: AlertRecord): Promise<void> {
      const line = JSON.stringify(record);
      write(line);
      if (options.logFile) {
        try {
          await mkdir(dirname(options.logFile), { recursive: true });
          await appendFile(options.logFile, `${line}\n`, { mode: 0o600 });
        } catch (error) {
          process.stderr.write(`watchdog: could not write alert log: ${(error as Error).message}\n`);
        }
      }
    },
  };
}
