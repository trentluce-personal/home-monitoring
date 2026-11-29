import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = process.env.OFFLINE_NEO4J_PORT ?? '17687';
const password = process.env.OFFLINE_NEO4J_PASSWORD ?? 'forge-offline-dev';
const uri = `bolt://127.0.0.1:${port}`;
const seedOnly = process.argv.includes('--seed');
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
    env: {
      ...env,
      BACKLOG_STORE: 'neo4j',
      NEO4J_URI: uri,
      NEO4J_USER: 'neo4j',
      NEO4J_PASSWORD: password,
      NEO4J_DATABASE: 'neo4j',
    },
  });

  const stop = () => {
    if (dev.exitCode === null && dev.signalCode === null) dev.kill('SIGTERM');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  dev.on('exit', (code) => {
    process.exitCode = code ?? 0;
    console.log(`Offline Neo4j is still running at ${uri}. Stop it with npm run offline:down.`);
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Offline development could not start: ${message}`);
  console.error('Docker must be running. Use npm run offline:down to stop the offline Neo4j container.');
  process.exitCode = 1;
}
