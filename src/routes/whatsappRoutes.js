const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many webhook requests.' }
});

/**
 * GET /api/v1/whatsapp/webhook
 * Meta calls this to verify the webhook URL during setup.
 * It sends: hub.mode=subscribe, hub.verify_token, hub.challenge
 * We must echo back hub.challenge if the verify_token matches.
 */
router.get('/webhook', webhookLimiter, (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const WA_VERIFY_TOKEN = process.env.WA_VERIFY_TOKEN;
  if (!WA_VERIFY_TOKEN) {
    console.error('[WhatsApp Webhook] WA_VERIFY_TOKEN is not configured');
    return res.sendStatus(503);
  }

  if (mode === 'subscribe' && token === WA_VERIFY_TOKEN) {
    console.log('[WhatsApp Webhook] Verification successful ✅');
    const safeChallenge = String(challenge || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return res.status(200).type('text/plain').send(safeChallenge);
  }

  console.warn('[WhatsApp Webhook] Verification failed — token mismatch');
  return res.sendStatus(403);
});

const crypto = require('crypto');
const axios = require('axios');
const path = require('path');
const fs = require('fs');

function loadModel(name) {
  const p1 = path.resolve(__dirname, '..', 'models', name);
  const p2 = path.resolve(process.cwd(), 'src', 'models', name);
  if (fs.existsSync(p1 + '.js')) return require(p1);
  if (fs.existsSync(p2 + '.js')) return require(p2);
  try { return require(`../models/${name}`); } catch {}
  return null;
}

const Shipment = loadModel('Shipment');

/**
 * Helper to dispatch outbound WhatsApp replies
 */
const sendWhatsAppReply = async (toPhone, replyBody) => {
  const WA_TOKEN = process.env.WHATSAPP_TOKEN;
  const WA_PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!WA_TOKEN || !WA_PHONE_ID) {
    console.warn('[WhatsApp Bot] Outbound message skipped: WHATSAPP_TOKEN or WHATSAPP_PHONE_NUMBER_ID not set.');
    return;
  }

  try {
    await axios.post(
      `https://graph.facebook.com/v21.0/${WA_PHONE_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        to: toPhone,
        type: 'text',
        text: { body: replyBody }
      },
      {
        headers: {
          Authorization: `Bearer ${WA_TOKEN}`,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );
    console.log('[WhatsApp Bot Reply] Successfully sent message to:', toPhone);
  } catch (err) {
    console.error('[WhatsApp Bot Reply Error] Failed to send message:', toPhone, err.response?.data?.error?.message || err.message);
  }
};

/**
 * Validates Meta WhatsApp Webhook X-Hub-Signature-256 HMAC
 */
const verifyMetaSignature = (req) => {
  const signature = req.headers['x-hub-signature-256'];
  const appSecret = process.env.META_APP_SECRET;
  if (!appSecret) {
    if (process.env.NODE_ENV !== 'production' && process.env.ALLOW_UNSIGNED_WHATSAPP_WEBHOOK === 'true') {
      return true;
    }
    console.error('[WhatsApp Security] META_APP_SECRET is not configured. Rejecting webhook request.');
    return false;
  }
  if (!signature || !signature.startsWith('sha256=')) return false;

  try {
    const signatureHash = signature.slice(7);
    const expectedHash = crypto
      .createHmac('sha256', appSecret)
      .update(req.rawBody || JSON.stringify(req.body))
      .digest('hex');

    const sigBuf = Buffer.from(signatureHash, 'hex');
    const expBuf = Buffer.from(expectedHash, 'hex');
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
  } catch {
    return false;
  }
};

// Bounded in-memory replay guard for WhatsApp message IDs (10-minute TTL)
const processedWaMessages = new Map();
const WA_REPLAY_TTL_MS = 10 * 60 * 1000;
function isDuplicateWaMessage(messageId) {
  if (!messageId) return false;
  const now = Date.now();
  const prev = processedWaMessages.get(messageId);
  if (prev && now - prev < WA_REPLAY_TTL_MS) return true;
  if (processedWaMessages.size > 5000) {
    for (const [id, ts] of processedWaMessages) {
      if (now - ts >= WA_REPLAY_TTL_MS) processedWaMessages.delete(id);
    }
  }
  processedWaMessages.set(messageId, now);
  return false;
}

/**
 * POST /api/v1/whatsapp/webhook
 * Meta sends incoming buyer messages and delivery status updates here.
 * Always respond 200 immediately to avoid Meta retrying.
 */
router.post('/webhook', webhookLimiter, async (req, res) => {
  if (!verifyMetaSignature(req)) {
    console.warn('[WhatsApp Webhook] Rejected: Invalid X-Hub-Signature-256 HMAC');
    return res.status(403).json({ error: 'Invalid webhook signature' });
  }

  // Always acknowledge immediately (Meta requires < 20s response)
  res.sendStatus(200);

  try {
    const body = req.body;
    if (body.object !== 'whatsapp_business_account') return;

    const message = body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!message || isDuplicateWaMessage(message.id)) return;

    const from = message.from; // e.g. "916289817321"
    const text = (
      message.text?.body ||
      message.button?.payload ||
      message.button?.text ||
      message.interactive?.button_reply?.id ||
      message.interactive?.button_reply?.title ||
      ''
    ).trim();
    const lower = text.toLowerCase();
    const raw10Digits = from.replace(/\D/g, '').slice(-10);

    console.log(`[WhatsApp Incoming] From +${from}: "${text}"`);

    const buyerPortalUrl = (process.env.BUYER_PORTAL_URL || 'https://buyer.securekaro.in').trim().replace(/\/+$/, '');
    const escapeRegex = (val) => String(val || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sanitizedDigits = escapeRegex(raw10Digits);
    const phoneMatchFilter = raw10Digits.length === 10
      ? {
          $or: [
            { receiverPhone: { $regex: sanitizedDigits, $options: 'i' } },
            { senderPhone: { $regex: sanitizedDigits, $options: 'i' } }
          ]
        }
      : null;

    const ACTIVE_NDR_STATES = ['Failed_Attempt_1', 'Failed_Attempt_2', 'Failed_Attempt_3', 'Buyer_Rescheduled'];
    const PRE_PICKUP_STATUSES = ['Draft', 'Awaiting Payment', 'Pending Pickup', 'Ready to Ship', 'Ready to ship'];
    const TERMINAL_STATES = ['Delivered', 'Released', 'Cancelled', 'Returned & Refunded', 'Refunded'];

    // Extract optional Order ID / AWB token from commands like "CANCEL SPL-1234-X" or "TRACK SPL-1234-X"
    const extractOrderToken = (rawText, prefixRegex) => {
      const remainder = rawText.replace(prefixRegex, '').trim();
      const firstToken = remainder.split(/\s+/)[0] || '';
      return /^[A-Za-z0-9_-]{4,40}$/.test(firstToken) ? firstToken.toUpperCase() : '';
    };

    // 00. Post-Booking Buyer Address Confirmation (3 interactive buttons + text fallbacks)
    const addrConfirmBtn = text.match(/^ADDR_CONFIRM_([A-Za-z0-9_-]+)$/i);
    const addrFixBtn = text.match(/^ADDR_FIX_([A-Za-z0-9_-]+)$/i);
    const addrCancelBtn = text.match(/^ADDR_CANCEL_([A-Za-z0-9_-]+)$/i);

    const isAddrConfirmCmd = Boolean(addrConfirmBtn) || /^(confirm address|address correct|yes confirm)\b/.test(lower);
    const isAddrFixCmd = Boolean(addrFixBtn) || /^(fix address|fix the address|change address|wrong address)\b/.test(lower);
    const isAddrCancelCmd = Boolean(addrCancelBtn) || /^(not me|no it'?s not me|no its not me|didn'?t order)\b/.test(lower);

    if (isAddrConfirmCmd || isAddrFixCmd || isAddrCancelCmd) {
      if (!Shipment || raw10Digits.length !== 10) {
        await sendWhatsAppReply(
          from,
          `⚠️ We could not verify your phone number. Please contact support@securekaro.in or reply *HELP*.`
        );
        return;
      }

      const explicitAddrId = (
        addrConfirmBtn?.[1] ||
        addrFixBtn?.[1] ||
        addrCancelBtn?.[1] ||
        extractOrderToken(text, /^(confirm address|address correct|yes confirm|fix the address|fix address|change address|wrong address|no it'?s not me|no its not me|not me|didn'?t order)\s*[:,-]?\s*/i)
      ).toUpperCase();

      const buyerPhoneFilter = { receiverPhone: { $regex: sanitizedDigits, $options: 'i' } };
      let target = null;
      if (explicitAddrId) {
        target = await Shipment.findOne({ ...buyerPhoneFilter, shipmentId: explicitAddrId });
      } else {
        target = await Shipment.findOne({
          ...buyerPhoneFilter,
          status: { $nin: TERMINAL_STATES }
        }).sort({ createdAt: -1 });
      }

      if (!target) {
        await sendWhatsAppReply(
          from,
          explicitAddrId
            ? `🔍 We could not find order *${explicitAddrId}* linked to +${raw10Digits}. Please check the Order ID or reply *HELP*.`
            : `ℹ️ No active order found on +${raw10Digits}. Reply *TRACK* to check your shipments or *HELP* for support.`
        );
        return;
      }

      // Button 1: Confirm Address
      if (isAddrConfirmCmd) {
        if (target.buyerAddressStatus !== 'Confirmed') {
          target.buyerAddressStatus = 'Confirmed';
          target.buyerAddressConfirmedAt = new Date();
          await target.save();
        }
        try {
          const { createNotification } = require('../services/notification');
          if (target.senderId) {
            await createNotification(
              target.senderId,
              'check-circle',
              `Address Confirmed by Buyer — ${target.shipmentId}`,
              `Buyer confirmed the delivery address on WhatsApp for order #${target.shipmentId}.`,
              'shipping',
              target.shipmentId
            );
          }
        } catch (_) {}

        await sendWhatsAppReply(
          from,
          `✅ *Address Confirmed — ${target.shipmentId}*\n\n` +
          `Thank you! Your delivery address has been verified and confirmed with the seller.\n\n` +
          `📍 *Live Tracking:*\n${buyerPortalUrl}/track?id=${target.shipmentId}\n\n` +
          `_Thank you for choosing SecureKaro Logistics._`
        );
        return;
      }

      // Button 2: Fix the Address
      if (isAddrFixCmd) {
        if (target.status === 'Cancelled' || TERMINAL_STATES.includes(target.status)) {
          await sendWhatsAppReply(
            from,
            `ℹ️ Order *${target.shipmentId}* is already *${target.status}* and its address can no longer be changed.\n\nFor help, email support@securekaro.in.`
          );
          return;
        }
        target.buyerAddressStatus = 'FixRequested';
        await target.save();

        await sendWhatsAppReply(
          from,
          `✏️ *Fix Delivery Address — ${target.shipmentId}*\n\n` +
          `Please reply to this message with your *corrected full address* (House/Flat No., Street, Landmark, City & Pincode).\n\n` +
          `_Example: Flat 4B, Lake View Apartments, Near Metro Gate 2, Kolkata 700029_`
        );
        return;
      }

      // Button 3: No it's not me, cancel
      if (isAddrCancelCmd) {
        if (target.status === 'Cancelled') {
          await sendWhatsAppReply(
            from,
            `ℹ️ Order *${target.shipmentId}* is already cancelled.`
          );
          return;
        }

        const alreadyPickedUp =
          target.pickupStatus === 'Picked Up' || !PRE_PICKUP_STATUSES.includes(target.status);

        if (alreadyPickedUp) {
          target.buyerAddressStatus = 'Denied';
          await target.save();

          try {
            const { createNotification } = require('../services/notification');
            if (target.senderId) {
              await createNotification(
                target.senderId,
                'alert-triangle',
                `URGENT: Buyer Denied Order — ${target.shipmentId}`,
                `Buyer tapped "Not Me / Cancel" on WhatsApp for #${target.shipmentId}, but it is already "${target.status}". Auto-cancel blocked — review immediately.`,
                'shipping',
                target.shipmentId
              );
            }
          } catch (_) {}

          await sendWhatsAppReply(
            from,
            `⚠️ *Cannot Auto-Cancel — ${target.shipmentId}*\n\n` +
            `This parcel is already *${target.status}* (picked up by the courier), so we cannot cancel it automatically.\n\n` +
            `We have urgently alerted the seller and flagged your request. Please email *support@securekaro.in* with Order ID *${target.shipmentId}* for immediate help.`
          );
          return;
        }

        // Pre-pickup: auto-cancel & refund seller wallet via escrow.cancelEscrow
        try {
          target.buyerAddressStatus = 'Denied';
          await target.save();

          const escrow = require('../services/escrow');
          await escrow.cancelEscrow(
            target.shipmentId,
            target.senderId || null,
            'Buyer tapped "Not Me / Cancel" on WhatsApp'
          );

          try {
            const { createNotification } = require('../services/notification');
            if (target.senderId) {
              await createNotification(
                target.senderId,
                'x-circle',
                `Order Cancelled by Buyer — ${target.shipmentId}`,
                `Buyer tapped "Not Me / Cancel" on WhatsApp before pickup for #${target.shipmentId}. Order cancelled and wallet refunded.`,
                'shipping',
                target.shipmentId
              );
            }
          } catch (_) {}

          await sendWhatsAppReply(
            from,
            `✅ *Order Cancelled — ${target.shipmentId}*\n\n` +
            `Sorry for the inconvenience! Since the parcel had not been picked up yet, we have cancelled order *${target.shipmentId}* and notified the seller.\n\n` +
            `If you still need help, email *support@securekaro.in*.`
          );
        } catch (cancelErr) {
          console.warn(`[WhatsApp Addr Deny Cancel Error] ${target.shipmentId}:`, cancelErr.message);
          await sendWhatsAppReply(
            from,
            `⚠️ We flagged order *${target.shipmentId}* as "not ordered by you", but automatic cancellation failed (${cancelErr.message}).\n\nPlease contact *support@securekaro.in* immediately.`
          );
        }
        return;
      }
    }

    // 00B. Capture free-text corrected address when buyer has an active FixRequested shipment
    const KNOWN_BOT_PREFIX = /^(track|status|help|support|agent|menu|hi|hello|hey|cancel|confirm|received|delivered|verify|return|apply return|returnotp|reattempt|re-attempt|reschedule|retry|fake|no call|didn'?t call|did not call|end|exit|bye|goodbye|close|done|thanks|thank you|thankyou|thx|ty|ok|okay|great|cool|got it|perfect)\b/i;
    const strippedFixAddress = text.replace(/^(update\s+)?address\s*[:,-]?\s*/i, '').trim();
    if (Shipment && raw10Digits.length === 10 && strippedFixAddress.length >= 8 && !KNOWN_BOT_PREFIX.test(lower)) {
      const fixPendingShipment = await Shipment.findOne({
        receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
        buyerAddressStatus: 'FixRequested',
        status: { $nin: TERMINAL_STATES }
      }).sort({ updatedAt: -1 });

      if (fixPendingShipment) {
        const cleanedAddress = strippedFixAddress.slice(0, 300);
        const previousAddress = fixPendingShipment.receiverAddress || '';
        fixPendingShipment.receiverAddress = cleanedAddress;
        fixPendingShipment.ndrBuyerUpdatedAddress = cleanedAddress;
        fixPendingShipment.buyerAddressStatus = 'Updated';
        fixPendingShipment.buyerAddressUpdatedAt = new Date();
        await fixPendingShipment.save();

        // Best-effort live carrier address push if AWB is already assigned
        if (fixPendingShipment.awbCode && fixPendingShipment.awbCode !== 'PENDING_DISPATCH') {
          try {
            const ndrService = require('../services/ndrService');
            await ndrService.dispatchCourierNdrAction(fixPendingShipment, {
              action: 'change_address',
              newAddress: cleanedAddress,
              phone: fixPendingShipment.receiverPhone,
              comments: 'Buyer updated delivery address via WhatsApp confirmation prompt'
            });
          } catch (carrierErr) {
            console.warn(`[WhatsApp Address Sync Warning] ${fixPendingShipment.shipmentId}:`, carrierErr.message);
          }
        }

        try {
          const { createNotification } = require('../services/notification');
          if (fixPendingShipment.senderId) {
            await createNotification(
              fixPendingShipment.senderId,
              'map-pin',
              `Buyer Updated Address — ${fixPendingShipment.shipmentId}`,
              `Buyer updated delivery address via WhatsApp for #${fixPendingShipment.shipmentId}.\nOld: "${previousAddress || 'N/A'}"\nNew: "${cleanedAddress}"`,
              'shipping',
              fixPendingShipment.shipmentId
            );
          }
        } catch (_) {}

        await sendWhatsAppReply(
          from,
          `📍 *Address Updated — ${fixPendingShipment.shipmentId}*\n\n` +
          `We've saved your new delivery address:\n_${cleanedAddress}_\n\n` +
          `The seller has been notified` +
          (fixPendingShipment.awbCode && fixPendingShipment.awbCode !== 'PENDING_DISPATCH'
            ? ` and we've sent the update request to the courier.`
            : ` before pickup.`) +
          `\n\n🔗 *Track Order:*\n${buyerPortalUrl}/track?id=${fixPendingShipment.shipmentId}`
        );
        return;
      }
    }

    // 0A. Command: CANCEL (strictly pre-pickup only; auto-pulls if 1 pending, asks for ID if many)
    const isCancelCmd = /^(cancel|cancel order)\b/.test(lower);
    if (isCancelCmd) {
      if (!Shipment || !phoneMatchFilter) {
        await sendWhatsAppReply(
          from,
          `⚠️ We could not verify your phone number for cancellation. Please contact support at support@securekaro.in or reply *HELP*.`
        );
        return;
      }

      const explicitId = extractOrderToken(text, /^(cancel order|cancel)\s*[:,-]?\s*/i);
      let candidates = [];

      if (explicitId) {
        const escapedId = escapeRegex(explicitId);
        const exactMatch = await Shipment.findOne({
          ...phoneMatchFilter,
          $or: [
            { shipmentId: explicitId },
            { awbCode: { $regex: `^${escapedId}$`, $options: 'i' } }
          ]
        });
        if (exactMatch) candidates = [exactMatch];
      } else {
        candidates = await Shipment.find({
          ...phoneMatchFilter,
          status: { $nin: ['Cancelled', 'Released', 'Returned & Refunded', 'Refunded', 'Undelivered'] }
        })
          .sort({ createdAt: -1 })
          .limit(6);
      }

      if (candidates.length === 0) {
        await sendWhatsAppReply(
          from,
          explicitId
            ? `🔍 We could not find order *${explicitId}* linked to +${raw10Digits}.\n\nPlease double-check your Order ID or contact support@securekaro.in.`
            : `ℹ️ No active order was found on +${raw10Digits} to cancel.\n\nIf you have an Order ID, reply:\n*CANCEL SPL-1234-X*\n\nOr reply *HELP* to reach support.`
        );
        return;
      }

      if (candidates.length > 1) {
        const listLines = candidates
          .slice(0, 5)
          .map(s => `• *${s.shipmentId}* — ${s.status}`)
          .join('\n');
        await sendWhatsAppReply(
          from,
          `📦 Multiple active orders found on your number:\n\n${listLines}\n\nPlease reply with the Order ID you want to cancel, e.g.:\n*CANCEL ${candidates[0].shipmentId}*`
        );
        return;
      }

      const target = candidates[0];
      const alreadyPickedUp =
        target.pickupStatus === 'Picked Up' || !PRE_PICKUP_STATUSES.includes(target.status);

      if (alreadyPickedUp) {
        await sendWhatsAppReply(
          from,
          `😔 *Sorry, Order Cannot Be Cancelled*\n\n` +
          `Order *${target.shipmentId}* has already been picked up (Status: *${target.status}*), so it can no longer be cancelled directly on WhatsApp.\n\n` +
          `Please contact our support team for help:\n` +
          `• *Email:* support@securekaro.in\n` +
          `• Or reply *HELP* to reach an agent.`
        );
        return;
      }

      try {
        const escrow = require('../services/escrow');
        await escrow.cancelEscrow(
          target.shipmentId,
          null,
          'Cancelled via WhatsApp before pickup'
        );
        await sendWhatsAppReply(
          from,
          `✅ *Order Cancelled — ${target.shipmentId}*\n\n` +
          `Since your parcel had not been picked up yet, order *${target.shipmentId}* has been cancelled.\n\n` +
          `Any eligible refund will be processed per our policy. For questions, reply *HELP* or email support@securekaro.in.`
        );
      } catch (cancelErr) {
        console.warn(`[WhatsApp Cancel Warning] ${target.shipmentId}:`, cancelErr.message);
        await sendWhatsAppReply(
          from,
          `😔 *Sorry, Order Could Not Be Cancelled*\n\n` +
          `Order *${target.shipmentId}* could not be cancelled automatically (${cancelErr.message}).\n\n` +
          `Please contact our support team at support@securekaro.in or reply *HELP*.`
        );
      }
      return;
    }

    // 0B. In-chat NDR Resolution (strictly matched to verified buyer phone + active NDR state)
    const isReattemptCmd = /^(reattempt|re-attempt|reschedule|retry|reattempt tomorrow|1)\b/.test(lower);
    const isFakeAttemptCmd = /^(fake|no call|didn'?t call|did not call|rider didn'?t call|2)\b/.test(lower);
    const isAddressCmd = /^(address|update address)\b/.test(lower);

    if (isReattemptCmd || isFakeAttemptCmd || isAddressCmd) {
      const rawAddressPayload = text
        .replace(/^(address|update address)\s*[:,-]?\s*/i, '')
        .trim()
        .slice(0, 300);

      if (!Shipment || raw10Digits.length !== 10) {
        await sendWhatsAppReply(
          from,
          `ℹ️ We could not verify an active failed delivery (NDR) for this number. Please reply *HELP* or contact support@securekaro.in.`
        );
        return;
      }

      const ndrMatches = await Shipment.find({
        receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
        ndrStatus: { $in: ACTIVE_NDR_STATES },
        status: { $nin: TERMINAL_STATES }
      })
        .sort({ ndrLastAttemptAt: -1, updatedAt: -1 })
        .limit(5);

      if (ndrMatches.length === 0) {
        if (isAddressCmd) {
          await sendWhatsAppReply(
            from,
            `ℹ️ *No Failed Delivery Pending*\n\n` +
            `There is currently no active NDR / failed delivery on +${raw10Digits} that needs an address update.\n\n` +
            `If your parcel is already in transit and you need to update the address, please contact support@securekaro.in or reply *HELP*.\n\n` +
            `Reply *TRACK* to check your latest order status.`
          );
        } else if (isFakeAttemptCmd) {
          await sendWhatsAppReply(
            from,
            `ℹ️ *No Failed Delivery Attempt Found*\n\n` +
            `There is currently no open delivery attempt (NDR) on +${raw10Digits} to report.\n\n` +
            `If a rider marked your parcel incorrectly, please share your Order ID with support@securekaro.in or reply *HELP*.`
          );
        } else {
          await sendWhatsAppReply(
            from,
            `ℹ️ *No Missed Delivery to Reattempt*\n\n` +
            `There is currently no pending failed delivery (NDR) on +${raw10Digits}.\n\n` +
            `Reply *TRACK* to check your latest parcel status or *HELP* to contact support.`
          );
        }
        return;
      }

      if (ndrMatches.length > 1) {
        const listLines = ndrMatches
          .map(s => `• *${s.shipmentId}* — ${s.ndrReason || s.ndrStatus}`)
          .join('\n');
        await sendWhatsAppReply(
          from,
          `⚠️ Multiple pending failed deliveries found on your number:\n\n${listLines}\n\n` +
          `Please open the link to resolve the exact order:\n${buyerPortalUrl}/track?id=${ndrMatches[0].shipmentId}&ndr=true`
        );
        return;
      }

      const ndrShipment = ndrMatches[0];

      // Address keyword without new address text -> guide buyer (never drop to menu)
      if (isAddressCmd && rawAddressPayload.length < 6) {
        await sendWhatsAppReply(
          from,
          `📍 *Update Delivery Address — ${ndrShipment.shipmentId}*\n\n` +
          `Please reply in one message like:\n` +
          `*ADDRESS Flat 12B, Near City Mall, City, Pincode*\n\n` +
          `Or tap to update directly:\n${buyerPortalUrl}/track?id=${ndrShipment.shipmentId}&ndr=true`
        );
        return;
      }

      const isFakeChoice = isFakeAttemptCmd;
      const chosenSlot = isFakeChoice
        ? 'Urgent Reattempt (Buyer reported no rider call)'
        : 'Tomorrow, 10:00 AM - 2:00 PM';

      ndrShipment.ndrStatus = 'Buyer_Rescheduled';
      ndrShipment.ndrBuyerActionTaken = isFakeChoice
        ? 'Fake_Attempt_Reported'
        : isAddressCmd
          ? 'Update_Address'
          : 'Reschedule_Delivery';
      ndrShipment.ndrBuyerChosenSlot = chosenSlot;
      if (isAddressCmd && rawAddressPayload.length >= 6) {
        ndrShipment.ndrBuyerUpdatedAddress = rawAddressPayload;
      }
      ndrShipment.ndrResolutionLoggedAt = new Date();
      await ndrShipment.save();

      // Dispatch instruction to live courier partner
      try {
        const ndrService = require('../services/ndrService');
        await ndrService.dispatchCourierNdrAction(ndrShipment, {
          action: isAddressCmd ? 'change_address' : 're-attempt',
          newAddress: isAddressCmd ? rawAddressPayload : '',
          phone: ndrShipment.receiverPhone,
          comments: isFakeChoice
            ? 'Urgent: buyer was available, reported courier did not call'
            : `Buyer rescheduled via WhatsApp for ${chosenSlot}`
        });
      } catch (dispatchErr) {
        console.warn('[WhatsApp NDR Dispatch Warning]:', dispatchErr.message);
      }

      // Notify seller in dashboard
      try {
        const { createNotification } = require('../services/notification');
        if (ndrShipment.senderId) {
          await createNotification(
            ndrShipment.senderId,
            'truck',
            isFakeChoice
              ? `URGENT: Fake Attempt Reported — ${ndrShipment.shipmentId}`
              : `NDR Resolved via WhatsApp — ${ndrShipment.shipmentId}`,
            isFakeChoice
              ? `Buyer reported they were available and rider didn't call for #${ndrShipment.shipmentId}. Urgent reattempt pushed.`
              : isAddressCmd
                ? `Buyer updated delivery address on WhatsApp: "${rawAddressPayload}" for #${ndrShipment.shipmentId}.`
                : `Buyer requested delivery reattempt tomorrow via WhatsApp for #${ndrShipment.shipmentId}.`,
            'shipping',
            ndrShipment.shipmentId
          );
        }
      } catch (_) {}

      if (isFakeChoice) {
        await sendWhatsAppReply(
          from,
          `🚨 *Thank You — Escalated for Urgent Reattempt*\n\n` +
          `We've flagged order *${ndrShipment.shipmentId}* as *"no rider call received"* and pushed an urgent reattempt request to the courier hub.`
        );
      } else if (isAddressCmd) {
        await sendWhatsAppReply(
          from,
          `📍 *Address Updated — ${ndrShipment.shipmentId}*\n\n` +
          `New address saved: _${rawAddressPayload}_\n\n` +
          `We've updated the seller and requested a reattempt with the courier partner.`
        );
      } else {
        await sendWhatsAppReply(
          from,
          `✅ *Reattempt Scheduled — ${ndrShipment.shipmentId}*\n\n` +
          `Slot: *${chosenSlot}*\n\n` +
          `Please keep your phone reachable. Track live:\n${buyerPortalUrl}/track?id=${ndrShipment.shipmentId}`
        );
      }
      return;
    }

    // 1. Keyword: Track or Status
    if (lower === 'track' || lower === 'status' || lower.startsWith('track ')) {
      let shipment = null;
      if (Shipment && phoneMatchFilter) {
        const explicitId = extractOrderToken(text, /^(track|status)\s*[:,-]?\s*/i);
        if (explicitId) {
          const escapedId = escapeRegex(explicitId);
          shipment = await Shipment.findOne({
            ...phoneMatchFilter,
            $or: [
              { shipmentId: explicitId },
              { awbCode: { $regex: `^${escapedId}$`, $options: 'i' } }
            ]
          });
        } else {
          shipment = await Shipment.findOne(phoneMatchFilter).sort({ createdAt: -1 });
        }
      }

      if (shipment) {
        const reply =
          `📦 *SecureKaro Parcel Status*\n\n` +
          `• *Order ID:* ${shipment.shipmentId}\n` +
          `• *Status:* ${shipment.status || 'In Transit'}\n` +
          `• *Courier:* ${shipment.carrierSlug ? shipment.carrierSlug.toUpperCase() : 'Delhivery'}\n` +
          `• *AWB Code:* ${shipment.awbCode || shipment.trackingId || 'Assigned on Dispatch'}\n` +
          `• *Order Value:* ₹${Number(shipment.amount || 0).toLocaleString('en-IN')}\n\n` +
          `🔗 *Live Real-Time Tracking:*\n${buyerPortalUrl}/track?id=${shipment.shipmentId}\n\n` +
          `_Protected by SecureKaro Delivery Protection_`;
        await sendWhatsAppReply(from, reply);
      } else {
        const reply =
          `🔍 We could not locate an active shipment matching mobile number +${raw10Digits}.\n\n` +
          `Please reply with your Order ID, e.g.:\n*TRACK SPL-1234-X*\n\n` +
          `Or track your shipment at: ${buyerPortalUrl}/track`;
        await sendWhatsAppReply(from, reply);
      }
      return;
    }

    // 2. Keyword: Help or Support
    if (lower === 'help' || lower === 'support' || lower === 'agent') {
      const reply =
        `🛡️ *SecureKaro Customer Support*\n\n` +
        `We're here to protect your orders and shipments!\n\n` +
        `• *Buyer Portal:* ${buyerPortalUrl}\n` +
        `• *Email:* support@securekaro.in\n` +
        `• *Dispute Redressal:* 24-hour verification window\n\n` +
        `Reply *TRACK* to check your latest parcel status.\n` +
        `Reply *MENU* to view all quick options.`;
      await sendWhatsAppReply(from, reply);
      return;
    }

    // 3A. Keyword: VERIFY <6-digit OTP> [CLOSE] (completes WhatsApp CONFIRM)
    const verifyMatch = lower.match(/^verify\s+(\d{6})(?:\s+(close|immediate))?\b/);
    if (verifyMatch) {
      if (!Shipment || raw10Digits.length !== 10) {
        await sendWhatsAppReply(from, `⚠️ Could not verify your phone number. Please try again or use ${buyerPortalUrl}/delivery-confirm`);
        return;
      }
      const otpInput = verifyMatch[1];
      const closeImmediately = Boolean(verifyMatch[2]);
      const pendingConfirm = await Shipment.findOne({
        receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
        waPendingAction: 'confirm'
      }).sort({ waOtpLastSentAt: -1, updatedAt: -1 });

      if (!pendingConfirm) {
        await sendWhatsAppReply(
          from,
          `ℹ️ No pending delivery confirmation OTP found on +${raw10Digits}.\n\nReply *CONFIRM* first to request a fresh OTP.`
        );
        return;
      }

      const waActionSvc = require('../services/whatsappActionService');
      const vRes = await waActionSvc.verifyActionOtp(pendingConfirm, {
        action: 'confirm',
        otp: otpInput,
        phone: from
      });

      if (!vRes.valid) {
        await sendWhatsAppReply(from, `❌ ${vRes.message}`);
        return;
      }

      try {
        const escrow = require('../services/escrow');
        const choice = closeImmediately ? 'confirm_and_close' : 'keep_open_24h';
        await escrow.confirmDelivery(
          pendingConfirm.shipmentId,
          pendingConfirm.receiverId || null,
          { choice }
        );
        const windowNote = closeImmediately
          ? 'The return window is now closed and the order payout has been released to the seller.'
          : 'Your 24-hour return window remains open in case you find any issue with the parcel.';
        await sendWhatsAppReply(
          from,
          `✅ *Delivery Confirmed — ${pendingConfirm.shipmentId}*\n\n` +
          `${windowNote}\n\n` +
          `🔗 View order:\n${buyerPortalUrl}/delivery-confirm?id=${pendingConfirm.shipmentId}`
        );
      } catch (confirmErr) {
        console.warn(`[WhatsApp Confirm Error] ${pendingConfirm.shipmentId}:`, confirmErr.message);
        await sendWhatsAppReply(
          from,
          `⚠️ Delivery OTP verified, but we could not complete confirmation (${confirmErr.message}).\n\nPlease open:\n${buyerPortalUrl}/delivery-confirm?id=${pendingConfirm.shipmentId}`
        );
      }
      return;
    }

    // 3B. Keyword: RETURNOTP <6-digit OTP> (completes WhatsApp RETURN)
    const returnOtpMatch = lower.match(/^returnotp\s+(\d{6})\b/);
    if (returnOtpMatch) {
      if (!Shipment || raw10Digits.length !== 10) {
        await sendWhatsAppReply(from, `⚠️ Could not verify your phone number. Please try again or use ${buyerPortalUrl}/delivery-confirm`);
        return;
      }
      const otpInput = returnOtpMatch[1];
      const pendingReturn = await Shipment.findOne({
        receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
        waPendingAction: 'return'
      }).sort({ waOtpLastSentAt: -1, updatedAt: -1 });

      if (!pendingReturn) {
        await sendWhatsAppReply(
          from,
          `ℹ️ No pending return OTP found on +${raw10Digits}.\n\nReply *RETURN* first to start a return request.`
        );
        return;
      }

      const waActionSvc = require('../services/whatsappActionService');
      const vRes = await waActionSvc.verifyActionOtp(pendingReturn, {
        action: 'return',
        otp: otpInput,
        phone: from
      });

      if (!vRes.valid) {
        await sendWhatsAppReply(from, `❌ ${vRes.message}`);
        return;
      }

      try {
        const escrow = require('../services/escrow');
        const returnType = vRes.returnType || 'full_refund';
        const returnReason = vRes.returnReason || 'Return requested via WhatsApp';
        await escrow.requestReturnEscrow(
          pendingReturn.shipmentId,
          pendingReturn.receiverId || null,
          returnReason,
          returnType
        );
        const typeLabel = returnType === 'replacement' ? 'Replacement' : 'Full Refund';
        const nextStep = returnType === 'full_refund'
          ? `Please add your bank/UPI refund details securely on the Buyer Portal:\n${buyerPortalUrl}/delivery-confirm?id=${pendingReturn.shipmentId}`
          : `Track your replacement & pickup status on the Buyer Portal:\n${buyerPortalUrl}/track?id=${pendingReturn.shipmentId}`;
        await sendWhatsAppReply(
          from,
          `↩️ *Return Request Submitted — ${pendingReturn.shipmentId}*\n\n` +
          `• *Type:* ${typeLabel}\n` +
          `• *Reason:* ${returnReason}\n\n` +
          `${nextStep}`
        );
      } catch (retErr) {
        console.warn(`[WhatsApp Return Error] ${pendingReturn.shipmentId}:`, retErr.message);
        await sendWhatsAppReply(
          from,
          `⚠️ Return OTP verified, but we could not submit the return (${retErr.message}).\n\nPlease contact support@securekaro.in or open:\n${buyerPortalUrl}/delivery-confirm?id=${pendingReturn.shipmentId}`
        );
      }
      return;
    }

    // 3C. Keyword: Confirm or Delivered (OTP-verified buyer delivery confirmation)
    if (lower === 'confirm' || lower === 'received' || lower === 'delivered' || lower.startsWith('confirm ')) {
      if (!Shipment || raw10Digits.length !== 10) {
        await sendWhatsAppReply(
          from,
          `✅ *Delivery Verification*\n\nOpen your buyer portal to confirm delivery:\n🔗 ${buyerPortalUrl}/delivery-confirm`
        );
        return;
      }

      const explicitId = extractOrderToken(text, /^(confirm|received|delivered)\s*[:,-]?\s*/i);
      let candidates = [];
      if (explicitId) {
        const match = await Shipment.findOne({
          receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
          shipmentId: explicitId
        });
        if (match) candidates = [match];
      } else {
        candidates = await Shipment.find({
          receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
          status: 'Delivered',
          deliveryConfirmed: { $ne: true },
          escrowStage: { $ne: -1 }
        })
          .sort({ deliveredAt: -1, updatedAt: -1 })
          .limit(5);
      }

      if (candidates.length === 0) {
        await sendWhatsAppReply(
          from,
          explicitId
            ? `🔍 Order *${explicitId}* was not found as a buyer order on +${raw10Digits}.\n\nOnly the buyer's mobile number on an order can confirm delivery.`
            : `ℹ️ No delivered order is currently awaiting confirmation on +${raw10Digits}.\n\n` +
              `If you already have a parcel link or QR code, confirm anytime on the Buyer Portal:\n🔗 ${buyerPortalUrl}/delivery-confirm`
        );
        return;
      }

      if (candidates.length > 1) {
        const listLines = candidates
          .map(s => `• *${s.shipmentId}* — ${s.status}`)
          .join('\n');
        await sendWhatsAppReply(
          from,
          `📦 Multiple delivered orders awaiting confirmation:\n\n${listLines}\n\nPlease reply with the Order ID, e.g.:\n*CONFIRM ${candidates[0].shipmentId}*`
        );
        return;
      }

      const target = candidates[0];
      if (target.deliveryConfirmed || target.status === 'Released') {
        await sendWhatsAppReply(
          from,
          `✅ Order *${target.shipmentId}* is already confirmed.\n\n🔗 ${buyerPortalUrl}/delivery-confirm?id=${target.shipmentId}`
        );
        return;
      }
      if (target.status !== 'Delivered') {
        await sendWhatsAppReply(
          from,
          `ℹ️ Order *${target.shipmentId}* is currently *${target.status}* and has not been delivered yet.\n\nOnce delivered, reply *CONFIRM ${target.shipmentId}* to verify with OTP.`
        );
        return;
      }

      const waActionSvc = require('../services/whatsappActionService');
      const otpRes = await waActionSvc.sendActionOtp(target, {
        action: 'confirm',
        phone: from
      });

      if (!otpRes.success) {
        await sendWhatsAppReply(
          from,
          `⚠️ ${otpRes.message}\n\nBuyer Portal: ${buyerPortalUrl}/delivery-confirm?id=${target.shipmentId}`
        );
        return;
      }

      if (otpRes.smsSent) {
        await sendWhatsAppReply(
          from,
          `🔐 *Confirm Delivery — ${target.shipmentId}*\n\n` +
          `We sent a 6-digit OTP via SMS to *${otpRes.maskedPhone}* (valid for 5 mins).\n\n` +
          `Reply with:\n` +
          `• *VERIFY <OTP>* — Confirm & keep 24h return window open\n` +
          `• *VERIFY <OTP> CLOSE* — Confirm & release payout immediately\n\n` +
          `Or confirm on the Buyer Portal:\n🔗 ${buyerPortalUrl}/delivery-confirm?id=${target.shipmentId}`
        );
      } else {
        await sendWhatsAppReply(
          from,
          `✅ *Confirm Delivery — ${target.shipmentId}*\n\n` +
          `SMS OTP is temporarily unavailable. Please confirm securely on the Buyer Portal or scan the QR label inside your box:\n\n` +
          `🔗 ${buyerPortalUrl}/delivery-confirm?id=${target.shipmentId}`
        );
      }
      return;
    }

    // 3D. Keyword: RETURN [ORDER_ID] or RETURN <1|2|3> <reason> (OTP-verified return flow)
    const isReturnCmd = /^(return|apply return|return order)\b/.test(lower);
    if (isReturnCmd) {
      if (!Shipment || raw10Digits.length !== 10) {
        await sendWhatsAppReply(
          from,
          `↩️ *Return Request*\n\nPlease apply on the Buyer Portal:\n🔗 ${buyerPortalUrl}/delivery-confirm`
        );
        return;
      }

      // Check if buyer provided option number & reason: e.g. "RETURN 1 Damaged item"
      const choiceMatch = text.match(/^(?:return|apply return|return order)\s+([123])(?:\s+([\s\S]+))?$/i);
      const selectedChoice = choiceMatch ? choiceMatch[1] : null;
      const reasonInput = choiceMatch && choiceMatch[2] ? choiceMatch[2].trim().slice(0, 250) : '';
      const explicitId = !selectedChoice
        ? extractOrderToken(text, /^(apply return|return order|return)\s*[:,-]?\s*/i)
        : '';

      let candidates = [];
      if (explicitId) {
        const match = await Shipment.findOne({
          receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
          shipmentId: explicitId
        });
        if (match) candidates = [match];
      } else {
        candidates = await Shipment.find({
          receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
          status: 'Delivered',
          returnAllowed: { $ne: false },
          returnWindowClosed: { $ne: true },
          returnRequested: { $ne: true }
        })
          .sort({ deliveredAt: -1, updatedAt: -1 })
          .limit(5);
      }

      // Filter out orders whose return window has already expired
      const nowMs = Date.now();
      const eligible = candidates.filter(s => {
        if (s.status !== 'Delivered') return false;
        if (s.returnAllowed === false) return false;
        if (s.returnWindowClosed === true || s.returnRequested === true) return false;
        if (s.returnWindowExpiresAt && new Date(s.returnWindowExpiresAt).getTime() <= nowMs) return false;
        return true;
      });

      if (eligible.length === 0) {
        const first = candidates[0];
        let why = `No delivered order is currently eligible for return on +${raw10Digits}.`;
        if (first) {
          if (first.returnAllowed === false) {
            why = `Returns are disabled by the seller for order *${first.shipmentId}*.`;
          } else if (first.returnRequested || first.status === 'Return Requested') {
            why = `A return request is already active for order *${first.shipmentId}*.`;
          } else if (first.returnWindowClosed || (first.returnWindowExpiresAt && new Date(first.returnWindowExpiresAt).getTime() <= nowMs)) {
            why = `The 24-hour return window for order *${first.shipmentId}* has already closed.`;
          } else if (first.status !== 'Delivered') {
            why = `Order *${first.shipmentId}* is currently *${first.status}*. Returns can only be requested after delivery.`;
          }
        }
        await sendWhatsAppReply(
          from,
          `ℹ️ *Cannot Start Return*\n\n${why}\n\nFor help, email support@securekaro.in or reply *HELP*.`
        );
        return;
      }

      if (eligible.length > 1) {
        const listLines = eligible
          .map(s => `• *${s.shipmentId}* — Delivered`)
          .join('\n');
        await sendWhatsAppReply(
          from,
          `📦 Multiple orders eligible for return:\n\n${listLines}\n\nPlease reply with the Order ID, e.g.:\n*RETURN ${eligible[0].shipmentId}*`
        );
        return;
      }

      const target = eligible[0];

      // Option 3 (partial discount) requires defect photo -> send Buyer Portal link directly
      if (selectedChoice === '3') {
        await sendWhatsAppReply(
          from,
          `📸 *Partial Discount Request — ${target.shipmentId}*\n\n` +
          `Partial discount requires uploading a clear photo of the product defect.\n\n` +
          `Please submit securely on the Buyer Portal:\n🔗 ${buyerPortalUrl}/delivery-confirm?id=${target.shipmentId}`
        );
        return;
      }

      // No option chosen yet -> show 3 options clearly
      if (!selectedChoice) {
        await sendWhatsAppReply(
          from,
          `↩️ *Start Return — ${target.shipmentId}*\n\n` +
          `Choose your return option and include a short reason:\n\n` +
          `• *RETURN 1 <reason>* — Full Refund\n` +
          `  _(e.g. RETURN 1 Damaged item)_\n` +
          `• *RETURN 2 <reason>* — Replacement\n` +
          `  _(e.g. RETURN 2 Wrong size)_\n` +
          `• *RETURN 3* — Partial Discount _(upload photo on portal)_`
        );
        return;
      }

      if (reasonInput.length < 3) {
        await sendWhatsAppReply(
          from,
          `Please include a short reason with your return option, e.g.:\n*RETURN ${selectedChoice} Damaged item*`
        );
        return;
      }

      const returnType = selectedChoice === '2' ? 'replacement' : 'full_refund';
      const waActionSvc = require('../services/whatsappActionService');
      const otpRes = await waActionSvc.sendActionOtp(target, {
        action: 'return',
        phone: from,
        returnType,
        returnReason: reasonInput
      });

      if (!otpRes.success) {
        await sendWhatsAppReply(
          from,
          `⚠️ ${otpRes.message}\n\nBuyer Portal: ${buyerPortalUrl}/delivery-confirm?id=${target.shipmentId}`
        );
        return;
      }

      if (otpRes.smsSent) {
        await sendWhatsAppReply(
          from,
          `🔐 *Verify Return — ${target.shipmentId}*\n\n` +
          `• *Type:* ${returnType === 'replacement' ? 'Replacement' : 'Full Refund'}\n` +
          `• *Reason:* ${reasonInput}\n\n` +
          `We sent a 6-digit OTP via SMS to *${otpRes.maskedPhone}* (valid for 5 mins).\n\n` +
          `Reply with:\n*RETURNOTP <6-digit OTP>*`
        );
      } else {
        await sendWhatsAppReply(
          from,
          `↩️ *Apply for Return — ${target.shipmentId}*\n\n` +
          `SMS OTP is temporarily unavailable. Please submit your return securely on the Buyer Portal:\n\n` +
          `🔗 ${buyerPortalUrl}/delivery-confirm?id=${target.shipmentId}`
        );
      }
      return;
    }

    // 3E. Explicit end-of-chat commands (clears any active OTP session & closes politely)
    const isExplicitEndCmd = /^(end|exit|bye|goodbye|close|close chat|end chat|stop chat|done)[!.\s]*$/.test(lower);
    if (isExplicitEndCmd) {
      let clearedSession = false;
      if (Shipment && raw10Digits.length === 10) {
        try {
          const result = await Shipment.updateMany(
            {
              receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
              waPendingAction: { $in: ['confirm', 'return'] }
            },
            {
              $set: {
                waPendingAction: '',
                waPendingReturnType: '',
                waPendingReturnReason: '',
                deliveryOtpHash: '',
                deliveryOtpUsed: true,
                returnOtpHash: '',
                returnOtpUsed: true
              }
            }
          );
          clearedSession = Boolean(result && result.modifiedCount > 0);
        } catch (clearErr) {
          console.warn('[WhatsApp End Chat Cleanup Warning]:', clearErr.message);
        }
      }

      const sessionNote = clearedSession
        ? `\n\nAny pending OTP verification has been cancelled for your security.`
        : '';
      await sendWhatsAppReply(
        from,
        `👋 *Chat Closed — Thank You!*\n\n` +
        `Thanks for using SecureKaro.${sessionNote}\n\n` +
        `Send *HI* or *MENU* anytime you need help again.`
      );
      return;
    }

    // 3F. Polite acknowledgements (never repeat the menu; keep any active OTP intact)
    const isCourtesyReply = /^(thanks|thank you|thankyou|thx|ty|ok|okay|great|cool|got it|perfect)[!.\s]*$/.test(lower);
    if (isCourtesyReply) {
      await sendWhatsAppReply(
        from,
        `🙏 You're welcome! Send *MENU* anytime if you need help with an order, or *END* to close.`
      );
      return;
    }

    // 4. Default / Menu Greeting
    const defaultGreeting =
      `👋 *Hello from SecureKaro!*\n` +
      `_India's Premier Logistics & Delivery Protection Platform_\n\n` +
      `How can we assist you today?\n\n` +
      `📦 Send *TRACK* — Check live parcel location & courier AWB\n` +
      `🔁 Send *REATTEMPT* — Reschedule a missed delivery\n` +
      `📍 Send *ADDRESS <new address>* — Update delivery address\n` +
      `🚨 Send *FAKE* — Report rider didn't call\n` +
      `↩️ Send *CANCEL* — Cancel order (before pickup only)\n` +
      `✅ Send *CONFIRM* — Confirm delivery (with OTP)\n` +
      `🔁 Send *RETURN* — Apply for return (with OTP)\n` +
      `💬 Send *HELP* — Customer care & dispute assistance\n` +
      `👋 Send *END* — Close this chat\n\n` +
      `🌐 Buyer Portal: ${buyerPortalUrl}`;

    await sendWhatsAppReply(from, defaultGreeting);

  } catch (err) {
    console.error('[WhatsApp Webhook] Processing error:', err.message);
  }
});

module.exports = router;
