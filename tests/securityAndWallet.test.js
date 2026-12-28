const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-unit-tests-only';
process.env.CASHFREE_WEBHOOK_SECRET = process.env.CASHFREE_WEBHOOK_SECRET || 'test-webhook-secret-123';

const { isOwnerAdmin, admin } = require('../src/middleware/auth');
const { checkCoolingPeriod } = require('../src/middleware/walletSecurity');
delete require.cache[require.resolve('../src/services/cashfreeService')];
const { verifyCashfreeWebhookSignature } = require('../src/services/cashfreeService');
const Otp = require('../src/models/Otp');
const User = require('../src/models/User');

test('isOwnerAdmin enforces verified kartickdas6289@gmail.com only', () => {
  assert.equal(isOwnerAdmin(null), false);
  assert.equal(isOwnerAdmin({ email: 'kartickdas6289@gmail.com', isEmailVerified: false }), false);
  assert.equal(
    isOwnerAdmin({ email: 'attacker@example.com', isEmailVerified: true, isAdmin: true, role: 'Admin', adminRole: 'super_admin' }),
    false
  );
  assert.equal(isOwnerAdmin({ email: '  KartickDas6289@gmail.com ', isEmailVerified: true }), true);
});

test('admin middleware blocks non-owner admin documents with 403', () => {
  let statusCode = null;
  let nextCalled = false;
  const req = {
    user: { email: 'fakeadmin@example.com', isEmailVerified: true, isAdmin: true, role: 'super_admin' },
    headers: {},
    ip: '127.0.0.1'
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json() {
      return this;
    }
  };
  admin(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 403);
});

test('checkCoolingPeriod enforces 2-hour freeze after payoutDetailsUpdatedAt', () => {
  const recentUpdate = new Date(Date.now() - 10 * 60 * 1000);
  const lockedResult = checkCoolingPeriod({ payoutDetailsUpdatedAt: recentUpdate }, 'test@upi');
  assert.equal(lockedResult.locked, true);
  assert.ok(lockedResult.remainingMinutes >= 1);

  const oldUpdate = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const unlockedResult = checkCoolingPeriod({ payoutDetailsUpdatedAt: oldUpdate }, 'test@upi');
  assert.equal(unlockedResult.locked, false);
});

test('verifyCashfreeWebhookSignature validates HMAC-SHA256 base64 signature with timingSafeEqual and freshness', () => {
  const secret = process.env.CASHFREE_WEBHOOK_SECRET;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const staleTimestamp = '1700000000';
  const rawBody = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: 'ORD_1' } } });
  const validSig = crypto.createHmac('sha256', secret).update(`${timestamp}${rawBody}`).digest('base64');
  const staleSig = crypto.createHmac('sha256', secret).update(`${staleTimestamp}${rawBody}`).digest('base64');

  assert.equal(verifyCashfreeWebhookSignature(rawBody, timestamp, validSig), true);
  assert.equal(verifyCashfreeWebhookSignature(rawBody, timestamp, 'AAAA' + validSig.slice(4)), false);
  assert.equal(verifyCashfreeWebhookSignature(rawBody, String(Number(timestamp) + 1), validSig), false);
  assert.equal(verifyCashfreeWebhookSignature(rawBody, staleTimestamp, staleSig), false);
});

test('Otp and User schemas support password_change_link and hidden token fields', () => {
  const typeEnum = Otp.schema.path('type').enumValues;
  assert.ok(typeEnum.includes('password_change_link'));

  assert.equal(User.schema.path('passwordChangeTokenHash').options.select, false);
  assert.equal(User.schema.path('passwordChangeTokenExpiresAt').options.select, false);
  assert.equal(User.schema.path('passwordChangeRequestedAt').options.select, false);
});
