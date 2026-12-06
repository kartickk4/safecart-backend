const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Shipment = require('../src/models/Shipment');
const User = require('../src/models/User');
const Claim = require('../src/models/Claim');
const Notification = require('../src/models/Notification');
const escrow = require('../src/services/escrow');
const adminController = require('../src/controllers/adminController');
const claimController = require('../src/controllers/claimController');

function createMockRes() {
  return {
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
}

describe('Security Audit Fixes Verification', () => {
  it('blocks unauthorized caller in escrow.releaseEscrow even when shipment.receiverId is null', async () => {
    const senderId = new mongoose.Types.ObjectId();
    const attackerId = new mongoose.Types.ObjectId();
    const origFindOne = Shipment.findOne;
    const origUserFindById = User.findById;

    Shipment.findOne = async () => ({
      shipmentId: 'SHP-NULL-RCV',
      senderId,
      receiverId: null,
      receiverPhone: '9876543210',
      escrowStage: 4,
      status: 'Delivered'
    });
    User.findById = () => ({
      select: () => ({
        lean: async () => ({ _id: attackerId, phone: '9111111111', role: 'Buyer', isAdmin: false })
      })
    });

    try {
      await assert.rejects(
        () => escrow.releaseEscrow('SHP-NULL-RCV', attackerId),
        /Unauthorized/i
      );
    } finally {
      Shipment.findOne = origFindOne;
      User.findById = origUserFindById;
    }
  });

  it('does NOT credit sender.walletBalance when releasing a prepaid aggregator shipment without gateway payment', async () => {
    const senderId = new mongoose.Types.ObjectId();
    const origFindOne = Shipment.findOne;
    const origFindOneAndUpdate = Shipment.findOneAndUpdate;
    const origFind = Shipment.find;
    const origUserFindById = User.findById;
    const origUserFindOneAndUpdate = User.findOneAndUpdate;
    const origNotifSave = Notification.prototype.save;

    let walletCredited = false;
    const mockShipment = {
      _id: new mongoose.Types.ObjectId(),
      shipmentId: 'SHP-PREPAID-AGG',
      senderId,
      receiverId: null,
      receiverPhone: '9876543210',
      amount: 5000,
      paymentMode: 'prepaid',
      courierChargeDeductedFrom: 'seller_wallet',
      youpiPaymentId: '',
      escrowStage: 4,
      status: 'Delivered',
      createdAt: new Date()
    };

    Shipment.findOne = async () => mockShipment;
    Shipment.find = () => ({
      select: () => ({
        sort: () => ({ lean: async () => [] })
      })
    });
    Shipment.findOneAndUpdate = async (_q, update) => ({ ...mockShipment, ...(update.$set || {}) });
    User.findById = async () => ({ _id: senderId, walletBalance: 200, phone: '9999999999' });
    User.findOneAndUpdate = async () => {
      walletCredited = true;
      return { _id: senderId, walletBalance: 5200 };
    };
    Notification.prototype.save = async function () {
      return this;
    };

    try {
      await escrow.releaseEscrow('SHP-PREPAID-AGG', senderId);
      assert.equal(walletCredited, false);
    } finally {
      Shipment.findOne = origFindOne;
      Shipment.findOneAndUpdate = origFindOneAndUpdate;
      Shipment.find = origFind;
      User.findById = origUserFindById;
      User.findOneAndUpdate = origUserFindOneAndUpdate;
      Notification.prototype.save = origNotifSave;
    }
  });

  it('enforces operations_admin/super_admin RBAC on Full KYC review & document endpoints', async () => {
    const adminId = new mongoose.Types.ObjectId();
    const res = createMockRes();
    await adminController.getPendingFullKyc(
      { user: { _id: adminId, role: 'Admin', adminRole: 'finance_admin' } },
      res
    );
    assert.equal(res.statusCode, 403);

    const res2 = createMockRes();
    await adminController.getFullKycDocument(
      { user: { _id: adminId, role: 'Admin', adminRole: 'support_admin' }, params: { userId: adminId.toString(), docField: 'panDocKey' } },
      res2
    );
    assert.equal(res2.statusCode, 403);
  });

  it('strips data:image/svg+xml from Claim evidenceUrls while keeping PNG/JPEG base64', async () => {
    const senderId = new mongoose.Types.ObjectId();
    const origShipFindOne = Shipment.findOne;
    const origClaimFindOne = Claim.findOne;
    const origClaimSave = Claim.prototype.save;
    const origNotifSave = Notification.prototype.save;

    let savedEvidence = null;
    Shipment.findOne = async () => ({
      _id: new mongoose.Types.ObjectId(),
      shipmentId: 'SHP-CLM-SVG',
      senderId,
      status: 'In Transit',
      escrowStage: 3,
      async save() { return this; }
    });
    Claim.findOne = async () => null;
    Claim.prototype.save = async function () {
      savedEvidence = this.evidenceUrls;
      return this;
    };
    Notification.prototype.save = async function () { return this; };

    try {
      const res = createMockRes();
      await claimController.fileClaim(
        {
          user: { _id: senderId, role: 'Supplier' },
          body: {
            shipmentId: 'SHP-CLM-SVG',
            reason: 'Damaged items',
            evidenceUrls: [
              'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zY3JpcHQ+',
              'data:image/png;base64,iVBORw0KGgo='
            ]
          }
        },
        res
      );
      assert.equal(res.statusCode, 201);
      assert.deepEqual(savedEvidence, ['data:image/png;base64,iVBORw0KGgo=']);
    } finally {
      Shipment.findOne = origShipFindOne;
      Claim.findOne = origClaimFindOne;
      Claim.prototype.save = origClaimSave;
      Notification.prototype.save = origNotifSave;
    }
  });
});
