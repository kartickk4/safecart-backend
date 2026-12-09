const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-unit-tests-only';
process.env.PHONEPE_SALT_KEY = process.env.PHONEPE_SALT_KEY || 'test-salt-key-123';
process.env.PHONEPE_SALT_INDEX = process.env.PHONEPE_SALT_INDEX || '1';

const { isOwnerAdmin, admin } = require('../src/middleware/auth');
const { checkCoolingPeriod } = require('../src/middleware/walletSecurity');
delete require.cache[require.resolve('../src/services/phonepeService')];
const { verifyPhonePeWebhookSignature } = require('../src/services/phonepeService');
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

test('verifyPhonePeWebhookSignature validates SHA256 checksum with timingSafeEqual', () => {
  const saltKey = process.env.PHONEPE_SALT_KEY;
  const saltIndex = process.env.PHONEPE_SALT_INDEX;

  const base64Body = Buffer.from(JSON.stringify({ success: true, code: 'PAYMENT_SUCCESS' })).toString('base64');
  const validHash = crypto.createHash('sha256').update(`${base64Body}${saltKey}`).digest('hex');

  assert.equal(verifyPhonePeWebhookSignature(base64Body, `${validHash}###${saltIndex}`), true);
  assert.equal(verifyPhonePeWebhookSignature(base64Body, `0000${validHash.slice(4)}###${saltIndex}`), false);
  assert.equal(verifyPhonePeWebhookSignature(base64Body, `${validHash}###2`), false);
});

test('Otp and User schemas support password_change_link and hidden token fields', () => {
  const typeEnum = Otp.schema.path('type').enumValues;
  assert.ok(typeEnum.includes('password_change_link'));

  assert.equal(User.schema.path('passwordChangeTokenHash').options.select, false);
  assert.equal(User.schema.path('passwordChangeTokenExpiresAt').options.select, false);
  assert.equal(User.schema.path('passwordChangeRequestedAt').options.select, false);
});
