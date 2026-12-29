#!/usr/bin/env node
// Report whether the offline dev stack is running and healthy.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const stateDir = resolve(root, 'temp', 'offline-stack');
const pidPath = resolve(stateDir, 'offline.pid');
const statePath = resolve(stateDir, 'offline.json');
const logPath = resolve(stateDir, 'offline.log');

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

async function fetchWithTimeout(url, timeout = 3000) {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(timeout) });
  } catch {
    return null;
  }
}

async function probeApp(appUrl) {
  const response = await fetchWithTimeout(`${appUrl}/api/status`);
  if (!response) return { reachable: false, healthy: false, body: null };
  let body = null;
  try {
    body = await response.json();
  } catch {}
  const healthy = response.ok && body?.ok === true && body?.graph === 'connected';
  return { reachable: true, healthy, body };
}

async function probeWeb(webUrl) {
  const response = await fetchWithTimeout(`${webUrl}/`);
  if (!response) return { reachable: false, healthy: false, status: null };
  try {
    await response.arrayBuffer();
  } catch {}
  return { reachable: true, healthy: response.status === 200, status: response.status };
}

async function probeLuce(luceUrl) {
  const response = await fetchWithTimeout(`${luceUrl}/login`);
  if (!response) return { reachable: false, healthy: false, status: null };
  try {
    await response.arrayBuffer();
  } catch {}
  return { reachable: true, healthy: response.status === 200, status: response.status };
}

async function main() {
  const state = readState();
  const pid = readPid(state);
  const alive = pid ? isProcessAlive(pid) : false;

  const env = process.env;
  const appPort = env.PORT ?? state?.ports?.app ?? '3001';
  const webPort = env.BACKLOG_WEB_PORT ?? state?.ports?.web ?? '5173';
  const lucePort = env.OFFLINE_LUCE_PORT ?? state?.ports?.luce ?? '5174';
  const appUrl = state?.urls?.app && env.PORT === undefined ? state.urls.app : `http://127.0.0.1:${appPort}`;
  const webUrl = state?.urls?.web && env.BACKLOG_WEB_PORT === undefined ? state.urls.web : `http://127.0.0.1:${webPort}`;
  const luceUrl = state?.urls?.luce && env.OFFLINE_LUCE_PORT === undefined
    ? state.urls.luce
    : `http://127.0.0.1:${lucePort}`;

  const [app, web, luce] = await Promise.all([probeApp(appUrl), probeWeb(webUrl), probeLuce(luceUrl)]);
  const healthy = app.healthy && web.healthy && luce.healthy;
  const running = alive || healthy;

  console.log(`Offline stack: ${running ? 'running' : 'not running'}`);
  console.log(`  Healthy:      ${healthy ? 'yes' : 'no'}`);
  console.log(`  PID:          ${pid ? `${pid} (${alive ? 'alive' : 'not alive'})` : 'none recorded'}`);
  console.log(`  App:          ${appUrl}`);
  console.log(`  /api/status:  ${app.reachable ? JSON.stringify(app.body) : 'unreachable'}`);
  console.log(
    `  Web:          ${webUrl} (${web.reachable ? `HTTP ${web.status}` : 'unreachable'})`,
  );
  console.log(
    `  Luce Lab:     ${luceUrl} (${luce.reachable ? `HTTP ${luce.status}` : 'unreachable'})`,
  );
  console.log(`  Log:          ${state?.log ?? logPath}`);
  console.log(`  State:        ${statePath}`);
  console.log(`  PID file:     ${pidPath}`);

  process.exit(healthy ? 0 : 1);
}

main().catch((error) => {
  console.error(`Offline stack status failed: ${error?.message ?? error}`);
  process.exit(1);
});
