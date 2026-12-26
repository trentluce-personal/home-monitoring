#!/usr/bin/env node
// Stop the detached offline dev stack process tree and the offline Neo4j container.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const stateDir = resolve(root, 'temp', 'offline-stack');
const pidPath = resolve(stateDir, 'offline.pid');
const statePath = resolve(stateDir, 'offline.json');

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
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

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function killProcessTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && isProcessAlive(pid)) await sleep(100);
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
  const killEnd = Date.now() + 2000;
  while (Date.now() < killEnd && isProcessAlive(pid)) await sleep(100);
}

async function main() {
  const state = readState();
  const pid = readPid(state);

  if (pid && isProcessAlive(pid)) {
    console.log(`Stopping offline stack process tree (pid ${pid})...`);
    await killProcessTree(pid);
    if (isProcessAlive(pid)) {
      console.log(`Process ${pid} is still exiting.`);
    } else {
      console.log(`Stopped process tree (pid ${pid}).`);
    }
  } else if (pid) {
    console.log(`Offline stack process ${pid} is not running.`);
  } else {
    console.log('No offline stack process recorded.');
  }

  const removed = [];
  if (existsSync(pidPath)) {
    rmSync(pidPath, { force: true });
    removed.push('offline.pid');
  }
  if (existsSync(statePath)) {
    rmSync(statePath, { force: true });
    removed.push('offline.json');
  }
  if (removed.length) console.log(`Removed state files: ${removed.join(', ')}.`);
  else console.log('No state files to remove.');

  const project = process.env.COMPOSE_PROJECT_NAME ?? state?.composeProject;
  const env = {
    ...process.env,
    ...(project ? { COMPOSE_PROJECT_NAME: project } : {}),
  };
  console.log(
    `Stopping offline Neo4j container${project ? ` (project ${project})` : ''}...`,
  );
  const result = spawnSync('docker', ['compose', '-f', 'compose.offline.yaml', 'down'], {
    cwd: root,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) {
    console.error(`Could not run docker compose down: ${result.error.message}`);
  } else if (result.status !== 0) {
    console.error(`docker compose down exited with code ${result.status ?? 'signal'}.`);
  } else {
    console.log('Offline Neo4j container stopped (volume preserved).');
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(`Offline stack stop failed: ${error?.message ?? error}`);
  process.exit(0);
});
