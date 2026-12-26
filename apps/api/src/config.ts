export type AutonomyActionKey =
  | 'release.build'
  | 'release.promote'
  | 'release.rollback'
  | 'host.restart'
  | 'backlog.write'
  | 'secret.read';

export const autonomyActionKeys: readonly AutonomyActionKey[] = [
  'release.build',
  'release.promote',
  'release.rollback',
  'host.restart',
  'backlog.write',
  'secret.read',
];

export interface AutonomyConfig {
  mode: boolean;
  killSwitch: boolean;
  actions: Record<AutonomyActionKey, boolean>;
}

const actionFlags: Record<AutonomyActionKey, string> = {
  'release.build': 'AUTONOMY_RELEASE_BUILD',
  'release.promote': 'AUTONOMY_RELEASE_PROMOTE',
  'release.rollback': 'AUTONOMY_RELEASE_ROLLBACK',
  'host.restart': 'AUTONOMY_HOST_RESTART',
  'backlog.write': 'AUTONOMY_BACKLOG_WRITE',
  'secret.read': 'AUTONOMY_SECRET_READ',
};

export function truthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  return ['on', 'true', '1', 'yes', 'enabled'].includes(value.trim().toLowerCase());
}

export function parseAutonomyConfig(env: NodeJS.ProcessEnv = process.env): AutonomyConfig {
  const actions = {} as Record<AutonomyActionKey, boolean>;
  for (const action of autonomyActionKeys) {
    actions[action] = truthyFlag(env[actionFlags[action]]);
  }
  return {
    mode: truthyFlag(env.AUTONOMY_MODE),
    killSwitch: truthyFlag(env.AUTONOMY_KILL_SWITCH),
    actions,
  };
}
