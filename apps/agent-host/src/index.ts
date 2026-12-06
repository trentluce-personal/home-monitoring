import { loadConfig } from './config.ts';
import { createAgentHostServer } from './server.ts';

const config = loadConfig();
const { server, service } = createAgentHostServer(config);

service.cleanupStale().catch(error => {
  console.error('agent-host stale cleanup failed:', error);
});

server.listen(config.port, config.host, () => {
  console.log(`agent-host listening at http://${config.host}:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
