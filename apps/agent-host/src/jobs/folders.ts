import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { freemem } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from '../http.ts';
import type { Job } from './types.ts';

const run = promisify(execFile);
const META = '.forge-task.json';
const QUARANTINE = '.quarantine';

export interface JobFoldersOptions {
  root: string;
  /** Bare mirrors used to speed up clones; optional. */
  repoCacheRoot?: string;
  githubToken?: string;
  gitBase?: string;
  minFreeDiskBytes?: number;
  minFreeMemoryBytes?: number;
}

export const taskBranch = (job: Pick<Job, 'taskId' | 'slug'>): string => `agent/${job.taskId}/${job.slug}`;

export class JobFolders {
  private readonly options: JobFoldersOptions;

  constructor(options: JobFoldersOptions) {
    this.options = options;
  }

  rootFor(taskId: string, slug: string): string {
    return join(this.options.root, `${taskId}-${slug}`);
  }

  /** Returns a reason to hold new jobs, or null when there is room. */
  async shortage(): Promise<string | null> {
    await mkdir(this.options.root, { recursive: true });
    const disk = await statfs(this.options.root);
    if (disk.bavail * disk.bsize < (this.options.minFreeDiskBytes ?? 0)) return 'Waiting for free disk space.';
    if (freemem() < (this.options.minFreeMemoryBytes ?? 0)) return 'Waiting for free memory.';
    return null;
  }

  private env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const base = this.options.gitBase ?? 'https://github.com';
    if (this.options.githubToken && base.startsWith('https://')) {
      // Passed through the environment: never in argv or the clone's config.
      const basic = Buffer.from(`x-access-token:${this.options.githubToken}`).toString('base64');
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = `http.${base}/.extraheader`;
      env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
    }
    return env;
  }

  private async git(args: string[]): Promise<string> {
    const { stdout } = await run('git', args, { env: this.env(), timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.trim();
  }

  /**
   * Moves aside a folder an earlier job setup left behind (a restart, or a lost
   * record). It may hold work, so it is never deleted. Folders without a job
   * marker belong to someone else and are left where they are.
   */
  private async quarantine(root: string): Promise<string | null> {
    if (!existsSync(root)) return null;
    const owner = await readFile(join(root, META), 'utf8')
      .then(text => String((JSON.parse(text) as { owner?: unknown }).owner ?? ''))
      .catch(() => '');
    if (!owner.startsWith('job:')) {
      throw new HttpError(409, `The task folder already exists and was not made by a job: ${root}. `
        + 'It was left untouched; move it aside, then answer this job to retry.');
    }
    const kept = `${QUARANTINE}/${basename(root)}-${Date.now()}-${randomBytes(3).toString('hex')}`;
    await mkdir(join(this.options.root, QUARANTINE), { recursive: true });
    await rename(root, join(this.options.root, kept));
    console.warn(`agent-host kept an earlier task folder in ${kept}`);
    return kept;
  }

  /**
   * Creates the task folder with an independent clone per repo on the task
   * branch. Returns where an earlier folder was moved, if there was one.
   */
  async prepare(job: Job): Promise<string | null> {
    await mkdir(this.options.root, { recursive: true });
    const branch = taskBranch(job);
    const meta = join(job.root, META);
    const owner = `job:${job.id}`;
    const kept = await this.quarantine(job.root);
    // Fails if the folder exists: never adopt or overwrite another writer's files.
    try {
      await mkdir(job.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new HttpError(409, `The task folder already exists: ${job.root}`);
    }
    try {
      await writeFile(meta, `${JSON.stringify({
        taskId: job.taskId,
        slug: job.slug,
        branch,
        owner,
        status: 'active',
        createdAt: job.createdAt,
        repos: job.repos.map(repo => ({ ...repo, branch, path: join(job.root, repo.name) })),
      }, null, 2)}\n`, { mode: 0o600 });
      for (const repo of job.repos) {
        const path = join(job.root, repo.name);
        const mirror = this.options.repoCacheRoot
          ? join(this.options.repoCacheRoot, `${repo.fullName}.git`)
          : null;
        await this.git([
          'clone', '--quiet', '--branch', repo.baseBranch,
          // --dissociate copies the objects, so a pruned mirror cannot break a job.
          ...(mirror && existsSync(mirror) ? ['--reference-if-able', mirror, '--dissociate'] : []),
          `${this.options.gitBase ?? 'https://github.com'}/${repo.fullName}.git`, path,
        ]);
        const remote = await this.git(['-C', path, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`]);
        await this.git(['-C', path, 'switch', '--quiet', '-c', branch,
          ...(remote ? ['--track', `origin/${branch}`] : ['--no-track', `origin/${repo.baseBranch}`])]);
      }
      return kept;
    } catch (error) {
      // Only this attempt's own clones are here; nothing has run in them.
      await rm(job.root, { recursive: true, force: true });
      if (error instanceof HttpError) throw error;
      const detail = String((error as { stderr?: string }).stderr || (error as Error).message);
      const token = this.options.githubToken;
      throw new HttpError(502, `Could not prepare the task folder: ${
        (token ? detail.replaceAll(token, '***') : detail).trim().slice(-400)}`);
    }
  }

  /** Lists what would be lost by deleting the folder; empty means safe. */
  async unsavedWork(job: Job): Promise<string[]> {
    if (!existsSync(job.root)) return [];
    const problems: string[] = [];
    const known = new Set([META, ...job.repos.map(repo => repo.name)]);
    for (const name of await readdir(job.root)) {
      if (!known.has(name)) problems.push(`${name}: file outside the repositories`);
    }
    for (const repo of job.repos) {
      const path = join(job.root, repo.name);
      if (!existsSync(path)) continue;
      try {
        if (await this.git(['-C', path, 'status', '--porcelain'])) problems.push(`${repo.name}: uncommitted changes`);
        if (await this.git(['-C', path, 'stash', 'list'])) problems.push(`${repo.name}: stashed changes`);
        if (await this.git(['-C', path, 'rev-list', '--max-count=1', 'HEAD', '--branches', '--not', '--remotes'])) {
          problems.push(`${repo.name}: unpushed commits`);
        }
      } catch {
        problems.push(`${repo.name}: could not be checked`);
      }
    }
    return problems;
  }

  async remove(job: Job): Promise<void> {
    if (job.root !== this.rootFor(job.taskId, job.slug)) {
      throw new HttpError(409, 'The task folder is outside the job root.');
    }
    const problems = await this.unsavedWork(job);
    if (problems.length) throw new HttpError(409, `Folder kept. ${problems.join('; ')}.`);
    await rm(job.root, { recursive: true, force: true });
  }
}
