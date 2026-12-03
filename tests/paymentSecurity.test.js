const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'synthetic_pay_test_secret_32chars';

const mockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; }
});

test('1. walletController.verifyPayment blocks cross-user WRECH_ orders and Shipment-to-Wallet replay', async () => {
  const Shipment = require('../src/models/Shipment');
  const origShipmentFindOne = Shipment.findOne;

  try {
    const { verifyPayment } = require('../src/controllers/walletController');

    // Cross-user WRECH_ orderId (last 6 chars do not match caller)
    const resCross = mockRes();
    await verifyPayment({
      user: { _id: '507f1f77bcf86cd799439011' },
      body: { orderId: 'WRECH_999999_1700000000', paymentId: 'PAY_1', amount: 500 }
    }, resCross);
    assert.equal(resCross.statusCode, 403);

    // Shipment transaction replay (MT_... belonging to a Shipment)
    Shipment.findOne = () => ({ select: () => ({ lean: async () => ({ _id: 'ship_1' }) }) });
    const resReplay = mockRes();
    await verifyPayment({
      user: { _id: '507f1f77bcf86cd799439011' },
      body: { orderId: 'MT_SPL1_123', paymentId: 'MT_SPL1_123', amount: 500 }
    }, resReplay);
    assert.equal(resReplay.statusCode, 409);
  } finally {
    Shipment.findOne = origShipmentFindOne;
  }
});

test('2. profileController.upgradeProPlan enforces atomic isPro!=$ne:true & walletBalance>=$gte', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;
  const origFindOneAndUpdate = User.findOneAndUpdate;

  let capturedFilter = null;
  User.findById = async () => ({
    _id: '507f1f77bcf86cd799439011',
    isPro: false,
    referralCredits: 40,
    walletBalance: 500
  });
  User.findOneAndUpdate = async (filter) => {
    capturedFilter = filter;
    return null; // Simulate concurrent upgrade already completed
  };

  try {
    const { upgradeProPlan } = require('../src/controllers/profileController');
    const res = mockRes();
    await upgradeProPlan({ user: { _id: '507f1f77bcf86cd799439011' } }, res);
    assert.equal(res.statusCode, 402);
    assert.deepEqual(capturedFilter.isPro, { $ne: true });
    assert.deepEqual(capturedFilter.walletBalance, { $gte: 159 });
  } finally {
    User.findById = origFindById;
    User.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test('3. paymentWebhookHandler rejects missing transactionId and amount=0 bypass attempts', async () => {
  const Shipment = require('../src/models/Shipment');
  const phonepeService = require('../src/services/phonepeService');
  const origVerify = phonepeService.verifyPhonePeWebhookSignature;
  const origShipmentFindOne = Shipment.findOne;

  phonepeService.verifyPhonePeWebhookSignature = () => true;
  Shipment.findOne = async () => ({
    shipmentId: 'SPL-WH-AMT',
    amount: 500,
    receiverPaymentDone: false
  });

  try {
    const { paymentWebhookHandler } = require('../src/controllers/shipmentController');

    // Missing transactionId -> 400
    const payloadMissingTx = Buffer.from(JSON.stringify({
      success: true,
      code: 'PAYMENT_SUCCESS',
      data: { merchantTransactionId: 'MT_SPL_1', amount: 50000 }
    })).toString('base64');
    const resMissingTx = mockRes();
    await paymentWebhookHandler({
      headers: { 'x-verify': 'sig###1' },
      body: { response: payloadMissingTx }
    }, resMissingTx);
    assert.equal(resMissingTx.statusCode, 400);

    // amount: 0 bypass -> 400
    const payloadZeroAmt = Buffer.from(JSON.stringify({
      success: true,
      code: 'PAYMENT_SUCCESS',
      data: { transactionId: 'PP_ZERO_1', merchantTransactionId: 'MT_SPL_1', amount: 0 }
    })).toString('base64');
    const resZeroAmt = mockRes();
    await paymentWebhookHandler({
      headers: { 'x-verify': 'sig###1' },
      body: { response: payloadZeroAmt }
    }, resZeroAmt);
    assert.equal(resZeroAmt.statusCode, 400);
  } finally {
    phonepeService.verifyPhonePeWebhookSignature = origVerify;
    Shipment.findOne = origShipmentFindOne;
  }
});

test('4. escrow.respondToDiscount blocks unfunded/COD orders and non-Return Requested states', async () => {
  const Shipment = require('../src/models/Shipment');
  const origFindOne = Shipment.findOne;

  try {
    const { respondToDiscount } = require('../src/services/escrow');

    // Wrong status
    Shipment.findOne = async () => ({
      shipmentId: 'SPL-DISC-1',
      status: 'Cancelled',
      discountOfferedAmount: 50
    });
    await assert.rejects(
      () => respondToDiscount('SPL-DISC-1', null, true, false),
      /Cannot respond to discount offer/
    );

    // Unfunded / COD order
    Shipment.findOne = async () => ({
      shipmentId: 'SPL-DISC-2',
      status: 'Return Requested',
      paymentMode: 'cod',
      receiverPaymentDone: false,
      discountOfferedAmount: 50,
      amount: 500
    });
    await assert.rejects(
      () => respondToDiscount('SPL-DISC-2', null, true, false),
      /without funded online escrow/
    );
  } finally {
    Shipment.findOne = origFindOne;
  }
});

test('5. escrow.refundUndeliveredEscrow rejects concurrent duplicate RTO calls via atomic findOneAndUpdate', async () => {
  const Shipment = require('../src/models/Shipment');
  const origFindOne = Shipment.findOne;
  const origFindOneAndUpdate = Shipment.findOneAndUpdate;

  Shipment.findOne = async () => ({
    _id: '607f1f77bcf86cd799439055',
    shipmentId: 'SPL-RTO-DUP',
    status: 'In Transit',
    amount: 500,
    deliveryCharge: 60
  });
  Shipment.findOneAndUpdate = async () => null; // Simulate concurrent loser

  try {
    const { refundUndeliveredEscrow } = require('../src/services/escrow');
    await assert.rejects(
      () => refundUndeliveredEscrow('SPL-RTO-DUP', 'RTO', null),
      /already been processed/
    );
  } finally {
    Shipment.findOne = origFindOne;
    Shipment.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test('6. adminController enforces finance/operations adminRole and validates adjustment type/bounds', async () => {
  const {
    adjustWalletBalance,
    adjustUserBalances,
    processWithdrawal,
    forceReleaseEscrow,
    forceRefundEscrow,
    resolveDispute,
    updateSystemConfig
  } = require('../src/controllers/adminController');

  const supportAdmin = { _id: '507f1f77bcf86cd799439088', role: 'Admin', isAdmin: true, adminRole: 'support_admin' };
  const financeAdmin = { _id: '507f1f77bcf86cd799439099', role: 'Admin', isAdmin: true, adminRole: 'finance_admin' };

  for (const [fn, req] of [
    [adjustWalletBalance, { user: supportAdmin, body: { userId: '1', type: 'credit', amount: 100 } }],
    [adjustUserBalances, { user: supportAdmin, params: { id: '1' }, body: { amount: 100 } }],
    [processWithdrawal, { user: supportAdmin, params: { id: '1' }, body: { action: 'approve' } }],
    [forceReleaseEscrow, { user: supportAdmin, params: { id: '1' }, body: {} }],
    [forceRefundEscrow, { user: supportAdmin, params: { id: '1' }, body: {} }],
    [resolveDispute, { user: supportAdmin, params: { id: '1' }, body: { decision: 'seller' } }],
    [updateSystemConfig, { user: supportAdmin, body: { gatewayFeeRate: 1 } }]
  ]) {
    const res = mockRes();
    await fn(req, res);
    assert.equal(res.statusCode, 403);
  }

  // Invalid type & Infinity rejected with 400
  const resBadType = mockRes();
  await adjustWalletBalance({ user: financeAdmin, body: { userId: '1', type: 'hack', amount: 100 } }, resBadType);
  assert.equal(resBadType.statusCode, 400);

  const resInf = mockRes();
  await adjustWalletBalance({ user: financeAdmin, body: { userId: '1', type: 'credit', amount: Infinity } }, resInf);
  assert.equal(resInf.statusCode, 400);
});

test('7. AuditLog model blocks update and delete operations', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.resolve(__dirname, '../src/models/AuditLog.js'), 'utf8');
  assert.ok(src.includes('blockAuditMutation'));
  assert.ok(src.includes("'updateOne'"));
  assert.ok(src.includes("'deleteOne'"));
  assert.ok(src.includes("'findOneAndDelete'"));
});
