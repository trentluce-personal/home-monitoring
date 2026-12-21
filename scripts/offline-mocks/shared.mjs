import { timingSafeEqual } from 'node:crypto';

export class MockHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function sendJson(response, status, payload, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  response.end(payload === undefined ? undefined : JSON.stringify(payload));
}

export function sendText(response, status, body, contentType = 'text/plain; charset=utf-8', headers = {}) {
  response.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...headers,
  });
  response.end(body);
}

export function bearerAuthorized(request, token) {
  const header = request.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match || !token) return false;
  const provided = Buffer.from(match[1].trim());
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function unauthorized(response, message = 'Unauthorized.') {
  sendJson(response, 401, { ok: false, error: { code: 'unauthorized', message } }, { 'WWW-Authenticate': 'Bearer' });
}

export async function readRawBody(request, limit = 1024 * 1024) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    length += buffer.length;
    if (length > limit) throw new MockHttpError(400, 'body-too-large', 'Request body is too large.');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJson(request, limit = 1024 * 1024) {
  const raw = await readRawBody(request, limit);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new MockHttpError(400, 'invalid-json', 'Request body must contain valid JSON.');
  }
}

export async function readForm(request, limit = 256 * 1024) {
  const raw = await readRawBody(request, limit);
  const type = String(request.headers['content-type'] ?? '').toLowerCase();
  if (type.includes('application/json')) {
    if (!raw.trim()) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      throw new MockHttpError(400, 'invalid-json', 'Request body must contain valid JSON.');
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

export function requestUrl(request) {
  return new URL(request.url ?? '/', 'http://127.0.0.1');
}

export function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function nonBlankString(value, field, max = 200) {
  if (typeof value !== 'string') throw new MockHttpError(400, 'invalid-request', `${field} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new MockHttpError(400, 'invalid-request', `${field} must be nonblank text of at most ${max} characters.`);
  }
  return trimmed;
}

export async function listenOn(server, host, port) {
  await new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server did not bind to a TCP port.');
  return address.port;
}

export async function closeServer(server) {
  if (!server || !server.listening) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}
