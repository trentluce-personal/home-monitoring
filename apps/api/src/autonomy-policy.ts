import {
  parseAutonomyConfig,
  type AutonomyActionKey,
  type AutonomyConfig,
} from './config.ts';

export type { AutonomyActionKey, AutonomyConfig } from './config.ts';

export type RiskClass = 'R0' | 'R1' | 'R2' | 'R3';
export type AutonomyDecision = 'auto' | 'owner';
export type AutonomyAction = AutonomyActionKey;

export interface AutonomyActor {
  type: string;
  id: string;
  label: string;
}

export interface AutonomyContext {
  fingerprint?: string | null;
  revision?: string | null;
  host?: string | null;
  unit?: string | null;
  [key: string]: unknown;
}

export interface AutonomyResult {
  riskClass: RiskClass;
  decision: AutonomyDecision;
  reason: string;
  ttlMs: number;
  fingerprint: string | null;
  revision: string | null;
}

export interface AutonomyPolicy {
  readonly config: AutonomyConfig;
  decide(action: string, actor: AutonomyActor, context?: AutonomyContext): AutonomyResult;
}

interface ActionRule {
  riskClass: RiskClass;
  requiresApproval: boolean;
  ttlMs: number;
  requiresDevSecretsIsolation?: boolean;
  guard?: (context: AutonomyContext) => string | null;
}

export const autoApprovalTtlMs = 5 * 60 * 1000;
export const ownerApprovalTtlMs = 24 * 60 * 60 * 1000;

export const autoRestartUnits: ReadonlySet<string> = new Set([
  'forge-mcp-dev.service',
  'forge-agent-host-dev.service',
]);

export const neverAutoRestartUnits: ReadonlySet<string> = new Set([
  'forge-mcp.service',
  'forge-dev.service',
  'agent-host.service',
  'docker.service',
  'docker.socket',
  'ssh.service',
  'sshd.service',
  'forge-hostops.service',
]);

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function isHostRestartAutoEligible(unit: string): boolean {
  if (neverAutoRestartUnits.has(unit)) return false;
  return autoRestartUnits.has(unit);
}

function devGuard(context: AutonomyContext): string | null {
  if (!text(context.fingerprint)) return 'A dev status fingerprint is required before auto-approval.';
  return null;
}

function hostRestartGuard(context: AutonomyContext): string | null {
  const host = text(context.host);
  const unit = text(context.unit);
  if (!host || !unit) return 'Host and unit are required before auto-approval.';
  if (neverAutoRestartUnits.has(unit)) return `Unit ${unit} is never auto-restartable.`;
  if (!isHostRestartAutoEligible(unit)) return `Unit ${unit} is outside the auto-restart allowlist.`;
  if (!text(context.fingerprint)) return 'A unit fingerprint is required before auto-approval.';
  return null;
}

const registry: Record<AutonomyActionKey, ActionRule> = {
  'release.build': { riskClass: 'R1', requiresApproval: false, ttlMs: 0 },
  'release.deploy-dev': { riskClass: 'R1', requiresApproval: false, ttlMs: 0 },
  'release.promote': { riskClass: 'R2', requiresApproval: true, ttlMs: ownerApprovalTtlMs },
  'release.rollback': { riskClass: 'R2', requiresApproval: true, ttlMs: ownerApprovalTtlMs },
  'dev.up': {
    riskClass: 'R1',
    requiresApproval: true,
    ttlMs: autoApprovalTtlMs,
    requiresDevSecretsIsolation: true,
    guard: devGuard,
  },
  'dev.down': {
    riskClass: 'R1',
    requiresApproval: true,
    ttlMs: autoApprovalTtlMs,
    requiresDevSecretsIsolation: true,
    guard: devGuard,
  },
  'dev.refresh': {
    riskClass: 'R1',
    requiresApproval: true,
    ttlMs: autoApprovalTtlMs,
    requiresDevSecretsIsolation: true,
    guard: devGuard,
  },
  'host.restart': {
    riskClass: 'R1',
    requiresApproval: true,
    ttlMs: autoApprovalTtlMs,
    guard: hostRestartGuard,
  },
  'backlog.write': { riskClass: 'R1', requiresApproval: false, ttlMs: 0 },
  'secret.read': { riskClass: 'R0', requiresApproval: false, ttlMs: 0 },
};

export function riskClassFor(action: string): RiskClass {
  return (registry as Record<string, ActionRule | undefined>)[action]?.riskClass ?? 'R3';
}

export function createAutonomyPolicy(
  env: NodeJS.ProcessEnv = process.env,
  config: AutonomyConfig = parseAutonomyConfig(env),
): AutonomyPolicy {
  return {
    config,
    decide(action, actor, context = {}) {
      const fingerprint = text(context.fingerprint);
      const revision = text(context.revision);
      const rule = (registry as Record<string, ActionRule | undefined>)[action];
      if (!rule) {
        return {
          riskClass: 'R3',
          decision: 'owner',
          reason: `Unknown action ${action} requires owner approval.`,
          ttlMs: ownerApprovalTtlMs,
          fingerprint,
          revision,
        };
      }
      const base = {
        riskClass: rule.riskClass,
        ttlMs: rule.ttlMs,
        fingerprint,
        revision,
      };
      if (!rule.requiresApproval) {
        return {
          ...base,
          decision: 'auto',
          reason: `${action} has no approval gate.`,
        };
      }
      if (rule.riskClass !== 'R0' && rule.riskClass !== 'R1') {
        return {
          ...base,
          decision: 'owner',
          reason: `${rule.riskClass} actions require owner approval.`,
        };
      }
      if (actor.type !== 'token') {
        return {
          ...base,
          decision: 'owner',
          reason: 'Only agent token requests can be auto-approved; owner requests keep the pending path.',
        };
      }
      if (config.killSwitch) {
        return {
          ...base,
          decision: 'owner',
          reason: 'The autonomy kill switch is on.',
        };
      }
      if (!config.mode) {
        return {
          ...base,
          decision: 'owner',
          reason: 'AUTONOMY_MODE is not on.',
        };
      }
      if (!config.actions[action as AutonomyActionKey]) {
        return {
          ...base,
          decision: 'owner',
          reason: `Autonomy is disabled for ${action}.`,
        };
      }
      if (rule.requiresDevSecretsIsolation && !config.devSecretsIsolated) {
        return {
          ...base,
          decision: 'owner',
          reason: 'Dev secrets isolation prerequisite is not met (AUTONOMY_DEV_SECRETS_ISOLATED).',
        };
      }
      const rejection = rule.guard?.(context) ?? null;
      if (rejection) {
        return {
          ...base,
          decision: 'owner',
          reason: rejection,
        };
      }
      return {
        ...base,
        decision: 'auto',
        reason: `${rule.riskClass} ${action} auto-approved by policy.`,
      };
    },
  };
}
