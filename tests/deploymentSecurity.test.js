const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = 'synthetic_deploy_test_secret_32chars';
process.env.REDIS_URL = '';

test('1. Backend app enforces HTTPS redirect/rejection, security headers, and disables network-info in production', async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevRedis = process.env.REDIS_URL;
  process.env.NODE_ENV = 'production';
  process.env.REDIS_URL = '';
  delete require.cache[require.resolve('../src/app')];
  const app = require('../src/app');
  const { redisClient } = require('../src/config/redis');

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. HTTP GET -> 301 redirect to https://
    const httpGet = await fetch(`${baseUrl}/api/v1/health-check-missing`, {
      headers: { 'x-forwarded-proto': 'http' },
      redirect: 'manual'
    });
    assert.equal(httpGet.status, 301);
    assert.equal(httpGet.headers.get('location'), `https://127.0.0.1:${port}/api/v1/health-check-missing`);

    // 2. HTTP POST -> 403 rejection
    const httpPost = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'x-forwarded-proto': 'http', 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(httpPost.status, 403);

    // 3. HTTPS request -> security headers present & network-info disabled (404)
    const httpsNetInfo = await fetch(`${baseUrl}/api/v1/network-info`, {
      headers: { 'x-forwarded-proto': 'https' }
    });
    assert.equal(httpsNetInfo.status, 404);
    assert.ok(httpsNetInfo.headers.get('strict-transport-security'));
    assert.equal(httpsNetInfo.headers.get('x-frame-options'), 'DENY');
    assert.equal(httpsNetInfo.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(httpsNetInfo.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.ok(httpsNetInfo.headers.get('content-security-policy'));
  } finally {
    process.env.NODE_ENV = prevEnv;
    process.env.REDIS_URL = prevRedis;
    await new Promise((resolve) => server.close(resolve));
    try { await redisClient?.quit?.(); } catch (_) {}
    try { redisClient?.disconnect?.(); } catch (_) {}
  }
});

test('2. Frontend hosting configs (_headers, worker.js, vercel.json) declare HSTS, CSP, frame, and nosniff headers', () => {
  const frontendRoot = path.resolve(__dirname, '../../safecart-frontend');
  const files = ['public/_headers', 'worker.js', 'vercel.json'];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(frontendRoot, rel), 'utf8');
    assert.ok(content.includes('Strict-Transport-Security'), `${rel} missing HSTS`);
    assert.ok(content.includes('Content-Security-Policy'), `${rel} missing CSP`);
    assert.ok(content.includes('X-Frame-Options'), `${rel} missing X-Frame-Options`);
    assert.ok(content.includes('X-Content-Type-Options'), `${rel} missing X-Content-Type-Options`);
    assert.ok(content.includes('camera=(self)'), `${rel} must allow camera=(self) for QR/camera modals`);
  }
});
