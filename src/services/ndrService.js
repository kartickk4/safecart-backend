const Shipment = require('../models/Shipment');
const { createNotification } = require('./notification');
const smsService = require('./smsService');
const nimbuspostService = require('./nimbuspostService');
const shiprocketService = require('./shiprocketService');

const RTO_KEYWORDS = ['rto', 'returned', 'return to origin', 'rto initiated', 'rto delivered'];
const NDR_KEYWORDS = ['undelivered', 'failed', 'ndr', 'door locked', 'unavailable', 'not available', 'address', 'attempt'];

/**
 * Determine whether a courier tracking status represents confirmed RTO vs soft NDR failure.
 * @param {string} statusStr Lowercase status string
 * @returns {'rto'|'ndr'|null}
 */
function classifyDeliveryFailure(statusStr) {
  const s = String(statusStr || '').toLowerCase();
  if (!s) return null;
  if (RTO_KEYWORDS.some((kw) => s.includes(kw))) return 'rto';
  if (NDR_KEYWORDS.some((kw) => s.includes(kw))) return 'ndr';
  return null;
}

/**
 * Build the buyer-facing 1-click NDR resolution URL.
 * @param {string} shipmentId
 * @returns {string}
 */
function buildNdrResolutionUrl(shipmentId) {
  const frontendBase = process.env.FRONTEND_URL
    ? process.env.FRONTEND_URL.split(',')[0].trim()
    : 'https://securekaro.in';
  return `${frontendBase}/tracking?awb=${shipmentId}&ndr=true`;
}

/**
 * Dispatch an NDR action (reattempt, address update, or RTO) to the underlying courier partner.
 * @param {object} shipment
 * @param {object} options
 * @param {'re-attempt'|'change_address'|'rto'} options.action
 * @param {string} [options.newAddress]
 * @param {string} [options.phone]
 * @param {string} [options.comments]
 * @returns {Promise<{success: boolean, message: string, simulated?: boolean}>}
 */
async function dispatchCourierNdrAction(shipment, { action = 're-attempt', newAddress, phone, comments } = {}) {
  if (!shipment?.awbCode) {
    return { success: false, message: 'No AWB assigned to shipment yet' };
  }

  const slug = String(shipment.carrierSlug || '').toLowerCase();
  const isNimbus = shipment.aggregator === 'nimbuspost' || slug.startsWith('nimbus_');

  if (isNimbus) {
    return nimbuspostService.submitNimbusNdrAction({
      awbCode: shipment.awbCode,
      action,
      address: newAddress,
      phone: phone || shipment.receiverPhone
    });
  }

  return shiprocketService.submitShiprocketNdrAction({
    awbCode: shipment.awbCode,
    action: action === 'rto' ? 'return' : 're-attempt',
    address: newAddress,
    phone: phone || shipment.receiverPhone,
    comments
  });
}

/**
 * Handle a courier tracking failure event:
 * - Confirmed RTO or >3 failed attempts -> processes RTO freight / Undelivered status
 * - Soft delivery failure (attempts 1..3) -> opens/updates NDR state and notifies buyer & seller
 * @param {object} shipmentDoc Mongoose Shipment document (or lean object with shipmentId)
 * @param {string} rawStatus
 * @returns {Promise<{mode: 'rto'|'ndr'|'deduped'|'ignored', shipment?: object}>}
 */
async function handleTrackingFailureEvent(shipmentDoc, rawStatus) {
  const kind = classifyDeliveryFailure(rawStatus);
  if (!kind) return { mode: 'ignored' };

  const shipment = typeof shipmentDoc.save === 'function'
    ? shipmentDoc
    : await Shipment.findOne({ shipmentId: shipmentDoc.shipmentId });

  if (!shipment) return { mode: 'ignored' };

  const attempts = Number(shipment.ndrAttemptCount) || 0;

  // Confirmed RTO or exhausted 3 NDR attempts -> run terminal Undelivered/RTO handler
  if (kind === 'rto' || attempts >= 3) {
    if (shipment.ndrStatus !== 'RTO_Initiated') {
      shipment.ndrStatus = 'RTO_Initiated';
      await shipment.save();
    }
    try {
      const escrow = require('./escrow');
      if (escrow.refundUndeliveredEscrow) {
        await escrow.refundUndeliveredEscrow(
          shipment.shipmentId,
          `Carrier reported ${rawStatus || 'RTO / max failed attempts'}`
        );
      }
    } catch (rtoErr) {
      console.warn('[NDR->RTO Handler Note]:', rtoErr.message);
    }
    return { mode: 'rto', shipment };
  }

  // Deduplicate repeated polls within 4 hours for the same NDR attempt
  const fourHoursMs = 4 * 60 * 60 * 1000;
  if (
    shipment.ndrLastAttemptAt &&
    Date.now() - new Date(shipment.ndrLastAttemptAt).getTime() < fourHoursMs &&
    ['Failed_Attempt_1', 'Failed_Attempt_2', 'Failed_Attempt_3'].includes(shipment.ndrStatus)
  ) {
    return { mode: 'deduped', shipment };
  }

  const nextAttempt = Math.min(3, attempts + 1);
  const statusEnum = nextAttempt === 1 ? 'Failed_Attempt_1' : (nextAttempt === 2 ? 'Failed_Attempt_2' : 'Failed_Attempt_3');
  const cleanReason = String(rawStatus || 'Customer unavailable / Door locked').trim();

  shipment.ndrStatus = statusEnum;
  shipment.ndrReason = cleanReason;
  shipment.ndrAttemptCount = nextAttempt;
  shipment.ndrLastAttemptAt = new Date();
  shipment.ndrWhatsAppSentAt = new Date();
  await shipment.save();

  const resolutionUrl = buildNdrResolutionUrl(shipment.shipmentId);

  // Send buyer alert (WhatsApp + DLT SMS fallback)
  try {
    await smsService.sendNdrAlertSms({
      phone: shipment.receiverPhone,
      receiverName: shipment.receiverName,
      shipmentId: shipment.shipmentId,
      carrierName: shipment.carrierSlug?.toUpperCase() || 'Courier Partner',
      awbCode: shipment.awbCode,
      ndrReason: cleanReason,
      resolutionUrl
    });
  } catch (notifyErr) {
    console.warn('[NDR Buyer Notify Warning]:', notifyErr.message);
  }

  // Notify seller in-app
  try {
    if (shipment.senderId) {
      await createNotification(
        shipment.senderId,
        'warning',
        `NDR Alert (Attempt ${nextAttempt}): ${shipment.shipmentId}`,
        `Delivery failed (${cleanReason}). Buyer has been sent a 1-click reschedule link.`,
        'shipping'
      );
    }
  } catch (notifErr) {
    console.warn('[NDR Seller Notify Warning]:', notifErr.message);
  }

  return { mode: 'ndr', shipment };
}

module.exports = {
  classifyDeliveryFailure,
  buildNdrResolutionUrl,
  dispatchCourierNdrAction,
  handleTrackingFailureEvent
};
