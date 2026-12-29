import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LUCE_PORT, validatePort } from './luce-dev.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = process.env.OFFLINE_NEO4J_PORT ?? '17687';
const password = process.env.OFFLINE_NEO4J_PASSWORD ?? 'forge-offline-dev';
const uri = `bolt://127.0.0.1:${port}`;
const seedOnly = process.argv.includes('--seed');
const lucePort = validatePort(process.env.OFFLINE_LUCE_PORT ?? DEFAULT_LUCE_PORT, 'OFFLINE_LUCE_PORT');
const appPort = process.env.PORT ?? '3001';
const env = {
  ...process.env,
  OFFLINE_NEO4J_PORT: port,
  OFFLINE_NEO4J_PASSWORD: password,
  OFFLINE_NEO4J_URI: uri,
};

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`${command} exited (${code ?? 'signal'}).`)));
  });
}

try {
  console.log(`Starting offline Neo4j at ${uri}…`);
  await run('docker', ['compose', '-f', 'compose.offline.yaml', 'up', '-d', '--wait']);
  await run(process.execPath, ['scripts/seed-offline.mjs']);
  if (seedOnly) {
    console.log(`Offline Neo4j is running at ${uri} with demo data.`);
    process.exit(0);
  }

  const dev = spawn(process.execPath, ['scripts/dev.mjs'], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...env,
      BACKLOG_STORE: 'neo4j',
      NEO4J_URI: uri,
      NEO4J_USER: 'neo4j',
      NEO4J_PASSWORD: password,
      NEO4J_DATABASE: 'neo4j',
      PUBLIC_ORIGINS: `http://127.0.0.1:${lucePort}`,
      PUBLIC_ORIGIN: '',
      AGENT_ORIGIN: '',
      PUBLIC_SITE_HOSTS: 'thelucelab.com,www.thelucelab.com',
    },
  });

  console.log(`Starting Luce Lab proxy at http://127.0.0.1:${lucePort} -> http://127.0.0.1:${appPort} (Host: thelucelab.com)…`);
  const luce = spawn(process.execPath, ['scripts/luce-dev.mjs'], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...env,
      OFFLINE_LUCE_PORT: String(lucePort),
      PORT: appPort,
    },
  });

  let stopping = false;
  const kill = (child) => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  };
  const stop = () => {
    stopping = true;
    kill(dev);
    kill(luce);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let failed = false;
  dev.on('exit', (code) => {
    if (!stopping) kill(luce);
    if (!failed) process.exitCode = code ?? 0;
    console.log(`Offline Neo4j is still running at ${uri}. Stop it with npm run offline:down.`);
  });
  luce.on('exit', (code, signal) => {
    if (stopping) return;
    failed = true;
    console.error(`Luce Lab proxy exited unexpectedly (${signal ?? code}). Stopping offline development.`);
    kill(dev);
    process.exitCode = 1;
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Offline development could not start: ${message}`);
  console.error('Docker must be running. Use npm run offline:down to stop the offline Neo4j container.');
  process.exitCode = 1;
}
