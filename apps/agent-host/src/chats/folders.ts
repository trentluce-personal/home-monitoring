import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { freemem } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from '../http.ts';
import type { TaskRepo, TaskSpec } from './types.ts';

const run = promisify(execFile);
const META = '.forge-task.json';
const QUARANTINE = '.quarantine';

export interface TaskFoldersOptions {
  root: string;
  /** Bare mirrors used to speed up clones; optional. */
  repoCacheRoot?: string;
  githubToken?: string;
  gitBase?: string;
  minFreeDiskBytes?: number;
  minFreeMemoryBytes?: number;
}

export const taskBranch = (task: Pick<TaskSpec, 'taskId' | 'slug'>): string => `agent/${task.taskId}/${task.slug}`;

interface Marker {
  taskId: string;
  slug: string;
  owner: string;
  ready: boolean;
  repos: TaskRepo[];
}

export class TaskFolders {
  private readonly options: TaskFoldersOptions;

  constructor(options: TaskFoldersOptions) {
    this.options = options;
  }

  /** A directory of the chat's own; task folders sit beside it. */
  async chatDirectory(chatId: string): Promise<string> {
    const directory = join(this.options.root, '.chats', chatId);
    await mkdir(directory, { recursive: true });
    return directory;
  }

  /** Returns a reason to hold new turns, or null when there is room. */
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

  private async marker(folder: string): Promise<Marker | null> {
    return readFile(join(folder, META), 'utf8').then(text => JSON.parse(text) as Marker).catch(() => null);
  }

  /** The folder of a task, whichever chat made it and whatever slug it used. */
  async find(taskId: string): Promise<{ folder: string; marker: Marker } | null> {
    await mkdir(this.options.root, { recursive: true });
    for (const name of await readdir(this.options.root)) {
      if (!name.startsWith(`${taskId}-`)) continue;
      const folder = join(this.options.root, name);
      const marker = await this.marker(folder);
      if (marker?.taskId === taskId && marker.owner === `task:${taskId}`) return { folder, marker };
    }
    return null;
  }

  private async writeMarker(folder: string, marker: Marker): Promise<void> {
    const content = JSON.stringify({ ...marker, branch: taskBranch(marker) }, null, 2);
    await writeFile(join(folder, META), `${content}\n`, { mode: 0o600 });
  }

  private async clone(folder: string, repo: TaskRepo, branch: string): Promise<void> {
    const path = join(folder, repo.name);
    const base = this.options.gitBase ?? 'https://github.com';
    const mirror = this.options.repoCacheRoot ? join(this.options.repoCacheRoot, `${repo.fullName}.git`) : null;
    await this.git([
      'clone', '--quiet', '--branch', repo.baseBranch,
      // --dissociate copies the objects, so a pruned mirror cannot break a task.
      ...(mirror && existsSync(mirror) ? ['--reference-if-able', mirror, '--dissociate'] : []),
      `${base}/${repo.fullName}.git`, path,
    ]);
    const remote = await this.git(['-C', path, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`]);
    await this.git(['-C', path, 'switch', '--quiet', '-c', branch,
      ...(remote ? ['--track', `origin/${branch}`] : ['--no-track', `origin/${repo.baseBranch}`])]);
  }

  private failure(error: unknown): HttpError {
    if (error instanceof HttpError) return error;
    let detail = String((error as { stderr?: string }).stderr || (error as Error).message);
    if (this.options.githubToken) detail = detail.replaceAll(this.options.githubToken, '***');
    return new HttpError(502, `Could not prepare the task folder: ${detail.trim().slice(-400)}`);
  }

  /**
   * Returns the task's folder, creating it on the task branch if needed. A
   * finished folder is reused as it is. A half-made one is moved aside, never
   * deleted; a folder that was not made here is left alone.
   */
  async prepare(task: TaskSpec): Promise<string> {
    const found = await this.find(task.taskId);
    const folder = found?.folder ?? join(this.options.root, `${task.taskId}-${task.slug}`);
    if (found?.marker.ready) {
      // Another chat may bring a repository the task did not have yet.
      for (const repo of task.repos) {
        const path = join(folder, repo.name);
        if (existsSync(path)) continue;
        try {
          await this.clone(folder, repo, taskBranch(found.marker));
        } catch (error) {
          await rm(path, { recursive: true, force: true });
          throw this.failure(error);
        }
        found.marker.repos.push(repo);
        await this.writeMarker(folder, found.marker);
      }
      return folder;
    }
    if (existsSync(folder)) {
      if (!found) {
        throw new HttpError(409, `The task folder already exists and was not made here: ${folder}. `
          + 'It was left untouched; move it aside, then send the message again.');
      }
      await this.quarantine(folder);
    }
    await mkdir(folder);
    const marker: Marker = {
      taskId: task.taskId, slug: task.slug, owner: `task:${task.taskId}`, ready: false, repos: task.repos,
    };
    try {
      await this.writeMarker(folder, marker);
      for (const repo of task.repos) await this.clone(folder, repo, taskBranch(task));
      await this.writeMarker(folder, { ...marker, ready: true });
      return folder;
    } catch (error) {
      // Only this attempt's own clones are here; nothing has run in them.
      await rm(folder, { recursive: true, force: true });
      throw this.failure(error);
    }
  }

  private async quarantine(folder: string): Promise<void> {
    const kept = `${QUARANTINE}/${basename(folder)}-${Date.now()}-${randomBytes(3).toString('hex')}`;
    await mkdir(join(this.options.root, QUARANTINE), { recursive: true });
    await rename(folder, join(this.options.root, kept));
    console.warn(`agent-host kept an unfinished task folder in ${kept}`);
  }

  /** Lists what would be lost by deleting the folder; empty means safe. */
  private async unsavedWork(folder: string, repos: TaskRepo[]): Promise<string[]> {
    const problems: string[] = [];
    const known = new Set([META, ...repos.map(repo => repo.name)]);
    for (const name of await readdir(folder)) {
      if (!known.has(name)) problems.push(`${name}: file outside the repositories`);
    }
    for (const repo of repos) {
      const path = join(folder, repo.name);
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

  async remove(taskId: string): Promise<void> {
    const found = await this.find(taskId);
    if (!found) throw new HttpError(404, 'Task folder not found.');
    const problems = await this.unsavedWork(found.folder, found.marker.repos);
    if (problems.length) throw new HttpError(409, `Folder kept. ${problems.join('; ')}.`);
    await rm(found.folder, { recursive: true, force: true });
  }
}
