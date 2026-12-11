import { loadConfig } from './config.ts';
import { createHostopsServer } from './server.ts';

const config = loadConfig();
const { server } = createHostopsServer(config);

server.listen(config.port, config.host, () => {
  console.log(`forge-hostops listening at http://${config.host}:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
