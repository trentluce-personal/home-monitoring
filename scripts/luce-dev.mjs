import { createServer, request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_LUCE_PORT = 5174;
export const LUCE_SITE_HOST = 'thelucelab.com';

export function validatePort(value, name = 'PORT', { allowZero = false } = {}) {
  const port = typeof value === 'number' ? value : Number(value);
  const minimum = allowZero ? 0 : 1;
  if (!Number.isInteger(port) || port < minimum || port > 65535) {
    throw new Error(`${name} must be an integer from ${minimum} to 65535.`);
  }
  return port;
}

export function createLuceProxy(options = {}) {
  const upstreamHost = options.upstreamHost ?? '127.0.0.1';
  const upstreamPort = validatePort(options.upstreamPort ?? process.env.PORT ?? 3001, 'PORT');
  const siteHost = options.siteHost ?? LUCE_SITE_HOST;

  return createServer((request, response) => {
    const headers = { ...request.headers, host: siteHost };
    delete headers['x-forwarded-host'];
    delete headers['x-forwarded-proto'];

    const upstream = httpRequest({
      hostname: upstreamHost,
      port: upstreamPort,
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      headers,
    }, (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.on('error', () => response.destroy());
      upstreamResponse.pipe(response);
    });

    upstream.on('error', () => {
      if (!response.headersSent) {
        response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Bad gateway');
      } else {
        response.destroy();
      }
    });
    request.on('aborted', () => upstream.destroy());
    request.on('error', () => upstream.destroy());
    request.pipe(upstream);
  });
}

export async function startLuceDevProxy(options = {}) {
  const host = '127.0.0.1';
  const portValue = options.port ?? process.env.OFFLINE_LUCE_PORT ?? DEFAULT_LUCE_PORT;
  const port = validatePort(portValue, options.portName ?? 'OFFLINE_LUCE_PORT', { allowZero: options.allowZero === true });
  const upstreamPort = validatePort(options.upstreamPort ?? process.env.PORT ?? 3001, 'PORT', { allowZero: options.allowZero === true });
  const server = createLuceProxy({
    upstreamHost: options.upstreamHost ?? '127.0.0.1',
    upstreamPort,
    siteHost: options.siteHost ?? LUCE_SITE_HOST,
  });
  await new Promise((resolvePromise, reject) => {
    const onError = (error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolvePromise(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  let closed = false;
  return {
    server,
    host,
    port: actualPort,
    upstreamPort,
    url: `http://${host}:${actualPort}`,
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

async function main() {
  const proxy = await startLuceDevProxy();
  console.log(`Luce offline proxy listening at ${proxy.url} -> http://127.0.0.1:${proxy.upstreamPort} (Host: ${LUCE_SITE_HOST})`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await proxy.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => { void stop(); });
  process.on('SIGTERM', () => { void stop(); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Luce offline proxy failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
