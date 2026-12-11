import { loadConfig } from './config.ts';
import { createReleaseServer } from './server.ts';

const config = loadConfig();
const { server } = createReleaseServer(config);

server.listen(config.port, config.host, () => {
  console.log(`forge-release listening at http://${config.host}:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
