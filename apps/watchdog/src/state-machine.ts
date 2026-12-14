import type { AttributionKind } from './attribution.ts';

export type WatchdogPhase = 'starting' | 'healthy' | 'unhealthy';
export type Transition = 'none' | 'healthy' | 'unhealthy' | 'recovered';

export interface Thresholds {
  failureThreshold: number;
  successThreshold: number;
  startupGraceMs: number;
}

export interface ProbeResult {
  healthy: boolean;
  attribution: AttributionKind;
  reason: string;
}

export interface WatchdogSnapshot {
  phase: WatchdogPhase;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  startedAt: number;
  lastProbeAt: number | null;
  lastTransitionAt: number;
  graceActive: boolean;
  lastProbe: ProbeResult | null;
}

export interface RecordResult {
  snapshot: WatchdogSnapshot;
  transition: Transition;
}

export class WatchdogStateMachine {
  private readonly thresholds: Thresholds;
  private readonly startedAt: number;
  private phase: WatchdogPhase = 'starting';
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private lastProbeAt: number | null = null;
  private lastTransitionAt: number;
  private lastProbe: ProbeResult | null = null;

  constructor(thresholds: Thresholds, startedAt: number) {
    this.thresholds = thresholds;
    this.startedAt = startedAt;
    this.lastTransitionAt = startedAt;
  }

  graceActive(now: number): boolean {
    return now - this.startedAt < this.thresholds.startupGraceMs;
  }

  snapshot(now: number): WatchdogSnapshot {
    return {
      phase: this.phase,
      consecutiveFailures: this.consecutiveFailures,
      consecutiveSuccesses: this.consecutiveSuccesses,
      startedAt: this.startedAt,
      lastProbeAt: this.lastProbeAt,
      lastTransitionAt: this.lastTransitionAt,
      graceActive: this.graceActive(now),
      lastProbe: this.lastProbe,
    };
  }

  record(probe: ProbeResult, now: number): RecordResult {
    this.lastProbeAt = now;
    this.lastProbe = probe;
    if (probe.healthy) {
      this.consecutiveSuccesses += 1;
      this.consecutiveFailures = 0;
    } else {
      this.consecutiveFailures += 1;
      this.consecutiveSuccesses = 0;
    }
    const transition = this.evaluate(now);
    return { snapshot: this.snapshot(now), transition };
  }

  private evaluate(now: number): Transition {
    const grace = this.graceActive(now);
    if (this.phase === 'starting') {
      if (this.consecutiveSuccesses >= this.thresholds.successThreshold) {
        return this.transitionTo('healthy', now);
      }
      if (!grace && this.consecutiveFailures >= this.thresholds.failureThreshold) {
        return this.transitionTo('unhealthy', now);
      }
      return 'none';
    }
    if (this.phase === 'healthy') {
      if (this.consecutiveFailures >= this.thresholds.failureThreshold) {
        return this.transitionTo('unhealthy', now);
      }
      return 'none';
    }
    if (this.consecutiveSuccesses >= this.thresholds.successThreshold) {
      return this.transitionTo('healthy', now);
    }
    return 'none';
  }

  private transitionTo(phase: WatchdogPhase, now: number): Transition {
    const previous = this.phase;
    this.phase = phase;
    this.lastTransitionAt = now;
    if (phase === 'healthy') return previous === 'unhealthy' ? 'recovered' : 'healthy';
    return 'unhealthy';
  }
}
