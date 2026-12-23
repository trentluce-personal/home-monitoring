import { posix } from 'node:path';

export interface AgentHostConfig {
  token: string;
  host: string;
  port: number;
  image: string;
  workspaceRoot: string;
  repoCacheRoot: string;
  globalConfigRoot: string;
  memoryLimit: string;
  cpuLimit: string;
  pidsLimit: number;
  githubToken: string;
  model: string;
  defaultAgent: string;
  forgeMcpUrl?: string;
}

function positiveInt(value: string | undefined, fallback: number, field: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${field} must be a positive integer.`);
  return parsed;
}

function text(value: string | undefined, fallback: string, field: string): string {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = value.trim();
  if (parsed.length > 200 || /\p{Cc}/u.test(parsed)) {
    throw new Error(`${field} must be 1-200 characters without control characters.`);
  }
  return parsed;
}

function absolutePath(value: string | undefined, fallback: string, field: string): string {
  const parsed = value === undefined || value.trim() === '' ? fallback : value.trim();
  if (parsed.length > 1024 || /\p{Cc}/u.test(parsed)) {
    throw new Error(`${field} must be 1-1024 characters without control characters.`);
  }
  if (!parsed.startsWith('/')) throw new Error(`${field} must be an absolute path.`);
  return parsed.replace(/\/+$/, '') || '/';
}

function httpUrl(value: string | undefined, field: string): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = value.trim();
  if (parsed.length > 2048 || /\p{Cc}/u.test(parsed)) {
    throw new Error(`${field} must be 1-2048 characters without control characters.`);
  }
  let url: URL;
  try {
    url = new URL(parsed);
  } catch {
    throw new Error(`${field} must be a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${field} must use http or https.`);
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentHostConfig {
  const token = env.AGENT_HOST_TOKEN?.trim() ?? '';
  if (!token) throw new Error('AGENT_HOST_TOKEN is required.');
  const workspaceRoot = absolutePath(env.AGENT_WORKSPACE_ROOT, '/srv/agents', 'AGENT_WORKSPACE_ROOT');
  const repoCacheRoot = absolutePath(
    env.AGENT_REPO_CACHE,
    posix.join(workspaceRoot, '_cache'),
    'AGENT_REPO_CACHE',
  );
  if (repoCacheRoot === workspaceRoot) {
    throw new Error('AGENT_REPO_CACHE must not equal AGENT_WORKSPACE_ROOT.');
  }
  if (workspaceRoot.startsWith(repoCacheRoot === '/' ? '/' : `${repoCacheRoot}/`)) {
    throw new Error('AGENT_REPO_CACHE must not contain AGENT_WORKSPACE_ROOT.');
  }
  const defaultRepoCacheRoot = posix.join(workspaceRoot, '_cache');
  const home = env.HOME?.trim() || '/home/agent';
  const globalConfigRoot = absolutePath(
    env.AGENT_GLOBAL_CONFIG_ROOT,
    posix.join(home, '.config', 'opencode'),
    'AGENT_GLOBAL_CONFIG_ROOT',
  );
  if (
    repoCacheRoot.startsWith(workspaceRoot === '/' ? '/' : `${workspaceRoot}/`) &&
    repoCacheRoot !== defaultRepoCacheRoot
  ) {
    throw new Error(
      `AGENT_REPO_CACHE inside AGENT_WORKSPACE_ROOT must be exactly ${defaultRepoCacheRoot}.`,
    );
  }
  return {
    token,
    host: env.HOST?.trim() || '0.0.0.0',
    port: positiveInt(env.PORT, 3003, 'PORT'),
    image: env.AGENT_IMAGE?.trim() || 'forge-agent-runtime:latest',
    workspaceRoot,
    repoCacheRoot,
    globalConfigRoot,
    memoryLimit: env.AGENT_MEMORY_LIMIT?.trim() || '2g',
    cpuLimit: env.AGENT_CPU_LIMIT?.trim() || '1',
    pidsLimit: positiveInt(env.AGENT_PIDS_LIMIT, 512, 'AGENT_PIDS_LIMIT'),
    githubToken: env.GITHUB_TOKEN?.trim() || '',
    model: text(env.AGENT_MODEL, 'deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017', 'AGENT_MODEL'),
    defaultAgent: text(env.AGENT_DEFAULT_AGENT, 'dispatcher', 'AGENT_DEFAULT_AGENT'),
    forgeMcpUrl: httpUrl(env.FORGE_MCP_URL, 'FORGE_MCP_URL'),
  };
}
