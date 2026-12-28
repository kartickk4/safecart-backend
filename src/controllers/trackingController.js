const Shipment = require('../models/Shipment');
const CarrierJourney = require('../models/CarrierJourney');
const User = require('../models/User');
const WalletTransaction = require('../models/WalletTransaction');
const { createNotification } = require('../services/notification');
const { cacheManager } = require('../services/cacheManager');
const carrierTracking = require('../services/carrierTracking');
const { recordTransaction } = require('../services/walletService');
const axios = require('axios');

const TRACKING_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
const trackingSyncCooldowns = new Map();

const shouldSyncTrackingOnRead = async (awbKey) => {
  if (!awbKey || awbKey === 'N/A') return false;
  const clean = String(awbKey).trim().toUpperCase();
  try {
    const { redisClient, isConnected } = require('../config/redis');
    if (redisClient && isConnected()) {
      const acquired = await redisClient.set(`tracking_sync:${clean}`, '1', 'EX', 300, 'NX');
      return Boolean(acquired);
    }
  } catch (_) { }

  const now = Date.now();
  const prev = trackingSyncCooldowns.get(clean);
  if (prev && (now - prev) < TRACKING_SYNC_COOLDOWN_MS) {
    return false;
  }
  if (trackingSyncCooldowns.size > 5000) {
    for (const [k, ts] of trackingSyncCooldowns) {
      if (now - ts >= TRACKING_SYNC_COOLDOWN_MS) trackingSyncCooldowns.delete(k);
    }
  }
  trackingSyncCooldowns.set(clean, now);
  return true;
};


/**
 * Helper: Find receiver user by exact or normalized phone number
 */
const findReceiverUser = async (phone) => {
  if (!phone) return null;
  const sanitized = String(phone).replace(/\D/g, '').slice(-10);
  const phoneFilter = sanitized
    ? { $or: [{ phone }, { phone: sanitized }, { phone: `+91${sanitized}` }, { phone: `91${sanitized}` }] }
    : { phone };
  // Strict role isolation: prefer the Buyer (Receiver) document when phone is shared across roles
  let receiver = await User.findOne({ ...phoneFilter, role: 'Receiver' });
  if (!receiver) {
    receiver = await User.findOne(phoneFilter);
  }
  return receiver;
};



/**
 * @desc    Get tracking journey details by AWB code or Shipment ID
 * @route   GET /api/v1/tracking/:awb
 * @access  Public
 *
 * Implements:
 * 1. PII Sanitization: Never exposes customer phone, address, or payment details publicly.
 * 2. Safe 3-Minute caching for public tracking milestones.
 * 3. Cache stampede protection.
 */
const getTrackingByAwb = async (req, res) => {
  const { awb } = req.params;
  const cleanAwb = String(awb || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,64}$/.test(cleanAwb)) {
    return res.status(400).json({ error: 'Invalid AWB or Shipment ID format.' });
  }

  try {
    const cacheKey = cacheManager.generateKey('tracking:milestones', { awb: cleanAwb });
    const isCached = cacheManager.memoryStore.has(cacheKey);

    const trackingData = await cacheManager.getOrSet(cacheKey, async () => {
      const shipment = await Shipment.findOne({
        $or: [{ awbCode: cleanAwb }, { shipmentId: cleanAwb }]
      }).select('shipmentId awbCode carrierSlug carrierName status city createdAt ndrStatus ndrReason ndrAttemptCount ndrBuyerChosenSlot');

      let journey = await CarrierJourney.findOne({
        $or: [{ awbCode: cleanAwb }, { shipmentId: cleanAwb }]
      });

      // On-Demand Real-Time Fetch: If milestones are empty or missing, fetch live from carrier
      const targetAwb = (shipment && shipment.awbCode) || cleanAwb;
      const targetSlug = (shipment && shipment.carrierSlug) || 'delhivery';
      const hasMilestones = journey && journey.milestones && journey.milestones.length > 0;

      if (!hasMilestones && targetAwb && targetAwb !== 'N/A' && (await shouldSyncTrackingOnRead(targetAwb))) {
        try {
          const trackData = await carrierTracking.getTrackingDetails(targetSlug, targetAwb);
          if (trackData && trackData.activities && trackData.activities.length > 0) {
            if (!journey) {
              journey = new CarrierJourney({
                shipmentId: shipment ? shipment.shipmentId : cleanAwb,
                awbCode: targetAwb,
                courierName: (trackData.courierName || targetSlug).toUpperCase(),
                milestones: []
              });
            }
            journey.milestones = trackData.activities.map(act => ({
              status: act.status || act.activity,
              location: act.location || 'Logistics Facility',
              detail: act.activity || `Status: ${act.status}`,
              time: act.date ? new Date(act.date) : new Date()
            }));
            if (trackData.courierName) journey.courierName = trackData.courierName;
            await journey.save();
          }
        } catch (syncErr) {
          console.warn('[ON-DEMAND TRACKING SYNC]:', syncErr.message);
        }
      }

      if (!shipment && !journey) {
        return null;
      }

      // Safe Public Tracking Payload (Zero PII, no personal contact numbers, no payment secrets)
      return {
        awb: cleanAwb,
        shipmentId: shipment ? shipment.shipmentId : (journey ? journey.shipmentId : null),
        status: shipment ? shipment.status : (journey ? journey.courierName : 'In Transit'),
        courierName: (journey && journey.courierName) || (shipment && shipment.carrierName) || 'Carrier Partner',
        carrierSlug: shipment ? shipment.carrierSlug : 'delhivery',
        route: shipment?.city || 'Inter-city Transit',
        ndrStatus: shipment?.ndrStatus || 'None',
        ndrReason: shipment?.ndrReason || '',
        ndrAttemptCount: shipment?.ndrAttemptCount || 0,
        ndrBuyerChosenSlot: shipment?.ndrBuyerChosenSlot || '',
        milestones: journey ? journey.milestones : [],
        lastUpdated: new Date().toISOString()
      };
    }, 180, { tags: [`tracking:${cleanAwb}`, 'tracking:public'] });

    if (!trackingData) {
      return res.status(404).json({ error: 'Tracking info not found for provided AWB or Shipment ID' });
    }

    res.setHeader('X-Cache', isCached ? 'HIT' : 'MISS');
    res.setHeader('X-Cache-Key', cacheKey);
    res.setHeader('Cache-Control', 'public, max-age=180');
    res.json(trackingData);
  } catch (error) {
    console.error('Get Tracking Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Receive simulated tracking webhook updates
 * @route   POST /api/v1/tracking/webhook/carrier-tracking
 * @access  Public
 */
/**
 * Verify carrier webhook secret so unauthenticated callers cannot spoof delivery or debit wallets.
 */
function isAuthorizedCarrierWebhook(req, { billing = false } = {}) {
  const configuredSecret = billing
    ? process.env.CARRIER_BILLING_WEBHOOK_SECRET
    : (process.env.CARRIER_WEBHOOK_SECRET || process.env.SHIPROCKET_WEBHOOK_TOKEN);
  if (!configuredSecret) return false;
  const authHeader = String(req.headers.authorization || '').trim();
  let authToken = '';
  if (/^Bearer\s+/i.test(authHeader)) {
    authToken = authHeader.replace(/^Bearer\s+/i, '').trim();
  } else if (/^Token\s+/i.test(authHeader)) {
    authToken = authHeader.replace(/^Token\s+/i, '').trim();
  } else if (authHeader) {
    authToken = authHeader;
  }
  const supplied = String(
    req.headers['x-webhook-secret'] ||
    req.headers['x-api-key'] ||
    req.headers['x-shiprocket-token'] ||
    authToken ||
    ''
  ).trim();
  if (!supplied) return false;
  const crypto = require('crypto');
  const suppliedBuf = Buffer.from(supplied, 'utf8');
  const expectedBuf = Buffer.from(configuredSecret, 'utf8');
  if (suppliedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(suppliedBuf, expectedBuf);
}

const TERMINAL_SHIPMENT_STATES = ['Released', 'Completed', 'Cancelled', 'Refunded', 'Returned & Refunded'];
const MAX_WEBHOOK_DEBIT_INR = 25000;

const handleWebhook = async (req, res) => {
  if (!isAuthorizedCarrierWebhook(req)) {
    return res.status(401).json({ error: 'Unauthorized carrier webhook request' });
  }
  const { awb, status, current_status, location, activities } = req.body || {};

  // Supports standard fields, Delhivery Scan-Push default payload (Shipment.AWB / Shipment.Status.*),
  // Delhivery Tracking API (Waybill / Status / Scans), and Shiprocket (awb / awb_code / current_status / scans)
  const dlShipment = req.body?.Shipment || null;
  const dlStatusObj = dlShipment?.Status || req.body?.Status || null;
  const awbCode = awb ||
    dlShipment?.AWB ||
    req.body?.awb_code ||
    req.body?.awbCode ||
    req.body?.Waybill ||
    req.body?.waybill ||
    req.body?.tracking_number;
  const trackingStatus = status ||
    current_status ||
    dlStatusObj?.Status ||
    req.body?.current_status ||
    'In Transit';
  const resolvedLocation = location ||
    dlStatusObj?.StatusLocation ||
    'Sorting Facility';
  const resolvedDetail = dlStatusObj?.Instructions ||
    `Status updated via webhook to: ${String(trackingStatus || 'Update')}`;
  const resolvedScanTime = dlStatusObj?.StatusDateTime
    ? new Date(dlStatusObj.StatusDateTime)
    : new Date();

  try {
    // Allow Shiprocket / NimbusPost webhook verification & test pings (any payload without AWB) after auth check
    if (!awbCode) {
      return res.status(200).json({ success: true, message: 'Carrier webhook verified and active' });
    }

    const shipment = await Shipment.findOne({ awbCode });
    if (!shipment) {
      console.warn(`[TRACKING WEBHOOK] Received update for untracked AWB: ${awbCode}`);
      return res.status(200).json({ message: 'Acknowledged: untracked AWB' });
    }

    // Update CarrierJourney milestones
    let journey = await CarrierJourney.findOne({ awbCode });
    if (!journey) {
      journey = new CarrierJourney({
        shipmentId: shipment.shipmentId,
        awbCode,
        courierName: shipment.carrierSlug ? shipment.carrierSlug.toUpperCase() : "Carrier Partner",
        milestones: []
      });
    }

    if (activities && Array.isArray(activities)) {
      journey.milestones = activities.slice(-200).map(act => ({
        status: String(act?.status || act?.activity || 'In Transit'),
        location: String(act?.location || 'Hub'),
        detail: String(act?.activity || act?.detail || `Status: ${act?.status || 'Update'}`),
        time: act?.date ? new Date(act.date) : (act?.time ? new Date(act.time) : new Date())
      }));
    } else if (req.body?.Scans && Array.isArray(req.body.Scans)) {
      // Delhivery Webhook Scans payload (capped at 200 latest entries)
      journey.milestones = req.body.Scans.slice(-200).map(scan => {
        const d = scan?.ScanDetail || {};
        return {
          status: String(d.Scan || scan?.StatusType || 'In Transit'),
          location: String(d.ScannedLocation || 'Logistics Hub'),
          detail: String(d.Instructions || d.Comment || d.Scan || 'Status update'),
          time: d.ScanDateTime ? new Date(d.ScanDateTime) : new Date()
        };
      });
    } else {
      journey.milestones.push({
        status: String(trackingStatus || 'In Transit'),
        location: String(resolvedLocation),
        detail: String(resolvedDetail),
        time: resolvedScanTime
      });
    }
    await journey.save();

    // Map status string to escrow stages (never regress terminal shipments)
    let newStatus = shipment.status;
    let newStage = shipment.escrowStage;
    const isTerminal = TERMINAL_SHIPMENT_STATES.includes(shipment.status);

    const statusStr = String(trackingStatus || '').toLowerCase();
    const isExternalCancel = !isTerminal && /\bcancel(l?ed|lation)?\b/i.test(statusStr);
    if (isExternalCancel) {
      console.log(`[TRACKING WEBHOOK] Carrier reported shipment ${shipment.shipmentId} cancelled (${trackingStatus}) -> triggering auto-cancel & wallet refund.`);
      try {
        const escrow = require('../services/escrow');
        await escrow.cancelEscrow(
          shipment.shipmentId,
          null,
          `Auto-cancelled from carrier dashboard (${trackingStatus})`
        );
        return res.json({ status: 'success', action: 'auto_cancelled', shipmentId: shipment.shipmentId });
      } catch (cancelErr) {
        console.warn('[TRACKING WEBHOOK AUTO-CANCEL warning]:', cancelErr.message);
      }
    }

    const ndrService = require('../services/ndrService');
    const failureKind = isTerminal ? null : ndrService.classifyDeliveryFailure(statusStr);
    if (failureKind) {
      console.log(`[TRACKING WEBHOOK] Courier reported shipment ${shipment.shipmentId} exception (${trackingStatus}) -> routing to NDR/RTO engine.`);
      try {
        await ndrService.handleTrackingFailureEvent(shipment, trackingStatus);
      } catch (ndrErr) {
        console.warn('[TRACKING WEBHOOK NDR/RTO warning]:', ndrErr.message);
      }
    } else if (!isTerminal && statusStr.includes('delivered')) {
      newStatus = 'Delivered';
      newStage = Math.max(shipment.escrowStage || 0, 5);
      if (shipment.ndrStatus && shipment.ndrStatus !== 'None' && shipment.ndrStatus !== 'Resolved') {
        shipment.ndrStatus = 'Resolved';
      }
    } else if (!isTerminal && statusStr.includes('out for delivery')) {
      newStatus = 'Out for Delivery';
      newStage = Math.max(shipment.escrowStage || 0, 4);
    } else if (!isTerminal && (statusStr.includes('transit') || statusStr.includes('picked') || statusStr.includes('shipped'))) {
      newStatus = 'In Transit';
      newStage = Math.max(shipment.escrowStage || 0, 4);
    } else if (!isTerminal && statusStr.includes('pending')) {
      newStatus = 'Pending Pickup';
      newStage = Math.max(shipment.escrowStage || 0, 3);
    }

    // Check if the webhook payload also includes a weight discrepancy or billing adjustment debit
    const rawBillingAmount = req.body?.differential_amount ?? req.body?.differentialAmount ?? req.body?.debit_amount ?? req.body?.billing_amount;
    if (rawBillingAmount !== undefined && !isNaN(Number(rawBillingAmount)) && Number(rawBillingAmount) > 0 && Number(rawBillingAmount) <= MAX_WEBHOOK_DEBIT_INR) {
      const extraDebit = parseFloat(Number(rawBillingAmount).toFixed(2));
      const reportedWeight = parseFloat(req.body?.applied_weight || req.body?.billed_weight || req.body?.actual_weight || 0);
      const externalTxnId = req.body?.transaction_id || req.body?.txn_id || req.body?.invoice_id || `WH_TRACK_${awbCode}_${extraDebit}`;
      const idempotencyKey = `carrier_debit_${externalTxnId}`;
      let claimedTx = null;
      try {
        claimedTx = await WalletTransaction.create({
          userId: shipment.senderId,
          type: 'debit',
          amount: extraDebit,
          source: 'weight_discrepancy',
          description: `Courier weight adjustment debit for AWB ${awbCode} (${shipment.shipmentId})`,
          paymentGateway: 'system',
          gatewayPaymentId: externalTxnId,
          idempotencyKey,
          balanceBefore: 0,
          balanceAfter: 0,
          status: 'processing',
          metadata: {
            shipmentId: shipment.shipmentId,
            awbCode,
            extraDebit,
            reportedWeight,
            declaredWeight: shipment.parcelWeight
          }
        });
      } catch (dupErr) {
        if (dupErr?.code === 11000) {
          claimedTx = null;
        } else {
          throw dupErr;
        }
      }
      if (claimedTx) {
        const updatedSeller = await User.findOneAndUpdate(
          { _id: shipment.senderId },
          { $inc: { walletBalance: -extraDebit } },
          { new: true }
        );
        if (updatedSeller) {
          const balAfter = parseFloat((Number(updatedSeller.walletBalance) || 0).toFixed(2));
          const balBefore = parseFloat((balAfter + extraDebit).toFixed(2));
          await WalletTransaction.updateOne(
            { _id: claimedTx._id },
            { $set: { balanceBefore: balBefore, balanceAfter: balAfter, status: 'success' } }
          );

          shipment.weightDiscrepancyCharge = parseFloat(((shipment.weightDiscrepancyCharge || 0) + extraDebit).toFixed(2));
          if (reportedWeight > 0) shipment.courierReportedWeightKg = reportedWeight;
          shipment.weightDisputeStatus = 'Disputed';
          await shipment.save();

          await createNotification(
            updatedSeller._id,
            'payment',
            `Weight Discrepancy Debit: -₹${extraDebit.toFixed(2)} (${shipment.shipmentId})`,
            `Courier scanned higher weight (${reportedWeight}kg vs ${shipment.parcelWeight || 0.5}kg declared) on AWB ${awbCode}. Exact debit of ₹${extraDebit.toFixed(2)} applied to your wallet.`,
            'payment'
          );
        }
      }
    }

    if (newStatus !== shipment.status || newStage !== shipment.escrowStage) {
      shipment.status = newStatus;
      shipment.escrowStage = newStage;
      await shipment.save();

      console.log(`[TRACKING WEBHOOK] Shipment ${shipment.shipmentId} updated to: ${newStatus}`);

      await createNotification(
        shipment.senderId,
        'local_shipping',
        `Logistics Update: ${newStatus} — ${shipment.shipmentId}`,
        `Your shipment status is: ${newStatus}. Location: ${location || 'Hub'}.`,
        'shipping'
      );

      const receiver = await findReceiverUser(shipment.receiverPhone);
      if (receiver) {
        await createNotification(
          receiver._id,
          'local_shipping',
          `Logistics Update: ${newStatus} — ${shipment.shipmentId}`,
          `Your shipment status is: ${newStatus}. Location: ${location || 'Hub'}.`,
          'shipping'
        );

        if (newStage === 5 || newStatus === 'Delivered') {
          await createNotification(
            receiver._id,
            'inventory_2',
            `Parcel Delivered — Action Required: Confirm Parcel`,
            `Your parcel ${shipment.shipmentId} has been delivered. Please inspect and confirm the parcel.`,
            'confirmed',
            shipment.shipmentId,
            'CONFIRM_PARCEL'
          );
        }
      }
    }

    // Instantly invalidate tracking milestones cache for both AWB and Shipment ID
    await cacheManager.invalidateTag(`tracking:${awbCode}`);
    await cacheManager.invalidateTag(`tracking:${shipment.shipmentId}`);
    await cacheManager.invalidateTag('admin:analytics');
    await cacheManager.invalidatePattern(`tracking:milestones:*${awbCode}*`);
    await cacheManager.invalidatePattern(`tracking:milestones:*${shipment.shipmentId}*`);

    res.json({ message: 'Webhook processed successfully' });
  } catch (error) {
    console.error('Webhook Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Receive carrier billing, weight adjustment, and extra charge webhooks
 *          Directly and automatically debits the exact amount to the exact paisa from the seller's wallet
 * @route   POST /api/v1/tracking/webhook/billing (or /:carrier)
 * @access  Public (courier webhook)
 */
const handleBillingWebhook = async (req, res) => {
  if (!isAuthorizedCarrierWebhook(req, { billing: true })) {
    return res.status(401).json({ error: 'Unauthorized billing webhook request' });
  }
  try {
    const rawAwb = req.body?.awb || req.body?.awbCode || req.body?.waybill || req.body?.Waybill || req.body?.airway_bill || '';
    const awbCode = typeof rawAwb === 'string' ? rawAwb.trim() : '';
    if (!awbCode) {
      return res.status(400).json({ error: 'Awb code is required in billing webhook payload' });
    }

    const rawAmount = req.body?.differential_amount ?? req.body?.differentialAmount ?? req.body?.debit_amount ?? req.body?.debitAmount ?? req.body?.charged_amount ?? req.body?.billing_amount ?? req.body?.rto_charge ?? req.body?.amount ?? req.body?.extra_charge ?? 0;
    const exactAmount = parseFloat(Number(rawAmount).toFixed(2));

    if (isNaN(exactAmount) || exactAmount <= 0) {
      return res.status(200).json({ message: 'Acknowledged: no chargeable debit amount specified in webhook' });
    }
    if (exactAmount > MAX_WEBHOOK_DEBIT_INR) {
      return res.status(400).json({ error: 'Billing adjustment exceeds safety threshold; manual review required.' });
    }

    const rawType = (req.body?.charge_type || req.body?.chargeType || req.body?.event || req.body?.type || req.body?.reason || '').toLowerCase();
    let source = 'freight_deduction';
    if (rawType.includes('weight') || req.body?.applied_weight || req.body?.excess_weight || req.body?.declared_weight) {
      source = 'weight_discrepancy';
    } else if (rawType.includes('rto')) {
      source = 'rto_freight';
    } else if (rawType.includes('oda')) {
      source = 'oda_surcharge';
    }

    const reportedWeight = parseFloat(req.body?.applied_weight || req.body?.appliedWeight || req.body?.billed_weight || req.body?.chargedWeight || req.body?.actual_weight || req.body?.weight_kg || 0);

    const shipment = await Shipment.findOne({ awbCode });
    if (!shipment) {
      console.warn(`[BILLING WEBHOOK] AWB not found: ${awbCode}`);
      return res.status(200).json({ message: 'Acknowledged: shipment not found for AWB' });
    }

    const seller = await User.findById(shipment.senderId);
    if (!seller) {
      return res.status(404).json({ error: 'Seller not found for this shipment' });
    }

    // Atomic idempotency claim BEFORE wallet debit so concurrent deliveries cannot double-debit
    const externalTxnId = req.body?.transaction_id || req.body?.txn_id || req.body?.invoice_id || `${awbCode}_${source}_${exactAmount}`;
    const idempotencyKey = `carrier_debit_${externalTxnId}`;
    let claimedTx;
    try {
      claimedTx = await WalletTransaction.create({
        userId: seller._id,
        type: 'debit',
        amount: exactAmount,
        source,
        description: `${source === 'weight_discrepancy' ? 'Weight discrepancy charge' : source === 'rto_freight' ? 'RTO return freight' : 'Courier billing adjustment'} for AWB ${awbCode} (${shipment.shipmentId})`,
        paymentGateway: 'system',
        gatewayPaymentId: externalTxnId,
        idempotencyKey,
        balanceBefore: 0,
        balanceAfter: 0,
        status: 'processing',
        metadata: {
          shipmentId: shipment.shipmentId,
          awbCode,
          carrier: req.params.carrier || shipment.carrierSlug,
          chargedAmount: exactAmount,
          reportedWeight,
          declaredWeight: shipment.parcelWeight,
          timestamp: new Date().toISOString()
        }
      });
    } catch (dupErr) {
      if (dupErr?.code === 11000) {
        return res.status(200).json({ message: 'Acknowledged: billing debit already processed', alreadyProcessed: true });
      }
      throw dupErr;
    }

    // Atomic debit from seller's wallet
    const updatedSeller = await User.findOneAndUpdate(
      { _id: seller._id },
      { $inc: { walletBalance: -exactAmount } },
      { new: true }
    );
    const balAfter = parseFloat((Number(updatedSeller?.walletBalance) || 0).toFixed(2));
    const balBefore = parseFloat((balAfter + exactAmount).toFixed(2));

    await WalletTransaction.updateOne(
      { _id: claimedTx._id },
      { $set: { balanceBefore: balBefore, balanceAfter: balAfter, status: 'success' } }
    );

    // Update shipment model
    if (source === 'weight_discrepancy') {
      shipment.weightDiscrepancyCharge = parseFloat(((shipment.weightDiscrepancyCharge || 0) + exactAmount).toFixed(2));
      if (reportedWeight > 0) shipment.courierReportedWeightKg = reportedWeight;
      shipment.weightDisputeStatus = 'Disputed';
    } else if (source === 'rto_freight') {
      shipment.undeliveredSupplierCharge = parseFloat(((shipment.undeliveredSupplierCharge || 0) + exactAmount).toFixed(2));
      if (!TERMINAL_SHIPMENT_STATES.includes(shipment.status)) {
        shipment.status = 'Undelivered';
      }
    }
    await shipment.save();

    // In-app notification to seller
    await createNotification(
      seller._id,
      'payment',
      `Courier Billing Debit: -₹${exactAmount.toFixed(2)} (${shipment.shipmentId})`,
      `Courier billed ₹${exactAmount.toFixed(2)} for ${source === 'weight_discrepancy' ? `weight discrepancy (${reportedWeight}kg billed vs ${shipment.parcelWeight || 0.5}kg declared)` : source === 'rto_freight' ? 'RTO return freight' : 'transit adjustment'} on AWB ${awbCode}. Debited from your wallet.`,
      'payment'
    );

    console.log(`[BILLING WEBHOOK] Debited ₹${exactAmount} from seller ${seller._id} for AWB ${awbCode} (${source}). Wallet balance: ₹${balBefore} -> ₹${balAfter}`);

    res.json({
      success: true,
      message: `₹${exactAmount.toFixed(2)} successfully debited from seller's wallet`,
      awbCode,
      shipmentId: shipment.shipmentId,
      debitedAmount: exactAmount,
      newWalletBalance: balAfter
    });
  } catch (error) {
    console.error('[BILLING WEBHOOK Error]:', error);
    res.status(500).json({ error: 'Failed to process courier billing webhook' });
  }
};

/**
 * @desc    Public parcel tracking with phone number verification (no login required)
 * @route   POST /api/v1/tracking/public or GET /api/v1/tracking/public
 * @access  Public
 */
const getPublicTracking = async (req, res) => {
  const rawTrackingId = req.body?.trackingId || req.query?.trackingId || req.body?.shipmentId || req.query?.shipmentId || req.body?.awb || req.query?.awb || '';
  const rawPhone = req.body?.phone || req.query?.phone || '';
  if (typeof rawTrackingId !== 'string' || typeof rawPhone !== 'string') {
    return res.status(400).json({ error: 'Invalid trackingId or phone format.' });
  }
  const trackingId = rawTrackingId.trim();
  const phone = rawPhone.trim();

  if (!trackingId) {
    return res.status(400).json({ error: 'Shipment ID or AWB Tracking code is required.' });
  }

  if (!phone) {
    return res.status(400).json({ error: 'Registered mobile number is required to verify ownership.' });
  }

  try {
    // 1. Find shipment (escape regex special chars to prevent wildcard/ReDoS matching)
    const safeTrackingId = trackingId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const shipment = await Shipment.findOne({
      $or: [
        { shipmentId: new RegExp(`^${safeTrackingId}$`, 'i') },
        { awbCode: new RegExp(`^${safeTrackingId}$`, 'i') }
      ]
    }).populate('senderId', 'fullName businessName phone email address');

    if (!shipment) {
      return res.status(404).json({
        error: `No parcel found matching "${trackingId}". Please check your Shipment ID or AWB code.`
      });
    }

    // 2. Verify Full 10-Digit Phone Number (Receiver phone or Sender phone)
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const receiverDigits = (shipment.receiverPhone || '').replace(/\D/g, '').slice(-10);
    const senderDigits = (shipment.senderId?.phone || '').replace(/\D/g, '').slice(-10);

    const isReceiverMatch = cleanPhone.length === 10 && receiverDigits.length === 10 && receiverDigits === cleanPhone;
    const isSenderMatch = cleanPhone.length === 10 && senderDigits.length === 10 && senderDigits === cleanPhone;

    if (!isReceiverMatch && !isSenderMatch) {
      return res.status(403).json({
        error: 'Phone verification failed. The provided phone number does not match this parcel. Please enter the buyer or seller mobile number associated with this order.'
      });
    }

    // 3. Fetch carrier journey
    let journey = await CarrierJourney.findOne({
      $or: [
        { shipmentId: shipment.shipmentId },
        { awbCode: shipment.awbCode || trackingId }
      ]
    });

    // On-demand live fetch if milestones are missing or empty
    if ((!journey || !journey.milestones || journey.milestones.length === 0) && shipment.awbCode && shipment.awbCode !== 'N/A' && (await shouldSyncTrackingOnRead(shipment.awbCode))) {
      try {
        const trackData = await carrierTracking.getTrackingDetails(shipment.carrierSlug || 'delhivery', shipment.awbCode);
        if (trackData && trackData.activities && trackData.activities.length > 0) {
          if (!journey) {
            journey = new CarrierJourney({
              shipmentId: shipment.shipmentId,
              awbCode: shipment.awbCode,
              courierName: (trackData.courierName || shipment.carrierSlug || 'DELHIVERY').toUpperCase(),
              milestones: []
            });
          }
          journey.milestones = trackData.activities.map(act => ({
            status: act.status || act.activity,
            location: act.location || 'Logistics Facility',
            detail: act.activity || `Status: ${act.status}`,
            time: act.date ? new Date(act.date) : new Date()
          }));
          if (trackData.courierName) journey.courierName = trackData.courierName;
          await journey.save();
        }
      } catch (syncErr) {
        console.warn('[PUBLIC ON-DEMAND TRACKING NOTE]:', syncErr.message);
      }
    }

    // 4. Live Telemetry placeholder (legacy generator removed)
    const telemetry = null;

    // Mask sensitive details
    const maskPhoneNum = (ph) => {
      if (!ph) return '';
      const digits = ph.replace(/\D/g, '');
      if (digits.length >= 10) {
        return `+91 ******${digits.slice(-4)}`;
      }
      return '******' + digits.slice(-2);
    };

    const maskFullName = (name) => {
      if (!name) return 'Customer';
      const parts = name.trim().split(' ');
      if (parts.length > 1) {
        return `${parts[0]} ${parts[1][0]}.`;
      }
      return parts[0];
    };

    const stageMap = {
      1: { label: 'Order Created', desc: 'Order initialized, awaiting payment confirmation.' },
      2: { label: 'Payment Verified', desc: 'Order payment verified and booked.' },
      3: { label: 'Packed & Ready for Pickup', desc: 'Seller has packaged parcel and scheduled courier pickup.' },
      4: { label: 'In Transit', desc: 'Courier is transporting parcel to destination.' },
      5: { label: 'Delivered', desc: 'Parcel reached destination. Awaiting buyer confirmation.' },
      6: { label: 'Inspection / Confirmed', desc: 'Delivery confirmed, order complete.' },
      7: { label: 'Order Completed', desc: 'Transaction completed safely.' }
    };

    const currentStageInfo = stageMap[shipment.escrowStage] || {
      label: shipment.status || 'Active',
      desc: 'Shipment managed under SecureKaro Delivery Protection.'
    };

    const publicData = {
      shipmentId: shipment.shipmentId,
      awbCode: shipment.awbCode || 'Pending Assignment',
      carrierSlug: shipment.carrierSlug || 'delhivery',
      courierName: shipment.carrierSlug ? shipment.carrierSlug.toUpperCase() : 'Carrier Partner',
      status: shipment.status,
      escrowStage: shipment.escrowStage,
      stageLabel: currentStageInfo.label,
      stageDesc: currentStageInfo.desc,
      amount: shipment.amount,
      description: shipment.description,
      city: shipment.city,
      pickupCarrier: shipment.pickupCarrier || (shipment.carrierSlug ? shipment.carrierSlug.toUpperCase() : 'Delhivery / Shiprocket'),
      pickupSlot: shipment.pickupSlot || '',
      pickupStatus: shipment.pickupStatus || 'Scheduled',
      receiverName: maskFullName(shipment.receiverName),
      receiverPhoneMasked: maskPhoneNum(shipment.receiverPhone),
      senderBusinessName: shipment.senderId?.businessName || shipment.senderId?.fullName || 'Verified Merchant',
      senderCity: shipment.senderId?.address?.city || '',
      parcelPhotoUrl: shipment.parcelPhotoUrl || '',
      photoReviewPaid: Boolean(shipment.photoReviewPaid),
      photoReviewRequested: Boolean(shipment.photoReviewRequested),
      returnAllowed: shipment.returnAllowed,
      returnStatus: shipment.returnStatus,
      ndrStatus: shipment.ndrStatus || 'None',
      ndrReason: shipment.ndrReason || '',
      ndrAttemptCount: shipment.ndrAttemptCount || 0,
      ndrBuyerChosenSlot: shipment.ndrBuyerChosenSlot || '',
      hasUpdatedAddress: Boolean(shipment.ndrBuyerUpdatedAddress),
      createdAt: shipment.createdAt,
      updatedAt: shipment.updatedAt,
      estimatedDeliveryDate: shipment.estimatedDeliveryDate || new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString()
    };

    const milestones = journey && journey.milestones && journey.milestones.length > 0
      ? journey.milestones
      : [
        {
          status: shipment.status || 'In Transit',
          location: shipment.city || 'Regional Logistics Hub',
          detail: `Parcel status is currently ${shipment.status || 'In Transit'}. Shipment verified and tracked.`,
          time: shipment.updatedAt || shipment.createdAt || new Date()
        }
      ];

    return res.json({
      success: true,
      shipment: publicData,
      journey: milestones,
      telemetry: telemetry || null
    });
  } catch (error) {
    console.error('Public Tracking Error:', error);
    return res.status(500).json({ error: 'Failed to retrieve tracking details. Please try again.' });
  }
};

/**
 * @desc    Poll Shiprocket for live delivery status by AWB
 * @route   GET /api/v1/tracking/shiprocket-status/:awb
 * @access  Private
 */
const getShiprocketDeliveryStatus = async (req, res) => {
  const { awb } = req.params;

  try {
    const shipment = await Shipment.findOne({
      $or: [{ awbCode: awb }, { shipmentId: awb }]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found.' });
    }

    const trackAwb = shipment.awbCode || awb;
    let newStatus = shipment.status;
    let newStage = shipment.escrowStage;
    let shiprocketRaw = null;

    // --- Attempt to fetch from Shiprocket API ---
    const SHIPROCKET_EMAIL = process.env.SHIPROCKET_EMAIL;
    const SHIPROCKET_PASSWORD = process.env.SHIPROCKET_PASSWORD;
    const SHIPROCKET_TOKEN = process.env.SHIPROCKET_TOKEN; // pre-configured token

    let authToken = SHIPROCKET_TOKEN || null;

    if (!authToken && SHIPROCKET_EMAIL && SHIPROCKET_PASSWORD) {
      try {
        const authRes = await axios.post('https://apiv2.shiprocket.in/v1/external/auth/login', {
          email: SHIPROCKET_EMAIL,
          password: SHIPROCKET_PASSWORD
        }, { timeout: 8000 });
        authToken = authRes.data?.token;
      } catch (authErr) {
        console.warn('[SHIPROCKET] Auth failed:', authErr.message);
      }
    }

    if (authToken && trackAwb && trackAwb !== 'N/A') {
      try {
        const srRes = await axios.get(
          `https://apiv2.shiprocket.in/v1/external/courier/track/awb/${trackAwb}`,
          {
            headers: { Authorization: `Bearer ${authToken}` },
            timeout: 8000
          }
        );
        const srData = srRes.data?.tracking_data;
        shiprocketRaw = srData || null;

        const currentStatus = (
          srData?.shipment_status_id ||
          srData?.current_status ||
          srData?.awb_assign_status ||
          ''
        ).toString().toLowerCase();

        const srStatus = srData?.current_status || '';

        if (currentStatus.includes('delivered') || srStatus.toLowerCase().includes('delivered')) {
          newStatus = 'Delivered';
          newStage = 5;
        } else if (
          currentStatus.includes('out for delivery') ||
          srStatus.toLowerCase().includes('out for delivery')
        ) {
          newStatus = 'Out for Delivery';
          newStage = 4;
        } else if (
          currentStatus.includes('transit') ||
          currentStatus.includes('picked') ||
          currentStatus.includes('shipped')
        ) {
          newStatus = 'In Transit';
          newStage = 4;
        }

        // Save updated status to DB if changed
        if (newStatus !== shipment.status || newStage !== shipment.escrowStage) {
          shipment.status = newStatus;
          shipment.escrowStage = newStage;
          await shipment.save();
          console.log(`[SHIPROCKET POLL] ${shipment.shipmentId} updated to: ${newStatus}`);

          if (newStatus === 'Delivered') {
            const receiver = await findReceiverUser(shipment.receiverPhone);
            if (receiver) {
              await createNotification(
                receiver._id,
                'inventory_2',
                `Parcel Delivered — Action Required: Confirm Parcel`,
                `Your parcel ${shipment.shipmentId} has been delivered. Please inspect and confirm the parcel within 24 hours.`,
                'confirmed',
                shipment.shipmentId,
                'CONFIRM_PARCEL'
              );
            }
          }
        }
      } catch (srErr) {
        console.warn('[SHIPROCKET] Status fetch failed:', srErr.message);
        // Non-fatal: return current DB status
      }
    }

    return res.json({
      success: true,
      shipmentId: shipment.shipmentId,
      awbCode: shipment.awbCode,
      status: newStatus,
      escrowStage: newStage,
      shiprocketData: shiprocketRaw
    });
  } catch (error) {
    console.error('[SHIPROCKET POLL] Error:', error);
    return res.status(500).json({ error: 'Failed to fetch delivery status.' });
  }
};

module.exports = {
  getTrackingByAwb,
  handleWebhook,
  handleBillingWebhook,
  getPublicTracking,
  getShiprocketDeliveryStatus
};
