import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { deflateSync } from 'node:zlib';
import {
  MockHttpError,
  bearerAuthorized,
  nonBlankString,
  readJson,
  requestUrl,
  sendJson,
  unauthorized,
} from './shared.mjs';

const TARGETS = new Set(['forge-dev', 'luce-dev', 'prod']);
const VIEWPORTS = new Set(['desktop', 'mobile']);
const COLOR_SCHEMES = new Set(['light', 'dark']);
const BUTTONS = new Set(['left', 'right', 'middle']);
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const PNG_WIDTH = 320;
const PNG_HEIGHT = 200;
const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const kind = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([kind, data])), 0);
  return Buffer.concat([length, kind, data, crc]);
}

function createPng(width, height) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 3;
      const stripe = y > height * 0.35 && y < height * 0.65;
      raw[offset] = stripe ? 245 : 22;
      raw[offset + 1] = stripe ? 158 : 24;
      raw[offset + 2] = stripe ? 11 : 30;
    }
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_BUFFER = createPng(PNG_WIDTH, PNG_HEIGHT);
const PNG_SHA256 = createHash('sha256').update(PNG_BUFFER).digest('hex');
const JPEG_BUFFER = Buffer.from(JPEG_BASE64, 'base64');
const JPEG_SHA256 = createHash('sha256').update(JPEG_BUFFER).digest('hex');

function targetBaseUrl(target) {
  if (target === 'prod') return 'http://127.0.0.1:3001';
  if (target === 'luce-dev') return 'http://127.0.0.1:3102';
  return 'http://127.0.0.1:3101';
}

function targetTitle(target) {
  if (target === 'prod') return 'The Forge (offline mock prod)';
  if (target === 'luce-dev') return 'Luce dev (offline mock)';
  return 'Forge dev (offline mock)';
}

function normalizePath(value) {
  if (value === undefined || value === null || value === '') return '/';
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 512) {
    throw new MockHttpError(400, 'invalid-path', 'path must start with / and be at most 512 characters.');
  }
  if (value.includes('//') || value.includes('..') || value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new MockHttpError(400, 'invalid-path', 'path contains an unsafe segment.');
  }
  return value;
}

function requireSessionId(value) {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) {
    throw new MockHttpError(400, 'invalid-session-id', 'Session ID must be 1-128 safe characters.');
  }
  return value;
}

function requireSelector(value) {
  return nonBlankString(value, 'selector', 1024);
}

function sessionView(session) {
  return {
    id: session.id,
    target: session.target,
    path: session.path,
    url: session.url,
    title: session.title,
    viewport: session.viewport,
    colorScheme: session.colorScheme,
  };
}

function sessionSummary(session) {
  return {
    ...sessionView(session),
    actions: session.actions,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    expiresAt: session.expiresAt,
  };
}

export function createBrowserMock({ token = 'offline-browser-token' } = {}) {
  const sessions = new Map();
  const state = { sessions };
  let sequence = 0;

  function requireSession(value) {
    const id = requireSessionId(value);
    const session = sessions.get(id);
    if (!session) throw new MockHttpError(404, 'session-not-found', 'Browser session not found.');
    return session;
  }

  function touch(session) {
    session.actions += 1;
    session.lastUsedAt = new Date().toISOString();
  }

  function page(session) {
    return { url: session.url, title: session.title };
  }

  function open(body) {
    const target = typeof body.target === 'string' && TARGETS.has(body.target) ? body.target : null;
    if (!target) throw new MockHttpError(400, 'invalid-target', 'Invalid target.');
    const path = normalizePath(body.path);
    const viewport = body.viewport === undefined || body.viewport === null ? 'desktop' : body.viewport;
    if (!VIEWPORTS.has(viewport)) throw new MockHttpError(400, 'invalid-viewport', 'Invalid viewport.');
    const colorScheme = body.colorScheme === undefined || body.colorScheme === null ? 'light' : body.colorScheme;
    if (!COLOR_SCHEMES.has(colorScheme)) throw new MockHttpError(400, 'invalid-color-scheme', 'Invalid colorScheme.');
    sequence += 1;
    const now = Date.now();
    const id = `session-${sequence}`;
    const session = {
      id,
      target,
      path,
      url: `${targetBaseUrl(target)}${path}`,
      title: targetTitle(target),
      viewport,
      colorScheme,
      actions: 0,
      createdAt: new Date(now).toISOString(),
      lastUsedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 15 * 60 * 1000).toISOString(),
    };
    sessions.set(id, session);
    return { session: sessionView(session) };
  }

  function screenshot(body) {
    const session = requireSession(body.sessionId);
    const format = body.format === undefined || body.format === null ? 'png' : body.format;
    if (format !== 'png' && format !== 'jpeg') throw new MockHttpError(400, 'invalid-format', 'Invalid format.');
    const png = format === 'png';
    const buffer = png ? PNG_BUFFER : JPEG_BUFFER;
    const width = png ? PNG_WIDTH : 1;
    const height = png ? PNG_HEIGHT : 1;
    const sha256 = png ? PNG_SHA256 : JPEG_SHA256;
    touch(session);
    return {
      screenshot: {
        mimeType: png ? 'image/png' : 'image/jpeg',
        data: buffer.toString('base64'),
        width,
        height,
        bytes: buffer.length,
        sha256,
      },
      page: page(session),
    };
  }

  function click(body) {
    const session = requireSession(body.sessionId);
    const selector = requireSelector(body.selector);
    const button = body.button === undefined || body.button === null ? 'left' : body.button;
    if (!BUTTONS.has(button)) throw new MockHttpError(400, 'invalid-button', 'Invalid button.');
    if (session.target === 'prod') {
      throw new MockHttpError(403, 'target-read-only', 'Target is read-only; click and fill are not allowed.');
    }
    touch(session);
    return { sessionId: session.id, selector, action: 'click', page: page(session) };
  }

  function fill(body) {
    const session = requireSession(body.sessionId);
    const selector = requireSelector(body.selector);
    if (typeof body.value !== 'string') throw new MockHttpError(400, 'invalid-value', 'Value must be text.');
    if (body.submit !== undefined && typeof body.submit !== 'boolean') {
      throw new MockHttpError(400, 'invalid-submit', 'Submit must be a boolean.');
    }
    if (session.target === 'prod') {
      throw new MockHttpError(403, 'target-read-only', 'Target is read-only; click and fill are not allowed.');
    }
    touch(session);
    return {
      sessionId: session.id,
      selector,
      action: 'fill',
      valueLength: body.value.length,
      page: page(session),
    };
  }

  function text(body) {
    const session = requireSession(body.sessionId);
    const selector = body.selector === undefined || body.selector === null ? null : requireSelector(body.selector);
    touch(session);
    const content = [
      `The Forge offline mock browser page (${session.target})`,
      `URL: ${session.url}`,
      `Title: ${session.title}`,
      selector ? `Selector: ${selector}` : 'Selector: page',
      'This is deterministic demo text from the local mock browser service.',
    ].join('\n');
    return { sessionId: session.id, selector, text: content, page: page(session) };
  }

  function close(body) {
    const session = requireSession(body.sessionId);
    sessions.delete(session.id);
    return { ok: true, sessionId: session.id };
  }

  function errorBody(code, message) {
    return { ok: false, error: { code, message } };
  }

  const server = createServer(async (request, response) => {
    const url = requestUrl(request);
    const path = url.pathname;
    const method = request.method ?? 'GET';
    try {
      if (path === '/healthz') {
        if (method !== 'GET') throw new MockHttpError(405, 'method-not-allowed', 'Method not allowed.');
        sendJson(response, 200, { ok: true, service: 'forge-browser-offline-mock', chrome: 'offline-mock' });
        return;
      }
      if (!bearerAuthorized(request, token)) {
        unauthorized(response);
        return;
      }
      if (path === '/sessions' && method === 'GET') {
        sendJson(response, 200, {
          sessions: [...sessions.values()].map(sessionSummary).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJson(request, 256 * 1024);
        if (path === '/open') { sendJson(response, 200, open(body)); return; }
        if (path === '/screenshot') { sendJson(response, 200, screenshot(body)); return; }
        if (path === '/click') { sendJson(response, 200, click(body)); return; }
        if (path === '/fill') { sendJson(response, 200, fill(body)); return; }
        if (path === '/text') { sendJson(response, 200, text(body)); return; }
        if (path === '/close') { sendJson(response, 200, close(body)); return; }
      }
      throw new MockHttpError(404, 'not-found', 'Not found.');
    } catch (error) {
      if (error instanceof MockHttpError) {
        sendJson(response, error.status, errorBody(error.code, error.message));
        return;
      }
      console.error('offline browser mock failed:', error instanceof Error ? error.message : String(error));
      sendJson(response, 500, errorBody('internal', 'Internal server error.'));
    }
  });

  return { server, state };
}
