import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { DEFAULT_LUCE_PORT, startLuceDevProxy, validatePort } from './luce-dev.mjs';
import { forgeUrl, luceUrl } from '../apps/web/src/internalLinks.ts';

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

test('luce-dev validates ports and defaults to 5174', () => {
  assert.equal(DEFAULT_LUCE_PORT, 5174);
  assert.equal(validatePort('5174', 'OFFLINE_LUCE_PORT'), 5174);
  assert.equal(validatePort(0, 'PORT', { allowZero: true }), 0);
  assert.throws(() => validatePort('0', 'OFFLINE_LUCE_PORT'), /1 to 65535/);
  assert.throws(() => validatePort('65536', 'OFFLINE_LUCE_PORT'), /1 to 65535/);
  assert.throws(() => validatePort('nope', 'OFFLINE_LUCE_PORT'), /1 to 65535/);
});

test('luce-dev proxy forwards request data and rewrites Host', async (t) => {
  const received = [];
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    received.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    if (request.url?.startsWith('/redirect')) {
      response.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    response.writeHead(201, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Upstream': 'yes',
      'Set-Cookie': 'forge_session=demo; Path=/; HttpOnly',
    });
    response.end(JSON.stringify({ ok: true, echoed: true }));
  });
  t.after(() => closeServer(upstream).catch(() => {}));
  const upstreamPort = await listen(upstream);
  const proxy = await startLuceDevProxy({ port: 0, allowZero: true, upstreamPort });
  t.after(() => proxy.close());

  const response = await fetch(`${proxy.url}/some/path?x=1&y=two`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain',
      'X-Custom': 'custom-value',
      'X-Forwarded-Host': 'evil.example',
      'X-Forwarded-Proto': 'https',
    },
    body: 'hello-body',
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('x-upstream'), 'yes');
  assert.match(response.headers.get('set-cookie') ?? '', /forge_session=demo/);
  assert.equal(await response.text(), JSON.stringify({ ok: true, echoed: true }));
  assert.equal(received.length, 1);
  assert.equal(received[0].method, 'POST');
  assert.equal(received[0].url, '/some/path?x=1&y=two');
  assert.equal(received[0].headers.host, 'thelucelab.com');
  assert.equal(received[0].headers['x-forwarded-host'], undefined);
  assert.equal(received[0].headers['x-forwarded-proto'], undefined);
  assert.equal(received[0].headers['x-custom'], 'custom-value');
  assert.equal(received[0].body, 'hello-body');

  const redirect = await fetch(`${proxy.url}/redirect?next=1`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/login');
  assert.equal(await redirect.text(), '');
  assert.equal(received[1].url, '/redirect?next=1');
  assert.equal(received[1].headers.host, 'thelucelab.com');
});

test('luce-dev proxy returns 502 when the upstream is unavailable', async (t) => {
  const upstream = createServer((_request, response) => {
    response.writeHead(200);
    response.end('ok');
  });
  const upstreamPort = await listen(upstream);
  const proxy = await startLuceDevProxy({ port: 0, allowZero: true, upstreamPort });
  t.after(() => proxy.close());
  await closeServer(upstream);

  const response = await fetch(`${proxy.url}/`, { redirect: 'manual' });
  assert.equal(response.status, 502);
  assert.match(await response.text(), /Bad gateway/i);
});

test('internalLinks returns local URLs on loopback and preserves dev/prod URLs', () => {
  for (const host of ['127.0.0.1', 'localhost']) {
    assert.equal(forgeUrl(host), `http://${host}:5173`);
    assert.equal(luceUrl(host), `http://${host}:5174`);
  }
  for (const host of ['forge-dev.thelucelab.com', 'dev.thelucelab.com']) {
    assert.equal(forgeUrl(host), 'https://forge-dev.thelucelab.com');
    assert.equal(luceUrl(host), 'https://dev.thelucelab.com');
  }
  for (const host of ['forge.thelucelab.com', 'thelucelab.com', 'www.thelucelab.com']) {
    assert.equal(forgeUrl(host), 'https://forge.thelucelab.com');
    assert.equal(luceUrl(host), 'https://thelucelab.com');
  }
});

test('site/links.js points Forge locally on loopback and preserves prod/dev links', async () => {
  const source = await readFile(new URL('../site/links.js', import.meta.url), 'utf8');
  const run = (hostname) => {
    const links = [
      { setAttribute(name, value) { this[name] = value; } },
      { setAttribute(name, value) { this[name] = value; } },
    ];
    const document = {
      readyState: 'complete',
      querySelectorAll(selector) {
        assert.equal(selector, '[data-forge-link]');
        return links;
      },
      addEventListener() { throw new Error('Unexpected DOMContentLoaded listener'); },
    };
    vm.runInNewContext(source, { location: { hostname }, document });
    assert.equal(links.length, 2);
    assert.ok(links.every((link) => typeof link.href === 'string'));
    assert.equal(links[0].href, links[1].href);
    return links[0].href;
  };
  assert.equal(run('127.0.0.1'), 'http://127.0.0.1:5173');
  assert.equal(run('localhost'), 'http://localhost:5173');
  assert.equal(run('forge-dev.thelucelab.com'), 'https://forge-dev.thelucelab.com');
  assert.equal(run('dev.thelucelab.com'), 'https://forge-dev.thelucelab.com');
  assert.equal(run('thelucelab.com'), 'https://forge.thelucelab.com');
  assert.equal(run('www.thelucelab.com'), 'https://forge.thelucelab.com');
});
