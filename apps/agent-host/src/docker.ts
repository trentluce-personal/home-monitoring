import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HttpError } from './http.ts';

const execFileAsync = promisify(execFile);

export interface ContainerSummary {
  id: string;
  name: string;
  state: string;
  labels: Record<string, string>;
}

export interface ContainerInfo {
  state: string;
  labels: Record<string, string>;
}

export class Docker {
  private readonly command: string;

  constructor(command = 'docker') {
    this.command = command;
  }

  async run(args: string[], timeout = 60_000): Promise<string> {
    try {
      const { stdout } = await execFileAsync(this.command, args, { timeout, maxBuffer: 8 * 1024 * 1024 });
      return stdout;
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
      if (failure.code === 'ENOENT') throw new HttpError(503, 'Docker is not available on this host.');
      if (failure.killed) throw new HttpError(504, 'Docker command timed out.');
      const detail = typeof failure.stderr === 'string'
        ? failure.stderr.trim().split('\n').filter(Boolean).pop()
        : undefined;
      throw new HttpError(502, detail ? `Docker command failed: ${detail}` : 'Docker command failed.');
    }
  }

  async available(): Promise<boolean> {
    try {
      await this.run(['version', '--format', '{{.Server.Version}}'], 10_000);
      return true;
    } catch {
      return false;
    }
  }

  async imageAvailable(image: string): Promise<boolean> {
    try {
      await this.run(['image', 'inspect', image], 10_000);
      return true;
    } catch (error) {
      if (error instanceof HttpError && error.status === 503) throw error;
      return false;
    }
  }

  async port(container: string, containerPort: number): Promise<number> {
    const output = await this.run(['port', container, `${containerPort}/tcp`], 10_000);
    const match = output.match(/127\.0\.0\.1:(\d+)/);
    if (!match) throw new HttpError(502, `Could not determine container port ${containerPort}.`);
    return Number(match[1]);
  }

  async ps(): Promise<ContainerSummary[]> {
    const output = await this.run([
      'ps', '-a', '--filter', 'label=forge.agent',
      '--format', '{{.ID}}|{{.Names}}|{{.State}}|{{.Label "forge.agent"}}|{{.Label "forge.agent.name"}}|{{.Label "forge.agent.repo"}}|{{.Label "forge.agent.branch"}}|{{.Label "forge.agent.repos"}}',
    ], 15_000).catch(() => '');
    const containers: ContainerSummary[] = [];
    for (const line of output.split('\n')) {
      if (!line.trim()) continue;
      const [id, name, state, agent, agentName, repo, branch, repos] = line.split('|');
      if (!id || !name || !state || !agent) continue;
      containers.push({
        id,
        name,
        state,
        labels: {
          'forge.agent': agent,
          ...(agentName ? { 'forge.agent.name': agentName } : {}),
          ...(repo ? { 'forge.agent.repo': repo } : {}),
          ...(branch ? { 'forge.agent.branch': branch } : {}),
          ...(repos ? { 'forge.agent.repos': repos } : {}),
        },
      });
    }
    return containers;
  }

  async inspect(container: string): Promise<ContainerInfo | null> {
    let output: string;
    try {
      output = await this.run(['inspect', '--format', '{{.State.Status}}|{{json .Config.Labels}}', container], 10_000);
    } catch (error) {
      if (error instanceof HttpError && error.status === 503) throw error;
      return null;
    }
    const separator = output.indexOf('|');
    if (separator < 0) return null;
    const state = output.slice(0, separator).trim();
    let labels: Record<string, string> = {};
    try {
      labels = JSON.parse(output.slice(separator + 1)) as Record<string, string>;
    } catch {
      labels = {};
    }
    return { state, labels };
  }
}
