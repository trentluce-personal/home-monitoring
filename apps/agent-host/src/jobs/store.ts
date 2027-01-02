import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Job } from './types.ts';

/** One JSON file per job, replaced atomically so a crash cannot truncate it. */
export class JobStore {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  async load(): Promise<Job[]> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const jobs: Job[] = [];
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      try {
        jobs.push(JSON.parse(await readFile(join(this.directory, name), 'utf8')) as Job);
      } catch (error) {
        console.error(`agent-host could not read job record ${name}:`, (error as Error).message);
      }
    }
    return jobs;
  }

  async save(job: Job): Promise<void> {
    const temporary = join(this.directory, `.${job.id}.${randomBytes(4).toString('hex')}.tmp`);
    await writeFile(temporary, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, join(this.directory, `${job.id}.json`));
  }

  async remove(id: string): Promise<void> {
    await rm(join(this.directory, `${id}.json`), { force: true });
  }
}
