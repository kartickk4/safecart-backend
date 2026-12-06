const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const SupportTicket = require('../src/models/SupportTicket');
const Claim = require('../src/models/Claim');
const Shipment = require('../src/models/Shipment');
const Notification = require('../src/models/Notification');
const AuditLog = require('../src/models/AuditLog');
const supportController = require('../src/controllers/supportController');
const claimController = require('../src/controllers/claimController');
const adminController = require('../src/controllers/adminController');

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

describe('Support Tickets & My Claims Controllers', () => {
  it('rejects invalid category, short subject, or short message in createTicket', async () => {
    const userId = new mongoose.Types.ObjectId();

    const resCat = createMockRes();
    await supportController.createTicket(
      { user: { _id: userId }, body: { category: 'Fake', subject: 'Hello', message: 'Long enough message' } },
      resCat
    );
    assert.equal(resCat.statusCode, 400);

    const resSubj = createMockRes();
    await supportController.createTicket(
      { user: { _id: userId }, body: { category: 'Other Inquiries', subject: 'Hi', message: 'Long enough message' } },
      resSubj
    );
    assert.equal(resSubj.statusCode, 400);

    const resMsg = createMockRes();
    await supportController.createTicket(
      { user: { _id: userId }, body: { category: 'Other Inquiries', subject: 'Valid Subject', message: 'Too short' } },
      resMsg
    );
    assert.equal(resMsg.statusCode, 400);
  });

  it('creates a persisted SupportTicket and sends a notification', async () => {
    const userId = new mongoose.Types.ObjectId();
    const origCreate = SupportTicket.create;
    const origNotifSave = Notification.prototype.save;
    let savedDoc = null;
    let notifSent = false;

    SupportTicket.create = async (doc) => {
      savedDoc = { ...doc, _id: new mongoose.Types.ObjectId(), createdAt: new Date() };
      return savedDoc;
    };
    Notification.prototype.save = async function () {
      notifSent = true;
      return this;
    };

    try {
      const res = createMockRes();
      await supportController.createTicket(
        {
          user: { _id: userId },
          body: {
            category: 'Payouts & Disbursal',
            priority: 'High',
            subject: 'Payout pending for 3 days',
            message: 'My seller wallet withdrawal WDR-123 has been pending since Monday.'
          }
        },
        res
      );

      assert.equal(res.statusCode, 201);
      assert.equal(res.body.success, true);
      assert.match(res.body.ticket.ticketId, /^TKT-\d{4}-\d{4}[A-F0-9]{4}$/);
      assert.equal(savedDoc.priority, 'High');
      assert.equal(savedDoc.status, 'Open');
      assert.equal(notifSent, true);
    } finally {
      SupportTicket.create = origCreate;
      Notification.prototype.save = origNotifSave;
    }
  });

  it('returns user tickets from getMyTickets', async () => {
    const userId = new mongoose.Types.ObjectId();
    const origFind = SupportTicket.find;
    SupportTicket.find = () => ({
      sort: () => ({
        limit: () => ({
          lean: async () => [{ ticketId: 'TKT-2026-1234ABCD', subject: 'Test', status: 'Open' }]
        })
      })
    });

    try {
      const res = createMockRes();
      await supportController.getMyTickets({ user: { _id: userId } }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.tickets.length, 1);
      assert.equal(res.body.tickets[0].ticketId, 'TKT-2026-1234ABCD');
    } finally {
      SupportTicket.find = origFind;
    }
  });

  it('returns enriched user claims from getMyClaims', async () => {
    const userId = new mongoose.Types.ObjectId();
    const origClaimFind = Claim.find;
    const origShipmentFind = Shipment.find;

    Claim.find = () => ({
      sort: () => ({
        limit: () => ({
          lean: async () => [
            { claimId: 'CLM-1001-A', shipmentId: 'SHP-999', reason: 'Damaged items', status: 'Under Review' }
          ]
        })
      })
    });
    Shipment.find = () => ({
      select: () => ({
        lean: async () => [{ shipmentId: 'SHP-999', amount: 1450, status: 'Locked' }]
      })
    });

    try {
      const res = createMockRes();
      await claimController.getMyClaims({ user: { _id: userId } }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.claims.length, 1);
      assert.equal(res.body.claims[0].amount, 1450);
      assert.equal(res.body.claims[0].shipmentStatus, 'Locked');
    } finally {
      Claim.find = origClaimFind;
      Shipment.find = origShipmentFind;
    }
  });

  it('enforces admin sub-role RBAC and updates support ticket with reply', async () => {
    const adminId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();

    const deniedRes = createMockRes();
    await adminController.getSupportTickets(
      { user: { _id: adminId, role: 'Admin', adminRole: 'finance_admin' }, query: {} },
      deniedRes
    );
    assert.equal(deniedRes.statusCode, 403);

    const origFindById = SupportTicket.findById;
    const origAuditCreate = AuditLog.create;
    const origNotifSave = Notification.prototype.save;
    let saved = false;

    SupportTicket.findById = async () => ({
      _id: new mongoose.Types.ObjectId(),
      ticketId: 'TKT-2026-5555ABCD',
      userId,
      subject: 'KYC check',
      status: 'Open',
      async save() {
        saved = true;
        return this;
      }
    });
    AuditLog.create = async () => ({});
    Notification.prototype.save = async function () {
      return this;
    };

    try {
      const res = createMockRes();
      await adminController.updateSupportTicket(
        {
          user: { _id: adminId, role: 'Admin', adminRole: 'support_admin', email: 'ops@securekaro.in' },
          headers: {},
          params: { id: new mongoose.Types.ObjectId().toString() },
          body: { status: 'Resolved', adminReply: 'Your payout has been processed.' }
        },
        res
      );
      assert.equal(res.statusCode, 200);
      assert.equal(saved, true);
      assert.equal(res.body.ticket.status, 'Resolved');
      assert.equal(res.body.ticket.adminReply, 'Your payout has been processed.');
    } finally {
      SupportTicket.findById = origFindById;
      AuditLog.create = origAuditCreate;
      Notification.prototype.save = origNotifSave;
    }
  });

  it('returns enabled=false when CHATWOOT_IDENTITY_HMAC_SECRET is unset and valid HMAC-SHA256 when set', async () => {
    const crypto = require('crypto');
    const userId = new mongoose.Types.ObjectId();
    const prevSecret = process.env.CHATWOOT_IDENTITY_HMAC_SECRET;

    try {
      delete process.env.CHATWOOT_IDENTITY_HMAC_SECRET;
      const disabledRes = createMockRes();
      await supportController.getChatwootIdentity({ user: { _id: userId } }, disabledRes);
      assert.equal(disabledRes.statusCode, 200);
      assert.equal(disabledRes.body.enabled, false);

      process.env.CHATWOOT_IDENTITY_HMAC_SECRET = 'test_chatwoot_hmac_secret';
      const enabledRes = createMockRes();
      await supportController.getChatwootIdentity(
        {
          user: {
            _id: userId,
            fullName: 'Kartick',
            email: 'kartick@securekaro.in',
            role: 'Supplier',
            kycTier: 'full'
          }
        },
        enabledRes
      );
      assert.equal(enabledRes.statusCode, 200);
      assert.equal(enabledRes.body.enabled, true);
      assert.equal(enabledRes.body.identifier, String(userId));
      const expectedHash = crypto
        .createHmac('sha256', 'test_chatwoot_hmac_secret')
        .update(String(userId))
        .digest('hex');
      assert.equal(enabledRes.body.identifierHash, expectedHash);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.CHATWOOT_IDENTITY_HMAC_SECRET;
      } else {
        process.env.CHATWOOT_IDENTITY_HMAC_SECRET = prevSecret;
      }
    }
  });
});
