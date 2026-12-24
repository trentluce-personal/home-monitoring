import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, createWriteStream, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { optionsFromEnv } from './offline-mocks/index.mjs';
import { DEFAULT_LUCE_PORT, validatePort } from './luce-dev.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = process.env.OFFLINE_NEO4J_PORT ?? '17687';
const password = process.env.OFFLINE_NEO4J_PASSWORD ?? 'forge-offline-dev';
const uri = `bolt://127.0.0.1:${port}`;
const seedOnly = process.argv.includes('--seed');
const downOnly = process.argv.includes('--down');

const composeFile = 'compose.offline.yaml';
const composeProject = 'forge-offline';
const offlineDir = resolve(root, 'data/offline');
const logPath = resolve(offlineDir, 'offline-dev.log');
const statePath = resolve(offlineDir, 'stack.json');
const secretsKeyPath = resolve(offlineDir, 'secrets.key');
const dbPath = resolve(offlineDir, 'backlog.sqlite');
const modelPath = resolve(offlineDir, 'models/model.json');
const auditLogPath = resolve(offlineDir, 'autonomy-decisions.jsonl');
const workspaceStateDir = resolve(offlineDir, 'state');
const apiPort = process.env.PORT ?? '3001';
const webPort = process.env.BACKLOG_WEB_PORT ?? '5173';
let lucePort = DEFAULT_LUCE_PORT;

function baseOfflineEnv() {
  return {
    ...process.env,
    COMPOSE_PROJECT_NAME: composeProject,
    OFFLINE_NEO4J_PORT: port,
    OFFLINE_NEO4J_PASSWORD: password,
    OFFLINE_NEO4J_URI: uri,
    OFFLINE_NEO4J_USER: 'neo4j',
    OFFLINE_NEO4J_DATABASE: 'neo4j',
    OFFLINE_NEO4J_HTTP_PORT: process.env.OFFLINE_NEO4J_HTTP_PORT ?? '17474',
  };
}

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: root, env: baseOfflineEnv(), stdio: 'inherit', ...options });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} ${args.join(' ')} exited (${signal ?? code}).`));
    });
  });
}

function readState() {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(state) {
  mkdirSync(offlineDir, { recursive: true, mode: 0o700 });
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function removeState() {
  try {
    unlinkSync(statePath);
  } catch {
    /* already gone */
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function commandOf(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function treePids(rootPid) {
  let table = [];
  try {
    const output = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
    table = output.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]) }] : [];
    });
  } catch {
    return [rootPid];
  }
  const children = new Map();
  for (const row of table) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row.pid);
  }
  const seen = new Set();
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return [...seen];
}

async function waitForExit(pids, timeoutMs) {
  const list = [...pids];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!list.some(pidAlive)) return true;
    await delay(100);
  }
  return !list.some(pidAlive);
}

async function stopRecordedStack(state) {
  if (!state) return;
  const pids = new Set();
  const consider = (pid, patterns) => {
    if (!pidAlive(pid)) return false;
    const command = commandOf(pid);
    if (!patterns.some((pattern) => command.includes(pattern))) return false;
    for (const treePid of treePids(pid)) pids.add(treePid);
    return true;
  };
  let parentSignaled = false;
  if (consider(state.pid, ['offline-dev.mjs'])) {
    try {
      process.kill(state.pid, 'SIGTERM');
      parentSignaled = true;
    } catch {
      /* already gone */
    }
  }
  for (const [key, patterns] of [
    ['mocksPid', ['offline-mocks/index.mjs']],
    ['devPid', ['scripts/dev.mjs']],
    ['lucePid', ['scripts/luce-dev.mjs']],
  ]) {
    if (parentSignaled) break;
    if (consider(state[key], patterns)) {
      try { process.kill(state[key], 'SIGTERM'); } catch { /* already gone */ }
    }
  }
  if (pids.size === 0) return;
  await waitForExit(pids, 6000);
  for (const pid of pids) if (pidAlive(pid)) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
  await waitForExit(pids, 2000);
  for (const pid of pids) if (pidAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  await waitForExit(pids, 1000);
}

function ensureLocalData() {
  mkdirSync(offlineDir, { recursive: true, mode: 0o700 });
  chmodSync(offlineDir, 0o700);
  mkdirSync(dirname(modelPath), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(secretsKeyPath, randomBytes(32), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    chmodSync(secretsKeyPath, 0o600);
  }
}

function validateMockOptions(options) {
  for (const [name, value] of Object.entries(options.ports)) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`Offline mock port for ${name} must be an integer from 1 to 65535.`);
    }
  }
}

function mockEnv(options) {
  return {
    ...baseOfflineEnv(),
    OFFLINE_MOCK_AGENT_HOST_PORT: String(options.ports.agentHost),
    OFFLINE_MOCK_RELEASE_PORT: String(options.ports.release),
    OFFLINE_MOCK_HOSTOPS_PORT: String(options.ports.hostops),
    OFFLINE_MOCK_BROWSER_PORT: String(options.ports.browser),
    OFFLINE_MOCK_GITHUB_PORT: String(options.ports.github),
    OFFLINE_MOCK_RELEASE_TOKEN: options.tokens.release,
    OFFLINE_MOCK_HOSTOPS_TOKEN: options.tokens.hostops,
    OFFLINE_MOCK_BROWSER_TOKEN: options.tokens.browser,
    OFFLINE_MOCK_AGENT_HOST_TOKEN: options.tokens.agentHost,
    OFFLINE_MOCK_GITHUB_TOKEN: options.tokens.github,
    OFFLINE_MOCK_GITHUB_CLIENT_ID: options.clientId,
    OFFLINE_MOCK_GITHUB_CLIENT_SECRET: options.clientSecret,
  };
}

function buildDevEnv(options, lucePort) {
  const mockUrls = {
    release: `http://127.0.0.1:${options.ports.release}`,
    hostops: `http://127.0.0.1:${options.ports.hostops}`,
    browser: `http://127.0.0.1:${options.ports.browser}`,
    agentHost: `http://127.0.0.1:${options.ports.agentHost}`,
    github: `http://127.0.0.1:${options.ports.github}`,
  };
  const autonomyFlags = {
    AUTONOMY_RELEASE_BUILD: 'off',
    AUTONOMY_RELEASE_DEPLOY_DEV: 'off',
    AUTONOMY_RELEASE_PROMOTE: 'off',
    AUTONOMY_RELEASE_ROLLBACK: 'off',
    AUTONOMY_DEV_UP: 'off',
    AUTONOMY_DEV_DOWN: 'off',
    AUTONOMY_DEV_REFRESH: 'off',
    AUTONOMY_HOST_RESTART: 'off',
    AUTONOMY_BACKLOG_WRITE: 'off',
    AUTONOMY_SECRET_READ: 'off',
  };
  return {
    ...process.env,
    ...baseOfflineEnv(),
    BACKLOG_STORE: 'neo4j',
    BACKLOG_WRITE_MODE: 'direct',
    NEO4J_URI: uri,
    NEO4J_USER: 'neo4j',
    NEO4J_PASSWORD: password,
    NEO4J_DATABASE: 'neo4j',
    ENVIRONMENT: 'dev',
    SECRETS_KEY_PATH: secretsKeyPath,
    BACKLOG_DB_PATH: dbPath,
    BACKLOG_MODEL_PATH: modelPath,
    BACKLOG_NAMED_MODEL_STORAGE: 'file',
    BACKLOG_HOST: '127.0.0.1',
    PORT: apiPort,
    BACKLOG_WEB_PORT: webPort,
    BACKLOG_ALLOWED_HOSTS: '',
    AUTONOMY_AUDIT_LOG: auditLogPath,
    AUTONOMY_MODE: 'off',
    AUTONOMY_KILL_SWITCH: 'off',
    AUTONOMY_DEV_SECRETS_ISOLATED: 'off',
    ...autonomyFlags,
    FORGE_WORKSPACE_STATE_DIR: workspaceStateDir,
    AUTH_MODE: 'required',
    COOKIE_SECURE: 'false',
    SESSION_TTL_HOURS: '12',
    PUBLIC_ORIGINS: `http://127.0.0.1:${lucePort}`,
    PUBLIC_ORIGIN: '',
    AGENT_ORIGIN: '',
    PUBLIC_SITE_HOSTS: 'thelucelab.com,www.thelucelab.com',
    PROD_API_URL: mockUrls.release,
    RELEASE_SERVICE_URL: mockUrls.release,
    RELEASE_SERVICE_TOKEN: options.tokens.release,
    HOSTOPS_SERVICE_URL: mockUrls.hostops,
    HOSTOPS_SERVICE_TOKEN: options.tokens.hostops,
    BROWSER_SERVICE_URL: mockUrls.browser,
    BROWSER_SERVICE_TOKEN: options.tokens.browser,
    AGENT_HOST_URL: mockUrls.agentHost,
    AGENT_HOST_TOKEN: options.tokens.agentHost,
    AGENT_WORKSPACES_ENABLED: 'true',
    AGENT_DEFAULT_REPO: 'trentluce-personal/home-monitoring',
    GITHUB_API_BASE_URL: mockUrls.github,
    GITHUB_OAUTH_BASE_URL: mockUrls.github,
    GITHUB_CLIENT_ID: options.clientId,
    GITHUB_CLIENT_SECRET: options.clientSecret,
    GITHUB_OAUTH_REDIRECT_URI: `http://127.0.0.1:${apiPort}/api/github/oauth/callback`,
    GITHUB_OAUTH_SCOPES: 'repo read:org',
    GITHUB_TOKEN: options.tokens.github,
    GITHUB_PUSH_TOKEN: options.tokens.github,
    DEEP_INFRA_API_KEY: '',
  };
}

let logStream;
let currentState = null;
let mocksChild;
let devChild;
let luceChild;
let shuttingDown = false;

function writeLog(text) {
  if (!logStream) return;
  try { logStream.write(text); } catch { /* log closed */ }
}

function log(message) {
  const line = `[offline-dev ${new Date().toISOString()}] ${message}`;
  console.log(line);
  writeLog(`${line}\n`);
}

function attachOutput(child) {
  for (const [stream, target] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    stream?.on('data', (chunk) => {
      const text = chunk.toString();
      writeLog(text);
      try { target.write(text); } catch { /* parent stream closed */ }
    });
  }
}

function updateState(patch) {
  currentState = { ...(currentState ?? {}), ...patch };
  writeState(currentState);
}

async function terminateChild(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolvePromise) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(force);
      resolvePromise();
    };
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      finish();
    }, timeoutMs);
    force.unref?.();
    child.once('exit', finish);
    try { child.kill('SIGTERM'); } catch { finish(); }
  });
}

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.exitCode = code;
  log('Stopping offline stack…');
  await terminateChild(luceChild);
  await terminateChild(devChild);
  await terminateChild(mocksChild);
  if (currentState?.pid === process.pid) removeState();
  log(`Offline Neo4j is still running at ${uri}. Stop it with npm run offline:down.`);
  await new Promise((resolvePromise) => {
    if (!logStream) return resolvePromise();
    logStream.end(resolvePromise);
  });
  process.exit(code);
}

async function waitForMocks(options) {
  const checks = [
    [`http://127.0.0.1:${options.ports.release}/healthz`, {}],
    [`http://127.0.0.1:${options.ports.hostops}/healthz`, {}],
    [`http://127.0.0.1:${options.ports.browser}/healthz`, {}],
    [`http://127.0.0.1:${options.ports.github}/healthz`, {}],
    [`http://127.0.0.1:${options.ports.agentHost}/healthz`, { headers: { Authorization: `Bearer ${options.tokens.agentHost}` } }],
  ];
  const deadline = Date.now() + 15_000;
  let detail = '';
  while (Date.now() < deadline) {
    if (mocksChild.exitCode !== null || mocksChild.signalCode !== null) {
      throw new Error('Offline mock services exited before becoming ready.');
    }
    try {
      const responses = await Promise.all(checks.map(([url, init]) => fetch(url, { ...init, signal: AbortSignal.timeout(1000) })));
      if (responses.every((response) => response.ok)) return;
      detail = `HTTP ${responses.map((response) => response.status).join(', ')}`;
      await Promise.all(responses.map((response) => response.text().catch(() => '')));
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    await delay(150);
  }
  throw new Error(`Offline mock services did not become ready (${detail}).`);
}

async function waitForLuce() {
  const deadline = Date.now() + 30_000;
  let detail = '';
  while (Date.now() < deadline) {
    if (luceChild.exitCode !== null || luceChild.signalCode !== null) {
      throw new Error('Local Luce proxy exited before becoming ready.');
    }
    try {
      const response = await fetch(`http://127.0.0.1:${lucePort}/`, {
        redirect: 'follow',
        signal: AbortSignal.timeout(1500),
      });
      const body = await response.text().catch(() => '');
      if (response.ok && body.includes('The Luce Lab')) return;
      const login = await fetch(`http://127.0.0.1:${lucePort}/login`, { signal: AbortSignal.timeout(1500) });
      await login.text().catch(() => '');
      if (login.ok) return;
      detail = `HTTP ${response.status}/${login.status}`;
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    await delay(150);
  }
  throw new Error(`Local Luce proxy did not become ready (${detail}).`);
}

async function waitForApp() {
  const deadline = Date.now() + 60_000;
  let apiReady = false;
  let webReady = false;
  while (Date.now() < deadline) {
    if (devChild.exitCode !== null || devChild.signalCode !== null) {
      throw new Error('Development servers exited before becoming ready.');
    }
    if (!apiReady) {
      try {
        const response = await fetch(`http://127.0.0.1:${apiPort}/api/status`, { signal: AbortSignal.timeout(1500) });
        if (response.ok) {
          const payload = await response.json().catch(() => null);
          if (payload && typeof payload === 'object') {
            const { ok, store, graph, environment } = payload;
            if (ok !== true || store !== 'neo4j' || graph !== 'connected' || environment !== 'dev') {
              throw new Error(
                `Offline API reported unexpected status (ok=${String(ok)}, store=${String(store)}, graph=${String(graph)}, environment=${String(environment)}); .env overrides may have leaked.`,
              );
            }
            apiReady = true;
          }
        } else {
          await response.text().catch(() => '');
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Offline API reported unexpected status')) throw error;
        /* retry on connection errors */
      }
    }
    if (!webReady) {
      try {
        const response = await fetch(`http://127.0.0.1:${webPort}/`, { signal: AbortSignal.timeout(1500) });
        webReady = response.ok;
        await response.text().catch(() => '');
      } catch { /* retry */ }
    }
    if (apiReady && webReady) return;
    await delay(250);
  }
  throw new Error(`The Forge did not become ready (API ${apiReady ? 'ok' : 'unavailable'}, UI ${webReady ? 'ok' : 'unavailable'}).`);
}

if (downOnly) {
  try {
    await stopRecordedStack(readState());
    removeState();
    process.exit(0);
  } catch (error) {
    console.error(`Offline stack could not be stopped: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

try {
  if (seedOnly) {
    console.log(`Starting offline Neo4j at ${uri}…`);
    await run('docker', ['compose', '-p', composeProject, '-f', composeFile, 'up', '-d', '--wait']);
    await run(process.execPath, ['scripts/seed-offline.mjs']);
    console.log(`Offline Neo4j is running at ${uri} with demo data.`);
    process.exit(0);
  }

  const mockOptions = optionsFromEnv(process.env);
  validateMockOptions(mockOptions);
  lucePort = validatePort(process.env.OFFLINE_LUCE_PORT ?? DEFAULT_LUCE_PORT, 'OFFLINE_LUCE_PORT');
  ensureLocalData();
  logStream = createWriteStream(logPath, { flags: 'w' });
  log(`Offline stack log: ${logPath}`);
  currentState = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    ports: { neo4j: Number(port), api: Number(apiPort), web: Number(webPort), luce: lucePort, ...mockOptions.ports },
    logPath,
    mocksPid: null,
    devPid: null,
    lucePid: null,
    ready: false,
  };
  writeState(currentState);

  process.on('SIGINT', () => { void shutdown(0); });
  process.on('SIGTERM', () => { void shutdown(0); });

  log(`Starting offline Neo4j at ${uri}…`);
  await run('docker', ['compose', '-p', composeProject, '-f', composeFile, 'up', '-d', '--wait']);
  if (shuttingDown) throw new Error('Startup cancelled.');
  log('Seeding offline demo data…');
  await run(process.execPath, ['scripts/seed-offline.mjs']);
  if (shuttingDown) throw new Error('Startup cancelled.');

  log('Starting offline mock services…');
  mocksChild = spawn(process.execPath, ['scripts/offline-mocks/index.mjs'], {
    cwd: root,
    env: mockEnv(mockOptions),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  attachOutput(mocksChild);
  updateState({ mocksPid: mocksChild.pid });
  mocksChild.on('error', (error) => {
    log(`Offline mock services failed to start: ${error.message}`);
    void shutdown(1);
  });
  mocksChild.on('exit', (code, signal) => {
    if (shuttingDown) return;
    log(`Offline mock services exited (${signal ?? code}); stopping the stack.`);
    void shutdown(1);
  });
  await waitForMocks(mockOptions);

  log('Starting The Forge API and Vite…');
  devChild = spawn(process.execPath, ['scripts/dev.mjs'], {
    cwd: root,
    env: buildDevEnv(mockOptions, lucePort),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  attachOutput(devChild);
  updateState({ devPid: devChild.pid });
  devChild.on('error', (error) => {
    log(`Development servers failed to start: ${error.message}`);
    void shutdown(1);
  });
  devChild.on('exit', (code, signal) => {
    if (shuttingDown) return;
    log(`Development servers exited (${signal ?? code}); stopping the stack.`);
    void shutdown(1);
  });
  await waitForApp();

  log('Starting local Luce proxy…');
  luceChild = spawn(process.execPath, ['scripts/luce-dev.mjs'], {
    cwd: root,
    env: {
      ...baseOfflineEnv(),
      OFFLINE_LUCE_PORT: String(lucePort),
      PORT: apiPort,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  attachOutput(luceChild);
  updateState({ lucePid: luceChild.pid });
  luceChild.on('error', (error) => {
    log(`Local Luce proxy failed to start: ${error.message}`);
    void shutdown(1);
  });
  luceChild.on('exit', (code, signal) => {
    if (shuttingDown) return;
    log(`Local Luce proxy exited (${signal ?? code}); stopping the stack.`);
    void shutdown(1);
  });
  await waitForLuce();
  updateState({ ready: true });

  log(`Offline stack ready: Forge http://127.0.0.1:${webPort} · Luce http://127.0.0.1:${lucePort} · API http://127.0.0.1:${apiPort} · Neo4j ${uri}`);
  log(`Mock services: agent-host :${mockOptions.ports.agentHost} · release :${mockOptions.ports.release} · hostops :${mockOptions.ports.hostops} · browser :${mockOptions.ports.browser} · github :${mockOptions.ports.github}`);
  log('Use the offline demo owner documented in the README to sign in. Press Ctrl+C to stop the app and mocks; use npm run offline:down to stop Neo4j too.');
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Offline development could not start: ${message}`);
  writeLog(`[offline-dev] Offline development could not start: ${message}\n`);
  console.error('Docker must be running for the local Neo4j container. Use npm run offline:down to stop the offline stack.');
  if (shuttingDown) {
    process.exitCode = 1;
  } else {
    await shutdown(1);
  }
}
