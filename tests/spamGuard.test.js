const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spamGuard } = require('../src/middleware/spamGuard');

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

describe('spamGuard middleware', () => {
  it('allows clean requests and strips empty honeypot fields', async () => {
    const mw = spamGuard({ requireTurnstile: false });
    const req = { body: { email: 'user@example.com', _hp_field: '' }, headers: {}, ip: '127.0.0.1' };
    const res = createMockRes();
    let nextCalled = false;

    await mw(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(Object.prototype.hasOwnProperty.call(req.body, '_hp_field'), false);
    assert.equal(res.statusCode, 200);
  });

  it('rejects requests when honeypot field is populated', async () => {
    const mw = spamGuard({ requireTurnstile: false });
    const req = { body: { email: 'bot@example.com', _hp_field: 'https://spam.invalid' }, headers: {}, ip: '127.0.0.1' };
    const res = createMockRes();
    let nextCalled = false;

    await mw(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body?.error, 'Invalid form submission.');
  });

  it('rejects missing Turnstile token when TURNSTILE_SECRET_KEY is configured', async () => {
    const prevSecret = process.env.TURNSTILE_SECRET_KEY;
    process.env.TURNSTILE_SECRET_KEY = 'test-secret-key';
    try {
      const mw = spamGuard({ requireTurnstile: true });
      const req = { body: { email: 'user@example.com' }, headers: {}, ip: '127.0.0.1' };
      const res = createMockRes();
      let nextCalled = false;

      await mw(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 400);
      assert.match(res.body?.error || '', /Verification challenge is required/i);
    } finally {
      if (prevSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
      else process.env.TURNSTILE_SECRET_KEY = prevSecret;
    }
  });
});
