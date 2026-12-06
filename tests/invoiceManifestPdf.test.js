const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Shipment = require('../src/models/Shipment');
const User = require('../src/models/User');
const shipmentController = require('../src/controllers/shipmentController');
const {
  generateTaxInvoicePdfBuffer,
  generateManifestPdfBuffer
} = require('../src/services/invoiceManifestPdfService');

function createMockPdfRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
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
}

describe('GST Tax Invoice & Courier Manifest PDFs', () => {
  it('generates valid PDF buffers for Tax Invoice and Courier Manifest', async () => {
    const sampleShipment = {
      shipmentId: 'SHP-INV-1001',
      awbCode: 'AWB123456789',
      carrierSlug: 'delhivery',
      paymentMode: 'cod',
      amount: 1999,
      courierDeliveryCharge: 65,
      codHandlingCharge: 30,
      parcelWeight: 1.2,
      description: 'Wireless Headphones',
      receiverName: 'Amit Sharma',
      receiverPhone: '9876543210',
      receiverAddress: 'MG Road, Bengaluru',
      receiverPincode: '560001',
      createdAt: new Date()
    };
    const seller = {
      businessName: 'TechGear India',
      address: 'Andheri East, Mumbai',
      pincode: '400069',
      phone: '9988776655',
      gstin: '27AABCU9603R1ZM'
    };

    const invoiceBuf = await generateTaxInvoicePdfBuffer(sampleShipment, seller);
    assert.ok(Buffer.isBuffer(invoiceBuf));
    assert.ok(invoiceBuf.length > 500);
    assert.equal(invoiceBuf.subarray(0, 5).toString('ascii'), '%PDF-');

    const manifestBuf = await generateManifestPdfBuffer([sampleShipment, sampleShipment], seller);
    assert.ok(Buffer.isBuffer(manifestBuf));
    assert.ok(manifestBuf.length > 500);
    assert.equal(manifestBuf.subarray(0, 5).toString('ascii'), '%PDF-');
  });

  it('enforces ownership on getShipmentTaxInvoice and streams PDF to sender', async () => {
    const senderId = new mongoose.Types.ObjectId();
    const strangerId = new mongoose.Types.ObjectId();
    const origFindOne = Shipment.findOne;
    const origUserFind = User.find;
    User.find = () => ({ select: async () => [], lean: async () => [] });

    Shipment.findOne = () => ({
      populate: () => ({
        lean: async () => ({
          shipmentId: 'SHP-INV-2002',
          senderId: { _id: senderId, fullName: 'Seller One', phone: '9999999999' },
          receiverId: null,
          amount: 500,
          paymentMode: 'prepaid',
          receiverName: 'Buyer One',
          receiverAddress: 'Delhi',
          receiverPincode: '110001'
        })
      })
    });

    try {
      const deniedRes = createMockPdfRes();
      await shipmentController.getShipmentTaxInvoice(
        { params: { id: 'SHP-INV-2002' }, user: { _id: strangerId, role: 'Buyer' } },
        deniedRes
      );
      assert.equal(deniedRes.statusCode, 403);

      const okRes = createMockPdfRes();
      await shipmentController.getShipmentTaxInvoice(
        { params: { id: 'SHP-INV-2002' }, user: { _id: senderId, role: 'Supplier' } },
        okRes
      );
      assert.equal(okRes.statusCode, 200);
      assert.equal(okRes.headers['Content-Type'], 'application/pdf');
      assert.ok(Buffer.isBuffer(okRes.body));
      assert.equal(okRes.body.subarray(0, 5).toString('ascii'), '%PDF-');
    } finally {
      Shipment.findOne = origFindOne;
      User.find = origUserFind;
    }
  });

  it('blocks receiver from getShipmentManifest and validates getBulkManifestPdf input', async () => {
    const senderId = new mongoose.Types.ObjectId();
    const receiverId = new mongoose.Types.ObjectId();
    const origFindOne = Shipment.findOne;
    const origUserFind = User.find;
    User.find = () => ({ select: async () => [], lean: async () => [] });

    Shipment.findOne = () => ({
      populate: () => ({
        lean: async () => ({
          shipmentId: 'SHP-MNF-3003',
          senderId: { _id: senderId, fullName: 'Seller One' },
          receiverId,
          amount: 800,
          paymentMode: 'prepaid'
        })
      })
    });

    try {
      const receiverRes = createMockPdfRes();
      await shipmentController.getShipmentManifest(
        { params: { id: 'SHP-MNF-3003' }, user: { _id: receiverId, role: 'Buyer' } },
        receiverRes
      );
      assert.equal(receiverRes.statusCode, 403);

      const bulkEmptyRes = createMockPdfRes();
      await shipmentController.getBulkManifestPdf(
        { body: { shipmentIds: [] }, user: { _id: senderId, role: 'Supplier' } },
        bulkEmptyRes
      );
      assert.equal(bulkEmptyRes.statusCode, 400);
    } finally {
      Shipment.findOne = origFindOne;
      User.find = origUserFind;
    }
  });
});
