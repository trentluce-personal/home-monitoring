import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from './validation.ts';

export function json(response: ServerResponse, status: number, body?: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readBody(request: IncomingMessage, limit: number): Promise<string> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new HttpError(400, 'Request body is too large.');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function contentType(request: IncomingMessage): string | undefined {
  return request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
}

export async function body(request: IncomingMessage, limit = 32768): Promise<unknown> {
  if (contentType(request) !== 'application/json') {
    throw new HttpError(400, 'Content-Type must be application/json.');
  }
  const raw = await readBody(request, limit);
  try { return JSON.parse(raw); }
  catch { throw new HttpError(400, 'Request body must contain valid JSON.'); }
}

export async function optionalBody(request: IncomingMessage, limit = 32768): Promise<unknown> {
  const type = contentType(request);
  if (type === undefined || type === '') return {};
  if (type !== 'application/json') {
    throw new HttpError(400, 'Content-Type must be application/json.');
  }
  const raw = (await readBody(request, limit)).trim();
  if (raw === '') return {};
  try { return JSON.parse(raw); }
  catch { throw new HttpError(400, 'Request body must contain valid JSON.'); }
}
