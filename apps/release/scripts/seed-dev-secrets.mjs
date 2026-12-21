#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = process.env.FORGE_DEV_APP_ROOT
  ? resolve(process.env.FORGE_DEV_APP_ROOT)
  : resolve(here, '../../api');
const envFile = process.env.FORGE_DEV_ENV_FILE || '/etc/forge-dev/forge-dev.env';
const seedFile = process.env.SECRETS_SEED_FILE || '/etc/forge-dev/secrets-seed.env';
const defaultKeyPath = '/var/lib/forge-dev/secrets.key';
const seedTokenName = 'dev-seed';
export const seedTokenScopes = [
  'read:secrets',
  'read:backlog',
  'write:backlog',
  'read:models',
  'read:graph',
  'read:host',
  'release:operate',
  'host:operate',
  'read:browser',
  'browser:use',
];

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

export async function seedDevVerificationUser(store, entries) {
  const verifyEntry = entries.find(entry => entry.key.toUpperCase() === 'DEV_VERIFY_PASSWORD');
  if (!verifyEntry) {
    return { username: 'ui-verifier', action: 'skipped (no DEV_VERIFY_PASSWORD in seed)' };
  }
  if (!store?.auth) fail('Neo4j auth persistence is required to seed the dev verification user');
  const { devVerifyUsername, ensureDevVerifyUser } = await importApi('dev-verify');
  const action = await ensureDevVerifyUser(store.auth, verifyEntry.value);
  return { username: devVerifyUsername, action };
}

export async function ensureSeedToken(persistence, tokenValue) {
  const tokenHash = createHash('sha256').update(tokenValue).digest('hex');
  const tokenPrefix = tokenValue.slice(0, 12);
  const tokens = await persistence.tokens();
  const existing = tokens.find(token => token.name === seedTokenName)
    ?? tokens.find(token => token.tokenHash === tokenHash);
  const desiredScopes = [...new Set([...seedTokenScopes, ...(existing?.scopes ?? [])])];
  const unchanged = existing
    && existing.tokenHash === tokenHash
    && !existing.revokedAt
    && desiredScopes.length === existing.scopes.length
    && desiredScopes.every(scope => existing.scopes.includes(scope));
  if (unchanged) return 'unchanged';
  if (existing) await persistence.deleteToken(existing.id);
  await persistence.createToken({
    id: randomUUID(),
    name: seedTokenName,
    tokenHash,
    tokenPrefix,
    scopes: desiredScopes,
    environmentIds: existing?.environmentIds ?? [],
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  });
  return existing ? 'updated' : 'created';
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
  const agentTokenEntry = entries.find(entry => entry.key.toUpperCase() === 'FORGE_AGENT_TOKEN');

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
    const verification = await seedDevVerificationUser(store, entries);
    console.log(`Dev verification user '${verification.username}': ${verification.action}.`);
    const tokenAction = agentTokenEntry?.value
      ? await ensureSeedToken(store.secrets, agentTokenEntry.value)
      : 'skipped (no FORGE_AGENT_TOKEN in seed)';
    console.log(`Seed agent token '${seedTokenName}': ${tokenAction} (operate and browser scopes included).`);
  } finally {
    await store.close();
  }
}

const invokedDirectly = process.argv[1]
  && existsSync(process.argv[1])
  && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch(error => fail(error instanceof Error ? error.message : String(error)));
}
