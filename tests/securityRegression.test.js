const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'synthetic_test_jwt_secret_for_regression_only_32chars';

const mockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    cookiesCleared: [],
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    sendStatus(code) { this.statusCode = code; return this; },
    clearCookie(name) { this.cookiesCleared.push(name); return this; },
    cookie() { return this; }
  };
  return res;
};

test('1. R2 Service has no hardcoded credentials when env vars are unset', () => {
  const r2Source = fs.readFileSync(path.resolve(__dirname, '../src/services/r2Service.js'), 'utf8');
  assert.equal(r2Source.includes('d1ad7f16d2035276ebd16f0abf401e73dc5a8f2de0e03d5e4af3e6efe24a7053'), false);
  assert.equal(r2Source.includes('657d0792ab51c1c02427ec154fb329be'), false);
  assert.equal(r2Source.includes('07f17b1d03d298ffdb300c3509e37497'), false);
});

test('2. Cashfree webhook signature fails closed when CASHFREE_WEBHOOK_SECRET and CASHFREE_SECRET_KEY are empty', () => {
  delete process.env.CASHFREE_WEBHOOK_SECRET;
  delete process.env.CASHFREE_SECRET_KEY;
  delete process.env.CASHFREE_CLIENT_SECRET;
  delete require.cache[require.resolve('../src/services/cashfreeService')];
  const { verifyCashfreeWebhookSignature } = require('../src/services/cashfreeService');
  assert.equal(verifyCashfreeWebhookSignature('{"type":"PAYMENT_SUCCESS_WEBHOOK"}', '1700000000', 'fake-sig'), false);
});

test('3. Admin middleware does not auto-promote unset adminRole to super_admin', () => {
  const { admin } = require('../src/middleware/auth');
  const req = { user: { email: 'ops@example.com', role: 'Admin', isAdmin: true } };
  const res = mockRes();
  let nextCalled = false;
  admin(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.notEqual(req.user.adminRole, 'super_admin');
  assert.equal(req.user.adminRole, 'support_admin');
});

test('4. Non-super-admin cannot call updateUserRole or deleteUser', async () => {
  const { updateUserRole, deleteUser } = require('../src/controllers/adminController');
  const req = {
    user: { _id: '507f1f77bcf86cd799439011', email: 'ops@example.com', role: 'Admin', adminRole: 'operations_admin' },
    params: { id: '507f1f77bcf86cd799439012' },
    body: { adminRole: 'super_admin' }
  };
  const res1 = mockRes();
  await updateUserRole(req, res1);
  assert.equal(res1.statusCode, 403);

  const res2 = mockRes();
  await deleteUser(req, res2);
  assert.equal(res2.statusCode, 403);
});

test('5. resolveDispute rejects negative split amounts before DB mutation', async () => {
  const { resolveDispute } = require('../src/controllers/adminController');
  const req = {
    user: { _id: '507f1f77bcf86cd799439099', role: 'super_admin', adminRole: 'super_admin' },
    params: { id: '507f1f77bcf86cd799439013' },
    body: { decision: 'split', splitSupplierAmount: -5000, splitReceiverAmount: 6000 }
  };
  const res = mockRes();
  await resolveDispute(req, res);
  assert.equal(res.statusCode, 400);
});

test('6. setup2FA blocks overwriting an already-enabled 2FA secret', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;
  User.findById = () => ({ select: async () => ({ is2FAEnabled: true }) });
  try {
    const { setup2FA } = require('../src/controllers/twoFAController');
    const req = { user: { _id: '507f1f77bcf86cd799439011', email: 'admin@example.com' } };
    const res = mockRes();
    await setup2FA(req, res);
    assert.equal(res.statusCode, 400);
  } finally {
    User.findById = origFindById;
  }
});

test('7. switchRole blocks switching when email is unverified', async () => {
  const User = require('../src/models/User');
  const origFindOne = User.findOne;
  User.findOne = async () => ({
    _id: '507f1f77bcf86cd799439012',
    email: 'victim@example.com',
    role: 'Supplier',
    isEmailVerified: true
  });
  try {
    const { switchRole } = require('../src/controllers/authController');
    const req = {
      user: {
        _id: '507f1f77bcf86cd799439011',
        email: 'victim@example.com',
        role: 'Receiver',
        isEmailVerified: false
      },
      body: { targetRole: 'Supplier' }
    };
    const res = mockRes();
    await switchRole(req, res);
    assert.equal(res.statusCode, 403);
  } finally {
    User.findOne = origFindOne;
  }
});

test('8. Otp schema TTL is strictly 180 seconds (3 minutes) and no debugOtp leaks exist', () => {
  const Otp = require('../src/models/Otp');
  assert.equal(Otp.schema.path('createdAt').options.expires, 180);

  const profileSrc = fs.readFileSync(path.resolve(__dirname, '../src/controllers/profileController.js'), 'utf8');
  const shipmentSrc = fs.readFileSync(path.resolve(__dirname, '../src/controllers/shipmentController.js'), 'utf8');
  assert.equal(profileSrc.includes('debugOtp'), false);
  assert.equal(shipmentSrc.includes('_devOtp'), false);
});

test('9. verifyPhoneOtp blocks Step 2 phone change without Step-1 oldPhoneToken', async () => {
  const Otp = require('../src/models/Otp');
  const User = require('../src/models/User');
  const bcrypt = require('bcryptjs');
  const origOtpFindOne = Otp.findOne;
  const origOtpFindOneAndDelete = Otp.findOneAndDelete;
  const origUserFind = User.find;
  const origUserFindById = User.findById;

  const hashed = await bcrypt.hash('123456', 4);
  Otp.findOne = () => ({
    sort: async () => ({
      _id: 'otp1',
      otp: hashed,
      attempts: 0,
      createdAt: new Date()
    })
  });
  Otp.findOneAndDelete = async () => ({ _id: 'otp1' });
  User.find = async () => [];
  User.findById = () => ({
    select: async () => ({ phone: '+919999999999', isPhoneVerified: true })
  });

  try {
    const { verifyPhoneOtp } = require('../src/controllers/profileController');
    const req = {
      user: { _id: '507f1f77bcf86cd799439011' },
      body: { phone: '9888888888', otp: '123456', isOldPhoneStep: false }
    };
    const res = mockRes();
    await verifyPhoneOtp(req, res);
    assert.equal(res.statusCode, 403);

    // Now test with valid oldPhoneToken
    const validStep1Token = jwt.sign(
      { id: '507f1f77bcf86cd799439011', purpose: 'old_phone_verified' },
      process.env.JWT_SECRET,
      { expiresIn: '10m' }
    );
    User.findById = (id) => {
      if (id === '507f1f77bcf86cd799439011') {
        return {
          select: async () => ({ phone: '+919999999999', isPhoneVerified: true }),
          email: null,
          save: async () => {}
        };
      }
      return null;
    };
    const reqWithToken = {
      user: { _id: '507f1f77bcf86cd799439011' },
      body: { phone: '9888888888', otp: '123456', isOldPhoneStep: false, oldPhoneToken: validStep1Token }
    };
    const resWithToken = mockRes();
    await verifyPhoneOtp(reqWithToken, resWithToken);
    assert.equal(resWithToken.statusCode, 200);
    assert.equal(resWithToken.body.isPhoneVerified, true);
  } finally {
    Otp.findOne = origOtpFindOne;
    Otp.findOneAndDelete = origOtpFindOneAndDelete;
    User.find = origUserFind;
    User.findById = origUserFindById;
  }
});

test('10. SVG base64 payload is rejected by validateBase64Payload', () => {
  const { validateBase64Payload } = require('../src/middleware/fileSecurity');
  const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
  const result = validateBase64Payload(`data:image/svg+xml;base64,${svgB64}`);
  assert.equal(result.valid, false);
});

test('11. fileClaim rejects claims on Released shipments', async () => {
  const Shipment = require('../src/models/Shipment');
  const origFindOne = Shipment.findOne;
  Shipment.findOne = async () => ({
    shipmentId: 'SK-1001',
    senderId: '507f1f77bcf86cd799439011',
    receiverId: '507f1f77bcf86cd799439012',
    status: 'Released',
    escrowStage: 6
  });
  try {
    const { fileClaim } = require('../src/controllers/claimController');
    const req = {
      user: { _id: '507f1f77bcf86cd799439012', role: 'Receiver' },
      body: { shipmentId: 'SK-1001', reason: 'Damaged' }
    };
    const res = mockRes();
    await fileClaim(req, res);
    assert.equal(res.statusCode, 400);
  } finally {
    Shipment.findOne = origFindOne;
  }
});

test('12. walletSecurity velocity check includes cashback_withdrawal & carrierTracking has no mock fallback', () => {
  const walletSecSrc = fs.readFileSync(path.resolve(__dirname, '../src/middleware/walletSecurity.js'), 'utf8');
  assert.equal(walletSecSrc.includes("'cashback_withdrawal'"), true);

  const carrierSrc = fs.readFileSync(path.resolve(__dirname, '../src/services/carrierTracking.js'), 'utf8');
  assert.equal(carrierSrc.includes('generateFallbackTracking'), false);
});
