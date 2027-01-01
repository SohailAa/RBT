const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createWebHandler, isApiPath } = require('../apps/web/server');

async function start(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('standalone web has content-versioned assets and reserves API and legacy story paths', async t => {
  const origin = await start(t, createWebHandler({ productionMode: true }));
  const page = await fetch(origin + '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self';/);
  const manifest = await fetch(origin + '/web-manifest.json').then(response => response.json());
  const html = await page.text();
  assert.match(manifest.assets['app.js'], /^\/app\.js\?v=[a-f0-9]{16}$/);
  for (const asset of Object.values(manifest.assets)) {
    assert.ok(html.includes(asset));
    assert.equal((await fetch(origin + asset)).status, 200);
  }
  for (const fontPath of ['/fonts/inter-latin.woff2', '/fonts/plus-jakarta-sans-latin.woff2']) {
    const fontRes = await fetch(origin + fontPath);
    assert.equal(fontRes.status, 200);
    assert.equal(fontRes.headers.get('content-type'), 'font/woff2');
  }
  for (const route of ['/api', '/api/health', '/s', '/s/synthetic-token']) {
    assert.equal(isApiPath(route), true);
    const response = await fetch(origin + route);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'Unknown endpoint' });
  }
  assert.equal(isApiPath('/apiary'), false);
  for (const route of ['/apiary', '/.env', '/server.js', '/%2e%2e/server.js']) {
    assert.equal((await fetch(origin + route)).status, 404);
  }
});

test('standalone API does not serve browser assets or force older web tabs to reload', async t => {
  process.env.EBA_API_ONLY = '1';
  process.env.EBA_DB_PATH = ':memory:';
  process.env.EBA_DISABLE_NETWORK_FIREBASE = '1';
  const origin = await start(t, require('../server'));
  const health = await fetch(origin + '/api/health', { headers: { 'X-EBA-Build': 'previous-web-release' } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-eba-api-contract'), '1');
  assert.equal(health.headers.get('clear-site-data'), null);
  assert.equal(health.headers.get('x-eba-build'), null);
  for (const route of ['/', '/api', '/app.js', '/api/unknown']) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'Unknown endpoint' });
  }
});
