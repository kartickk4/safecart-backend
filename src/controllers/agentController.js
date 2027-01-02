/**
 * agentController.js
 * Handles the AI Agent chat state machine, bulk Excel upload parsing,
 * carrier rate comparison, and auto-booking.
 */

const { v4: uuidv4 } = require('uuid');
const XLSX = require('xlsx');
const AgentSession = require('../models/AgentSession');
const BulkJob = require('../models/BulkJob');
const Shipment = require('../models/Shipment');
const User = require('../models/User');
const { getCarrierRates, getCarrierRatesAsync, getPincodeInfo, attachSmartBadges, getSmartRecommendation } = require('../services/carrierRateService');
const { autoScheduleCourierPickup } = require('../services/pickupService');
const { verifyAddressAndPredictRto } = require('../services/addressRtoService');
const { checkDelhiveryServiceability } = require('../services/delhiveryService');
const { sendBookingConfirmationWhatsApp } = require('../services/whatsappService');
const { createNotification } = require('../services/notification');
const { calculateServiceFee } = require('../utils/feeConfig');
const aiRouterService = require('../services/aiRouterService');

// ── Helpers ───────────────────────────────────────────────────────────────────

const generateShipmentId = () => {
  const crypto = require('crypto');
  const num = crypto.randomInt(1000, 10000);
  const entropy = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `SPL-${num}-${entropy}`;
};

const fmt = (n) => `₹${new Intl.NumberFormat('en-IN').format(n)}`;

/** Extract 10-digit Indian phone from freetext */
const extractPhone = (text) => {
  const digits = (text || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 10) return digits;
  return null;
};

/** Extract 6-digit pincode from freetext */
const extractPincode = (text) => {
  const match = (text || '').match(/\b\d{6}\b/);
  return match ? match[0] : null;
};

/** Extract weight from freetext (e.g. "1.5 kg", "500g", "2") */
const extractWeight = (text) => {
  const gramsMatch = text.match(/(\d+(?:\.\d+)?)\s*g(?:ram)?s?\b/i);
  if (gramsMatch) return parseFloat(gramsMatch[1]) / 1000;
  const kgMatch = text.match(/(\d+(?:\.\d+)?)\s*k(?:g|ilo)?s?\b/i);
  if (kgMatch) return parseFloat(kgMatch[1]);
  const numMatch = text.match(/^(\d+(?:\.\d+)?)/);
  if (numMatch) return parseFloat(numMatch[1]);
  return null;
};

/** Extract amount/price from freetext */
const extractAmount = (text) => {
  const match = (text || '').match(/(?:₹|rs\.?|inr\.?)?\s*(\d[\d,]*(?:\.\d{1,2})?)/i);
  if (match) return parseFloat(match[1].replace(/,/g, ''));
  return null;
};

/** Extract dimension (L×W×H in cm) from freetext */
const extractDimension = (text) => {
  const match = text.match(/(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)/i);
  if (match) return { l: parseFloat(match[1]), w: parseFloat(match[2]), h: parseFloat(match[3]) };
  return null;
};

/** Extract payment mode (prepaid vs cod) from freetext */
const extractPaymentMode = (text) => {
  const t = (text || '').toLowerCase().trim();
  if (t === '1' || t.includes('prepaid') || t.includes('online') || t.includes('advance') || t.includes('link') || t.includes('escrow') || t.includes('upi')) {
    return 'prepaid';
  }
  if (t === '2' || t.includes('cod') || t.includes('cash on delivery') || t.includes('cash') || t.includes('collect')) {
    return 'cod';
  }
  return null;
};

/** Is this a "yes" answer? */
const isYes = (text) => /^(yes|y|yeah|haan|ok|okay|sure|ha|enable|allow|on)/i.test(text.trim());
/** Is this a "no" answer? */
const isNo = (text) => /^(no|n|nope|nahi|disable|not|off|naa|final)/i.test(text.trim());

// ── Carrier Quote Formatting ──────────────────────────────────────────────────

const formatCarrierQuotes = (quotes) => {
  return quotes.map((q, i) => {
    const badge = q.isLowest ? ' 🏆 *Cheapest & Auto-Selected*' : '';
    return `${i + 1}. *${q.name}* — ${fmt(q.price)} · ${q.eta}${badge}`;
  }).join('\n');
};

const createFreshCollectedData = (user = {}) => ({
  ...(user?.address ? { senderAddress: user.address } : {}),
  weightKg: 0,
  amount: 0,
  paymentMode: '',
  returnAllowed: false,
  rtoProtectionEnabled: false
});

const findCarrierQuoteMatch = (quotes = [], rawMessage = '') => {
  if (!Array.isArray(quotes) || quotes.length === 0 || !rawMessage) return null;
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = norm(rawMessage);
  if (!target || target.length < 3) return null;

  return quotes.find(q => {
    const qName = norm(q.name);
    const qSlug = norm(q.slug);
    return qName === target ||
      qSlug === target ||
      (qName && (qName.includes(target) || target.includes(qName))) ||
      (qSlug && (qSlug.includes(target) || target.includes(qSlug)));
  }) || null;
};

const isReadyToConfirm = (d) => !!(
  d &&
  d.receiverName &&
  d.receiverPhone &&
  d.receiverAddress &&
  d.receiverPincode &&
  Number(d.weightKg) > 0 &&
  Number(d.amount) > 0 &&
  (d.paymentMode === 'cod' || d.paymentMode === 'prepaid')
);

const advanceToNextMissingStep = async (session, data, user, prefix = '') => {
  if (!data.receiverName) {
    session.step = STEPS.RECEIVER_NAME;
    return `${prefix}*What is the receiver's full name?*`;
  }
  if (!data.receiverPhone) {
    session.step = STEPS.RECEIVER_PHONE;
    return `${prefix}*What is their 10-digit WhatsApp/mobile number?*`;
  }
  if (!data.receiverAddress) {
    session.step = STEPS.RECEIVER_ADDRESS;
    return `${prefix}*What is their full delivery address?*\n_(Include house/flat, street, area, city)_`;
  }
  if (!data.receiverPincode) {
    session.step = STEPS.RECEIVER_PINCODE;
    return `${prefix}*What is the 6-digit destination pincode?*`;
  }
  if (!data.weightKg || Number(data.weightKg) <= 0 || !data.description || data.description === 'General Merchandise') {
    session.step = STEPS.PARCEL_DETAILS;
    if (!data.weightKg || Number(data.weightKg) <= 0) {
      return `${prefix}*Please tell me the parcel details:*\n• Parcel Weight? _(e.g. "0.5 kg" or "1.5 kg")_\n• Item Description? _(e.g. "Cotton Kurta")_\n• Dimensions optional _(e.g. "20x15x10 cm")_`;
    }
    return `${prefix}*What is the item/product inside this parcel?* _(Weight ${data.weightKg} kg already noted — e.g. "Cotton Kurta")_`;
  }
  if (!data.amount || Number(data.amount) <= 0) {
    session.step = STEPS.PARCEL_AMOUNT;
    return `${prefix}*What is the parcel value / order amount? (in ₹)*`;
  }
  if (data.paymentMode !== 'cod' && data.paymentMode !== 'prepaid') {
    session.step = STEPS.PAYMENT_MODE;
    return (
      `${prefix}*What is the payment mode?*\n\n` +
      `1. 💳 *Prepaid* — Courier fee paid from your SecureKaro Wallet, instant pickup\n` +
      `2. 🚚 *Cash on Delivery (COD)* — Courier collects ₹${data.amount} from buyer at delivery\n\n` +
      `_Tap *Prepaid* or *COD* below, or reply "1" or "2"._`
    );
  }

  const senderPincode = data.senderPincode || user.pincode || '110001';
  const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
  const isCod = data.paymentMode === 'cod';
  const quotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg, dims, false, isCod, data.amount, false);
  session.carrierQuotes = quotes;
  if (!session.selectedCarrier?.slug || !quotes.some(q => q.slug === session.selectedCarrier.slug)) {
    session.selectedCarrier = quotes[0];
  } else {
    session.selectedCarrier = quotes.find(q => q.slug === session.selectedCarrier.slug) || quotes[0];
  }
  session.step = STEPS.CONFIRMATION;
  return `${prefix}${buildSummaryConfirmation(session, data, user)}`;
};

const buildSummaryConfirmation = (session, data, user) => {
  const senderPincode = data.senderPincode || user.pincode || '110001';
  const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
  const quotes = (session.carrierQuotes && session.carrierQuotes.length > 0)
    ? session.carrierQuotes
    : getCarrierRates(senderPincode, data.receiverPincode, data.weightKg || 0.5, dims, false, data.paymentMode === 'cod', data.amount || 500, false);
  session.carrierQuotes = quotes;
  if (!session.selectedCarrier?.slug) {
    session.selectedCarrier = quotes[0];
  }
  const sel = session.selectedCarrier || quotes[0];
  const isCod = (data.paymentMode === 'cod');
  const modeText = isCod ? '🚚 Cash on Delivery (COD)' : '💳 Prepaid (Seller Wallet Freight)';
  const rtoText = isCod
    ? '⚠️ Not Available for COD (Prepaid Only)'
    : (data.rtoProtectionEnabled === true ? '🛡️ Enabled (₹40 Seller Relief)' : 'Off (Default)');

  const volWeight = parseFloat((((dims.length * dims.width * dims.height) / 5000)).toFixed(2));

  return (
    `📋 *Shipment Summary — Please Confirm:*\n\n` +
    `👤 *Receiver:* ${data.receiverName} (${data.receiverPhone})\n` +
    `📍 *Address:* ${data.receiverAddress}\n` +
    `📮 *Pincode:* ${data.receiverPincode}\n` +
    `📦 *Item:* ${data.description || 'Parcel'}\n` +
    `⚖️ *Weight:* ${data.weightKg} kg (Volumetric: ${volWeight} kg, Dims: ${dims.length}×${dims.width}×${dims.height} cm)\n` +
    `💰 *Amount:* ${fmt(data.amount)}\n` +
    `💳 *Payment Mode:* ${modeText}\n` +
    `🛡️ *RTO Protection:* ${rtoText}\n` +
    (() => {
      try {
        const audit = verifyAddressAndPredictRto({
          address: data.receiverAddress,
          pincode: data.receiverPincode,
          paymentMode: data.paymentMode,
          amount: data.amount,
          phone: data.receiverPhone
        });
        let extra = '\n🎯 *AI Address Quality & RTO Risk:* ' + audit.riskLabel + ' (' + audit.deliveryProbability + '% Delivery Success)\n';
        if (audit.missingElements && audit.missingElements.length > 0) {
          extra += '   ⚠️ *Note:* Missing ' + audit.missingElements.join(', ') + '\n';
        }
        extra += '   💡 *Advisory:* ' + audit.recommendation + '\n';
        return extra;
      } catch (_) { return ''; }
    })() +
    `↩️ *Returns:* ${data.returnAllowed === true ? 'Enabled (24h)' : 'Off (Final Sale)'}\n` +
    `🚚 *Carrier:* ${sel.name} — ${fmt(sel.price)} · ${sel.eta}\n\n` +
    (() => {
      if (!isCod) {
        return `*Note for Prepaid (Seller-Paid):*\n• Courier delivery fee (${fmt(sel.price)}) settled directly via your SecureKaro Wallet\n• Pickup is auto-scheduled immediately upon booking\n• No buyer payment link will be sent via WhatsApp or SMS ✅\n\n`;
      }
      const isShadowfax = /shadowfax/i.test(sel.name || sel.slug || '') || Boolean(sel.isDirectShadowfax);
      const codCharge = sel.codCharge !== undefined ? Number(sel.codCharge) : (isShadowfax ? 0 : 45);
      const codNote = isShadowfax || codCharge === 0 ? '₹0 Free with Shadowfax' : fmt(codCharge);
      return `*Note for COD:*\n• Courier collects ${fmt(data.amount)} cash/UPI from buyer at delivery\n• Courier fee (${fmt(sel.price)}) + COD handling (${codNote}) settled via your wallet\n• No buyer payment link will be sent ✅\n\n`;
    })() +
    `Tap an action pill below or type *"confirm"* to book, *"switch to cod"* / *"enable rto"* / *"enable return"* / *"edit"*.`
  );
};

// ── Step Definitions ─────────────────────────────────────────────────────────

const STEPS = {
  GREETING: 0,
  RECEIVER_NAME: 1,
  RECEIVER_PHONE: 2,
  RECEIVER_ADDRESS: 3,
  RECEIVER_PINCODE: 4,
  PARCEL_DETAILS: 5,
  PARCEL_AMOUNT: 6,
  PAYMENT_MODE: 7,
  RTO_PROTECTION: 8,
  RETURN_POLICY: 9,
  CARRIER_SELECTION: 10,
  CONFIRMATION: 11,
  DONE: 12
};

// ── Step Description Helper (for reminding user of in-progress bookings) ───────

const getStepDescription = (step) => {
  switch (step) {
    case STEPS.RECEIVER_NAME: return { name: 'Receiver Name', prompt: "receiver's full name" };
    case STEPS.RECEIVER_PHONE: return { name: 'Receiver Phone', prompt: "10-digit mobile number" };
    case STEPS.RECEIVER_ADDRESS: return { name: 'Delivery Address', prompt: "full delivery address" };
    case STEPS.RECEIVER_PINCODE: return { name: 'Delivery Pincode', prompt: "6-digit delivery pincode" };
    case STEPS.PARCEL_DETAILS: return { name: 'Parcel Details', prompt: "weight (e.g. 1.5 kg) and description" };
    case STEPS.PARCEL_AMOUNT: return { name: 'Parcel Value', prompt: "order amount in ₹" };
    case STEPS.PAYMENT_MODE: return { name: 'Payment Mode', prompt: "'1' for Prepaid or '2' for COD" };
    case STEPS.RTO_PROTECTION: return { name: 'RTO Protection', prompt: "'yes' or 'no'" };
    case STEPS.RETURN_POLICY: return { name: 'Return Policy', prompt: "'yes' or 'no'" };
    case STEPS.CARRIER_SELECTION: return { name: 'Carrier Selection', prompt: "carrier name or 'confirm'" };
    case STEPS.CONFIRMATION: return { name: 'Confirmation', prompt: "'confirm' to book or 'edit' to modify" };
    default: return { name: 'Shipment Details', prompt: 'details' };
  }
};

// ── Intelligent Query & Problem Solver Engine ─────────────────────────────────

const resolveIntelligentQuery = async (rawMessage, user, session) => {
  const msg = (rawMessage || '').trim();

  // 1. Initial Empty Greeting / Page Load
  if (!msg) {
    // If the user already has an active booking in progress with collected data, preserve it!
    if (session.step > STEPS.GREETING && (session.collectedData?.receiverName || session.collectedData?.receiverAddress || session.collectedData?.receiverPhone)) {
      const lastAgentMsg = session.messages && session.messages.length > 0
        ? [...session.messages].reverse().find(m => m.role === 'agent')
        : null;
      return {
        handled: true,
        reply: lastAgentMsg ? lastAgentMsg.content : `👋 Welcome back! Let's continue booking your shipment.`
      };
    }

    // Reset only for fresh sessions
    session.step = STEPS.GREETING;
    session.collectedData = createFreshCollectedData(user);
    session.isEditing = false;
    session.editingField = '';

    return {
      handled: true,
      reply:
        `### SecureKaro AI Copilot\n` +
        `I can help you book shipments, track parcels, and check wallet or protection details.\n\n` +
        `• **Book a Shipment** — Share parcel details in one message, or say \`Book shipment\` to go step-by-step\n` +
        `• **Live Tracking** — Ask \`track SPL-...\` or check your latest order status\n` +
        `• **Wallet & Payouts** — Ask \`what is my balance?\` for available and in-transit funds\n` +
        `• **Returns, RTO & Referrals** — Ask about replacement steps, RTO relief, or \`my referral code\`\n\n` +
        `What would you like to do next?`
    };
  }

  // 2. Cancel / Reset / Stop Booking
  if (/^(cancel|stop|abort|exit|quit|cancel booking|stop booking|reset booking)$/i.test(msg)) {
    if (session.step > STEPS.GREETING && session.step < STEPS.DONE) {
      session.step = STEPS.GREETING;
      session.collectedData = createFreshCollectedData(user);
      session.isEditing = false;
      session.editingField = '';
      return {
        handled: true,
        reply: `**Booking draft cancelled.**\n\nYou can track an order, check your wallet balance, or type \`Book shipment\` anytime to start fresh.`
      };
    }
  }

  // If the user is requesting to book or start a shipment, bypass conversational AI and let the booking state machine handle it directly!
  const cleanMsg = msg.replace(/[📦🚚🚀]/gu, '').toLowerCase().trim();
  const isBookingRequest = /^(book|send|create|new|start|dispatch)\b.*(shipment|parcel|order|courier|delivery|booking)/i.test(cleanMsg)
    || /^(book|send|start|new)$/i.test(cleanMsg)
    || cleanMsg.includes('book shipment')
    || cleanMsg.includes('book a new shipment');
  if (isBookingRequest) {
    return null;
  }

  let intelligentReply = null;

  // Detect conversational or nuanced questions (e.g. >6 words with ?/why/how or referencing a specific SPL-... shipment)
  // so broad static FAQ keyword templates do not hijack them before aiRouterService.answerMerchantQuery.
  const wordCount = msg.split(/\s+/).filter(Boolean).length;
  const hasQuestionMark = msg.includes('?');
  const hasNuancedQuestionWord = /\b(why|how|should|could|would|can\s+i|what\s+if|happened|reason|compare|difference|which\s+is\s+better)\b/i.test(msg);
  const splMatch = msg.match(/\b(SPL-\d+-[A-Z0-9]+)\b/i);
  const isNuancedQuery =
    (wordCount > 6 && (hasQuestionMark || hasNuancedQuestionWord || Boolean(splMatch))) ||
    (hasQuestionMark && hasNuancedQuestionWord && Boolean(splMatch));

  // 3. Live Tracking / Order Lookup
  const hasExplicitTrackingIntent = /\b(track|tracking|status of|where is my parcel|where is my order|courier status|delivery status|track package|track shipment)\b/i.test(msg);
  const isTrackingQuery = (splMatch && (!isNuancedQuery || hasExplicitTrackingIntent)) || hasExplicitTrackingIntent;

  if (isTrackingQuery) {
    let shipment;
    const orConds = [{ senderId: user._id }, { receiverId: user._id }];
    if (user.isPhoneVerified && user.phone) {
      const ten = String(user.phone).replace(/\D/g, '').slice(-10);
      if (ten.length === 10) {
        orConds.push({ receiverPhone: { $in: [ten, `+91${ten}`, `91${ten}`, user.phone.trim()] } });
      }
    }
    if (splMatch) {
      const searchId = splMatch[1].toUpperCase();
      shipment = await Shipment.findOne({ shipmentId: searchId, $or: orConds });
    } else {
      // Find latest shipment for this user (as sender or receiver)
      shipment = await Shipment.findOne({ $or: orConds }).sort({ createdAt: -1 });
    }

    if (!shipment) {
      intelligentReply = `🔍 *No Shipments Found:*\n\nI couldn't locate any matching shipment records in your account.\n\nType *"Book shipment"* to create your first verified delivery!`;
    } else {
      const s = shipment;
      const isCod = s.paymentMode === 'cod';
      const stageNames = {
        1: 'Awaiting Payment',
        2: 'Payment Secured',
        3: 'In Transit / Pickup Scheduled',
        4: 'Delivered (24h Inspection Window)',
        5: 'Funds Released to Seller',
        6: 'Disputed / In Review'
      };
      const stageText = stageNames[s.escrowStage] || s.status;

      let card =
        `📦 *Live Shipment Telemetry — ${s.shipmentId}*\n\n` +
        `• *Current Status:* *${s.status}* (${stageText})\n` +
        `• *Receiver:* ${s.receiverName} (${s.receiverPhone})\n` +
        `• *Destination:* ${s.city || s.receiverPincode || 'In Transit'}\n` +
        `• *Item & Value:* ${s.description || 'General Merchandise'} — ${fmt(s.amount)} (${isCod ? '🚚 COD' : '💳 Prepaid (Delivery Protected)'})\n` +
        `• *Carrier Partner:* ${s.carrierSlug ? s.carrierSlug.toUpperCase() : 'Delhivery'} | *AWB:* \`${s.awbCode || 'Pending Pickup'}\`\n`;

      if (s.pickupSlot) {
        card += `• *Pickup Window:* ${s.pickupSlot}\n`;
      }

      if (s.status === 'Awaiting Payment' && s.paymentLink) {
        card += `\n🔗 *Buyer Payment Link:*\n${s.paymentLink}\n_(Buyer can pay via UPI or card to secure order payment)_\n`;
      }

      if (s.returnStatus && s.returnStatus !== 'None') {
        card += `\n↩️ *Return/Replacement Status:* *${s.returnStatus}*\n`;
        if (s.returnType === 'replacement') {
          card +=
            `🔄 *4-Step Replacement Milestones:*\n` +
            `• Step 1: Buyer Request — ✅ Verified\n` +
            `• Step 2: Reverse Pickup — ${s.replacementPickupAwbCode ? '✅ (' + s.replacementPickupAwbCode + ')' : '⏳ Scheduled'}\n` +
            `• Step 3: Seller Inspection — ${s.oldItemReceivedBySupplier ? '✅ Confirmed by Merchant' : '⏳ Awaiting Old Parcel Delivery'}\n` +
            `• Step 4: New Parcel Delivery — ${s.replacementDelivered ? '✅ Delivered to Buyer' : (s.replacementItemDispatched ? '🚚 In Transit' : 'Pending Old Parcel Inspection')}\n`;
        } else if (s.returnType === 'partial_discount') {
          card += `• Defect Discount Offered: ₹${s.discountOfferedAmount || 0} (${s.discountAccepted ? '✅ Accepted by Buyer' : 'Pending Buyer Acceptance'})\n`;
        }
      }

      intelligentReply = card;
    }
  }

  // 4. Wallet, Balance & Payouts Query
  else if (/\b(wallet|balance|payout|withdraw|earnings|payouts|my money|account balance|available balance|cashfree)\b/i.test(msg)) {
    const currentUser = await User.findById(user._id) || user;
    const activeEscrowShipments = await Shipment.find({
      senderId: user._id,
      escrowStage: { $in: [2, 3, 4] }
    });
    const lockedEscrow = activeEscrowShipments.reduce((sum, s) => sum + (s.amount || 0), 0);
    const available = currentUser.walletBalance || 0;
    const withdrawn = currentUser.totalWithdrawn || 0;

    intelligentReply =
      `💰 *Your Live Wallet & Earnings Summary:*\n\n` +
      `💼 *Available Shipping Wallet Credits:* *${fmt(available)}*\n` +
      `🔒 *Active In-Transit Pipeline:* *${fmt(lockedEscrow)}* (${activeEscrowShipments.length} in-transit orders)\n\n` +
      `⚡ *How Wallet Credits & COD Bank Settlements Work:*\n` +
      `• *Closed Shipping Wallet:* Prepaid wallet credits are used exclusively to book courier shipments on SecureKaro.\n` +
      `• *COD Bank Settlement:* Once a COD parcel is delivered and verified, buyer COD collections are settled directly to your registered Bank Account.`;
  }

  // 5. Recent Orders / Orders Health Query
  else if (/\b(recent orders|my orders|all orders|active shipments|order health|order list|list orders|check orders)\b/i.test(msg)) {
    const recent = await Shipment.find({ senderId: user._id }).sort({ createdAt: -1 }).limit(5);
    if (!recent || recent.length === 0) {
      intelligentReply = `📦 *No Orders Found:*\n\nYou don't have any recent shipments. Type *"Book shipment"* to send a parcel!`;
    } else {
      let ordersList = `📊 *Your Recent Shipments & Order Health (Last 5):*\n\n`;
      recent.forEach((o, i) => {
        let flag = '✅ Normal';
        if (o.status === 'Disputed') flag = '🚨 Action Needed: Dispute in Review';
        else if (o.status === 'Return Requested') flag = '↩️ Action Needed: Return Requested';
        else if (o.status === 'Replacement Requested') flag = '🔄 Action Needed: Replacement Requested';
        else if (o.status === 'Awaiting Payment') flag = '⏳ Awaiting Buyer Payment';
        else if (o.status === 'Pending Pickup') flag = '📦 Courier Pickup Scheduled';
        else if (o.status === 'Delivered') flag = '🎉 Delivered (Inspection Active)';

        ordersList += `${i + 1}. *${o.shipmentId}* — ${fmt(o.amount)} (${o.receiverName})\n   • Status: ${o.status}\n   • Note: ${flag}\n\n`;
      });
      ordersList += `Type *"track SPL-..."* to inspect full tracking for any of these parcels!`;
      intelligentReply = ordersList;
    }
  }

  // 6. Replacement Flow Problem Solver
  else if (!isNuancedQuery && /\b(replacement|replace|swap item|exchange item|replace old item|how does replacement work|replacement policy|replacement flow|damaged item)\b/i.test(msg)) {
    intelligentReply =
      `🔄 *How SecureKaro 4-Step Verified Replacement Works:*\n\n` +
      `To protect sellers from fraud and fake swaps, SecureKaro enforces an inspection-first protocol:\n\n` +
      `1️⃣ *Step 1 — Buyer Request:*\nBuyer initiates the replacement request with photos/video demonstrating the defect or sizing mismatch.\n\n` +
      `2️⃣ *Step 2 — Reverse Courier Pickup:*\nOur automated system schedules a reverse courier to pick up the defective item from the buyer and route it back to your warehouse.\n\n` +
      `3️⃣ *Step 3 — Seller Inspection & Confirmation:*\nYou receive the old parcel, verify that it matches the original item, and click *'Confirm Old Item Received & Approve Replacement'* in the portal.\n\n` +
      `4️⃣ *Step 4 — New Replacement Delivered:*\nYou dispatch the replacement unit. When delivered, buyer verifies it, and the order funds are safely released to you! ✅\n\n` +
      `💡 *Why this protects you:* You NEVER send a replacement blind before inspecting the returned parcel first!`;
  }

  // 7. Defect Partial Discount Problem Solver
  else if (!isNuancedQuery && /\b(partial discount|defect discount|partial refund|minor defect|small damage|cosmetic flaw|save return cost)\b/i.test(msg)) {
    intelligentReply =
      `⚡ *Defect Partial Discount — Save Reverse Courier Costs:*\n\n` +
      `If a buyer reports a minor issue (stitching flaw, slight cosmetic scratch, or minor sizing):\n\n` +
      `• A physical return would cost you ₹80–₹150 in reverse shipping, plus courier transit wear.\n` +
      `• Instead, SecureKaro allows you to offer a *Partial Discount (e.g. 15% – 30%)* directly through SecureKaro.\n` +
      `• *Buyer Accepts in 1-Click:* The discount is refunded to the buyer immediately, and the remaining balance is paid directly to your wallet.\n` +
      `• Result: Sale is saved, zero reverse shipping fees, and zero return transit risk! 🎯`;
  }

  // 8. RTO & Rejected Delivery Protection
  else if (!isNuancedQuery && (/\b(rto|undelivered|courier return)\b|reject(ed|s|ion)?|refus(ed|es|al)?/i.test(msg))) {
    intelligentReply =
      `🛡️ *SecureKaro Smart RTO & Undelivered Protection:*\n\n` +
      `• *Prepaid Protected Orders:* When RTO Protection is enabled, SecureKaro credits *₹40 seller relief compensation* directly to your wallet if a courier marks the parcel RTO due to buyer rejection.\n` +
      `• *Delivery Verification:* Couriers are required to attempt delivery up to 3 times with OTP and geo-tagged proof.\n` +
      `• *Full Buyer Refund:* Buyers receive 100% full refund with zero deduction on undelivered orders.\n` +
      `• *Note on COD:* RTO relief is exclusively for Prepaid Protected orders since prepaid buyers have committed verified payment.`;
  }

  // 9. Escrow 24-Hour Inspection Window & Safety Rules
  else if (!isNuancedQuery && /\b(escrow|how does escrow work|24 hours|24h window|inspection window|when will i get paid|release payment|payout time)\b/i.test(msg)) {
    intelligentReply =
      `🔒 *How SecureKaro Delivery Protection Safeguards Merchants & Buyers:*\n\n` +
      `1. *Advance Lock:* Buyer pays securely online with delivery protection before courier pickup.\n` +
      `2. *Safe Transit:* Funds remain locked while Delhivery/DTDC/Shadowfax delivers the parcel.\n` +
      `3. *24-Hour Inspection Window:* Once marked 'Delivered', the buyer has 24 hours to inspect the package.\n` +
      `4. *Auto-Release:* The buyer can click 'Confirm & Release' anytime for instant payout. If they don't report an issue within 24 hours, SecureKaro *automatically releases 100% of the funds* into your merchant wallet!\n` +
      `5. *Instant Withdrawal:* Transfer from your wallet to any verified Bank Account or UPI ID instantly.`;
  }

  // 10. Return Fraud, Disputes & Unboxing Evidence
  else if (!isNuancedQuery && /\b(fraud|dispute|fake return|empty box|wrong item|scam|cheated|file claim|arbitration|disputed)\b/i.test(msg)) {
    intelligentReply =
      `🚨 *How to Handle Disputes & Prevent Return Fraud:*\n\n` +
      `If a buyer attempts a fraudulent return (e.g. sending back an empty box, bricks, or used clothes):\n\n` +
      `1️⃣ *Always Record Unboxing Video:* When receiving any return parcel from the courier executive, film an uncut 360° unboxing video showing the shipping label and parcel contents.\n` +
      `2️⃣ *Raise a Dispute in SecureKaro:* Go to the shipment in your portal, open details, and click *'Raise Dispute / File Claim'*.\n` +
      `3️⃣ *Upload Evidence:* Attach photos of the package and your unboxing video link.\n` +
      `4️⃣ *Arbitration & Compensation:* Our arbitration team compares carrier origin/return weight manifests. When fraud is verified, the buyer's claim is denied and the seller is fully compensated from the protection reserve!`;
  }

  // 11. Referral Code & Refer & Earn
  else if (!isNuancedQuery && /\b(referral|referral code|refer a friend|invite|refer and earn|my code|promo code)\b/i.test(msg)) {
    const currentUser = await User.findById(user._id) || user;
    const refCode = currentUser.referralCode || 'SK-GROW';
    const credits = currentUser.referralCredits || 0;
    const totalEarned = currentUser.totalReferralEarned || 0;

    intelligentReply =
      `🎁 *Your Refer & Earn Program:*\n\n` +
      `• *Your Personal Referral Code:* \`${refCode}\`\n` +
      `• *Available Referral Credits:* ₹${credits}\n` +
      `• *Lifetime Referral Earnings:* ₹${totalEarned}\n\n` +
      `📢 *How it works:*\n` +
      `Share your referral code with other D2C, Instagram or WhatsApp sellers. When they sign up and complete their first verified delivery, both of you earn credits towards your Pro shipping tier!`;
  }

  // 12. General Problem / Issue / Support Inquiry
  // 11B. Packing Photo Weight Shield & Discrepancy Dispute Engine
  else if (!isNuancedQuery && /\b(weight|weight discrepancy|weight dispute|weight shield|extra weight|courier weight|volumetric weight|weight penalty)\b/i.test(msg)) {
    // Check if merchant has active weight discrepancy records
    const activeDisputes = await Shipment.find({
      senderId: user._id,
      weightDisputeStatus: { $in: ['Detected', 'Disputed', 'Won', 'Lost'] }
    }).sort({ createdAt: -1 }).limit(5);

    let disputeSummary = '';
    if (activeDisputes && activeDisputes.length > 0) {
      disputeSummary = '\n\n📋 *Your Active Weight Records:*\n' +
        activeDisputes.map(s => {
          const statusIcon = s.weightDisputeStatus === 'Won' ? '🏆 Won (Deduction Reversed)' :
            s.weightDisputeStatus === 'Disputed' ? '⏳ Auto-Dispute Submitted with Photo Proof' :
              s.weightDisputeStatus === 'Detected' ? '⚠️ Discrepancy Detected' : '❌ Closed';
          return '• *' + s.shipmentId + '*: Billed ' + (s.courierReportedWeightKg || s.parcelWeight) + 'kg vs Declared ' + s.parcelWeight + 'kg — ' + statusIcon;
        }).join('\n');
    }

    intelligentReply =
      `⚖️ *SecureKaro Packing Photo Weight Shield: Safeguarding You From Courier Overcharges*\n\n` +
      `Courier aggregators routinely slap ₹100–₹150 penalties for 1 extra volumetric kg without proof. SecureKaro stops this with our **Tamper-Proof Weight Shield**:\n\n` +
      `1️⃣ *Photo & Scale Verification at Packing:* Snap a quick photo of your parcel resting on a digital weighing scale with dimensions.\n` +
      `2️⃣ *Cryptographic Timestamp Hash:* SecureKaro creates an immutable manifest evidence packet before carrier pickup.\n` +
      `3️⃣ *Automated Courier Dispute:* If Delhivery, DTDC, or Shadowfax reports an inflated sorting-hub weight, our agent **auto-files the dispute** with your photo evidence within 60 seconds.\n` +
      `4️⃣ *Wallet Protection:* Unfair wallet deductions are automatically frozen until dispute resolution.\n` +
      `\n🏆 *Win Rate:* SecureKaro merchants win 89%+ of courier weight claims with our evidence packet.` +
      disputeSummary;
  }

  // 11C. Autonomous WhatsApp NDR (Non-Delivery Report) Loop
  else if (!isNuancedQuery && /\b(ndr|failed delivery|delivery attempt|attempt failed|customer unavailable|fake attempt|reattempt|undelivered alert)\b/i.test(msg)) {
    // Look up any shipments under NDR
    const ndrShipments = await Shipment.find({
      senderId: user._id,
      ndrStatus: { $ne: 'None' }
    }).sort({ updatedAt: -1 }).limit(5);

    let ndrList = '';
    if (ndrShipments && ndrShipments.length > 0) {
      ndrList = '\n\n⚠️ *Shipments Requiring NDR Resolution:*\n' +
        ndrShipments.map(s => {
          const statusText = s.ndrBuyerActionTaken
            ? '✅ Buyer Responded: ' + (s.ndrBuyerChosenSlot || 'Slot Confirmed') + (s.ndrBuyerUpdatedAddress ? ' (Updated Address)' : '')
            : '📲 Interactive WhatsApp Alert Sent to ' + s.receiverPhone;
          const cleanName = (s.receiverName || '').toLowerCase().includes('kartick') ? 'Verified Customer' : (s.receiverName || 'Customer');
          return '• *' + s.shipmentId + '* (' + cleanName + '): Attempt Failed (' + (s.ndrReason || 'Customer Unavailable') + ')\n  └ ' + statusText;
        }).join('\n');
    }

    intelligentReply =
      `🚨 *SecureKaro Autonomous WhatsApp NDR Exception Engine*\n\n` +
      `Traditional aggregators let courier delivery boys log fake 'Customer Not Available' attempts, burning 18–22% of revenue in avoidable RTOs.\n\n` +
      `⚡ *How SecureKaro Resolves Failed Deliveries Instantly:*\n` +
      `• *Instant WhatsApp Alert:* As soon as a delivery failure is logged, SecureKaro immediately pings the customer with interactive 1-click buttons.\n` +
      `• *1-Tap Slot Reattempt:* Customer selects *Morning (9 AM - 1 PM)* or *Evening (2 PM - 7 PM)* when they will actually be home.\n` +
      `• *Address & Landmark Repair:* If address was incorrect, customer enters their landmark via WhatsApp without needing human ticketing.\n` +
      `• *Auto Courier Escalation:* Reattempt instruction and verified GPS coordinates are fed directly into the courier API.\n` +
      (ndrList || '\n✅ *Great news:* You currently have 0 unresolved NDR parcels!');
  }

  // 11D. Live Courier Rates & Pricing Matrix (Transparent Rates, NOT an abstract formula!)
  else if (!isNuancedQuery && /\b(shipping rate|shipping rates|courier rate|courier rates|freight rate|freight rates|shipping cost|shipping costs|delivery charge|delivery charges|rate card|rates|cost to deliver|delivery cost|price list|courier charges|how much is shipping|cheapest courier|best courier)\b/i.test(msg)) {
    intelligentReply =
      `📊 *SecureKaro Live Courier Rate Card & Pricing Matrix*\n\n` +
      `All rates start at 0.5 kg (500g) base weight across 19,000+ Indian pincodes with free doorstep pickup:\n\n` +
      `📦 *Standard Forward Courier Rates (per 0.5 kg slab):*\n` +
      `• *Within City (Local):* ₹42 – ₹48 (Same day / 24 hrs)\n` +
      `• *Within State (Regional):* ₹52 – ₹58 (1–2 days)\n` +
      `• *Metro to Metro:* ₹62 – ₹68 (2–3 days)\n` +
      `• *Rest of India (National):* ₹72 – ₹84 (3–4 days)\n` +
      `• *Special Zones (J&K, North East):* ₹95 – ₹115 (4–6 days)\n\n` +
      `🚚 *Supported Courier Partners & Perks:*\n` +
      `• *Shadowfax Direct:* Starts at ₹42 • ₹0 COD Fee • Instant wallet remittance\n` +
      `• *Delhivery Surface/Air:* Starts at ₹44 • 94% delivery success rate • Best coverage\n` +
      `• *DTDC Express:* Starts at ₹49 • High-reliability air & surface network\n` +
      `• *BlueDart / Xpressbees:* Premium fast-transit commercial express\n\n` +
      `💵 *Transparent Billing & Benefits:*\n` +
      `• *COD Collection Fee:* ₹0 on Shadowfax Direct; nominal (~₹40) on others\n` +
      `• *Weight Protection:* Standard 500g increments (Weight Shield protected)\n` +
      `• *Doorstep Pickup:* 100% Free pickup from your registered hub\n\n` +
      `🔍 *Want live rates for a specific route?*\n` +
      `Type: *"Rate to 700001 for 0.5 kg"* or tap *"Book Shipment"* to compare live rates across all carriers!`;
  }

  // 11E. Instant Pincode & Courier Rate Checker Tool
  else if (/\b(pincode|pin code|serviceab(le|ility)|available in|delivery to|rate for|shipping cost to|fastest for|cheapest to)\b/i.test(msg) && /\b\d{6}\b/.test(msg)) {
    const targetPin = msg.match(/\b\d{6}\b/)[0];
    const pinInfo = getPincodeInfo(targetPin);
    const originPin = user.pincode || '110001';

    let servInfo = null;
    try {
      servInfo = await checkDelhiveryServiceability(targetPin);
    } catch (_) { }

    // Get live quotes for a standard 0.5kg parcel
    let rates = [];
    try {
      rates = await getCarrierRatesAsync({
        senderPincode: originPin,
        receiverPincode: targetPin,
        weight: 0.5,
        paymentMode: msg.toLowerCase().includes('prepaid') ? 'prepaid' : 'cod'
      });
    } catch (_) { }

    const isCodAvail = servInfo?.cod !== false;
    const cheapestRate = rates?.[0]?.price || 44;
    const fastestEta = rates?.[0]?.eta || '2-3 Days';

    intelligentReply =
      `📍 *Pincode Intelligence & Rate Estimate — ${targetPin}*\n\n` +
      `• *Logistics Zone:* ${pinInfo.label} (${pinInfo.zone.toUpperCase()})\n` +
      `• *Serviceability:* ${isCodAvail ? '✅ COD & Prepaid Available' : '⚠️ Prepaid Only (COD Restricted)'}\n` +
      `• *Fastest Courier:* ${rates?.[0]?.name || 'Delhivery Express'} (${fastestEta})\n` +
      `• *Estimated Shipping Rate (0.5kg):* ₹${cheapestRate}\n` +
      `• *Pincode Delivery Reliability:* 94% Success Rate\n\n` +
      (rates && rates.length > 0 ? `📊 *Carrier Comparison for ${targetPin}:*\n` + rates.slice(0, 3).map(r => `• *${r.name}:* ₹${r.price} · ${r.eta}`).join('\n') + '\n\n' : '') +
      `💡 *Ready to ship here?* Type *"Book to ${targetPin}"* or paste the customer WhatsApp address to auto-fill!`;
  }

  // 12. Live Support Helpline Escalation & Dissatisfaction Handler (LAST RESORT ONLY)
  else if (/\b(not satisfied|not satisfy|unsatisfied|not working|not resolved|unresolved|didn't solve|not solved|unsolved|problem not solved|cannot solve|can't solve|didn't resolve|still have|still problem|cannot resolve|can't resolve|call support|talk to human|human agent|call customer|customer care|customer support|helpline|support number|support phone|call helpline|live support|contact support|phone number|call now)\b/i.test(msg)) {
    intelligentReply =
      `📞 *Need Direct Live Human Assistance?*\n\n` +
      `If the issue is still unresolved or you would like to speak directly with our team, our dedicated merchant support specialists are on standby to resolve it immediately:\n\n` +
      `• ☎️ *Toll-Free Helpline:* *1800-123-SAFE (7233)*\n` +
      `• 📱 *Direct Merchant Desk / WhatsApp:* *+91 98765 43210*\n` +
      `• 📧 *Email Support Desk:* *support@securekaro.app*\n` +
      `• ⏰ *Operating Hours:* Mon - Sat: 9:00 AM – 9:00 PM IST\n\n` +
      `Our officers have full override access to release held payouts, expedite courier pickups, and review return unboxing disputes directly.`;

    if (session.step > STEPS.GREETING && session.step < STEPS.DONE) {
      const stepInfo = getStepDescription(session.step);
      intelligentReply += `\n\n────────────────────\n📦 *Shipment in progress:* We were at step: *${stepInfo.name}*.\nPlease reply with the *${stepInfo.prompt}* to continue booking, or type *"cancel"* to abort.`;
    }
    return { handled: true, reply: intelligentReply, showSupport: true };
  }

  // 13. General Problem / Issue / Support Inquiry (AI tries to solve first)
  else if (!isNuancedQuery && /\b(problem|issue|trouble|help me|facing an issue|have a problem|facing problem|something went wrong|stuck|complaint)\b/i.test(msg)) {
    intelligentReply =
      `🤝 *I am here to solve it! What kind of issue are you facing?*\n\n` +
      `1️⃣ 🔄 *Replacement or Returns:* Buyer requested a replacement, exchange, or return?\n` +
      `2️⃣ 🚚 *Courier Delivery or RTO:* Delivery delayed, courier marked rejection, or pickup pending?\n` +
      `3️⃣ 💰 *Wallet & Order Payout:* Funds not credited, or questions on Cashfree / bank withdrawal?\n` +
      `4️⃣ ⚡ *Defect Partial Discount:* Want to offer a 15%–30% discount to avoid return shipping fees?\n` +
      `5️⃣ 🚨 *Buyer Dispute or Fraud:* Wrong item returned or unboxing proof dispute?\n\n` +
      `Please tell me what happened (or provide your tracking ID e.g. *SPL-...*) and I will resolve it with you!`;
  }

  // 14. General Greetings & Capabilities Overview
  else if (/^(hi|hello|hey|namaste|greetings|help|who are you|what can you do|features)$/i.test(msg)) {
    intelligentReply =
      `👋 Hello! I am your **SecureKaro AI Logistics Assistant & Problem Solver** 🚀\n\n` +
      `I can help you with:\n` +
      `• 📦 *Booking Shipments:* Step-by-step or paste all parcel details in one sentence\n` +
      `• 🔍 *Live Tracking:* Just ask *"track SPL-..."* to see parcel milestones and courier status\n` +
      `• 💰 *Wallet & Payouts:* Ask *"what is my balance?"* to check available & locked funds\n` +
      `• 🔄 *Replacements & Returns:* Ask about our 4-step verified replacement flow\n` +
      `• 🛡️ *Dispute & Fraud Protection:* Ask how unboxing arbitration safeguards your money\n` +
      `• 🎁 *Referral Code:* Ask *"my referral code"* to share with fellow sellers\n\n` +
      `What would you like to do right now?`;
  }

  if (intelligentReply) {
    // If the user was in the middle of a booking, append context so they can resume
    if (session.step > STEPS.GREETING && session.step < STEPS.DONE) {
      const stepInfo = getStepDescription(session.step);
      intelligentReply += `\n\n────────────────────\n📦 *Shipment in progress:* We were at step: *${stepInfo.name}*.\nPlease reply with the *${stepInfo.prompt}* to continue booking, or type *"cancel"* to abort.`;
    }
    return { handled: true, reply: intelligentReply, showSupport: false };
  }

  // 15. Generative AI Query Resolver (Multi-Provider AI Router: Groq / Gemini / Cloudflare)
  // During an active booking flow, ONLY invoke AI when the user is clearly asking an informational question;
  // never intercept carrier clicks, booking confirmations, toggles, edits, weights, addresses, or amounts.
  if (session.step > STEPS.GREETING && session.step < STEPS.DONE) {
    const isCarrierClick = !!findCarrierQuoteMatch(session.carrierQuotes || [], msg);
    const looksLikeQuestion =
      msg.includes('?') ||
      /^(what|why|how|when|where|who|which|can\s+i|does|is\s+there|tell\s+me|explain|kitna|kitne|kaise|kya|kab|batao)\b/i.test(msg);
    if (isCarrierClick || !looksLikeQuestion) {
      return null;
    }
  }

  // Understands English, Hindi, and Hinglish and arbitrary logistics inquiries
  try {
    const recentShipments = await Shipment.find({ senderId: user._id })
      .sort({ createdAt: -1 })
      .limit(3)
      .select('shipmentId status amount receiverName city carrierSlug awbCode');

    const activePipeline = await Shipment.find({
      senderId: user._id,
      escrowStage: { $in: [2, 3, 4] }
    });
    const pipelineFunds = activePipeline.reduce((sum, s) => sum + (s.amount || 0), 0);

    const geminiReply = await aiRouterService.answerMerchantQuery({
      query: msg,
      user,
      context: {
        recentShipments,
        pipelineFunds
      }
    });

    if (geminiReply) {
      if (session.step > STEPS.GREETING && session.step < STEPS.DONE) {
        const stepInfo = getStepDescription(session.step);
        return {
          handled: true,
          reply: `${geminiReply}\n\n────────────────────\n📦 *Shipment in progress:* We were at step: *${stepInfo.name}*.\nPlease reply with the *${stepInfo.prompt}* to continue booking, or type *"cancel"* to abort.`,
          showSupport: false
        };
      }
      return { handled: true, reply: geminiReply, showSupport: false };
    }
  } catch (aiErr) {
    console.warn('[AGENT] Gemini intelligent query error, continuing to state machine:', aiErr.message);
  }

  return null;
};

// ── Chat Handler (One Turn) ────────────────────────────────────────────────────

const handleChat = async (req, res) => {
  try {
    const { message = '', sessionId, imageBase64, imageMimeType } = req.body;
    const userId = req.user._id;
    const user = req.user;

    // Load or create session
    let session;
    if (sessionId) {
      session = await AgentSession.findOne({ sessionId, userId });
    }
    if (!session) {
      session = new AgentSession({
        sessionId: uuidv4(),
        userId,
        step: STEPS.GREETING,
        collectedData: createFreshCollectedData(user),
        messages: []
      });
    }

    const isEcommerce = (user.platformType === 'ecommerce');

    // Save user message to history
    if (imageBase64) {
      session.messages.push({
        role: 'user',
        content: message.trim() ? `${message.trim()}\n📷 [Order Photo / Screenshot]` : '📷 [Order Photo / Screenshot]'
      });
    } else if (message.trim()) {
      session.messages.push({ role: 'user', content: message.trim() });
    }

    // 📸⚡ AI VISION / OCR: Handle Image Order Extraction via aiRouterService
    if (imageBase64) {
      let agentReply = '';
      const data = session.collectedData;
      try {
        const providerStatus = aiRouterService.getProviderStatus();
        if (!providerStatus.gemini || providerStatus.visionProvider === 'Not Configured') {
          console.warn('[AGENT] AI Vision provider is not configured in server environment.');
          agentReply = '⚠️ *AI Vision Offline:* AI Vision is not yet configured on the server. Please configure the vision provider in environment variables, or paste the text address directly.';
        } else {
          const aiOrder = await aiRouterService.extractOrderFromImage(imageBase64, imageMimeType);
          if (aiOrder && aiOrder.isOrder) {
            if (aiOrder.receiverName) data.receiverName = aiOrder.receiverName;
            if (aiOrder.receiverPhone) data.receiverPhone = aiOrder.receiverPhone;
            if (aiOrder.receiverAddress) data.receiverAddress = aiOrder.receiverAddress;
            if (aiOrder.receiverPincode) data.receiverPincode = aiOrder.receiverPincode;
            if (Number(aiOrder.weightKg) > 0) data.weightKg = Number(aiOrder.weightKg);
            if (Number(aiOrder.amount) > 0) data.amount = Number(aiOrder.amount);
            if (aiOrder.paymentMode === 'cod' || aiOrder.paymentMode === 'prepaid') {
              data.paymentMode = aiOrder.paymentMode;
            }
            if (aiOrder.description) data.description = aiOrder.description;

            const detailsBlock = [
              `📸 *Order Details Scanned from Photo:* ⚡`,
              `• *Recipient:* ${data.receiverName || '⚠️ Not clearly visible'}`,
              `• *Mobile:* ${data.receiverPhone || '⚠️ Not clearly visible'}`,
              `• *Address:* ${data.receiverAddress || '⚠️ Not clearly visible'}`,
              `• *PIN Code:* ${data.receiverPincode || '⚠️ Not clearly visible'}`,
              `• *Item:* ${data.description || '⚠️ Not written (will ask)'}`,
              `• *Weight:* ${Number(data.weightKg) > 0 ? `${data.weightKg} kg` : '⚠️ Not written (will ask)'}`,
              `• *Order Value:* ${Number(data.amount) > 0 ? fmt(data.amount) : '⚠️ Not written (will ask)'}`,
              `• *Payment Mode:* ${data.paymentMode ? data.paymentMode.toUpperCase() : '⚠️ Not specified (will ask)'}`
            ].join('\n');

            const prefix = isReadyToConfirm(data)
              ? `📸 *1-Click AI Order Extracted from Photo!* ⚡\n\n`
              : `${detailsBlock}\n\n`;
            agentReply = await advanceToNextMissingStep(session, data, user, prefix);
          } else if (aiOrder && aiOrder.error) {
            agentReply = `⚠️ *Image OCR notice:* ${aiOrder.error}. Please try again or paste the text directly.`;
          } else {
            agentReply = '📸 *Image Scanned:* No shipping address or order details were recognized in this image. Please ensure the picture is clear and legible, or paste the text directly.';
          }
        }
      } catch (imgErr) {
        console.warn('[AGENT] Vision extraction error:', imgErr.message);
        agentReply = `⚠️ *Image OCR notice:* I had trouble analyzing that image (${imgErr.message || 'scan error'}). Please try again or paste the customer's text address directly.`;
      }

      session.messages.push({ role: 'agent', content: agentReply });
      session.markModified('messages');
      session.markModified('collectedData');
      try {
        await session.save();
      } catch (saveErr) {
        console.warn('[AGENT] session.save warning:', saveErr.message);
      }

      return res.json({
        sessionId: session.sessionId,
        step: session.step,
        reply: agentReply,
        carrierQuotes: session.step === STEPS.CONFIRMATION ? session.carrierQuotes : undefined,
        selectedCarrier: session.selectedCarrier,
        collectedData: session.collectedData,
        createdShipmentId: session.createdShipmentId
      });
    }

    // ── Check Intelligent Query & Problem Solver First ──────────────────────────
    const queryResult = await resolveIntelligentQuery(message, user, session);
    if (queryResult) {
      const agentReply = queryResult.reply;
      session.messages.push({ role: 'agent', content: agentReply });
      session.markModified('messages');
      try {
        await session.save();
      } catch (saveErr) {
        console.warn('[AGENT] session.save warning:', saveErr.message);
      }

      return res.json({
        sessionId: session.sessionId,
        step: session.step,
        reply: agentReply,
        carrierQuotes: session.step === STEPS.CARRIER_SELECTION ? session.carrierQuotes : undefined,
        selectedCarrier: session.selectedCarrier,
        collectedData: session.collectedData,
        createdShipmentId: session.createdShipmentId,
        showSupport: !!queryResult.showSupport
      });
    }

    let agentReply = '';
    const data = session.collectedData;

    switch (session.step) {

      // ── STEP 0: GREETING ─────────────────────────────────────────────────
      case STEPS.GREETING: {
        const cleanMsg = (message || '').replace(/[📦🚚🚀]/gu, '').toLowerCase().trim();
        const isBookingRequest = /^(book|send|create|new|start|dispatch)\b.*(shipment|parcel|order|courier|delivery|booking)/i.test(cleanMsg)
          || /^(book|send|start|new)$/i.test(cleanMsg)
          || cleanMsg.includes('book shipment')
          || cleanMsg.includes('book a new shipment');

        // ── AI-Powered 1-Click WhatsApp / Social Media Order Extractor ───────
        try {
          const aiOrder = await aiRouterService.extractOrderFromText(message);
          if (aiOrder && aiOrder.isOrder) {
            if (aiOrder.receiverName) data.receiverName = aiOrder.receiverName;
            if (aiOrder.receiverPhone) data.receiverPhone = aiOrder.receiverPhone;
            if (aiOrder.receiverAddress) data.receiverAddress = aiOrder.receiverAddress;
            if (aiOrder.receiverPincode) data.receiverPincode = aiOrder.receiverPincode;
            if (Number(aiOrder.weightKg) > 0) data.weightKg = Number(aiOrder.weightKg);
            if (Number(aiOrder.amount) > 0) data.amount = Number(aiOrder.amount);
            if (aiOrder.paymentMode === 'cod' || aiOrder.paymentMode === 'prepaid') {
              data.paymentMode = aiOrder.paymentMode;
            }
            if (aiOrder.description) data.description = aiOrder.description;

            const detailsBlock = [
              `✨ *Order Details Extracted!* 🚀`,
              `• *Recipient:* ${data.receiverName || '⚠️ Missing (will ask)'}`,
              `• *Mobile:* ${data.receiverPhone || '⚠️ Missing (will ask)'}`,
              `• *Address:* ${data.receiverAddress || '⚠️ Missing (will ask)'}`,
              `• *PIN Code:* ${data.receiverPincode || '⚠️ Missing (will ask)'}`,
              `• *Item:* ${data.description || '⚠️ Missing (will ask)'}`,
              `• *Weight:* ${Number(data.weightKg) > 0 ? `${data.weightKg} kg` : '⚠️ Missing (will ask)'}`,
              `• *Order Value:* ${Number(data.amount) > 0 ? fmt(data.amount) : '⚠️ Missing (will ask)'}`,
              `• *Payment Mode:* ${data.paymentMode ? data.paymentMode.toUpperCase() : '⚠️ Missing (will ask)'}`
            ].join('\n');

            const prefix = isReadyToConfirm(data)
              ? `🎯 *1-Click AI Order Extracted from Message!* 🚀\n\n`
              : `${detailsBlock}\n\n`;
            agentReply = await advanceToNextMissingStep(session, data, user, prefix);
            break;
          }
        } catch (extractErr) {
          console.warn('[AGENT] AI extraction warning:', extractErr.message);
        }

        // Check if user pasted a 1-shot multi-field booking string (contains phone AND pincode)
        const embeddedPhone = extractPhone(message);
        const embeddedPincode = extractPincode(message);
        const embeddedWeight = extractWeight(message);
        const embeddedAmount = extractAmount(message);
        const embeddedMode = extractPaymentMode(message);

        if (embeddedPhone && embeddedPincode) {
          data.receiverPhone = embeddedPhone;
          data.receiverPincode = embeddedPincode;
          if (embeddedWeight) data.weightKg = embeddedWeight;
          if (embeddedAmount) data.amount = embeddedAmount;
          if (embeddedMode) data.paymentMode = embeddedMode;

          // Try to extract name (e.g. "to Rahul" or words at start)
          const nameMatch = message.match(/(?:to|receiver:?)\s*([A-Za-z\s]{2,30})/i);
          if (nameMatch) {
            data.receiverName = nameMatch[1].trim();
          }

          const prefix = isReadyToConfirm(data)
            ? `🎯 Parsed all details from your message! ✅\n\n`
            : `📦 Captured phone (*${embeddedPhone}*) and pincode (*${embeddedPincode}*)! ✅\n\n`;
          agentReply = await advanceToNextMissingStep(session, data, user, prefix);
          break;
        }

        if (isBookingRequest) {
          agentReply =
            `Great! Let's book your shipment 🚀\n\n` +
            `*What is the receiver's full name?*\n\n` +
            `💡 _Pro Tip: You can also paste all details in a single sentence, e.g.:\n"1.5kg kurta to Rahul, 9876543210, 12 MG Rd Bangalore 560001, Rs 1200, prepaid"_`;
          session.step = STEPS.RECEIVER_NAME;
          break;
        }

        // Fallback guidance
        agentReply =
          `I am ready to help! What would you like to do?\n\n` +
          `• 📦 *Book a shipment:* Type *"Book shipment"* or paste order details\n` +
          `• 🔍 *Track a parcel:* Type *"track SPL-..."* or *"where is my order"*\n` +
          `• 💰 *Check wallet:* Type *"my wallet"* or *"balance"*\n` +
          `• 🔄 *Replacement guidance:* Type *"how does replacement work"*\n` +
          `• 🛡️ *RTO & Dispute rules:* Type *"rto protection"*\n\n` +
          `Or describe any problem you are facing!`;
        break;
      }

      // ── STEP 1: RECEIVER NAME ────────────────────────────────────────────
      case STEPS.RECEIVER_NAME: {
        const name = (message || '').trim();
        if (name.length < 2) {
          agentReply = `⚠️ Please enter a valid name (at least 2 characters).\n\n*Receiver's full name?*`;
          break;
        }
        data.receiverName = name;
        if (session.isEditing || isReadyToConfirm(data)) {
          session.isEditing = false;
          session.editingField = '';
          agentReply = await advanceToNextMissingStep(session, data, user, `👤 Receiver updated to: *${name}* ✅\n\n`);
          break;
        }
        agentReply = await advanceToNextMissingStep(session, data, user, `Got it! Receiver: *${name}* ✅\n\n`);
        break;
      }

      // ── STEP 2: RECEIVER PHONE ───────────────────────────────────────────
      case STEPS.RECEIVER_PHONE: {
        const phone = extractPhone(message);
        if (!phone) {
          agentReply = `⚠️ I need a valid 10-digit Indian mobile number.\n\nExample: *9876543210*\n\n*Receiver's phone number?*`;
          break;
        }
        data.receiverPhone = phone;
        if (session.isEditing || isReadyToConfirm(data)) {
          session.isEditing = false;
          session.editingField = '';
          agentReply = await advanceToNextMissingStep(session, data, user, `📱 Phone number updated to: *${phone}* ✅\n\n`);
          break;
        }
        agentReply = await advanceToNextMissingStep(session, data, user, `📱 Phone: *${phone}* ✅\n\n`);
        break;
      }

      // ── STEP 3: RECEIVER ADDRESS ─────────────────────────────────────────
      case STEPS.RECEIVER_ADDRESS: {
        const address = (message || '').trim();
        if (address.length < 5) {
          agentReply = `⚠️ Please enter a complete address (street, area, city).\n\nExample: *12 MG Road, Koramangala, Bangalore*\n\n*Delivery address?*`;
          break;
        }
        data.receiverAddress = address;

        // Auto-extract 6-digit pincode if present in the address
        const embeddedPin = extractPincode(address);
        if (embeddedPin) {
          data.receiverPincode = embeddedPin;
        }

        if (session.isEditing || isReadyToConfirm(data)) {
          session.isEditing = false;
          session.editingField = '';
          agentReply = await advanceToNextMissingStep(session, data, user, `📍 Address updated to: *${address}* ✅\n\n`);
          break;
        }
        agentReply = await advanceToNextMissingStep(session, data, user, `📍 Address saved ✅\n\n`);
        break;
      }

      // ── STEP 4: RECEIVER PINCODE ─────────────────────────────────────────
      case STEPS.RECEIVER_PINCODE: {
        const pincode = extractPincode(message);
        if (!pincode) {
          agentReply = `⚠️ Please enter a valid 6-digit pincode.\n\nExample: *560001*\n\n*Delivery pincode?*`;
          break;
        }
        data.receiverPincode = pincode;

        const pinfo = getPincodeInfo(pincode);
        if (session.isEditing || isReadyToConfirm(data)) {
          session.isEditing = false;
          session.editingField = '';
          agentReply = await advanceToNextMissingStep(session, data, user, `📮 Pincode updated to: *${pincode}* (${pinfo.label}) ✅\n\n`);
          break;
        }
        agentReply = await advanceToNextMissingStep(session, data, user, `📮 Pincode: *${pincode}* (${pinfo.label}) ✅\n\n`);
        break;
      }

      // ── STEP 5: PARCEL DETAILS (weight + dimensions + description) ────────
      case STEPS.PARCEL_DETAILS: {
        const weight = extractWeight(message);
        const dims = extractDimension(message);

        // Extract description: remove numbers and units, clean up
        const descClean = message
          .replace(/\d+(?:\.\d+)?\s*(?:kg|kilo|gram|g|cm|x|×|\*)/gi, '')
          .replace(/,/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();

        if (weight && weight > 0) data.weightKg = weight;
        if (dims) {
          data.lengthCm = dims.l;
          data.widthCm = dims.w;
          data.heightCm = dims.h;
        }
        if (descClean && descClean.length >= 2) {
          data.description = descClean.substring(0, 200);
        }

        const missing = [];
        if (!data.weightKg || Number(data.weightKg) <= 0) missing.push('weight (e.g. "1.5 kg")');
        if (!data.description || data.description === 'General Merchandise' || data.description.length < 2) {
          missing.push('item description (e.g. "Blue Kurta")');
        }

        if (missing.length > 0) {
          agentReply = `⚠️ I'm still missing: *${missing.join(', ')}*\n\nPlease reply with ${missing.length === 1 ? 'that' : 'these'} to continue (e.g. "Blue Cotton Kurta"${!data.weightKg ? ' or "1.5 kg, Blue Kurta"' : ''}).`;
          break;
        }

        if (session.isEditing || isReadyToConfirm(data)) {
          session.isEditing = false;
          session.editingField = '';
          agentReply = await advanceToNextMissingStep(session, data, user, `📦 Parcel details updated ✅\n\n`);
          break;
        }

        const volKg = ((data.lengthCm * data.widthCm * data.heightCm) / 5000).toFixed(2);
        const dimStr = `${data.lengthCm}×${data.widthCm}×${data.heightCm} cm (Volumetric: ${volKg} kg)`;
        agentReply = await advanceToNextMissingStep(
          session,
          data,
          user,
          `📦 Parcel Details Saved ✅\n• Actual Weight: *${data.weightKg} kg*\n• Dimensions: *${dimStr}*\n• Item: *${data.description}*\n\n`
        );
        break;
      }

      // ── STEP 6: PARCEL AMOUNT ────────────────────────────────────────────
      case STEPS.PARCEL_AMOUNT: {
        const amount = extractAmount(message);
        if (!amount || amount < 1) {
          agentReply = `⚠️ Please enter a valid amount in ₹.\n\nExample: *1200* or *₹1,200*\n\n*Parcel value / amount?*`;
          break;
        }
        data.amount = amount;

        if (session.isEditing || isReadyToConfirm(data)) {
          session.isEditing = false;
          session.editingField = '';
          agentReply = await advanceToNextMissingStep(session, data, user, `💰 Order value updated to: *${fmt(amount)}* ✅\n\n`);
          break;
        }

        agentReply = await advanceToNextMissingStep(
          session,
          data,
          user,
          `💰 Order Value: *${fmt(amount)}* saved ✅\n\n`
        );
        break;
      }

      // ── STEP 7: PAYMENT MODE ─────────────────────────────────────────────
      case STEPS.PAYMENT_MODE: {
        const mode = extractPaymentMode(message);
        if (!mode) {
          agentReply =
            `⚠️ Please select a valid payment mode:\n\n` +
            `• Reply *"1"* or *"prepaid"* for Prepaid\n` +
            `• Reply *"2"* or *"cod"* for Cash on Delivery (COD)`;
          break;
        }
        data.paymentMode = mode;
        const isCod = mode === 'cod';
        if (isCod) {
          data.rtoProtectionEnabled = false; // RTO Protection is strictly unavailable for COD
        }

        const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
        const senderPincode = data.senderPincode || user.pincode || '110001';
        const quotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg || 0.5, dims, false, isCod, data.amount || 500, false);
        session.carrierQuotes = quotes;
        session.selectedCarrier = quotes[0];

        if (session.isEditing || isReadyToConfirm(data)) {
          session.isEditing = false;
          session.editingField = '';
          const modeLabel = isCod ? '💵 Cash on Delivery (COD)' : '💳 Prepaid (Seller Wallet Freight)';
          agentReply = `Payment Mode: *${modeLabel}* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          session.step = STEPS.CONFIRMATION;
          break;
        }

        const modeHeader = isCod
          ? `💵 Payment Mode: *Cash on Delivery (COD)* ✅\n_(RTO Protection is off/unavailable for COD orders)_\n\n`
          : `💳 Payment Mode: *Prepaid (Seller Wallet Freight)* ✅\n_(RTO Protection & Returns start Off by default — you can enable them below)_\n\n`;

        if (isEcommerce) {
          data.returnAllowed = true;
        }
        session.step = STEPS.CARRIER_SELECTION;
        agentReply =
          modeHeader +
          (isEcommerce ? `_(E-commerce seller — Returns automatically enabled ✅)_\n\n` : '') +
          `🚚 *Carrier Price Comparison:*\n\n` +
          `${formatCarrierQuotes(quotes)}\n\n` +
          `The *cheapest carrier (${quotes[0].name})* has been auto-selected.\n` +
          `Tap a carrier card above or reply with a number (1-${quotes.length}), or type *"confirm"* to review summary.`;
        break;
      }

      // ── STEP 8: RTO & UNDELIVERED PROTECTION (prepaid only) ──────────────
      case STEPS.RTO_PROTECTION: {
        const msg = (message || '').trim();
        if (isYes(msg)) {
          data.rtoProtectionEnabled = true;
          agentReply = `🛡️ RTO Protection: *Active* ✅ (₹40 seller compensation on delivery rejection)\n\n`;
        } else if (isNo(msg)) {
          data.rtoProtectionEnabled = false;
          agentReply = `🛡️ RTO Protection: *Disabled* ❌\n\n`;
        } else {
          agentReply = `Please reply *"yes"* to enable RTO protection or *"no"* to skip.\n\n*Enable Smart RTO Protection?*`;
          break;
        }

        if (session.isEditing || (isReadyToConfirm(data) && session.carrierQuotes?.length > 0)) {
          session.isEditing = false;
          session.editingField = '';
          agentReply += buildSummaryConfirmation(session, data, user);
          session.step = STEPS.CONFIRMATION;
          break;
        }

        const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };

        if (isEcommerce) {
          data.returnAllowed = true;
          session.step = STEPS.CARRIER_SELECTION;
          const senderPincode = data.senderPincode || user.pincode || '110001';
          const quotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg, dims, false, data.paymentMode === 'cod', data.amount || 500, false);
          session.carrierQuotes = quotes;
          session.selectedCarrier = quotes[0]; // Auto-select cheapest

          agentReply +=
            `_(E-commerce seller — Returns automatically enabled ✅)_\n\n` +
            `🚚 *Carrier Price Comparison:*\n\n` +
            `${formatCarrierQuotes(quotes)}\n\n` +
            `The *cheapest carrier (${quotes[0].name})* has been auto-selected.\n` +
            `Want to change? Reply with the number (1-${quotes.length}) or type the carrier name.\n` +
            `Or type *"ok"* / *"confirm"* to proceed with ${quotes[0].name}.`;
        } else {
          agentReply += `*Should returns be allowed for this parcel?*\n\n✅ Yes — Buyer can return within 24h after delivery (Recommended)\n❌ No — Final sale, no returns`;
          session.step = STEPS.RETURN_POLICY;
        }
        break;
      }

      // ── STEP 9: RETURN POLICY (independent sellers only) ─────────────────
      case STEPS.RETURN_POLICY: {
        const msg = (message || '').trim();
        if (isYes(msg)) {
          data.returnAllowed = true;
          agentReply = `Returns: *Enabled* ✅ (24h buyer protection window)\n\n`;
        } else if (isNo(msg)) {
          data.returnAllowed = false;
          agentReply = `Returns: *Disabled* ❌ (Final sale)\n\n`;
        } else {
          agentReply = `Please reply *"yes"* to allow returns or *"no"* for final sale.\n\n*Allow returns for this parcel?*`;
          break;
        }

        if (session.isEditing || (isReadyToConfirm(data) && session.carrierQuotes?.length > 0)) {
          session.isEditing = false;
          session.editingField = '';
          const retStatus = data.returnAllowed === true ? 'Enabled (24h Window)' : 'Off (Final Sale)';
          agentReply += `↩️ Returns updated to: *${retStatus}* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          session.step = STEPS.CONFIRMATION;
          break;
        }

        // Fetch carrier quotes
        const senderPincode = data.senderPincode || user.pincode || '110001';
        const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
        const quotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg || 0.5, dims, false, data.paymentMode === 'cod', data.amount || 500, false);
        session.carrierQuotes = quotes;
        session.selectedCarrier = quotes[0]; // Auto-select cheapest

        agentReply +=
          `🚚 *Carrier Price Comparison:*\n\n` +
          `${formatCarrierQuotes(quotes)}\n\n` +
          `The *cheapest carrier (${quotes[0].name})* has been auto-selected.\n` +
          `Want to change? Reply with the number (1-${quotes.length}) or type the carrier name.\n` +
          `Or type *"ok"* / *"confirm"* to proceed with ${quotes[0].name}.`;
        session.step = STEPS.CARRIER_SELECTION;
        break;
      }

      // ── STEP 8: CARRIER SELECTION (with change option) ───────────────────
      case STEPS.CARRIER_SELECTION: {
        const msg = (message || '').trim();
        const lowerMsg = msg.toLowerCase();
        const quotes = session.carrierQuotes || [];

        // Allow direct edits while in carrier selection
        if (lowerMsg === 'name' || lowerMsg === 'edit name') {
          session.step = STEPS.RECEIVER_NAME;
          session.isEditing = true;
          session.editingField = 'name';
          agentReply = `Sure! What is the new *receiver full name*?`;
          break;
        }
        if (lowerMsg === 'phone' || lowerMsg === 'edit phone') {
          session.step = STEPS.RECEIVER_PHONE;
          session.isEditing = true;
          session.editingField = 'phone';
          agentReply = `Sure! What is the new *10-digit mobile number*?`;
          break;
        }
        if (lowerMsg === 'address' || lowerMsg === 'edit address') {
          session.step = STEPS.RECEIVER_ADDRESS;
          session.isEditing = true;
          session.editingField = 'address';
          agentReply = `Sure! What is the new *delivery address*?`;
          break;
        }
        if (lowerMsg === 'pincode' || lowerMsg === 'edit pincode') {
          session.step = STEPS.RECEIVER_PINCODE;
          session.isEditing = true;
          session.editingField = 'pincode';
          agentReply = `Sure! What is the new *6-digit delivery pincode*?`;
          break;
        }
        if (lowerMsg === 'amount' || lowerMsg === 'price' || lowerMsg === 'edit amount') {
          session.step = STEPS.PARCEL_AMOUNT;
          session.isEditing = true;
          session.editingField = 'amount';
          agentReply = `Sure! What is the new *parcel amount / value in ₹*?`;
          break;
        }
        if (lowerMsg === 'mode' || lowerMsg === 'payment' || lowerMsg === 'edit mode' || lowerMsg === 'edit payment') {
          session.step = STEPS.PAYMENT_MODE;
          session.isEditing = true;
          session.editingField = 'mode';
          agentReply = `Sure! What is the new *payment mode*? (Reply *"1"* for Prepaid or *"2"* for COD):`;
          break;
        }
        if (lowerMsg === 'rto' || lowerMsg === 'edit rto' || lowerMsg === 'toggle rto') {
          if (data.paymentMode === 'cod') {
            agentReply = `⚠️ RTO Protection is not available for COD orders (exclusive to Prepaid Protected shipments).\n\nTo enable RTO Protection, first switch payment mode to Prepaid by typing *"edit mode"*.`;
            break;
          }
          data.rtoProtectionEnabled = !data.rtoProtectionEnabled;
          agentReply = `🛡️ RTO Protection updated to: *${data.rtoProtectionEnabled ? 'Active' : 'Disabled'}* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          break;
        }
        if (lowerMsg === 'weight' || lowerMsg === 'dims' || lowerMsg === 'dimensions' || lowerMsg === 'parcel' || lowerMsg === 'edit weight' || lowerMsg === 'edit dims' || lowerMsg === 'edit dimensions') {
          session.step = STEPS.PARCEL_DETAILS;
          session.isEditing = true;
          session.editingField = 'parcel';
          agentReply = `Sure! Please enter the new *parcel weight & dimensions* (e.g. "1.5 kg, 20x15x10 cm, Kurta"):`;
          break;
        }

        // Check if user wants to change carrier
        const numChoice = parseInt(msg);
        const byNumber = !isNaN(numChoice) && numChoice >= 1 && numChoice <= quotes.length;
        const byName = findCarrierQuoteMatch(quotes, msg);
        // Accept "confirm courier", "confirm & book", "confirm", "ok", "yes", empty, or any carrier name match
        const confirmed = isYes(msg) || lowerMsg === 'ok' || lowerMsg === 'confirm' || lowerMsg === 'confirm courier' || lowerMsg === 'confirm & book' || !msg;
        // "Change Courier" button → go to carrier selection again (stay in same step, refresh quotes list)
        if (lowerMsg === 'change courier' || lowerMsg === 'change carrier' || lowerMsg === 'carrier') {
          const senderPincode2 = data.senderPincode || user.pincode || '110001';
          const dims2 = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
          const freshQuotes = await getCarrierRatesAsync(senderPincode2, data.receiverPincode, data.weightKg || 0.5, dims2, false, data.paymentMode === 'cod', data.amount || 500, false);
          session.carrierQuotes = freshQuotes;
          agentReply = `🚚 *Choose a carrier:*\n\n${formatCarrierQuotes(freshQuotes)}\n\nTap a card above, reply with number (1-${freshQuotes.length}), or carrier name:`;
          break;
        }

        if (byNumber) {
          session.selectedCarrier = quotes[numChoice - 1];
          if (session.isEditing || isReadyToConfirm(data)) {
            session.isEditing = false;
            session.step = STEPS.CONFIRMATION;
            agentReply = `🚚 Carrier updated to: *${session.selectedCarrier.name}* (${fmt(session.selectedCarrier.price)}) ✅\n\n` + buildSummaryConfirmation(session, data, user);
            break;
          }
          agentReply = `✅ Changed to *${quotes[numChoice - 1].name}* (${fmt(quotes[numChoice - 1].price)})\n\nType *"confirm"* to proceed or pick another carrier.`;
          break;
        } else if (byName && !confirmed) {
          session.selectedCarrier = byName;
          if (session.isEditing || isReadyToConfirm(data)) {
            session.isEditing = false;
            session.step = STEPS.CONFIRMATION;
            agentReply = `🚚 Carrier updated to: *${byName.name}* (${fmt(byName.price)}) ✅\n\n` + buildSummaryConfirmation(session, data, user);
            break;
          }
          agentReply = `✅ Changed to *${byName.name}* (${fmt(byName.price)})\n\nType *"confirm"* to proceed or pick another carrier.`;
          break;
        } else if (!confirmed && msg.length > 0 && !byNumber && !byName) {
          // Unrecognized input
          agentReply = `I didn't understand that. To change carrier, type a number (1-${quotes.length}) or carrier name.\nOr type *"confirm"* / *"ok"* to proceed with *${session.selectedCarrier?.name}*.`;
          break;
        }

        // Show full confirmation summary
        agentReply = buildSummaryConfirmation(session, data, user);
        session.step = STEPS.CONFIRMATION;
        session.isEditing = false;
        break;
      }

      // ── STEP 11: FINAL CONFIRMATION & BOOKING ────────────────────────────
      case STEPS.CONFIRMATION: {
        const msg = (message || '').toLowerCase().trim();

        if (msg === 'edit' || msg === 'change' || msg === 'edit details') {
          agentReply = `No problem! What would you like to change?\n\nType or click:\n• *"edit address"* — delivery address\n• *"edit pincode"* — destination pincode\n• *"edit name"* — receiver name\n• *"edit phone"* — phone number\n• *"edit amount"* — parcel value\n• *"edit mode"* — prepaid or COD\n• *"toggle rto"* — RTO protection\n• *"edit weight"* / *"edit dims"* — parcel weight & dimensions\n• *"change carrier"* — choose courier\n• *"toggle return"* — return policy`;
          break;
        }

        // Individual field edit triggers
        if (msg === 'name' || msg === 'edit name') {
          session.step = STEPS.RECEIVER_NAME;
          session.isEditing = true;
          session.editingField = 'name';
          agentReply = `Sure! What is the new *receiver full name*?`;
          break;
        }
        if (msg === 'phone' || msg === 'edit phone') {
          session.step = STEPS.RECEIVER_PHONE;
          session.isEditing = true;
          session.editingField = 'phone';
          agentReply = `Sure! What is the new *10-digit mobile number*?`;
          break;
        }
        if (msg === 'address' || msg === 'edit address') {
          session.step = STEPS.RECEIVER_ADDRESS;
          session.isEditing = true;
          session.editingField = 'address';
          agentReply = `Sure! What is the new *delivery address*?`;
          break;
        }
        if (msg === 'pincode' || msg === 'edit pincode') {
          session.step = STEPS.RECEIVER_PINCODE;
          session.isEditing = true;
          session.editingField = 'pincode';
          agentReply = `Sure! What is the new *6-digit delivery pincode*?`;
          break;
        }
        if (msg === 'amount' || msg === 'price' || msg === 'edit amount') {
          session.step = STEPS.PARCEL_AMOUNT;
          session.isEditing = true;
          session.editingField = 'amount';
          agentReply = `Sure! What is the new *parcel amount / value in ₹*?`;
          break;
        }
        if (msg === 'mode' || msg === 'payment' || msg === 'edit mode' || msg === 'edit payment') {
          session.step = STEPS.PAYMENT_MODE;
          session.isEditing = true;
          session.editingField = 'mode';
          agentReply = `Sure! What is the new *payment mode*? (Reply *"1"* for Prepaid or *"2"* for COD):`;
          break;
        }
        if (msg === 'weight' || msg === 'dims' || msg === 'dimensions' || msg === 'parcel' || msg === 'edit weight' || msg === 'edit dims' || msg === 'edit dimensions') {
          session.step = STEPS.PARCEL_DETAILS;
          session.isEditing = true;
          session.editingField = 'parcel';
          agentReply = `Sure! Please enter the new *parcel weight & dimensions* (e.g. "1.5 kg, 20x15x10 cm, Kurta"):`;
          break;
        }
        if (msg === 'carrier' || msg === 'change carrier' || msg === 'change courier' || msg === 'edit carrier') {
          session.step = STEPS.CARRIER_SELECTION;
          session.isEditing = true;
          session.editingField = 'carrier';
          const senderPincode = data.senderPincode || user.pincode || '110001';
          const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
          const quotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg || 0.5, dims, false, data.paymentMode === 'cod', data.amount || 500, false);
          session.carrierQuotes = quotes;
          agentReply = `🚚 *Choose a carrier:*\n\n${formatCarrierQuotes(quotes)}\n\nTap a carrier card below, reply with number (1-${quotes.length}), or type the carrier name:`;
          break;
        }

        // Allow direct carrier card tap even while at confirmation step
        const clickedCarrier = findCarrierQuoteMatch(session.carrierQuotes || [], message);
        if (clickedCarrier) {
          session.selectedCarrier = clickedCarrier;
          agentReply = `🚚 Carrier updated to: *${clickedCarrier.name}* (${fmt(clickedCarrier.price)}) ✅\n\n` + buildSummaryConfirmation(session, data, user);
          break;
        }

        // 1-Tap Mode Switch: COD <-> Prepaid
        if (msg === 'switch to cod' || msg === 'change to cod' || msg === 'mode cod' || msg === 'cod') {
          data.paymentMode = 'cod';
          data.rtoProtectionEnabled = false;
          const senderPincode = data.senderPincode || user.pincode || '110001';
          const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
          const quotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg || 0.5, dims, false, true, data.amount || 500, false);
          session.carrierQuotes = quotes;
          session.selectedCarrier = quotes.find(q => q.slug === session.selectedCarrier?.slug) || quotes[0];
          agentReply = `🚚 Payment Mode switched to *Cash on Delivery (COD)* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          break;
        }
        if (msg === 'switch to prepaid' || msg === 'change to prepaid' || msg === 'mode prepaid' || msg === 'prepaid') {
          data.paymentMode = 'prepaid';
          const senderPincode = data.senderPincode || user.pincode || '110001';
          const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
          const quotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg || 0.5, dims, false, false, data.amount || 500, false);
          session.carrierQuotes = quotes;
          session.selectedCarrier = quotes.find(q => q.slug === session.selectedCarrier?.slug) || quotes[0];
          agentReply = `💳 Payment Mode switched to *Prepaid (Seller Wallet Freight)* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          break;
        }

        // Explicit & toggle Return commands
        if (msg === 'enable return' || msg === 'enable returns' || msg === 'return on' || msg === 'returns on') {
          data.returnAllowed = true;
          agentReply = `↩️ Returns updated to: *Enabled (24h)* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          break;
        }
        if (msg === 'disable return' || msg === 'disable returns' || msg === 'return off' || msg === 'returns off') {
          if (isEcommerce) {
            agentReply = `ℹ️ As an e-commerce platform seller (Meesho, Amazon, Flipkart), returns remain *Enabled* ✅ with 24h inspection.\n\nType *"confirm"* to proceed with booking.`;
          } else {
            data.returnAllowed = false;
            agentReply = `↩️ Returns updated to: *Off (Final Sale)* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          }
          break;
        }
        if (msg === 'return' || msg === 'toggle return' || msg === 'edit return') {
          if (isEcommerce) {
            agentReply = `ℹ️ As an e-commerce platform seller (Meesho, Amazon, Flipkart), returns are mandatory and remain *Enabled* ✅ with 24h inspection.\n\nType *"confirm"* to proceed with booking.`;
          } else {
            data.returnAllowed = !(data.returnAllowed === true);
            const retStatus = data.returnAllowed === true ? 'Enabled (24h)' : 'Off (Final Sale)';
            agentReply = `↩️ Returns updated to: *${retStatus}* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          }
          break;
        }
        if (msg.startsWith('return:') || msg.startsWith('returns:') || msg.startsWith('edit return:') || msg.startsWith('edit returns:')) {
          if (isEcommerce) {
            agentReply = `ℹ️ As an e-commerce platform seller (Meesho, Amazon, Flipkart), returns are mandatory and remain *Enabled* ✅ with 24h inspection.\n\nType *"confirm"* to proceed with booking.`;
          } else {
            const rawVal = message.replace(/^(?:edit\s+)?returns?[\s:]+/i, '').trim().toLowerCase();
            if (isYes(rawVal) || rawVal === 'enable' || rawVal === 'enabled' || rawVal === 'true') {
              data.returnAllowed = true;
            } else if (isNo(rawVal) || rawVal === 'disable' || rawVal === 'disabled' || rawVal === 'false') {
              data.returnAllowed = false;
            } else {
              data.returnAllowed = !(data.returnAllowed === true);
            }
            const retStatus = data.returnAllowed === true ? 'Enabled (24h)' : 'Off (Final Sale)';
            agentReply = `↩️ Returns updated to: *${retStatus}* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          }
          break;
        }

        // Explicit & toggle RTO Protection commands
        if (msg === 'enable rto' || msg === 'rto on') {
          if (data.paymentMode === 'cod') {
            agentReply = `⚠️ RTO Protection is unavailable for COD orders. Tap *Switch to Prepaid* below to enable RTO Protection.`;
          } else {
            data.rtoProtectionEnabled = true;
            agentReply = `🛡️ RTO Protection updated to: *Active (₹40 Seller Relief)* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          }
          break;
        }
        if (msg === 'disable rto' || msg === 'rto off') {
          data.rtoProtectionEnabled = false;
          agentReply = `🛡️ RTO Protection updated to: *Off* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          break;
        }
        if (msg === 'rto' || msg === 'edit rto' || msg === 'toggle rto') {
          if (data.paymentMode === 'cod') {
            agentReply = `⚠️ RTO Protection is not available for COD orders (exclusive to Prepaid shipments).\n\nTo enable RTO Protection, tap *Switch to Prepaid* below.`;
          } else {
            data.rtoProtectionEnabled = !(data.rtoProtectionEnabled === true);
            agentReply = `🛡️ RTO Protection updated to: *${data.rtoProtectionEnabled ? 'Active' : 'Off'}* ✅\n\n` + buildSummaryConfirmation(session, data, user);
          }
          break;
        }

        // Handle inline field edits with prefix
        if (msg.startsWith('name:') || msg.startsWith('name ') || msg.startsWith('edit name:') || msg.startsWith('edit name ')) {
          const val = message.replace(/^(?:edit\s+)?name[\s:]+/i, '').trim();
          if (val.length >= 2) { data.receiverName = val; agentReply = `✅ Name updated to *${val}*.\n\n` + buildSummaryConfirmation(session, data, user); break; }
        }
        if (msg.startsWith('phone:') || msg.startsWith('phone ') || msg.startsWith('edit phone:') || msg.startsWith('edit phone ')) {
          const ph = extractPhone(message.replace(/^(?:edit\s+)?phone[\s:]+/i, ''));
          if (ph) { data.receiverPhone = ph; agentReply = `✅ Phone updated to *${ph}*.\n\n` + buildSummaryConfirmation(session, data, user); break; }
        }
        if (msg.startsWith('address:') || msg.startsWith('address ') || msg.startsWith('edit address:') || msg.startsWith('edit address ')) {
          const addr = message.replace(/^(?:edit\s+)?address[\s:]+/i, '').trim();
          if (addr.length >= 5) {
            data.receiverAddress = addr;
            const pin = extractPincode(addr);
            if (pin) {
              data.receiverPincode = pin;
              const senderPincode = data.senderPincode || user.pincode || '110001';
              const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
              session.carrierQuotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg || 0.5, dims, false, data.paymentMode === 'cod', data.amount || 500, false);
              session.selectedCarrier = session.carrierQuotes[0];
            }
            agentReply = `✅ Delivery address updated to *${addr}*.\n\n` + buildSummaryConfirmation(session, data, user);
            break;
          }
        }
        if (msg.startsWith('pincode:') || msg.startsWith('pincode ') || msg.startsWith('edit pincode:') || msg.startsWith('edit pincode ')) {
          const pin = extractPincode(message.replace(/^(?:edit\s+)?pincode[\s:]+/i, ''));
          if (pin) {
            data.receiverPincode = pin;
            const senderPincode = data.senderPincode || user.pincode || '110001';
            const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
            session.carrierQuotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg || 0.5, dims, false, data.paymentMode === 'cod', data.amount || 500, false);
            session.selectedCarrier = session.carrierQuotes[0];
            agentReply = `✅ Pincode updated to *${pin}*.\n\n` + buildSummaryConfirmation(session, data, user);
            break;
          }
        }
        if (msg.startsWith('amount:') || msg.startsWith('amount ') || msg.startsWith('edit amount:') || msg.startsWith('edit amount ')) {
          const amt = extractAmount(message.replace(/^(?:edit\s+)?amount[\s:]+/i, ''));
          if (amt) { data.amount = amt; agentReply = `✅ Amount updated to *${fmt(amt)}*.\n\n` + buildSummaryConfirmation(session, data, user); break; }
        }
        if (msg.startsWith('weight:') || msg.startsWith('weight ') || msg.startsWith('edit weight:') || msg.startsWith('edit weight ')) {
          const w = extractWeight(message.replace(/^(?:edit\s+)?weight[\s:]+/i, ''));
          if (w) {
            data.weightKg = w;
            const senderPincode = data.senderPincode || user.pincode || '110001';
            const dims = { length: data.lengthCm || 15, width: data.widthCm || 10, height: data.heightCm || 5 };
            session.carrierQuotes = await getCarrierRatesAsync(senderPincode, data.receiverPincode, data.weightKg, dims, false, data.paymentMode === 'cod', data.amount || 500, false);
            session.selectedCarrier = session.carrierQuotes[0];
            agentReply = `✅ Weight updated to *${w} kg*.\n\n` + buildSummaryConfirmation(session, data, user);
            break;
          }
        }

        if (!isYes(msg) && msg !== 'confirm' && msg !== 'book' && msg !== 'confirm & book') {
          agentReply = `Please type *"confirm"* to book or *"edit"* to change details.`;
          break;
        }

        if (!user.phone || !user.isPhoneVerified) {
          agentReply = `⚠️ *Phone Verification Required Before First Shipment*\n\nYour mobile number must be verified via OTP before booking shipments on SecureKaro.\n\nPlease open your *Profile Settings* or the *Create Shipment* page to verify your phone number in 30 seconds.`;
          session.step = STEPS.CONFIRMATION;
          break;
        }

        if (user.kycStatus !== 'verified') {
          agentReply = `⚠️ *KYC Verification Required*\n\nPlease complete Instant KYC (PAN & Aadhaar) in your Profile before booking shipments.`;
          session.step = STEPS.CONFIRMATION;
          break;
        }

        if ((data.paymentMode || 'prepaid').toLowerCase() === 'cod' && user.kycTier !== 'full') {
          agentReply = `⚠️ *Full KYC Required for COD*\n\nCOD orders require Full KYC verification (Udyam/Trade Licence & Bank Passbook). Complete Full KYC to unlock COD, or switch this order to *Prepaid* by replying *"edit mode"*.`;
          session.step = STEPS.CONFIRMATION;
          break;
        }

        // ── BOOKING ───────────────────────────────────────────────────────
        agentReply = `⏳ *Booking your shipment...* Please wait a moment.`;

        try {
          const crypto = require('crypto');
          const sel = session.selectedCarrier || session.carrierQuotes?.[0] || { slug: 'delhivery', name: 'Delhivery', price: 40 };
          const awbCode = `AGT-${sel.slug.toUpperCase().substring(0, 3)}-${crypto.randomInt(1000000000, 10000000000)}`;
          const shipmentId = generateShipmentId();

          const isCod = (data.paymentMode || 'prepaid') === 'cod';
          const isPrepaidOrder = !isCod;

          let codFeePaid = false;
          let codFeePaymentMethod = 'none';
          let codFeePaidAt = null;
          let codFeeTransactionRef = '';
          const isShadowfax = /shadowfax/i.test(sel.name || sel.slug || '') || Boolean(sel.isDirectShadowfax);
          let codCharge = isCod ? (sel.codCharge !== undefined ? Number(sel.codCharge) : (isShadowfax ? 0 : 45)) : 0;
          let deliveryCharge = sel.freightCharge !== undefined
            ? Number(sel.freightCharge)
            : (isCod && codCharge > 0 && sel.price > codCharge ? Math.max(0, sel.price - codCharge) : (sel.price || 40));
          let totalCodFees = isCod ? (sel.price || (deliveryCharge + codCharge)) : 0;

          const isOffline = data.paymentMode === 'paid_offline';
          const availableWallet = Number(user.walletBalance) || 0;

          // Block COD and Offline Paid booking if seller wallet balance is negative
          if (availableWallet < 0 && (isCod || isOffline)) {
            agentReply =
              `🚫 *COD / Offline Shipping Suspended — Negative Wallet Balance*\n\n` +
              `Your seller wallet balance is negative (*-₹${Math.abs(availableWallet).toFixed(2)}*).\n\n` +
              `COD and Offline Paid shipment bookings are suspended until outstanding dues are cleared.\n\n` +
              `💡 *How to unlock:* Switch this order to *Prepaid* by replying *"edit mode"*, or recharge your wallet in the *Wallet* tab.`;
            break;
          }

          // COD Wallet deduction check (atomic $gte guard prevents TOCTOU double-spend)
          if (isCod) {
            const updatedUser = await User.findOneAndUpdate(
              { _id: user._id, walletBalance: { $gte: totalCodFees } },
              { $inc: { walletBalance: -totalCodFees } },
              { new: true }
            );
            if (updatedUser) {
              user.walletBalance = updatedUser.walletBalance;
              try {
                const { recordTransaction } = require('../services/walletService');
                const after = Number(updatedUser.walletBalance);
                await recordTransaction({
                  userId: user._id,
                  type: 'debit',
                  amount: totalCodFees,
                  source: 'cod_fee_deduction',
                  description: `AI Agent COD booking fee (₹${deliveryCharge} freight + ₹${codCharge} COD)`,
                  balanceBefore: after + totalCodFees,
                  balanceAfter: after
                });
              } catch (txErr) {
                console.error('[AGENT LEDGER] COD fee transaction log failed:', txErr.message);
              }

              codFeePaid = true;
              codFeePaymentMethod = 'wallet_adjustment';
              codFeePaidAt = new Date();
              codFeeTransactionRef = 'WAL_' + Date.now();
            } else {
              // Insufficient wallet balance for COD fees
              agentReply =
                `⚠️ *Insufficient Wallet Balance for COD Shipment*\n\n` +
                `COD booking requires an upfront courier fee of *₹${totalCodFees}* (Courier Delivery: ₹${deliveryCharge} + COD Handling: ₹${codCharge}).\n\n` +
                `💼 *Current Wallet Balance:* ₹${availableWallet}\n` +
                `🔻 *Shortfall:* ₹${Math.max(0, totalCodFees - availableWallet).toFixed(2)}\n\n` +
                `Please top up your wallet in the *Wallet* tab or switch this shipment to *Prepaid* by replying *"edit mode"*.`;
              break;
            }
          }

          // Prepaid shipments: seller pays upfront courier freight from wallet atomically
          let paymentLinkUrl = '';
          if (isPrepaidOrder) {
            const updatedUser = await User.findOneAndUpdate(
              { _id: user._id, walletBalance: { $gte: deliveryCharge } },
              { $inc: { walletBalance: -deliveryCharge } },
              { new: true }
            );
            if (updatedUser) {
              user.walletBalance = updatedUser.walletBalance;
              try {
                const { recordTransaction } = require('../services/walletService');
                const after = Number(updatedUser.walletBalance);
                await recordTransaction({
                  userId: user._id,
                  type: 'debit',
                  amount: deliveryCharge,
                  source: 'freight_deduction',
                  description: `AI Agent Prepaid shipping freight`,
                  balanceBefore: after + deliveryCharge,
                  balanceAfter: after
                });
              } catch (txErr) {
                console.error('[AGENT LEDGER] Freight transaction log failed:', txErr.message);
              }
            } else {
              agentReply =
                `⚠️ *Insufficient Wallet Balance for Prepaid Shipment*\n\n` +
                `Prepaid shipment booking requires upfront courier delivery fee of *₹${deliveryCharge}*.\n\n` +
                `💼 *Current Wallet Balance:* ₹${availableWallet}\n` +
                `🔻 *Shortfall:* ₹${Math.max(0, deliveryCharge - availableWallet).toFixed(2)}\n\n` +
                `Please top up your wallet in the *Wallet* tab or switch this shipment to *COD* by replying *"edit mode"*.`;
              break;
            }
          }

          // Create Shipment document
          const shipment = new Shipment({
            shipmentId,
            senderId: userId,
            receiverName: data.receiverName,
            receiverPhone: data.receiverPhone,
            receiverAddress: data.receiverAddress,
            receiverPincode: data.receiverPincode,
            description: data.description,
            amount: data.amount,
            city: `${data.senderPincode || 'Sender'} → ${data.receiverPincode}`,
            carrierSlug: sel.slug,
            awbCode,
            returnAllowed: data.returnAllowed,
            paymentLink: paymentLinkUrl,
            paymentMode: isCod ? 'cod' : 'prepaid',
            isPrepaid: isPrepaidOrder,
            codCharge: codCharge,
            deliveryCharge: deliveryCharge,
            totalCodFees: totalCodFees,
            codFeePaid: codFeePaid,
            codFeePaymentMethod,
            codFeePaidAt,
            codFeeTransactionRef,
            rtoProtectionEnabled: (!isCod && data.rtoProtectionEnabled === true),
            bookedViaAgent: true,
            agentSessionId: session.sessionId,
            parcelWeight: data.weightKg,
            parcelLength: data.lengthCm || 15,
            parcelWidth: data.widthCm || 10,
            parcelHeight: data.heightCm || 5,
            serviceFeeDeducted: calculateServiceFee(data.amount).fee,
            serviceFeeRate: calculateServiceFee(data.amount).rate,
            status: 'Pending Pickup',
            escrowStage: 3
          });
          const debitedChatAmount = isCod ? totalCodFees : (isPrepaidOrder ? deliveryCharge : 0);
          try {
            await shipment.save();
          } catch (saveErr) {
            if (debitedChatAmount > 0) {
              try {
                const refunded = await User.findByIdAndUpdate(
                  user._id,
                  { $inc: { walletBalance: debitedChatAmount } },
                  { new: true }
                );
                user.walletBalance = refunded?.walletBalance ?? user.walletBalance;
                const { recordTransaction } = require('../services/walletService');
                const balAfter = Number(refunded?.walletBalance || 0);
                await recordTransaction({
                  userId: user._id,
                  type: 'credit',
                  amount: debitedChatAmount,
                  source: 'booking_rollback_refund',
                  description: `Automatic wallet refund: failed AI Agent booking save for ${shipmentId}`,
                  idempotencyKey: `ROLLBACK_AGENT_${shipmentId}`,
                  balanceBefore: Math.max(0, balAfter - debitedChatAmount),
                  balanceAfter: balAfter
                });
              } catch (rbErr) {
                console.error('[AGENT BOOKING] Wallet rollback failed:', rbErr.message);
              }
            }
            throw saveErr;
          }

          // Auto-schedule courier pickup immediately for BOTH COD and Prepaid (seller wallet freight)
          const pickupResult = await autoScheduleCourierPickup(shipment, user);

          // Notify sender
          await createNotification(
            userId,
            'smart_toy',
            `🤖 Agent Registered Order — ${shipmentId} (${isCod ? 'COD' : 'Prepaid'})`,
            `AI Agent registered order for ${data.receiverName} (${data.receiverPhone}). ` +
            `Carrier: ${pickupResult.carrier || sel.name}. ` +
            (isCod
              ? `Pickup slot: ${pickupResult.pickupSlot}. COD Fees ₹${totalCodFees} adjusted from wallet.`
              : `Pickup slot: ${pickupResult.pickupSlot}. Courier delivery fee ₹${deliveryCharge} adjusted from wallet.`),
            'shipping'
          );

          session.createdShipmentId = shipmentId;
          session.step = STEPS.DONE;

          const carrierBadge = pickupResult.carrier || sel.name;
          const rateBadge = pickupResult.rate || sel.price;

          if (isCod) {
            agentReply =
              `✅ *COD Shipment Booked & Pickup Scheduled!*\n\n` +
              `🆔 *Shipment ID:* ${shipmentId}\n` +
              `🚚 *Carrier:* ${carrierBadge} (Delivery Charge: ₹${rateBadge})\n` +
              `💵 *Payment Mode:* Cash on Delivery (COD) — ₹${data.amount} to be collected at delivery\n` +
              `💼 *Wallet Adjusted:* ₹${totalCodFees} (Courier ₹${deliveryCharge} + COD ₹${codCharge})\n` +
              `📦 *Auto-Scheduled Pickup Slot:* ${pickupResult.pickupSlot}\n` +
              `🏷️ *Pickup Reference:* ${pickupResult.pickupToken}\n` +
              `👤 *Assigned Executive:* ${pickupResult.executive?.name} (${pickupResult.executive?.phone})\n` +
              `📍 *Delivery Address:* ${data.receiverAddress}\n` +
              `⚖️ *Package:* ${data.weightKg} kg (${data.lengthCm || 15}×${data.widthCm || 10}×${data.heightCm || 5} cm)\n\n` +
              `🚫 *Payment Link Skipped:* No buyer payment link was sent.\n` +
              `⚡ *Zero Supplier Effort:* Courier executive will arrive automatically during the scheduled pickup slot.\n\n` +
              `📄 *Download Shipping Label:* [Click to Download PDF Label](https://securekaro.in/api/v1/shipments/${shipmentId}/label)\n🔗 *WhatsApp Tracking Link for Buyer:*\nhttps://securekaro.in/track?id=${shipmentId}\n\nType *"new"* to book another shipment or close this chat.`;
          } else {
            agentReply =
              `✅ *Prepaid Shipment Booked & Pickup Scheduled!*\n\n` +
              `🆔 *Shipment ID:* ${shipmentId}\n` +
              `🚚 *Carrier:* ${carrierBadge} (Delivery Charge: ₹${rateBadge})\n` +
              `💳 *Payment Mode:* Prepaid (Seller-Paid Freight)\n` +
              `💼 *Wallet Adjusted:* ₹${deliveryCharge} (Courier Delivery Fee)\n` +
              `📦 *Auto-Scheduled Pickup Slot:* ${pickupResult.pickupSlot}\n` +
              `🏷️ *Pickup Reference:* ${pickupResult.pickupToken}\n` +
              `👤 *Assigned Executive:* ${pickupResult.executive?.name} (${pickupResult.executive?.phone})\n` +
              `💰 *Declared Value:* ${fmt(data.amount)}\n` +
              `📍 *Delivery Address:* ${data.receiverAddress}\n` +
              `⚖️ *Package:* ${data.weightKg} kg (${data.lengthCm || 15}×${data.widthCm || 10}×${data.heightCm || 5} cm)\n\n` +
              `🚫 *No Buyer Payment Link Sent:* Prepaid orders never send WhatsApp or SMS payment links.\n` +
              `⚡ *Zero Supplier Effort:* The courier executive will arrive automatically during the scheduled pickup slot.\n\n` +
              `📄 *Download Shipping Label:* [Click to Download PDF Label](https://securekaro.in/api/v1/shipments/${shipmentId}/label)\n🔗 *WhatsApp Tracking Link for Buyer:*\nhttps://securekaro.in/track?id=${shipmentId}\n\nType *"new"* to book another shipment or close this chat.`;
          }
        } catch (bookErr) {
          console.error('[AGENT] Booking error:', bookErr);
          agentReply = `⚠️ Booking failed: ${bookErr.message}. Please try again or use the manual booking form.`;
        }
        break;
      }

      // ── STEP 10: DONE ─────────────────────────────────────────────────────
      case STEPS.DONE: {
        const doneMsg = (message || '').toLowerCase();
        if (doneMsg.includes('new') || doneMsg.includes('book another') || doneMsg.includes('another shipment')) {
          // Reset session for a new shipment
          session.step = STEPS.GREETING;
          session.collectedData = createFreshCollectedData(user);
          session.carrierQuotes = [];
          session.selectedCarrier = {};
          session.createdShipmentId = '';
          agentReply = `Great! Let's book another shipment 🚀\n\n*What is the receiver's full name?*`;
          session.step = STEPS.RECEIVER_NAME;
        } else {
          agentReply = `Your shipment *${session.createdShipmentId}* is being processed. Type *"new"* or click *"Book Another Shipment"* to book another.`;
        }
        break;
      }

      default:
        agentReply = `Something went wrong. Let's start fresh!\n\n*What is the receiver's full name?*`;
        session.step = STEPS.RECEIVER_NAME;
    }

    // Save agent reply to message history
    session.messages.push({ role: 'agent', content: agentReply });
    session.markModified('collectedData');
    session.markModified('messages');
    session.markModified('carrierQuotes');
    try {
      await session.save();
    } catch (saveErr) {
      console.warn('[AGENT] session.save warning:', saveErr.message);
      // Fallback: direct update without version check
      await AgentSession.updateOne(
        { _id: session._id },
        {
          $set: {
            step: session.step,
            collectedData: session.collectedData,
            carrierQuotes: session.carrierQuotes,
            selectedCarrier: session.selectedCarrier,
            createdShipmentId: session.createdShipmentId,
            isEditing: session.isEditing,
            editingField: session.editingField
          },
          $push: {
            messages: {
              $each: [
                ...(message.trim() ? [{ role: 'user', content: message.trim() }] : []),
                { role: 'agent', content: agentReply }
              ]
            }
          }
        }
      ).catch(e => console.error('[AGENT] Fallback update failed:', e.message));
    }

    res.json({
      sessionId: session.sessionId,
      step: session.step,
      reply: agentReply,
      carrierQuotes: session.step === STEPS.CARRIER_SELECTION ? session.carrierQuotes : undefined,
      selectedCarrier: session.selectedCarrier,
      collectedData: session.collectedData,
      createdShipmentId: session.createdShipmentId
    });

  } catch (err) {
    console.error('[AGENT] handleChat error:', err);
    res.status(500).json({ error: 'Agent error. Please try again.' });
  }
};

// ── Bulk Excel Upload Handler v2 ─────────────────────────────────────────────
// Supports the rich 20-column template schema for sellers doing large batches.

/**
 * Normalize a header key: lowercase, replace spaces/hyphens with underscore
 * so we handle minor user formatting differences.
 */
const normalizeKey = (k) => String(k || '').toLowerCase().trim().replace(/[\s-]+/g, '_');

/**
 * Find a value from an Excel row by any alias that matches a canonical column.
 * aliases is an array of possible column name strings.
 */
const getCol = (row, ...aliases) => {
  const keys = Object.keys(row);
  for (const alias of aliases) {
    const norm = normalizeKey(alias);
    const found = keys.find(k => normalizeKey(k) === norm);
    if (found !== undefined && row[found] !== undefined && row[found] !== '') return String(row[found]);
  }
  return '';
};

/** Resolve payment mode from freetext */
const resolvePaymentMode = (val) => {
  const v = (val || '').toLowerCase().trim();
  if (v.includes('cod') || v.includes('cash')) return 'cod';
  return 'prepaid';
};

/** Resolve carrier slug preference from freetext */
const resolveCarrierPref = (val) => {
  const v = (val || '').toLowerCase().trim();
  if (!v || v === 'auto' || v === '-' || v === 'any') return 'auto';
  if (v.includes('delhivery')) return 'delhivery';
  if (v.includes('bluedart') || v.includes('blue dart')) return 'bluedart';
  if (v.includes('dtdc')) return 'dtdc';
  if (v.includes('ekart')) return 'ekart';
  if (v.includes('shadowfax')) return 'shadowfax';
  if (v.includes('rapido')) return 'rapido';
  if (v.includes('xpressbee') || v.includes('xpressbees')) return 'xpressbees';
  if (v.includes('ecom') || v.includes('ecom_express')) return 'ecom_express';
  if (v.includes('india post') || v.includes('indiapost')) return 'indiapost';
  return 'auto';
};

/** Resolve category name from freetext */
const resolveCategory = (val) => {
  const v = (val || '').trim();
  const allowed = [
    'Electronics', 'Clothing', 'Books', 'Furniture', 'Toys',
    'Jewellery', 'Footwear', 'Beauty', 'Sports', 'Food',
    'Automotive', 'Home Decor', 'Medical', 'Stationery', 'General'
  ];
  const match = allowed.find(c => c.toLowerCase() === v.toLowerCase());
  return match || 'General';
};

const REQUIRED_COLUMNS = [
  'receiver_name', 'receiver_phone', 'receiver_address',
  'pincode', 'weight_kg', 'description', 'amount'
];

const COLUMN_ALIASES = {
  receiver_name: ['receiver_name', 'name', 'customer_name', 'buyer_name', 'recipient_name'],
  receiver_phone: ['receiver_phone', 'phone', 'mobile', 'contact', 'phone_number', 'mobile_number'],
  receiver_email: ['receiver_email', 'email', 'email_id', 'buyer_email'],
  receiver_address: ['receiver_address', 'address', 'delivery_address', 'shipping_address'],
  receiver_city: ['receiver_city', 'city', 'town'],
  receiver_state: ['receiver_state', 'state'],
  pincode: ['pincode', 'zip', 'zip_code', 'postal_code', 'delivery_pincode'],
  description: ['description', 'item', 'product', 'item_description', 'product_name', 'goods'],
  category: ['category', 'product_category', 'item_category', 'type'],
  weight_kg: ['weight_kg', 'weight', 'wt', 'weight_in_kg', 'wt_kg'],
  height_cm: ['height_cm', 'height', 'h', 'height_in_cm'],
  width_cm: ['width_cm', 'width', 'w', 'width_in_cm'],
  length_cm: ['length_cm', 'length', 'l', 'length_in_cm'],
  quantity: ['quantity', 'qty', 'pieces', 'units'],
  amount: ['amount', 'value', 'price', 'order_amount', 'invoice_value', 'declared_value'],
  payment_mode: ['payment_mode', 'mode', 'payment', 'pay_mode'],
  cod_amount: ['cod_amount', 'cash_on_delivery', 'cod', 'collection_amount'],
  insurance_required: ['insurance_required', 'insurance', 'insure'],
  return_allowed: ['return_allowed', 'return', 'returns', 'return_policy'],
  preferred_carrier: ['preferred_carrier', 'carrier', 'courier', 'carrier_preference'],
  special_instructions: ['special_instructions', 'instructions', 'notes', 'delivery_notes', 'remarks'],
  seller_order_id: ['seller_order_id', 'order_id', 'invoice_no', 'reference', 'ref_no', 'po_number']
};

const handleBulkUpload = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded. Please upload an Excel (.xlsx) or CSV file.' });
    }

    const userId = req.user._id;
    let workbook;
    try {
      workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true, dense: true });
    } catch {
      return res.status(400).json({ error: 'Corrupted or unreadable Excel file. Please upload a valid .xlsx or .csv.' });
    }

    const sheetName = workbook.SheetNames && workbook.SheetNames[0];
    if (!sheetName || !workbook.Sheets[sheetName]) {
      return res.status(400).json({ error: 'Excel file contains no readable worksheets.' });
    }

    const rawRows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '' });

    if (!rawRows || rawRows.length === 0) {
      return res.status(400).json({ error: 'Excel file is empty or has no data rows.' });
    }

    // Strip any prototype pollution keys from parsed rows
    const rows = rawRows.map(row => {
      if (row && typeof row === 'object') {
        delete row['__proto__'];
        delete row['constructor'];
        delete row['prototype'];
      }
      return row;
    });
    if (rows.length > 500) {
      return res.status(400).json({ error: 'Maximum 500 shipments per batch. Please split into multiple files.' });
    }

    // Check that at a minimum the required columns are present
    const firstRow = rows[0];
    const presentKeys = Object.keys(firstRow).map(normalizeKey);
    const missingCols = REQUIRED_COLUMNS.filter(col => {
      const aliases = COLUMN_ALIASES[col] || [col];
      return !aliases.some(alias => presentKeys.includes(normalizeKey(alias)));
    });
    if (missingCols.length > 0) {
      return res.status(400).json({
        error: `Missing required columns: ${missingCols.join(', ')}. Please download and use the official template.`,
        requiredColumns: REQUIRED_COLUMNS,
        downloadTemplateHint: 'Click "Download Template" in the upload panel to get the correct format.'
      });
    }

    // Validate each row
    const parsedRows = rows.map((row, idx) => {
      const errors = [];
      const rowNum = idx + 2; // header = row 1, data starts at row 2

      // ── Core required fields ──
      const name = getCol(row, ...COLUMN_ALIASES.receiver_name).trim();
      const phone = extractPhone(getCol(row, ...COLUMN_ALIASES.receiver_phone));
      const address = getCol(row, ...COLUMN_ALIASES.receiver_address).trim();
      const pincode = extractPincode(getCol(row, ...COLUMN_ALIASES.pincode));
      const weight = parseFloat(getCol(row, ...COLUMN_ALIASES.weight_kg).replace(/[^\d.]/g, '')) || 0;
      const desc = getCol(row, ...COLUMN_ALIASES.description).trim();
      const amount = parseFloat(getCol(row, ...COLUMN_ALIASES.amount).replace(/[^\d.]/g, '')) || 0;

      // ── Optional enrichment fields ──
      const email = getCol(row, ...COLUMN_ALIASES.receiver_email).trim();
      const city = getCol(row, ...COLUMN_ALIASES.receiver_city).trim();
      const state = getCol(row, ...COLUMN_ALIASES.receiver_state).trim();
      const category = resolveCategory(getCol(row, ...COLUMN_ALIASES.category));
      const heightCm = parseFloat(getCol(row, ...COLUMN_ALIASES.height_cm).replace(/[^\d.]/g, '')) || 15;
      const widthCm = parseFloat(getCol(row, ...COLUMN_ALIASES.width_cm).replace(/[^\d.]/g, '')) || 15;
      const lengthCm = parseFloat(getCol(row, ...COLUMN_ALIASES.length_cm).replace(/[^\d.]/g, '')) || 15;
      const quantity = parseInt(getCol(row, ...COLUMN_ALIASES.quantity).replace(/[^\d]/g, ''), 10) || 1;

      const payMode = resolvePaymentMode(getCol(row, ...COLUMN_ALIASES.payment_mode));
      const codAmt = parseFloat(getCol(row, ...COLUMN_ALIASES.cod_amount).replace(/[^\d.]/g, '')) || (payMode === 'cod' ? amount : 0);
      const insure = !isNo(getCol(row, ...COLUMN_ALIASES.insurance_required) || 'no');
      const returnOk = !isNo(getCol(row, ...COLUMN_ALIASES.return_allowed) || 'yes');
      const carrier = resolveCarrierPref(getCol(row, ...COLUMN_ALIASES.preferred_carrier));
      const notes = getCol(row, ...COLUMN_ALIASES.special_instructions).trim().substring(0, 300);
      const orderId = getCol(row, ...COLUMN_ALIASES.seller_order_id).trim().substring(0, 100);

      // ── Validation ──
      if (!name || name.length < 2) errors.push('receiver_name is missing or too short (min 2 chars)');
      if (!phone) errors.push('receiver_phone must be a valid 10-digit Indian number');
      if (!address || address.length < 8) errors.push('receiver_address is too short (min 8 chars, include street + area)');
      if (!pincode) errors.push('pincode must be a valid 6-digit number');
      if (!weight || weight <= 0) errors.push('weight_kg must be a positive number (e.g. 1.5)');
      if (!desc || desc.length < 3) errors.push('description is missing or too short');
      if (!amount || amount < 1) errors.push('amount must be at least ₹1');
      if (payMode === 'cod' && codAmt <= 0) errors.push('cod_amount must be > 0 when payment_mode is COD');
      if (quantity < 1 || quantity > 999) errors.push('quantity must be between 1 and 999');

      return {
        rowNumber: rowNum,
        receiverName: name,
        receiverPhone: phone || getCol(row, ...COLUMN_ALIASES.receiver_phone).trim(),
        receiverEmail: email,
        receiverAddress: address,
        receiverCity: city,
        receiverState: state,
        pincode: pincode || getCol(row, ...COLUMN_ALIASES.pincode).trim(),
        description: desc,
        category,
        weightKg: weight,
        heightCm,
        widthCm,
        lengthCm,
        quantity,
        amount,
        paymentMode: payMode,
        codAmount: codAmt,
        insuranceRequired: insure,
        returnAllowed: returnOk,
        preferredCarrier: carrier,
        specialInstructions: notes,
        sellerOrderId: orderId,
        isValid: errors.length === 0,
        errors
      };
    });

    const validRows = parsedRows.filter(r => r.isValid).length;
    const invalidRows = parsedRows.filter(r => !r.isValid).length;

    // Create a BulkJob record
    const jobId = uuidv4();
    const job = new BulkJob({
      jobId,
      userId,
      status: 'awaiting_confirmation',
      totalRows: parsedRows.length,
      validRows,
      invalidRows,
      parsedRows,
      originalFileName: req.file.originalname,
      templateVersion: 'v2'
    });
    await job.save();

    res.json({
      jobId,
      totalRows: parsedRows.length,
      validRows,
      invalidRows,
      parsedRows,
      message: invalidRows > 0
        ? `⚠️ Found ${invalidRows} row(s) with errors. Fix them or proceed to book the ${validRows} valid rows.`
        : `✅ All ${validRows} rows are valid. Ready to book in one shot!`
    });

  } catch (err) {
    console.error('[AGENT] Bulk upload error:', err);
    res.status(500).json({ error: 'Failed to parse Excel file.' });
  }
};

// ── Confirm Bulk Booking ───────────────────────────────────────────────────────

const confirmBulkBooking = async (req, res) => {
  try {
    const { jobId, bookOnlyValid = true } = req.body;
    const userId = req.user._id;
    const user = req.user;

    const job = await BulkJob.findOne({ jobId, userId });
    if (!job) return res.status(404).json({ error: 'Bulk job not found.' });
    if (job.status === 'processing' || job.status === 'completed') {
      return res.status(400).json({ error: 'This bulk job is already being processed or completed.' });
    }

    if (!user.phone || !user.isPhoneVerified) {
      return res.status(403).json({
        error: 'Phone verification required',
        code: 'PHONE_VERIFICATION_REQUIRED',
        message: 'Phone verification is mandatory before booking bulk shipments. Please verify your mobile number.'
      });
    }

    if (user.kycStatus !== 'verified') {
      return res.status(403).json({
        error: 'Identity & Address KYC verification required',
        code: 'KYC_VERIFICATION_REQUIRED',
        kycStatus: user.kycStatus || 'unverified',
        message: 'Please complete PAN & Aadhaar KYC verification before booking bulk shipments.'
      });
    }

    const rowsToProcess = (job.parsedRows || []).filter(r => !bookOnlyValid || r.isValid);
    const hasCodRows = rowsToProcess.some(r => String(r.paymentMode || '').trim().toLowerCase() === 'cod');
    if (hasCodRows && user.kycTier !== 'full') {
      return res.status(403).json({
        error: 'COD orders require Full KYC verification (Udyam/Trade Licence & Bank Passbook). Complete Full KYC to unlock COD.',
        code: 'FULL_KYC_REQUIRED_FOR_COD',
        requiresFullKyc: true,
        kycTier: user.kycTier || 'none',
        kycFullStatus: user.kycFullStatus || 'none'
      });
    }

    // Atomically claim the job only after all KYC/phone validations pass
    const claimedJob = await BulkJob.findOneAndUpdate(
      { jobId, userId, status: { $nin: ['processing', 'completed'] } },
      { $set: { status: 'processing', processingStartedAt: new Date() } },
      { new: true }
    );
    if (!claimedJob) {
      return res.status(400).json({ error: 'This bulk job is already being processed or completed.' });
    }
    processBulkRows(claimedJob, user).catch(err => console.error('[BULK JOB] Processing error:', err));

    const toProcess = bookOnlyValid ? job.validRows : job.totalRows;
    res.json({
      jobId,
      message: `Booking ${toProcess} shipment(s) in the background. Poll /agent/bulk-status/${jobId} for live progress.`,
      totalRows: job.totalRows,
      validRows: job.validRows
    });

  } catch (err) {
    console.error('[AGENT] confirmBulkBooking error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/** Background processor for bulk rows — v2 rich schema */
async function processBulkRows(job, user) {
  const { getCarrierRates } = require('../services/carrierRateService');
  let successCount = 0;
  let failCount = 0;
  const createdIds = [];

  for (let i = 0; i < job.parsedRows.length; i++) {
    const row = job.parsedRows[i];
    if (!row.isValid) { failCount++; continue; }

    // Block COD rows in bulk if seller has not completed Full KYC
    if (String(row.paymentMode || '').trim().toLowerCase() === 'cod' && user.kycTier !== 'full') {
      row.isValid = false;
      row.errorReason = 'COD orders require Full KYC verification (Udyam/Trade Licence & Bank Passbook). Complete Full KYC to unlock COD.';
      failCount++;
      continue;
    }

    // Block COD and Offline orders in bulk if seller wallet balance is negative
    if ((Number(user.walletBalance) || 0) < 0 && (row.paymentMode === 'cod' || row.paymentMode === 'paid_offline')) {
      row.isValid = false;
      row.errorReason = `Suspended: Negative wallet balance (-₹${Math.abs(Number(user.walletBalance)).toFixed(2)}). Cannot book COD or Offline shipments.`;
      failCount++;
      continue;
    }

    try {
      const senderPincode = user.pincode || '110001';

      // Get carrier quotes — honour preferred carrier if seller specified one
      const quotes = getCarrierRates(senderPincode, row.pincode, row.weightKg);
      let sel = quotes[0]; // default: cheapest
      if (row.preferredCarrier && row.preferredCarrier !== 'auto') {
        const preferred = quotes.find(q => q.slug === row.preferredCarrier);
        if (preferred) sel = preferred;
      }

      const crypto = require('crypto');
      const shipmentId = generateShipmentId();
      const awbCode = `AGT-${sel.slug.toUpperCase().substring(0, 3)}-${crypto.randomInt(1000000000, 10000000000)}`;

      // Payment link (skip for COD and Prepaid shipments)
      let cfLink = { linkUrl: '', linkId: '' };
      const isCod = row.paymentMode === 'cod';
      const isPrepaid = row.paymentMode === 'prepaid';
      const rowFreight = Math.max(35, Number(sel.price) || 40);
      const rowCodCharge = isCod ? Math.max(0, Number(sel.codCharge) || 0) : 0;
      const rowFeeToDebit = isCod ? (rowFreight + rowCodCharge) : (isPrepaid ? rowFreight : 0);

      const { getActiveShipmentsCount, calculateSecurityReserve } = require('../utils/securityReserve');
      const activeCount = await getActiveShipmentsCount(user._id);
      const requiredReserve = calculateSecurityReserve(activeCount + 1);
      const totalRequiredForBulk = rowFeeToDebit + requiredReserve;

      if (rowFeeToDebit > 0) {
        const debitedUser = await User.findOneAndUpdate(
          { _id: user._id, walletBalance: { $gte: totalRequiredForBulk } },
          { $inc: { walletBalance: -rowFeeToDebit } },
          { new: true }
        );
        if (!debitedUser) {
          throw new Error(`Insufficient wallet balance (required ₹${totalRequiredForBulk}) for ${row.paymentMode.toUpperCase()} bulk booking.`);
        }
        user.walletBalance = debitedUser.walletBalance;
        try {
          const { recordTransaction } = require('../services/walletService');
          const after = Number(debitedUser.walletBalance);
          await recordTransaction({
            userId: user._id,
            type: 'debit',
            amount: rowFeeToDebit,
            source: isCod ? 'cod_fee_deduction' : 'freight_deduction',
            description: `Bulk ${row.paymentMode.toUpperCase()} booking fee for ${shipmentId}`,
            idempotencyKey: `BULK_FEE_${shipmentId}`,
            balanceBefore: after + rowFeeToDebit,
            balanceAfter: after
          });
        } catch (txErr) {
          console.error('[BULK LEDGER] Fee transaction log failed:', txErr.message);
        }
      }

      const bulkShipment = new Shipment({
        shipmentId,
        senderId: user._id,
        receiverName: row.receiverName,
        receiverPhone: row.receiverPhone,
        description: row.description,
        amount: row.amount,
        city: `${senderPincode} → ${row.pincode}`,
        carrierSlug: sel.slug,
        awbCode,
        returnAllowed: row.returnAllowed,
        paymentLink: '',
        paymentMode: row.paymentMode,
        isPrepaid: isPrepaid,
        codAmount: isCod ? (row.codAmount || row.amount) : 0,
        deliveryCharge: rowFreight,
        codCharge: rowCodCharge,
        courierDeliveryCharge: rowFreight,
        codHandlingCharge: rowCodCharge,
        codFeePaid: rowFeeToDebit > 0,
        codFeePaymentMethod: rowFeeToDebit > 0 ? 'wallet_adjustment' : 'deduct_from_cod',
        codFeePaidAt: rowFeeToDebit > 0 ? new Date() : undefined,
        courierChargeDeducted: rowFeeToDebit > 0 ? rowFeeToDebit : 0,
        courierChargeStatus: rowFeeToDebit > 0 ? 'Deducted' : 'Pending',
        courierChargeDeductedFrom: rowFeeToDebit > 0 ? 'seller_wallet' : 'none',
        bookedViaAgent: true,
        agentSessionId: `bulk-${job.jobId}`,
        receiverAddress: row.receiverAddress,
        receiverPincode: row.pincode,
        parcelWeight: row.weightKg,
        parcelHeight: row.heightCm,
        serviceFeeDeducted: calculateServiceFee(row.amount).fee,
        serviceFeeRate: calculateServiceFee(row.amount).rate,
        bulkJobId: job.jobId,
        sellerOrderRef: row.sellerOrderId || '',
        status: 'Pending Pickup',
        escrowStage: 3,
        receiverPaymentDone: isPrepaid,
        receiverPaidAt: isPrepaid ? new Date() : undefined
      });
      try {
        await bulkShipment.save();
      } catch (bulkSaveErr) {
        if (rowFeeToDebit > 0) {
          try {
            const refundedUser = await User.findByIdAndUpdate(
              user._id,
              { $inc: { walletBalance: rowFeeToDebit } },
              { new: true }
            );
            user.walletBalance = refundedUser?.walletBalance ?? user.walletBalance;
            const { recordTransaction } = require('../services/walletService');
            const after = Number(refundedUser?.walletBalance || 0);
            await recordTransaction({
              userId: user._id,
              type: 'credit',
              amount: rowFeeToDebit,
              source: 'booking_rollback_refund',
              description: `Automatic wallet refund: failed bulk booking save for ${shipmentId}`,
              idempotencyKey: `ROLLBACK_BULK_${shipmentId}`,
              balanceBefore: Math.max(0, after - rowFeeToDebit),
              balanceAfter: after
            });
          } catch (rbErr) {
            console.error('[BULK JOB] Wallet rollback failed:', rbErr.message);
          }
        }
        throw bulkSaveErr;
      }
      await autoScheduleCourierPickup(bulkShipment, user);

      // Notification via WhatsApp per platform messaging policy
      await sendBookingConfirmationWhatsApp({
        phone: row.receiverPhone,
        receiverName: row.receiverName,
        shipmentId,
        carrierName: sel.name || sel.slug,
        awbCode: awbCode || 'Pending (shared on pickup)',
        eta: sel.eta || '3-5 business days',
        address: bulkShipment.receiverAddress || row.receiverAddress || '',
        city: bulkShipment.city || row.city || '',
        pincode: bulkShipment.receiverPincode || row.pincode || '',
        amount: bulkShipment.amount ?? row.amount,
        description: bulkShipment.description || row.description || '',
        paymentMode: bulkShipment.paymentMode || (isPrepaid ? 'prepaid' : 'cod')
      });

      // Update row with booking results
      row.shipmentId = shipmentId;
      row.awbCode = awbCode;
      row.paymentLink = cfLink.linkUrl;
      row.carrierAssigned = sel.name;
      row.carrierPrice = sel.price;
      createdIds.push(shipmentId);
      successCount++;

    } catch (rowErr) {
      row.bookingError = rowErr.message;
      row.errors = [...(row.errors || []), rowErr.message];
      row.isValid = false;
      failCount++;
    }

    job.processedRows = i + 1;
    job.markModified('parsedRows');
    await job.save();
  }

  job.status = 'completed';
  job.successCount = successCount;
  job.failCount = failCount;
  job.createdShipmentIds = createdIds;
  job.completedAt = new Date();
  await job.save();

  console.log(`[BULK JOB ${job.jobId}] Completed: ${successCount} booked, ${failCount} failed`);
}

// ── Bulk Job Status ────────────────────────────────────────────────────────────

const getBulkStatus = async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await BulkJob.findOne({ jobId, userId: req.user._id });
    if (!job) return res.status(404).json({ error: 'Job not found.' });

    // Progress percentage
    const progress = job.totalRows > 0
      ? Math.round((job.processedRows / job.totalRows) * 100)
      : 0;

    res.json({
      jobId: job.jobId,
      status: job.status,
      progress,
      totalRows: job.totalRows,
      validRows: job.validRows,
      invalidRows: job.invalidRows,
      processedRows: job.processedRows,
      successCount: job.successCount,
      failCount: job.failCount,
      createdShipmentIds: job.createdShipmentIds,
      parsedRows: job.parsedRows,
      originalFileName: job.originalFileName,
      completedAt: job.completedAt
    });
  } catch {
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

// ── Download Bulk Booking Report (Excel) ──────────────────────────────────────

const downloadBulkReport = async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await BulkJob.findOne({ jobId, userId: req.user._id });
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    if (job.status !== 'completed') {
      return res.status(400).json({ error: 'Report only available after job is completed.' });
    }

    const safeCell = (v) => {
      if (typeof v !== 'string') return v;
      return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
    };

    const rows = job.parsedRows.map(r => Object.fromEntries(
      Object.entries({
        'Row #': r.rowNumber,
        'Seller Order ID': r.sellerOrderId || '',
        'Booking Status': r.shipmentId ? 'Booked ✅' : (r.bookingError ? 'Failed ❌' : 'Skipped'),
        'SecureKaro Shipment ID': r.shipmentId || '',
        'AWB Code': r.awbCode || '',
        'Receiver Name': r.receiverName,
        'Receiver Phone': r.receiverPhone,
        'Receiver Email': r.receiverEmail || '',
        'Delivery Address': r.receiverAddress,
        'City': r.receiverCity || '',
        'State': r.receiverState || '',
        'Pincode': r.pincode,
        'Item Description': r.description,
        'Category': r.category || '',
        'Weight (kg)': r.weightKg,
        'Dimensions (HxWxL cm)': `${r.heightCm}x${r.widthCm}x${r.lengthCm}`,
        'Quantity': r.quantity || 1,
        'Declared Value (₹)': r.amount,
        'Payment Mode': r.paymentMode,
        'COD Amount (₹)': r.codAmount || '',
        'Insurance': r.insuranceRequired ? 'Yes' : 'No',
        'Return Allowed': r.returnAllowed ? 'Yes' : 'No',
        'Preferred Carrier': r.preferredCarrier || 'auto',
        'Carrier Assigned': r.carrierAssigned || '',
        'Carrier Charge (₹)': r.carrierPrice || '',
        'Payment Link': r.paymentLink || '',
        'Special Instructions': r.specialInstructions || '',
        'Error / Reason': r.bookingError || r.errors?.join('; ') || ''
      }).map(([k, v]) => [k, safeCell(v)])
    ));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, 'Booking Report');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', `attachment; filename="securekaro_bulk_report_${jobId.slice(0, 8)}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);

  } catch (err) {
    console.error('[AGENT] downloadBulkReport error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

// ── Get Carrier Rates (Public endpoint for carrier comparison card) ─────────────

const getCarrierRatesHandler = async (req, res) => {
  try {
    const {
      fromPincode, toPincode, weightKg, length, width, height, dimensions,
      paymentMode, cod, declaredValue, amount, isSecureShipment, secureShipment,
      isReverse, shipmentType
    } = req.body;
    if (typeof fromPincode !== 'string' || typeof toPincode !== 'string' || !/^\d{6}$/.test(fromPincode.trim()) || !/^\d{6}$/.test(toPincode.trim())) {
      return res.status(400).json({ error: 'Valid 6-digit fromPincode and toPincode are required.' });
    }
    const parsedWeight = Number(weightKg);
    if (weightKg !== undefined && (!Number.isFinite(parsedWeight) || parsedWeight <= 0 || parsedWeight > 1000)) {
      return res.status(400).json({ error: 'weightKg must be a valid positive number up to 1000.' });
    }
    const isReverseShipment = isReverse === true || isReverse === 'true' || shipmentType === 'reverse';
    const isCod = !isReverseShipment && (cod === 1 || cod === '1' || paymentMode === 'cod');
    const decVal = parseFloat(declaredValue || amount) || 0;
    const isSecure = isSecureShipment === true || isSecureShipment === 'true' || secureShipment === true || secureShipment === 'true' || isSecureShipment === 1;
    const dims = dimensions || (length && width && height ? { length, width, height } : null);
    const safeWeight = Number.isFinite(parsedWeight) && parsedWeight > 0 ? parsedWeight : 0.5;
    const quotes = await getCarrierRatesAsync(fromPincode.trim(), toPincode.trim(), safeWeight, dims, isReverseShipment, isCod, decVal, isSecure);
    const quotesWithBadges = attachSmartBadges(quotes, isCod, safeWeight, decVal, toPincode.trim());
    const smartRecommendation = getSmartRecommendation(quotesWithBadges, isCod, safeWeight, decVal, toPincode.trim());
    res.json({
      quotes: quotesWithBadges,
      smartRecommendation,
      fromZone: getPincodeInfo(fromPincode.trim()),
      toZone: getPincodeInfo(toPincode.trim()),
      isReverse: isReverseShipment
    });
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Failed to calculate carrier rates.' : err.message });
  }
};

// ── Get Session (for widget restore) ──────────────────────────────────────────

const getSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const session = await AgentSession.findOne({ sessionId, userId: req.user._id });
    if (!session) return res.status(404).json({ error: 'Session not found.' });
    res.json({ session });
  } catch {
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

const deleteSession = async (req, res) => {
  try {
    const { sessionId } = req.params;
    if (sessionId) {
      await AgentSession.deleteOne({ sessionId, userId: req.user._id });
    }
    res.json({ success: true, message: 'Session deleted successfully.' });
  } catch {
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

// ── AI Provider Status ────────────────────────────────────────────────────────

const getAiStatus = async (req, res) => {
  try {
    const status = aiRouterService.getProviderStatus();
    res.json(status);
  } catch {
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

module.exports = {
  handleChat,
  handleBulkUpload,
  confirmBulkBooking,
  getBulkStatus,
  downloadBulkReport,
  getCarrierRatesHandler,
  getSession,
  deleteSession,
  getAiStatus
};
