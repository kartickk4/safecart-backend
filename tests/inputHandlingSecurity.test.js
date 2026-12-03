const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = 'synthetic_input_test_secret_32chars';

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
  send(payload) { this.body = payload; return this; },
  setHeader(k, v) { this.headers[k] = v; return this; }
});

test('1. fileSecurity rejects %PN spoofed PDF magic bytes and double extensions, accepts real %PDF', () => {
  const { detectMagicBytes, validateFileBuffer } = require('../src/middleware/fileSecurity');

  // Previously accepted due to %PN bug
  const spoofedPdf = Buffer.from([0x25, 0x50, 0x4E, 0x41, 0x0A]);
  assert.equal(detectMagicBytes(spoofedPdf), null);
  const spoofRes = validateFileBuffer(spoofedPdf, 'fake.pdf', 'application/pdf');
  assert.equal(spoofRes.valid, false);

  // Real %PDF
  const realPdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34]);
  assert.equal(detectMagicBytes(realPdf), 'application/pdf');
  const realRes = validateFileBuffer(realPdf, 'invoice.pdf', 'application/pdf');
  assert.equal(realRes.valid, true);

  // Double extension
  const dblRes = validateFileBuffer(realPdf, 'invoice.pdf.exe', 'application/pdf');
  assert.equal(dblRes.valid, false);
});

test('2. uploadWeightShieldProof rejects javascript: and data:text/html URLs with 400', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const origShipmentFindOne = Shipment.findOne;
  const origUserFind = User.find;

  const userId = '507f1f77bcf86cd799439011';
  User.find = () => ({
    select: () => ({ lean: async () => [{ _id: userId }] }),
    lean: async () => [{ _id: userId }]
  });
  Shipment.findOne = async () => ({
    shipmentId: 'SPL-WS-1',
    senderId: userId,
    async save() { return this; }
  });

  try {
    const { uploadWeightShieldProof } = require('../src/controllers/shipmentController');

    const resJs = mockRes();
    await uploadWeightShieldProof({
      user: { _id: userId, role: 'Supplier', email: 'a@test.com', isEmailVerified: true },
      params: { id: 'SPL-WS-1' },
      body: { scalePhotoUrl: 'javascript:alert(1)', weightKg: 1 }
    }, resJs);
    assert.equal(resJs.statusCode, 400);

    const resHtmlData = mockRes();
    await uploadWeightShieldProof({
      user: { _id: userId, role: 'Supplier', email: 'a@test.com', isEmailVerified: true },
      params: { id: 'SPL-WS-1' },
      body: { scalePhotoUrl: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', weightKg: 1 }
    }, resHtmlData);
    assert.equal(resHtmlData.statusCode, 400);
  } finally {
    Shipment.findOne = origShipmentFindOne;
    User.find = origUserFind;
  }
});

test('3. CSV export neutralizes spreadsheet formula injection (=, +, -, @)', async () => {
  const Shipment = require('../src/models/Shipment');
  const User = require('../src/models/User');
  const origShipmentFind = Shipment.find;
  const origUserFind = User.find;

  const userId = '507f1f77bcf86cd799439011';
  User.find = () => ({
    select: () => ({ lean: async () => [{ _id: userId }] }),
    lean: async () => [{ _id: userId }]
  });
  Shipment.find = () => ({
    select: () => ({
      populate: () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => [{
              shipmentId: 'SPL-CSV-1',
              createdAt: new Date('2026-01-01T00:00:00Z'),
              receiverName: '=CMD("calc")',
              city: '+SUM(1,2)',
              description: '@evil',
              amount: 100,
              status: 'Delivered',
              senderId: { _id: userId }
            }]
          })
        })
      })
    })
  });

  try {
    const { exportUserShipments } = require('../src/controllers/shipmentController');
    const res = mockRes();
    await exportUserShipments({
      user: { _id: userId, role: 'Supplier', email: 'a@test.com', isEmailVerified: true },
      query: { format: 'csv' }
    }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.includes(`"'=CMD(""calc"")"`), 'Leading = should be prefixed with apostrophe');
    assert.ok(res.body.includes(`"'+SUM(1,2)"`), 'Leading + should be prefixed with apostrophe');
    assert.ok(res.body.includes(`"'@evil"`), 'Leading @ should be prefixed with apostrophe');
  } finally {
    Shipment.find = origShipmentFind;
    User.find = origUserFind;
  }
});

test('4. Non-string query/body inputs are rejected (400) on publicQrGetInfo and getPublicTracking', async () => {
  const { publicQrGetInfo } = require('../src/controllers/shipmentController');
  const { getPublicTracking } = require('../src/controllers/trackingController');

  const resQr = mockRes();
  await publicQrGetInfo({ params: {}, query: { token: { $ne: null } } }, resQr);
  assert.equal(resQr.statusCode, 400);

  const resTrack = mockRes();
  await getPublicTracking({ body: { trackingId: ['bad'], phone: '9000000001' }, query: {} }, resTrack);
  assert.equal(resTrack.statusCode, 400);
});

test('5. emailService.getBrandedHtml escapes HTML in title', () => {
  // Verify escapeHtml protects <title> from injection
  const emailSrc = fs.readFileSync(path.resolve(__dirname, '../src/services/emailService.js'), 'utf8');
  assert.ok(emailSrc.includes('const safeTitle = escapeHtml(title);'));
  assert.ok(emailSrc.includes('const safeMessage = escapeHtml(message);'));
});

test('6. SSRF: getPrintableShippingLabel blocks internal/metadata shippingLabelUrl without making outbound request', async () => {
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
      shipmentId: 'SPL-SSRF-1',
      senderId: { _id: userId, fullName: 'Seller', phone: '9000000001' },
      receiverName: 'Buyer',
      receiverPhone: '9000000002',
      shippingLabelUrl: 'https://169.254.169.254/latest/meta-data/',
      amount: 100
    })
  });
  axios.get = async () => {
    axiosCalled = true;
    throw new Error('SSRF should have been blocked before axios.get');
  };

  try {
    const { getPrintableShippingLabel } = require('../src/controllers/shipmentController');
    const res = mockRes();
    await getPrintableShippingLabel({
      user: { _id: userId, role: 'Supplier', email: 'a@test.com', isEmailVerified: true },
      params: { id: 'SPL-SSRF-1' }
    }, res);
    assert.equal(axiosCalled, false, 'Internal metadata URL must never be fetched via axios.get');
  } finally {
    Shipment.findOne = origShipmentFindOne;
    User.find = origUserFind;
    axios.get = origAxiosGet;
  }
});
