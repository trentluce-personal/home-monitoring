import { loadConfig } from './config.ts';
import { ConfigWatcher } from './config-watcher.ts';
import { createAgentHostServer } from './server.ts';

const config = loadConfig();
const { server, service } = createAgentHostServer(config);
const watcher = new ConfigWatcher({ globalConfigRoot: config.globalConfigRoot, service });

service.cleanupStale().catch(error => {
  console.error('agent-host stale cleanup failed:', error);
});

watcher.start();

server.listen(config.port, config.host, () => {
  console.log(`agent-host listening at http://${config.host}:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    watcher.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
