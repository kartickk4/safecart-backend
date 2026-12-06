const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const mongoose = require('mongoose');

const User = require('../src/models/User');
const AuditLog = require('../src/models/AuditLog');
const BulkJob = require('../src/models/BulkJob');
const r2Service = require('../src/services/r2Service');
const shipmentController = require('../src/controllers/shipmentController');
const agentController = require('../src/controllers/agentController');
const adminController = require('../src/controllers/adminController');
const adminRoutes = require('../src/routes/adminRoutes');

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    pipedBody: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(hdrs) {
      Object.assign(this.headers, hdrs);
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    }
  };
  // Minimal writable-like interface for Readable.pipe(res)
  res.on = () => res;
  res.once = () => res;
  res.emit = () => false;
  res.write = (chunk) => {
    res.pipedBody = Buffer.concat([res.pipedBody || Buffer.alloc(0), Buffer.from(chunk)]);
    return true;
  };
  res.end = () => res;
  return res;
}

describe('Two-Tier KYC: COD vs Prepaid Gate & Admin Normal KYC Review', () => {
  it('blocks COD on single shipment creation when kycTier is instant and returns requiresFullKyc: true', async () => {
    const req = {
      user: {
        _id: new mongoose.Types.ObjectId(),
        phone: '9876543210',
        isPhoneVerified: true,
        kycStatus: 'verified',
        kycTier: 'instant',
        kycFullStatus: 'none'
      },
      body: {
        receiverName: 'Asha',
        receiverPhone: '9123456789',
        receiverAddress: '12 MG Road, Bengaluru',
        amount: 500,
        paymentMode: 'cod'
      }
    };
    const res = createMockRes();

    await shipmentController.createShipment(req, res);

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.requiresFullKyc, true);
    assert.equal(res.body.code, 'FULL_KYC_REQUIRED_FOR_COD');
    assert.equal(
      res.body.error,
      'COD orders require Normal (Full) KYC verification (Udyam/Trade Licence & Bank Passbook). Complete Normal KYC to unlock COD.'
    );
  });

  it('allows Prepaid on single shipment creation when kycTier is instant (passes KYC/COD gate)', async () => {
    const req = {
      user: {
        _id: new mongoose.Types.ObjectId(),
        phone: '9876543210',
        isPhoneVerified: true,
        kycStatus: 'verified',
        kycTier: 'instant',
        kycFullStatus: 'none',
        walletBalance: -10 // Triggers negative wallet check AFTER passing KYC/COD gate
      },
      body: {
        receiverName: 'Asha',
        receiverPhone: '9123456789',
        receiverAddress: '12 MG Road, Bengaluru',
        amount: 500,
        paymentMode: 'prepaid'
      }
    };
    const res = createMockRes();

    await shipmentController.createShipment(req, res);

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'NEGATIVE_WALLET_BLOCKED');
    assert.equal(res.body.requiresFullKyc, undefined);
  });

  it('allows COD on single shipment creation when kycTier is full (passes KYC/COD gate)', async () => {
    const req = {
      user: {
        _id: new mongoose.Types.ObjectId(),
        phone: '9876543210',
        isPhoneVerified: true,
        kycStatus: 'verified',
        kycTier: 'full',
        kycFullStatus: 'approved',
        walletBalance: -10 // Triggers negative wallet check AFTER passing KYC/COD gate
      },
      body: {
        receiverName: 'Asha',
        receiverPhone: '9123456789',
        receiverAddress: '12 MG Road, Bengaluru',
        amount: 500,
        paymentMode: 'cod'
      }
    };
    const res = createMockRes();

    await shipmentController.createShipment(req, res);

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'NEGATIVE_WALLET_BLOCKED');
    assert.equal(res.body.requiresFullKyc, undefined);
  });

  it('blocks COD rows in bulk shipment creation (confirmBulkBooking) unless kycTier is full', async () => {
    const origFindOne = BulkJob.findOne;
    const userId = new mongoose.Types.ObjectId();

    BulkJob.findOne = async () => ({
      jobId: 'bulk-job-1',
      userId,
      status: 'awaiting_confirmation',
      totalRows: 1,
      validRows: 1,
      parsedRows: [{ isValid: true, paymentMode: 'cod' }],
      save: async () => {}
    });

    try {
      const req = {
        user: {
          _id: userId,
          phone: '9876543210',
          isPhoneVerified: true,
          kycStatus: 'verified',
          kycTier: 'instant',
          kycFullStatus: 'pending_review'
        },
        body: { jobId: 'bulk-job-1', bookOnlyValid: true }
      };
      const res = createMockRes();

      await agentController.confirmBulkBooking(req, res);

      assert.equal(res.statusCode, 403);
      assert.equal(res.body.requiresFullKyc, true);
      assert.equal(res.body.code, 'FULL_KYC_REQUIRED_FOR_COD');
    } finally {
      BulkJob.findOne = origFindOne;
    }
  });

  it('mounts admin KYC routes behind protect + admin middleware', () => {
    const routePaths = adminRoutes.stack
      .filter((layer) => layer.route)
      .map((layer) => ({
        path: layer.route.path,
        methods: Object.keys(layer.route.methods)
      }));

    assert.ok(routePaths.some((r) => r.path === '/kyc/pending' && r.methods.includes('get')));
    assert.ok(routePaths.some((r) => r.path === '/kyc/doc/:userId/:docField' && r.methods.includes('get')));
    assert.ok(routePaths.some((r) => r.path === '/kyc/:userId/review' && r.methods.includes('post')));
  });

  it('getPendingFullKyc returns masked phone and R2 doc keys for pending_review users', async () => {
    const origFind = User.find;
    const userId = new mongoose.Types.ObjectId();
    User.find = () => ({
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => [
              {
                _id: userId,
                fullName: 'Rohan Mehta',
                email: 'rohan@example.com',
                phone: '9876543210',
                kycStatus: 'verified',
                kycTier: 'instant',
                kycFullStatus: 'pending_review',
                kycFullSubmittedAt: new Date('2026-12-06T00:00:00Z'),
                kycVerifiedName: 'ROHAN MEHTA',
                kycPanMasked: 'AB****89Z',
                kycAadhaarLast4: '4321',
                kycQrSignatureVerified: true,
                kycFullDocs: {
                  panDocKey: 'kyc-review-docs/u1/pan.jpg',
                  businessDocKey: 'kyc-review-docs/u1/udyam.jpg',
                  businessDocType: 'udyam',
                  bankDocKey: 'kyc-review-docs/u1/bank.jpg'
                }
              }
            ]
          })
        })
      })
    });

    try {
      const req = { user: { _id: new mongoose.Types.ObjectId(), email: 'admin@securekaro.in', adminRole: 'operations_admin' } };
      const res = createMockRes();
      await adminController.getPendingFullKyc(req, res);

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.count, 1);
      assert.equal(res.body.pendingReviews[0].phoneMasked, '******3210');
      assert.equal(res.body.pendingReviews[0].phone, undefined);
      assert.equal(res.body.pendingReviews[0].kycFullDocs.panDocKey, 'kyc-review-docs/u1/pan.jpg');
    } finally {
      User.find = origFind;
    }
  });

  it('getFullKycDocument validates docField and streams private R2 image with security headers', async () => {
    const origFindById = User.findById;
    const origGetObject = r2Service.getObjectFromR2;
    const userId = new mongoose.Types.ObjectId();

    User.findById = () => ({
      select: () => ({
        lean: async () => ({
          _id: userId,
          kycFullStatus: 'pending_review',
          kycFullDocs: {
            panDocKey: 'kyc-review-docs/u1/pan.jpg'
          }
        })
      })
    });
    r2Service.getObjectFromR2 = async (key) => {
      assert.equal(key, 'kyc-review-docs/u1/pan.jpg');
      return {
        ContentType: 'image/jpeg',
        ContentLength: 4,
        ETag: '"abc"',
        Body: Readable.from([Buffer.from('test')])
      };
    };

    try {
      // Invalid docField -> 400
      const badReq = { params: { userId: userId.toString(), docField: 'aadhaarPhoto' }, user: { _id: new mongoose.Types.ObjectId(), adminRole: 'operations_admin' } };
      const badRes = createMockRes();
      await adminController.getFullKycDocument(badReq, badRes);
      assert.equal(badRes.statusCode, 400);

      // Valid docField -> streams image with no-store & nosniff headers
      const req = { params: { userId: userId.toString(), docField: 'panDocKey' }, user: { _id: new mongoose.Types.ObjectId(), adminRole: 'operations_admin' } };
      const res = createMockRes();
      await adminController.getFullKycDocument(req, res);

      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['Content-Type'], 'image/jpeg');
      assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
      assert.equal(res.headers['X-Frame-Options'], 'DENY');
      assert.match(res.headers['Cache-Control'], /no-store/);
    } finally {
      User.findById = origFindById;
      r2Service.getObjectFromR2 = origGetObject;
    }
  });

  it('reviewFullKyc approve sets kycTier=full, logs AuditLog, and deletes all 3 R2 review files', async () => {
    const origFindById = User.findById;
    const origDeleteFromR2 = r2Service.deleteFromR2;
    const origAuditCreate = AuditLog.create;

    const userId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();
    const deletedKeys = [];
    const auditEntries = [];

    const mockUser = {
      _id: userId,
      kycStatus: 'verified',
      kycTier: 'instant',
      kycFullStatus: 'pending_review',
      kycFullDocs: {
        panDocKey: 'kyc-review-docs/u1/pan.jpg',
        businessDocKey: 'kyc-review-docs/u1/udyam.jpg',
        businessDocType: 'udyam',
        bankDocKey: 'kyc-review-docs/u1/bank.jpg'
      },
      save: async () => mockUser
    };

    User.findById = async () => mockUser;
    r2Service.deleteFromR2 = async (key) => {
      deletedKeys.push(key);
    };
    AuditLog.create = async (entry) => {
      auditEntries.push(entry);
      return entry;
    };

    try {
      const req = {
        params: { userId: userId.toString() },
        body: { decision: 'approve' },
        user: { _id: adminId, email: 'admin@securekaro.in', adminRole: 'operations_admin' },
        headers: {},
        socket: { remoteAddress: '127.0.0.1' }
      };
      const res = createMockRes();

      await adminController.reviewFullKyc(req, res);

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(mockUser.kycTier, 'full');
      assert.equal(mockUser.kycFullStatus, 'approved');
      assert.ok(mockUser.kycFullReviewedAt instanceof Date);
      assert.equal(String(mockUser.kycFullReviewedBy), String(adminId));
      assert.equal(mockUser.kycFullDocs.panDocKey, '');
      assert.equal(mockUser.kycFullDocs.businessDocKey, '');
      assert.equal(mockUser.kycFullDocs.bankDocKey, '');
      assert.deepEqual(deletedKeys, [
        'kyc-review-docs/u1/pan.jpg',
        'kyc-review-docs/u1/udyam.jpg',
        'kyc-review-docs/u1/bank.jpg'
      ]);
      assert.equal(auditEntries.length, 1);
      assert.equal(auditEntries[0].action, 'APPROVE_FULL_KYC');
      assert.equal(auditEntries[0].details.r2KeysDeleted, 3);
    } finally {
      User.findById = origFindById;
      r2Service.deleteFromR2 = origDeleteFromR2;
      AuditLog.create = origAuditCreate;
    }
  });

  it('reviewFullKyc reject requires reason, keeps kycTier=instant, logs AuditLog, and deletes R2 review files', async () => {
    const origFindById = User.findById;
    const origDeleteFromR2 = r2Service.deleteFromR2;
    const origAuditCreate = AuditLog.create;

    const userId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();
    const deletedKeys = [];
    const auditEntries = [];

    const mockUser = {
      _id: userId,
      kycStatus: 'verified',
      kycTier: 'instant',
      kycFullStatus: 'pending_review',
      kycFullDocs: {
        panDocKey: 'kyc-review-docs/u2/pan.jpg',
        businessDocKey: 'kyc-review-docs/u2/trade.jpg',
        businessDocType: 'trade_licence',
        bankDocKey: 'kyc-review-docs/u2/bank.jpg'
      },
      save: async () => mockUser
    };

    User.findById = async () => mockUser;
    r2Service.deleteFromR2 = async (key) => {
      deletedKeys.push(key);
    };
    AuditLog.create = async (entry) => {
      auditEntries.push(entry);
      return entry;
    };

    try {
      // Missing reason -> 400
      const badRes = createMockRes();
      await adminController.reviewFullKyc(
        {
          params: { userId: userId.toString() },
          body: { decision: 'reject', reason: '   ' },
          user: { _id: adminId, email: 'admin@securekaro.in', adminRole: 'operations_admin' },
          headers: {}
        },
        badRes
      );
      assert.equal(badRes.statusCode, 400);

      // Valid reject with reason -> 200 + R2 cleanup
      const res = createMockRes();
      await adminController.reviewFullKyc(
        {
          params: { userId: userId.toString() },
          body: { decision: 'reject', reason: 'Photocopy of Udyam certificate is blurry' },
          user: { _id: adminId, email: 'admin@securekaro.in', adminRole: 'operations_admin' },
          headers: {},
          socket: { remoteAddress: '127.0.0.1' }
        },
        res
      );

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(mockUser.kycTier, 'instant');
      assert.equal(mockUser.kycFullStatus, 'rejected');
      assert.equal(mockUser.kycFullReviewReason, 'Photocopy of Udyam certificate is blurry');
      assert.equal(mockUser.kycFullDocs.panDocKey, '');
      assert.equal(deletedKeys.length, 3);
      assert.equal(auditEntries.length, 1);
      assert.equal(auditEntries[0].action, 'REJECT_FULL_KYC');
    } finally {
      User.findById = origFindById;
      r2Service.deleteFromR2 = origDeleteFromR2;
      AuditLog.create = origAuditCreate;
    }
  });
});
