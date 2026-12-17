import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { GitHubAuthPersistence, GitHubAuthRecord } from './github-auth-store.ts';
import { HttpError } from './validation.ts';

export interface GitHubStatus {
  connected: boolean;
  login?: string;
  name?: string;
  source?: 'account' | 'environment';
  scopes?: string[];
  webFlowAvailable?: boolean;
  deviceFlowAvailable?: boolean;
  reason?: 'missing-token' | 'invalid-token' | 'unreachable' | 'not-configured' | 'store-unavailable';
  message?: string;
}

export interface GitHubWebFlowComplete {
  github: GitHubStatus;
  returnTo: string;
}

export interface GitHubRepo {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
  cloneUrl: string;
  defaultBranch: string;
  updatedAt: string;
  owner: string;
}

export interface GitHubDeviceStart {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface GitHubDevicePoll {
  status: 'pending' | 'connected';
  interval?: number;
  github?: GitHubStatus;
}

export interface GitHubServiceOptions {
  env?: NodeJS.ProcessEnv;
  auth?: GitHubAuthPersistence;
  keyPath?: string;
  fetch?: typeof fetch;
  now?: () => number;
  randomId?: () => string;
  fallbackToken?: () => Promise<string | null>;
}

interface PendingFlow {
  deviceCode: string;
  interval: number;
  expiresAt: number;
}

interface UserResult {
  ok: true;
  login: string;
  name?: string;
  scopes: string[];
}

interface UserFailure {
  ok: false;
  status: number;
  message: string;
}

const authId = 'default';
const authAad = Buffer.from('forge-github-auth', 'utf8');
const flowLimit = 8;

function sealToken(token: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(authAad);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

function openToken(encoded: string, key: Buffer): string {
  const payload = Buffer.from(encoded, 'base64');
  if (payload.length <= 28) throw new Error('short payload');
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(12, 28);
  const ciphertext = payload.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(authAad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function createGitHubService(options: GitHubServiceOptions = {}) {
  const env = options.env ?? process.env;
  const auth = options.auth;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const newId = options.randomId ?? randomUUID;
  const fallbackToken = options.fallbackToken;
  const clientId = env.GITHUB_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.GITHUB_CLIENT_SECRET?.trim() ?? '';
  const redirectUri = env.GITHUB_OAUTH_REDIRECT_URI?.trim() || `http://127.0.0.1:${env.PORT ?? '3001'}/api/github/oauth/callback`;
  const requestedScopes = env.GITHUB_OAUTH_SCOPES?.trim() || 'repo read:org';
  const webFlowAvailable = Boolean(clientId && clientSecret && auth);
  const deviceFlowAvailable = Boolean(clientId && auth);
  const flows = new Map<string, PendingFlow>();
  const webFlows = new Map<string, { returnTo: string; expiresAt: number }>();
  let keyPromise: Promise<Buffer> | undefined;

  async function loadKey(): Promise<Buffer> {
    const path = options.keyPath;
    if (!path) throw new HttpError(503, 'GitHub sign-in storage is not configured on this server.');
    if (!keyPromise) {
      keyPromise = (async () => {
        try {
          const existing = await readFile(path);
          if (existing.length === 32) return existing;
          throw new HttpError(500, 'The GitHub credential key is invalid.');
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new HttpError(500, 'Could not read the GitHub credential key.');
        }
        const generated = randomBytes(32);
        try {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, generated, { mode: 0o600, flag: 'wx' });
          return generated;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            const existing = await readFile(path);
            if (existing.length === 32) return existing;
          }
          throw new HttpError(500, 'Could not create the GitHub credential key.');
        }
      })().catch((error) => {
        keyPromise = undefined;
        throw error;
      });
    }
    return keyPromise;
  }

  function headers(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'forge',
    };
  }

  async function readStored(): Promise<{ record: GitHubAuthRecord; token: string } | null> {
    if (!auth) return null;
    const record = await auth.get();
    if (!record) return null;
    const key = await loadKey();
    try {
      return { record, token: openToken(record.tokenCiphertext, key) };
    } catch {
      await auth.clear().catch(() => {});
      return null;
    }
  }

  async function saveToken(token: string, login: string, scopes: string[]): Promise<void> {
    if (!auth) throw new HttpError(503, 'GitHub sign-in requires the Neo4j store.');
    const previous = await auth.get();
    const timestamp = new Date(now()).toISOString();
    await auth.save({
      id: authId,
      tokenCiphertext: sealToken(token, await loadKey()),
      login,
      scopes,
      createdAt: previous?.createdAt ?? timestamp,
      updatedAt: timestamp,
    });
  }

  async function fetchUser(token: string): Promise<UserResult | UserFailure> {
    try {
      const response = await fetchImpl('https://api.github.com/user', {
        headers: headers(token),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401) return { ok: false, status: 401, message: 'GitHub rejected the token.' };
      if (!response.ok) return { ok: false, status: response.status, message: `GitHub returned ${response.status}.` };
      const user = await response.json() as { login?: string; name?: string | null };
      const scopes = (response.headers.get('x-oauth-scopes') ?? '')
        .split(',')
        .map(scope => scope.trim())
        .filter(Boolean);
      return { ok: true, login: user.login ?? 'unknown', name: user.name ?? undefined, scopes };
    } catch {
      return { ok: false, status: 0, message: 'Could not reach GitHub.' };
    }
  }

  function statusFor(user: UserResult, source: 'account' | 'environment', scopes = user.scopes): GitHubStatus {
    return {
      connected: true,
      login: user.login,
      name: user.name,
      source,
      scopes,
      webFlowAvailable,
      deviceFlowAvailable,
    };
  }

  function disconnected(reason: GitHubStatus['reason'], message: string, source?: 'account' | 'environment'): GitHubStatus {
    return { connected: false, reason, message, ...(source ? { source } : {}), webFlowAvailable, deviceFlowAvailable };
  }

  async function fallback(): Promise<string | null> {
    if (!fallbackToken) return null;
    try {
      const value = (await fallbackToken())?.trim();
      return value || null;
    } catch {
      return null;
    }
  }

  async function status(): Promise<GitHubStatus> {
    const stored = await readStored();
    if (stored) {
      const user = await fetchUser(stored.token);
      if (user.ok) return statusFor(user, 'account', user.scopes.length ? user.scopes : stored.record.scopes);
      if (user.status === 401) await auth?.clear().catch(() => {});
      else return disconnected('unreachable', user.message, 'account');
    }
    const envToken = env.GITHUB_TOKEN?.trim() ?? '';
    const token = envToken || await fallback();
    if (token) {
      const user = await fetchUser(token);
      if (user.ok) return statusFor(user, 'environment');
      if (user.status === 401) {
        return disconnected(
          'invalid-token',
          envToken ? 'GitHub rejected GITHUB_TOKEN.' : 'GitHub rejected GITHUB_TOKEN from Forge secrets.',
          'environment',
        );
      }
      return disconnected('unreachable', user.message, 'environment');
    }
    if (!auth) return disconnected('store-unavailable', 'GitHub sign-in requires the Neo4j store.');
    return disconnected(
      clientId ? 'missing-token' : 'not-configured',
      clientId
        ? clientSecret
          ? 'Connect a GitHub account to list repositories, or set GITHUB_TOKEN in Forge secrets.'
          : 'Set GITHUB_CLIENT_SECRET for one-click sign-in, or use the device code or a personal access token, or set GITHUB_TOKEN in Forge secrets.'
        : 'Set GITHUB_CLIENT_ID (and GITHUB_CLIENT_SECRET for one-click sign-in), or set GITHUB_TOKEN in the API environment or Forge secrets.',
    );
  }

  async function currentToken(): Promise<string> {
    const stored = await readStored();
    if (stored) return stored.token;
    const envToken = env.GITHUB_TOKEN?.trim() ?? '';
    if (envToken) return envToken;
    const forgeToken = await fallback();
    if (forgeToken) return forgeToken;
    throw new HttpError(503, 'GitHub is not connected. Connect a GitHub account in Agents or set GITHUB_TOKEN in Forge secrets.');
  }

  async function repos(page = 1, perPage = 100): Promise<GitHubRepo[]> {
    const token = await currentToken();
    const query = new URLSearchParams({
      per_page: String(perPage),
      page: String(page),
      sort: 'updated',
      affiliation: 'owner,collaborator,organization_member',
    });
    let response: Response;
    try {
      response = await fetchImpl(`https://api.github.com/user/repos?${query}`, {
        headers: headers(token),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new HttpError(502, 'Could not reach GitHub.');
    }
    if (response.status === 401) throw new HttpError(401, 'GitHub rejected the token.');
    if (response.status === 403) throw new HttpError(429, 'GitHub rate limit reached. Try again later.');
    if (!response.ok) throw new HttpError(502, `GitHub returned ${response.status}.`);
    const data = await response.json() as {
      id: number;
      name: string;
      full_name: string;
      private: boolean;
      clone_url: string;
      default_branch?: string;
      updated_at?: string;
      owner?: { login?: string };
    }[];
    return data.map(repo => ({
      id: repo.id,
      name: repo.name,
      fullName: repo.full_name,
      private: repo.private,
      cloneUrl: repo.clone_url,
      defaultBranch: repo.default_branch ?? 'main',
      updatedAt: repo.updated_at ?? '',
      owner: repo.owner?.login ?? '',
    }));
  }

  function pruneFlows(): void {
    const timestamp = now();
    for (const [id, flow] of flows) if (flow.expiresAt <= timestamp) flows.delete(id);
    while (flows.size >= flowLimit) {
      const oldest = flows.keys().next().value;
      if (!oldest) break;
      flows.delete(oldest);
    }
  }

  function safeReturnTo(value: unknown): string {
    if (typeof value !== 'string' || !value) return '/';
    try {
      const url = new URL(value, 'http://127.0.0.1');
      if (!['http:', 'https:'].includes(url.protocol)) return '/';
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return '/';
      url.searchParams.delete('github');
      url.searchParams.delete('message');
      return url.toString();
    } catch {
      return '/';
    }
  }

  function pruneWebFlows(): void {
    const timestamp = now();
    for (const [id, flow] of webFlows) if (flow.expiresAt <= timestamp) webFlows.delete(id);
    while (webFlows.size >= flowLimit) {
      const oldest = webFlows.keys().next().value;
      if (!oldest) break;
      webFlows.delete(oldest);
    }
  }

  async function beginWebFlow(returnTo: unknown): Promise<string> {
    if (!clientId) throw new HttpError(503, 'GitHub sign-in is not configured. Set GITHUB_CLIENT_ID.');
    if (!clientSecret) throw new HttpError(503, 'One-click GitHub sign-in is not configured. Set GITHUB_CLIENT_SECRET.');
    if (!auth) throw new HttpError(503, 'GitHub sign-in requires the Neo4j store.');
    pruneWebFlows();
    const state = newId();
    webFlows.set(state, { returnTo: safeReturnTo(returnTo), expiresAt: now() + 10 * 60 * 1000 });
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: requestedScopes,
      state,
      allow_signup: 'true',
    });
    return `https://github.com/login/oauth/authorize?${query}`;
  }

  async function completeWebFlow(code: unknown, state: unknown): Promise<GitHubWebFlowComplete> {
    if (typeof code !== 'string' || !code) throw new HttpError(400, 'GitHub did not return an authorization code.');
    if (typeof state !== 'string' || !state) throw new HttpError(400, 'GitHub sign-in state is missing.');
    const pending = webFlows.get(state);
    if (!pending) throw new HttpError(400, 'GitHub sign-in session expired. Start again.');
    if (pending.expiresAt <= now()) {
      webFlows.delete(state);
      throw new HttpError(400, 'GitHub sign-in session expired. Start again.');
    }
    let response: Response;
    try {
      response = await fetchImpl('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'forge',
        },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: redirectUri,
        }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new HttpError(502, 'Could not reach GitHub to finish sign-in.');
    }
    if (!response.ok) throw new HttpError(502, `GitHub sign-in failed (${response.status}).`);
    const data = await response.json() as {
      access_token?: string;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (data.error) throw new HttpError(502, data.error_description || `GitHub sign-in failed: ${data.error}.`);
    if (!data.access_token) throw new HttpError(502, 'GitHub did not return an access token.');
    const user = await fetchUser(data.access_token);
    if (!user.ok) throw new HttpError(502, user.message);
    const scopes = data.scope
      ? data.scope.split(',').map(scope => scope.trim()).filter(Boolean)
      : user.scopes;
    await saveToken(data.access_token, user.login, scopes);
    webFlows.delete(state);
    return { github: statusFor(user, 'account', scopes), returnTo: pending.returnTo };
  }

  function abortWebFlow(state: unknown): string {
    if (typeof state !== 'string' || !state) return '/';
    const pending = webFlows.get(state);
    if (!pending) return '/';
    webFlows.delete(state);
    return pending.returnTo;
  }

  async function beginDeviceFlow(): Promise<GitHubDeviceStart> {
    if (!clientId) throw new HttpError(503, 'GitHub sign-in is not configured. Set GITHUB_CLIENT_ID.');
    if (!auth) throw new HttpError(503, 'GitHub sign-in requires the Neo4j store.');
    pruneFlows();
    let response: Response;
    try {
      response = await fetchImpl('https://github.com/login/device/code', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'forge',
        },
        body: new URLSearchParams({ client_id: clientId, scope: requestedScopes }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new HttpError(502, 'Could not reach GitHub to start sign-in.');
    }
    if (!response.ok) throw new HttpError(502, `GitHub sign-in could not start (${response.status}).`);
    const data = await response.json() as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      expires_in?: number;
      interval?: number;
      error_description?: string;
    };
    if (!data.device_code || !data.user_code || !data.verification_uri) {
      throw new HttpError(502, data.error_description || 'GitHub did not return a sign-in code.');
    }
    const interval = Math.max(1, Number(data.interval ?? 5));
    const expiresIn = Math.max(1, Number(data.expires_in ?? 900));
    const flowId = newId();
    flows.set(flowId, {
      deviceCode: data.device_code,
      interval,
      expiresAt: now() + expiresIn * 1000,
    });
    return {
      flowId,
      userCode: data.user_code,
      verificationUri: data.verification_uri,
      expiresIn,
      interval,
    };
  }

  async function pollDeviceFlow(flowId: string): Promise<GitHubDevicePoll> {
    const flow = flows.get(flowId);
    if (!flow) throw new HttpError(404, 'GitHub sign-in session expired. Start again.');
    if (flow.expiresAt <= now()) {
      flows.delete(flowId);
      throw new HttpError(400, 'The GitHub sign-in code expired. Start again.');
    }
    let response: Response;
    try {
      response = await fetchImpl('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'forge',
        },
        body: new URLSearchParams({
          client_id: clientId,
          device_code: flow.deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new HttpError(502, 'Could not reach GitHub to finish sign-in.');
    }
    if (!response.ok) throw new HttpError(502, `GitHub sign-in failed (${response.status}).`);
    const data = await response.json() as {
      access_token?: string;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (data.error === 'authorization_pending') return { status: 'pending', interval: flow.interval };
    if (data.error === 'slow_down') {
      flow.interval += 5;
      return { status: 'pending', interval: flow.interval };
    }
    if (data.error === 'expired_token') {
      flows.delete(flowId);
      throw new HttpError(400, 'The GitHub sign-in code expired. Start again.');
    }
    if (data.error === 'access_denied') {
      flows.delete(flowId);
      throw new HttpError(403, 'GitHub sign-in was cancelled.');
    }
    if (data.error) {
      flows.delete(flowId);
      throw new HttpError(502, data.error_description || `GitHub sign-in failed: ${data.error}.`);
    }
    if (!data.access_token) {
      flows.delete(flowId);
      throw new HttpError(502, 'GitHub did not return an access token.');
    }
    const user = await fetchUser(data.access_token);
    if (!user.ok) {
      flows.delete(flowId);
      throw new HttpError(502, user.message);
    }
    const scopes = data.scope
      ? data.scope.split(',').map(scope => scope.trim()).filter(Boolean)
      : user.scopes;
    await saveToken(data.access_token, user.login, scopes);
    flows.delete(flowId);
    return { status: 'connected', github: statusFor(user, 'account', scopes) };
  }

  async function signInWithToken(value: unknown): Promise<GitHubStatus> {
    const token = typeof value === 'string' ? value.trim() : '';
    if (!token) throw new HttpError(400, 'A GitHub token is required.');
    if (!auth) throw new HttpError(503, 'GitHub sign-in requires the Neo4j store.');
    const user = await fetchUser(token);
    if (!user.ok) throw new HttpError(user.status === 401 ? 401 : 502, user.status === 401 ? 'GitHub rejected the token.' : user.message);
    await saveToken(token, user.login, user.scopes);
    return statusFor(user, 'account');
  }

  async function signOut(): Promise<GitHubStatus> {
    if (auth) await auth.clear();
    return status();
  }

  return { status, repos, token: currentToken, beginWebFlow, completeWebFlow, abortWebFlow, beginDeviceFlow, pollDeviceFlow, signInWithToken, signOut };
}
