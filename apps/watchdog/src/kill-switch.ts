import { existsSync } from 'node:fs';

export interface KillSwitchConfig {
  killSwitchEnv: boolean;
  killSwitchFile: string | null;
}

export function createKillSwitchCheck(
  config: KillSwitchConfig,
  fileExists: (path: string) => boolean = existsSync,
): () => boolean {
  return () => {
    if (config.killSwitchEnv) return true;
    return config.killSwitchFile !== null && fileExists(config.killSwitchFile);
  };
}
