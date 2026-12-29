const Shipment = require('../models/Shipment');
const { createNotification } = require('./notification');
const smsService = require('./smsService');
const nimbuspostService = require('./nimbuspostService');
const shiprocketService = require('./shiprocketService');
const delhiveryService = require('./delhiveryService');
const shadowfaxService = require('./shadowfaxService');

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
  const configuredBase = process.env.BUYER_PORTAL_URL
    ? process.env.BUYER_PORTAL_URL.trim().replace(/\/+$/, '')
    : (process.env.FRONTEND_URL
      ? process.env.FRONTEND_URL.split(',')[0].trim().replace(/\/+$/, '')
      : 'https://securekaro.in');
  return `${configuredBase}/tracking?awb=${shipmentId}&ndr=true`;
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
/**
 * Identify which courier/aggregator booked a shipment so NDR actions hit the right API.
 * Mirrors the routing rules in pickupService.js.
 * @param {object} shipment
 * @returns {'nimbuspost'|'shadowfax_direct'|'delhivery_direct'|'shiprocket'}
 */
function resolveNdrProvider(shipment) {
  const slug = String(shipment?.carrierSlug || '').toLowerCase();
  const aggregator = String(shipment?.aggregator || '').toLowerCase();
  const pickupAgg = String(shipment?.pickupAggregator || '');

  if (
    slug.startsWith('nimbus_') ||
    aggregator === 'nimbuspost' ||
    Boolean(shipment?.nimbusOrderId || shipment?.nimbusAwb) ||
    pickupAgg.includes('NimbusPost')
  ) {
    return 'nimbuspost';
  }

  if (
    slug.startsWith('shadowfax') ||
    aggregator === 'shadowfax_direct' ||
    Boolean(shipment?.shadowfaxAwb) ||
    pickupAgg.includes('Shadowfax')
  ) {
    return 'shadowfax_direct';
  }

  if (
    slug === 'delhivery_direct' ||
    aggregator === 'delhivery_direct' ||
    pickupAgg.includes('Delhivery') ||
    (slug.startsWith('delhivery') && !shipment?.shiprocketOrderId && !shipment?.nimbusOrderId)
  ) {
    return 'delhivery_direct';
  }

  return 'shiprocket';
}

async function dispatchCourierNdrAction(shipment, { action = 're-attempt', newAddress, phone, comments } = {}) {
  if (!shipment?.awbCode) {
    return { success: false, message: 'No AWB assigned to shipment yet' };
  }

  const TERMINAL_STATES = ['Delivered', 'Released', 'Cancelled', 'Refunded', 'Returned & Refunded'];
  if (TERMINAL_STATES.includes(shipment.status)) {
    return { success: false, message: `Cannot push NDR action for shipment in '${shipment.status}' status.` };
  }

  const normalizedAction = action === 'rto' ? 'rto' : (action === 'change_address' ? 'change_address' : 're-attempt');
  if (normalizedAction !== 'rto' && (Number(shipment.ndrAttemptCount) || 0) >= 3) {
    return { success: false, message: 'Maximum 3 delivery attempts reached — only RTO action is allowed.' };
  }

  const provider = resolveNdrProvider(shipment);
  const cleanAddress = (typeof newAddress === 'string' && newAddress.trim().length > 5)
    ? newAddress.trim().slice(0, 300)
    : undefined;
  const rawPhoneDigits = String(phone || shipment.receiverPhone || '').replace(/\D/g, '').slice(-10);
  const targetPhone = rawPhoneDigits.length === 10 ? rawPhoneDigits : undefined;

  if (provider === 'nimbuspost') {
    return nimbuspostService.submitNimbusNdrAction({
      awbCode: shipment.awbCode,
      action: normalizedAction,
      address: cleanAddress,
      phone: targetPhone
    });
  }

  if (provider === 'shadowfax_direct') {
    return shadowfaxService.submitShadowfaxNdrAction({
      awbCode: shipment.awbCode,
      action: normalizedAction,
      address: cleanAddress,
      phone: targetPhone,
      comments
    });
  }

  if (provider === 'delhivery_direct') {
    return delhiveryService.submitDelhiveryNdrAction({
      waybill: shipment.awbCode,
      action: normalizedAction,
      address: cleanAddress,
      phone: targetPhone
    });
  }

  return shiprocketService.submitShiprocketNdrAction({
    awbCode: shipment.awbCode,
    action: normalizedAction === 'rto' ? 'return' : 're-attempt',
    address: cleanAddress,
    phone: targetPhone,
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
  shipment.ndrSmsReminderSentAt = null;
  shipment.ndrSellerEscalatedAt = null;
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

/**
 * Classify a raw courier NDR reason into one of 4 actionable buckets.
 * @param {string} reasonStr
 * @returns {'CUSTOMER_UNAVAILABLE'|'WRONG_ADDRESS'|'REFUSED_OR_CANCEL'|'COURIER_FAKE_ATTEMPT'|'OTHER'}
 */
function classifyNdrReasonBucket(reasonStr) {
  const s = String(reasonStr || '').toLowerCase();
  if (!s) return 'OTHER';
  if (s.includes('fake') || s.includes('no call') || s.includes("didn't call") || s.includes('did not call') || s.includes('late night')) {
    return 'COURIER_FAKE_ATTEMPT';
  }
  if (s.includes('refus') || s.includes('cancel') || s.includes('not ordered') || s.includes('no cash') || s.includes('denied')) {
    return 'REFUSED_OR_CANCEL';
  }
  if (s.includes('address') || s.includes('incomplete') || s.includes('landmark') || s.includes('unlocat') || s.includes('wrong pin')) {
    return 'WRONG_ADDRESS';
  }
  if (s.includes('unavailable') || s.includes('not available') || s.includes('door lock') || s.includes('switched off') || s.includes('not reachable') || s.includes('unreach') || s.includes('busy')) {
    return 'CUSTOMER_UNAVAILABLE';
  }
  return 'OTHER';
}

/**
 * Return an instant smart recommendation for an active NDR shipment.
 * @param {object} shipment
 * @returns {{action: 're-attempt'|'rto', bucket: string, label: string, reason: string}}
 */
function getSmartNdrRecommendation(shipment) {
  const attempts = Number(shipment?.ndrAttemptCount) || 0;
  const bucket = classifyNdrReasonBucket(shipment?.ndrReason);

  if (shipment?.ndrStatus === 'RTO_Initiated') {
    return { action: 'rto', bucket, label: 'RTO Requested', reason: 'Return to origin already initiated.' };
  }
  if (bucket === 'REFUSED_OR_CANCEL') {
    return { action: 'rto', bucket, label: 'Suggest: Approve RTO', reason: 'Buyer refused/cancelled — reattempting adds risk.' };
  }
  if (bucket === 'COURIER_FAKE_ATTEMPT') {
    return { action: 're-attempt', bucket, label: 'Escalate: Fake Attempt', reason: 'Rider likely skipped call — push urgent reattempt with hub note.' };
  }
  if (bucket === 'WRONG_ADDRESS') {
    return { action: 're-attempt', bucket, label: 'Request Address Fix', reason: 'Ask buyer to share complete address & landmark before reattempt.' };
  }
  if (attempts >= 3) {
    return { action: 'rto', bucket, label: 'Suggest: Approve RTO', reason: 'All 3 delivery attempts reached.' };
  }
  if (shipment?.ndrStatus === 'Buyer_Rescheduled') {
    return { action: 're-attempt', bucket, label: 'Buyer Rescheduled', reason: 'Wait for courier reattempt slot.' };
  }
  return {
    action: 're-attempt',
    bucket,
    label: 'Suggest: Reattempt',
    reason: attempts <= 1 ? 'First soft failure — high chance of delivery on reattempt.' : 'Send NDR link & try one more confirmed slot.'
  };
}

/**
 * Automated escalation ladder for unanswered active NDR shipments:
 * - T+30m: Send SMS follow-up reminder once per NDR attempt
 * - T+4h:  Escalate urgently to the seller so they can call the buyer before attempt 2/3
 */
async function runNdrEscalationSweep() {
  const now = Date.now();
  const thirtyMinAgo = new Date(now - 30 * 60 * 1000);
  const fourHoursAgo = new Date(now - 4 * 60 * 60 * 1000);
  const activeStates = ['Failed_Attempt_1', 'Failed_Attempt_2', 'Failed_Attempt_3'];
  const terminalStates = ['Delivered', 'Released', 'Cancelled', 'Refunded', 'Returned & Refunded'];

  const summary = { smsReminders: 0, sellerEscalations: 0 };

  try {
    // 1. T+30m SMS reminder (atomic claim prevents duplicates across overlapping runs)
    const smsCandidates = await Shipment.find({
      ndrStatus: { $in: activeStates },
      status: { $nin: terminalStates },
      ndrLastAttemptAt: { $lte: thirtyMinAgo },
      $or: [
        { ndrSmsReminderSentAt: { $exists: false } },
        { ndrSmsReminderSentAt: null }
      ]
    }).limit(25);

    for (const s of smsCandidates) {
      const claimed = await Shipment.findOneAndUpdate(
        {
          _id: s._id,
          ndrStatus: { $in: activeStates },
          $or: [{ ndrSmsReminderSentAt: { $exists: false } }, { ndrSmsReminderSentAt: null }]
        },
        { $set: { ndrSmsReminderSentAt: new Date() } },
        { new: true }
      );
      if (!claimed) continue;

      try {
        await smsService.sendNdrAlertSms({
          phone: claimed.receiverPhone,
          receiverName: claimed.receiverName,
          shipmentId: claimed.shipmentId,
          carrierName: claimed.carrierSlug?.toUpperCase() || 'Courier Partner',
          awbCode: claimed.awbCode,
          ndrReason: claimed.ndrReason || 'Delivery attempt pending confirmation',
          resolutionUrl: buildNdrResolutionUrl(claimed.shipmentId)
        });
        summary.smsReminders += 1;
      } catch (err) {
        console.warn(`[NDR T+30m SMS Warning] ${claimed.shipmentId}:`, err.message);
      }
    }

    // 2. T+4h Seller escalation (no buyer response after WhatsApp + SMS)
    const sellerCandidates = await Shipment.find({
      ndrStatus: { $in: activeStates },
      status: { $nin: terminalStates },
      ndrLastAttemptAt: { $lte: fourHoursAgo },
      $or: [
        { ndrSellerEscalatedAt: { $exists: false } },
        { ndrSellerEscalatedAt: null }
      ]
    }).limit(25);

    for (const s of sellerCandidates) {
      const claimed = await Shipment.findOneAndUpdate(
        {
          _id: s._id,
          ndrStatus: { $in: activeStates },
          $or: [{ ndrSellerEscalatedAt: { $exists: false } }, { ndrSellerEscalatedAt: null }]
        },
        { $set: { ndrSellerEscalatedAt: new Date() } },
        { new: true }
      );
      if (!claimed || !claimed.senderId) continue;

      const rec = getSmartNdrRecommendation(claimed);
      try {
        await createNotification(
          claimed.senderId,
          'warning',
          `Call Buyer Required — NDR ${claimed.shipmentId}`,
          `No buyer response after 4h (Attempt ${claimed.ndrAttemptCount || 1}, ${rec.bucket.replace(/_/g, ' ')}). ${rec.reason}`,
          'shipping',
          claimed.shipmentId
        );
        summary.sellerEscalations += 1;
      } catch (err) {
        console.warn(`[NDR T+4h Escalation Warning] ${claimed.shipmentId}:`, err.message);
      }
    }
  } catch (err) {
    console.warn('[NDR Escalation Sweep Warning]:', err.message);
  }

  return summary;
}

module.exports = {
  classifyDeliveryFailure,
  classifyNdrReasonBucket,
  buildNdrResolutionUrl,
  resolveNdrProvider,
  getSmartNdrRecommendation,
  dispatchCourierNdrAction,
  handleTrackingFailureEvent,
  runNdrEscalationSweep
};
