import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createAgentHostMock } from './agent-host.mjs';
import { createBrowserMock } from './browser.mjs';
import { createGitHubMock } from './github.mjs';
import { createHostopsMock } from './hostops.mjs';
import { createReleaseMock } from './release.mjs';
import { closeServer, listenOn } from './shared.mjs';

export const DEFAULT_MOCK_PORTS = {
  agentHost: 13003,
  release: 13005,
  hostops: 13007,
  browser: 13008,
  github: 13009,
};

export const DEFAULT_MOCK_TOKENS = {
  release: 'offline-release-token',
  hostops: 'offline-hostops-token',
  browser: 'offline-browser-token',
  agentHost: 'offline-agent-token',
  github: 'offline-github-token',
};

export async function startOfflineMockStack(options = {}) {
  const host = options.host ?? '127.0.0.1';
  const ports = { ...DEFAULT_MOCK_PORTS, ...(options.ports ?? {}) };
  const tokens = { ...DEFAULT_MOCK_TOKENS, ...(options.tokens ?? {}) };
  const clientId = options.clientId ?? 'offline-mock-client';
  const clientSecret = options.clientSecret ?? 'offline-mock-secret';

  const mocks = {
    release: createReleaseMock({ token: tokens.release }),
    hostops: createHostopsMock({ token: tokens.hostops }),
    browser: createBrowserMock({ token: tokens.browser }),
    agentHost: createAgentHostMock({ token: tokens.agentHost }),
    github: createGitHubMock({ token: tokens.github, clientId, clientSecret, host }),
  };

  const actualPorts = {};
  try {
    for (const [name, mock] of Object.entries(mocks)) {
      actualPorts[name] = await listenOn(mock.server, host, Number(ports[name]));
    }
  } catch (error) {
    for (const mock of Object.values(mocks)) await closeServer(mock.server).catch(() => {});
    throw error;
  }

  const urls = {
    release: `http://${host}:${actualPorts.release}`,
    hostops: `http://${host}:${actualPorts.hostops}`,
    browser: `http://${host}:${actualPorts.browser}`,
    agentHost: `http://${host}:${actualPorts.agentHost}`,
    github: `http://${host}:${actualPorts.github}`,
  };

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    mocks.agentHost.close();
    await Promise.all(Object.values(mocks).map((mock) => closeServer(mock.server)));
  }

  return {
    host,
    ports: actualPorts,
    urls,
    tokens,
    clientId,
    clientSecret,
    mocks,
    servers: Object.fromEntries(Object.entries(mocks).map(([name, mock]) => [name, mock.server])),
    state: Object.fromEntries(Object.entries(mocks).map(([name, mock]) => [name, mock.state])),
    close,
  };
}

export function optionsFromEnv(env = process.env) {
  return {
    host: '127.0.0.1',
    ports: {
      agentHost: envPortFrom(env, 'OFFLINE_MOCK_AGENT_HOST_PORT', DEFAULT_MOCK_PORTS.agentHost),
      release: envPortFrom(env, 'OFFLINE_MOCK_RELEASE_PORT', DEFAULT_MOCK_PORTS.release),
      hostops: envPortFrom(env, 'OFFLINE_MOCK_HOSTOPS_PORT', DEFAULT_MOCK_PORTS.hostops),
      browser: envPortFrom(env, 'OFFLINE_MOCK_BROWSER_PORT', DEFAULT_MOCK_PORTS.browser),
      github: envPortFrom(env, 'OFFLINE_MOCK_GITHUB_PORT', DEFAULT_MOCK_PORTS.github),
    },
    tokens: {
      release: envTokenFrom(env, 'OFFLINE_MOCK_RELEASE_TOKEN', DEFAULT_MOCK_TOKENS.release),
      hostops: envTokenFrom(env, 'OFFLINE_MOCK_HOSTOPS_TOKEN', DEFAULT_MOCK_TOKENS.hostops),
      browser: envTokenFrom(env, 'OFFLINE_MOCK_BROWSER_TOKEN', DEFAULT_MOCK_TOKENS.browser),
      agentHost: envTokenFrom(env, 'OFFLINE_MOCK_AGENT_HOST_TOKEN', DEFAULT_MOCK_TOKENS.agentHost),
      github: envTokenFrom(env, 'OFFLINE_MOCK_GITHUB_TOKEN', DEFAULT_MOCK_TOKENS.github),
    },
    clientId: envTokenFrom(env, 'OFFLINE_MOCK_GITHUB_CLIENT_ID', 'offline-mock-client'),
    clientSecret: envTokenFrom(env, 'OFFLINE_MOCK_GITHUB_CLIENT_SECRET', 'offline-mock-secret'),
  };
}

function envPortFrom(env, name, fallback) {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`${name} must be an integer from 0 to 65535.`);
  }
  return value;
}

function envTokenFrom(env, name, fallback) {
  const value = env[name]?.trim();
  return value || fallback;
}

async function main() {
  const stack = await startOfflineMockStack(optionsFromEnv());
  for (const [name, url] of Object.entries(stack.urls)) {
    console.log(`Offline mock ${name} listening at ${url}`);
  }
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await stack.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => { void stop(); });
  process.on('SIGTERM', () => { void stop(); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Offline mock stack failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
