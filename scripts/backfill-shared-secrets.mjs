#!/usr/bin/env node
import neo4j from 'neo4j-driver';

// Keep in sync with sharedSecretKeys in apps/api/src/secrets.ts.
const sharedKeys = [
  'GITHUB_TOKEN',
  'GITHUB_PUSH_TOKEN',
  'DEEP_INFRA_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'FORGE_ACCESS_CLIENT_ID',
  'FORGE_ACCESS_CLIENT_SECRET',
];

const dryRun = process.argv.includes('--dry-run');

if (process.env.FORGE_ENV_FILE) {
  try {
    process.loadEnvFile(process.env.FORGE_ENV_FILE);
  } catch (error) {
    console.warn(`Could not load FORGE_ENV_FILE: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (process.env.ENVIRONMENT?.trim() !== 'prod') {
  console.error('Set ENVIRONMENT=prod before running the shared-secret backfill.');
  process.exit(1);
}

const uri = process.env.NEO4J_URI?.trim();
const user = process.env.NEO4J_USER?.trim();
const password = process.env.NEO4J_PASSWORD;
const database = process.env.NEO4J_DATABASE?.trim() || undefined;

if (!uri || !user || !password) {
  console.error('Set NEO4J_URI, NEO4J_USER, and NEO4J_PASSWORD (or FORGE_ENV_FILE).');
  process.exit(1);
}

const driver = neo4j.driver(uri, neo4j.auth.basic(user, password));

try {
  const session = driver.session(database ? { database } : {});
  try {
    const query = `
      MATCH (e:SecretEnvironment {nameKey:'forge'})
      MATCH (s:Secret {environmentId:e.id})
      WHERE s.key IN $keys
      RETURN s.key AS key, coalesce(s.shared, false) AS wasShared
      ORDER BY key
    `;
    const result = dryRun
      ? await session.executeRead(tx => tx.run(query, { keys: sharedKeys }))
      : await session.executeWrite(async tx => {
          const found = await tx.run(query, { keys: sharedKeys });
          if (found.records.length) {
            await tx.run(`
              MATCH (e:SecretEnvironment {nameKey:'forge'})
              MATCH (s:Secret {environmentId:e.id})
              WHERE s.key IN $keys
              SET s.shared = true
            `, { keys: sharedKeys });
          }
          return found;
        });

    const found = new Map();
    for (const record of result.records) {
      found.set(String(record.get('key')), Boolean(record.get('wasShared')));
    }

    if (!found.size) {
      console.log('No matching secrets found in the Forge environment. Nothing changed.');
    }
    for (const [key, wasShared] of found) {
      if (dryRun) {
        console.log(`${wasShared ? 'already shared' : 'would update'}: ${key}`);
      } else {
        console.log(`${wasShared ? 'already shared' : 'updated'}: ${key}`);
      }
    }
    const missing = sharedKeys.filter(key => !found.has(key));
    if (missing.length) {
      console.log(`missing (not created): ${missing.join(', ')}`);
    }
    console.log(`${dryRun ? 'Dry run' : 'Backfill'} complete: ${found.size} matched, ${missing.length} missing.`);
  } finally {
    await session.close();
  }
} catch (error) {
  console.error('Shared-secret backfill failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await driver.close();
}
