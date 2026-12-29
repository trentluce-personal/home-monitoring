#!/usr/bin/env node
// Start the offline dev stack detached and return once it is healthy.
// Foreground `npm run offline` (scripts/offline-dev.mjs) stays for terminals.
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LUCE_PORT, validatePort } from './luce-dev.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const stateDir = resolve(root, 'temp', 'offline-stack');
const pidPath = resolve(stateDir, 'offline.pid');
const statePath = resolve(stateDir, 'offline.json');
const logPath = resolve(stateDir, 'offline.log');

const env = process.env;
const neo4jPort = env.OFFLINE_NEO4J_PORT ?? '17687';
const neo4jHttpPort = env.OFFLINE_NEO4J_HTTP_PORT ?? '17474';
const appPort = env.PORT ?? '3001';
const webPort = env.BACKLOG_WEB_PORT ?? '5173';
const lucePort = validatePort(env.OFFLINE_LUCE_PORT ?? DEFAULT_LUCE_PORT, 'OFFLINE_LUCE_PORT');
const timeoutMs = parseTimeout(env.OFFLINE_START_TIMEOUT_MS);

const appUrl = `http://127.0.0.1:${appPort}`;
const webUrl = `http://127.0.0.1:${webPort}`;
const luceUrl = `http://127.0.0.1:${lucePort}`;
const neo4jBoltUrl = `bolt://127.0.0.1:${neo4jPort}`;
const neo4jBrowserUrl = `http://127.0.0.1:${neo4jHttpPort}`;

function parseTimeout(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120000;
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readState() {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

function readPid(state) {
  try {
    const parsed = Number(readFileSync(pidPath, 'utf8').trim());
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  } catch {}
  const fromState = Number(state?.pid);
  return Number.isInteger(fromState) && fromState > 0 ? fromState : null;
}

function removeState() {
  rmSync(pidPath, { force: true });
  rmSync(statePath, { force: true });
}

function logTail(lineCount = 40) {
  try {
    const lines = readFileSync(logPath, 'utf8').split(/\r?\n/);
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-lineCount).join('\n') || '(log is empty)';
  } catch {
    return '(no log available)';
  }
}

async function fetchWithTimeout(url, timeout = 3000) {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(timeout) });
  } catch {
    return null;
  }
}

async function probeApp() {
  const response = await fetchWithTimeout(`${appUrl}/api/status`);
  if (!response) return { reachable: false, healthy: false, body: null };
  let body = null;
  try {
    body = await response.json();
  } catch {}
  const healthy = response.ok && body?.ok === true && body?.graph === 'connected';
  return { reachable: true, healthy, body };
}

async function probeWeb() {
  const response = await fetchWithTimeout(`${webUrl}/`);
  if (!response) return { reachable: false, healthy: false, status: null };
  try {
    await response.arrayBuffer();
  } catch {}
  return { reachable: true, healthy: response.status === 200, status: response.status };
}

async function probeLuce() {
  const response = await fetchWithTimeout(`${luceUrl}/login`);
  if (!response) return { reachable: false, healthy: false, status: null };
  try {
    await response.arrayBuffer();
  } catch {}
  return { reachable: true, healthy: response.status === 200, status: response.status };
}

async function checkHealth() {
  const [app, web, luce] = await Promise.all([probeApp(), probeWeb(), probeLuce()]);
  return { healthy: app.healthy && web.healthy && luce.healthy, app, web, luce };
}

function printUrls() {
  console.log(`  App:           ${appUrl}`);
  console.log(`  Web:           ${webUrl}`);
  console.log(`  Luce Lab:      ${luceUrl}`);
  console.log(`  Neo4j bolt:    ${neo4jBoltUrl}`);
  console.log(`  Neo4j browser: ${neo4jBrowserUrl}`);
}

function printRunningSummary(pid) {
  console.log('Offline stack is running.');
  console.log('  Mode:          offline (Neo4j store, auth on, seed offline-demo)');
  printUrls();
  console.log(`  Log:           ${logPath}`);
  console.log(`  PID:           ${pid}`);
  console.log('  Stop:          node scripts/offline-stop.mjs  (npm run offline:stop)');
}

function dockerReady() {
  const result = spawnSync('docker', ['info'], {
    stdio: 'ignore',
    timeout: 15000,
    windowsHide: true,
  });
  return result.status === 0;
}

async function ensureDocker() {
  if (dockerReady()) return;
  if (process.platform !== 'win32') {
    console.error('Docker is not running. Start Docker, then run this command again.');
    process.exit(1);
  }
  const dockerDesktop = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';
  if (!existsSync(dockerDesktop)) {
    console.error(`Docker is not running and Docker Desktop was not found at ${dockerDesktop}.`);
    console.error('Start Docker, then run this command again.');
    process.exit(1);
  }
  console.log('Docker is not running; starting Docker Desktop...');
  try {
    const launcher = spawn(dockerDesktop, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    launcher.on('error', () => {});
    launcher.unref();
  } catch (error) {
    console.error(`Could not start Docker Desktop: ${error?.message ?? error}`);
    process.exit(1);
  }
  const dockerDeadline = Date.now() + 120000;
  while (Date.now() < dockerDeadline) {
    await sleep(2000);
    if (dockerReady()) {
      console.log('Docker is ready.');
      return;
    }
  }
  console.error('Docker did not become ready within 120 seconds.');
  process.exit(1);
}

async function stopProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  const signalGroup = (signal) => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      if (error?.code === 'ESRCH') return false;
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
  };
  signalGroup('SIGTERM');
  const graceEnd = Date.now() + 5000;
  while (Date.now() < graceEnd && isProcessAlive(pid)) await sleep(200);
  if (isProcessAlive(pid)) signalGroup('SIGKILL');
}

async function main() {
  // 1. Idempotent fast path: both app and web are already healthy.
  const initial = await checkHealth();
  if (initial.healthy) {
    const state = readState();
    const pid = readPid(state);
    console.log('Offline stack is already running.');
    printUrls();
    console.log(`  Log:           ${state?.log ?? logPath}`);
    if (pid) console.log(`  PID:           ${pid}`);
    console.log('  Stop:          node scripts/offline-stop.mjs  (npm run offline:stop)');
    process.exit(0);
  }

  // 2. A recorded process may still be starting: wait for it instead of spawning a duplicate.
  const state = readState();
  const existingPid = readPid(state);
  const stateExists = existsSync(pidPath) || existsSync(statePath);
  const livePid = existingPid && isProcessAlive(existingPid);
  if (initial.app.healthy && initial.web.healthy && !initial.luce.healthy && !livePid) {
    console.error('The Forge app and web server are running, but the Luce Lab proxy is not.');
    console.error('The running stack was likely started by an older script without the Luce proxy.');
    console.error('Stop it first (node scripts/offline-stop.mjs / npm run offline:stop), then run offline:start again.');
    process.exit(1);
  }
  if (existingPid && isProcessAlive(existingPid)) {
    console.log(`Offline stack process ${existingPid} is already starting; waiting for health...`);
    const waitDeadline = Date.now() + timeoutMs;
    let died = false;
    while (Date.now() < waitDeadline) {
      const health = await checkHealth();
      if (health.healthy) {
        printRunningSummary(existingPid);
        process.exit(0);
      }
      if (!isProcessAlive(existingPid)) {
        died = true;
        break;
      }
      await sleep(1000);
    }
    if (!died) {
      const health = await checkHealth();
      if (health.healthy) {
        printRunningSummary(existingPid);
        process.exit(0);
      }
      console.error(
        `Timed out after ${timeoutMs}ms waiting for existing offline stack process ${existingPid} to become healthy.`,
      );
      console.error(`Run "node scripts/offline-stop.mjs" to stop it.`);
      console.error('Recent log output:');
      console.error(logTail(40));
      process.exit(1);
    }
    console.log('Previous offline stack process exited before becoming healthy; cleaning stale state.');
    removeState();
  } else if (stateExists) {
    removeState();
  }

  // 3. Docker must be available before spawning.
  await ensureDocker();

  // 4. Spawn offline-dev.mjs detached with file-backed stdio so no pipe hangs the caller.
  mkdirSync(stateDir, { recursive: true });
  const logFd = openSync(logPath, 'w');
  let child;
  try {
    child = spawn(process.execPath, ['scripts/offline-dev.mjs'], {
      cwd: root,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      env: { ...process.env },
    });
  } catch (error) {
    closeSync(logFd);
    console.error(`Failed to spawn offline dev stack: ${error?.message ?? error}`);
    process.exit(1);
  }

  let spawnError = null;
  let exited = false;
  child.once('error', (error) => {
    spawnError = error;
  });
  child.once('exit', () => {
    exited = true;
  });
  const pid = child.pid;
  child.unref();
  closeSync(logFd);

  if (!pid) {
    console.error(`Failed to spawn offline dev stack${spawnError ? `: ${spawnError.message}` : '.'}`);
    removeState();
    process.exit(1);
  }

  const startedAt = new Date().toISOString();
  const record = {
    pid,
    startedAt,
    urls: {
      app: appUrl,
      web: webUrl,
      luce: luceUrl,
      neo4jBolt: neo4jBoltUrl,
      neo4jBrowser: neo4jBrowserUrl,
    },
    ports: {
      app: Number(appPort),
      web: Number(webPort),
      luce: lucePort,
      neo4j: Number(neo4jPort),
      neo4jHttp: Number(neo4jHttpPort),
    },
    log: logPath,
    ...(env.COMPOSE_PROJECT_NAME ? { composeProject: env.COMPOSE_PROJECT_NAME } : {}),
  };
  writeFileSync(pidPath, `${pid}\n`);
  writeFileSync(statePath, `${JSON.stringify(record, null, 2)}\n`);

  // 5. Poll health until deadline, watching for an early exit.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await checkHealth();
    if (health.healthy) {
      printRunningSummary(pid);
      process.exit(0);
    }
    if (exited || spawnError || child.exitCode !== null || child.signalCode !== null) {
      console.error('Offline stack process exited before becoming healthy.');
      if (spawnError) console.error(spawnError.message);
      console.error('Recent log output:');
      console.error(logTail(40));
      removeState();
      process.exit(1);
    }
    await sleep(1000);
  }

  console.error(`Timed out after ${timeoutMs}ms waiting for the offline stack to become healthy.`);
  await stopProcessTree(pid);
  removeState();
  console.error('Stopped the spawned process tree.');
  console.error('Recent log output:');
  console.error(logTail(40));
  process.exit(1);
}

main().catch((error) => {
  console.error(`Offline stack start failed: ${error?.message ?? error}`);
  process.exit(1);
});
