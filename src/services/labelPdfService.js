/**
 * labelPdfService.js
 * Generates standard 4x6 inch (288pt x 432pt) thermal shipping labels in pure PDF format
 * using PDFKit. Runs directly on Render Node.js backend with zero external dependencies.
 */

const PDFDocument = require('pdfkit');

// Code 128B bar width patterns (codes 0..106) for crisp scannable vector barcodes
const CODE128_PATTERNS = [
  '212222','222122','222221','121223','121322','131222','122213','122312','132212','221213',
  '221312','231212','112232','122132','122231','113222','123122','123221','223211','221132',
  '221231','213212','223112','312131','311222','321122','321221','312212','322112','322211',
  '212123','212321','232121','111323','131123','131321','112313','132113','132311','211313',
  '231113','231311','112133','112331','132131','113123','113321','133121','313121','211331',
  '231131','213113','213311','213131','311123','311321','331121','312113','312311','332111',
  '314111','221411','431111','111224','111422','121124','121421','141122','141221','112214',
  '112412','122114','122411','142112','142211','241211','221114','413111','241112','134111',
  '111242','121142','121241','114212','124112','124211','411212','421112','421211','212141',
  '214121','412121','111143','111341','131141','114113','114311','411113','411311','113141',
  '114131','311141','411131','211412','211214','211232','2331112'
];

function drawCode128Barcode(doc, value, x, y, width, height) {
  const text = String(value || '').replace(/[^\x20-\x7E]/g, '');
  if (!text) return;

  const codes = [104]; // Start B
  let checksum = 104;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i) - 32;
    codes.push(c);
    checksum += c * (i + 1);
  }
  codes.push(checksum % 103);
  codes.push(106); // Stop

  const pattern = codes.map(c => CODE128_PATTERNS[c] || '').join('');
  const totalModules = pattern.split('').reduce((s, d) => s + Number(d), 0);
  const modW = width / totalModules;

  let curX = x;
  for (let i = 0; i < pattern.length; i++) {
    const w = Number(pattern[i]) * modW;
    if (i % 2 === 0) {
      doc.rect(curX, y, w, height).fill('#000000');
    }
    curX += w;
  }
}

function formatCarrierTitle(slug) {
  const s = String(slug || '').toLowerCase();
  if (s.includes('shadowfax')) return 'SHADOWFAX DIRECT';
  if (s.includes('delhivery')) return 'DELHIVERY EXPRESS';
  if (s.includes('bluedart') || s.includes('blue_dart')) return 'BLUE DART';
  if (s.includes('xpressbees')) return 'XPRESSBEES';
  if (s.includes('ekart')) return 'EKART LOGISTICS';
  if (s.includes('dtdc')) return 'DTDC EXPRESS';
  return s.replace(/[-_]+/g, ' ').toUpperCase() || 'COURIER';
}

/**
 * Generate binary 4x6 thermal label PDF stream
 * @param {Object} shipment - Populated Shipment document
 * @param {Object} res - Express response stream
 */
function streamShippingLabelPdf(shipment, res) {
  // 4 inches = 288 points, 6 inches = 432 points
  const doc = new PDFDocument({
    size: [288, 432],
    margins: { top: 10, bottom: 10, left: 12, right: 12 }
  });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="shipping-label-${shipment.shipmentId}.pdf"`);

  doc.pipe(res);

  const sender = shipment.senderId || {};
  const senderName = sender.businessName || sender.fullName || 'SecureKaro Merchant';
  const senderPhone = sender.phone || '';
  const senderAddr = shipment.senderAddress || sender.address || 'Merchant Warehouse';
  const senderPin = shipment.senderPincode || sender.pincode || '700049';

  const isCod = shipment.paymentMode === 'cod';
  const isReverse = Boolean(
    shipment.isReverse ||
    shipment.shipmentType === 'reverse' ||
    String(shipment.carrierSlug || '').toLowerCase().includes('_rev_')
  );
  const isShadowfax = String(shipment.carrierSlug || '').toLowerCase().includes('shadowfax');
  const carrier = formatCarrierTitle(shipment.carrierSlug || 'delhivery');
  const awb = shipment.awbCode || shipment.trackingId || shipment.shipmentId;
  const weight = shipment.parcelWeight ? Number(shipment.parcelWeight).toFixed(2) : '0.50';

  // 1. TOP HEADER: Brand & Carrier
  doc.rect(12, 10, 264, 26).stroke('#000000');
  doc.fontSize(10).font('Helvetica-Bold').text('SECUREKARO LOGISTICS', 18, 18, { width: 135 });
  doc.fontSize(9).font('Helvetica-Bold').text(carrier, 152, 19, { align: 'right', width: 118 });

  // 2. AWB & REAL CODE128 BARCODE
  doc.rect(12, 39, 264, 52).stroke('#000000');
  drawCode128Barcode(doc, awb, 34, 44, 220, 30);
  doc.fontSize(10).font('Helvetica-Bold').text(awb, 12, 78, { align: 'center', width: 264 });

  // 3. PAYMENT / SERVICE BANNER (REVERSE / SF360 / COD vs PREPAID)
  doc.rect(12, 95, 264, 24).fillAndStroke('#000000', '#000000');
  doc.fillColor('#FFFFFF').fontSize(11).font('Helvetica-Bold');
  if (isReverse) {
    doc.text(`${isShadowfax ? 'SF360  |  ' : ''}REVERSE PICKUP - DO NOT COLLECT CASH`, 12, 102, { align: 'center', width: 264 });
  } else if (isCod) {
    doc.text(`${isShadowfax ? 'SF360  |  ' : ''}COD: Rs. ${shipment.amount || 0}`, 12, 102, { align: 'center', width: 264 });
  } else {
    doc.text(`${isShadowfax ? 'SF360  |  ' : ''}PREPAID - DO NOT COLLECT CASH`, 12, 102, { align: 'center', width: 264 });
  }
  doc.fillColor('#000000');

  // 4. DELIVER TO (on reverse: Seller warehouse; on forward: Buyer)
  doc.rect(12, 123, 264, 118).stroke('#000000');
  if (isReverse) {
    doc.fontSize(8).font('Helvetica-Bold').text('DELIVER TO (SELLER):', 18, 129);
    doc.fontSize(11).font('Helvetica-Bold').text(senderName, 18, 141, { width: 250 });
    doc.fontSize(9).font('Helvetica-Bold').text(`Phone: ${senderPhone}`, 18, 156);
    doc.fontSize(8.5).font('Helvetica').text(senderAddr, 18, 170, { width: 250, height: 40 });
    doc.rect(18, 214, 108, 20).stroke('#000000');
    doc.fontSize(10).font('Helvetica-Bold').text(`PIN: ${senderPin}`, 22, 219);
  } else {
    doc.fontSize(8).font('Helvetica-Bold').text('DELIVER TO (CUSTOMER):', 18, 129);
    doc.fontSize(11).font('Helvetica-Bold').text(shipment.receiverName || 'Recipient', 18, 141, { width: 250 });
    doc.fontSize(9).font('Helvetica-Bold').text(`Phone: ${shipment.receiverPhone || ''}`, 18, 156);
    doc.fontSize(8.5).font('Helvetica').text(shipment.receiverAddress || '', 18, 170, { width: 250, height: 40 });
    doc.rect(18, 214, 108, 20).stroke('#000000');
    doc.fontSize(10).font('Helvetica-Bold').text(`PIN: ${shipment.receiverPincode || ''}`, 22, 219);
  }

  // 5. ORIGIN / RETURN (on reverse: Buyer pickup; on forward: Seller return)
  doc.rect(12, 245, 264, 72).stroke('#000000');
  if (isReverse) {
    doc.fontSize(8).font('Helvetica-Bold').text('PICKUP FROM (BUYER):', 18, 251);
    doc.fontSize(9.5).font('Helvetica-Bold').text(shipment.receiverName || 'Buyer', 18, 263, { width: 250 });
    if (shipment.receiverPhone) {
      doc.fontSize(8).font('Helvetica').text(`Phone: ${shipment.receiverPhone}`, 18, 276);
    }
    doc.fontSize(8).font('Helvetica').text(`${shipment.receiverAddress || ''} - ${shipment.receiverPincode || ''}`, 18, 288, { width: 250, height: 24 });
  } else {
    doc.fontSize(8).font('Helvetica-Bold').text('RETURN TO (SELLER):', 18, 251);
    doc.fontSize(9.5).font('Helvetica-Bold').text(senderName, 18, 263, { width: 250 });
    if (senderPhone) {
      doc.fontSize(8).font('Helvetica').text(`Phone: ${senderPhone}`, 18, 276);
    }
    doc.fontSize(8).font('Helvetica').text(`${senderAddr} - ${senderPin}`, 18, 288, { width: 250, height: 24 });
  }

  // 6. ORDER METADATA & COID BARCODE
  doc.rect(12, 321, 264, 82).stroke('#000000');
  doc.fontSize(8).font('Helvetica-Bold').text(`Order ID: ${shipment.shipmentId}`, 18, 327);
  doc.fontSize(8).font('Helvetica').text(`Item: ${(shipment.description || 'Shipment Item').slice(0, 28)}`, 18, 339);
  doc.fontSize(8).font('Helvetica').text(`Weight: ${weight} KG`, 160, 327);
  doc.fontSize(8).font('Helvetica').text(`Date: ${new Date().toLocaleDateString('en-IN')}`, 160, 339);
  drawCode128Barcode(doc, shipment.shipmentId, 44, 354, 200, 26);
  doc.fontSize(8).font('Helvetica').text(`COID: ${shipment.shipmentId}`, 12, 384, { align: 'center', width: 264 });

  // 7. FOOTER
  doc.fontSize(6.5).font('Helvetica').text('Declaration: Contents are for personal use and not for resale  •  securekaro.in', 12, 411, { align: 'center', width: 264 });

  doc.end();
}

module.exports = {
  streamShippingLabelPdf
};

