import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { AgentHostConfig } from '../config.ts';
import { HttpError, json, readJson } from '../http.ts';
import { JobController } from './controller.ts';
import { JobFolders } from './folders.ts';
import { httpOpenCodeClient } from './opencode.ts';
import { JobStore } from './store.ts';

const GIB = 1024 ** 3;

/** Returns null unless central jobs are switched on. */
export function createJobController(config: AgentHostConfig): JobController | null {
  const jobs = config.centralJobs;
  if (!jobs) return null;
  const password = jobs.passwordFile ? readFileSync(jobs.passwordFile, 'utf8').trim() : jobs.password;
  if (!password) throw new Error('The central OpenCode server password is empty.');
  return new JobController({
    store: new JobStore(join(jobs.root, '.jobs')),
    folders: new JobFolders({
      root: jobs.root,
      repoCacheRoot: config.repoCacheRoot,
      githubToken: config.githubToken,
      minFreeDiskBytes: jobs.minFreeDiskGb * GIB,
      minFreeMemoryBytes: jobs.minFreeMemoryMb * 1024 ** 2,
    }),
    opencode: httpOpenCodeClient(jobs.url, password),
    maxWorking: jobs.maxWorking,
    stallMs: jobs.stallMinutes * 60_000,
  });
}

/** Handles `/jobs` routes; the caller has already checked the bearer token. */
export async function handleJobs(
  controller: JobController,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
): Promise<boolean> {
  const method = request.method ?? 'GET';
  if (path === '/jobs' && method === 'GET') {
    json(response, 200, { jobs: controller.list() });
    return true;
  }
  if (path === '/jobs' && method === 'POST') {
    json(response, 201, { job: await controller.create(await readJson(request) as object) });
    return true;
  }
  if (path === '/jobs/resume' && method === 'POST') {
    json(response, 200, { jobs: await controller.resumeInterrupted() });
    return true;
  }
  const match = /^\/jobs\/([A-Za-z0-9-]+)(?:\/(next|answer|done|cancel))?$/.exec(path);
  if (!match) return false;
  const [, id, action] = match as unknown as [string, string, string | undefined];
  if (method === 'GET' && !action) json(response, 200, { job: controller.get(id) });
  else if (method === 'POST' && action === 'next') json(response, 200, { job: await controller.doNext(id) });
  else if (method === 'POST' && action === 'done') json(response, 200, { job: await controller.done(id) });
  else if (method === 'POST' && action === 'cancel') json(response, 200, { job: await controller.cancel(id) });
  else if (method === 'POST' && action === 'answer') {
    const body = await readJson(request) as { text?: unknown } | null;
    json(response, 200, { job: await controller.answer(id, body?.text) });
  } else if (method === 'DELETE' && !action) {
    await controller.remove(id);
    response.writeHead(204);
    response.end();
  } else throw new HttpError(404, 'Not found.');
  return true;
}
