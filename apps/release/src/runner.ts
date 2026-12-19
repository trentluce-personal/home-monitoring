import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readlink, readdir, mkdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReleaseConfig } from './config.ts';
import { HttpError } from './http.ts';

const SCRIPTS = fileURLToPath(new URL('../scripts', import.meta.url));
const ARTIFACT_ID = /^[a-f0-9]{64}$/;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9._/@^~{}-]*$/;
const BACKUP_NAME = /^[0-9A-Za-z]+\.tar\.gz$/;
const OUTPUT_LIMIT = 256 * 1024;
const DEV_STATUS_TIMEOUT = 30_000;
const DEV_MUTATION_TIMEOUT = 10 * 60 * 1000;

interface ArtifactManifest {
  id?: string;
  revision?: string;
  generatedAt?: string;
  agentImage?: { id?: string } | null;
  [key: string]: unknown;
}

export interface ArtifactSummary {
  id: string;
  revision: string;
  createdAt: string;
  agentImage: string | null;
}

export interface BackupSummary {
  path: string;
  createdAt: string;
  size: number;
}

export interface DevState {
  currentArtifact: string | null;
  status: unknown;
  evidence: unknown;
}

export interface ProdState {
  currentUi: string | null;
  revision: string | null;
  status: unknown;
  lastBackup: BackupSummary | null;
}

export interface StatusResult {
  dev: DevState;
  prod: ProdState;
  artifacts: ArtifactSummary[];
  backups: BackupSummary[];
}

export interface ArtifactResult {
  manifest: unknown;
  evidence: unknown;
}

export interface BuildResult {
  artifactId: string;
  revision: string;
  manifest: unknown;
}

export interface DeployResult {
  artifactId: string;
  current: string;
  evidence: unknown;
  status: unknown;
}

export interface PromoteResult {
  artifactId: string;
  uiId: string;
  backup: string;
  status: unknown;
  verified: boolean;
}

export interface RollbackResult {
  backup: string;
  restored: string;
  status: unknown;
}

export interface DevUnitState {
  loadState: string;
  activeState: string;
  subState: string;
}

export interface DevAppStatus {
  ok: boolean | null;
  store: string | null;
  graph: string | null;
  environment: string | null;
}

export interface DevStatus {
  artifactId: string | null;
  evidenceAt: string | null;
  units: Record<string, DevUnitState>;
  app: DevAppStatus;
  checkedAt: string;
}

export interface DevStatusResult {
  dev: DevStatus;
  fingerprint: string;
}

export interface DevActionResult extends DevStatusResult {
  action: 'dev-up' | 'dev-down' | 'dev-refresh';
  [key: string]: unknown;
}

export interface ReleaseRunnerOptions {
  spawn?: typeof spawn;
}

export interface ReleaseService {
  status(): Promise<StatusResult>;
  artifact(id: string): Promise<ArtifactResult>;
  build(revision: string): Promise<BuildResult>;
  deployDev(artifactId: string): Promise<DeployResult>;
  promote(artifactId: string, approvalId: string): Promise<PromoteResult>;
  rollback(backup: string, approvalId: string): Promise<RollbackResult>;
  devStatus(): Promise<DevStatusResult>;
  devUp(approvalId: string, requestId?: string): Promise<DevActionResult>;
  devDown(approvalId: string, requestId?: string): Promise<DevActionResult>;
  devRefresh(approvalId: string, requestId?: string): Promise<DevActionResult>;
}

function invalid(code: string, message: string): HttpError {
  return new HttpError(400, code, message);
}

export function validateRevision(value: unknown): string {
  if (typeof value !== 'string') throw invalid('invalid-revision', 'revision must be a string.');
  const revision = value.trim();
  if (revision.length === 0 || revision.length > 200 || !REVISION.test(revision)) {
    throw invalid('invalid-revision', 'revision must be a commit SHA or ref without control characters.');
  }
  return revision;
}

export function validateArtifactId(value: unknown): string {
  if (typeof value !== 'string' || !ARTIFACT_ID.test(value)) {
    throw invalid('invalid-artifact', 'artifactId must be a 64-character lowercase hex content ID.');
  }
  return value;
}

export function validateApprovalId(value: unknown): string {
  if (typeof value !== 'string') throw invalid('invalid-approval', 'approvalId must be a string.');
  const approval = value.trim();
  if (approval.length === 0 || approval.length > 200 || /\p{Cc}/u.test(approval)) {
    throw invalid('invalid-approval', 'approvalId must be 1-200 printable characters.');
  }
  return approval;
}

export function validateBackup(value: unknown, prodRoot: string): string {
  if (typeof value !== 'string') throw invalid('invalid-backup', 'backup must be a string.');
  const backup = value.trim();
  const prefix = join(dirname(prodRoot), `${basename(prodRoot)}-pre-promotion-`);
  if (!isAbsolute(backup) || backup.includes('..') || !backup.startsWith(prefix)
      || !BACKUP_NAME.test(backup.slice(prefix.length))) {
    throw invalid('invalid-backup', 'backup must be a pre-promotion backup under the prod parent directory.');
  }
  return backup;
}

async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new HttpError(500, 'invalid-state', `Invalid JSON in ${path}.`);
    throw error;
  }
}

function field(record: Record<string, unknown>, key: string, kind: 'string' | 'boolean'): unknown {
  const value = record[key];
  if (kind === 'string' && typeof value !== 'string') {
    throw new HttpError(500, 'invalid-result', `Release script did not return ${key}.`);
  }
  if (kind === 'boolean' && typeof value !== 'boolean') {
    throw new HttpError(500, 'invalid-result', `Release script did not return ${key}.`);
  }
  return value;
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(500, 'invalid-result', 'Release script returned an invalid result.');
  }
  return value as Record<string, unknown>;
}

export function releaseScriptEnv(
  script: string,
  config: ReleaseConfig,
  baseEnv: NodeJS.ProcessEnv,
  temp: string,
  resultFile: string,
  extraEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    TMPDIR: temp,
    RELEASE_TMP: temp,
    RELEASE_WORK_ROOT: config.workRoot,
    RELEASE_REPO: config.repo,
    RELEASE_REPO_URL: config.repoUrl,
    RELEASE_ARTIFACT_ROOT: config.artifactRoot,
    DEV_ROOT: config.devRoot,
    DEV_PORT: String(config.devPort),
    DEV_HOST: config.devHost,
    DEV_AGENT_HOST_PORT: String(config.devAgentHostPort),
    DEV_GRAPH_HOST: config.devGraph.host,
    DEV_GRAPH_USER: config.devGraph.user,
    DEV_GRAPH_SSH_KEY: config.devGraph.sshKey,
    DEV_GRAPH_KNOWN_HOSTS: config.devGraph.knownHosts,
    DEV_GRAPH_REFRESH_SCRIPT: config.devGraph.refreshScript,
    PROD_ROOT: config.prodRoot,
    RELEASE_RESULT_FILE: resultFile,
    ...extraEnv,
  };
  if (script === 'release_promote.py') {
    const agentHostToken = process.env.AGENT_HOST_TOKEN;
    if (agentHostToken) env.AGENT_HOST_TOKEN = agentHostToken;
  }
  return env;
}

export class ReleaseRunner implements ReleaseService {
  private readonly config: ReleaseConfig;
  private readonly spawnImpl: typeof spawn;

  constructor(config: ReleaseConfig, options: ReleaseRunnerOptions = {}) {
    this.config = config;
    this.spawnImpl = options.spawn ?? spawn;
  }

  async status(): Promise<StatusResult> {
    const [dev, prod, artifacts, backups] = await Promise.all([
      this.devState(),
      this.prodState(),
      this.listArtifacts(),
      this.listBackups(),
    ]);
    return { dev, prod, artifacts, backups };
  }

  async artifact(id: string): Promise<ArtifactResult> {
    const artifactId = validateArtifactId(id);
    const manifest = await readJsonFile<ArtifactManifest>(
      join(this.config.artifactRoot, artifactId, 'manifest.json'));
    if (!manifest) throw new HttpError(404, 'artifact-not-found', 'Artifact manifest not found.');
    const evidence = await readJsonFile<unknown>(
      join(this.config.devRoot, '.releases', artifactId, 'evidence.json'));
    return { manifest, evidence };
  }

  async build(revision: string): Promise<BuildResult> {
    const rev = validateRevision(revision);
    const result = record(await this.runScript('release_build.py', [rev]));
    const artifactId = validateArtifactId(field(result, 'artifactId', 'string'));
    const manifest = result.manifest ?? await readJsonFile<ArtifactManifest>(
      join(this.config.artifactRoot, artifactId, 'manifest.json'));
    if (!manifest) throw new HttpError(500, 'invalid-result', 'Build did not produce a manifest.');
    return { artifactId, revision: String(field(result, 'revision', 'string')), manifest };
  }

  async deployDev(artifactId: string): Promise<DeployResult> {
    const aid = validateArtifactId(artifactId);
    const result = record(await this.runScript('release_deploy_dev.py', [aid]));
    return {
      artifactId: aid,
      current: String(field(result, 'current', 'string')),
      evidence: result.evidence,
      status: result.status,
    };
  }

  async promote(artifactId: string, approvalId: string): Promise<PromoteResult> {
    const aid = validateArtifactId(artifactId);
    const approval = validateApprovalId(approvalId);
    const result = record(await this.runScript('release_promote.py', [aid], {
      RELEASE_APPROVE_PROMOTE: aid,
      RELEASE_APPROVAL_ID: approval,
    }));
    return {
      artifactId: aid,
      uiId: String(field(result, 'uiId', 'string')),
      backup: String(field(result, 'backup', 'string')),
      status: result.status,
      verified: field(result, 'verified', 'boolean') as boolean,
    };
  }

  async rollback(backup: string, approvalId: string): Promise<RollbackResult> {
    const path = validateBackup(backup, this.config.prodRoot);
    const approval = validateApprovalId(approvalId);
    const result = record(await this.runScript('release_rollback.py', [path], {
      RELEASE_APPROVE_ROLLBACK: '1',
      RELEASE_APPROVAL_ID: approval,
    }));
    return {
      backup: String(field(result, 'backup', 'string')),
      restored: String(field(result, 'restored', 'string')),
      status: result.status,
    };
  }

  async devStatus(): Promise<DevStatusResult> {
    const result = record(await this.runScript(
      'dev_status.py', [], {}, DEV_STATUS_TIMEOUT));
    return this.devStatusResult(result);
  }

  async devUp(approvalId: string, requestId?: string): Promise<DevActionResult> {
    return this.devAction('dev-up', 'dev_up.py', 'RELEASE_APPROVE_DEV_UP', approvalId, requestId);
  }

  async devDown(approvalId: string, requestId?: string): Promise<DevActionResult> {
    return this.devAction('dev-down', 'dev_down.py', 'RELEASE_APPROVE_DEV_DOWN', approvalId, requestId);
  }

  async devRefresh(approvalId: string, requestId?: string): Promise<DevActionResult> {
    return this.devAction('dev-refresh', 'dev_refresh.py', 'RELEASE_APPROVE_DEV_REFRESH', approvalId, requestId);
  }

  private async devAction(
    action: DevActionResult['action'],
    script: string,
    approvalEnv: string,
    approvalId: string,
    requestId: string | undefined,
  ): Promise<DevActionResult> {
    const approval = validateApprovalId(approvalId);
    const result = record(await this.runScript(script, [], {
      [approvalEnv]: '1',
      RELEASE_APPROVAL_ID: approval,
      RELEASE_REQUEST_ID: requestId ?? '',
    }, DEV_MUTATION_TIMEOUT));
    const status = this.devStatusResult(result);
    return { ...status, ...result, action, dev: status.dev, fingerprint: status.fingerprint };
  }

  private devStatusResult(result: Record<string, unknown>): DevStatusResult {
    const dev = record(result.dev) as unknown as DevStatus;
    const fingerprint = field(result, 'fingerprint', 'string');
    if (typeof fingerprint !== 'string' || !ARTIFACT_ID.test(fingerprint)) {
      throw new HttpError(500, 'invalid-result', 'Release script returned an invalid dev fingerprint.');
    }
    return { dev, fingerprint };
  }

  private async devState(): Promise<DevState> {
    let currentArtifact: string | null = null;
    try {
      currentArtifact = basename(await readlink(join(this.config.devRoot, 'current')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const evidence = currentArtifact
      ? await readJsonFile<Record<string, unknown>>(
          join(this.config.devRoot, '.releases', currentArtifact, 'evidence.json'))
      : null;
    return { currentArtifact, status: evidence?.status ?? null, evidence };
  }

  private async prodState(): Promise<ProdState> {
    const state = await readJsonFile<Record<string, unknown>>(
      join(this.config.prodRoot, '.ui-releases', 'state.json'));
    const evidence = await readJsonFile<Record<string, unknown>>(
      join(this.config.prodRoot, '.release', 'evidence.json'));
    const backups = await this.listBackups();
    return {
      currentUi: typeof state?.current === 'string' ? state.current : null,
      revision: typeof evidence?.revision === 'string' ? evidence.revision : null,
      status: evidence?.status ?? null,
      lastBackup: backups[0] ?? null,
    };
  }

  private async listArtifacts(): Promise<ArtifactSummary[]> {
    let entries;
    try {
      entries = await readdir(this.config.artifactRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const artifacts: ArtifactSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifest = await readJsonFile<ArtifactManifest>(
        join(this.config.artifactRoot, entry.name, 'manifest.json'));
      if (!manifest) continue;
      artifacts.push({
        id: entry.name,
        revision: typeof manifest.revision === 'string' ? manifest.revision : '',
        createdAt: typeof manifest.generatedAt === 'string' ? manifest.generatedAt : '',
        agentImage: typeof manifest.agentImage?.id === 'string' ? manifest.agentImage.id : null,
      });
    }
    artifacts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return artifacts;
  }

  private async listBackups(): Promise<BackupSummary[]> {
    const folder = dirname(this.config.prodRoot);
    const prefix = `${basename(this.config.prodRoot)}-pre-promotion-`;
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const backups: BackupSummary[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.tar.gz')) continue;
      const path = join(folder, entry.name);
      const info = await stat(path);
      backups.push({ path, createdAt: info.mtime.toISOString(), size: info.size });
    }
    backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return backups;
  }

  private async runScript(
    script: string,
    args: string[],
    extraEnv: Record<string, string> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    const temp = join(this.config.workRoot, 'tmp');
    await mkdir(temp, { recursive: true });
    const resultFile = join(temp, `result-${randomUUID()}.json`);
    const env = releaseScriptEnv(script, this.config, this.baseEnv(), temp, resultFile, extraEnv);
    try {
      await this.spawnPython(join(SCRIPTS, script), args, env, timeoutMs);
      let raw: string;
      try {
        raw = await readFile(resultFile, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new HttpError(500, 'invalid-result', 'Release script did not write a result.');
        }
        throw error;
      }
      try {
        return JSON.parse(raw);
      } catch {
        throw new HttpError(500, 'invalid-result', 'Release script wrote invalid JSON.');
      }
    } finally {
      await unlink(resultFile).catch(() => {});
    }
  }

  private baseEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['HOME', 'PATH', 'LANG', 'LC_ALL', 'USER', 'LOGNAME']) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    return env;
  }

  private async spawnPython(
    script: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs?: number,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = this.spawnImpl('python3', ['-B', script, ...args], {
        cwd: SCRIPTS,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (work: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        work();
      };
      const append = (chunk: Buffer): void => {
        if (output.length < OUTPUT_LIMIT) output += chunk.toString();
      };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          finish(() => reject(new HttpError(
            504, 'operation-timeout', `Release script timed out after ${Math.round(timeoutMs / 1000)}s.`)));
        }, timeoutMs);
        timer.unref();
      }
      child.stdout.on('data', append);
      child.stderr.on('data', append);
      child.on('error', error => {
        finish(() => reject(new HttpError(500, 'spawn-failed', `Could not start python3: ${error.message}`)));
      });
      child.on('close', code => {
        finish(() => {
          if (code === 0) {
            resolve(output);
            return;
          }
          reject(new HttpError(500, 'operation-failed', output.trim().slice(-2000) || 'Release script failed.'));
        });
      });
    });
  }
}
