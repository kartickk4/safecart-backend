const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'synthetic_remediation_test_secret_32ch';

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
  send(payload) { this.body = payload; return this; },
  setHeader(k, v) { this.headers[k] = v; return this; }
});

test('1. walletController binds paymentMode & amount to persisted pending order on verifyPayment', async () => {
  const User = require('../src/models/User');
  const WalletTransaction = require('../src/models/WalletTransaction');
  const Shipment = require('../src/models/Shipment');
  const cashfreeService = require('../src/services/cashfreeService');

  const origUserFindById = User.findById;
  const origTxCreate = WalletTransaction.create;
  const origTxFindOne = WalletTransaction.findOne;
  const origShipmentFindOne = Shipment.findOne;
  const origVerifyGateway = cashfreeService.verifyPaymentWithGateway;

  let persistedOrder = null;
  let capturedExpectedAmount = null;
  const userId = '507f1f77bcf86cd799439011';

  User.findById = async () => ({ _id: userId, fullName: 'Test Seller', email: 'seller@test.local', phone: '9876543210' });
  WalletTransaction.create = async (doc) => {
    persistedOrder = { _id: 'tx_pending_1', ...doc };
    return persistedOrder;
  };
  WalletTransaction.findOne = async (query) => {
    if (query?.status === 'pending' && query?.gatewayOrderId === persistedOrder?.gatewayOrderId) {
      return persistedOrder;
    }
    return null;
  };
  Shipment.findOne = () => ({ select: () => ({ lean: async () => null }) });
  cashfreeService.verifyPaymentWithGateway = async ({ expectedAmount }) => {
    capturedExpectedAmount = expectedAmount;
    return { verified: false, error: 'stop_after_amount_check' };
  };

  try {
    const { createRechargeOrder, verifyPayment } = require('../src/controllers/walletController');

    const createRes = mockRes();
    await createRechargeOrder({
      user: { _id: userId },
      body: { amount: 1000, paymentMethod: 'card' }
    }, createRes);
    assert.equal(createRes.statusCode, 200);
    assert.ok(persistedOrder, 'createRechargeOrder must persist a pending WalletTransaction');
    assert.equal(persistedOrder.metadata.paymentMode, 'card');

    // Attempt to tamper paymentMode to 'upi' in verifyPayment to evade 1.9% surcharge
    const verifyRes = mockRes();
    await verifyPayment({
      user: { _id: userId },
      body: {
        orderId: persistedOrder.gatewayOrderId,
        paymentId: 'PAY_123',
        amount: 1000,
        paymentMode: 'upi'
      }
    }, verifyRes);
    assert.equal(capturedExpectedAmount, 1019, 'verifyPayment must enforce 1.9% card surcharge from persisted order');

    // Attempt to tamper amount
    const mismatchRes = mockRes();
    await verifyPayment({
      user: { _id: userId },
      body: {
        orderId: persistedOrder.gatewayOrderId,
        paymentId: 'PAY_124',
        amount: 500,
        paymentMode: 'card'
      }
    }, mismatchRes);
    assert.equal(mismatchRes.statusCode, 400);
  } finally {
    User.findById = origUserFindById;
    WalletTransaction.create = origTxCreate;
    WalletTransaction.findOne = origTxFindOne;
    Shipment.findOne = origShipmentFindOne;
    cashfreeService.verifyPaymentWithGateway = origVerifyGateway;
  }
});

test('2. profileController.getReferralStats transfers referralCredits atomically', async () => {
  const User = require('../src/models/User');
  const WalletTransaction = require('../src/models/WalletTransaction');

  const origFindById = User.findById;
  const origFindOneAndUpdate = User.findOneAndUpdate;
  const origCountDocuments = User.countDocuments;
  const origTxCreate = WalletTransaction.create;

  let atomicFilter = null;
  let txCount = 0;

  User.findById = () => ({
    select: async () => ({
      _id: '507f1f77bcf86cd799439011',
      referralCode: 'SK-123456',
      referralCredits: 60,
      totalReferralEarned: 60,
      referralCreditUsed: 0,
      walletBalance: 100
    })
  });
  User.findOneAndUpdate = async (filter) => {
    atomicFilter = filter;
    return null; // Simulate concurrent request already consumed credits
  };
  User.countDocuments = async () => 2;
  WalletTransaction.create = async () => {
    txCount += 1;
    return {};
  };

  try {
    const { getReferralStats } = require('../src/controllers/profileController');
    const res = mockRes();
    await getReferralStats({ user: { _id: '507f1f77bcf86cd799439011' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(atomicFilter.referralCredits, 60);
    assert.equal(txCount, 0, 'Must not double-credit when atomic findOneAndUpdate returns null');
  } finally {
    User.findById = origFindById;
    User.findOneAndUpdate = origFindOneAndUpdate;
    User.countDocuments = origCountDocuments;
    WalletTransaction.create = origTxCreate;
  }
});

test('3. adminController.forceReleaseEscrow returns 409 on concurrent duplicate settlement', async () => {
  const Shipment = require('../src/models/Shipment');
  const origFindOne = Shipment.findOne;
  const origFindOneAndUpdate = Shipment.findOneAndUpdate;

  Shipment.findOne = async () => ({
    _id: '507f1f77bcf86cd799439200',
    shipmentId: 'SK-FORCE-1',
    status: 'Delivered',
    escrowStage: 5,
    amount: 500,
    senderId: '507f1f77bcf86cd799439011'
  });
  Shipment.findOneAndUpdate = async () => null;

  try {
    const { forceReleaseEscrow } = require('../src/controllers/adminController');
    const res = mockRes();
    await forceReleaseEscrow({
      user: { _id: '507f1f77bcf86cd799439099', adminRole: 'finance_admin' },
      params: { id: 'SK-FORCE-1' },
      body: { reason: 'Concurrent test' }
    }, res);
    assert.equal(res.statusCode, 409);
  } finally {
    Shipment.findOne = origFindOne;
    Shipment.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test('4. SystemConfig enforces max schema bounds on windows and cashback caps', () => {
  const SystemConfig = require('../src/models/SystemConfig');
  assert.equal(SystemConfig.schema.path('returnWindowHours').options.max, 720);
  assert.equal(SystemConfig.schema.path('confirmationWindowHours').options.max, 720);
  assert.equal(SystemConfig.schema.path('cashbackMinWithdrawal').options.max, 10000);
  assert.equal(SystemConfig.schema.path('buyerCashbackMaxCap').options.max, 1000);
});

test('5. auth middleware removes hardcoded email fallback and enforces Admin 2FA in production', async () => {
  const { admin, requireAdmin2FA } = require('../src/middleware/auth');
  const origEnv = process.env.NODE_ENV;

  // Hardcoded email no longer grants admin privileges
  const reqNonAdmin = {
    user: { _id: '507f1f77bcf86cd799439055', email: 'kartickdas6289@gmail.com', role: 'Supplier', isAdmin: false }
  };
  const resNonAdmin = mockRes();
  let nextCalled = false;
  admin(reqNonAdmin, resNonAdmin, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(resNonAdmin.statusCode, 403);

  // Production blocks admin without 2FA enabled
  process.env.NODE_ENV = 'production';
  try {
    const res2FA = mockRes();
    let next2FA = false;
    await requireAdmin2FA({ user: { _id: '507f1f77bcf86cd799439099', isAdmin: true, is2FAEnabled: false } }, res2FA, () => {
      next2FA = true;
    });
    assert.equal(next2FA, false);
    assert.equal(res2FA.statusCode, 403);
    assert.equal(res2FA.body.require2FASetup, true);
  } finally {
    process.env.NODE_ENV = origEnv;
  }
});

test('6. adminController masks bankDetails, restricts exportData by adminRole, and omits details on 500', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;
  User.findById = () => ({
    select: () => ({
      lean: async () => ({
        _id: '507f1f77bcf86cd799439011',
        fullName: 'Seller',
        bankDetails: { accountNumber: '123456789012', ifscCode: 'HDFC0001234' }
      })
    })
  });

  const Shipment = require('../src/models/Shipment');
  const Claim = require('../src/models/Claim');
  const AuditLog = require('../src/models/AuditLog');
  const origShipFind = Shipment.find;
  const origClaimFind = Claim.find;
  const origAuditFind = AuditLog.find;
  Shipment.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
  Claim.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
  AuditLog.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });

  try {
    const { getUserById, exportData } = require('../src/controllers/adminController');

    const resUser = mockRes();
    await getUserById({ params: { id: '507f1f77bcf86cd799439011' } }, resUser);
    assert.equal(resUser.statusCode, 200);
    assert.equal(resUser.body.user.bankDetails.accountNumber, '********9012');

    // support_admin cannot export data
    const resExport = mockRes();
    await exportData({
      user: { _id: '507f1f77bcf86cd799439099', adminRole: 'support_admin', role: 'Admin' },
      params: { type: 'users' },
      query: { format: 'json' }
    }, resExport);
    assert.equal(resExport.statusCode, 403);
  } finally {
    User.findById = origFindById;
    Shipment.find = origShipFind;
    Claim.find = origClaimFind;
    AuditLog.find = origAuditFind;
  }
});

test('7. requestReturn rejects unsafe javascript: or SVG defectPhotoUrl', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const origFindOne = Shipment.findOne;
  const origUserFindById = User.findById;
  const origUserFindOne = User.findOne;

  Shipment.findOne = async () => ({
    _id: '507f1f77bcf86cd799439300',
    shipmentId: 'SK-1',
    receiverId: '507f1f77bcf86cd799439011',
    status: 'Delivered',
    returnAllowed: true,
    save: async () => ({})
  });
  const mockBuyer = {
    _id: '507f1f77bcf86cd799439011',
    phone: '9876543210',
    bankDetails: { upiId: 'buyer@upi' }
  };
  User.findById = async () => mockBuyer;
  User.findOne = async () => mockBuyer;

  try {
    const { requestReturn } = require('../src/controllers/shipmentController');
    const resJs = mockRes();
    await requestReturn({
      user: { _id: '507f1f77bcf86cd799439011', phone: '9876543210' },
      params: { id: 'SK-1' },
      body: { defectPhotoUrl: 'javascript:alert(1)' }
    }, resJs);
    assert.equal(resJs.statusCode, 400);
    assert.match(resJs.body.error, /protocol/i);

    const resSvg = mockRes();
    await requestReturn({
      user: { _id: '507f1f77bcf86cd799439011', phone: '9876543210' },
      params: { id: 'SK-1' },
      body: { defectPhotoUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }
    }, resSvg);
    assert.equal(resSvg.statusCode, 400);
  } finally {
    Shipment.findOne = origFindOne;
    User.findById = origUserFindById;
    User.findOne = origUserFindOne;
  }
});

test('8. app.js blocks cookie-authenticated PUT with untrusted Referer (CSRF guard)', async () => {
  const app = require('../src/app');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const token = jwt.sign(
      { id: '507f1f77bcf86cd799439011', tokenVersion: 0 },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/profile/me`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': `securekaro_token=${token}`,
        'Referer': 'https://evil-attacker.example/csrf.html'
      },
      body: JSON.stringify({ fullName: 'CSRF Test' })
    });
    assert.equal(response.status, 403);
    const json = await response.json();
    assert.match(json.error, /CSRF origin check/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('9. trackingController.getPublicTracking enforces per-AWB sync cooldown on repeated GETs', async () => {
  const Shipment = require('../src/models/Shipment');
  const CarrierJourney = require('../src/models/CarrierJourney');
  const carrierTracking = require('../src/services/carrierTracking');
  const { getPublicTracking } = require('../src/controllers/trackingController');

  const origShipFindOne = Shipment.findOne;
  const origJourneyFindOne = CarrierJourney.findOne;
  const origGetTracking = carrierTracking.getTrackingDetails;
  const origJourneySave = CarrierJourney.prototype.save;

  let carrierCallCount = 0;
  let journeySaveCount = 0;

  Shipment.findOne = () => ({
    populate: async () => ({
      _id: '507f1f77bcf86cd799439400',
      shipmentId: 'SK-TRACK-1',
      awbCode: 'AWBCOOLDOWN123',
      carrierSlug: 'delhivery',
      status: 'In Transit',
      receiverPhone: '9876543210',
      senderId: { phone: '9123456789' },
      city: 'Delhi -> Mumbai'
    })
  });
  CarrierJourney.findOne = async () => null;
  carrierTracking.getTrackingDetails = async () => {
    carrierCallCount += 1;
    return { courierName: 'DELHIVERY', activities: [{ status: 'In Transit', location: 'Hub' }] };
  };
  CarrierJourney.prototype.save = async function () {
    journeySaveCount += 1;
    return this;
  };

  try {
    const res1 = mockRes();
    await getPublicTracking({ query: { trackingId: 'AWBCOOLDOWN123', phone: '9876543210' } }, res1);
    assert.equal(res1.statusCode, 200);

    const res2 = mockRes();
    await getPublicTracking({ query: { trackingId: 'AWBCOOLDOWN123', phone: '9876543210' } }, res2);
    assert.equal(res2.statusCode, 200);

    assert.equal(carrierCallCount, 1, 'Second GET within 5m cooldown must not call carrier API again');
    assert.equal(journeySaveCount, 1, 'Second GET within 5m cooldown must not write CarrierJourney again');
  } finally {
    Shipment.findOne = origShipFindOne;
    CarrierJourney.findOne = origJourneyFindOne;
    carrierTracking.getTrackingDetails = origGetTracking;
    CarrierJourney.prototype.save = origJourneySave;
  }
});

test('10. publicQrConfirm verifies HMAC deliveryOtpHash and locks after 5 failed attempts (429)', async () => {
  const Shipment = require('../src/models/Shipment');
  const { publicQrConfirm } = require('../src/controllers/shipmentController');

  const origFindOne = Shipment.findOne;
  const origFindOneAndUpdate = Shipment.findOneAndUpdate;
  const origUpdateOne = Shipment.updateOne;

  let attempts = 4;
  let lockedUsed = false;
  const validOtp = '654321';
  const validHash = Shipment.computeShipmentOtpHash('SK-OTP-LOCK', validOtp);

  Shipment.findOne = async () => ({
    _id: '507f1f77bcf86cd799439500',
    shipmentId: 'SK-OTP-LOCK',
    deliveryOtpHash: validHash,
    deliveryOtpAttempts: attempts,
    deliveryOtpUsed: lockedUsed,
    deliveryOtpExpiresAt: new Date(Date.now() + 60000)
  });
  Shipment.findOneAndUpdate = async (_filter, update) => {
    if (update?.$inc?.deliveryOtpAttempts) {
      attempts += update.$inc.deliveryOtpAttempts;
      return { deliveryOtpAttempts: attempts };
    }
    return null;
  };
  Shipment.updateOne = async (_filter, update) => {
    if (update?.$set?.deliveryOtpUsed) lockedUsed = true;
    return { modifiedCount: 1 };
  };

  try {
    const res = mockRes();
    await publicQrConfirm({
      params: { token: 'qr-tok' },
      body: { token: 'qr-tok', otp: '000000', action: 'confirm' }
    }, res);
    assert.equal(res.statusCode, 429);
    assert.equal(lockedUsed, true);
  } finally {
    Shipment.findOne = origFindOne;
    Shipment.findOneAndUpdate = origFindOneAndUpdate;
    Shipment.updateOne = origUpdateOne;
  }
});

test('11. agentController 500 handler does not leak raw internal error.message', async () => {
  const AgentSession = require('../src/models/AgentSession');
  const { getSession } = require('../src/controllers/agentController');
  const origFindOne = AgentSession.findOne;
  AgentSession.findOne = async () => {
    throw new Error('mongodb+srv://secret-cluster-internal-error');
  };

  try {
    const res = mockRes();
    await getSession({ params: { sessionId: 'sess-1' }, user: { _id: '507f1f77bcf86cd799439011' } }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, 'Internal Server Error');
    assert.equal(JSON.stringify(res.body).includes('secret-cluster-internal-error'), false);
  } finally {
    AgentSession.findOne = origFindOne;
  }
});

test('12. admin middleware rejects unverified ADMIN_EMAIL privilege escalation', async () => {
  const { admin } = require('../src/middleware/auth');
  const origAdminEmail = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = 'admin-escalation-test@securekaro.in';

  try {
    const res = mockRes();
    let nextCalled = false;
    admin({
      user: {
        _id: '507f1f77bcf86cd799439088',
        email: 'admin-escalation-test@securekaro.in',
        role: 'Receiver',
        isAdmin: false,
        isEmailVerified: false
      }
    }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  } finally {
    if (origAdminEmail !== undefined) process.env.ADMIN_EMAIL = origAdminEmail;
    else delete process.env.ADMIN_EMAIL;
  }
});

test('13. WalletTransaction schema validates referral_reward, escrow_refund, and buyer_cashback without sellerId', () => {
  const WalletTransaction = require('../src/models/WalletTransaction');
  const tx1 = new WalletTransaction({
    userId: '507f1f77bcf86cd799439011',
    walletType: 'buyer_cashback',
    type: 'credit',
    amount: 10,
    balanceBefore: 0,
    balanceAfter: 10,
    source: 'cashback_reward'
  });
  const tx2 = new WalletTransaction({
    userId: '507f1f77bcf86cd799439011',
    walletType: 'seller',
    type: 'credit',
    amount: 30,
    balanceBefore: 0,
    balanceAfter: 30,
    source: 'referral_reward'
  });
  const tx3 = new WalletTransaction({
    userId: '507f1f77bcf86cd799439011',
    walletType: 'seller',
    type: 'credit',
    amount: 100,
    balanceBefore: 0,
    balanceAfter: 100,
    source: 'escrow_refund'
  });
  assert.equal(tx1.validateSync(), undefined);
  assert.equal(tx2.validateSync(), undefined);
  assert.equal(tx3.validateSync(), undefined);
});

test('14. app.js CSRF guard blocks token= cookie with untrusted Referer & getClientIp ignores spoofed CF header', async () => {
  const { getClientIp } = require('../src/middleware/ipRateLimiter');
  const resolvedIp = getClientIp({
    ip: '203.0.113.10',
    headers: { 'cf-connecting-ip': '198.51.100.99', 'x-forwarded-for': '198.51.100.88' },
    socket: { remoteAddress: '203.0.113.10' }
  });
  assert.equal(resolvedIp, '203.0.113.10');

  const app = require('../src/app');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const token = jwt.sign(
      { id: '507f1f77bcf86cd799439011', tokenVersion: 0 },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/profile/me`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': `token=${token}`,
        'Referer': 'https://evil-attacker.example/csrf.html'
      },
      body: JSON.stringify({ fullName: 'CSRF Token Cookie Test' })
    });
    assert.equal(response.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('15. escrow service enforces caller ownership on offerPartialDiscount and confirmReplacementDelivery', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const escrow = require('../src/services/escrow');

  const origShipFindOne = Shipment.findOne;
  const origUserFindById = User.findById;

  Shipment.findOne = async () => ({
    _id: '507f1f77bcf86cd799439600',
    shipmentId: 'SK-ESC-AUTH',
    senderId: '507f1f77bcf86cd799439011',
    receiverId: '507f1f77bcf86cd799439022',
    receiverPhone: '9876543210',
    status: 'Return Requested',
    returnType: 'replacement',
    replacementItemDispatched: true,
    amount: 500
  });
  User.findById = () => ({
    select: () => ({
      lean: async () => ({ _id: '507f1f77bcf86cd799439033', role: 'Supplier', isAdmin: false, phone: '9000000000' })
    })
  });

  try {
    await assert.rejects(
      () => escrow.offerPartialDiscount('SK-ESC-AUTH', '507f1f77bcf86cd799439033', 100),
      /Unauthorized/i
    );
    await assert.rejects(
      () => escrow.confirmReplacementDelivery('SK-ESC-AUTH', '507f1f77bcf86cd799439033'),
      /Unauthorized/i
    );
  } finally {
    Shipment.findOne = origShipFindOne;
    User.findById = origUserFindById;
  }
});

test('16. cashfreeService.createPaymentLink fails closed in production when API fails', async () => {
  const axios = require('axios');
  const cashfreeService = require('../src/services/cashfreeService');
  const origPost = axios.post;
  const origEnv = process.env.NODE_ENV;
  const origAppId = process.env.CASHFREE_APP_ID;
  const origSecret = process.env.CASHFREE_SECRET_KEY;

  process.env.NODE_ENV = 'production';
  process.env.CASHFREE_APP_ID = 'CF_TEST_APP_ID';
  process.env.CASHFREE_SECRET_KEY = 'synthetic-secret-key-for-unit-test';
  axios.post = async () => {
    throw new Error('Cashfree gateway timeout');
  };

  try {
    await assert.rejects(
      () => cashfreeService.createPaymentLink({
        linkId: 'SK_PROD_1',
        amount: 500,
        customerPhone: '9876543210'
      }),
      /Cashfree|timeout|unavailable|failed/i
    );
  } finally {
    axios.post = origPost;
    process.env.NODE_ENV = origEnv;
    if (origAppId !== undefined) process.env.CASHFREE_APP_ID = origAppId;
    else delete process.env.CASHFREE_APP_ID;
    if (origSecret !== undefined) process.env.CASHFREE_SECRET_KEY = origSecret;
    else delete process.env.CASHFREE_SECRET_KEY;
  }
});

test('17. authController.verifyEmailOtp does not return 429 immediately after sendEmailOtp', async () => {
  const Otp = require('../src/models/Otp');
  const User = require('../src/models/User');
  const emailVerifierService = require('../src/services/emailVerifierService');
  const emailService = require('../src/services/emailService');
  const { sendEmailOtp, verifyEmailOtp } = require('../src/controllers/authController');

  const origVerifyEmail = emailVerifierService.verifyEmailAddress;
  const origSendOtpEmail = emailService.sendOtpEmail;
  const origOtpDeleteMany = Otp.deleteMany;
  const origOtpCreate = Otp.create;
  const origOtpFindOne = Otp.findOne;
  const origOtpFindOneAndDelete = Otp.findOneAndDelete;
  const origUserFindOne = User.findOne;

  let storedOtp = null;
  let capturedPlainOtp = null;
  let userSaved = false;

  emailVerifierService.verifyEmailAddress = async () => ({ isDeliverable: true, status: 'valid' });
  emailService.sendOtpEmail = async (_email, code) => {
    capturedPlainOtp = code;
    return { success: true };
  };
  Otp.deleteMany = async () => ({ deletedCount: 0 });
  Otp.create = async (doc) => {
    storedOtp = { _id: 'otp_email_1', ...doc, createdAt: new Date() };
    return storedOtp;
  };
  Otp.findOne = () => ({
    sort: async () => storedOtp
  });
  Otp.findOneAndDelete = async () => storedOtp;
  User.findOne = async () => ({
    _id: '507f1f77bcf86cd799439011',
    email: 'verify-test@example.com',
    isEmailVerified: false,
    save: async () => { userSaved = true; }
  });

  try {
    const sendRes = mockRes();
    await sendEmailOtp({ body: { email: 'verify-test@example.com', role: 'Supplier' } }, sendRes);
    assert.equal(sendRes.statusCode, 200);
    assert.ok(capturedPlainOtp, 'sendEmailOtp should generate and dispatch an OTP');

    const verifyRes = mockRes();
    await verifyEmailOtp({
      body: { email: 'verify-test@example.com', role: 'Supplier', code: capturedPlainOtp },
      headers: {},
      ip: '127.0.0.1'
    }, verifyRes);
    assert.equal(verifyRes.statusCode, 200);
    assert.equal(verifyRes.body.isEmailVerified, true);
    assert.equal(userSaved, true);
  } finally {
    emailVerifierService.verifyEmailAddress = origVerifyEmail;
    emailService.sendOtpEmail = origSendOtpEmail;
    Otp.deleteMany = origOtpDeleteMany;
    Otp.create = origOtpCreate;
    Otp.findOne = origOtpFindOne;
    Otp.findOneAndDelete = origOtpFindOneAndDelete;
    User.findOne = origUserFindOne;
  }
});

test('18. trackingController and carrierTracking reject path-injection AWB inputs', async () => {
  const axios = require('axios');
  const carrierTracking = require('../src/services/carrierTracking');
  const { getTrackingByAwb } = require('../src/controllers/trackingController');

  const origAxiosGet = axios.get;
  const origSrToken = process.env.SHIPROCKET_TOKEN;
  const capturedUrls = [];

  process.env.SHIPROCKET_TOKEN = 'synthetic-sr-token';
  axios.get = async (url) => {
    capturedUrls.push(String(url || ''));
    return { data: {} };
  };

  try {
    const resTraversal = mockRes();
    await getTrackingByAwb({ params: { awb: '../admin/users' } }, resTraversal);
    assert.equal(resTraversal.statusCode, 400);
    assert.match(resTraversal.body.error, /Invalid AWB/i);

    const resQuery = mockRes();
    await getTrackingByAwb({ params: { awb: 'AWB123?foo=bar' } }, resQuery);
    assert.equal(resQuery.statusCode, 400);

    await carrierTracking.getTrackingDetails('shiprocket', '../orders/all');
    assert.equal(
      capturedUrls.some(u => u.includes('shiprocket.in')),
      false,
      'Shiprocket HTTP request must not be issued for invalid AWB'
    );
  } finally {
    axios.get = origAxiosGet;
    if (origSrToken !== undefined) process.env.SHIPROCKET_TOKEN = origSrToken;
    else delete process.env.SHIPROCKET_TOKEN;
  }
});

test('19. walletController.withdrawCashback rolls back User balance when WalletTransaction.create fails', async () => {
  const User = require('../src/models/User');
  const WalletTransaction = require('../src/models/WalletTransaction');
  const Shipment = require('../src/models/Shipment');
  const Claim = require('../src/models/Claim');
  const { withdrawCashback } = require('../src/controllers/walletController');

  const origUserFindById = User.findById;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;
  const origUserUpdateOne = User.updateOne;
  const origTxFindOne = WalletTransaction.findOne;
  const origTxAggregate = WalletTransaction.aggregate;
  const origTxFind = WalletTransaction.find;
  const origTxCreate = WalletTransaction.create;
  const origShipCount = Shipment.countDocuments;
  const origShipFind = Shipment.find;
  const origClaimFind = Claim.find;

  const userId = '507f1f77bcf86cd799439077';
  let rollbackUpdate = null;

  User.findById = () => {
    const doc = {
      _id: userId,
      fullName: 'Buyer Test',
      email: 'buyer@test.local',
      role: 'Receiver',
      payoutsFrozen: false,
      walletBalance: 0,
      cashbackBalance: 200,
      bankDetails: { upiId: 'buyer@upi' }
    };
    return {
      select: async () => doc,
      then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject)
    };
  };
  WalletTransaction.findOne = async () => null;
  WalletTransaction.aggregate = async (pipeline) => {
    const match = pipeline?.[0]?.$match || {};
    if (match.walletType === 'buyer_cashback' && match.type === 'credit') {
      return [{ total: 200 }];
    }
    return [{ total: 0 }];
  };
  WalletTransaction.find = () => ({ select: () => ({ lean: async () => [] }) });
  Shipment.countDocuments = async () => 0;
  Shipment.find = () => ({ select: () => ({ lean: async () => [] }) });
  Claim.find = () => ({ select: () => ({ lean: async () => [] }) });
  User.findOneAndUpdate = async () => ({
    _id: userId,
    walletBalance: 0,
    cashbackBalance: 0
  });
  WalletTransaction.create = async () => {
    const err = new Error('E11000 duplicate key error');
    err.code = 11000;
    throw err;
  };
  User.updateOne = async (_filter, update) => {
    rollbackUpdate = update;
    return { modifiedCount: 1 };
  };

  try {
    const res = mockRes();
    await withdrawCashback({
      user: { _id: userId },
      headers: { 'x-idempotency-key': 'idem-rollback-test' },
      body: { amount: 200, upiId: 'buyer@upi' }
    }, res);
    assert.equal(res.statusCode, 409);
    assert.ok(rollbackUpdate && rollbackUpdate.$inc, 'User balance must be rolled back on WalletTransaction failure');
    assert.equal(rollbackUpdate.$inc.cashbackBalance, 200);
    assert.equal(rollbackUpdate.$inc.walletBalance, 0);
    assert.equal(rollbackUpdate.$inc.totalWithdrawn, -200);
  } finally {
    User.findById = origUserFindById;
    User.findOneAndUpdate = origUserFindOneAndUpdate;
    User.updateOne = origUserUpdateOne;
    WalletTransaction.findOne = origTxFindOne;
    WalletTransaction.aggregate = origTxAggregate;
    WalletTransaction.find = origTxFind;
    WalletTransaction.create = origTxCreate;
    Shipment.countDocuments = origShipCount;
    Shipment.find = origShipFind;
    Claim.find = origClaimFind;
  }
});

test('20. adminController.forceRefundEscrow and cancelShipmentAdmin skip wallet credit on COD shipments', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const Claim = require('../src/models/Claim');
  const AuditLog = require('../src/models/AuditLog');
  const Notification = require('../src/models/Notification');
  const { forceRefundEscrow, cancelShipmentAdmin } = require('../src/controllers/adminController');

  const origShipFindOne = Shipment.findOne;
  const origShipFindOneAndUpdate = Shipment.findOneAndUpdate;
  const origUserFindOne = User.findOne;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;
  const origClaimUpdateMany = Claim.updateMany;
  const origAuditCreate = AuditLog.create;
  const origNotifCreate = Notification.create;
  const origNotifSave = Notification.prototype.save;

  let userCreditCalls = 0;

  const codShipment = {
    _id: '507f1f77bcf86cd799439800',
    shipmentId: 'SK-COD-REFUND',
    senderId: '507f1f77bcf86cd799439011',
    receiverPhone: '9876543210',
    paymentMode: 'cod',
    status: 'In Transit',
    escrowStage: 2,
    amount: 500
  };

  Shipment.findOne = async () => ({ ...codShipment });
  Shipment.findOneAndUpdate = async () => ({ ...codShipment, status: 'Refunded', escrowStage: -2 });
  User.findOne = async () => ({ _id: '507f1f77bcf86cd799439022', phone: '9876543210', walletBalance: 0 });
  User.findOneAndUpdate = async () => {
    userCreditCalls += 1;
    return { _id: '507f1f77bcf86cd799439022', walletBalance: 500 };
  };
  Claim.updateMany = async () => ({ modifiedCount: 0 });
  AuditLog.create = async () => ({});
  Notification.create = async () => ({});
  Notification.prototype.save = async function () { return this; };

  try {
    const resRefund = mockRes();
    await forceRefundEscrow({
      user: { _id: '507f1f77bcf86cd799439099', adminRole: 'finance_admin' },
      headers: {},
      params: { id: 'SK-COD-REFUND' },
      body: { reason: 'COD refund test' }
    }, resRefund);
    assert.equal(resRefund.statusCode, 200);
    assert.equal(userCreditCalls, 0, 'forceRefundEscrow must not credit wallet on COD shipment');

    const resCancel = mockRes();
    await cancelShipmentAdmin({
      user: { _id: '507f1f77bcf86cd799439099', adminRole: 'operations_admin' },
      headers: {},
      params: { id: 'SK-COD-REFUND' },
      body: { reason: 'COD cancel test' }
    }, resCancel);
    assert.equal(resCancel.statusCode, 200);
    assert.equal(userCreditCalls, 0, 'cancelShipmentAdmin must not credit wallet on COD shipment');
  } finally {
    Shipment.findOne = origShipFindOne;
    Shipment.findOneAndUpdate = origShipFindOneAndUpdate;
    User.findOne = origUserFindOne;
    User.findOneAndUpdate = origUserFindOneAndUpdate;
    Claim.updateMany = origClaimUpdateMany;
    AuditLog.create = origAuditCreate;
    Notification.create = origNotifCreate;
    Notification.prototype.save = origNotifSave;
  }
});

test('21. walletController enforces minimum ₹200 recharge and 2-decimal precision on createRechargeOrder and verifyPayment', async () => {
  const { createRechargeOrder, verifyPayment } = require('../src/controllers/walletController');
  const user = { _id: '507f1f77bcf86cd799439011' };

  for (const badAmount of [1, 100, 199.99, 200.123]) {
    const resOrder = mockRes();
    await createRechargeOrder({ user, body: { amount: badAmount, paymentMethod: 'upi' } }, resOrder);
    assert.equal(resOrder.statusCode, 400, `createRechargeOrder must reject ${badAmount}`);

    const resVerify = mockRes();
    await verifyPayment({ user, body: { amount: badAmount, paymentId: 'PAY_TEST_MIN' } }, resVerify);
    assert.equal(resVerify.statusCode, 400, `verifyPayment must reject ${badAmount}`);
  }
});

test('22. Shipment schema accepts welcome_offer on courierChargeDeductedFrom and codFeePaymentMethod', () => {
  const Shipment = require('../src/models/Shipment');
  const doc = new Shipment({
    shipmentId: 'SPL-TEST-WLCM1',
    senderId: '507f1f77bcf86cd799439011',
    receiverName: 'Test Receiver',
    receiverPhone: '9876543210',
    description: 'Test Parcel',
    amount: 500,
    courierChargeDeductedFrom: 'welcome_offer',
    codFeePaymentMethod: 'welcome_offer'
  });
  const err = doc.validateSync();
  assert.equal(err, undefined, `Expected no validation error, got: ${err?.message}`);
});
