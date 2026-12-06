/**
 * invoiceManifestPdfService.js
 * Generates A4 GST Tax Invoice PDFs and Courier Pickup Manifest PDFs
 * using PDFKit (pure Node.js, zero external binary dependencies).
 */

const PDFDocument = require('pdfkit');

const formatInr = (val) => {
  const num = Number(val || 0);
  return `Rs. ${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const formatDate = (d) => {
  const date = d ? new Date(d) : new Date();
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
};

const formatCarrierLabel = (slug) => {
  const s = String(slug || '').trim();
  if (!s || s === 'add_later') return 'Pending Assignment';
  return s.replace(/[-_]+/g, ' ').toUpperCase();
};

const collectPdfBuffer = (buildFn) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      buildFn(doc);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });

/**
 * Generates an A4 GST Tax Invoice PDF buffer for a single shipment.
 *
 * @param {Object} shipment
 * @param {Object} seller
 * @returns {Promise<Buffer>}
 */
const generateTaxInvoicePdfBuffer = (shipment, seller = {}) =>
  collectPdfBuffer((doc) => {
    const pageW = doc.page.width - 80; // 515.28pt usable width
    const left = 40;
    let y = 40;

    // Header Banner
    doc.rect(left, y, pageW, 56).fill('#0F172A');
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(16).text('GST TAX INVOICE', left + 16, y + 12);
    doc.font('Helvetica').fontSize(9).fillColor('#CBD5E1').text('SecureKaro Logistics & Escrow Platform', left + 16, y + 34);

    const invoiceNo = `INV-${shipment.shipmentId || 'ORDER'}`;
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(10).text(invoiceNo, left, y + 14, { width: pageW - 16, align: 'right' });
    doc.font('Helvetica').fontSize(8.5).fillColor('#CBD5E1').text(`Date: ${formatDate(shipment.createdAt)}`, left, y + 32, { width: pageW - 16, align: 'right' });

    y += 72;

    // Meta Strip
    doc.rect(left, y, pageW, 44).fillAndStroke('#F8FAFC', '#E2E8F0');
    doc.fillColor('#475569').font('Helvetica-Bold').fontSize(8);
    doc.text('SHIPMENT ID', left + 12, y + 8);
    doc.text('AWB / TRACKING', left + 140, y + 8);
    doc.text('COURIER PARTNER', left + 290, y + 8);
    doc.text('PAYMENT MODE', left + 420, y + 8);

    doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(9.5);
    doc.text(shipment.shipmentId || '—', left + 12, y + 22);
    doc.text(shipment.awbCode || 'Pending', left + 140, y + 22);
    doc.text(formatCarrierLabel(shipment.pickupCarrier || shipment.carrierSlug), left + 290, y + 22);
    doc.text(String(shipment.paymentMode || 'prepaid').toUpperCase(), left + 420, y + 22);

    y += 60;

    // Seller & Consignee Boxes
    const halfW = (pageW - 12) / 2;
    doc.rect(left, y, halfW, 92).stroke('#E2E8F0');
    doc.rect(left + halfW + 12, y, halfW, 92).stroke('#E2E8F0');

    const sellerName = seller?.businessName || seller?.fullName || shipment.senderName || 'Verified Merchant';
    const sellerAddr = seller?.pickupAddress?.addressLine || seller?.address || 'Registered Merchant Warehouse';
    const sellerPin = seller?.pickupAddress?.pincode || seller?.pincode || '';
    const sellerPhone = seller?.phone || shipment.senderPhone || '—';
    const sellerGstin = seller?.gstin || 'Unregistered / Composition';

    doc.fillColor('#1E56E3').font('Helvetica-Bold').fontSize(8.5).text('CONSIGNOR / SELLER', left + 10, y + 8);
    doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(10).text(sellerName, left + 10, y + 22, { width: halfW - 20 });
    doc.font('Helvetica').fontSize(8.5).fillColor('#334155');
    doc.text(`${sellerAddr}${sellerPin ? ` - ${sellerPin}` : ''}`, left + 10, y + 37, { width: halfW - 20, height: 26 });
    doc.text(`Phone: ${sellerPhone}`, left + 10, y + 65);
    doc.text(`GSTIN: ${sellerGstin}`, left + 10, y + 77);

    const rx = left + halfW + 12;
    doc.fillColor('#1E56E3').font('Helvetica-Bold').fontSize(8.5).text('CONSIGNEE / BUYER', rx + 10, y + 8);
    doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(10).text(shipment.receiverName || 'Customer', rx + 10, y + 22, { width: halfW - 20 });
    doc.font('Helvetica').fontSize(8.5).fillColor('#334155');
    doc.text(`${shipment.receiverAddress || 'Delivery Address'}${shipment.receiverPincode ? ` - ${shipment.receiverPincode}` : ''}`, rx + 10, y + 37, { width: halfW - 20, height: 26 });
    doc.text(`Phone: ${shipment.receiverPhone || '—'}`, rx + 10, y + 65);
    doc.text(`Weight: ${Number(shipment.parcelWeight || 0.5)} kg`, rx + 10, y + 77);

    y += 110;

    // Line Items Table Header
    doc.rect(left, y, pageW, 24).fill('#F1F5F9');
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(8.5);
    doc.text('#', left + 8, y + 8);
    doc.text('DESCRIPTION / SAC', left + 30, y + 8);
    doc.text('TAXABLE VALUE', left + 255, y + 8, { width: 80, align: 'right' });
    doc.text('GST (18%)', left + 345, y + 8, { width: 70, align: 'right' });
    doc.text('TOTAL', left + 425, y + 8, { width: 80, align: 'right' });
    y += 24;

    const orderAmount = Number(shipment.amount || 0);
    const freightGross = Number(shipment.courierDeliveryCharge || shipment.pickupRate || 0);
    const isCod = shipment.paymentMode === 'cod';
    const codGross = isCod ? Number(shipment.codHandlingCharge || 0) : 0;

    const splitGst = (gross) => {
      if (gross <= 0) return { taxable: 0, gst: 0, total: 0 };
      const taxable = Math.round((gross / 1.18) * 100) / 100;
      const gst = Math.round((gross - taxable) * 100) / 100;
      return { taxable, gst, total: gross };
    };

    const freightBreak = splitGst(freightGross);
    const codBreak = splitGst(codGross);

    const rows = [
      {
        idx: '1',
        desc: shipment.description || `Escrow Protected Parcel (${shipment.shipmentId})`,
        taxable: formatInr(orderAmount),
        gst: 'Incl. / Exempt',
        total: formatInr(orderAmount)
      }
    ];

    if (freightGross > 0) {
      rows.push({
        idx: '2',
        desc: 'Courier Freight & Logistics Service (SAC 996812)',
        taxable: formatInr(freightBreak.taxable),
        gst: formatInr(freightBreak.gst),
        total: formatInr(freightBreak.total)
      });
    }
    if (codGross > 0) {
      rows.push({
        idx: String(rows.length + 1),
        desc: 'COD Cash Collection & Handling Fee (SAC 996812)',
        taxable: formatInr(codBreak.taxable),
        gst: formatInr(codBreak.gst),
        total: formatInr(codBreak.total)
      });
    }

    for (const row of rows) {
      doc.rect(left, y, pageW, 28).stroke('#E2E8F0');
      doc.fillColor('#0F172A').font('Helvetica').fontSize(8.5);
      doc.text(row.idx, left + 8, y + 9);
      doc.text(row.desc, left + 30, y + 9, { width: 220, ellipsis: true });
      doc.text(row.taxable, left + 255, y + 9, { width: 80, align: 'right' });
      doc.text(row.gst, left + 345, y + 9, { width: 70, align: 'right' });
      doc.font('Helvetica-Bold').text(row.total, left + 425, y + 9, { width: 80, align: 'right' });
      y += 28;
    }

    y += 16;

    // Totals Box
    const totalLogisticsCharges = freightGross + codGross;
    const totalGst = Math.round((freightBreak.gst + codBreak.gst) * 100) / 100;
    const boxW = 240;
    const boxX = left + pageW - boxW;
    doc.rect(boxX, y, boxW, 84).fillAndStroke('#F8FAFC', '#CBD5E1');
    doc.fillColor('#334155').font('Helvetica').fontSize(9);
    doc.text('Declared Order Value:', boxX + 12, y + 10);
    doc.text(formatInr(orderAmount), boxX + 12, y + 10, { width: boxW - 24, align: 'right' });

    doc.text('Logistics & COD Charges (incl. GST):', boxX + 12, y + 28);
    doc.text(formatInr(totalLogisticsCharges), boxX + 12, y + 28, { width: boxW - 24, align: 'right' });

    doc.text('Total GST on Logistics (18%):', boxX + 12, y + 46);
    doc.text(formatInr(totalGst), boxX + 12, y + 46, { width: boxW - 24, align: 'right' });

    doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(10);
    doc.text('Net Order Amount:', boxX + 12, y + 64);
    doc.text(formatInr(orderAmount), boxX + 12, y + 64, { width: boxW - 24, align: 'right' });

    // Footer
    doc.fillColor('#64748B').font('Helvetica').fontSize(8).text(
      'This is a computer-generated GST Tax Invoice issued via SecureKaro Logistics & Escrow Platform. No physical signature is required.',
      left,
      doc.page.height - 65,
      { width: pageW, align: 'center' }
    );
  });

/**
 * Generates an A4 Courier Pickup Manifest PDF buffer for one or more shipments.
 *
 * @param {Array<Object>} shipments
 * @param {Object} seller
 * @returns {Promise<Buffer>}
 */
const generateManifestPdfBuffer = (shipments = [], seller = {}) =>
  collectPdfBuffer((doc) => {
    const pageW = doc.page.width - 80;
    const left = 40;
    let y = 40;

    const totalWeight = shipments.reduce((sum, s) => sum + Number(s.parcelWeight || 0.5), 0);
    const totalAmount = shipments.reduce((sum, s) => sum + Number(s.amount || 0), 0);

    // Header
    doc.rect(left, y, pageW, 56).fill('#1E56E3');
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(16).text('COURIER PICKUP MANIFEST', left + 16, y + 12);
    doc.font('Helvetica').fontSize(9).fillColor('#DBEAFE').text('Handover Summary & Parcel Dispatch Sheet', left + 16, y + 34);
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(9.5).text(`Generated: ${formatDate(new Date())}`, left, y + 20, { width: pageW - 16, align: 'right' });

    y += 70;

    const sellerName = seller?.businessName || seller?.fullName || shipments[0]?.senderName || 'Verified Merchant';
    const sellerAddr = seller?.pickupAddress?.addressLine || seller?.address || 'Merchant Pickup Location';
    const sellerPin = seller?.pickupAddress?.pincode || seller?.pincode || '';

    doc.rect(left, y, pageW, 50).fillAndStroke('#F8FAFC', '#E2E8F0');
    doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(9.5).text(`Seller: ${sellerName}`, left + 12, y + 10);
    doc.font('Helvetica').fontSize(8.5).fillColor('#475569').text(`Pickup Address: ${sellerAddr}${sellerPin ? ` (${sellerPin})` : ''}`, left + 12, y + 26, { width: 310 });
    doc.font('Helvetica-Bold').fillColor('#0F172A').fontSize(9).text(`Parcels: ${shipments.length}  |  Weight: ${totalWeight.toFixed(2)} kg  |  Value: ${formatInr(totalAmount)}`, left + 12, y + 18, { width: pageW - 24, align: 'right' });

    y += 64;

    // Table Header
    const drawTableHeader = (topY) => {
      doc.rect(left, topY, pageW, 22).fill('#0F172A');
      doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8);
      doc.text('#', left + 6, topY + 7);
      doc.text('SHIPMENT ID', left + 26, topY + 7);
      doc.text('AWB CODE', left + 115, topY + 7);
      doc.text('CARRIER', left + 205, topY + 7);
      doc.text('CONSIGNEE / PINCODE', left + 275, topY + 7);
      doc.text('MODE', left + 405, topY + 7);
      doc.text('VALUE', left + 448, topY + 7, { width: 60, align: 'right' });
      return topY + 22;
    };

    y = drawTableHeader(y);

    shipments.forEach((s, index) => {
      if (y > doc.page.height - 130) {
        doc.addPage();
        y = drawTableHeader(40);
      }

      doc.rect(left, y, pageW, 26).stroke('#E2E8F0');
      doc.fillColor('#0F172A').font('Helvetica').fontSize(8);
      doc.text(String(index + 1), left + 6, y + 8);
      doc.font('Helvetica-Bold').text(s.shipmentId || '—', left + 26, y + 8, { width: 85, ellipsis: true });
      doc.font('Helvetica').text(s.awbCode || 'Pending', left + 115, y + 8, { width: 85, ellipsis: true });
      doc.text(formatCarrierLabel(s.pickupCarrier || s.carrierSlug), left + 205, y + 8, { width: 65, ellipsis: true });
      doc.text(`${s.receiverName || 'Buyer'}${s.receiverPincode ? ` (${s.receiverPincode})` : ''}`, left + 275, y + 8, { width: 125, ellipsis: true });
      doc.text(String(s.paymentMode || 'prepaid').toUpperCase(), left + 405, y + 8);
      doc.font('Helvetica-Bold').text(formatInr(s.amount || 0), left + 448, y + 8, { width: 60, align: 'right' });
      y += 26;
    });

    y += 24;
    if (y > doc.page.height - 100) {
      doc.addPage();
      y = 40;
    }

    // Handover Sign-Off Box
    doc.rect(left, y, pageW, 68).stroke('#CBD5E1');
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(8.5);
    doc.text('SELLER / DISPATCHER SIGNATURE', left + 14, y + 12);
    doc.text('COURIER PICKUP EXECUTIVE SIGNATURE', left + 270, y + 12);
    doc.font('Helvetica').fontSize(8).fillColor('#64748B');
    doc.text('Name & Date: __________________________', left + 14, y + 44);
    doc.text('Executive ID & Date: ____________________', left + 270, y + 44);
  });

module.exports = {
  generateTaxInvoicePdfBuffer,
  generateManifestPdfBuffer
};
