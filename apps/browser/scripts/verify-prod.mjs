const base = (process.env.BROWSER_SERVICE_URL ?? 'http://127.0.0.1:3008').replace(/\/$/, '');
const token = process.env.BROWSER_SERVICE_TOKEN;

if (!token) {
  console.error('BROWSER_SERVICE_TOKEN is required.');
  process.exit(1);
}

async function call(route, body) {
  const response = await fetch(`${base}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const code = payload?.error?.code ?? 'unknown';
    const message = payload?.error?.message ?? 'request failed';
    throw new Error(`${route} failed (${response.status} ${code}): ${message}`);
  }
  return payload;
}

let sessionId = null;

try {
  const health = await call('/healthz');
  const opened = await call('/open', {
    target: 'prod',
    path: '/',
    viewport: 'desktop',
    colorScheme: 'light',
  });
  sessionId = opened.session.id;
  if (opened.session.target !== 'prod') {
    throw new Error(`expected target prod, received ${opened.session.target}`);
  }

  const sessions = await call('/sessions');
  const current = sessions.sessions.find(session => session.id === sessionId);
  if (current?.target !== 'prod') {
    throw new Error('session listing did not report the prod target');
  }

  const shot = await call('/screenshot', { sessionId, format: 'png' });
  const png = Buffer.from(shot.screenshot.data, 'base64');
  if (shot.screenshot.mimeType !== 'image/png') {
    throw new Error(`expected image/png, received ${shot.screenshot.mimeType}`);
  }
  if (shot.screenshot.bytes !== png.length) {
    throw new Error('screenshot byte count does not match the decoded payload');
  }
  if (png.length <= 10 * 1024) {
    throw new Error(`screenshot is too small (${png.length} bytes)`);
  }
  if (!(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47)) {
    throw new Error('screenshot payload is not a PNG');
  }

  const text = await call('/text', { sessionId });
  const bodyText = String(text.text ?? '').trim();
  if (!bodyText) {
    throw new Error('prod page did not return any text');
  }

  await call('/close', { sessionId });
  sessionId = null;

  console.log(JSON.stringify({
    ok: true,
    target: 'prod',
    chrome: health.chrome,
    screenshot: {
      bytes: shot.screenshot.bytes,
      sha256: shot.screenshot.sha256,
      width: shot.screenshot.width,
      height: shot.screenshot.height,
    },
    textLength: bodyText.length,
  }, null, 2));
} catch (error) {
  console.error(`verify-prod failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (sessionId) {
    try {
      await call('/close', { sessionId });
    } catch {
      // The session may already be gone.
    }
  }
}
