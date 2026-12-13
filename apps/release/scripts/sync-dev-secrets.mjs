#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = process.env.FORGE_DEV_APP_ROOT
  ? resolve(process.env.FORGE_DEV_APP_ROOT)
  : resolve(here, '../../api');
const envFile = process.env.FORGE_DEV_ENV_FILE || '/etc/forge-dev/forge-dev.env';
const defaultKeyPath = '/var/lib/forge-dev/secrets.key';

function fail(message) {
  console.error(`sync-dev-secrets: ${message}`);
  process.exit(1);
}

function warn(message) {
  console.warn(`sync-dev-secrets: ${message}`);
}

function loadEnvFile(path) {
  if (!existsSync(path)) return false;
  try {
    process.loadEnvFile(path);
  } catch {
    fail(`could not load ${path}; check its syntax (values are not shown)`);
  }
  return true;
}

async function importApi(moduleName) {
  const src = resolve(appRoot, 'src', `${moduleName}.ts`);
  const dist = resolve(appRoot, 'dist', `${moduleName}.js`);
  const target = existsSync(src) ? src : dist;
  if (!existsSync(target)) fail(`missing ${moduleName} module under ${appRoot}`);
  return import(pathToFileURL(target).href);
}

function requireDevKey(path) {
  if (!existsSync(path)) fail(`missing dev secrets key at ${path}; create it before syncing`);
  const info = statSync(path);
  if (info.size !== 32) fail(`dev secrets key at ${path} must be 32 bytes`);
  if ((info.mode & 0o077) !== 0) fail(`dev secrets key at ${path} must be mode 0600`);
}

async function main() {
  if (!loadEnvFile(envFile) && !process.env.NEO4J_URI) {
    fail(`missing ${envFile}; set NEO4J_URI/NEO4J_USER/NEO4J_PASSWORD or FORGE_DEV_ENV_FILE`);
  }
  const environment = (process.env.ENVIRONMENT || 'dev').trim();
  if (environment === 'prod') fail('refusing to sync in prod; set ENVIRONMENT=dev');
  const keyPath = process.env.SECRETS_KEY_PATH || defaultKeyPath;

  const prodApiUrl = (process.env.PROD_API_URL || '').trim();
  if (!prodApiUrl) {
    warn('no PROD_API_URL configured; skipping shared secret sync.');
    return;
  }
  const token = (process.env.RELEASE_SERVICE_TOKEN || '').trim();
  if (!token) {
    warn('no RELEASE_SERVICE_TOKEN configured; skipping shared secret sync.');
    return;
  }

  const { assertSecretsKeyAllowed, SecretsService } = await importApi('secrets');
  assertSecretsKeyAllowed(environment, keyPath);
  requireDevKey(keyPath);

  const { createSharedSecretsSync } = await importApi('shared-secrets-sync');
  const { openConfiguredBacklogStore } = await importApi('neo4j-store');
  const store = await openConfiguredBacklogStore(process.env);
  if (!store?.secrets) fail('BACKLOG_STORE=neo4j with NEO4J_* is required to sync secrets');
  try {
    const service = new SecretsService(store.secrets, { keyPath, canShare: false });
    const sync = createSharedSecretsSync(service, { prodApiUrl, token, timeoutMs: 15000 });
    const result = await sync.sync({ force: true, actor: 'dev-sync' });
    console.log(`Synced dev shared secrets from prod: ${result.synced} synced, ${result.deleted} deleted, ${result.skipped} skipped, ${result.conflicts.length} conflicts.`);
  } finally {
    await store.close();
  }
}

main().catch(error => fail(error instanceof Error ? error.message : String(error)));
