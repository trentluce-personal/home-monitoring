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
    target: 'forge-dev',
    path: '/',
    viewport: 'desktop',
    colorScheme: 'light',
  });
  sessionId = opened.session.id;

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

  const value = 'm3-dummy';
  const fill = await call('/fill', {
    sessionId,
    selector: '#login-username',
    value,
  });
  if (fill.action !== 'fill' || fill.valueLength !== value.length) {
    throw new Error('fill did not report the expected action and value length');
  }

  const click = await call('/click', { sessionId, selector: '#auth-title' });
  if (click.action !== 'click') {
    throw new Error('click did not report the expected action');
  }

  const text = await call('/text', { sessionId, selector: '.auth-card' });
  const cardText = String(text.text ?? '').trim();
  if (!cardText) {
    throw new Error('.auth-card did not return any text');
  }
  if (!cardText.includes('Forge') || !cardText.includes('Username')) {
    throw new Error(`unexpected .auth-card text: ${cardText}`);
  }

  await call('/close', { sessionId });
  sessionId = null;

  console.log(JSON.stringify({
    ok: true,
    chrome: health.chrome,
    screenshot: {
      bytes: shot.screenshot.bytes,
      sha256: shot.screenshot.sha256,
      width: shot.screenshot.width,
      height: shot.screenshot.height,
    },
    cardText,
  }, null, 2));
} catch (error) {
  console.error(`verify-dev failed: ${error instanceof Error ? error.message : String(error)}`);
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
