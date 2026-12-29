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

    // 0. In-chat NDR Resolution (strictly matched to verified buyer phone + active NDR state)
    const isReattemptCmd = /^(reattempt|re-attempt|reschedule|retry|reattempt tomorrow|1)\b/.test(lower);
    const isFakeAttemptCmd = /^(fake|no call|didn'?t call|did not call|rider didn'?t call|2)\b/.test(lower);
    const isAddressCmd = /^(address|update address)\b/.test(lower);
    const isRtoCmd = /^(cancel|rto|refuse|cancel order|return|3)\b/.test(lower);

    if (Shipment && raw10Digits.length === 10 && (isReattemptCmd || isFakeAttemptCmd || isAddressCmd || isRtoCmd)) {
      const sanitizedDigits = raw10Digits.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const ACTIVE_NDR_STATES = ['Failed_Attempt_1', 'Failed_Attempt_2', 'Failed_Attempt_3', 'Buyer_Rescheduled'];
      const TERMINAL_STATES = ['Delivered', 'Released', 'Cancelled', 'Returned & Refunded', 'Refunded'];

      const ndrShipment = await Shipment.findOne({
        receiverPhone: { $regex: sanitizedDigits, $options: 'i' },
        ndrStatus: { $in: ACTIVE_NDR_STATES },
        status: { $nin: TERMINAL_STATES }
      }).sort({ ndrLastAttemptAt: -1, updatedAt: -1 });

      if (ndrShipment) {
        // Address keyword without new address text -> guide buyer
        const addressPayload = text.replace(/^(address|update address)\s*[:,-]?\s*/i, '').trim().slice(0, 300);
        if (isAddressCmd && addressPayload.length < 6) {
          await sendWhatsAppReply(
            from,
            `📍 *Update Delivery Address — ${ndrShipment.shipmentId}*\n\n` +
            `Please reply in one message like:\n` +
            `*ADDRESS Flat 12B, Near City Mall, Landmark...*\n\n` +
            `Or tap to update directly:\nhttps://securekaro.in/tracking?awb=${ndrShipment.shipmentId}&ndr=true`
          );
          return;
        }

        const isRtoChoice = isRtoCmd;
        const isFakeChoice = isFakeAttemptCmd;
        const chosenSlot = isRtoChoice
          ? 'Buyer requested RTO / Return'
          : (isFakeChoice ? 'Urgent Reattempt (Buyer reported no rider call)' : 'Tomorrow, 10:00 AM - 2:00 PM');

        ndrShipment.ndrStatus = isRtoChoice ? 'RTO_Initiated' : 'Buyer_Rescheduled';
        ndrShipment.ndrBuyerActionTaken = isRtoChoice
          ? 'Refuse_RTO'
          : isFakeChoice
            ? 'Fake_Attempt_Reported'
            : isAddressCmd
              ? 'Update_Address'
              : 'Reschedule_Delivery';
        ndrShipment.ndrBuyerChosenSlot = chosenSlot;
        if (isAddressCmd && addressPayload.length >= 6) {
          ndrShipment.ndrBuyerUpdatedAddress = addressPayload;
        }
        ndrShipment.ndrResolutionLoggedAt = new Date();
        await ndrShipment.save();

        // Dispatch instruction to live courier partner
        try {
          const ndrService = require('../services/ndrService');
          await ndrService.dispatchCourierNdrAction(ndrShipment, {
            action: isRtoChoice ? 'rto' : (isAddressCmd ? 'change_address' : 're-attempt'),
            newAddress: isAddressCmd ? addressPayload : '',
            phone: ndrShipment.receiverPhone,
            comments: isRtoChoice
              ? 'Buyer requested cancellation / RTO via WhatsApp'
              : isFakeChoice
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
              isRtoChoice ? 'cancel' : 'truck',
              isRtoChoice
                ? `NDR: Buyer Requested RTO — ${ndrShipment.shipmentId}`
                : isFakeChoice
                  ? `URGENT: Fake Attempt Reported — ${ndrShipment.shipmentId}`
                  : `NDR Resolved via WhatsApp — ${ndrShipment.shipmentId}`,
              isRtoChoice
                ? `Buyer replied on WhatsApp requesting return/cancellation for order #${ndrShipment.shipmentId}.`
                : isFakeChoice
                  ? `Buyer reported they were available and rider didn't call for #${ndrShipment.shipmentId}. Urgent reattempt pushed.`
                  : isAddressCmd
                    ? `Buyer updated delivery address on WhatsApp: "${addressPayload}" for #${ndrShipment.shipmentId}.`
                    : `Buyer requested delivery reattempt tomorrow via WhatsApp for #${ndrShipment.shipmentId}.`,
              'shipping',
              ndrShipment.shipmentId
            );
          }
        } catch (_) {}

        // Reply confirmation to buyer
        if (isRtoChoice) {
          await sendWhatsAppReply(
            from,
            `↩️ *Return / Cancellation Logged*\n\n` +
            `Order *${ndrShipment.shipmentId}* has been marked for Return to Origin (RTO). We've notified the seller and courier partner.`
          );
        } else if (isFakeChoice) {
          await sendWhatsAppReply(
            from,
            `🚨 *Thank You — Escalated for Urgent Reattempt*\n\n` +
            `We've flagged order *${ndrShipment.shipmentId}* as *"no rider call received"* and pushed an urgent reattempt request to the courier hub.`
          );
        } else if (isAddressCmd) {
          await sendWhatsAppReply(
            from,
            `📍 *Address Updated — ${ndrShipment.shipmentId}*\n\n` +
            `New address saved: _${addressPayload}_\n\n` +
            `We've updated the seller and requested a reattempt with the courier partner.`
          );
        } else {
          await sendWhatsAppReply(
            from,
            `✅ *Reattempt Scheduled — ${ndrShipment.shipmentId}*\n\n` +
            `Slot: *${chosenSlot}*\n\n` +
            `Please keep your phone reachable. Track live:\nhttps://securekaro.in/track?id=${ndrShipment.shipmentId}`
          );
        }
        return;
      }
    }

    // 1. Keyword: Track or Status
    if (lower === 'track' || lower === 'status' || lower.startsWith('track ')) {
      let shipment = null;
      if (Shipment) {
        const sanitizedDigits = raw10Digits.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        shipment = await Shipment.findOne({
          $or: [
            { receiverPhone: { $regex: sanitizedDigits, $options: 'i' } },
            { senderPhone: { $regex: sanitizedDigits, $options: 'i' } }
          ]
        }).sort({ createdAt: -1 });
      }

      if (shipment) {
        const reply = 
          `📦 *SecureKaro Parcel Status*\n\n` +
          `• *Order ID:* ${shipment.shipmentId}\n` +
          `• *Status:* ${shipment.status || 'In Transit'}\n` +
          `• *Courier:* ${shipment.carrierSlug ? shipment.carrierSlug.toUpperCase() : 'Delhivery'}\n` +
          `• *AWB Code:* ${shipment.awbCode || shipment.trackingId || 'Assigned on Dispatch'}\n` +
          `• *Protected Value:* ₹${Number(shipment.amount || 0).toLocaleString('en-IN')}\n\n` +
          `🔗 *Live Real-Time Tracking:*\nhttps://securekaro.in/track?id=${shipment.shipmentId}\n\n` +
          `_Protected by SecureKaro Escrow Protocol_`;
        await sendWhatsAppReply(from, reply);
      } else {
        const reply = 
          `🔍 We could not locate an active shipment matching mobile number +${raw10Digits}.\n\n` +
          `Please provide your order tracking ID directly, e.g.:\n*TRACK SPL-1234-X*\n\n` +
          `Or track your shipment at: https://securekaro.in`;
        await sendWhatsAppReply(from, reply);
      }
      return;
    }

    // 2. Keyword: Help or Support
    if (lower === 'help' || lower === 'support' || lower === 'agent') {
      const reply = 
        `🛡️ *SecureKaro Customer Support*\n\n` +
        `We're here to protect your orders and shipments!\n\n` +
        `• *Website:* https://securekaro.in\n` +
        `• *Email:* support@securekaro.in\n` +
        `• *Dispute Redressal:* 24-hour verification window\n\n` +
        `Reply *TRACK* to check your latest parcel status.\n` +
        `Reply *MENU* to view all quick options.`;
      await sendWhatsAppReply(from, reply);
      return;
    }

    // 3. Keyword: Confirm or Delivered
    if (lower === 'confirm' || lower === 'received' || lower === 'delivered') {
      const reply = 
        `✅ *Delivery Verification*\n\n` +
        `To confirm delivery and inspect your parcel safely, open your order link or scan the secure QR label inside your package box:\n\n` +
        `🔗 https://securekaro.in\n\n` +
        `Once confirmed, the escrow protection releases the order payout to the seller.`;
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
      `↩️ Send *CANCEL* — Decline parcel & request RTO\n` +
      `✅ Send *CONFIRM* — Sign off delivery & release payment\n` +
      `💬 Send *HELP* — Customer care & dispute assistance\n\n` +
      `🌐 Visit portal: https://securekaro.in`;

    await sendWhatsAppReply(from, defaultGreeting);

  } catch (err) {
    console.error('[WhatsApp Webhook] Processing error:', err.message);
  }
});

module.exports = router;
