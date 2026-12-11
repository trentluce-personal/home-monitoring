import { loadConfig } from './config.ts';
import { PlaywrightBrowserManager } from './browser.ts';
import { createBrowserServer } from './server.ts';

const config = loadConfig();
const manager = new PlaywrightBrowserManager(config);
const { server } = createBrowserServer(config, { manager });

const health = await manager.health();
if (health.chrome === 'unavailable') {
  console.error('forge-browser startup check failed: Chrome is unavailable');
} else {
  console.log(`forge-browser chrome: ${health.chrome}`);
}

server.listen(config.port, config.host, () => {
  console.log(`forge-browser listening at http://${config.host}:${config.port}`);
});

let stopping = false;

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`forge-browser shutting down on ${signal}`);
  server.close();
  await manager.shutdown().catch(error => {
    console.error(
      'browser shutdown failed:',
      error instanceof Error ? error.message : String(error),
    );
  });
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
