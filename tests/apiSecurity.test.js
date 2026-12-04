const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

process.env.JWT_SECRET = 'synthetic_api_test_secret_key_32chars';

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
  setHeader(k, v) { this.headers[k] = v; return this; }
});

test('1. Sanitization middleware rejects deeply nested payloads (>10 levels) with 400', async () => {
  const { sanitizeInput } = require('../src/middleware/sanitize');
  let deep = { $gt: '' };
  for (let i = 0; i < 12; i++) {
    deep = { nested: deep };
  }
  const req = { method: 'POST', path: '/api/v1/test', body: deep, query: {}, params: {} };
  const res = mockRes();
  let nextCalled = false;
  sanitizeInput(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 400);
});

test('2. Malformed input returns 400 (not 500) on fileClaim, withdrawWallet, createRechargeOrder, and getCarrierRatesHandler', async () => {
  const { fileClaim } = require('../src/controllers/claimController');
  const { withdrawWallet, createRechargeOrder } = require('../src/controllers/walletController');
  const { getCarrierRatesHandler } = require('../src/controllers/agentController');

  const user = { _id: '507f1f77bcf86cd799439011', role: 'Supplier' };

  const resClaim = mockRes();
  await fileClaim({ user, body: { shipmentId: { $ne: '' }, reason: 'Damaged' } }, resClaim);
  assert.equal(resClaim.statusCode, 400);

  const resWithdraw = mockRes();
  await withdrawWallet({ user, headers: {}, body: { amount: '100abc', upiId: { bad: true } } }, resWithdraw);
  assert.equal(resWithdraw.statusCode, 400);

  const resRecharge = mockRes();
  await createRechargeOrder({ user, body: { amount: 100, paymentMethod: { bad: true } } }, resRecharge);
  assert.equal(resRecharge.statusCode, 400);

  const resRates = mockRes();
  await getCarrierRatesHandler({ body: { fromPincode: 'bad', toPincode: '110001', weightKg: -5 } }, resRates);
  assert.equal(resRates.statusCode, 400);
});

test('3. Resource exhaustion: getShipments caps limit to <= 100 even on oversized or invalid limit', async () => {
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
  Shipment.countDocuments = async () => 0;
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
      query: { limit: '999999', page: '1' }
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(capturedLimit, 100);
  } finally {
    User.find = origUserFind;
    Shipment.countDocuments = origCount;
    Shipment.find = origFind;
  }
});

test('4. Sensitive error exposure: errorHandler hides internal message & stack in production', async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const { errorHandler } = require('../src/middleware/error');
    const res = mockRes();
    const err = new Error('ECONNREFUSED mongodb://internal-secret-host:27017');
    errorHandler(err, { id: 'req-1', method: 'GET', path: '/api/v1/test' }, res, () => {});
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, 'An internal error occurred.');
    assert.equal(res.body.stack, undefined);
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

test('5. Unauthenticated carrier webhook is rejected (401) and duplicate billing debit is idempotent', async () => {
  const prevSecret = process.env.CARRIER_WEBHOOK_SECRET;
  process.env.CARRIER_WEBHOOK_SECRET = 'test_webhook_secret_123';
  const Shipment = require('../src/models/Shipment');
  const WalletTransaction = require('../src/models/WalletTransaction');
  const User = require('../src/models/User');
  const CarrierJourney = require('../src/models/CarrierJourney');

  const origShipmentFindOne = Shipment.findOne;
  const origTxFindOne = WalletTransaction.findOne;
  const origUserUpdate = User.findOneAndUpdate;
  const origJourneyFindOne = CarrierJourney.findOne;

  let walletDebited = false;
  CarrierJourney.findOne = async () => ({ milestones: [], async save() { return this; } });
  Shipment.findOne = async () => ({
    _id: '607f1f77bcf86cd799439010',
    shipmentId: 'SPL-WH-1',
    awbCode: 'AWB123',
    senderId: '507f1f77bcf86cd799439011',
    status: 'In Transit',
    escrowStage: 4,
    async save() { return this; }
  });
  WalletTransaction.findOne = async () => ({ _id: 'existing_tx', status: 'success' });
  User.findOneAndUpdate = async () => { walletDebited = true; return null; };

  try {
    const { handleWebhook } = require('../src/controllers/trackingController');

    // Missing secret -> 401
    const resUnauth = mockRes();
    await handleWebhook({ headers: {}, params: {}, body: { awb: 'AWB123' } }, resUnauth);
    assert.equal(resUnauth.statusCode, 401);

    // Valid secret + duplicate transaction_id -> idempotent, no wallet debit
    const resDup = mockRes();
    await handleWebhook({
      headers: { 'x-webhook-secret': 'test_webhook_secret_123' },
      params: {},
      body: { awb: 'AWB123', status: 'In Transit', differential_amount: 150, transaction_id: 'TX_DUP_1' }
    }, resDup);
    assert.equal(resDup.statusCode, 200);
    assert.equal(walletDebited, false);
  } finally {
    process.env.CARRIER_WEBHOOK_SECRET = prevSecret;
    Shipment.findOne = origShipmentFindOne;
    WalletTransaction.findOne = origTxFindOne;
    User.findOneAndUpdate = origUserUpdate;
    CarrierJourney.findOne = origJourneyFindOne;
  }
});

test('6. Unauthenticated requests to protected APIs & rate limiters (429) work over HTTP', async () => {
  const { protect } = require('../src/middleware/auth');
  const trackingRoutes = require('../src/routes/trackingRoutes');

  const app = express();
  app.use(express.json());
  app.get('/api/v1/protected-check', protect, (req, res) => res.json({ ok: true }));
  app.use('/api/v1/tracking', trackingRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthorized request -> 401
    const unauthResp = await fetch(`${baseUrl}/api/v1/protected-check`);
    assert.equal(unauthResp.status, 401);

    // 2. Excessive requests on tracking public endpoint -> triggers 429 after 30 requests
    let got429 = false;
    for (let i = 0; i < 35; i++) {
      const r = await fetch(`${baseUrl}/api/v1/tracking/public`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'publicTrackingLimiter should return 429 on excessive requests');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('7. getShipments ?view=dashboard uses lightweight projection, skips countDocuments when < limit, and preserves receiver redaction', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const origUserFind = User.find;
  const origCount = Shipment.countDocuments;
  const origFind = Shipment.find;

  let capturedSelect = null;
  let countCalled = 0;
  User.find = () => ({
    select: () => ({ lean: async () => [{ _id: '507f1f77bcf86cd799439022' }] }),
    lean: async () => [{ _id: '507f1f77bcf86cd799439022' }]
  });
  Shipment.countDocuments = async () => {
    countCalled += 1;
    return 1;
  };
  Shipment.find = () => ({
    select: (fields) => {
      capturedSelect = fields;
      return {
        sort: () => ({
          skip: () => ({
            limit: () => ({
              lean: async () => ([{
                _id: 'ship1',
                shipmentId: 'SPL-1001-A',
                senderId: '507f1f77bcf86cd799439011',
                receiverId: '507f1f77bcf86cd799439022',
                status: 'In Transit',
                amount: 1200,
                deliveryOtp: '1234',
                netSellerPayout: 1100
              }])
            })
          })
        })
      };
    }
  });

  try {
    const { getShipments } = require('../src/controllers/shipmentController');
    const res = mockRes();
    await getShipments({
      user: { _id: '507f1f77bcf86cd799439022', email: 'buyer@test.com', isEmailVerified: true, role: 'Buyer' },
      headers: {},
      query: { view: 'dashboard', role: 'receiver' }
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(countCalled, 0, 'countDocuments should be skipped when page 1 returns fewer docs than limit');
    assert.equal(typeof capturedSelect, 'string');
    assert.equal(capturedSelect.includes('shipmentId'), true);
    assert.equal(capturedSelect.includes('shippingLabelPdfBase64'), false);
    assert.equal(Array.isArray(res.body), true);
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].deliveryOtp, undefined, 'receiver redaction must still strip deliveryOtp');
    assert.equal(res.body[0].netSellerPayout, undefined, 'receiver redaction must still strip netSellerPayout');
  } finally {
    User.find = origUserFind;
    Shipment.countDocuments = origCount;
    Shipment.find = origFind;
  }
});
