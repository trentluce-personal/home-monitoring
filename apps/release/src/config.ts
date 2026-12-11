import { isAbsolute } from 'node:path';

export interface ReleaseConfig {
  token: string;
  host: string;
  port: number;
  workRoot: string;
  repo: string;
  repoUrl: string;
  artifactRoot: string;
  devRoot: string;
  prodRoot: string;
  sudoPassword: string;
}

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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ReleaseConfig {
  const token = text(env.RELEASE_SERVICE_TOKEN, '', 'RELEASE_SERVICE_TOKEN', 1024);
  if (!token) throw new Error('RELEASE_SERVICE_TOKEN is required.');
  const sudoPassword = env.APP_HOST_SUDO_PASSWORD ?? '';
  if (sudoPassword === '') throw new Error('APP_HOST_SUDO_PASSWORD is required.');
  const workRoot = absolutePath(env.RELEASE_WORK_ROOT, '/srv/forge-release', 'RELEASE_WORK_ROOT');
  return {
    token,
    host: loopbackHost(env.HOST),
    port: positiveInt(env.PORT, 3005, 'PORT'),
    workRoot,
    repo: absolutePath(env.RELEASE_REPO, `${workRoot}/home-monitoring`, 'RELEASE_REPO'),
    repoUrl: repoUrl(env.RELEASE_REPO_URL, 'https://github.com/trentluce-personal/home-monitoring.git'),
    artifactRoot: absolutePath(env.RELEASE_ARTIFACT_ROOT, `${workRoot}/artifacts`, 'RELEASE_ARTIFACT_ROOT'),
    devRoot: absolutePath(env.DEV_ROOT, '/srv/forge-dev', 'DEV_ROOT'),
    prodRoot: absolutePath(env.PROD_ROOT, '/srv/forge', 'PROD_ROOT'),
    sudoPassword,
  };
}
