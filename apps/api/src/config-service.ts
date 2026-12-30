import { HttpError } from './validation.ts';
import { assembleAllFiles } from './config-assembler.ts';
import { normalizeConfigBundle } from './config-validate.ts';
import { parseSeedFiles } from './config-seed.ts';
import type { ConfigBundle, ConfigCounts, ConfigFile, ConfigPersistence } from './config-store.ts';

export class ConfigService {
  private persistence: ConfigPersistence;

  constructor(persistence: ConfigPersistence) {
    this.persistence = persistence;
  }

  async getConfig(): Promise<ConfigBundle> {
    const bundle = await this.persistence.read();
    if (!bundle) throw new HttpError(404, 'OpenCode config has not been seeded.');
    return bundle;
  }

  async updateConfig(value: unknown, options: { replace?: boolean } = {}): Promise<{ config: ConfigBundle; counts: ConfigCounts }> {
    const bundle = normalizeConfigBundle(value);
    const result = await this.persistence.write(bundle, { replace: options.replace === true });
    const config = await this.getConfig();
    return { config, counts: result.counts };
  }

  async seed(value: unknown): Promise<{ counts: ConfigCounts }> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpError(400, 'Request body must be a JSON object.');
    }
    const input = value as { files?: unknown };
    if (!('files' in input)) throw new HttpError(400, 'files is required.');
    const bundle = parseSeedFiles(input.files);
    const result = await this.persistence.write(bundle, { replace: true });
    return { counts: result.counts };
  }

  async assembled(): Promise<{ files: ConfigFile[] }> {
    const bundle = await this.getConfig();
    return { files: assembleAllFiles(bundle) };
  }
}
