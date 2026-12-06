export interface AgentHostConfig {
  token: string;
  host: string;
  port: number;
  image: string;
  workspaceRoot: string;
  memoryLimit: string;
  cpuLimit: string;
  pidsLimit: number;
  githubToken: string;
}

function positiveInt(value: string | undefined, fallback: number, field: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${field} must be a positive integer.`);
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentHostConfig {
  const token = env.AGENT_HOST_TOKEN?.trim() ?? '';
  if (!token) throw new Error('AGENT_HOST_TOKEN is required.');
  return {
    token,
    host: env.HOST?.trim() || '0.0.0.0',
    port: positiveInt(env.PORT, 3003, 'PORT'),
    image: env.AGENT_IMAGE?.trim() || 'forge-agent-runtime:latest',
    workspaceRoot: env.AGENT_WORKSPACE_ROOT?.trim() || '/srv/agents',
    memoryLimit: env.AGENT_MEMORY_LIMIT?.trim() || '2g',
    cpuLimit: env.AGENT_CPU_LIMIT?.trim() || '1',
    pidsLimit: positiveInt(env.AGENT_PIDS_LIMIT, 512, 'AGENT_PIDS_LIMIT'),
    githubToken: env.GITHUB_TOKEN?.trim() || '',
  };
}
