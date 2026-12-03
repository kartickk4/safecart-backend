const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'synthetic_authz_test_secret_32chars_min';

const USER_A = {
  _id: '507f1f77bcf86cd799439011',
  email: 'usera.supplier@example.test',
  phone: '9000000001',
  isPhoneVerified: true,
  isEmailVerified: true,
  role: 'Supplier',
  isAdmin: false,
  adminRole: null,
  tokenVersion: 0
};

const USER_B = {
  _id: '507f1f77bcf86cd799439022',
  email: 'userb.receiver@example.test',
  phone: '9000000002',
  isPhoneVerified: true,
  isEmailVerified: true,
  role: 'Receiver',
  isAdmin: false,
  adminRole: null,
  tokenVersion: 0
};

const ADMIN_USER = {
  _id: '507f1f77bcf86cd799439099',
  email: 'admin.test@example.test',
  phone: '9000000099',
  isPhoneVerified: true,
  isEmailVerified: true,
  role: 'Admin',
  isAdmin: true,
  adminRole: 'super_admin',
  tokenVersion: 0
};

const SUPPORT_ADMIN = {
  _id: '507f1f77bcf86cd799439088',
  email: 'support.admin@example.test',
  phone: '9000000088',
  isPhoneVerified: true,
  isEmailVerified: true,
  role: 'Admin',
  isAdmin: true,
  adminRole: 'support_admin',
  tokenVersion: 0
};

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
  set(obj) { Object.assign(this.headers, obj); return this; },
  setHeader(k, v) { this.headers[k] = v; return this; }
});

test('1. Ordinary users cannot access admin middleware or simulateDelivered', async () => {
  const { admin } = require('../src/middleware/auth');
  const { simulateDelivered } = require('../src/controllers/shipmentController');

  for (const ordinaryUser of [USER_A, USER_B]) {
    const res1 = mockRes();
    let nextCalled = false;
    admin({ user: { ...ordinaryUser } }, res1, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res1.statusCode, 403);

    const res2 = mockRes();
    await simulateDelivered({ user: { ...ordinaryUser }, params: { id: 'SPL-TEST-1' } }, res2);
    assert.equal(res2.statusCode, 403);
  }
});

test('2. simulateDelivered is blocked in production even for Admin', async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const { simulateDelivered } = require('../src/controllers/shipmentController');
    const res = mockRes();
    await simulateDelivered({ user: { ...ADMIN_USER }, params: { id: 'SPL-TEST-1' } }, res);
    assert.equal(res.statusCode, 403);
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

test('3. IDOR: User B cannot read User A shipment via getShipmentById', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const CarrierJourney = require('../src/models/CarrierJourney');
  const origShipmentFindOne = Shipment.findOne;
  const origUserFind = User.find;
  const origJourneyFindOne = CarrierJourney.findOne;

  const userFindRes = {
    select: () => ({ lean: async () => [{ _id: USER_A._id }] }),
    lean: async () => [{ _id: USER_A._id }]
  };
  User.find = () => userFindRes;
  CarrierJourney.findOne = () => ({ lean: async () => null });
  Shipment.findOne = () => ({
    populate: () => ({
      lean: async () => ({
        _id: '607f1f77bcf86cd799439001',
        shipmentId: 'SPL-USERA-1',
        senderId: { _id: USER_A._id, email: USER_A.email },
        receiverId: '607f1f77bcf86cd799439077',
        receiverPhone: '9999988888'
      })
    })
  });

  try {
    const { getShipmentById } = require('../src/controllers/shipmentController');
    const res = mockRes();
    await getShipmentById({ user: { ...USER_B }, params: { id: 'SPL-USERA-1' } }, res);
    assert.equal(res.statusCode, 403);
  } finally {
    Shipment.findOne = origShipmentFindOne;
    User.find = origUserFind;
    CarrierJourney.findOne = origJourneyFindOne;
  }
});

test('4. Role confusion & payment bypass: Sender cannot self-fund; Receiver cannot fund without PhonePe confirmation', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const phonepeService = require('../src/services/phonepeService');

  const origShipmentFindOne = Shipment.findOne;
  const origUserFind = User.find;
  const origGetPaymentStatus = phonepeService.getPaymentStatus;

  const userFindRes = {
    select: () => ({ lean: async () => [{ _id: USER_A._id }] }),
    lean: async () => [{ _id: USER_A._id }]
  };
  User.find = () => userFindRes;
  Shipment.findOne = async () => ({
    _id: '607f1f77bcf86cd799439002',
    shipmentId: 'SPL-FUND-1',
    senderId: USER_A._id,
    receiverId: USER_B._id,
    receiverPhone: USER_B.phone,
    escrowStage: 1,
    receiverPaymentDone: false,
    phonepeMerchantTransactionId: 'PP_TX_UNPAID'
  });
  phonepeService.getPaymentStatus = async () => ({ success: false, code: 'PAYMENT_PENDING' });

  try {
    const { fundShipment } = require('../src/controllers/shipmentController');

    // Sender tries to self-fund
    const resSender = mockRes();
    await fundShipment({ user: { ...USER_A }, params: { id: 'SPL-FUND-1' }, body: {} }, resSender);
    assert.equal(resSender.statusCode, 403);

    // Receiver tries to fund before PhonePe confirms payment
    const resReceiver = mockRes();
    await fundShipment({ user: { ...USER_B }, params: { id: 'SPL-FUND-1' }, body: {} }, resReceiver);
    assert.equal(resReceiver.statusCode, 400);
  } finally {
    Shipment.findOne = origShipmentFindOne;
    User.find = origUserFind;
    phonepeService.getPaymentStatus = origGetPaymentStatus;
  }
});

test('5. Role confusion: Receiver cannot call markUndelivered to trigger RTO seller wallet debit', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const origShipmentFindOne = Shipment.findOne;
  const origUserFind = User.find;

  const userFindRes = {
    select: () => ({ lean: async () => [{ _id: USER_B._id }] }),
    lean: async () => [{ _id: USER_B._id }]
  };
  User.find = () => userFindRes;
  Shipment.findOne = async () => ({
    _id: '607f1f77bcf86cd799439003',
    shipmentId: 'SPL-RTO-1',
    senderId: USER_A._id,
    receiverId: USER_B._id,
    receiverPhone: USER_B.phone
  });

  try {
    const { markUndelivered } = require('../src/controllers/shipmentController');
    const res = mockRes();
    await markUndelivered({ user: { ...USER_B }, params: { id: 'SPL-RTO-1' }, body: { reason: 'Fake RTO' } }, res);
    assert.equal(res.statusCode, 403);
  } finally {
    Shipment.findOne = origShipmentFindOne;
    User.find = origUserFind;
  }
});

test('6. IDOR: Wallet withdrawal idempotency lookup is strictly scoped to caller userId', async () => {
  const WalletTransaction = require('../src/models/WalletTransaction');
  const User = require('../src/models/User');
  const Shipment = require('../src/models/Shipment');
  const origFindOne = WalletTransaction.findOne;
  const origFind = WalletTransaction.find;
  const origAggregate = WalletTransaction.aggregate;
  const origUserFindById = User.findById;
  const origCountDocuments = Shipment.countDocuments;

  let capturedQuery = null;
  User.findById = () => ({
    select: () => ({
      lean: async () => ({
        ...USER_B,
        payoutDetailsUpdatedAt: null,
        walletBalance: 500,
        cashbackBalance: 100
      })
    })
  });
  Shipment.countDocuments = async () => 0;
  WalletTransaction.aggregate = async () => [];
  WalletTransaction.find = () => ({ sort: () => ({ lean: async () => [] }), lean: async () => [] });
  WalletTransaction.findOne = async (query) => {
    capturedQuery = query;
    return null;
  };

  try {
    const { withdrawWallet } = require('../src/controllers/walletController');
    const res = mockRes();
    await withdrawWallet({
      user: { ...USER_B },
      headers: { 'x-idempotency-key': 'VICTIM_USER_A_KEY' },
      body: { amount: 100, upiId: 'userb@upi' }
    }, res);

    assert.ok(capturedQuery, 'WalletTransaction.findOne should be called');
    assert.equal(String(capturedQuery.userId), USER_B._id);
  } finally {
    WalletTransaction.findOne = origFindOne;
    WalletTransaction.find = origFind;
    WalletTransaction.aggregate = origAggregate;
    User.findById = origUserFindById;
    Shipment.countDocuments = origCountDocuments;
  }
});

test('7. Private file serving rejects ?token= query param, unauthenticated callers, and non-owners', async () => {
  const User = require('../src/models/User');
  const Shipment = require('../src/models/Shipment');
  const Claim = require('../src/models/Claim');

  const origUserFindById = User.findById;
  const origShipmentFindOne = Shipment.findOne;
  const origClaimFindOne = Claim.findOne;

  User.findById = () => ({
    select: async () => ({ ...USER_B, isSuspended: false })
  });
  Shipment.findOne = () => ({ select: () => ({ lean: async () => null }) });
  Claim.findOne = () => ({ select: () => ({ lean: async () => null }) });

  try {
    const { handleFileServe } = require('../src/controllers/uploadController');
    const tokenB = jwt.sign(
      { id: USER_B._id, tokenVersion: 0 },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );

    // Query-string token must be rejected (401)
    const resQuery = mockRes();
    await handleFileServe({ params: { 0: `parcels/${USER_A._id}/secret.jpg` }, headers: {}, cookies: {}, query: { token: tokenB } }, resQuery);
    assert.equal(resQuery.statusCode, 401);

    // Authenticated User B requesting User A's unowned file must be rejected (403)
    const resForbidden = mockRes();
    await handleFileServe({
      params: { 0: `parcels/${USER_A._id}/secret.jpg` },
      headers: { authorization: `Bearer ${tokenB}` },
      cookies: {},
      query: {}
    }, resForbidden);
    assert.equal(resForbidden.statusCode, 403);
  } finally {
    User.findById = origUserFindById;
    Shipment.findOne = origShipmentFindOne;
    Claim.findOne = origClaimFindOne;
  }
});

test('8. Mass assignment: updateProfile ignores isAdmin, isVerified, walletBalance, and role=Admin', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;

  const userDoc = {
    _id: USER_A._id,
    email: USER_A.email,
    phone: USER_A.phone,
    fullName: 'User A',
    role: 'Supplier',
    isAdmin: false,
    isEmailVerified: false,
    isPhoneVerified: true,
    walletBalance: 100,
    tokenVersion: 0,
    async save() { return this; },
    toObject() { return { ...this }; }
  };
  User.findById = () => ({ select: async () => userDoc });

  try {
    const { updateProfile } = require('../src/controllers/profileController');
    const res = mockRes();
    await updateProfile({
      user: { ...USER_A },
      body: {
        fullName: 'User A Updated',
        role: 'Admin',
        isAdmin: true,
        isEmailVerified: true,
        isPhoneVerified: true,
        walletBalance: 999999
      }
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(userDoc.role, 'Supplier');
    assert.equal(userDoc.isAdmin, false);
    assert.equal(userDoc.isEmailVerified, false);
    assert.equal(userDoc.walletBalance, 100);
  } finally {
    User.findById = origFindById;
  }
});

test('9. Admin self-modification, self-deletion, and peer admin suspension protections', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;

  try {
    const { suspendUser, updateUserRole, deleteUser } = require('../src/controllers/adminController');

    // Admin cannot suspend self
    User.findById = async () => ({ ...ADMIN_USER });
    const resSelfSuspend = mockRes();
    await suspendUser({ user: { ...ADMIN_USER }, params: { id: ADMIN_USER._id }, body: {} }, resSelfSuspend);
    assert.equal(resSelfSuspend.statusCode, 403);

    // Support admin cannot suspend super_admin
    User.findById = async () => ({ ...ADMIN_USER });
    const resPeerSuspend = mockRes();
    await suspendUser({ user: { ...SUPPORT_ADMIN }, params: { id: ADMIN_USER._id }, body: {} }, resPeerSuspend);
    assert.equal(resPeerSuspend.statusCode, 403);

    // Admin cannot modify own role
    User.findById = async () => ({ ...ADMIN_USER });
    const resSelfRole = mockRes();
    await updateUserRole({ user: { ...ADMIN_USER }, params: { id: ADMIN_USER._id }, body: { role: 'Supplier', isAdmin: false } }, resSelfRole);
    assert.equal(resSelfRole.statusCode, 403);

    // Admin cannot delete own account
    User.findById = async () => ({ ...ADMIN_USER });
    const resSelfDelete = mockRes();
    await deleteUser({ user: { ...ADMIN_USER }, params: { id: ADMIN_USER._id } }, resSelfDelete);
    assert.equal(resSelfDelete.statusCode, 403);
  } finally {
    User.findById = origFindById;
  }
});

test('10. publicNdrResolve rejects already Delivered shipments', async () => {
  const Shipment = require('../src/models/Shipment');
  const origFindOne = Shipment.findOne;
  Shipment.findOne = async () => ({
    shipmentId: 'SPL-DEL-1',
    receiverPhone: USER_B.phone,
    status: 'Delivered'
  });

  try {
    const { publicNdrResolve } = require('../src/controllers/shipmentController');
    const res = mockRes();
    await publicNdrResolve({ params: { id: 'SPL-DEL-1' }, body: { phone: USER_B.phone } }, res);
    assert.equal(res.statusCode, 400);
  } finally {
    Shipment.findOne = origFindOne;
  }
});
