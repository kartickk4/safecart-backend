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
    const PRE_PICKUP_STATUSES = ['Awaiting Payment', 'Pending Pickup'];
    const TERMINAL_STATES = ['Delivered', 'Released', 'Cancelled', 'Returned & Refunded', 'Refunded'];

    // Extract optional Order ID / AWB token from commands like "CANCEL SPL-1234-X" or "TRACK SPL-1234-X"
    const extractOrderToken = (rawText, prefixRegex) => {
      const remainder = rawText.replace(prefixRegex, '').trim();
      const firstToken = remainder.split(/\s+/)[0] || '';
      return /^[A-Za-z0-9_-]{4,40}$/.test(firstToken) ? firstToken.toUpperCase() : '';
    };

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

    // 3. Keyword: Confirm or Delivered (always links to Buyer Portal!)
    if (lower === 'confirm' || lower === 'received' || lower === 'delivered') {
      let confirmLink = `${buyerPortalUrl}/delivery-confirm`;
      let orderLine = '';
      if (Shipment && raw10Digits.length === 10) {
        const buyerMatches = await Shipment.find({
          receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
          status: { $in: ['Delivered', 'Out for Delivery', 'In Transit'] }
        })
          .sort({ deliveredAt: -1, updatedAt: -1 })
          .limit(3);

        if (buyerMatches.length === 1) {
          confirmLink = `${buyerPortalUrl}/delivery-confirm?id=${buyerMatches[0].shipmentId}`;
          orderLine = `Order: *${buyerMatches[0].shipmentId}*\n\n`;
        } else if (buyerMatches.length > 1) {
          orderLine = `Your active orders:\n` +
            buyerMatches.map(s => `• *${s.shipmentId}* — ${s.status}`).join('\n') + `\n\n`;
        }
      }

      const reply =
        `✅ *Delivery Verification*\n\n` +
        orderLine +
        `To confirm delivery and inspect your parcel safely, open your buyer portal link or scan the secure QR label inside your package box:\n\n` +
        `🔗 ${confirmLink}\n\n` +
        `Once confirmed, delivery is verified and the order payout is released to the seller.`;
      await sendWhatsAppReply(from, reply);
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
      `✅ Send *CONFIRM* — Sign off delivery & release payment\n` +
      `💬 Send *HELP* — Customer care & dispute assistance\n\n` +
      `🌐 Buyer Portal: ${buyerPortalUrl}`;

    await sendWhatsAppReply(from, defaultGreeting);

  } catch (err) {
    console.error('[WhatsApp Webhook] Processing error:', err.message);
  }
});

module.exports = router;
