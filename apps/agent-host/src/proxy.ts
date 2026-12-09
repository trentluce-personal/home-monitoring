import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';

export interface ProxyTarget {
  host: string;
  port: number;
  headers?: Record<string, string>;
  stripOrigin?: boolean;
}

export function proxyHttp(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  target: ProxyTarget,
): void {
  const headers: Record<string, string | string[] | undefined> = {
    ...request.headers,
    host: `${target.host}:${target.port}`,
  };
  delete headers.authorization;
  delete headers.cookie;
  if (target.headers) Object.assign(headers, target.headers);
  if (target.stripOrigin) { delete headers.origin; delete headers.referer; }

  const upstream = httpRequest({
    host: target.host,
    port: target.port,
    method: request.method,
    path,
    headers,
  }, (incoming) => {
    response.writeHead(incoming.statusCode ?? 502, {
      ...incoming.headers,
      'x-accel-buffering': 'no',
    });
    response.flushHeaders();
    incoming.pipe(response);
  });

  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Bad gateway');
  });
  request.pipe(upstream);
}

export function proxyUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  path: string,
  target: ProxyTarget,
): void {
  const upstream = connect(target.port, target.host, () => {
    const headers: Record<string, string | string[] | undefined> = {
      ...request.headers,
      host: `${target.host}:${target.port}`,
    };
    delete headers.authorization;
    delete headers.cookie;
    if (target.headers) Object.assign(headers, target.headers);
    if (target.stripOrigin) { delete headers.origin; delete headers.referer; }
    const lines = [`${request.method} ${path} HTTP/${request.httpVersion}`];
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) lines.push(`${key}: ${item}`);
      else lines.push(`${key}: ${value}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on('error', () => socket.destroy());
  upstream.on('close', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
}
