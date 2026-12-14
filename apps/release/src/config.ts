import { isAbsolute } from 'node:path';

export interface DevGraphConfig {
  host: string;
  user: string;
  sshKey: string;
  knownHosts: string;
  refreshScript: string;
}

export interface ReleaseConfig {
  token: string;
  host: string;
  port: number;
  workRoot: string;
  resultsRoot: string;
  repo: string;
  repoUrl: string;
  artifactRoot: string;
  devRoot: string;
  devPort: number;
  devHost: string;
  devAgentHostPort: number;
  devGraph: DevGraphConfig;
  prodRoot: string;
}

const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const SSH_HOST = /^[A-Za-z0-9][A-Za-z0-9.:-]*$/;
const SSH_USER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function positiveInt(value: string | undefined, fallback: number, field: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`${field} must be an integer between 1 and 65535.`);
  }
  return parsed;
}

function text(value: string | undefined, fallback: string, field: string, max = 200): string {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = value.trim();
  if (parsed.length > max || /\p{Cc}/u.test(parsed)) {
    throw new Error(`${field} must be 1-${max} characters without control characters.`);
  }
  return parsed;
}

function absolutePath(value: string | undefined, fallback: string, field: string): string {
  const parsed = text(value, fallback, field, 4096);
  if (!isAbsolute(parsed)) throw new Error(`${field} must be an absolute path.`);
  return parsed;
}

function loopbackHost(value: string | undefined): string {
  const host = text(value, '127.0.0.1', 'HOST');
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new Error('HOST must be a loopback address (127.0.0.1 or ::1).');
  }
  return host;
}

function hostName(value: string | undefined, fallback: string, field: string): string {
  const parsed = text(value, fallback, field, 253);
  if (!HOSTNAME.test(parsed)) {
    throw new Error(`${field} must be a hostname without a scheme, path, or control characters.`);
  }
  return parsed;
}

function sshHost(value: string | undefined, fallback: string, field: string): string {
  const parsed = text(value, fallback, field, 253);
  if (!SSH_HOST.test(parsed)) {
    throw new Error(`${field} must be a hostname or address without whitespace, options, or shell characters.`);
  }
  return parsed;
}

function sshUser(value: string | undefined, fallback: string, field: string): string {
  const parsed = text(value, fallback, field, 64);
  if (!SSH_USER.test(parsed)) {
    throw new Error(`${field} must be a user name without whitespace, options, or shell characters.`);
  }
  return parsed;
}

function repoUrl(value: string | undefined, fallback: string): string {
  const parsed = text(value, fallback, 'RELEASE_REPO_URL', 2048);
  let url: URL;
  try {
    url = new URL(parsed);
  } catch {
    throw new Error('RELEASE_REPO_URL must be a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('RELEASE_REPO_URL must use http or https.');
  }
  return parsed;
}

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
}

function assertDevPath(value: string, prodRoot: string, field: string): void {
  const forbidden = ['/srv/forge', '/var/lib/forge', '/etc/forge', prodRoot];
  for (const root of forbidden) {
    if (isWithin(value, root) || isWithin(root, value)) {
      throw new Error(`${field} must not overlap the production root ${root}.`);
    }
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ReleaseConfig {
  const token = text(env.RELEASE_SERVICE_TOKEN, '', 'RELEASE_SERVICE_TOKEN', 1024);
  if (!token) throw new Error('RELEASE_SERVICE_TOKEN is required.');
  const workRoot = absolutePath(env.RELEASE_WORK_ROOT, '/srv/forge-release', 'RELEASE_WORK_ROOT');
  const prodRoot = absolutePath(env.PROD_ROOT, '/srv/forge', 'PROD_ROOT');
  const devRoot = absolutePath(env.DEV_ROOT, '/srv/forge-dev', 'DEV_ROOT');
  const devGraph: DevGraphConfig = {
    host: sshHost(env.DEV_GRAPH_HOST, '192.168.1.10', 'DEV_GRAPH_HOST'),
    user: sshUser(env.DEV_GRAPH_USER, 'trent', 'DEV_GRAPH_USER'),
    sshKey: absolutePath(env.DEV_GRAPH_SSH_KEY, '/home/forge/.ssh/graph_db_ed25519', 'DEV_GRAPH_SSH_KEY'),
    knownHosts: absolutePath(env.DEV_GRAPH_KNOWN_HOSTS, '/home/forge/.ssh/known_hosts', 'DEV_GRAPH_KNOWN_HOSTS'),
    refreshScript: absolutePath(
      env.DEV_GRAPH_REFRESH_SCRIPT,
      '/srv/forge-release/app/scripts/refresh-dev.sh',
      'DEV_GRAPH_REFRESH_SCRIPT',
    ),
  };
  assertDevPath(devRoot, prodRoot, 'DEV_ROOT');
  assertDevPath(devGraph.sshKey, prodRoot, 'DEV_GRAPH_SSH_KEY');
  assertDevPath(devGraph.knownHosts, prodRoot, 'DEV_GRAPH_KNOWN_HOSTS');
  assertDevPath(devGraph.refreshScript, prodRoot, 'DEV_GRAPH_REFRESH_SCRIPT');
  return {
    token,
    host: loopbackHost(env.HOST),
    port: positiveInt(env.PORT, 3005, 'PORT'),
    workRoot,
    resultsRoot: absolutePath(env.RELEASE_RESULTS_ROOT, `${workRoot}/results`, 'RELEASE_RESULTS_ROOT'),
    repo: absolutePath(env.RELEASE_REPO, `${workRoot}/home-monitoring`, 'RELEASE_REPO'),
    repoUrl: repoUrl(env.RELEASE_REPO_URL, 'https://github.com/trentluce-personal/home-monitoring.git'),
    artifactRoot: absolutePath(env.RELEASE_ARTIFACT_ROOT, `${workRoot}/artifacts`, 'RELEASE_ARTIFACT_ROOT'),
    devRoot,
    devPort: positiveInt(env.DEV_PORT, 3101, 'DEV_PORT'),
    devHost: hostName(env.DEV_HOST, 'forge-dev.thelucelab.com', 'DEV_HOST'),
    devAgentHostPort: positiveInt(env.DEV_AGENT_HOST_PORT, 3004, 'DEV_AGENT_HOST_PORT'),
    devGraph,
    prodRoot,
  };
}
