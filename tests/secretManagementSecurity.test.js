const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('1. Carrier services have no hardcoded API key fallbacks in source', () => {
  const files = [
    '../src/services/carrierTracking.js',
    '../src/services/delhiveryService.js',
    '../src/services/shadowfaxService.js'
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
    assert.equal(
      /process\.env\.(DELHIVERY_API_KEY|SHADOWFAX_API_KEY)\s*\|\|\s*['"][a-f0-9]{16,}['"]/i.test(src),
      false,
      `${rel} must not contain a hardcoded API key fallback`
    );
  }
});

test('2. Legacy DB test scripts contain no hardcoded MongoDB Atlas credentials', () => {
  const files = [
    './test_srv.js',
    './test_ssl.js',
    './test_tls_fix.js',
    './test_all_db_formats.js'
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
    assert.equal(
      /mongodb(\+srv)?:\/\/[^/\s'"]+:[^@\s'"]+@/i.test(src),
      false,
      `${rel} must not contain hardcoded database credentials`
    );
  }
});

test('3. Pino logger redacts cookies, auth/2FA/WAF headers, tokens, and secrets', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../src/utils/logger.js'), 'utf8');
  for (const expectedPath of [
    'req.headers.authorization',
    'req.headers.cookie',
    'req.headers["x-2fa-token"]',
    'req.headers["x-waf-secret"]',
    'res.headers["set-cookie"]',
    'otp',
    'jwt',
    'apiKey',
    'accessToken',
    'totpSecret',
    '*.token',
    '*.secret',
    '*.password'
  ]) {
    assert.ok(src.includes(expectedPath), `logger redact paths must include ${expectedPath}`);
  }
});

test('4. Backend .gitignore excludes .env, .env.* (except .env.example), and key/cert files', () => {
  const gitignore = fs.readFileSync(path.resolve(__dirname, '../.gitignore'), 'utf8');
  assert.ok(gitignore.includes('.env'));
  assert.ok(gitignore.includes('.env.*'));
  assert.ok(gitignore.includes('!.env.example'));
  assert.ok(gitignore.includes('*.key'));
  assert.ok(gitignore.includes('*.pem'));
});
