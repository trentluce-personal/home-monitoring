#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, '../../api');
const envFile = process.env.FORGE_DEV_ENV_FILE || '/etc/forge-dev/forge-dev.env';
const seedFile = process.env.SECRETS_SEED_FILE || '/etc/forge-dev/secrets-seed.env';
const defaultKeyPath = '/var/lib/forge-dev/secrets.key';

function fail(message) {
  console.error(`seed-dev-secrets: ${message}`);
  process.exit(1);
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

function readSeedFile(path) {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) fail(`${path} must be mode 0600 (found ${mode.toString(8)})`);
  return readFileSync(path, 'utf8');
}

function requireDevKey(path) {
  if (!existsSync(path)) fail(`missing dev secrets key at ${path}; create it before seeding`);
  const info = statSync(path);
  if (info.size !== 32) fail(`dev secrets key at ${path} must be 32 bytes`);
  if ((info.mode & 0o077) !== 0) fail(`dev secrets key at ${path} must be mode 0600`);
}

async function main() {
  if (!loadEnvFile(envFile) && !process.env.NEO4J_URI) {
    fail(`missing ${envFile}; set NEO4J_URI/NEO4J_USER/NEO4J_PASSWORD or FORGE_DEV_ENV_FILE`);
  }
  const environment = (process.env.ENVIRONMENT || 'dev').trim();
  if (environment === 'prod') fail('refusing to seed prod; set ENVIRONMENT=dev');
  const keyPath = process.env.SECRETS_KEY_PATH || defaultKeyPath;

  const { assertSecretsKeyAllowed, parseEnv, SecretsService } = await importApi('secrets');
  assertSecretsKeyAllowed(environment, keyPath);
  requireDevKey(keyPath);

  if (!existsSync(seedFile)) {
    console.log(`No seed file at ${seedFile}; nothing to seed.`);
    return;
  }
  const entries = parseEnv(readSeedFile(seedFile));
  if (!entries.length) {
    console.log(`No entries in ${seedFile}; nothing to seed.`);
    return;
  }

  const { openConfiguredBacklogStore } = await importApi('neo4j-store');
  const store = await openConfiguredBacklogStore(process.env);
  if (!store?.secrets) fail('BACKLOG_STORE=neo4j with NEO4J_* is required to seed secrets');
  try {
    const service = new SecretsService(store.secrets, { keyPath, canShare: false });
    let forge = (await service.environments()).find(item => item.name.toLowerCase() === 'forge');
    if (!forge) forge = await service.createEnvironment({ name: 'Forge' });
    const existing = new Map((await service.secrets(forge.id)).map(item => [item.key.toLowerCase(), item]));
    const created = [];
    const updated = [];
    const skipped = [];
    for (const entry of entries) {
      const prior = existing.get(entry.key.toLowerCase());
      if (prior?.source === 'prod') {
        skipped.push(entry.key);
        continue;
      }
      if (prior) {
        await service.updateSecret(prior.id, { value: entry.value, description: prior.description || 'Dev seed' });
        updated.push(entry.key);
      } else {
        await service.createSecret(forge.id, { key: entry.key, value: entry.value, description: 'Dev seed' });
        created.push(entry.key);
      }
    }
    console.log(`Seeded dev secrets: ${created.length} created, ${updated.length} updated, ${skipped.length} skipped (prod-managed).`);
    if (created.length) console.log(`created: ${created.join(', ')}`);
    if (updated.length) console.log(`updated: ${updated.join(', ')}`);
    if (skipped.length) console.log(`skipped: ${skipped.join(', ')}`);
  } finally {
    await store.close();
  }
}

main().catch(error => fail(error instanceof Error ? error.message : String(error)));
