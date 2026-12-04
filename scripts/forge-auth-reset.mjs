import { randomBytes, scryptSync } from 'node:crypto';
import neo4j from 'neo4j-driver';

try { process.loadEnvFile(); }
catch (error) { if (error?.code !== 'ENOENT') throw error; }

const args = process.argv.slice(2);
const userIndex = args.indexOf('--user');
const username = userIndex >= 0 ? args[userIndex + 1] : args[0];
const password = process.env.FORGE_NEW_PASSWORD;
const uri = process.env.NEO4J_URI;
const neo4jUser = process.env.NEO4J_USER ?? 'neo4j';
const neo4jPassword = process.env.NEO4J_PASSWORD;
const database = process.env.NEO4J_DATABASE ?? 'neo4j';

if (!username || !password || !uri || !neo4jPassword) {
  console.error('Usage: NEO4J_URI=... NEO4J_PASSWORD=... FORGE_NEW_PASSWORD=... node scripts/forge-auth-reset.mjs --user <username>');
  console.error('Resets a Forge password, re-enables the account, and revokes its sessions.');
  process.exit(2);
}
if (password.length < 10 || password.length > 200) {
  console.error('FORGE_NEW_PASSWORD must be 10–200 characters.');
  process.exit(2);
}

const N = 32_768;
const salt = randomBytes(16);
const derived = scryptSync(password, salt, 32, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const passwordHash = `scrypt$${N}$8$1$${salt.toString('hex')}$${derived.toString('hex')}`;

const driver = neo4j.driver(uri, neo4j.auth.basic(neo4jUser, neo4jPassword), { disableLosslessIntegers: true });
const session = driver.session({ database });
try {
  const result = await session.executeWrite(async (tx) => {
    const now = new Date().toISOString();
    const updated = await tx.run(`
      MATCH (u:ForgeUser {usernameKey:$usernameKey})
      SET u.passwordHash=$passwordHash, u.mustChangePassword=true,
          u.disabledAt=null, u.updatedAt=$now
      RETURN u.id AS id
    `, { usernameKey: username.trim().toLowerCase(), passwordHash, now });
    if (!updated.records.length) return null;
    const id = updated.records[0].get('id');
    await tx.run('MATCH (s:ForgeSession {userId:$id}) DETACH DELETE s', { id });
    return id;
  });
  if (!result) {
    console.error(`No Forge user named "${username}".`);
    process.exitCode = 1;
  } else {
    console.log(`Reset password for "${username}". They must change it on next sign-in.`);
  }
} catch (error) {
  console.error('Password reset failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await session.close();
  await driver.close();
}
