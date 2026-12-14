import { classifyAttribution, type Attribution, type Neo4jProbe } from './attribution.ts';
import type { AlertRecord, AlertSink } from './alert.ts';
import type { WatchdogConfig, WatchdogMode } from './config.ts';
import type { StatusProbe } from './status.ts';
import { WatchdogStateMachine, type RecordResult, type WatchdogSnapshot } from './state-machine.ts';

export interface WatchdogDependencies {
  config: WatchdogConfig;
  probeStatus: () => Promise<StatusProbe>;
  probeNeo4j: () => Promise<Neo4jProbe>;
  alertSink: AlertSink;
  isKillSwitchOn: () => boolean;
  clock?: () => number;
  log?: (line: string) => void;
  startedAt?: number;
}

export interface TickResult {
  snapshot: WatchdogSnapshot;
  probe: StatusProbe;
  neo4j: Neo4jProbe | null;
  attribution: Attribution;
  killSwitch: boolean;
  alert: AlertRecord | null;
}

export class Watchdog {
  private readonly config: WatchdogConfig;
  private readonly probeStatus: () => Promise<StatusProbe>;
  private readonly probeNeo4j: () => Promise<Neo4jProbe>;
  private readonly alertSink: AlertSink;
  private readonly isKillSwitchOn: () => boolean;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly machine: WatchdogStateMachine;

  constructor(dependencies: WatchdogDependencies) {
    this.config = dependencies.config;
    this.probeStatus = dependencies.probeStatus;
    this.probeNeo4j = dependencies.probeNeo4j;
    this.alertSink = dependencies.alertSink;
    this.isKillSwitchOn = dependencies.isKillSwitchOn;
    this.clock = dependencies.clock ?? (() => Date.now());
    this.log = dependencies.log ?? (() => {});
    this.machine = new WatchdogStateMachine(
      {
        failureThreshold: this.config.failureThreshold,
        successThreshold: this.config.successThreshold,
        startupGraceMs: this.config.startupGraceMs,
      },
      dependencies.startedAt ?? this.clock(),
    );
  }

  async tick(): Promise<TickResult> {
    const now = this.clock();
    const probe = await this.probeStatus();
    const neo4j = probe.healthy ? null : await this.probeNeo4j();
    const attribution = classifyAttribution(probe, neo4j);
    const killSwitch = this.isKillSwitchOn();
    const result: RecordResult = this.machine.record(
      { healthy: probe.healthy, attribution: attribution.kind, reason: attribution.reason },
      now,
    );
    const mode: WatchdogMode = killSwitch ? 'observe' : this.config.mode;
    const alert = result.transition === 'unhealthy' || result.transition === 'recovered'
      ? this.buildAlert(result, probe, neo4j, attribution, killSwitch, mode, now)
      : null;
    if (alert !== null) await this.alertSink.emit(alert);
    this.log(
      `phase=${result.snapshot.phase} transition=${result.transition}`
      + ` healthy=${probe.healthy} reason=${probe.reason}`
      + ` attribution=${attribution.kind} killSwitch=${killSwitch} mode=${mode}`,
    );
    return {
      snapshot: result.snapshot,
      probe,
      neo4j,
      attribution,
      killSwitch,
      alert,
    };
  }

  private buildAlert(
    result: RecordResult,
    probe: StatusProbe,
    neo4j: Neo4jProbe | null,
    attribution: Attribution,
    killSwitch: boolean,
    mode: WatchdogMode,
    now: number,
  ): AlertRecord {
    return {
      at: new Date(now).toISOString(),
      level: result.transition === 'unhealthy' ? 'alert' : 'info',
      event: result.transition === 'unhealthy' ? 'watchdog.unhealthy' : 'watchdog.recovered',
      phase: result.snapshot.phase,
      transition: result.transition,
      mode,
      killSwitch,
      attribution: result.transition === 'unhealthy' ? attribution.kind : null,
      rollbackCandidate: result.transition === 'unhealthy' && attribution.kind === 'app-or-tunnel',
      executed: false,
      reason: attribution.reason,
      consecutiveFailures: result.snapshot.consecutiveFailures,
      consecutiveSuccesses: result.snapshot.consecutiveSuccesses,
      status: {
        reachable: probe.reachable,
        httpStatus: probe.httpStatus,
        ok: probe.body?.ok ?? null,
        store: probe.body?.store ?? null,
        graph: probe.body?.graph ?? null,
        environment: probe.body?.environment ?? null,
        reason: probe.reason,
      },
      neo4j: neo4j === null ? null : { healthy: neo4j.healthy, detail: neo4j.detail },
    };
  }
}
