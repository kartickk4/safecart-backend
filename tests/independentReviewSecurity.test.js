const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'synthetic_indep_test_secret_32chars';

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
  send(payload) { this.body = payload; return this; },
  setHeader(k, v) { this.headers[k] = v; return this; }
});

test('1. sendOtp never deletes existing user accounts before OTP verification', async () => {
  const User = require('../src/models/User');
  const Otp = require('../src/models/Otp');
  const origUserFind = User.find;
  const origDeleteOne = User.deleteOne;
  const origOtpDeleteMany = Otp.deleteMany;
  const origOtpCreate = Otp.create;

  let userDeleted = false;
  User.find = async () => [{ _id: '507f1f77bcf86cd799439011', email: '9000000001@securekaro-otp.in', role: 'Supplier' }];
  User.deleteOne = async () => { userDeleted = true; return { deletedCount: 1 }; };
  Otp.deleteMany = async () => ({ deletedCount: 0 });
  Otp.create = async (doc) => doc;

  try {
    const { sendOtp } = require('../src/controllers/authController');
    const res = mockRes();
    await sendOtp({ headers: {}, body: { phone: '9000000001', role: 'Supplier' } }, res);
    assert.equal(userDeleted, false, 'Unauthenticated sendOtp must never call User.deleteOne');
  } finally {
    User.find = origUserFind;
    User.deleteOne = origDeleteOne;
    Otp.deleteMany = origOtpDeleteMany;
    Otp.create = origOtpCreate;
  }
});

test('2. verifyPayment rejects victim WRECH_ reference in paymentId even when orderId is omitted', async () => {
  const { verifyPayment } = require('../src/controllers/walletController');
  const res = mockRes();
  await verifyPayment({
    user: { _id: '507f1f77bcf86cd799439011' },
    body: { paymentId: 'WRECH_999999_1700000000', amount: 500 }
  }, res);
  assert.equal(res.statusCode, 403);
});

test('3. handleFileServe rejects JWT missing tokenVersion when user tokenVersion > 0', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;
  User.findById = () => ({
    select: async () => ({
      _id: '507f1f77bcf86cd799439011',
      role: 'Supplier',
      isAdmin: false,
      isSuspended: false,
      tokenVersion: 2
    })
  });

  try {
    const { handleFileServe } = require('../src/controllers/uploadController');
    const tokenWithoutVersion = jwt.sign(
      { id: '507f1f77bcf86cd799439011' },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );
    const res = mockRes();
    await handleFileServe({
      params: { 0: 'parcels/507f1f77bcf86cd799439011/test.jpg' },
      headers: { authorization: `Bearer ${tokenWithoutVersion}` },
      cookies: {},
      query: {}
    }, res);
    assert.equal(res.statusCode, 401);
  } finally {
    User.findById = origFindById;
  }
});

test('4. getPrintableShippingLabel blocks IPv6-mapped IPv4 SSRF (::ffff:127.0.0.1)', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const axios = require('axios');
  const origShipmentFindOne = Shipment.findOne;
  const origUserFind = User.find;
  const origAxiosGet = axios.get;

  let axiosCalled = false;
  const userId = '507f1f77bcf86cd799439011';
  User.find = () => ({
    select: () => ({ lean: async () => [{ _id: userId }] }),
    lean: async () => [{ _id: userId }]
  });
  Shipment.findOne = () => ({
    populate: async () => ({
      shipmentId: 'SPL-IPV6-SSRF',
      senderId: { _id: userId, fullName: 'Seller', phone: '9000000001' },
      receiverName: 'Buyer',
      receiverPhone: '9000000002',
      shippingLabelUrl: 'https://[::ffff:127.0.0.1]/latest/meta-data/',
      amount: 100
    })
  });
  axios.get = async () => {
    axiosCalled = true;
    throw new Error('Should have been blocked');
  };

  try {
    const { getPrintableShippingLabel } = require('../src/controllers/shipmentController');
    const res = mockRes();
    await getPrintableShippingLabel({
      user: { _id: userId, role: 'Supplier', email: 'a@test.com', isEmailVerified: true },
      params: { id: 'SPL-IPV6-SSRF' }
    }, res);
    assert.equal(axiosCalled, false);
  } finally {
    Shipment.findOne = origShipmentFindOne;
    User.find = origUserFind;
    axios.get = origAxiosGet;
  }
});

test('5. getShipments preserves >50 shipments when limit/page are omitted (no truncation regression)', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const origUserFind = User.find;
  const origCount = Shipment.countDocuments;
  const origFind = Shipment.find;

  let capturedLimit = null;
  User.find = () => ({
    select: () => ({ lean: async () => [{ _id: '507f1f77bcf86cd799439011' }] }),
    lean: async () => [{ _id: '507f1f77bcf86cd799439011' }]
  });
  Shipment.countDocuments = async () => 120;
  Shipment.find = () => ({
    select: () => ({
      sort: () => ({
        skip: () => ({
          limit: (n) => {
            capturedLimit = n;
            return { lean: async () => [] };
          }
        })
      })
    })
  });

  try {
    const { getShipments } = require('../src/controllers/shipmentController');
    const res = mockRes();
    await getShipments({
      user: { _id: '507f1f77bcf86cd799439011', email: 'a@test.com', isEmailVerified: true },
      headers: {},
      query: {}
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(capturedLimit, 1000);
  } finally {
    User.find = origUserFind;
    Shipment.countDocuments = origCount;
    Shipment.find = origFind;
  }
});
