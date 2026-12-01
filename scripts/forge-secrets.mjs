#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_URL = 'https://agent.thelucelab.com';
const USAGE = `Usage:
  forge-secrets list [environment]
  forge-secrets pull <environment> [--output .env] [--force]
  forge-secrets export <environment>
  forge-secrets get <environment> <KEY>

Config: environment variables or ~/.config/forge/agent.env (0600)
  FORGE_AGENT_URL
  FORGE_ACCESS_CLIENT_ID
  FORGE_ACCESS_CLIENT_SECRET
  FORGE_AGENT_TOKEN
`;

export function parseDotenv(text) {
  const entries = [];
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trimStart();
    const equals = line.indexOf('=');
    if (equals <= 0) throw new Error(`Invalid .env line: ${line.slice(0, 60)}`);
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1);
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(["\\rn])/g, (_, character) => {
        if (character === 'n') return '\n';
        if (character === 'r') return '\r';
        return character;
      });
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    entries.push({ key, value });
  }
  return entries;
}

export function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function formatExports(entries) {
  if (!entries.length) return '';
  return entries
    .slice()
    .sort((left, right) => left.key.localeCompare(right.key))
    .map(entry => `export ${entry.key}=${shellQuote(entry.value)}`)
    .join('\n') + '\n';
}

export function atomicWrite(path, text, force = false) {
  const target = resolve(path);
  if (!force && existsSync(target)) throw new Error(`Refusing to overwrite ${target}; use --force.`);
  const temporary = resolve(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(descriptor, text, 'utf8');
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  try {
    renameSync(temporary, target);
    chmodSync(target, 0o600);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
  return target;
}

export function loadConfig(environment = process.env) {
  const configPath = environment.FORGE_AGENT_CONFIG || resolve(homedir(), '.config/forge/agent.env');
  const file = new Map();
  if (existsSync(configPath)) {
    const mode = statSync(configPath).mode & 0o777;
    if (mode & 0o077) process.stderr.write(`Warning: ${configPath} is mode ${mode.toString(8)}; use 0600.\n`);
    for (const entry of parseDotenv(readFileSync(configPath, 'utf8'))) file.set(entry.key, entry.value);
  }
  const pick = (name, fallback = '') => environment[name] ?? file.get(name) ?? fallback;
  const url = pick('FORGE_AGENT_URL', DEFAULT_URL).replace(/\/+$/, '');
  const token = pick('FORGE_AGENT_TOKEN');
  const clientId = pick('FORGE_ACCESS_CLIENT_ID');
  const clientSecret = pick('FORGE_ACCESS_CLIENT_SECRET');
  if (!/^https?:\/\//.test(url)) throw new Error('FORGE_AGENT_URL must start with http:// or https://.');
  if (!token) throw new Error(`Missing FORGE_AGENT_TOKEN in environment or ${configPath}.`);
  if (Boolean(clientId) !== Boolean(clientSecret)) {
    throw new Error('Set both FORGE_ACCESS_CLIENT_ID and FORGE_ACCESS_CLIENT_SECRET, or neither.');
  }
  return { url, token, clientId, clientSecret, configPath };
}

export async function request(config, path, init = {}) {
  const headers = {
    Accept: 'application/json',
    ...init.headers,
    Authorization: `Bearer ${config.token}`,
  };
  if (config.clientId && config.clientSecret) {
    headers['CF-Access-Client-Id'] = config.clientId;
    headers['CF-Access-Client-Secret'] = config.clientSecret;
  }
  const response = await fetch(`${config.url}${path}`, { ...init, headers });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Forge request failed (${response.status}): ${body.slice(0, 300)}`);
  }
  return response;
}

async function getJson(config, path) {
  return (await request(config, path)).json();
}

async function environments(config) {
  const body = await getJson(config, '/api/agent/secrets/environments');
  return Array.isArray(body.environments) ? body.environments : [];
}

function findEnvironment(list, name) {
  const found = list.find(item => item.id === name)
    ?? list.find(item => item.name === name)
    ?? list.find(item => item.name.toLowerCase() === name.toLowerCase());
  if (!found) {
    const available = list.map(item => item.name).join(', ') || 'none';
    throw new Error(`Environment not found: ${name}. Available: ${available}`);
  }
  return found;
}

async function environmentText(config, name) {
  const environment = findEnvironment(await environments(config), name);
  return (await request(config, `/api/agent/secrets/environments/${environment.id}/env`)).text();
}

async function secretValue(config, name, key) {
  const environment = findEnvironment(await environments(config), name);
  const body = await getJson(config, `/api/agent/secrets/environments/${environment.id}/secrets`);
  const secrets = Array.isArray(body.secrets) ? body.secrets : [];
  const secret = secrets.find(item => item.key.toLowerCase() === key.toLowerCase());
  if (!secret) throw new Error(`Secret not found: ${key} in ${environment.name}`);
  const revealed = await getJson(config, `/api/agent/secrets/${secret.id}/reveal`);
  return revealed.secret.value;
}

export function pullOptions(args) {
  let output = '.env';
  let force = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--force' || argument === '-f') force = true;
    else if (argument === '--output' || argument === '-o') {
      output = args[index + 1];
      if (!output) throw new Error('--output requires a path.');
      index += 1;
    } else throw new Error(`Unknown option: ${argument}`);
  }
  return { output, force };
}

export async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return;
  }
  const config = loadConfig();
  if (command === 'list') {
    if (rest[0]) {
      const environment = findEnvironment(await environments(config), rest[0]);
      const body = await getJson(config, `/api/agent/secrets/environments/${environment.id}/secrets`);
      for (const secret of body.secrets ?? []) process.stdout.write(`${secret.key}\n`);
    } else {
      for (const environment of await environments(config)) process.stdout.write(`${environment.name}\n`);
    }
    return;
  }
  if (command === 'pull') {
    if (!rest[0]) throw new Error(`pull requires an environment.\n${USAGE}`);
    const { output, force } = pullOptions(rest.slice(1));
    const text = await environmentText(config, rest[0]);
    const target = atomicWrite(output, text, force);
    process.stdout.write(`Wrote ${target}\n`);
    return;
  }
  if (command === 'export') {
    if (!rest[0]) throw new Error(`export requires an environment.\n${USAGE}`);
    process.stdout.write(formatExports(parseDotenv(await environmentText(config, rest[0]))));
    return;
  }
  if (command === 'get') {
    if (!rest[0] || !rest[1]) throw new Error(`get requires an environment and key.\n${USAGE}`);
    const value = await secretValue(config, rest[0], rest[1]);
    process.stdout.write(value);
    if (!value.endsWith('\n')) process.stdout.write('\n');
    return;
  }
  throw new Error(`Unknown command: ${command}\n${USAGE}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
